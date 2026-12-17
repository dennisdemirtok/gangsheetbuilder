// API service for communicating with the app proxy backend

let appProxyUrl = "";

export function setAppProxyUrl(url: string) {
  appProxyUrl = url;
}

export function getAppProxyUrl(): string {
  if (appProxyUrl) return appProxyUrl;
  const root = document.getElementById("gangsheet-editor-root");
  const url = root?.dataset.appProxyUrl || "";
  appProxyUrl = url;
  return url;
}

function getBaseUrl(): string {
  return getAppProxyUrl();
}

/** A refused API call: the server's message, its HTTP status and, when it sends one, a code. */
export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/**
 * The server refused to change a sheet that already belongs to an order
 * (app/lib/ordered-sheet.server.ts). What the customer has on screen then
 * goes in the cart as a new sheet.
 */
export function isSheetOrdered(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409 && error.code === "sheet_ordered";
}

async function fetchApi(path: string, options: RequestInit = {}): Promise<any> {
  const base = getBaseUrl();
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...options.headers,
    },
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({ error: response.statusText }));
    throw new ApiError(
      error.error || `API error: ${response.status}`,
      response.status,
      typeof error.code === "string" ? error.code : undefined,
    );
  }

  return response.json();
}

// Get presigned upload URL
export async function getPresignedUploadUrl(
  sessionId: string,
  filename: string,
  contentType: string,
): Promise<{ uploadUrl: string; imageId: string; key: string }> {
  return fetchApi("/api/presign", {
    method: "POST",
    body: JSON.stringify({ sessionId, filename, contentType }),
  });
}

// Upload file directly to R2 via presigned URL
export async function uploadToR2(
  presignedUrl: string,
  file: File,
): Promise<void> {
  await fetch(presignedUrl, {
    method: "PUT",
    body: file,
    headers: { "Content-Type": file.type },
  });
}

/**
 * Ensure a gangSheet exists. Creates one if not.
 * Returns the gangSheetId.
 */
export async function ensureGangSheet(
  sessionId: string,
  widthMm: number,
  heightMm: number,
  filmType: string,
  currentGangSheetId: string | null,
): Promise<string> {
  if (currentGangSheetId) return currentGangSheetId;

  const result = await createGangSheet({
    sessionId,
    widthMm,
    heightMm,
    filmType,
  });
  return result.gangSheet.id;
}

// Upload file via multipart
/** Where an upload is: bytes going up, then the server converting it. */
export interface UploadProgress {
  phase: "upload" | "processing";
  /** 0-1 of the bytes sent. */
  sent: number;
}

/** What the design uploaders' file pickers offer. BMP is drawn into a PNG on the way up. */
export const UPLOAD_ACCEPT =
  "image/png,image/jpeg,image/svg+xml,image/tiff,image/webp,image/gif,image/avif,image/bmp,application/pdf,.eps,.ai,.avif,.bmp";

/**
 * A BMP as a PNG, under its own name: the server cannot read BMP (it
 * became a grey placeholder), every browser can.
 */
async function readableFile(file: File): Promise<File> {
  if (file.type !== "image/bmp" && !/\.bmp$/i.test(file.name)) return file;
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
  bitmap.close();
  const png = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
  return png ? new File([png], file.name, { type: "image/png" }) : file;
}

/**
 * Upload one design. XMLHttpRequest rather than fetch, because only XHR
 * reports bytes sent: a 40 MB EPS used to sit on "Laddar upp…" with no
 * sign of life. After the last byte the server converts and trims the
 * file, which `phase: "processing"` reports.
 */
