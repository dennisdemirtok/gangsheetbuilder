import prisma from "../db.server";

/**
 * What the order's BWS pickups really cost, written to the order in Shopify
 * as the metafield transfercraft.frakt (JSON). The weekly report reads it to
 * use the real freight cost per order instead of guessing 115 kr standard /
 * 200 kr express: BWS prices change, and an order paid as standard is
 * sometimes booked as Blue Express to give a good customer a faster parcel.
 *
 * Counted: the order's own booking (the same values sit on every sheet of the
 * order, so one is taken), the garment pickup at Printgood and every extra
 * shipment (reprints). A pickup booked by hand in the BWS portal has no price
 * in the app; it is counted in `utan_pris` so the report can estimate it.
 *
 * The namespace is not app-reserved on purpose: other apps with read_orders
 * (the report's Shopify connection) must be able to read it.
 */

export const FREIGHT_NAMESPACE = "transfercraft";
export const FREIGHT_KEY = "frakt";

/** SEK per unit, for a BWS price that comes back in another currency. */
const SEK_PER: Record<string, number> = {
  SEK: 1,
  EUR: 93 / 8.3, // same rate as the report uses for DTF film
  DKK: 1.5,
  PLN: 2.6,
};

export interface FreightShipment {
  typ: "order" | "plagg" | "extra";
  tjanst: string | null;
  pris: number | null;
  valuta: string | null;
  pris_sek: number | null;
  bokning: string | null;
  bokad: string | null;
}

export interface OrderFreight {
  kostnad_sek: number;
  paket: number;
  utan_pris: number;
  tjanster: string[];
  forsandelser: FreightShipment[];
  uppdaterad: string;
}

function toSek(price: number | null, currency: string | null): number | null {
  if (price == null) return null;
  const rate = SEK_PER[(currency || "SEK").toUpperCase()];
  return rate == null ? null : Math.round(price * rate * 100) / 100;
}

export async function collectOrderFreight(
  shopDomain: string,
  shopifyOrderId: string,
): Promise<OrderFreight | null> {
  const [sheet, garments, extras] = await Promise.all([
    prisma.gangSheet.findFirst({
      where: { shopDomain, shopifyOrderId, shippingStatus: "booked" },
      orderBy: { shippingBookedAt: "desc" },
      select: {
        shippingService: true,
        shippingPrice: true,
        shippingCurrency: true,
        bwsBookingId: true,
        shippingBookedAt: true,
      },
    }),
    prisma.garmentOrder.findMany({
      where: { shopDomain, shopifyOrderId, shippingStatus: "booked" },
      select: {
        shippingService: true,
        shippingPrice: true,
        shippingCurrency: true,
        bwsBookingId: true,
        shippingBookedAt: true,
      },
    }),
    prisma.extraShipment.findMany({
      where: { shopDomain, shopifyOrderId, status: "booked" },
      select: {
        shippingService: true,
        shippingPrice: true,
        shippingCurrency: true,
        bwsBookingId: true,
        createdAt: true,
      },
    }),
  ]);

  const shipments: FreightShipment[] = [];
  const add = (
    typ: FreightShipment["typ"],
    r: {
      shippingService: string | null;
      shippingPrice: number | null;
      shippingCurrency: string | null;
      bwsBookingId: string | null;
    },
    bokad: Date | null,
  ) =>
    shipments.push({
      typ,
      tjanst: r.shippingService,
      pris: r.shippingPrice,
      valuta: r.shippingCurrency,
      pris_sek: toSek(r.shippingPrice, r.shippingCurrency),
      bokning: r.bwsBookingId,
      bokad: bokad ? bokad.toISOString() : null,
    });

  if (sheet) add("order", sheet, sheet.shippingBookedAt);
  garments.forEach((g) => add("plagg", g, g.shippingBookedAt));
  extras.forEach((x) => add("extra", x, x.createdAt));
  if (shipments.length === 0) return null;

  // Orders sent in one parcel (samfrakt) carry the same booking, each with the
  // whole price: give each order its share, so the parcel is counted once.
  for (const s of shipments) {
    if (!s.bokning || s.pris_sek == null) continue;
    const orders = await prisma.gangSheet.findMany({
      where: {
        shopDomain,
        bwsBookingId: s.bokning,
        shippingStatus: "booked",
        shopifyOrderId: { not: null },
      },
      select: { shopifyOrderId: true },
      distinct: ["shopifyOrderId"],
    });
    if (orders.length > 1) s.pris_sek = Math.round((s.pris_sek / orders.length) * 100) / 100;
  }

  const priced = shipments.filter((s) => s.pris_sek != null);
  return {
    kostnad_sek: Math.round(priced.reduce((a, s) => a + (s.pris_sek || 0), 0) * 100) / 100,
    paket: shipments.length,
    utan_pris: shipments.length - priced.length,
    tjanster: [...new Set(shipments.map((s) => s.tjanst || "?"))],
    forsandelser: shipments,
    uppdaterad: new Date().toISOString(),
  };
}

type Graphql = (query: string, variables: Record<string, unknown>) => Promise<any>;

const SET_METAFIELD = `#graphql
  mutation SetFreight($metafields: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $metafields) {
      metafields { id }
      userErrors { field message }
    }
  }
`;

/**
 * Write the order's freight to Shopify. Pass `graphql` from a script; the
 * app leaves it out and the shop's offline session is used.
 */
export async function syncFreightMetafield(
  shopDomain: string,
  shopifyOrderId: string,
  graphql?: Graphql,
): Promise<{ ok: true; freight: OrderFreight | null } | { ok: false; error: string }> {
  try {
    const freight = await collectOrderFreight(shopDomain, shopifyOrderId);
    if (!freight) return { ok: true, freight: null };

    let run = graphql;
    if (!run) {
      const { unauthenticated } = await import("../shopify.server");
      const { admin } = await unauthenticated.admin(shopDomain);
      run = async (query, variables) => (await admin.graphql(query, { variables })).json();
    }
    const body = await run(SET_METAFIELD, {
      metafields: [
        {
          ownerId: `gid://shopify/Order/${shopifyOrderId}`,
          namespace: FREIGHT_NAMESPACE,
          key: FREIGHT_KEY,
          type: "json",
          value: JSON.stringify(freight),
        },
      ],
    });
    const errors = [
      ...(body?.errors ? [JSON.stringify(body.errors)] : []),
      ...(body?.data?.metafieldsSet?.userErrors || []).map((e: any) => e.message),
    ];
    if (errors.length) return { ok: false, error: errors.join("; ") };
    return { ok: true, freight };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

/** Fire and forget after a booking: a failed write must never fail the booking. */
export function syncFreightLater(shopDomain: string, shopifyOrderId: string) {
  syncFreightMetafield(shopDomain, shopifyOrderId)
    .then((r) => {
      if (!r.ok) console.error(`[freight] ${shopifyOrderId}: ${r.error}`);
    })
    .catch((e) => console.error(`[freight] ${shopifyOrderId}:`, e));
}
