import sharp from "sharp";
import prisma from "../db.server";
import { downloadFile } from "./r2.server";
import { fileLink, linkExpiry } from "./file-links.server";
import { sendMail, mailFrom, type MailAttachment } from "./mailer.server";
import { artworkBox } from "./image-processing.server";
import { isVectorFormat, setPrintSize, smallMotif, vectorPage } from "./job-file.server";
import { orderLabel, printFileName } from "./order-status";
import { NAMES_NOTE, noteProperties, type LineProperty } from "./print-jobs";
import { PACKAGE_CM, PICKUP_TIME, serviceLabel } from "./bws-shipping.server";
import { pieceKind, type PieceKind } from "./names-count-check.server";

/**
 * Hand an order to the print shop by email, and tell the customer that
 * production has started.
 *
 * The print shop does not log in to the app yet. One email per Shopify order
 * carries everything they need: every print job with size, count and how it
 * is finished, the files, the customer's notes, and the BWS label with the
 * pickup time. Polish first — that is what they read — with English under
 * each line.
 */

/** Gmail refuses messages over 25 MB; base64 adds a third. */
const MAX_ATTACH_BYTES = 17 * 1024 * 1024;

const FONT = "'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif";
const RED = "#DC2F3C";

/*
 * The storefront's wordmark as a PNG — email clients drop SVG. Served from
 * the app's public folder (public/brand); the text "Transfercraft" in bold
 * that the emails used did not match the site.
 */
function brandImg(): string {
  const base = (process.env.SHOPIFY_APP_URL || "").replace(/\/$/, "");
  return `<img src="${base}/brand/tc-wordmark.png" width="150" height="19" alt="Transfercraft" style="display:block;border:0;width:150px;height:auto;">`;
}

type Sheet = Awaited<ReturnType<typeof loadOrder>>[number];

function loadOrder(shopDomain: string, shopifyOrderId: string) {
  return prisma.gangSheet.findMany({
    // Cut jobs combined into a sheet are printed by that sheet.
    where: { shopDomain, shopifyOrderId, mergedIntoId: null },
    orderBy: { createdAt: "asc" },
    include: {
      exports: { orderBy: { createdAt: "desc" }, take: 1 },
      images: { select: { dpiX: true, originalFilename: true }, take: 1 },
    },
  });
}

function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function cm(mm: number): string {
  return (mm / 10).toLocaleString("pl-PL", { maximumFractionDigits: 1 });
}

function dateIn(locale: string, date: string): string {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString(locale, {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: "UTC",
  });
}

/** Properties the customer typed, minus what the size and count already say. */
function customerNotes(sheet: Sheet): LineProperty[] {
  // The Swedish "Klipp ut varje namn och nummer" is said in Polish by cuttingGuide().
  return noteProperties((sheet.lineProperties as LineProperty[] | null) || []).filter((p) => p.name !== NAMES_NOTE);
}

function isNamesSheet(sheet: Sheet): boolean {
  return ((sheet.lineProperties as LineProperty[] | null) || []).some((p) => p.name === NAMES_NOTE);
}

/* ── Cutting guide for names & numbers sheets ────────────────────────── */

/** Pieces per kind on each names sheet, from the file names the pages draw (namn-, nummer-, siffra-). */
async function namesPieceCounts(sheets: Sheet[]): Promise<Map<string, Map<PieceKind, number>>> {
  const ids = sheets.filter(isNamesSheet).map((s) => s.id);
  const out = new Map<string, Map<PieceKind, number>>();
  if (ids.length === 0) return out;
  const images = await prisma.gangSheetImage.findMany({
    where: { gangSheetId: { in: ids } },
    select: { gangSheetId: true, originalFilename: true, quantity: true },
  });
  for (const im of images) {
    const counts = out.get(im.gangSheetId!) ?? new Map<PieceKind, number>();
    const kind = pieceKind(im.originalFilename);
    counts.set(kind, (counts.get(kind) ?? 0) + im.quantity);
    out.set(im.gangSheetId!, counts);
  }
  return out;
}

