/**
 * Rows for a sheet the print shop cuts up by hand: Namn och Siffror and the
 * team page.
 *
 * The packer (packing.ts) nests designs anywhere and may turn them to save
 * film: pieces of every kind mixed together, the same figure spread over
 * the sheet, 4 mm between files. Here:
 * - every group (one kind and size: all 20 cm figures, all 5 cm names, one
 *   logo) starts a row of its own;
 * - the pieces stay upright, in the order given (figures 0-9, numbers
 *   counting up), so the sheet can be checked against the order;
 * - there is at least INK_GAP_MM of clear film between two prints and
 *   INK_EDGE_MM to the edge, measured on the print, not on the file: a
 *   drawn 20 cm figure has 8.5 mm of transparent edge of its own, a 5 cm
 *   name 2 mm. Side by side, a piece may ask for more (inkGapMm): 15 mm
 *   between two 5 cm names is a word space, and "ANDERSSON BERG" read as
 *   one name.
 */

export interface RowItem {
  id: string;
  /** Pieces of one group share rows; a new group starts a new row. */
  group: string;
  w: number;
  h: number;
  /** Transparent edge around the print inside the file (mm). */
  padMm?: number;
  /** Clear film wanted to its neighbours in the row (mm), at least INK_GAP_MM. */
  inkGapMm?: number;
}

export interface RowOutcome {
  placements: Map<string, { x: number; y: number; rotated: boolean }>;
  /** Did not fit: wider than the film, or below the end of the sheet (and everything after it). */
  overflow: string[];
  /** Lowest printed point, from the top of the sheet (mm). */
  bottomMm: number;
}

/** Clear film between two prints. */
export const INK_GAP_MM = 15;
/** Clear film between a print and the long edges of the sheet. */
export const INK_EDGE_MM = 10;
/** Files never closer than this, whatever their transparent edges. */
const MIN_FILE_GAP_MM = 2;

const gapBetween = (padA: number, padB: number, ink = INK_GAP_MM) =>
  Math.max(MIN_FILE_GAP_MM, Math.max(ink, INK_GAP_MM) - padA - padB);

export function layoutRows(items: RowItem[], sheet: { widthMm: number; heightMm: number }): RowOutcome {
  const placements: RowOutcome["placements"] = new Map();
  const overflow: string[] = [];
  let row: { y: number; x: number; h: number; pad: number; lastPad: number; lastInk: number; group: string } | null = null;
  /** The row before the current one: where the next row may start. */
  let above: { bottom: number; pad: number } | null = null;
  let bottom = 0;
  let full = false;

  for (const it of items) {
    const pad = Math.min(it.padMm ?? 0, it.w / 2, it.h / 2);
    const left = Math.max(0, INK_EDGE_MM - pad);
    const right = sheet.widthMm - left;
    if (full || left + it.w > right) {
      overflow.push(it.id);
      continue;
    }
    const ink = it.inkGapMm ?? INK_GAP_MM;
    const side = row ? gapBetween(row.lastPad, pad, Math.max(row.lastInk, ink)) : 0;
    let x: number;
    if (row && row.group === it.group && row.x + side + it.w <= right) {
      x = row.x + side;
    } else {
      if (row) above = { bottom: row.y + row.h, pad: row.pad };
      const y: number = above ? above.bottom + gapBetween(above.pad, pad) : Math.max(0, INK_EDGE_MM - pad);
      row = { y, x: 0, h: 0, pad, lastPad: pad, lastInk: ink, group: it.group };
      x = left;
    }
    // Past the end of the sheet: this and the rest go on the next one, in order.
    if (row.y + it.h - pad > sheet.heightMm - INK_EDGE_MM) {
      full = true;
      overflow.push(it.id);
      continue;
    }
    placements.set(it.id, { x, y: row.y, rotated: false });
    row.x = x + it.w;
    row.h = Math.max(row.h, it.h);
    row.pad = Math.min(row.pad, pad);
    row.lastPad = pad;
    row.lastInk = ink;
    bottom = Math.max(bottom, row.y + it.h - pad);
  }
  return { placements, overflow, bottomMm: bottom };
}

/** Sheet length for a row layout: the last print, the edge, up to whole decimetres. */
export function rowSheetHeightMm(bottomMm: number, maxMm: number): number {
  return Math.min(maxMm, Math.ceil((bottomMm + INK_EDGE_MM) / 100) * 100);
}

/** A drawn text file's transparent edge: half of what it has beyond the letter height. */
export function textPadMm(fileHeightMm: number, letterHeightMm: number): number {
  return Math.max(0, (fileHeightMm - letterHeightMm) / 2);
}
