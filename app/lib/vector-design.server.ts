import type { GangSheetImage } from "@prisma/client";
import sharp from "sharp";
import { convertToRaster, renderSvg, svgSizePt, trimTransparentEdges } from "./image-processing.server";

/**
 * A vector (EPS/AI/PS/PDF/SVG) is rendered once at upload (EPS at its own
 * size and 300 DPI, SVG at up to 8000 px) and cut to its artwork. Used
 * larger, that picture is stretched: #1024 printed a vector logo at 114 DPI.
 * Here it is drawn again from the vector, cut the same way, for the print
 * file and for a crop in the builder.
 */

type Design = Pick<GangSheetImage, "originalUrl" | "originalFilename" | "mimeType" | "widthPx" | "heightPx" | "dpiX">;

/**
 * Where the vector of a design is stored, or null for a picture. The
 * database points at the rendered PNG; the vector sits beside it as
 * original.<ext>, original.pdf for an AI saved as PDF, which is how the
 * upload stores it.
 */
export function vectorKeyOf(image: Design): string | null {
  const ext = (image.originalFilename?.split(".").pop() || "").toLowerCase();
  if (!["eps", "ai", "ps", "pdf", "svg"].includes(ext)) return null;
  const dir = image.originalUrl.slice(0, image.originalUrl.lastIndexOf("/") + 1);
  return `${dir}original.${image.mimeType === "application/pdf" ? "pdf" : ext}`;
}

/** The background-free version with that colour gone inside the design too, not only around it. */
export function clearedInside(bgRemovedUrl: string): boolean {
  return /\/bg-removed-all(-v\d+)?\.png$/.test(bgRemovedUrl);
}

/**
 * The design drawn from its vector, `scale` times the stored picture. Null
 * when it comes out in another shape than that picture, which is the one
 * the customer placed.
 */
export async function drawDesignVector(vector: Buffer, image: Design, scale: number): Promise<Buffer | null> {
  const ext = (image.originalFilename?.split(".").pop() || "").toLowerCase();
  let render: Buffer;
  if (ext === "svg") {
    // The DPI the stored picture was drawn at, scaled up to the print
    // size; at most 20 000 px on the long side. Read back, not worked
    // out again: an SVG that failed to render at upload is stored at 72.
    const size = await svgSizePt(vector);
    const longSideIn = (Math.max(size.width, size.height) || 1000) / 72;
    render = await renderSvg(vector, Math.min((image.dpiX || 300) * scale, 20000 / longSideIn));
  } else {
    const dpi = Math.min(2400, Math.ceil(300 * scale));
    render = await convertToRaster(vector, image.originalFilename || `design.${ext}`, dpi);
  }
  const trimmed = await trimTransparentEdges(render);
  if (trimmed.trimmed) render = trimmed.buffer;

  const meta = await sharp(render, { limitInputPixels: false }).metadata();
  const storedRatio = image.widthPx / Math.max(1, image.heightPx);
  const renderRatio = (meta.width || 1) / Math.max(1, meta.height || 1);
  if (Math.abs(renderRatio - storedRatio) / storedRatio < 0.02) return render;
  console.warn(
    `[vector] ${image.originalFilename}: render ${renderRatio.toFixed(3)} vs placed ${storedRatio.toFixed(3)} — using the upload raster`,
  );
  return null;
}