const KIND_PL: Record<PieceKind, { pl: string; en: string }> = {
  namn: { pl: "Imiona i nazwiska", en: "Names" },
  nummer: { pl: "Numery (cały numer to jeden element)", en: "Numbers (a whole number is one piece)" },
  initialer: { pl: "Inicjały", en: "Initials" },
  siffra: { pl: "Duże cyfry na plecy (każda cyfra osobno)", en: "Large back figures (each figure on its own)" },
  logga: { pl: "Loga", en: "Logos" },
};
const KIND_ORDER: PieceKind[] = ["namn", "initialer", "nummer", "siffra", "logga"];

/**
 * Which pieces to cut and how, Polish first. The print shop asked what to
 * cut on a names sheet: every name, number, figure and logo is cut out on
 * its own, and the customer gets them loose, ready to press.
 */
function cuttingGuide(counts: Map<PieceKind, number> | undefined): { pl: string[]; en: string[] } {
  const kinds = KIND_ORDER.filter((k) => (counts?.get(k) ?? 0) > 0);
  const total = kinds.reduce((sum, k) => sum + counts!.get(k)!, 0);
  return {
    pl: [
      `JAK CIĄĆ: wyciąć każdy element osobno${total ? `, razem ${total} szt.` : "."}`,
      ...kinds.map((k) => `• ${KIND_PL[k].pl}: ${counts!.get(k)} szt.`),
      "Ciąć po pustej folii między elementami, zostawiając ok. 3–5 mm folii wokół nadruku.",
      "Nie rozcinać liter jednego imienia ani cyfr jednego numeru (np. „12” to jeden element).",
      "Klient dostaje wycięte elementy luzem, gotowe do prasowania.",
    ],
    en: [
      `How to cut: cut out every piece on its own${total ? `, ${total} pieces in all.` : "."}`,
      ...kinds.map((k) => `• ${KIND_PL[k].en}: ${counts!.get(k)}`),
      "Cut along the empty film between the pieces, leaving about 3–5 mm of film around the print.",
      "Do not cut between the letters of one name or the digits of one number (\"12\" is one piece).",
      "The customer gets the pieces loose, ready to press.",
    ],
  };
}

interface JobFile {
  sheet: Sheet;
  filename: string;
  key: string | null;
  bytes: number;
  link: string | null;
}

function jobFiles(sheets: Sheet[]): JobFile[] {
  const used = new Set<string>();
  return sheets.map((sheet) => {
    const file = sheet.exports[0];
    let filename = file ? printFileName(sheet, file.format) : "";
    // Two jobs of the same size and count would otherwise share a name.
    for (let i = 2; filename && used.has(filename); i++) {
      filename = filename.replace(/(\.[^.]+)$/, `_${i}$1`);
    }
    used.add(filename);
    return {
      sheet,
      filename,
      key: file?.url ?? null,
      bytes: file?.fileSizeBytes ?? 0,
      link: file ? fileLink(file.url, filename) : null,
    };
  });
}

/* ── Print shop email (Polish + English) ─────────────────────────────── */

/** What the job is and how it is finished. The count has its own line. */
function jobHeading(sheet: Sheet): { pl: string; en: string } {
  const size = `${cm(sheet.widthMm)} × ${cm(sheet.heightMm)} cm`;
  // A team's names and numbers: one sheet, every piece cut out.
  if (((sheet.lineProperties as LineProperty[] | null) || []).some((p) => p.name === NAMES_NOTE)) {
    return {
      pl: `Arkusz z imionami i numerami ${size} · wyciąć każdy element`,
      en: `Names & numbers sheet ${size} · cut out each piece`,
    };
  }
  if (sheet.kind === "cut") {
    return {
      pl: `Motyw ${size} · wyciąć każdy motyw`,
      en: `Design ${size} · cut out each design`,
    };
  }
  return {
    pl: `Arkusz na rolce ${size} · drukować w całości`,
    en: `Gang sheet on roll ${size} · print as is`,
  };
}