export async function uploadImage(
  file: File,
  sessionId: string,
  gangSheetId: string,
  onProgress?: (p: UploadProgress) => void,
): Promise<any> {
  const formData = new FormData();
  formData.append("file", await readableFile(file));
  formData.append("sessionId", sessionId);
  formData.append("gangSheetId", gangSheetId);

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${getBaseUrl()}/api/upload`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress?.({ phase: "upload", sent: e.loaded / Math.max(1, e.total) });
    };
    xhr.upload.onload = () => onProgress?.({ phase: "processing", sent: 1 });
    xhr.onload = () => {
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new Error(`Upload failed: ${xhr.statusText || xhr.status}`));
        return;
      }
      try {
        resolve(JSON.parse(xhr.responseText));
      } catch {
        reject(new Error("Servern svarade inte som väntat"));
      }
    };
    xhr.onerror = () => reject(new Error("Nätverksfel, kontrollera anslutningen"));
    xhr.send(formData);
  });
}

// Create a new gang sheet
export async function createGangSheet(data: {
  sessionId: string;
  widthMm: number;
  heightMm: number;
  filmType: string;
}): Promise<any> {
  return fetchApi("/api/gang-sheet", {
    method: "POST",
    body: JSON.stringify(data),
  });
}

interface PlacementPayloadImage {
  id: string;
  dbId?: string;
  groupId?: string;
  positionX: number;
  positionY: number;
  displayWidth: number;
  displayHeight: number;
  rotation: number;
  flipX: boolean;
  flipY: boolean;
  quantity: number;
  marginMm?: number;
  /** Set when the customer uses the background-free version. */
  bgRemovedUrl?: string;
}

/**
 * Serialize the current placements to the save payload.
 * Shared by AddToCartButton and AutoBuildButton so cart and
 * auto-build send byte-identical state to the backend.
 *
 * Copies of one design are separate images in the editor but a single row
 * in the database — they share a dbId. Collapse them into one entry and
 * send every copy's position in `placements`, otherwise each copy would
 * overwrite the previous one's position and only one would be printed.
 */
export function buildPlacementsPayload(
  images: PlacementPayloadImage[],
  sheetSize: { widthMm: number; heightMm: number },
  filmType: string,
): any {
  const byRecord = new Map<string, PlacementPayloadImage[]>();
  for (const img of images) {
    const key = img.dbId || img.id;
    const existing = byRecord.get(key);
    if (existing) existing.push(img);
    else byRecord.set(key, [img]);
  }

  const payloadImages = [...byRecord.entries()].map(([id, copies]) => {
    const first = copies[0]!;
    return {
      id,
      positionX: first.positionX,
      positionY: first.positionY,
      displayWidth: first.displayWidth,
      displayHeight: first.displayHeight,
      rotation: first.rotation,
      flipX: first.flipX,
      flipY: first.flipY,
      quantity: copies.length,
      marginMm: first.marginMm ?? 5,
      // Print the background-free version only if the customer kept it —
      // they can take a removed background back in the guide.
      useBgRemoved: Boolean(first.bgRemovedUrl),
      // Each copy's own rotation: the packer turns single copies 90°, and
      // the export used to print every copy at the first one's angle.
      placements: copies.map((c) => ({ xMm: c.positionX, yMm: c.positionY, rotation: c.rotation })),
    };
  });

  return {
    filmType,
    widthMm: sheetSize.widthMm,
    heightMm: sheetSize.heightMm,
    linkImages: true, // Signal to backend to link unlinked images
    images: payloadImages,
  };
}

// Update gang sheet (save canvas state)
export async function saveGangSheet(
  id: string,
  data: any,
): Promise<any> {
  return fetchApi(`/api/gang-sheet/${id}`, {
    method: "PUT",
    body: JSON.stringify(data),
  });
}

/**
 * A database row of its own for a design already on the sheet, so it can
 * be there at another size too: the save keeps one size per row. Same file,
 * nothing uploaded. Returns the new row's id.
 */
export async function copyDesign(imageId: string): Promise<string> {
  const { id } = await fetchApi("/api/copy-design", {
    method: "POST",
    body: JSON.stringify({ imageId }),
  });
  if (typeof id !== "string" || !id) throw new Error("Servern svarade inte som väntat");
  return id;
}

// Run auto-build
export async function autoBuild(data: {
  gangSheetId: string;
  sheetWidthMm: number;
  sheetHeightMm: number;
  gapMm?: number;
  /** One entry per copy; ids are the editor's image ids. */
  items?: { id: string; width: number; height: number }[];
}): Promise<any> {
  return fetchApi("/api/auto-build", {
    method: "POST",
    body: JSON.stringify(data),
  });
}

// Get pricing
export async function getPricing(): Promise<any> {
  return fetchApi("/api/pricing");
}

// Remove background
/**
 * Take the white background off a design. "all" also clears white inside
 * it (the hole of an "O") — offered after the customer has seen the first.
 */
export async function removeBg(imageId: string, mode: "background" | "all" = "background"): Promise<any> {
  return fetchApi("/api/remove-bg", {
    method: "POST",
    body: JSON.stringify({ imageId, mode }),
    // The guide waits for this before it builds: a dead connection must end.
    signal: AbortSignal.timeout?.(90_000),
  });
}

/** A design cut to its artwork, as a row of its own: the old one stays as it was. */
export interface CroppedDesign {
  id: string;
  originalUrl: string;
  thumbnailUrl: string;
  /** The same cut of the background-free version, when that is what prints. */
  bgRemovedUrl?: string;
  filename: string;
  width: number;
  height: number;
  dpi: number;
  /** How much of the old width and height is left, 0–1. */
  keptWidth: number;
  keptHeight: number;
}

/**
 * Cut the empty margin off a design. Null when there is none. `longSideMm`
 * is the largest size it is placed at: a vector is drawn for that, since
 * the cut copy is a picture.
 */
export async function cropDesign(
  imageId: string,
  useBgRemoved: boolean,
  longSideMm: number,
): Promise<CroppedDesign | null> {
  const data = await fetchApi("/api/crop", {
    method: "POST",
    body: JSON.stringify({ imageId, useBgRemoved, longSideMm }),
  });
  if (data.nothingToCrop) return null;
  if (typeof data.id !== "string" || !(data.keptWidth > 0) || !(data.keptHeight > 0)) {
    throw new Error("Servern svarade inte som väntat");
  }
  return data;
}

export interface SharpenedDesign {
  id: string;
  originalUrl: string;
  thumbnailUrl: string;
  width: number;
  height: number;
  filename: string;
  colors: string[];
  /** White is left in the holes of a one-colour logo, and would print. */
  whiteInside?: boolean;
}

/**
 * A pixelated flat logo traced into clean shapes and drawn again large. It
 * comes back as a new upload; nothing changes until the editor puts it in
 * place. Throws with a message to show when it cannot be done (a photo, a
 * painting). `withoutWhite` draws the holes of a one-colour logo
 * see-through, when the customer asks for it.
 */
export async function sharpenDesign(
  imageId: string,
  useBgRemoved: boolean,
  longSideMm: number,
  withoutWhite = false,
): Promise<SharpenedDesign> {
  const response = await fetch(`${getBaseUrl()}/api/fix-motif`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ imageId, useBgRemoved, longSideMm, withoutWhite }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || "Det gick inte att göra loggan skarp just nu.");
  return data;
}

// Prepare for cart
export async function prepareForCart(
  gangSheetId: string,
  quotedPrice?: number | null,
): Promise<any> {
  return fetchApi("/api/cart", {
    method: "POST",
    body: JSON.stringify({ gangSheetId, quotedPrice }),
  });
}

/**
 * Store a sheet's cart thumbnail (a data URL) and return the full address
 * it is served at, through the shop's app proxy, for the cart line's
 * _preview_url. The cart shows it in place of the price product's image.
 */
export async function uploadSheetThumbnail(gangSheetId: string, image: string): Promise<string> {
  const { key } = await fetchApi("/api/thumbnail", {
    method: "POST",
    body: JSON.stringify({ gangSheetId, image }),
  });
  if (typeof key !== "string" || !key) throw new Error("No thumbnail key");
  return new URL(`${getBaseUrl()}/api/image/${key}`, window.location.origin).href;
}


/* ─────────────── Ready-made sheets ───────────────
 * A customer who already has a finished 58 cm sheet uploads it whole
 * instead of laying one out. Same backend, same R2, same gang sheet
 * records — so it belongs next to the builder's calls rather than in a
 * second implementation inside the theme.
 */

export interface ReadySheetPresign {
  uploadUrl: string;
  sheetId: string;
  r2Key: string;
}

export async function presignReadySheet(file: File): Promise<ReadySheetPresign> {
  return fetchApi("/api/presign-sheet", {
    method: "POST",
    body: JSON.stringify({
      filename: file.name,
      contentType: file.type || "image/png",
      fileSize: file.size,
    }),
  });
}

/** PUT straight to storage so a 500 MB file never passes through the app. */
export function uploadReadySheetToStorage(
  uploadUrl: string,
  file: File,
  onProgress?: (percent: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", uploadUrl, true);
    xhr.setRequestHeader("Content-Type", file.type || "image/png");
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) {
        onProgress(Math.round((e.loaded / e.total) * 100));
      }
    };
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve()
        : reject(new Error(`Uppladdning till lagring misslyckades (${xhr.status})`));
    xhr.onerror = () => reject(new Error("Nätverksfel vid uppladdning"));
    xhr.send(file);
  });
}

export interface ReadySheetAnalysis {
  sheetId: string;
  gangSheetId: string | null;
  r2Key: string;
  filename: string;
  widthPx: number;
  heightPx: number;
  widthMm: number;
  heightMm: number;
  widthCm: number;
  heightCm: number;
  dpi: number;
  hasAlpha: boolean;
  fileSizeBytes: number;
  sizeKey: string;
  warnings: string[];
  approved: boolean;
  error?: string;
}

export async function analyzeReadySheet(
  presign: ReadySheetPresign,
  file: File,
): Promise<ReadySheetAnalysis> {
  return fetchApi("/api/analyze-sheet", {
    method: "POST",
    body: JSON.stringify({
      r2Key: presign.r2Key,
      sheetId: presign.sheetId,
      filename: file.name,
      fileSize: file.size,
    }),
  });
}
