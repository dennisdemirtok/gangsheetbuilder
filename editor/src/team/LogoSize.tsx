import { useEffect, useState } from "react";
import { LOGO_WIDTHS_CM, kr, logoKey, type PriceList } from "./data";

/**
 * A logo's print size, typed by the customer as a width or a height in cm.
 *
 * Clubs know their logo as "8 cm high", and the fixed widths (8, 15, 25 cm)
 * made a tall crest 8 × 9.6 cm with no way to ask for 8 cm high (Skutskärs
 * IF, 2026-12-11). The other side follows the logo's own proportions, the
 * proportions of what prints: the upload cuts transparent margins away, so
 * they are measured on the ink. The price still goes by the width, in the
 * steps of the price product ("Logga 8 cm" is any logo up to 8 cm wide).
 */

export interface LogoSizing {
  by: "width" | "height";
  cm: number;
}

export interface LogoDims {
  widthCm: number;
  /** Null while the proportions are unknown (a PDF, EPS or AI file has no picture here). */
  heightCm: number | null;
}

/** The smallest a logo may be, either side. */
const MIN_CM = 2;

/** Width and height from what was typed and the ink's width / height. */
export function logoDims(s: LogoSizing, aspect: number | null): LogoDims {
  if (s.by === "width") return { widthCm: s.cm, heightCm: aspect ? s.cm / aspect : null };
  // Sized by height before the proportions are known: square until they are.
  return { widthCm: aspect ? s.cm * aspect : s.cm, heightCm: s.cm };
}

/** 6.64 → "6,6". */
export function cmText(n: number): string {
  return String(Math.round(n * 10) / 10).replace(".", ",");
}

/** "6,6 × 8 cm", or "8 cm bred" while the height is unknown. */
export function sizeText(d: LogoDims): string {
  return d.heightCm ? `${cmText(d.widthCm)} × ${cmText(d.heightCm)} cm` : `${cmText(d.widthCm)} cm bred`;
}

/** Cart line properties for the size: the width always (the team order page reads it), the height when known. */
export function sizeProperties(d: LogoDims): Record<string, string> {
  return d.heightCm ? { Bredd: `${cmText(d.widthCm)} cm`, Höjd: `${cmText(d.heightCm)} cm` } : { Bredd: `${cmText(d.widthCm)} cm` };
}

/** "upp till 8 cm 4 kr · 15 cm 11 kr · 25 cm 22 kr", for the price note. */
export function logoPriceSteps(prices: PriceList, maxWidthCm = Infinity): string {
  // Every step a logo up to maxWidthCm can fall in: 12 cm still reaches the 15 cm step.
  return LOGO_WIDTHS_CM.filter((_, i) => i === 0 || LOGO_WIDTHS_CM[i - 1]! < maxWidthCm)
    .map((w, i) => {
      const p = prices.get(logoKey(w));
      return p ? `${i === 0 ? "upp till " : ""}${w} cm ${kr(p.price)}` : null;
    })
    .filter(Boolean)
    .join(" · ");
}

/**
 * Width / height of the ink in a picture: transparent margins cut away as
 * the upload cuts them (alpha above 10). Null when it cannot be read.
 */