/**
 * How many times to print, on a line of its own and always shown, 1 too.
 * The count used to sit inside the heading ("· 3 kopie") and was easy to
 * miss, and a stale "Antal ark: 2" note under it read like the real count.
 * "szt." and "razy" read right for any number, unlike "kopie"/"kopii".
 */
function jobQuantity(sheet: Sheet): { qty: number; pl: string; en: string } {
  const qty = sheet.lineQuantity || 1;
  return {
    qty,
    pl: `ILOŚĆ: ${qty} szt. · wydrukować ${qty === 1 ? "1 raz" : `${qty} razy`}`,
    en: `Quantity: ${qty} · print ${qty === 1 ? "once" : `${qty} times`}`,
  };
}

const AT_SIZE_PL = "Plik w rozmiarze do druku: proszę nie skalować (100 %)";
const AT_SIZE_EN = "File is at print size: do not scale (100 %)";

/** A cut job's picture was given its printed size by setPrintSize. */
function atPrintSize(sheet: Sheet): boolean {
  return sheet.kind === "cut" && Boolean(sheet.exports[0]) && !isVectorFormat(sheet.exports[0].format);
}

/** A vector that had to stay as it is: its own size means nothing. */
function sizeToSet(sheet: Sheet): { pl: string; en: string } | null {
  if (sheet.kind !== "cut" || !sheet.exports[0] || !isVectorFormat(sheet.exports[0].format)) return null;
  const size = `${cm(sheet.widthMm)} × ${cm(sheet.heightMm)} cm`;
  return { pl: `Proszę ustawić rozmiar druku: ${size}`, en: `Set the print size to ${size}` };
}

interface PrintShopMailInput {
  sheets: Sheet[];
  files: JobFile[];
  attachFiles: boolean;
  hasLabel: boolean;
  message?: string;
  /** Names & numbers sheets: pieces per kind, for the cutting guide. */
  pieceCounts?: Map<string, Map<PieceKind, number>>;
}

