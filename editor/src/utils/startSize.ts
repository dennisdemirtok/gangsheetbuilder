import { SHEET_WIDTH_MM } from "../config/sheets";
import { EDGE_MARGIN_MM } from "./layout";

/** A fresh design that says nothing of its size fits in 10 × 10 cm. */
export const DEFAULT_BOX_MM = { w: 100, h: 100 };

/** The widest a design prints: the film less its edge margins. */
const PRINTABLE_WIDTH_MM = SHEET_WIDTH_MM - 2 * EDGE_MARGIN_MM;

/**
 * The size a fresh upload starts at, in mm: the size the file was made at
 * when it gives one (the upload's `fileSizeMm`), narrowed to the film. A
 * logo drawn 40 cm wide used to start at 10 cm, and made 40 cm again it
 * warned of low DPI. Without a size of its own, or under 3 cm, a design
 * fits inside 10 × 10 cm as before.
 */
export function startSizeMm(
  fileSizeMm: { width: number; height: number } | null | undefined,
  widthPx: number,
  heightPx: number,
): { width: number; height: number; fromFile: boolean } {
  const ratio = heightPx / Math.max(1, widthPx);
  if (fileSizeMm && Math.max(fileSizeMm.width, fileSizeMm.height) >= 30) {
    const width = Math.min(fileSizeMm.width, PRINTABLE_WIDTH_MM);
    return { width, height: width * ratio, fromFile: true };
  }
  const width = Math.min(DEFAULT_BOX_MM.w, DEFAULT_BOX_MM.h / ratio);
  return { width, height: width * ratio, fromFile: false };
}

/**
 * The size the file is saved at, in mm: its pixels at the DPI it carries
 * (72 when it says none), as Photoshop and Illustrator show it. An EPS,
 * PDF or SVG comes back from the upload drawn at 300 DPI of its own size,
 * so this is the size it was drawn at. Narrowed to the film, at least 1 cm.
 *
 * "Originalstorlek" in the guide. startSizeMm leaves EPS and low-DPI files
 * in the 10 cm box, which is right for most customers, but one who draws
 * every EPS at print size typed each width again by hand.
 */
export function savedSizeMm(widthPx: number, heightPx: number, dpi: number): { width: number; height: number } {
  const ratio = heightPx / Math.max(1, widthPx);
  const own = (widthPx / (dpi > 0 ? dpi : 72)) * 25.4;
  const width = Math.max(10, Math.min(own, PRINTABLE_WIDTH_MM));
  return { width, height: width * ratio };
}

/** The customer chose to start every upload at the size it is saved at. */
const FILE_SIZE_KEY = "gangsheet-file-size";

export function prefersFileSize(): boolean {
  try {
    return localStorage.getItem(FILE_SIZE_KEY) === "1";
  } catch {
    return false;
  }
}

export function setPrefersFileSize(on: boolean): void {
  try {
    if (on) localStorage.setItem(FILE_SIZE_KEY, "1");
    else localStorage.removeItem(FILE_SIZE_KEY);
  } catch {
    // Private mode: the choice holds for this visit only.
  }
}
