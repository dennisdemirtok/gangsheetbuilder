/**
 * Namn och Siffror: does each sheet hold the pieces the order paid for?
 *
 * The names page draws every piece onto one sheet and adds a cart line per
 * kind and size (Namn 5 cm × 7, Nummer 10 cm × 21, ...), all pointing at it.
 * Intake prints the sheet once, so a quantity changed in the cart never
 * reached the sheet: #1342 paid for 7 ESLÖV and the sheet held 1. The cart
 * now locks those quantities; this check catches anything that still gets
 * through (an old cart, a line removed, /cart/change.js) and puts it on the
 * order page and in the shop's mailbox before the sheet goes to print.
 */
import prisma from "../db.server";
import { mailFrom, sendMail } from "./mailer.server";
import { digestRecipient } from "./stuck-shipments.server";

export type PieceKind = "namn" | "nummer" | "initialer" | "siffra" | "logga";

const KIND_LABEL: Record<PieceKind, string> = {
  namn: "Namn",
  nummer: "Nummer",
  initialer: "Initialer",
  siffra: "Siffror",
  logga: "Loggor",
};

/**
 * The kind a cart line pays for, from its variant: "Namn 5 cm", "Nummer 10 cm",
 * "Logga 15 cm", or a printed back figure "Arena 20 cm / Vit / 7".
 */
export function lineKind(variantTitle: string | null | undefined): PieceKind | null {
  const v = (variantTitle || "").trim().toLowerCase();
  if (v.startsWith("namn")) return "namn";
  if (v.startsWith("nummer")) return "nummer";
  if (v.startsWith("initialer")) return "initialer";
  if (v.startsWith("logga")) return "logga";
  if (/^.+\s\d+\s*cm\s*\/.+\/\s*\d$/.test(v)) return "siffra";
  return null;
}

/** The kind of a piece on the sheet, from the file the page drew ("namn-UKA.png", "siffra-7.png"); anything else is a logo. */
export function pieceKind(filename: string): PieceKind {
  const m = /^(namn|nummer|initialer|siffra)-/i.exec(filename);
  return m ? (m[1].toLowerCase() as PieceKind) : "logga";
}

export interface CountMismatch {
  kind: PieceKind;
  paid: number;
  onSheet: number;
}

/** Kinds whose paid count differs from the pieces on the sheet. */
export function compareCounts(
  lines: Array<{ variantTitle: string | null | undefined; quantity: number }>,
  images: Array<{ originalFilename: string; quantity: number }>,
): CountMismatch[] {
  const paid = new Map<PieceKind, number>();
  for (const l of lines) {
    const kind = lineKind(l.variantTitle);
    if (kind) paid.set(kind, (paid.get(kind) ?? 0) + l.quantity);
  }
  const onSheet = new Map<PieceKind, number>();
  for (const im of images) {
    const kind = pieceKind(im.originalFilename);
    onSheet.set(kind, (onSheet.get(kind) ?? 0) + im.quantity);
  }
  const kinds = new Set<PieceKind>([...paid.keys(), ...onSheet.keys()]);
  return [...kinds]
    .map((kind) => ({ kind, paid: paid.get(kind) ?? 0, onSheet: onSheet.get(kind) ?? 0 }))
    .filter((m) => m.paid !== m.onSheet);
}

export function mismatchText(mismatches: CountMismatch[]): string {
  return mismatches.map((m) => `${KIND_LABEL[m.kind]}: ${m.paid} paid, ${m.onSheet} on the sheet`).join("; ");
}

/**
 * Compare one names sheet with its order lines. On a mismatch: a note on the
 * job (once, so a webhook redelivery does not repeat it) and a mail.
 */
export async function checkNamesSheet(options: {
  shop: string;
  gangSheetId: string;
  orderName: string | null;
  lines: Array<{ variantTitle: string | null | undefined; quantity: number }>;
}): Promise<CountMismatch[]> {
  const { shop, gangSheetId, orderName, lines } = options;
  const images = await prisma.gangSheetImage.findMany({
    where: { gangSheetId },
    select: { originalFilename: true, quantity: true },
  });
  const mismatches = compareCounts(lines, images);
  if (mismatches.length === 0) return mismatches;

  const body = `Names & numbers count does not match the order: ${mismatchText(mismatches)}. Fix the sheet before it goes to the print shop.`;
  const seen = await prisma.gangSheetNote.findFirst({ where: { gangSheetId, body }, select: { id: true } });
  if (seen) return mismatches;
  await prisma.gangSheetNote.create({ data: { gangSheetId, author: shop, body } });

  const to = digestRecipient();
  if (!to) {
    console.warn(`[names-count] ${orderName}: ${body} (no recipient for the mail)`);
    return mismatches;
  }
  const rows = mismatches.map((m) => `${KIND_LABEL[m.kind]}: ${m.paid} betalda, ${m.onSheet} på arket`);
  const text = [
    `Order ${orderName ?? gangSheetId}: Namn och Siffror-arket stämmer inte med det kunden betalat för.`,
    "",
    ...rows,
    "",
    "Rätta arket innan det skickas till tryckeriet. Ordern har en anteckning om det.",
  ].join("\n");
  await sendMail({
    to,
    from: mailFrom(),
    subject: `Namn och Siffror: fel antal på arket, ${orderName ?? "order"}`,
    text,
    html: text.split("\n").map((l) => (l ? `<p style="margin:0 0 6px">${l.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</p>` : "<br>")).join(""),
  });
  return mismatches;
}