function printShopHtml({ sheets, files, attachFiles, hasLabel, message, pieceCounts }: PrintShopMailInput): string {
  const first = sheets[0];
  const order = orderLabel(first);
  const address = (first.shippingAddress as Record<string, string | null> | null) || {};
  const booked = first.shippingStatus === "booked" && first.pickupDate;
  const expires = linkExpiry().toLocaleDateString("pl-PL");

  const pickup = booked
    ? `
      <tr><td style="padding:20px 32px 0;">
        <div style="background:#f4f3f1;border-radius:12px;padding:16px 18px;font-family:${FONT};font-size:14px;line-height:1.55;color:#111;">
          <div style="font-weight:700;">Odbiór kurierem BWS: ${esc(dateIn("pl-PL", first.pickupDate!))}, ${PICKUP_TIME}</div>
          <div style="color:#666;">BWS courier pickup: ${esc(dateIn("en-GB", first.pickupDate!))}, ${PICKUP_TIME}</div>
          <div style="padding-top:8px;">${esc(serviceLabel(first.shippingService))} · DDP · ${PACKAGE_CM.length}×${PACKAGE_CM.width}×${PACKAGE_CM.height} cm${first.trackingNumber ? ` · ${esc(first.trackingNumber)}` : ""}</div>
          ${hasLabel ? `<div style="padding-top:8px;font-weight:700;color:${RED};">Etykieta w załączniku: proszę wydrukować i nakleić na paczkę.</div>
          <div style="color:#666;">Label attached: please print it and put it on the parcel.</div>` : ""}
        </div>
      </td></tr>`
    : `
      <tr><td style="padding:20px 32px 0;font-family:${FONT};font-size:14px;line-height:1.55;color:#333;">
        Wysyłka zostanie zarezerwowana osobno.<br><span style="color:#666;">Shipping will be booked separately.</span>
      </td></tr>`;

  const jobs = files
    .map(({ sheet, filename, link }, i) => {
      const h = jobHeading(sheet);
      const q = jobQuantity(sheet);
      const dpi = sheet.kind === "cut" ? sheet.images[0]?.dpiX : null;
      const notes = customerNotes(sheet);
      const atSize = atPrintSize(sheet);
      const setSize = sizeToSet(sheet);
      // More than one is red, so it stands out from the usual single copy.
      const badge = q.qty > 1 ? RED : "#111111";
      return `
      <tr><td style="padding:16px 32px 0;">
        <div style="border:1px solid #e6e4e0;border-radius:12px;padding:14px 16px;font-family:${FONT};font-size:14px;line-height:1.5;color:#111;">
          <div style="font-size:12px;font-weight:700;color:${RED};text-transform:uppercase;letter-spacing:.4px;">${i + 1}. ${esc(sheet.printType || "DTF Transfer")}${sheet.filmType && sheet.filmType !== "standard" ? ` · ${esc(sheet.filmType)}` : ""}</div>
          <div style="padding-top:4px;font-weight:700;">${esc(h.pl)}</div>
          <div style="color:#666;">${esc(h.en)}</div>
          <table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:12px;border-collapse:separate;"><tr>
            <td bgcolor="${badge}" style="background:${badge};color:#ffffff;font-family:${FONT};font-size:22px;font-weight:800;line-height:1;padding:10px 14px;border-radius:10px;white-space:nowrap;">${q.qty}×</td>
            <td style="padding-left:12px;font-family:${FONT};line-height:1.35;">
              <div style="font-size:16px;font-weight:800;color:#111;">${esc(q.pl)}</div>
              <div style="font-size:13px;color:#666;">${esc(q.en)}</div>
            </td>
          </tr></table>
          ${
            isNamesSheet(sheet)
              ? (() => {
                  const g = cuttingGuide(pieceCounts?.get(sheet.id));
                  return `<div style="margin-top:12px;background:#fdf1f2;border-left:4px solid ${RED};border-radius:8px;padding:10px 14px;">
            ${g.pl.map((l, j) => `<div style="${j === 0 ? "font-weight:800;" : ""}color:#111;">${esc(l)}</div>`).join("")}
            <div style="padding-top:6px;color:#666;font-size:13px;">${g.en.map(esc).join("<br>")}</div>
          </div>`;
                })()
              : ""
          }
          ${notes.map((n) => `<div style="padding-top:8px;"><span style="color:#666;">Uwagi klienta / Customer note (${esc(n.name)}):</span> ${esc(n.value)}</div>`).join("")}
          ${
            link
              ? `<div style="padding-top:10px;"><a href="${esc(link)}" style="color:${RED};font-weight:700;">Pobierz plik / Download file</a> <span style="color:#8a8a8a;">${esc(filename)}${dpi ? ` · ${dpi} DPI` : ""}${attachFiles ? " · w załączniku / attached" : ""}</span></div>${
                  atSize ? `<div style="padding-top:4px;font-weight:700;">${AT_SIZE_PL}</div><div style="color:#666;">${AT_SIZE_EN}</div>` : ""
                }${
                  setSize ? `<div style="padding-top:4px;font-weight:700;color:${RED};">${esc(setSize.pl)}</div><div style="color:#666;">${esc(setSize.en)}</div>` : ""
                }`
              : `<div style="padding-top:10px;color:${RED};font-weight:700;">Brak pliku, skontaktujemy się. / No file, we will follow up.</div>`
          }
        </div>
      </td></tr>`;
    })
    .join("");

  return `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#f4f3f1" style="background:#f4f3f1;">
  <tr><td align="center" style="padding:24px 12px;">
    <table role="presentation" width="640" cellpadding="0" cellspacing="0" style="width:100%;max-width:640px;">
      <tr><td style="padding:0 8px 16px;">${brandImg()}</td></tr>
      <tr><td bgcolor="#ffffff" style="background:#fff;border-radius:14px;padding-bottom:28px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
          <tr><td style="padding:28px 32px 0;font-family:${FONT};">
            <div style="font-size:20px;font-weight:700;color:#111;">Zamówienie ${esc(order)} · ${files.length} ${files.length === 1 ? "pozycja" : files.length < 5 ? "pozycje" : "pozycji"}</div>
            <div style="font-size:14px;color:#666;padding-top:2px;">Order ${esc(order)} · ${files.length} ${files.length === 1 ? "item" : "items"}</div>
          </td></tr>
          ${message ? `<tr><td style="padding:16px 32px 0;font-family:${FONT};font-size:14px;line-height:1.55;color:#111;white-space:pre-wrap;"><b>Wiadomość / Message:</b><br>${esc(message)}</td></tr>` : ""}
          ${pickup}
          ${jobs}
          <tr><td style="padding:20px 32px 0;font-family:${FONT};font-size:13px;line-height:1.55;color:#666;">
            <b style="color:#111;">Odbiorca / Recipient:</b> ${esc([address.name, address.city, address.country].filter(Boolean).join(", ") || first.customerName || "—")}<br>
            Linki do pobrania ważne do ${esc(expires)}. / Download links valid until ${esc(expires)}.
          </td></tr>
        </table>
      </td></tr>
      <tr><td align="center" style="padding:14px 8px 0;font-family:${FONT};font-size:12px;color:#8a8a8a;">Transfercraft · dennis@transfercraft.com</td></tr>
    </table>
  </td></tr>
</table>`;
}

