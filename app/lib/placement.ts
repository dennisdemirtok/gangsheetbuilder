/**
 * Shared placement/grid math for gang sheet exports.
 *
 * IMPORTANT: This module is imported by BOTH the Remix app (app/lib, app/routes)
 * and the standalone worker (worker/jobs). It must stay free of any
 * server-only / remix-specific / sharp imports so the logic can never drift
 * between the export paths.
 *
 * Placement contract (shared with the editor):
 * - positionX/positionY (mm) = TOP-LEFT of the axis-aligned bounding box of
 *   the placed (possibly rotated) image on the sheet.
 * - displayWidth/displayHeight (mm) = UNROTATED image dimensions.
 * - rotation = degrees clockwise, any float.
 * - flipX/flipY are applied in object space BEFORE rotation (Fabric.js
 *   semantics; sharp's flip()/flop() also run before rotate() in a pipeline).
 */

// Default gap between grid copies in mm (mirrors DEFAULT_MARGIN_MM).
export const DEFAULT_PLACEMENT_GAP_MM = 5;

/**
 * Margin to the film edge in mm. 0 since 2026-12-02: the print shop's
 * 58 cm already allows for its own edge, so designs may use the full width
 * (two 29 cm prints side by side). It was 10, then 5.
 * Mirrored by EDGE_MARGIN_MM in editor/src/utils/layout.ts — change both.
 */
export const EDGE_MARGIN_MM = 0;

/**
 * How far (mm) a copy may reach past the film edge and still print. The
 * editor lets a design touch the edge with 0.5 mm of play for rounding;
 * with no margin such a copy sits on the canvas edge, and the export used
 * to drop it whole. It is nudged back inside instead (see fitOverlay).
 */
export const EDGE_SLACK_MM = 1;

/**
 * Where an overlay of w×h px goes on a canvas, all in px. A copy within
 * `slackPx` of the canvas is nudged back inside, and one a pixel or two
 * wider than the canvas (rounding) is cut to it via `extract`. Further out
 * it returns null and the caller skips the copy, as before.
 */
export function fitOverlay(
  left: number,
  top: number,
  w: number,
  h: number,
  canvasW: number,
  canvasH: number,
  slackPx: number,
): {
  left: number;
  top: number;
  extract: { left: number; top: number; width: number; height: number } | null;
} | null {
  if (
    left < -slackPx ||
    top < -slackPx ||
    left + w > canvasW + slackPx ||
    top + h > canvasH + slackPx
  ) {
    return null;
  }
  const width = Math.min(w, canvasW);
  const height = Math.min(h, canvasH);
  return {
    left: Math.max(0, Math.min(left, canvasW - width)),
    top: Math.max(0, Math.min(top, canvasH - height)),
    extract: width < w || height < h ? { left: 0, top: 0, width, height } : null,
  };
}

export interface PlacementImage {
  positionX: number; // mm, top-left of rotated bounding box
  positionY: number; // mm
  displayWidth: number; // mm, unrotated
  displayHeight: number; // mm, unrotated
  rotation: number; // degrees clockwise
  quantity: number;
  marginMm?: number | null; // per-image gap; defaults to 5mm
  /**
   * Explicit top-left position of every copy, as arranged in the editor.
   * When present this wins over the quantity grid — the grid packs from the
   * top-left ignoring other designs, so two designs with quantity > 1 used
   * to be printed on top of each other.
   */
  placements?: CopyPlacement[] | null;
}

export interface CopyPlacement {
  xMm: number; // top-left of the bounding box for this copy
  yMm: number;
  /**
   * This copy's own rotation (degrees clockwise). The packer turns single
   * copies 90° to save film; copies stored without it use the image's
   * rotation. Every copy used to print at the first copy's rotation, so a
   * turned copy printed upright — on top of its neighbours.
   */
  rotation?: number;
}

export interface PlacementResult {
  bboxWidthMm: number;
  bboxHeightMm: number;
  placements: CopyPlacement[];
  skipped: number; // copies dropped because they exceed the sheet bottom
}

/**
 * Axis-aligned bounding box of a w×h rectangle rotated by `rotationDeg`.
 */
