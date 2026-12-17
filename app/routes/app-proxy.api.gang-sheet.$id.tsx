import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { authenticate } from "../shopify.server";
import { Prisma } from "@prisma/client";
import prisma from "../db.server";
import { designFile } from "../lib/design-row.server";
import { getPresignedDownloadUrl } from "../lib/r2.server";
import { isOrderedSheet, orderedSheetRefusal } from "../lib/ordered-sheet.server";

/**
 * Get, update or save a specific gang sheet.
 */
export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  try {
    const { session } = await authenticate.public.appProxy(request);
    if (!session) return json({ error: "Unauthorized" }, { status: 401 });

    const gangSheet = await prisma.gangSheet.findUnique({
      where: { id: params.id },
      include: { images: true },
    });

    if (!gangSheet || gangSheet.shopDomain !== session.shop) {
      return json({ error: "Not found" }, { status: 404 });
    }

    const imagesWithUrls = await Promise.all(
      gangSheet.images.map(async (img) => ({
        ...img,
        thumbnailPresignedUrl: img.thumbnailUrl
          ? await getPresignedDownloadUrl(img.thumbnailUrl).catch(() => null)
          : null,
      })),
    );

    return json({
      gangSheet: { ...gangSheet, images: imagesWithUrls },
    });
  } catch (error) {
    console.error("Gang sheet get error:", error);
    return json({ error: "Failed to load gang sheet" }, { status: 500 });
  }
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  try {
    const { session } = await authenticate.public.appProxy(request);
    if (!session) return json({ error: "Unauthorized" }, { status: 401 });

    const gangSheetId = params.id!;

    const gangSheet = await prisma.gangSheet.findUnique({
      where: { id: gangSheetId },
    });

    if (!gangSheet || gangSheet.shopDomain !== session.shop) {
      return json({ error: "Not found" }, { status: 404 });
    }

    if (request.method !== "PUT" && request.method !== "PATCH") {
      return json({ error: "Method not allowed" }, { status: 405 });
    }

    // Paid for: nothing on it changes, not its size, its designs or which
    // rows it prints from. The builder puts a new sheet in the cart instead.
    if (isOrderedSheet(gangSheet)) {
      return orderedSheetRefusal(gangSheetId, "gang-sheet");
    }

    const body = await request.json();
    const { canvasStateJson, filmType, widthMm, heightMm, images, status } =
      body;

    // Refused before anything is stored: cut to the limit without a word,
    // the customer paid for copies that were never printed.
    if (Array.isArray(images) && images.some((img) => img?.placements?.length > MAX_PLACEMENTS)) {
      return json(
        {
          error: `Högst ${MAX_PLACEMENTS} kopior av samma motiv får plats på ett ark. Dela upp dem på två ark.`,
          code: "too_many_copies",
        },
        { status: 400 },
      );
    }

    // Update gang sheet metadata
    const updated = await prisma.gangSheet.update({
      where: { id: gangSheetId },
      data: {
        ...(canvasStateJson !== undefined && { canvasStateJson }),
        ...(filmType !== undefined && { filmType }),
        ...(widthMm !== undefined && { widthMm }),
        ...(heightMm !== undefined && { heightMm }),
        ...(status !== undefined && { status }),
        ...(images !== undefined && { imagesCount: images.length }),
      },
    });

    // Update image positions AND link them to this gang sheet
    if (images && Array.isArray(images)) {
      const sentIds = images
        .map((img: { id?: unknown }) => img?.id)
        .filter((id: unknown): id is string => typeof id === "string" && id.length > 0);
      const rows = new Map(
        (await prisma.gangSheetImage.findMany({ where: { id: { in: sentIds } } })).map((row) => [row.id, row]),
      );
      // Rows on this sheet the editor doesn't name: copies made for it by
      // an earlier save (see below), or designs no longer on it.
      const spares = await prisma.gangSheetImage.findMany({
        where: { gangSheetId, id: { notIn: sentIds } },
        orderBy: { createdAt: "asc" },
      });
      // The rows this sheet prints from once saved.
      const keptIds = new Set<string>();
      const handled = new Set<string>();

      for (const img of images) {
        if (!img.id || handled.has(img.id)) continue;
        handled.add(img.id);
        const row = rows.get(img.id);
        if (!row) {
          // Image might not exist in DB (e.g. duplicated locally)
          console.warn(`[gang-sheet] ${gangSheetId}: image ${img.id} not found, skipped`);
          continue;
        }

        // The editor sends every copy's own position. Store them so the
        // export prints the arrangement the customer actually saw instead
        // of re-deriving a grid that ignores the other designs.
        const placements = sanitizePlacements(img.placements);
        const layout = {
          gangSheetId: gangSheetId, // ALWAYS link to this gang sheet
          positionX: img.positionX,
          positionY: img.positionY,
          displayWidth: img.displayWidth,
          displayHeight: img.displayHeight,
          rotation: img.rotation || 0,
          flipX: img.flipX || false,
          flipY: img.flipY || false,
          quantity: placements ? placements.length : img.quantity || 1,
          placementsJson: placements ?? Prisma.DbNull,
          // Which version prints: the editor says whether the customer
          // kept the background-free one. Older editors don't send it.
          ...(typeof img.useBgRemoved === "boolean" ? { bgRemoved: img.useBgRemoved } : {}),
        };

        // A duplicated sheet keeps the original's dbIds, so both sheets
        // send the same row. Taking it moved the design off the sheet saved
        // first, which then printed without it. When another sheet has
        // placed the row, this sheet gets its own copy instead: the one an
        // earlier save made, or a new one. File fields come from the row on
        // every save, since a removed background or a crop only reaches it.
        // A row placed nowhere is just where it was uploaded: take it.
        const placedElsewhere =
          row.gangSheetId !== null &&
          row.gangSheetId !== gangSheetId &&
          (row.placementsJson !== null || row.positionX !== null);
        try {
          if (!placedElsewhere) {
            keptIds.add(row.id);
            await prisma.gangSheetImage.update({ where: { id: row.id }, data: layout });
            continue;
          }
          const data = { ...designFile(row), ...layout };
          const spare = spares.findIndex((s) => s.originalUrl === row.originalUrl);
          if (spare >= 0) {
            const [copy] = spares.splice(spare, 1);
            keptIds.add(copy!.id);
            await prisma.gangSheetImage.update({ where: { id: copy!.id }, data });
          } else {
            const copy = await prisma.gangSheetImage.create({ data });
            keptIds.add(copy.id);
            console.log(`[gang-sheet] ${gangSheetId}: own copy ${copy.id} of ${row.id} (placed on ${row.gangSheetId})`);
          }
        } catch (imgErr) {
          console.warn(`Failed to update image ${img.id}:`, imgErr);
        }
      }

      // The editor sends the whole sheet, so a design it leaves out is not
      // on it. Without this, one the customer deleted or changed after an
      // earlier "add to cart" (an edited text is a new upload) kept its old
      // positions here and printed on top of the new layout: #1077 got 17
      // stray "KMF", #1082 111 old "Linneryd". Compared with the rows kept
      // above, not the ids sent, so a copy made for this sheet stays on it.
      const { count } = await prisma.gangSheetImage.updateMany({
        where: { gangSheetId, id: { notIn: [...keptIds] } },
        data: { gangSheetId: null },
      });
      if (count > 0) {
        console.log(`[gang-sheet] ${gangSheetId}: unlinked ${count} design(s) no longer on the sheet`);
      }
    }

    // Verify images are now linked
    const linkedCount = await prisma.gangSheetImage.count({
      where: { gangSheetId },
    });

    return json({
      gangSheet: updated,
      linkedImages: linkedCount,
    });
  } catch (error) {
    console.error("Gang sheet update error:", error);
    return json(
      { error: `Failed to save: ${(error as Error).message}` },
      { status: 500 },
    );
  }
};


/** Most copies of one design on a sheet; MAX_COPIES in editor/src/config/sheets.ts is the same. */
const MAX_PLACEMENTS = 5000;

/**
 * Keep only well-formed {xMm, yMm} entries. Returns null when the client
 * sent nothing usable, which makes the export fall back to the grid.
 */
function sanitizePlacements(
  value: unknown,
): { xMm: number; yMm: number; rotation?: number }[] | null {
  if (!Array.isArray(value)) return null;
  const out: { xMm: number; yMm: number; rotation?: number }[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const { xMm, yMm, rotation } = entry as { xMm?: unknown; yMm?: unknown; rotation?: unknown };
    if (typeof xMm !== "number" || typeof yMm !== "number") continue;
    if (!Number.isFinite(xMm) || !Number.isFinite(yMm)) continue;
    // Each copy's own rotation: the packer turns single copies 90°.
    out.push(
      typeof rotation === "number" && Number.isFinite(rotation)
        ? { xMm, yMm, rotation: ((rotation % 360) + 360) % 360 }
        : { xMm, yMm },
    );
  }
  return out.length > 0 ? out : null;
}