function printShopText({ sheets, files, hasLabel, message, pieceCounts }: PrintShopMailInput): string {
  const first = sheets[0];
  const lines = [
    `Zamówienie / Order ${orderLabel(first)}`,
    "",
    ...(message ? [`Wiadomość / Message: ${message}`, ""] : []),
    first.shippingStatus === "booked" && first.pickupDate
      ? `Odbiór kurierem BWS / BWS courier pickup: ${first.pickupDate} ${PICKUP_TIME} · ${serviceLabel(first.shippingService)}${hasLabel ? " · etykieta w załączniku / label attached" : ""}`
      : "Wysyłka zostanie zarezerwowana osobno / Shipping will be booked separately.",
    "",
    ...files.flatMap(({ sheet, filename, link }, i) => {
      const h = jobHeading(sheet);
      const q = jobQuantity(sheet);
      return [
        `${i + 1}. ${sheet.printType || "DTF Transfer"}: ${h.pl} / ${h.en}`,
        `   ${q.pl} / ${q.en}`,
        ...(isNamesSheet(sheet)
          ? (() => {
              const g = cuttingGuide(pieceCounts?.get(sheet.id));
              return [...g.pl.map((l) => `   ${l}`), ...g.en.map((l) => `   ${l}`)];
            })()
          : []),
        ...customerNotes(sheet).map((n) => `   Uwagi / Note (${n.name}): ${n.value}`),
        link ? `   ${filename}: ${link}` : "   Brak pliku / No file",
        ...(link && atPrintSize(sheet) ? [`   ${AT_SIZE_PL} / ${AT_SIZE_EN}`] : []),
        ...(link && sizeToSet(sheet) ? [`   ${sizeToSet(sheet)!.pl} / ${sizeToSet(sheet)!.en}`] : []),
      ];
    }),
  ];
  return lines.join("\n");
}

export interface SendToPrintShopResult {
  ok: boolean;
  errors?: string[];
  attachedFiles?: boolean;
  customerNotified?: boolean;
  /** Stopped because a motif is much smaller than its ordered size. */
  smallMotifs?: boolean;
}

export type PreparedFiles = { ok: true; warnings: string[]; small: string[] } | { ok: false; error: string };

/**
 * Every print file of an order at the size the print shop prints, and what
 * should be looked at first. They print the size the file says, so no file
 * leaves without the right one (setPrintSize). `small` lists motifs much
 * smaller than ordered (smallMotif), on a cut job or a combined sheet: #1326's
 * TEAM WALLIN, 43 × 8 cm ordered, went as 8 × 1.5 cm. Safe to run twice; the
 * second run finds the files already stamped.
 */
