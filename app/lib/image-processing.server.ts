import sharp from "sharp";
import { execFile } from "child_process";
import { writeFile, readFile, unlink, mkdtemp } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { SHEET_WIDTH_MM } from "./constants";
import { EDGE_SLACK_MM, fitOverlay } from "./placement";

export interface ImageMetadata {
  width: number;
  height: number;
  dpiX: number;
  dpiY: number;
  format: string;
  hasAlpha: boolean;
  hasWhiteBackground: boolean;
  /**
   * The colour of a solid background around the design (#rrggbb) — white,
   * black or any one colour — or null when there is none.
   */
  backgroundColor?: string | null;
  colorSpace: string;
  channels: number;
  fileSize: number;
}

/**
 * A customer's picture as sharp can work on it without changing its
 * colours: a 16-bit RGB picture becomes the same picture as an 8-bit PNG,
 * colour profile, orientation and DPI included; anything else comes back as
 * it is. Run it on a picture before any sharp step that writes or reads its
 * pixels.
 *
 * sharp 0.34 works on a 16-bit RGB picture with a colour profile in Display
 * P3 and writes those P3 numbers out as if they were sRGB, unless the same
 * step keeps the profile. #1204's A5 sheets, 16-bit PNGs in sRGB, had their
 * orange [254,138,91] turn [238,144,101] (up to 20 levels off) and their
 * lilac lose 4 levels of blue. The other way round, `withMetadata()` asks
 * for sRGB, and on a 16-bit picture without a profile sharp takes its sRGB
 * numbers for P3: up to 33 levels off. An 8-bit picture sharp converts
 * right, so every later step gets one.
 */
export async function eightBitPicture(buffer: Buffer): Promise<Buffer> {
  const meta = await sharp(buffer, { limitInputPixels: false }).metadata().catch(() => null);
  if (meta?.space !== "rgb16") return buffer;
  // Keeping the profile is what makes sharp leave the numbers alone here.
  // Asking for sRGB instead goes through 8-bit P3 and moves them by 1.
  const picture = sharp(buffer, { limitInputPixels: false }).keepMetadata();
  try {
    return await picture.png().toBuffer();
  } catch (error) {
    console.warn("[image] Could not make a 16-bit picture 8-bit:", (error as Error).message);
    return buffer;
  }
}

/**
 * Extract metadata (dimensions, DPI, format, background analysis) from an image buffer.
 */
export async function extractMetadata(buffer: Buffer): Promise<ImageMetadata> {
  const metadata = await sharp(buffer).metadata();
  const dpi = metadata.density || 72;
  const hasAlpha = metadata.hasAlpha || false;

  // A solid background that would print as a box around the design.
  const background = await detectBackground(buffer);

  return {
    width: metadata.width || 0,
    height: metadata.height || 0,
    dpiX: dpi,
    dpiY: dpi,
    format: metadata.format || "unknown",
    hasAlpha,
    hasWhiteBackground: background !== null && isWhite(background),
    backgroundColor: background ? toHex(background) : null,
    colorSpace: metadata.space || "srgb",
    channels: metadata.channels || 3,
    fileSize: buffer.length,
  };
}

/**
 * The colour of the background the design sits on, when it would print as
 * a box around it. Answered by the removal itself, on a small copy: if
 * clearing the background that touches the edge (through any transparent
 * margin) would clear more than a sliver of the image, there is one.
 *
 * Only white counted until now, so a logo on black came through without a
 * word and printed as a black box.
 */
async function detectBackground(buffer: Buffer): Promise<Rgb | null> {
  try {
    const { data, info } = await sharp(await eightBitPicture(buffer), { limitInputPixels: false })
      .resize({ width: 600, height: 600, fit: "inside", withoutEnlargement: true })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const { cleared, color } = clearEdgeBackground(data, info.width, info.height, info.channels);
    return color && cleared > info.width * info.height * 0.03 ? color : null;
  } catch {
    return null;
  }
}

/**
 * Convert EPS/AI/PDF to PNG using Ghostscript, the first page only.
 * Returns a PNG buffer that Sharp can process.
 */
