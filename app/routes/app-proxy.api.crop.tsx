import type { ActionFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import sharp from "sharp";
import { v4 as uuidv4 } from "uuid";
import { authenticate } from "../shopify.server";
import { downloadFile, uploadFile } from "../lib/r2.server";
import {
  artworkBox,
  eightBitPicture,
  generateThumbnail,
  removeAllOfColor,
  removeBackground,
} from "../lib/image-processing.server";
import { cleanRim } from "../lib/motif-cleanup.server";
import { resolveRasterKey } from "../lib/placement";
import { clearedInside, drawDesignVector, vectorKeyOf } from "../lib/vector-design.server";
import prisma from "../db.server";

/** A vector becomes a picture when cut: drawn for this many DPI at the size it is placed. */
const VECTOR_DPI = 600;
const MAX_VECTOR_PX = 8000;

type Box = { left: number; top: number; width: number; height: number };

const open = (buffer: Buffer) => sharp(buffer, { limitInputPixels: false });

/**
 * What is left of a picture without its empty margin: the transparent one,
 * or, in a picture without transparency, the one colour it starts with in
 * the corner. Never that colour when there is transparency: it is then the
 * design's own edge, and a red label cut again lost all its red.
 */
async function contentBox(picture: Buffer, cleared: boolean): Promise<Box> {
  const art = await artworkBox(picture);
  const { width, height, hasAlpha } = await open(picture).metadata();
  if (cleared || art.width < width || art.height < height) return art;
  // Half a percent of soft edge is still a solid picture.
  if (hasAlpha && (await open(picture).stats()).channels.at(-1)!.mean < 253) return art;
  const { info } = await open(picture).trim({ threshold: 10 }).toBuffer({ resolveWithObject: true });
  return {
    left: -(info.trimOffsetLeft ?? 0),
    top: -(info.trimOffsetTop ?? 0),
    width: info.width,
    height: info.height,
  };
}

/**
 * "Beskär" in the builder: the design without its empty margin, as a design
 * of its own.
 *
 * It used to store the cut file and change only the old row's pixel size.
 * The row still pointed at the uncut file, so the customer saw the cut
 * motif and the sheet printed the whole picture squeezed into its size, and
 * a design with its background taken off was drawn out of shape on screen
 * too. A new row keeps the old one whole, which "Ångra" goes back to.
 *
 * Cut by what prints: the background-free version when the customer uses
 * it (its margin is the old background), and the original by the same cut,
 * so "Återställ bakgrund" still fits.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  try {
    const { session } = await authenticate.public.appProxy(request);
    if (!session) return json({ error: "Unauthorized" }, { status: 401 });
    if (request.method !== "POST") return json({ error: "Method not allowed" }, { status: 405 });

    const body = await request.json().catch(() => null);
    const imageId = typeof body?.imageId === "string" ? body.imageId : "";
    const image = imageId
      ? await prisma.gangSheetImage.findUnique({
          where: { id: imageId },
          include: { gangSheet: { select: { shopDomain: true } } },
        })
      : null;
    if (!image || (image.gangSheet && image.gangSheet.shopDomain !== session.shop)) {
      return json({ error: "Image not found" }, { status: 404 });
    }
    const clearedKey = body.useBgRemoved === true ? image.bgRemovedUrl : null;

    let picture: Buffer | null = null;
    let cleared: Buffer | null = null;

    // The cut design is a picture, so a vector is drawn large enough first:
    // the print file draws only whole vectors again.
    const vectorKey = vectorKeyOf(image);
    const longSideIn = (Number(body.longSideMm) > 0 ? Number(body.longSideMm) : 300) / 25.4;
    const longSidePx = Math.min(MAX_VECTOR_PX, longSideIn * VECTOR_DPI);
    const scale = longSidePx / Math.max(1, image.widthPx, image.heightPx);
    if (vectorKey && scale > 1.05) {
      try {
        picture = await drawDesignVector(await downloadFile(vectorKey), image, scale);
        if (picture && clearedKey) {
          cleared = clearedInside(clearedKey)
            ? await removeAllOfColor(picture)
            : await cleanRim(picture, await removeBackground(picture));
        }
      } catch (error) {
        console.warn(`[crop] Could not draw ${image.originalFilename} from the vector:`, (error as Error).message);
        picture = null;
      }
    }
    if (!picture) {
      picture = await eightBitPicture(await downloadFile(resolveRasterKey(image.originalUrl)));
      cleared = clearedKey ? await downloadFile(clearedKey) : null;
    }

    const whole = await open(picture).metadata();
    const box = await contentBox(cleared ?? picture, cleared !== null);
    // A pixel or two is not a margin.
    if (box.width < 1 || box.height < 1 || (box.width >= whole.width - 2 && box.height >= whole.height - 2)) {
      return json({ nothingToCrop: true });
    }

    const cut = (buffer: Buffer) => open(buffer).extract(box).png().toBuffer();
    const original = await cut(picture);
    const clearedCut = cleared ? await cut(cleared) : null;
    const thumbnail = await generateThumbnail(original);

    const dir = `uploads/${image.originalUrl.split("/")[1] || "cropped"}/${uuidv4()}/`;
    const originalKey = `${dir}original.png`;
    const thumbnailKey = `${dir}thumbnail.webp`;
    const clearedCutKey = clearedKey && clearedCut ? dir + clearedKey.split("/").pop()! : null;
    await Promise.all([
      uploadFile(originalKey, original, "image/png"),
      uploadFile(thumbnailKey, thumbnail, "image/webp"),
      clearedCutKey ? uploadFile(clearedCutKey, clearedCut!, "image/png") : null,
    ]);

    // .png also says it is no longer the vector it came from.
    const name = image.originalFilename.replace(/\.[^.]+$/, "").replace(/-beskuren$/, "");
    const dpi = Math.max(1, Math.round((image.dpiX || 72) * (whole.width / Math.max(1, image.widthPx))));
    const row = await prisma.gangSheetImage.create({
      data: {
        gangSheetId: null,
        originalUrl: originalKey,
        thumbnailUrl: thumbnailKey,
        originalFilename: `${name.slice(0, 120)}-beskuren.png`,
        mimeType: "image/png",
        fileSizeBytes: original.length,
        widthPx: box.width,
        heightPx: box.height,
        dpiX: dpi,
        dpiY: dpi,
        bgRemoved: clearedCutKey !== null,
        bgRemovedUrl: clearedCutKey,
      },
    });
    console.log(
      `[crop] ${row.id} is ${image.id} (${image.originalFilename}) cut from ${whole.width} × ${whole.height} to ${box.width} × ${box.height} px`,
    );

    // No `croppedUrl`: a builder opened before this change leaves the
    // design as it is, rather than showing a cut it would not print.
    return json({
      id: row.id,
      originalUrl: `/api/image/${originalKey}`,
      thumbnailUrl: `/api/image/${thumbnailKey}`,
      bgRemovedUrl: clearedCutKey ? `/api/image/${clearedCutKey}` : undefined,
      filename: row.originalFilename,
      width: box.width,
      height: box.height,
      dpi,
      keptWidth: box.width / whole.width,
      keptHeight: box.height / whole.height,
    });
  } catch (error) {
    console.error("[crop]", error);
    return json({ error: "Crop failed" }, { status: 500 });
  }
};