export async function preparePrintFiles(shopDomain: string, shopifyOrderId: string): Promise<PreparedFiles> {
  const jobs = await loadOrder(shopDomain, shopifyOrderId);
  if (jobs.length === 0) return { ok: false, error: "No print jobs on this order." };

  const warnings: string[] = [];
  const small: string[] = [];
  for (const job of jobs) {
    try {
      const check = await setPrintSize(job.id);
      if (check.warning) warnings.push(check.warning);
      if (check.small) small.push(check.small);
    } catch (error) {
      return {
        ok: false,
        error: `Could not set the print size in the ${cm(job.widthMm)} × ${cm(job.heightMm)} cm file, nothing was sent: ${(error as Error).message}`,
      };
    }
  }
  small.push(...(await smallOnCombinedSheets(jobs.filter((j) => j.kind === "gang_sheet").map((j) => j.id))));
  return { ok: true, warnings, small };
}

/**
 * A combined sheet's motifs against the box each cut job ordered. The sheet
 * holds one image per job: the job's own file, or the motif drawn or turned
 * for it under the job's key (placeMotif). What counts is what shows in it: a
 * picture is placed whole, transparent margin and all.
 */
async function smallOnCombinedSheets(sheetIds: string[]): Promise<string[]> {
  if (sheetIds.length === 0) return [];
  const sources = await prisma.gangSheet.findMany({
    where: { mergedIntoId: { in: sheetIds } },
    include: { images: { orderBy: { createdAt: "asc" }, take: 1, select: { originalUrl: true, originalFilename: true } } },
  });
  if (sources.length === 0) return [];
  const images = await prisma.gangSheetImage.findMany({
    where: { gangSheetId: { in: sheetIds } },
    select: { gangSheetId: true, originalUrl: true, displayWidth: true, displayHeight: true },
  });
  const placed = sources.flatMap((job) => {
    const keys = [`exports/${job.id}/merge-motif.png`, job.images[0]?.originalUrl];
    const image = images.find((i) => i.gangSheetId === job.mergedIntoId && keys.includes(i.originalUrl));
    if (!image?.displayWidth || !image.displayHeight || !job.widthMm || !job.heightMm) return [];
    return [{ job, key: image.originalUrl, widthMm: image.displayWidth, heightMm: image.displayHeight }];
  });
  // Four files at a time: #1063 has 47 motifs on its sheet.
  const keys = [...new Set(placed.map((p) => p.key))];
  const shown = new Map<string, { width: number; height: number }>();
  for (let i = 0; i < keys.length; i += 4) {
    await Promise.all(keys.slice(i, i + 4).map(async (key) => shown.set(key, await shownPart(key))));
  }

  const small: string[] = [];
  for (const { job, key, widthMm, heightMm } of placed) {
    const part = shown.get(key)!;
    const art = { widthMm: widthMm * part.width, heightMm: heightMm * part.height };
    const fill = await smallMotif(art, job, () => vectorPage(job.images[0]?.originalUrl));
    if (fill === null) continue;
    const margin = part.width < 0.98 && part.height < 0.98;
    small.push(
      `${cm(job.widthMm)} × ${cm(job.heightMm)} cm ordered, but the motif on the combined sheet is only ${cm(art.widthMm)} × ${cm(art.heightMm)} cm, ${Math.round(fill * 100)} % of it${margin ? ", with an empty margin around it" : ""} (${job.lineQuantity || 1} st, ${job.images[0]?.originalFilename || "motif"}).`,
    );
  }
  return small;
}

/** How much of a picture's width and height its visible motif takes, 0–1. All of it when it cannot be read. */
async function shownPart(key: string): Promise<{ width: number; height: number }> {
  try {
    const picture = await downloadFile(key);
    const { width, height } = await sharp(picture, { limitInputPixels: false }).metadata();
    const art = await artworkBox(picture);
    return { width: art.width / width, height: art.height / height };
  } catch (error) {
    console.warn(`[print-shop-email] Could not measure ${key}:`, (error as Error).message);
    return { width: 1, height: 1 };
  }
}