export async function convertToRaster(
  buffer: Buffer,
  filename: string,
  dpi: number = 300,
): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), "gs-convert-"));
  const ext = filename.split(".").pop()?.toLowerCase() || "eps";
  const inputPath = join(dir, `input.${ext}`);
  const outputPath = join(dir, "output.png");

  await writeFile(inputPath, buffer);

  return new Promise((resolve, reject) => {
    execFile(
      "gs",
      [
        "-dSAFER",
        "-dBATCH",
        "-dNOPAUSE",
        "-dEPSCrop",
        "-dFirstPage=1",
        "-dLastPage=1",
        "-sDEVICE=pngalpha",
        `-r${dpi}`,
        `-sOutputFile=${outputPath}`,
        inputPath,
      ],
      { timeout: 30000 },
      async (error) => {
        try {
          if (error) {
            console.error("Ghostscript conversion error:", error.message);
            reject(new Error("Kunde inte konvertera filen: " + error.message));
            return;
          }
          const pngBuffer = await readFile(outputPath);
          resolve(pngBuffer);
        } finally {
          // Cleanup
          await unlink(inputPath).catch(() => {});
          await unlink(outputPath).catch(() => {});
          await unlink(dir).catch(() => {});
        }
      },
    );
  });
}

/**
 * Check if a file needs Ghostscript conversion. PDF too: sharp cannot read
 * PDF, so one came through as a grey 1000 × 1000 px placeholder at 300 DPI.
 */
export function needsGhostscript(filename: string): boolean {
  const ext = filename.split(".").pop()?.toLowerCase() || "";
  return ["eps", "ai", "ps", "pdf"].includes(ext);
}

/** An SVG's own size in points: what librsvg makes of it at 72 DPI. */
export async function svgSizePt(buffer: Buffer): Promise<{ width: number; height: number }> {
  const meta = await sharp(buffer, { limitInputPixels: false }).metadata();
  return { width: meta.width || 0, height: meta.height || 0 };
}

/**
 * An SVG drawn at `dpi` of its own size, as a PNG that says so.
 *
 * libvips applies the density twice to an SVG sized in real units: 210 mm
 * at density 300 came out 10 335 px wide instead of 2 480, and a 400 mm
 * one hit the pixel limit, so the upload fell back to 72 DPI. An SVG sized
 * in px gets it once. A look at density 144 tells which.
 */
export async function renderSvg(buffer: Buffer, dpi: number): Promise<Buffer> {
  const widthAt = async (density: number) =>
    (await sharp(buffer, { density, limitInputPixels: false }).metadata()).width || 0;
  const at72 = await widthAt(72);
  const at144 = await widthAt(144);
  const power = at72 > 0 && at144 > 0 ? Math.max(1, Math.round(Math.log2(at144 / at72))) : 1;
  return sharp(buffer, { density: 72 * Math.pow(dpi / 72, 1 / power), limitInputPixels: false })
    .withMetadata({ density: dpi })
    .png()
    .toBuffer();
}

/**
 * Whether an SVG says how big it is meant to print: width and height in
 * real units (mm, cm, in, pt, pc), or only a viewBox, which Illustrator
 * writes in points, as long as the design fits the film. Width and height
 * in px are a screen size: logo sites hand out 1892 px for a 9 cm logo.
 */
