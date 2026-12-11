import { renderTextAtHeight, type TextSpec } from "../utils/textRender";
import { buildPlacementsPayload, ensureGangSheet, prepareForCart, saveGangSheet, uploadImage } from "../services/api";
import { INK_GAP_MM, layoutRows, rowSheetHeightMm, textPadMm } from "../utils/rowLayout";
import type { Price } from "./data";

/**
 * From a team package to a cart.
 *
 * The shirts and the press are ordinary cart lines. The logos, club and
 * sponsors, the back figures (printed, there is no stock) and the small
 * front numbers go on one gang sheet
 * the print shop prints once and cuts up, the way Namn och Siffror does it
 * (`_nn`): a cart line per logo and one for the front numbers, all pointing
 * at that sheet, quantity = pieces.
 */

const SHEET_WIDTH_MM = 580;
const SHEET_MAX_MM = 10000;

/**
 * A piece for the sheet: a logo (the club's or the customer's file, printed
 * `widthCm` wide) or a front number drawn from the font at `heightCm`.
 */
export interface Piece {
  key: string;
  /** For the cart line: "Sundsvalls HK", "Sponsor 1", "13". */
  label: string;
  count: number;
  price: Price;
  /** Cart line properties shown to the customer and the print shop. */
  properties: Record<string, string>;
  /** Pieces with the same line share one cart line (all front numbers). */
  line?: string;
  file?: () => Promise<File>;
  widthCm?: number;
  /** Set when the customer typed a height: printed this high, the width follows. */
  heightCm?: number;
  text?: { spec: TextSpec; heightCm: number };
  /** The drawn file's name before the label: "siffra" for a back figure, else "nummer". */
  fileStem?: string;
}

/** One row group per logo; drawn numbers by kind and height. */
function groupOf(p: Piece): string {
  return p.text ? `${p.fileStem ?? "nummer"}|${p.text.heightCm}` : `logo|${p.key}`;
}

function rankOf(p: Piece): number {
  if (!p.text) return 0;
  return p.fileStem === "siffra" ? 2 : 1;
}

function valueOf(p: Piece): number {
  return p.text && /^\d+$/.test(p.label) ? parseInt(p.label, 10) : 0;
}

async function drawText(piece: Piece): Promise<{ file: File; mmPerPx: number }> {
  const drawn = await renderTextAtHeight(piece.text!.spec, piece.text!.heightCm * 10);
  if (!drawn) throw new Error(`Kunde inte rita ${piece.label}`);
  const blob: Blob | null = await new Promise((r) => drawn.canvas.toBlob(r, "image/png"));
  if (!blob) throw new Error(`Kunde inte spara ${piece.label}`);
  return { file: new File([blob], `${piece.fileStem ?? "nummer"}-${piece.label}.png`, { type: "image/png" }), mmPerPx: drawn.mmPerPx };
}

/** A line that is not printed: a shirt, the press. */
export interface CartLine {
  variantId: string;
  quantity: number;
  properties?: Record<string, string>;
}

export interface OrderProgress {
  step: "draw" | "upload" | "sheet" | "cart";
  done: number;
  total: number;
}

function sessionId(): string {
  const fresh = () => "team_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  try {
    const key = "gs-team-session";
    const found = sessionStorage.getItem(key);
    if (found) return found;
    const id = fresh();
    sessionStorage.setItem(key, id);
    return id;
  } catch {
    return fresh();
  }
}

/** A club logo saved in Shopify, fetched so it can go on the sheet like an upload. */
export async function fileFromUrl(url: string, name: string): Promise<File> {
  const res = await fetch(url, { mode: "cors" });
  if (!res.ok) throw new Error(`Kunde inte hämta loggan för ${name}`);
  const blob = await res.blob();
  const ext = /png/.test(blob.type) ? "png" : /svg/.test(blob.type) ? "svg" : "jpg";
  return new File([blob], `${name.replace(/[^\wåäöÅÄÖ-]+/g, "_").slice(0, 32) || "logga"}.${ext}`, { type: blob.type || "image/png" });
}

interface Uploaded {
  dbId: string;
  widthMm: number;
  heightMm: number;
}

/**
 * Fetch each logo once, upload it, lay every copy out on one sheet and put
 * the plain lines and the logo lines in the cart.
 */