/** What the order page says when small motifs stop the send. */
export function smallMotifErrors(small: string[]): string[] {
  return [
    ...small,
    "Nothing was booked or sent. Check the motif and the size the customer ordered (and their comment). If the size is right, tick “Send anyway”.",
  ];
}

export async function sendOrderToPrintShop(options: {
  shopDomain: string;
  shopifyOrderId: string;
  to: string;
  message?: string;
  notifyCustomer?: boolean;
  /** Send even when a motif fills less than half its box. */
  allowSmall?: boolean;
  /** preparePrintFiles already run for this send. */
  prepared?: PreparedFiles;
}): Promise<SendToPrintShopResult> {
  const prepared = options.prepared ?? (await preparePrintFiles(options.shopDomain, options.shopifyOrderId));
  if (!prepared.ok) return { ok: false, errors: [prepared.error] };
  if (prepared.small.length > 0 && !options.allowSmall) {
    return { ok: false, errors: smallMotifErrors(prepared.small), smallMotifs: true };
  }
  const warnings = prepared.warnings;
  const sheets = await loadOrder(options.shopDomain, options.shopifyOrderId);
  const first = sheets[0];

  const files = jobFiles(sheets);
  const total = files.reduce((sum, f) => sum + f.bytes, 0);
  const attachFiles = total > 0 && total <= MAX_ATTACH_BYTES;

  const attachments: MailAttachment[] = [];
  const labelKey = first.shippingStatus === "booked" ? first.shippingLabelKey : null;
  if (labelKey) {
    const ext = labelKey.split(".").pop() || "pdf";
    attachments.push({
      filename: `${orderLabel(first).replace(/^#/, "")}_BWS_label.${ext}`,
      content: await downloadFile(labelKey),
    });
  }
  if (attachFiles) {
    for (const f of files) {
      if (f.key) attachments.push({ filename: f.filename, content: await downloadFile(f.key) });
    }
  }

  const pieceCounts = await namesPieceCounts(sheets);
  const input = { sheets, files, attachFiles, hasLabel: Boolean(labelKey), message: options.message?.trim(), pieceCounts };
  const order = orderLabel(first);
  try {
    await sendMail({
      to: options.to,
      subject: `Zamówienie ${order} / Order ${order} · Transfercraft`,
      html: printShopHtml(input),
      text: printShopText(input),
      attachments,
    });
  } catch (error) {
    return { ok: false, errors: [`Email to the print shop failed: ${(error as Error).message}`] };
  }

  const where = { shopDomain: options.shopDomain, shopifyOrderId: options.shopifyOrderId };
  await prisma.gangSheet.updateMany({
    where,
    data: { sentToPrintShopAt: new Date(), sentToPrintShopTo: options.to },
  });
  // The files are with the print shop now: that is the "downloaded" step.
  await prisma.gangSheet.updateMany({
    where: { ...where, status: "exported" },
    data: { status: "downloaded" },
  });

  let customerNotified = false;
  if (options.notifyCustomer && !first.productionMailSentAt) {
    const result = await sendProductionMail(sheets);
    if (!result.ok) return { ok: true, attachedFiles: attachFiles, errors: [...warnings, result.error!] };
    customerNotified = true;
  }
  return { ok: true, attachedFiles: attachFiles, customerNotified, errors: warnings.length ? warnings : undefined };
}

/* ── Customer email (Swedish) ─────────────────────────────────────────── */