export function svgHasPrintSize(buffer: Buffer, designWidthMm: number): boolean {
  const root = /<(?:svg:)?svg\b[^>]*>/i.exec(buffer.toString("utf8", 0, 20000))?.[0] ?? "";
  const sizes = ["width", "height"]
    .map((name) => new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)["']`, "i").exec(root)?.[1]?.trim())
    .filter((v): v is string => Boolean(v));
  if (sizes.length === 0) return designWidthMm <= SHEET_WIDTH_MM;
  return sizes.every((v) => /^[\d.]+\s*(mm|cm|in|pt|pc)$/i.test(v));
}

/**
 * A vector file that carries pictures (a photo, a rasterised effect) gets
 * no sharper when drawn larger, so it is not shown as "Vektor": an SVG's
 * <image>, a PDF's or AI's image objects. EPS cannot be told cheaply.
 */
export function embedsPictures(buffer: Buffer, ext: string): boolean {
  if (ext === "svg") return /<(?:svg:)?image[\s>]/i.test(buffer.toString("utf8"));
  if (ext === "pdf" || ext === "ai") return /\/Subtype\s*\/Image\b/.test(buffer.toString("latin1"));
  return false;
}

const GENERIC_FONTS = new Set(["serif", "sans-serif", "monospace", "cursive", "fantasy", "system-ui", "inherit", "initial"]);

/**
 * The fonts an SVG writes live text in (<text>, not outlines), or null
 * when it has none. The server has none of the customer's fonts, so
 * librsvg draws such text in a stand-in, or as symbols: #1154's Impact
 * and Luminari printed as a plain sans and dingbats, and the preview the
 * customer saw was the same wrong picture. The list may be empty: text
 * without a font named.
 */
export function svgTextFonts(buffer: Buffer): string[] | null {
  const svg = buffer.toString("utf8").replace(/&(apos|#39);/g, "'").replace(/&(quot|#34);/g, '"');
  const texts = svg.matchAll(/<(?:svg:)?text\b[^>]*>([\s\S]*?)<\/(?:svg:)?text>/gi);
  if (![...texts].some((m) => m[1].replace(/<[^>]*>/g, "").trim())) return null;

  // Illustrator writes them as attributes, in a style="" or in a <style>
  // class: font-family="'Impact'", font-family:Luminari-Regular, Luminari.
  const name = `(?:'[^']*'|"[^"]*"|[^,;'"{}<>!]+)`;
  const lists = [
    ...[...svg.matchAll(/\bfont-family\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)].map((m) => m[1] ?? m[2]),
    ...[...svg.matchAll(new RegExp(`\\bfont-family\\s*:\\s*(${name}(?:\\s*,\\s*${name})*)`, "gi"))].map((m) => m[1]),
  ];
  const fonts = new Map<string, string>();
  for (const list of lists) {
    for (const raw of list.split(",")) {
      const font = raw.trim().replace(/^['"]|['"]$/g, "").trim();
      if (font && !GENERIC_FONTS.has(font.toLowerCase())) fonts.set(font.toLowerCase(), font);
    }
  }
  // "Luminari-Regular, Luminari" is one font: keep the family name.
  return [...fonts.values()].filter((font) => {
    const dash = font.lastIndexOf("-");
    return dash <= 0 || !fonts.has(font.slice(0, dash).toLowerCase());
  });
}

/** Nothing visible to print: every pixel transparent, like an empty PDF page. */
export async function isBlank(buffer: Buffer): Promise<boolean> {
  const img = sharp(buffer, { limitInputPixels: false });
  if (!(await img.metadata()).hasAlpha) return false;
  const stats = await img.stats();
  return stats.channels[3]?.max === 0;
}

/**
 * Generate a WebP thumbnail for canvas display.
 */
export async function generateThumbnail(
  buffer: Buffer,
  maxWidth: number = 800,
): Promise<Buffer> {
  return sharp(await eightBitPicture(buffer))
    .resize({ width: maxWidth, withoutEnlargement: true })
    .webp({ quality: 80 })
    .toBuffer();
}

const PRINT_DPI = 600;
/** Past this a picture only costs storage and time: it is brought down to PRINT_DPI. */
const MAX_PRINT_DPI = 1200;
/** Just over the cap keeps its own pixels: #1204's A5 sheets were 1200.7 DPI. */
const KEEP_DPI_UP_TO = MAX_PRINT_DPI * 1.05;

/** How much of a box a motif fills, 0–1, when it is as large as fits. */
export function boxFill(motif: { width: number; height: number }, box: { widthMm: number; heightMm: number }): number {
  if (!motif.width || !motif.height || !box.widthMm || !box.heightMm) return 1;
  const k = Math.min(box.widthMm / motif.width, box.heightMm / motif.height);
  return (motif.width * k * motif.height * k) / (box.widthMm * box.heightMm);
}

/**
 * Whether a motif should lie turned a quarter in its ordered box: turned, it
 * fills the box far better than as it is.
 *
 * #1326's PDF had TEAM WALLIN standing, 8 × 43.5 cm. The customer ordered
 * 43 × 8 cm and wrote "texten ska vara vågrätt"; kept standing it fitted the
 * box at 8 × 1.5 cm, 3 % of it, and printed that. A cut piece is the same
 * piece whichever way it lies on the film, so the turn changes nothing but
 * the size, and the size is then the one ordered. Only a clear case turns: a
 * box roughly the motif's shape turned, which it fills at least twice as well
 * as unturned. A 10 × 8 box for an 8 × 10 motif stays as it is.
 */
export function turnToFit(motif: { width: number; height: number }, box: { widthMm: number; heightMm: number }): boolean {
  const asIs = boxFill(motif, box);
  const turned = boxFill({ width: motif.height, height: motif.width }, box);
  return turned >= 0.8 && turned >= asIs * 2;
}

/**
 * A cut job's picture as the print file: a PNG that measures exactly the size
 * the customer ordered, never another.
 *
 * The print shop's software takes the size from the file. #1156 ordered 27 cm
 * and got 37 cm: 1041 px at the 72 DPI phones and web tools write is 36.7 cm,
 * and the 27 in the email never reached the printer. So the file's own DPI
 * has to say the ordered size.
 *
 * The ordered size is the whole picture's. The By Size page takes the width
 * and height from the uploaded file, transparent margin and all, and so does
 * the resolution check the customer sees. #1204's A5 sheets came with a
 * margin of their own; cutting it off made them 14.4 × 21 cm with every
 * sticker 2.5 % bigger and touching the cut. So the margin stays. Only a
 * vector's page is cut away (`trimMargin`): its page size means nothing, and
 * the customer typed the size of the motif.
 *
 * The picture keeps its shape and is as large as fits in the box. When its
 * shape is not quite the box's (a size rounded to 0.1 cm, or a motif typed
 * as 10 × 10 cm that is 10 × 4), the rest of the box is transparent, so the
 * file still measures the box. `motifWidthMm` / `motifHeightMm` say what
 * part of it is the picture. `changed` is false when the file already says
 * all this.
 *
 * A picture that fills the box far better turned a quarter is turned first
 * (see turnToFit), and `turned` says so.
 */
export async function fitToPrintSize(
  buffer: Buffer,
  box: { widthMm: number; heightMm: number },
  options: { trimMargin?: boolean } = {},
): Promise<{
  png: Buffer;
  changed: boolean;
  dpi: number;
  widthMm: number;
  heightMm: number;
  motifWidthMm: number;
  motifHeightMm: number;
  turned: boolean;
}> {
  const open = (input: Buffer) => sharp(input, { limitInputPixels: false });
  const original = await open(buffer).metadata();
  // The profile goes along: dropped here, a 16-bit PNG's colours were
  // recomputed wrongly. #1204's orange [254,138,91] became [238,144,101] and
  // its lilac lost blue in the file sent to Poland.
  let upright = await open(buffer).rotate().keepIccProfile().png().toBuffer();
  let { width, height } = await open(upright).metadata();
  let whole = { left: 0, top: 0, width, height };
  let art = options.trimMargin ? await artworkBox(upright) : whole;

  const turned = turnToFit(art, box);
  if (turned) {
    // Cut first, then turned, in two steps: sharp orders one pipeline's
    // extract and rotate its own way.
    if (art !== whole) upright = await open(upright).extract(art).keepIccProfile().png().toBuffer();
    upright = await open(upright).rotate(-90).keepIccProfile().png().toBuffer();
    ({ width, height } = await open(upright).metadata());
    whole = { left: 0, top: 0, width, height };
    art = whole;
  }

  const boxInches = { width: box.widthMm / 25.4, height: box.heightMm / 25.4 };
  const dpi = Math.max(art.width / boxInches.width, art.height / boxInches.height);
  // #1148: a 22 016 px JPEG for an 8 cm logo is 7000 DPI and a 91 MB PNG.
  const outDpi = dpi > KEEP_DPI_UP_TO ? PRINT_DPI : dpi;
  const scale = outDpi / dpi;
  const canvas = {
    width: Math.max(1, Math.round(boxInches.width * outDpi)),
    height: Math.max(1, Math.round(boxInches.height * outDpi)),
  };
  const picture = {
    width: Math.min(canvas.width, Math.max(1, Math.round(art.width * scale))),
    height: Math.min(canvas.height, Math.max(1, Math.round(art.height * scale))),
  };
  const sizes = {
    dpi: outDpi,
    widthMm: box.widthMm,
    heightMm: box.heightMm,
    motifWidthMm: (picture.width / outDpi) * 25.4,
    motifHeightMm: (picture.height / outDpi) * 25.4,
    turned,
  };

  const asIs =
    !turned &&
    art === whole &&
    picture.width === width &&
    picture.height === height &&
    canvas.width === width &&
    canvas.height === height;
  if (original.format === "png" && asIs && Math.abs((original.density ?? 0) / outDpi - 1) < 0.001) {
    return { ...sizes, png: buffer, changed: false };
  }

  let pipeline = open(upright);
  if (art !== whole) pipeline = pipeline.extract(art);
  if (picture.width !== art.width || picture.height !== art.height) {
    pipeline = pipeline.resize({ width: picture.width, height: picture.height, fit: "fill" });
  }
  const left = Math.floor((canvas.width - picture.width) / 2);
  const top = Math.floor((canvas.height - picture.height) / 2);
  if (canvas.width !== picture.width || canvas.height !== picture.height) {
    pipeline = pipeline.ensureAlpha().extend({
      left,
      right: canvas.width - picture.width - left,
      top,
      bottom: canvas.height - picture.height - top,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    });
  }
  const png = await pipeline.withMetadata({ density: outDpi }).png().toBuffer();
  return { ...sizes, png, changed: true };
}

/** Where a PNG's motif sits: all of it, less any transparent margin. */
export async function artworkBox(png: Buffer): Promise<{ left: number; top: number; width: number; height: number }> {
  const open = (input: Buffer) => sharp(input, { limitInputPixels: false });
  const { width, height, hasAlpha } = await open(png).metadata();
  if (!hasAlpha) return { left: 0, top: 0, width, height };

  // Two steps: in one pipeline sharp trims before it picks the channel, so
  // a motif on a white, opaque background would lose its white margin.
  const alpha = await open(png).extractChannel("alpha").png().toBuffer();
  const { info } = await open(alpha)
    .trim({ background: "#000000", threshold: 10 })
    .toBuffer({ resolveWithObject: true });
  return {
    left: -(info.trimOffsetLeft ?? 0),
    top: -(info.trimOffsetTop ?? 0),
    width: info.width,
    height: info.height,
  };
}

/**
 * Convert various image formats to PNG for processing.
 * Handles TIFF, WebP, AVIF, BMP, and other formats Sharp supports.
 */
export async function convertToPng(buffer: Buffer): Promise<Buffer> {
  return sharp(buffer).png().toBuffer();
}

/**
 * Remove the solid background around a design: white, black or any one
 * colour, whichever frames it.
 *
 * Only background connected to the edge of the image is removed. This used
 * to clear every near-white pixel, so white text and white details inside a
 * logo turned transparent too, and in DTF they would print in the colour of
 * the garment instead of white. Anti-aliased edges against the background
 * fade out instead of leaving a halo.
 */
export async function removeBackground(buffer: Buffer): Promise<Buffer> {
  const img = sharp(await eightBitPicture(buffer), { limitInputPixels: false });
  const meta = await img.metadata();
  if (!meta.width || !meta.height) return buffer;

  const { data, info } = await img
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  clearEdgeBackground(data, info.width, info.height, info.channels);

  return sharp(data, {
    raw: { width: info.width, height: info.height, channels: info.channels },
  })
    .png()
    .toBuffer();
}

/**
 * Cut away empty transparent margins around a design.
 *
 * Files often carry a lot of empty canvas around the artwork — in real
 * uploads a median 13 %, up to 65 %. The customer sizes the file, not the
 * logo, so "10 cm" printed a smaller logo and the margin took film. Only
 * transparent edges are cut: a white margin on an opaque file may be part
 * of the design. Returns the input untouched when there is nothing to cut.
 */
export async function trimTransparentEdges(
  buffer: Buffer,
): Promise<{ buffer: Buffer; trimmed: boolean; width: number; height: number }> {
  const img = sharp(buffer, { limitInputPixels: false });
  const meta = await img.metadata();
  const width = meta.width || 0;
  const height = meta.height || 0;
  if (!meta.hasAlpha || width === 0 || height === 0) return { buffer, trimmed: false, width, height };

  // Against full transparency, so a logo touching the top-left corner is
  // not taken for background. The cut file is what prints.
  const { data, info } = await sharp(await eightBitPicture(buffer), { limitInputPixels: false })
    .trim({ background: { r: 0, g: 0, b: 0, alpha: 0 }, threshold: 10 })
    .png()
    .toBuffer({ resolveWithObject: true })
    .catch(() => ({ data: buffer, info: { width, height } as sharp.OutputInfo }));

  // A sliver is not worth re-encoding the file for.
  if (info.width >= width - 2 && info.height >= height - 2) {
    return { buffer, trimmed: false, width, height };
  }
  return { buffer: data, trimmed: true, width: info.width, height: info.height };
}

/**
 * The one colour that frames the design, the one removeBackground and
 * removeAllOfColor take away; null when no colour does (a photo, or a
 * design on transparency).
 */
export async function backgroundColorOf(buffer: Buffer): Promise<Rgb | null> {
  const { data, info } = await sharp(await eightBitPicture(buffer), { limitInputPixels: false })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return frameColor(data, info.width, info.height, info.channels)?.color ?? null;
}

/**
 * Make every pixel of the background's colour transparent — also inside
 * the design, like the counter of an "O". Only on request: it also clears
 * what the design is meant to print in that colour. The customer sees the
 * result before using it. White when no background colour is found, or
 * `only` when given.
 */
export async function removeAllOfColor(buffer: Buffer, only?: Rgb): Promise<Buffer> {
  const { data, info } = await sharp(await eightBitPicture(buffer), { limitInputPixels: false })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const color = only ?? frameColor(data, info.width, info.height, info.channels)?.color ?? WHITE;
  for (let i = 0; i < data.length; i += info.channels) {
    const d = distanceAt(data, i, color);
    if (d > LOOSE) continue;
    const a = d <= TIGHT ? 0 : Math.round((255 * (d - TIGHT)) / (LOOSE - TIGHT));
    data[i + 3] = Math.min(data[i + 3]!, a);
  }
  return sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } })
    .png()
    .toBuffer();
}

export type Rgb = [number, number, number];

const WHITE: Rgb = [255, 255, 255];
/** Within this of the background colour (per channel): cleared. */
const TIGHT = 15;
/** Up to this: faded, the anti-aliased edge of the design. */
const LOOSE = 35;
/** Alpha below this is not part of the picture. */
const VISIBLE = 16;
/**
 * More see-through than this inside what is visible, and a file has no
 * background left to take off. A box the design sits on fills its own
 * outline: a rounded card loses a few per cent at its corners.
 */
const SEE_THROUGH_MAX = 0.12;

function distanceAt(data: Buffer, i: number, c: Rgb): number {
  return Math.max(Math.abs(data[i]! - c[0]), Math.abs(data[i + 1]! - c[1]), Math.abs(data[i + 2]! - c[2]));
}

function isWhite(c: Rgb): boolean {
  return Math.min(c[0], c[1], c[2]) >= 235;
}

function toHex(c: Rgb): string {
  return "#" + c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
}

/**
 * The colour most of the edge of everything visible has, when one colour
 * makes up at least half of it — a frame. Null for a design on
 * transparency (its edge is mostly see-through) or a photo (many colours).
 */
function frameColor(
  data: Buffer,
  w: number,
  h: number,
  channels: number,
): { color: Rgb; edge: number[] } | null {
  const alpha = (p: number) => data[p * channels + 3]!;
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (alpha(row + x) >= VISIBLE) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;

  // Already on transparency: then what runs along the edge of the visible
  // part is the design, not a box around it. #1190's wash-care labels for
  // dark shirts, white lines and text on transparency with the outer lines
  // on that edge, were "freed" of their white background on upload and
  // printed without a line; #1066's name "ELVEDIN", black and cut tight to
  // its letters, was cleared whole as a black background. A real box
  // fills the visible part: an EPS's white page inside its transparent
  // margin, a logo on a black square, a JPG.
  let seeThrough = 0;
  for (let y = minY; y <= maxY; y++) {
    const row = y * w;
    for (let x = minX; x <= maxX; x++) if (alpha(row + x) < VISIBLE) seeThrough++;
  }
  if (seeThrough > (maxX - minX + 1) * (maxY - minY + 1) * SEE_THROUGH_MAX) return null;

  const edge: number[] = [];
  for (let x = minX; x <= maxX; x++) edge.push(minY * w + x, maxY * w + x);
  for (let y = minY + 1; y < maxY; y++) edge.push(y * w + minX, y * w + maxX);

  // Coarse buckets, so JPEG noise and a little shading stay one colour.
  const buckets = new Map<number, number[]>();
  for (const p of edge) {
    if (alpha(p) < VISIBLE) continue;
    const i = p * channels;
    const key = ((data[i]! >> 5) << 6) | ((data[i + 1]! >> 5) << 3) | (data[i + 2]! >> 5);
    const list = buckets.get(key);
    if (list) list.push(p);
    else buckets.set(key, [p]);
  }
  let best: number[] = [];
  for (const list of buckets.values()) if (list.length > best.length) best = list;
  if (best.length < edge.length * 0.5) return null;

  const sum = [0, 0, 0];
  for (const p of best) {
    const i = p * channels;
    sum[0] += data[i]!;
    sum[1] += data[i + 1]!;
    sum[2] += data[i + 2]!;
  }
  return { color: [sum[0]! / best.length, sum[1]! / best.length, sum[2]! / best.length], edge };
}

/**
 * Make a solid background transparent, in place. Returns how many visible
 * pixels it cleared (0 when there is no background) and its colour.
 *
 * A background is a frame around the design: the edge of everything
 * visible in the file is mostly one colour. That covers a JPG on white
 * paper, a logo on a black square, and an EPS whose white box sits inside a
 * transparent margin (Ghostscript renders the page that way, and a fill
 * that started at the file's own edge never reached the box). A white logo
 * on a transparent background has a mostly transparent edge and is left
 * alone — clearing "white connected to the edge" through the transparency
 * would have erased it. From the background on that edge, what is
 * connected to it is cleared; the same colour inside the design (text,
 * details) stays and prints. A scanline fill keeps the stack small even on
 * 40-megapixel renders.
 */
function clearEdgeBackground(
  data: Buffer,
  w: number,
  h: number,
  channels: number,
): { cleared: number; color: Rgb | null } {
  const frame = frameColor(data, w, h, channels);
  if (!frame) return { cleared: 0, color: null };
  const { color } = frame;
  const isBackground = (p: number) => {
    const i = p * channels;
    return data[i + 3]! >= VISIBLE && distanceAt(data, i, color) <= LOOSE;
  };

  const seen = new Uint8Array(w * h);
  const stack: number[] = [];
  for (const p of frame.edge) if (isBackground(p)) stack.push(p % w, Math.floor(p / w));

  while (stack.length > 0) {
    const y = stack.pop()!;
    let x = stack.pop()!;
    let p = y * w + x;
    if (seen[p] || !isBackground(p)) continue;
    // Walk left to the start of this run of background.
    while (x > 0 && !seen[p - 1] && isBackground(p - 1)) {
      x--;
      p--;
    }
    let aboveOpen = false;
    let belowOpen = false;
    for (; x < w && !seen[p] && isBackground(p); x++, p++) {
      seen[p] = 1;
      if (y > 0) {
        const up = p - w;
        const open = !seen[up] && isBackground(up);
        if (open && !aboveOpen) stack.push(x, y - 1);
        aboveOpen = open;
      }
      if (y < h - 1) {
        const down = p + w;
        const open = !seen[down] && isBackground(down);
        if (open && !belowOpen) stack.push(x, y + 1);
        belowOpen = open;
      }
    }
  }

  // Clear after the fill, so partial alphas don't change what counts as background.
  let cleared = 0;
  for (let p = 0; p < seen.length; p++) {
    if (!seen[p]) continue;
    const i = p * channels;
    const d = distanceAt(data, i, color);
    data[i + 3] = d <= TIGHT ? 0 : Math.min(data[i + 3]!, Math.round((255 * (d - TIGHT)) / (LOOSE - TIGHT)));
    cleared++;
  }
  return { cleared, color };
}

/**
 * Calculate actual DPI when placing an image at a given display size.
 */
export function calculateDisplayDpi(
  originalWidthPx: number,
  displayWidthMm: number,
): number {
  const displayWidthInches = displayWidthMm / 25.4;
  return Math.round(originalWidthPx / displayWidthInches);
}

export interface CompositeImage {
  buffer: Buffer;
  x: number; // px, top-left of the rotated bounding box
  y: number; // px
  width: number; // px, UNROTATED display width
  height: number; // px, UNROTATED display height
  rotation: number; // degrees clockwise
  flipX: boolean;
  flipY: boolean;
}

/**
 * Render a single placed image per the shared placement contract:
 * resize to unrotated display size → flip/flop (object space) →
 * rotate with transparent background. The resulting buffer IS the
 * axis-aligned bounding box of the placed image.
 */
export async function renderPlacedImage(img: {
  buffer: Buffer;
  width: number;
  height: number;
  rotation: number;
  flipX: boolean;
  flipY: boolean;
}): Promise<Buffer> {
  // Pass 1: resize to the unrotated display size.
  const resized = await sharp(await eightBitPicture(img.buffer), { limitInputPixels: false })
    .resize(img.width, img.height, { fit: "fill" })
    .ensureAlpha()
    .png()
    .toBuffer();

  if (!img.flipX && !img.flipY && img.rotation % 360 === 0) {
    return resized;
  }

  // Pass 2: flip/flop then rotate. sharp always applies flip/flop before
  // rotation within a pipeline, matching Fabric.js flip-then-rotate order.
  let processed = sharp(resized, { limitInputPixels: false });
  if (img.flipX) processed = processed.flop();
  if (img.flipY) processed = processed.flip();
  if (img.rotation % 360 !== 0) {
    processed = processed.rotate(img.rotation, {
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    });
  }
  return processed.png().toBuffer();
}

/**
 * Composite multiple images onto a transparent canvas at the specified dimensions.
 * Used for final export at 300 DPI.
 */
export async function compositeGangSheet(
  images: CompositeImage[],
  canvasWidthPx: number,
  canvasHeightPx: number,
): Promise<Buffer> {
  const canvas = sharp({
    create: {
      width: canvasWidthPx,
      height: canvasHeightPx,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
    limitInputPixels: false,
  });

  const compositeInputs: sharp.OverlayOptions[] = [];

  for (const img of images) {
    const processedBuffer = await renderPlacedImage(img);

    const left = Math.round(img.x);
    const top = Math.round(img.y);

    const meta = await sharp(processedBuffer, {
      limitInputPixels: false,
    }).metadata();
    const bboxW = meta.width || 0;
    const bboxH = meta.height || 0;

    // sharp cannot composite overlays outside the canvas. A copy on the
    // film edge (no margin) is nudged inside; one well outside is skipped.
    const fit = fitOverlay(
      left,
      top,
      bboxW,
      bboxH,
      canvasWidthPx,
      canvasHeightPx,
      Math.round((EDGE_SLACK_MM / 25.4) * 300),
    );
    if (!fit) {
      console.warn(
        `[export] Skipping copy outside canvas: left=${left}, top=${top}, bbox=${bboxW}x${bboxH}, canvas=${canvasWidthPx}x${canvasHeightPx}`,
      );
      continue;
    }

    compositeInputs.push({
      input: fit.extract
        ? await sharp(processedBuffer, { limitInputPixels: false }).extract(fit.extract).png().toBuffer()
        : processedBuffer,
      left: fit.left,
      top: fit.top,
      // Overlays keep sharp's 268-megapixel limit otherwise (a ready-made
      // sheet over ~3.3 m); see worker/jobs/export-gang-sheet.ts.
      limitInputPixels: false,
    });
  }

  // Set 300 DPI metadata in the output
  return canvas
    .composite(compositeInputs)
    .png()
    .withMetadata({ density: 300 })
    .toBuffer();
}

/**
 * Generate a low-resolution preview image from the composite.
 * WebP stops at 16 383 px a side, so a long sheet is narrowed to fit.
 */
export async function generatePreview(
  compositeBuffer: Buffer,
  maxWidth: number = 1200,
): Promise<Buffer> {
  return sharp(compositeBuffer, { limitInputPixels: false })
    .resize({ width: maxWidth, height: 16383, fit: "inside", withoutEnlargement: true })
    .webp({ quality: 85 })
    .toBuffer();
}

/**
 * Ensure exported PNG has correct 300 DPI metadata.
 */
export async function setDpiMetadata(
  buffer: Buffer,
  dpi: number = 300,
): Promise<Buffer> {
  return sharp(buffer, { limitInputPixels: false })
    .withMetadata({ density: dpi })
    .png()
    .toBuffer();
}
