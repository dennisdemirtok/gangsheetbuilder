import type { ActionFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { authenticate } from "../shopify.server";
import { uploadFile, storageKey } from "../lib/r2.server";
import { validateFile } from "../lib/file-validation.server";
import {
  extractMetadata,
  eightBitPicture,
  generateThumbnail,
  convertToRaster,
  needsGhostscript,
  trimTransparentEdges,
  renderSvg,
  svgSizePt,
  svgHasPrintSize,
  embedsPictures,
  svgTextFonts,
  isBlank,
} from "../lib/image-processing.server";
import { pxToMm } from "../lib/constants";
import prisma from "../db.server";
import { isOrderedSheet } from "../lib/ordered-sheet.server";
import { isPhoneScreenshot, screenshotWarning } from "../lib/screenshot";
import { v4 as uuidv4 } from "uuid";

/** The sheet a new upload is linked to: the one named, unless it is already ordered. */
async function linkableSheetId(gangSheetId: string | null): Promise<string | null> {
  if (!gangSheetId) return null;
  const sheet = await prisma.gangSheet.findUnique({
    where: { id: gangSheetId },
    select: { shopifyOrderId: true, status: true },
  });
  if (sheet && isOrderedSheet(sheet)) {
    console.warn(`[upload] gang sheet ${gangSheetId} already belongs to an order; design left unlinked`);
    return null;
  }
  return gangSheetId;
}

/**
 * Handle image upload via multipart/form-data.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  try {
    const { session } = await authenticate.public.appProxy(request);

    if (!session) {
      return json({ error: "Unauthorized" }, { status: 401 });
    }

    const formData = await request.formData();
    const fileEntry = formData.get("file");
    const sessionId = formData.get("sessionId") as string;
    const gangSheetId = formData.get("gangSheetId") as string;

    if (!fileEntry || !(fileEntry instanceof File)) {
      return json({ error: "Missing file" }, { status: 400 });
    }

    if (!sessionId) {
      return json({ error: "Missing sessionId" }, { status: 400 });
    }

    const arrayBuffer = await fileEntry.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const filename = fileEntry.name || "unknown";

    // Validate file
    const validation = await validateFile(buffer, filename);
    if (!validation.valid) {
      return json({ error: validation.error }, { status: 400 });
    }

    // Convert EPS/AI/PDF to PNG via Ghostscript if needed
    let processBuffer: Buffer = buffer;
    let convertedFromVector = false;
    if (needsGhostscript(filename)) {
      try {
        console.log("Converting EPS/AI/PDF to PNG via Ghostscript:", filename);
        processBuffer = await convertToRaster(buffer, filename, 300);
        convertedFromVector = true;
        console.log("Conversion successful:", processBuffer.length, "bytes");
      } catch (convErr) {
        console.error("Ghostscript conversion failed:", convErr);
        // Continue with original buffer — metadata will be limited
      }
    } else if (/\.svg$/i.test(filename)) {
      // An SVG has no pixel size of its own; drawn at sharp's default it
      // was a few hundred pixels and printed soft. Render it like an EPS:
      // 300 DPI of its own size, at most 8000 px on the long side. The
      // export draws it again from the SVG at the size it is printed.
      try {
        const size = await svgSizePt(buffer);
        const longSideIn = (Math.max(size.width, size.height) || 1000) / 72;
        processBuffer = await renderSvg(buffer, Math.max(72, Math.min(300, 8000 / longSideIn)));
        convertedFromVector = true;
      } catch (svgErr) {
        console.error("SVG rasterization failed:", svgErr);
      }
    }

    // A 16-bit picture prints from an 8-bit copy: sharp gets its colours
    // wrong in every later step otherwise (see eightBitPicture).
    const eightBit = await eightBitPicture(processBuffer);
    const madeEightBit = eightBit !== processBuffer;
    processBuffer = eightBit;

    // Cut empty transparent margins: the customer sizes the file, and the
    // margin used to shrink the printed logo and take film.
    let trimmedEdges = false;
    try {
      const t = await trimTransparentEdges(processBuffer);
      if (t.trimmed) {
        processBuffer = t.buffer;
        trimmedEdges = true;
      }
    } catch (trimErr) {
      console.warn("Trim failed, keeping the file as uploaded:", trimErr);
    }

    // Extract metadata from the (possibly converted) buffer
    let metadata;
    let measured = true;
    try {
      metadata = await extractMetadata(processBuffer);
    } catch {
      measured = false;
      metadata = {
        width: 1000, height: 1000, dpiX: 300, dpiY: 300,
        format: validation.extension || "unknown",
        hasAlpha: false, hasWhiteBackground: false, backgroundColor: null,
        colorSpace: "srgb", channels: 3, fileSize: buffer.length,
      };
    }

    // Generate IDs and keys
    const imageId = uuidv4();
    const ext = validation.extension || "png";
    const originalKey = storageKey(sessionId, imageId, "original", ext);
    const thumbnailKey = storageKey(sessionId, imageId, "thumbnail", "webp");
    // Also store the converted PNG if it was vector
    // The PNG the design prints from, when it is not the upload itself: a
    // rendered vector, a file whose empty edges were cut away, or a 16-bit
    // picture made 8-bit.
    const usesConverted = convertedFromVector || trimmedEdges || madeEightBit;
    const convertedKey = usesConverted
      ? storageKey(sessionId, imageId, "converted", "png")
      : null;

    // Generate thumbnail from the processable buffer
    let thumbnail: Buffer;
    try {
      thumbnail = await generateThumbnail(processBuffer);
    } catch {
      const sharpMod = (await import("sharp")).default;
      thumbnail = await sharpMod({ create: { width: 200, height: 200, channels: 4, background: { r: 200, g: 200, b: 200, alpha: 1 } } }).webp().toBuffer();
    }
    const uploads = [
      uploadFile(originalKey, buffer, validation.mimeType!),
      uploadFile(thumbnailKey, thumbnail, "image/webp"),
    ];
    if (convertedKey) {
      uploads.push(uploadFile(convertedKey, processBuffer, "image/png"));
    }
    await Promise.all(uploads);

    // For vector files (EPS/AI/PS/PDF/SVG), point originalUrl at the rasterized PNG —
    // sharp cannot read the raw vector, and exports/proxy must serve a raster.
    // The raw vector is still stored under originalKey for archival.
    const renderableKey = convertedKey ?? originalKey;

    // Return thumbnail as base64 data URL — guaranteed to work, no CORS issues
    const thumbnailBase64 = `data:image/webp;base64,${thumbnail.toString("base64")}`;
    const originalUrlFull = `/api/image/${renderableKey}`;

    // Save to database. Not onto an ordered sheet: a builder opened from
    // "Redigera arket" after checkout still names it. Unlinked, the design
    // goes to whichever sheet saves it next, here the new one put in the cart.
    const image = await prisma.gangSheetImage.create({
      data: {
        gangSheetId: await linkableSheetId(gangSheetId),
        originalUrl: renderableKey,
        thumbnailUrl: thumbnailKey,
        originalFilename: filename,
        mimeType: validation.mimeType!,
        fileSizeBytes: buffer.length,
        widthPx: metadata.width,
        heightPx: metadata.height,
        dpiX: metadata.dpiX,
        dpiY: metadata.dpiY,
      },
    });

    // The size the file was made at, when it says so: the page of a PDF
    // (an AI saved as PDF too), an SVG with a print size, a picture saved
    // at print resolution. The builder starts the design there instead of
    // inside 10 × 10 cm, where a logo drawn 40 cm wide started and then
    // warned of low DPI when made 40 cm again. Against the sizes customers
    // chose from July to November 2026 these were right more often than
    // 10 cm; an EPS's own size, mostly from brand kits, was not. 72, 96 or
    // 144 DPI is a screen's.
    const nameExt = (filename.split(".").pop() || "").toLowerCase();
    const sizeMm = { width: pxToMm(metadata.width, metadata.dpiX), height: pxToMm(metadata.height, metadata.dpiX) };
    const madeAtSize =
      measured &&
      (!convertedFromVector
        ? metadata.dpiX >= 200
        : nameExt === "svg"
          ? svgHasPrintSize(buffer, sizeMm.width)
          : validation.mimeType === "application/pdf");

    // Build warnings array. The DPI a picture carries is not a warning of
    // its own: "Låg upplösning (72 DPI)" came up for nearly every upload,
    // also 4000 px ones. The builder shows the DPI at the size chosen.
    const warnings: string[] = [];

    if (metadata.hasWhiteBackground) {
      warnings.push(
        "Bilden verkar ha en vit bakgrund. Använd 'Ta bort BG' för bästa resultat.",
      );
    }

    // Looked for in the thumbnail: the same picture, small.
    if (await isBlank(thumbnail).catch(() => false)) {
      warnings.push(`${filename} ser tom ut: det finns inget att trycka i filen. Spara om den och ladda upp den igen.`);
    }

    // Text the SVG keeps as text, not outlines, is drawn in a stand-in font
    // here and in the print file, sometimes as symbols (#1154).
    const textFonts = nameExt === "svg" ? svgTextFonts(buffer) : null;
    if (textFonts) {
      warnings.push(
        `${filename}: Texten i din SVG är inte konverterad till konturer — typsnittet kan bli fel. Konvertera texten till konturer (Create outlines) och ladda upp igen.`,
      );
    }

    // The whole phone screen prints, clock and search bar too.
    if (measured && !convertedFromVector && isPhoneScreenshot(metadata.width, metadata.height)) {
      warnings.push(screenshotWarning(filename));
    }

    return json({
      id: image.id,
      imageId,
      originalUrl: originalUrlFull,
      thumbnailUrl: thumbnailBase64,
      width: metadata.width,
      height: metadata.height,
      dpiX: metadata.dpiX,
      dpiY: metadata.dpiY,
      filename,
      hasAlpha: metadata.hasAlpha,
      hasWhiteBackground: metadata.hasWhiteBackground,
      // Any solid background (white, black, a colour): the guide offers to take it off.
      backgroundColor: metadata.backgroundColor ?? null,
      format: metadata.format,
      // Printed size in mm as the file gives it, or null; see madeAtSize.
      fileSizeMm: madeAtSize ? sizeMm : null,
      // Shapes only: drawn again at the size it prints, so never soft.
      vector: convertedFromVector && !embedsPictures(buffer, nameExt),
      // Live <text> in an SVG, and the fonts it names; see svgTextFonts.
      liveText: Boolean(textFonts),
      liveTextFonts: textFonts ?? [],
      warnings,
    });
  } catch (error) {
    console.error("Upload error:", error);
    return json(
      { error: `Upload failed: ${(error as Error).message}` },
      { status: 500 },
    );
  }
};