function productionMail(sheets: Sheet[]) {
  const first = sheets[0];
  const order = orderLabel(first);
  const firstName = (first.customerName || "").trim().split(/\s+/)[0];
  const when =
    first.shippingStatus === "booked" && first.pickupDate
      ? `Den lämnar tryckeriet ${dateIn("sv-SE", first.pickupDate)} och du får ett nytt mejl med spårningslänk så snart paketet är på väg.`
      : "Du får ett nytt mejl med spårningslänk så snart paketet är på väg.";
  const items = sheets.map((s) => {
    const size = `${cm(s.widthMm)} × ${cm(s.heightMm)} cm`;
    const qty = s.lineQuantity || 1;
    return s.kind === "cut"
      ? `${qty} st ${s.printType || "DTF Transfer"}, ${size}`
      : `${s.printType || "DTF Transfer"} gang sheet ${size}${qty > 1 ? `, ${qty} st` : ""}`;
  });

  const html = `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#f4f3f1" style="background:#f4f3f1;">
  <tr><td align="center" style="padding:32px 12px;">
    <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;">
      <tr><td style="padding:0 8px 18px;">${brandImg()}</td></tr>
      <tr><td bgcolor="#ffffff" style="background:#fff;border-radius:14px;padding:32px;font-family:${FONT};color:#333;font-size:15px;line-height:1.6;">
        <div style="font-size:12px;font-weight:700;color:${RED};text-transform:uppercase;letter-spacing:.5px;">Order ${esc(order)}</div>
        <div style="padding-top:6px;font-size:22px;font-weight:700;color:#111;">Vi har börjat tillverka din order</div>
        <p style="margin:16px 0 0;">Hej${firstName ? ` ${esc(firstName)}` : ""}!</p>
        <p style="margin:8px 0 0;">Tack för din beställning. Din order har gått till produktion och vi trycker nu dina transfers. ${esc(when)}</p>
        <div style="margin-top:20px;background:#f4f3f1;border-radius:12px;padding:14px 18px;font-size:14px;color:#111;">
          ${items.map((i) => `<div style="padding:3px 0;">${esc(i)}</div>`).join("")}
        </div>
        <p style="margin:20px 0 0;font-size:14px;color:#666;">Frågor? Svara på det här mejlet eller skriv till info@transfercraft.com.</p>
      </td></tr>
    </table>
  </td></tr>
</table>`;

  const text = [
    `Order ${order}: Vi har börjat tillverka din order`,
    "",
    `Hej${firstName ? ` ${firstName}` : ""}!`,
    `Tack för din beställning. Din order har gått till produktion och vi trycker nu dina transfers. ${when}`,
    "",
    ...items.map((i) => `- ${i}`),
    "",
    "Frågor? Svara på det här mejlet eller skriv till info@transfercraft.com.",
  ].join("\n");

  return { subject: `Din order ${order} är i produktion`, html, text };
}

async function sendProductionMail(sheets: Sheet[]): Promise<{ ok: boolean; error?: string }> {
  const first = sheets[0];
  const to = ((first.shippingAddress as Record<string, string | null> | null) || {}).email;
  if (!to) return { ok: false, error: "Sent to the print shop, but the order has no customer email for the production notice." };
  const mail = productionMail(sheets);
  try {
    await sendMail({
      to,
      from: process.env.CUSTOMER_MAIL_FROM || mailFrom(),
      replyTo: process.env.CUSTOMER_REPLY_TO || undefined,
      ...mail,
    });
  } catch (error) {
    return { ok: false, error: `Sent to the print shop, but the customer email failed: ${(error as Error).message}` };
  }
  await prisma.gangSheet.updateMany({
    where: { shopDomain: first.shopDomain, shopifyOrderId: first.shopifyOrderId },
    data: { productionMailSentAt: new Date() },
  });
  return { ok: true };
}

/** For previews: the two emails for an order, without sending anything. */
export async function previewMails(shopDomain: string, shopifyOrderId: string, message?: string) {
  const sheets = await loadOrder(shopDomain, shopifyOrderId);
  const files = jobFiles(sheets);
  const total = files.reduce((sum, f) => sum + f.bytes, 0);
  const pieceCounts = await namesPieceCounts(sheets);
  const input = { sheets, files, attachFiles: total > 0 && total <= MAX_ATTACH_BYTES, hasLabel: Boolean(sheets[0]?.shippingLabelKey), message, pieceCounts };
  return { printShop: printShopHtml(input), printShopText: printShopText(input), customer: productionMail(sheets) };
}

