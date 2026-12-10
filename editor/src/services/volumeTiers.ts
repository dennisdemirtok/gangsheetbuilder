import { isBusinessCustomer } from "./minOrder";
import { getPerDecimeterVariant } from "./storefrontPrices";

/**
 * Volume price per metre on gang sheets: 180 kr/m from 20 m, 150 kr/m from
 * 50 m on the DTF page. Shopify automatic discounts take it off in the cart
 * ("Gang sheet mängdrabatt 20+ m / 50+ m", a minimum subtotal on the price
 * product), so the builder only tells the customer; it never changes what is
 * put in the cart. The theme block says the steps (data-volume-tiers="20:180,
 * 50:150"), and pages without them (UV) show nothing.
 *
 * Business accounts get no automatic discounts on this store, so telling
 * them about one would be a promise the checkout breaks: they see nothing.
 */

export interface VolumeTier {
  /** From this many metres of sheets in the order. */
  fromM: number;
  /** Price per metre from there, kr. */
  pricePerM: number;
}

const root = () => document.getElementById("gangsheet-editor-root");

/** The steps the theme block gives, lowest first; empty when there are none. */
export function volumeTiers(): VolumeTier[] {
  const raw = root()?.dataset.volumeTiers || "";
  return raw
    .split(",")
    .map((part) => {
      const [from, price] = part.split(":").map((s) => Number(s.trim().replace(",", ".")));
      return { fromM: from, pricePerM: price };
    })
    .filter((t) => Number.isFinite(t.fromM) && t.fromM > 0 && Number.isFinite(t.pricePerM) && t.pricePerM > 0)
    .sort((a, b) => a.fromM - b.fromM);
}

/** The ordinary price per metre, from the per-decimetre variant Shopify priced for this buyer. */
export function basePricePerMetre(): number | null {
  const perDm = getPerDecimeterVariant();
  return perDm ? Math.round(perDm.priceSek * 10 * 100) / 100 : null;
}

export interface VolumeStatus {
  tiers: VolumeTier[];
  base: number;
  /** The step these metres reach, or null. */
  current: VolumeTier | null;
  /** The next step up, or null at the top. */
  next: VolumeTier | null;
  /** Kronor the discount takes off `sheetsTotal`, 0 below the first step. */
  saving: number;
}

/**
 * Where an order of `metres` stands. Null when there is nothing to tell:
 * no steps on this page, a business account, or a buyer whose own price is
 * already at or below the steps (a company catalog).
 */
export function volumeStatus(metres: number, sheetsTotal: number | null): VolumeStatus | null {
  const tiers = volumeTiers();
  const base = basePricePerMetre();
  if (tiers.length === 0 || base === null || isBusinessCustomer()) return null;
  if (tiers.every((t) => t.pricePerM >= base)) return null;
  const reached = tiers.filter((t) => metres + 1e-9 >= t.fromM);
  const current = reached.length > 0 ? reached[reached.length - 1] : null;
  const next = tiers.find((t) => t.fromM > metres + 1e-9) ?? null;
  const saving =
    current && sheetsTotal !== null ? Math.round(sheetsTotal * (1 - current.pricePerM / base)) : 0;
  return { tiers, base, current, next, saving };
}

/** "20,5 m" */
export function metreText(m: number): string {
  return `${m.toLocaleString("sv-SE", { maximumFractionDigits: 1 })} m`;
}