export function rotatedBoundingBox(
  widthMm: number,
  heightMm: number,
  rotationDeg: number,
): { widthMm: number; heightMm: number } {
  const rad = (rotationDeg * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  return {
    widthMm: widthMm * cos + heightMm * sin,
    heightMm: widthMm * sin + heightMm * cos,
  };
}

/**
 * Compute the position of every rendered copy of an image.
 *
 * Quantity grid (byte-identical to the editor):
 *   gap  = image.marginMm ?? 5
 *   cols = max(1, floor((sheetWidthMm - gap) / (bboxW + gap)))
 *   copy i (0-based): x = gap + (i % cols) * (bboxW + gap)
 *                     y = gap + floor(i / cols) * (bboxH + gap)
 *
 * `image.placements` (explicit per-copy positions) takes precedence over
 * the grid entirely; the grid is the fallback for pre-placement records.
 * EXCEPTION: quantity === 1 uses the stored positionX/positionY.
 * Grid copies whose bounding box exceeds the sheet bottom are skipped
 * (counted in `skipped`); the caller should log a warning.
 */
export function computeCopyPlacements(
  image: PlacementImage,
  sheetWidthMm: number,
  sheetHeightMm: number,
): PlacementResult {
  const gap = image.marginMm ?? DEFAULT_PLACEMENT_GAP_MM;
  const bbox = rotatedBoundingBox(
    image.displayWidth,
    image.displayHeight,
    image.rotation,
  );
  const quantity = Math.max(1, Math.floor(image.quantity || 1));

  // Preferred path: print exactly where — and how turned — the editor put
  // each copy.
  if (image.placements && image.placements.length > 0) {
    const placements: CopyPlacement[] = [];
    let skipped = 0;
    for (const copy of image.placements) {
      const rotation = copy.rotation ?? image.rotation;
      const copyBox =
        rotation === image.rotation
          ? bbox
          : rotatedBoundingBox(image.displayWidth, image.displayHeight, rotation);
      if (copy.yMm + copyBox.heightMm > sheetHeightMm + EDGE_SLACK_MM) {
        skipped++;
        continue;
      }
      placements.push({ xMm: copy.xMm, yMm: copy.yMm, rotation });
    }
    return {
      bboxWidthMm: bbox.widthMm,
      bboxHeightMm: bbox.heightMm,
      placements,
      skipped,
    };
  }

  if (quantity === 1) {
    return {
      bboxWidthMm: bbox.widthMm,
      bboxHeightMm: bbox.heightMm,
      placements: [{ xMm: image.positionX, yMm: image.positionY, rotation: image.rotation }],
      skipped: 0,
    };
  }

  const cols = Math.max(
    1,
    Math.floor((sheetWidthMm - gap) / (bbox.widthMm + gap)),
  );

  const placements: CopyPlacement[] = [];
  let skipped = 0;

  for (let i = 0; i < quantity; i++) {
    const xMm = gap + (i % cols) * (bbox.widthMm + gap);
    const yMm = gap + Math.floor(i / cols) * (bbox.heightMm + gap);

    if (yMm + bbox.heightMm > sheetHeightMm) {
      skipped++;
      continue;
    }
    placements.push({ xMm, yMm, rotation: image.rotation });
  }

  return {
    bboxWidthMm: bbox.widthMm,
    bboxHeightMm: bbox.heightMm,
    placements,
    skipped,
  };
}


/**
 * Read the stored per-copy placements off a GangSheetImage row.
 * The column is free-form JSON, so anything malformed falls back to the
 * quantity grid rather than throwing mid-export.
 */
export function parseStoredPlacements(value: unknown): CopyPlacement[] | null {
  if (!Array.isArray(value)) return null;
  const out: CopyPlacement[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const { xMm, yMm, rotation } = entry as { xMm?: unknown; yMm?: unknown; rotation?: unknown };
    if (typeof xMm !== "number" || typeof yMm !== "number") continue;
    if (!Number.isFinite(xMm) || !Number.isFinite(yMm)) continue;
    out.push(
      typeof rotation === "number" && Number.isFinite(rotation)
        ? { xMm, yMm, rotation }
        : { xMm, yMm },
    );
  }
  return out.length > 0 ? out : null;
}

/**
 * Map a stored R2 key for a vector original (EPS/AI/PS) to the
 * Ghostscript-rasterized PNG that the upload route stores alongside it.
 * Raster keys are returned unchanged.
 */
export function resolveRasterKey(key: string): string {
  return key.replace(/\/original\.(eps|ai|ps)$/i, "/converted.png");
}
