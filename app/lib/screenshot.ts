/**
 * Phone screenshots used as print files.
 *
 * Everything on the screen prints: the clock, the search bar, the other
 * pictures around the one the customer wanted. An abandoned checkout of
 * 2026-11-29 was a 1.5 m sheet of seven iPhone screenshots of Google image
 * results, club logos in the middle of each.
 *
 * Told by size alone. Designs are not made at a phone's exact screen size,
 * and a camera photo is 4:3, so the iPad sizes that are exactly 3:4 are left
 * out (a 4:3 photo resized by a messaging app looks like one). 16:9 sizes
 * are left out too: 1242 × 2208 was the old iPhone Plus screen, but the
 * uploads at that size (Oct–Nov 2026) were photos saved from Snapchat or
 * Instagram, and 1080 × 1920 is also Canva's story format. Against every
 * upload to 2026-12-01 the rule below found screenshots only, bar one
 * wallpaper made at iPhone size.
 *
 * Pure, no server imports. Mirrored by editor/src/utils/screenshot.ts and
 * the theme's blocks/custom-motif-upload.liquid (By Size pages) — change all
 * three.
 */

/** Screen sizes in pixels, short side × long side. */
const SCREEN_SIZES = new Set([
  // iPhone
  "1125x2436", // X, XS, 11 Pro
  "828x1792", // XR, 11
  "1242x2688", // XS Max, 11 Pro Max
  "1080x2340", // 12 mini, 13 mini
  "1170x2532", // 12–14, 16e
  "1284x2778", // 12–13 Pro Max, 14 Plus
  "1179x2556", // 14 Pro, 15, 15 Pro, 16
  "1290x2796", // 14 Pro Max, 15 Plus, 15 Pro Max, 16 Plus
  "1206x2622", // 16 Pro, 17, 17 Pro
  "1320x2868", // 16 Pro Max, 17 Pro Max
  "1260x2736", // Air
  // iPad, not the exact 3:4 ones
  "1488x2266", // mini
  "1640x2360", // 10th gen, Air 11"
  "1668x2388", // Pro 11"
  "1668x2420", // Pro 11" (M4)
  "2048x2732", // Pro 12.9", Air 13"
  "2064x2752", // Pro 13" (M4)
  // Android sizes off the 720/1080/1440 widths below
  "1220x2712", // Xiaomi, Redmi
  "1280x2856", // Pixel 9 Pro
  "1344x2992", // Pixel 8 Pro, 9 Pro XL
]);

/**
 * Android phones are mostly these widths, about twice as tall as wide.
 * Upright only: wide 2:1 pictures at these sizes were AI-made logos
 * (Gemini gives 2912 × 1440), never screenshots.
 */
const ANDROID_WIDTHS = [720, 1080, 1440];

export function isPhoneScreenshot(widthPx: number, heightPx: number): boolean {
  const short = Math.min(widthPx, heightPx);
  const long = Math.max(widthPx, heightPx);
  if (!(short > 0)) return false;
  if (SCREEN_SIZES.has(`${short}x${long}`)) return true;
  const ratio = heightPx / widthPx;
  return ANDROID_WIDTHS.includes(widthPx) && ratio >= 2 && ratio <= 2.3;
}

/** What to tell the customer, in Swedish, about one file. */
export function screenshotWarning(filename: string): string {
  return (
    `${filename} ser ut som en skärmdump från mobilen. Allt som syns på skärmen trycks med, även klockan och sökfältet. ` +
    "Beskär bilden i mobilen så att bara motivet är kvar och ladda upp den igen."
  );
}