export function measureInk(url: string | null): Promise<number | null> {
  if (!url) return Promise.resolve(null);
  return new Promise((resolve) => {
    const img = new Image();
    // Club logos come from Shopify's CDN, which allows reading them.
    if (!/^(blob|data):/.test(url)) img.crossOrigin = "anonymous";
    img.onload = () => {
      const nw = img.naturalWidth;
      const nh = img.naturalHeight;
      if (!nw || !nh) return resolve(null);
      const scale = Math.min(1, 800 / Math.max(nw, nh));
      const w = Math.max(1, Math.round(nw * scale));
      const h = Math.max(1, Math.round(nh * scale));
      try {
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) return resolve(nw / nh);
        ctx.drawImage(img, 0, 0, w, h);
        const data = ctx.getImageData(0, 0, w, h).data;
        let x0 = w;
        let y0 = h;
        let x1 = -1;
        let y1 = -1;
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            if (data[(y * w + x) * 4 + 3]! > 10) {
              if (x < x0) x0 = x;
              if (x > x1) x1 = x;
              if (y < y0) y0 = y;
              if (y > y1) y1 = y;
            }
          }
        }
        resolve(x1 < 0 ? nw / nh : (x1 - x0 + 1) / (y1 - y0 + 1));
      } catch {
        // A picture the canvas may not read: its whole size will do.
        resolve(nw / nh);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

/** measureInk for one picture that can change; null while measuring. */
export function useInkAspect(url: string | null): number | null {
  const [aspect, setAspect] = useState<number | null>(null);
  useEffect(() => {
    let alive = true;
    setAspect(null);
    void measureInk(url).then((a) => alive && setAspect(a));
    return () => {
      alive = false;
    };
  }, [url]);
  return aspect;
}

/** The sizing kept inside the limits, both sides: the typed side is narrowed. */
export function clampSizing(s: LogoSizing, aspect: number | null, maxWidthCm: number, maxHeightCm: number): LogoSizing {
  const max = s.by === "width" ? Math.min(maxWidthCm, aspect ? maxHeightCm * aspect : Infinity) : Math.min(maxHeightCm, aspect ? maxWidthCm / aspect : maxHeightCm);
  let cm = Math.round(Math.max(MIN_CM, Math.min(max, s.cm)) * 10) / 10;
  // Rounded past the limit (9.95 → 10.0 makes a sleeve logo 8.04 cm wide, the next price step): round down.
  if (cm > max + 1e-9) cm = Math.floor(max * 10 + 1e-9) / 10;
  return cm === s.cm ? s : { ...s, cm };
}

const INK = "#18181b";
const MUTED = "#6b6b70";
const LINE = "rgba(0,0,0,0.1)";

/**
 * "[ 8 ] cm  [bred | hög]   Blir 6,6 × 8 cm · 4 kr/st".
 * Height needs the logo's proportions, so a PDF, EPS or AI file is sized by width.
 */
export function LogoSizeField({
  value,
  onChange,
  aspect,
  hasPicture,
  maxWidthCm,
  maxHeightCm,
  prices,
  label,
}: {
  value: LogoSizing;
  onChange: (s: LogoSizing) => void;
  aspect: number | null;
  /** False for a file with no picture here (PDF, EPS, AI): only a width can be set. */
  hasPicture: boolean;
  maxWidthCm: number;
  maxHeightCm: number;
  prices: PriceList;
  label: string;
}) {
  const [draft, setDraft] = useState(cmText(value.cm));
  useEffect(() => setDraft(cmText(value.cm)), [value.cm]);

  // A PDF chosen in place of a picture sized by height: keep its size as a width.
  useEffect(() => {
    if (!hasPicture && value.by === "height") onChange(clampSizing({ by: "width", cm: value.cm }, null, maxWidthCm, maxHeightCm));
  }, [hasPicture, value.by]); // eslint-disable-line react-hooks/exhaustive-deps

  // A narrower limit (moved to the sleeve, a new file): narrow the size with it.
  useEffect(() => {
    const kept = clampSizing(value, aspect, maxWidthCm, maxHeightCm);
    if (kept !== value) onChange(kept);
  }, [aspect, maxWidthCm, maxHeightCm]); // eslint-disable-line react-hooks/exhaustive-deps

  const dims = logoDims(value, aspect);
  const price = prices.get(logoKey(dims.widthCm)) ?? null;
  const max = clampSizing({ ...value, cm: Infinity }, aspect, maxWidthCm, maxHeightCm).cm;
  const canHeight = hasPicture && aspect !== null;

  const type = (text: string) => {
    setDraft(text);
    const n = parseFloat(text.replace(",", "."));
    if (Number.isFinite(n) && n > 0) onChange({ ...value, cm: Math.min(n, max) });
  };
  const commit = () => {
    const kept = clampSizing(value, aspect, maxWidthCm, maxHeightCm);
    if (kept !== value) onChange(kept);
    setDraft(cmText(kept.cm));
  };
  // Switching side keeps the logo as big as it is.
  const switchTo = (by: LogoSizing["by"]) => {
    if (by === value.by) return;
    const cm = by === "width" ? dims.widthCm : dims.heightCm ?? value.cm;
    onChange(clampSizing({ by, cm: Math.round(cm * 10) / 10 }, aspect, maxWidthCm, maxHeightCm));
  };

  const seg = (on: boolean, disabled = false): React.CSSProperties => ({
    border: "none",
    background: on ? INK : "#fff",
    color: on ? "#fff" : disabled ? "#b4b4b8" : INK,
    fontWeight: on ? 600 : 400,
    fontFamily: "inherit",
    fontSize: 13,
    padding: "0 11px",
    cursor: disabled ? "not-allowed" : "pointer",
    height: "100%",
  });

  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "center", height: 40, border: "1px solid rgba(0,0,0,0.16)", borderRadius: 10, background: "#fff", overflow: "hidden" }}>
        <input
          type="text"
          inputMode="decimal"
          value={draft}
          aria-label={`${label}: ${value.by === "width" ? "bredd" : "höjd"} i cm`}
          onChange={(e) => type(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
          style={{ width: 52, border: "none", textAlign: "right", fontFamily: "inherit", fontSize: 16, color: INK, background: "transparent", padding: "0 2px 0 8px", fontVariantNumeric: "tabular-nums" }}
        />
        <span style={{ fontSize: 14, color: MUTED, padding: "0 10px 0 4px" }}>cm</span>
        <div role="group" aria-label={`${label}: mät bredd eller höjd`} style={{ display: "flex", height: "100%", borderLeft: `1px solid ${LINE}` }}>
          <button type="button" aria-pressed={value.by === "width"} onClick={() => switchTo("width")} style={seg(value.by === "width")}>
            bred
          </button>
          <button
            type="button"
            aria-pressed={value.by === "height"}
            disabled={!canHeight}
            title={canHeight ? undefined : hasPicture ? "Ladda upp loggan, sedan kan du välja höjd." : "Höjd går att välja för PNG, JPG och SVG. För PDF, EPS och AI väljer du bredd."}
            onClick={() => switchTo("height")}
            style={{ ...seg(value.by === "height", !canHeight), borderLeft: `1px solid ${LINE}` }}
          >
            hög
          </button>
        </div>
      </div>
      <span style={{ fontSize: 12.5, color: MUTED, lineHeight: 1.35 }}>
        {dims.heightCm ? (
          <>
            Blir <strong style={{ color: INK, fontWeight: 600 }}>{sizeText(dims)}</strong>
          </>
        ) : (
          "Höjden följer loggan"
        )}
        {price ? ` · ${kr(price.price)}/st` : ""}
        {value.cm >= max - 0.05 ? ` · max ${cmText(max)} cm ${value.by === "width" ? "bred" : "hög"}` : ""}
      </span>
    </div>
  );
}