export async function orderTeam(
  pieces: Piece[],
  plain: CartLine[],
  onProgress: (p: OrderProgress) => void,
): Promise<void> {
  const printed = pieces.filter((p) => p.count > 0);
  const items: Array<{ id: string; quantity: number; properties?: Record<string, string> }> = plain
    .filter((l) => l.quantity > 0)
    .map((l) => ({ id: l.variantId, quantity: l.quantity, ...(l.properties ? { properties: l.properties } : {}) }));

  if (printed.length > 0) {
    const session = sessionId();
    onProgress({ step: "draw", done: 0, total: printed.length });
    const gsId = await ensureGangSheet(session, SHEET_WIDTH_MM, 1000, "standard", null);

    const uploaded = new Map<string, Uploaded>();
    const queue = [...printed];
    let done = 0;
    const worker = async () => {
      while (queue.length > 0) {
        const piece = queue.shift()!;
        let file: File;
        let mmPerPx: number | null = null;
        if (piece.text) ({ file, mmPerPx } = await drawText(piece));
        else file = await piece.file!();
        onProgress({ step: "upload", done, total: printed.length });
        const result = await uploadImage(file, session, gsId);
        const w = Number(result.width) || 1;
        const h = Number(result.height) || 1;
        // A logo is ordered by width or height; the server trims empty
        // edges, so the size is applied to what it kept.
        const perPx = mmPerPx ?? (piece.heightCm ? (piece.heightCm * 10) / h : ((piece.widthCm ?? 5) * 10) / w);
        uploaded.set(piece.key, { dbId: String(result.id), widthMm: w * perPx, heightMm: h * perPx });
        done++;
        onProgress({ step: "upload", done, total: printed.length });
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, printed.length) }, worker));

    onProgress({ step: "sheet", done, total: printed.length });
    // Rows the print shop can cut along (rowLayout): each logo, then the
    // front numbers, then the back figures, numbers and figures counting up.
    const copies = [...printed]
      .map((p, i) => ({ p, i }))
      .sort((a, b) => rankOf(a.p) - rankOf(b.p) || (a.p.text?.heightCm ?? 0) - (b.p.text?.heightCm ?? 0) || valueOf(a.p) - valueOf(b.p) || a.i - b.i)
      .flatMap(({ p }) => Array.from({ length: p.count }, (_, i) => ({ p, id: `${p.key}#${i}` })));
    const fit = layoutRows(
      copies.map((c) => {
        const u = uploaded.get(c.p.key)!;
        const padMm = c.p.text ? textPadMm(u.heightMm, c.p.text.heightCm * 10) : 0;
        // Front numbers ("12", "13") a quarter of their height apart, more than between their digits.
        const inkGapMm = c.p.text && c.p.fileStem !== "siffra" ? Math.max(INK_GAP_MM, (c.p.text.heightCm * 10) / 4) : INK_GAP_MM;
        return { id: c.id, group: groupOf(c.p), w: u.widthMm, h: u.heightMm, padMm, inkGapMm };
      }),
      { widthMm: SHEET_WIDTH_MM, heightMm: SHEET_MAX_MM },
    );
    if (fit.placements.size < copies.length) {
      throw new Error("Allt får inte plats på ett ark (10 m). Dela upp beställningen i två.");
    }
    const heightMm = rowSheetHeightMm(fit.bottomMm, SHEET_MAX_MM);
    const images = copies.map((c) => {
      const u = uploaded.get(c.p.key)!;
      const at = fit.placements.get(c.id)!;
      return {
        id: c.id,
        dbId: u.dbId,
        positionX: at.x,
        positionY: at.y,
        displayWidth: u.widthMm,
        displayHeight: u.heightMm,
        rotation: at.rotated ? 90 : 0,
        flipX: false,
        flipY: false,
        marginMm: INK_GAP_MM,
        bgRemovedUrl: undefined,
      };
    });
    await saveGangSheet(gsId, buildPlacementsPayload(images as any, { widthMm: SHEET_WIDTH_MM, heightMm }, "standard"));
    const cartData = await prepareForCart(gsId, null);

    onProgress({ step: "cart", done, total: printed.length });
    // Each logo on a line of its own, so the cart says which is which; the
    // front numbers together on one.
    const lines = new Map<string, { price: Price; count: number; properties: Record<string, string> }>();
    for (const p of printed) {
      const key = p.line ?? p.key;
      const found = lines.get(key);
      if (found) found.count += p.count;
      else lines.set(key, { price: p.price, count: p.count, properties: p.properties });
    }
    for (const line of lines.values()) {
      items.push({
        id: line.price.variantId,
        quantity: line.count,
        properties: { ...line.properties, ...cartData.properties, _gang_sheet_id: gsId, _nn: "1" },
      });
    }
  }

  onProgress({ step: "cart", done: 0, total: 0 });
  const root = (window as any).Shopify?.routes?.root || "/";
  const res = await fetch(`${root}cart/add.js`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ items }),
  });
  if (!res.ok) {
    let message = "Varukorgen svarade inte. Försök igen om en stund.";
    try {
      const body = await res.json();
      if (body?.description) message = String(body.description);
    } catch {
      /* keep the generic message */
    }
    throw new Error(message);
  }
}
