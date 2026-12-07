/**
 * Turn a Shopify order into print jobs for the print shop's queue.
 *
 * Called for paid orders (orders/paid) and for B2B orders on invoice
 * (orders/create) — those are not paid when they are placed, by hand in the
 * admin or at checkout, and would otherwise never reach the queue.
 * Idempotent: a job is found again by its line item, and a job already in
 * production is never reset.
 */
import type { AdminApiContext } from "@shopify/shopify-app-remix/server";
import { getExportQueue, type ExportJobData } from "./queue.server";
import { Prisma } from "@prisma/client";
import prisma from "../db.server";
import { SHEET_WIDTH_MM } from "./constants";
import { bookOrderShipment } from "./order-shipment.server";
import { intakeGarments } from "./garment-intake.server";
import { intakeTeamOrder, teamShipTo } from "./team-intake.server";
import { isTeamOrder, splitTeamOrder } from "./team-orders";
import { checkNamesSheet } from "./names-count-check.server";
import {
  DEFAULT_PRINT_TYPE,
  detectPrintType,
  findUploadedFile,
  propertyMm,
  visibleProperties,
  NAMES_NOTE,
  type LineProperty,
} from "./print-jobs";

interface WebhookAddress {
  name?: string | null;
  company?: string | null;
  address1?: string | null;
  address2?: string | null;
  zip?: string | null;
  city?: string | null;
  country?: string | null;
  country_code?: string | null;
  phone?: string | null;
}

interface WebhookLineItem {
  id: number;
  product_id?: number | null;
  title?: string;
  variant_title?: string | null;
  sku?: string | null;
  vendor?: string | null;
  quantity?: number;
  price?: string;
  requires_shipping?: boolean;
  properties: LineProperty[];
}

export interface WebhookOrder {
  id: number;
  name?: string;
  created_at?: string | null;
  processed_at?: string | null;
  email?: string | null;
  phone?: string | null;
  financial_status?: string | null;
  payment_terms?: unknown;
  tags?: string | null;
  company?: { id?: number; location_id?: number } | null;
  customer?: { first_name?: string | null; last_name?: string | null } | null;
  shipping_address?: WebhookAddress | null;
  billing_address?: WebhookAddress | null;
  line_items: WebhookLineItem[];
}

/**
 * An order paid by invoice: it has payment terms, belongs to a company, or is
 * tagged "faktura" (a private customer on invoice, entered by hand — payment
 * terms can only be added after such an order exists).
 */
export function isInvoiceOrder(order: WebhookOrder): boolean {
  const paid = order.financial_status === "paid" || order.financial_status === "partially_refunded";
  const tagged = (order.tags || "").split(",").some((t) => t.trim().toLowerCase() === "faktura");
  return !paid && (Boolean(order.payment_terms) || Boolean(order.company) || tagged);
}

export async function intakeOrder(
  shop: string,
  payload: unknown,
  admin: AdminApiContext | undefined,
): Promise<void> {

  const order = payload as WebhookOrder;
  const lineItems = order.line_items || [];

  /*
   * Product types decide what is printed. The webhook does not carry them,
   * so look them up once. If that fails the product titles still classify
   * the DTF lines, just without a custom type such as "PolyBlock".
   */
  const productTypes = new Map<string, string>();
  const productIds = [
    ...new Set(lineItems.map((li) => li.product_id).filter(Boolean).map(String)),
  ];
  if (admin && productIds.length > 0) {
    try {
      const res = await admin.graphql(
        `#graphql
        query PrintProductTypes($ids: [ID!]!) {
          nodes(ids: $ids) { ... on Product { id productType } }
        }`,
        { variables: { ids: productIds.map((id) => `gid://shopify/Product/${id}`) } },
      );
      const body = await res.json();
      for (const node of body.data?.nodes ?? []) {
        if (node?.id) productTypes.set(node.id.split("/").pop(), node.productType || "");
      }
    } catch (error) {
      console.error(`[order-intake] Could not look up product types for ${order.id}:`, error);
    }
  }

  const gangSheetIdOf = (li: WebhookLineItem) =>
    li.properties?.find((p) => p.name === "_gang_sheet_id")?.value;
  const printTypeOf = (li: WebhookLineItem) =>
    gangSheetIdOf(li)
      ? detectPrintType(productTypes.get(String(li.product_id)), li.title) ?? DEFAULT_PRINT_TYPE
      : detectPrintType(productTypes.get(String(li.product_id)), li.title);

  /*
   * Everything printed leaves the print shop in Poland in one BWS parcel.
   * What is left — presses, blanks — ships some other way, so remember it:
   * the admin warns about it and auto-booking leaves mixed orders alone.
   */
  const otherLineItems = lineItems
    .filter((li) => li.requires_shipping !== false && !printTypeOf(li))
    .map((li) => ({
      title: [li.title, li.variant_title].filter(Boolean).join(" – "),
      quantity: li.quantity ?? 1,
    }));

  const ship = order.shipping_address || order.billing_address || null;

  /*
   * A team order's logos are printed here but go to the shop, which packs
   * them with the stock digits; New Wave sends the shirts to the customer.
   * teamOrder: true also keeps the customer from a tracking email for a
   * parcel addressed to the shop (sendTrackingToCustomer).
   */
  let teamAddress: Record<string, unknown> | null = null;
  if (isTeamOrder(splitTeamOrder(lineItems, productTypes))) {
    const to = await teamShipTo(shop).catch(() => null);
    if (to) teamAddress = { ...to, email: to.email ?? null, teamOrder: true };
  }

  // The order's own date: a builder sheet keeps the createdAt of the day the
  // customer started it, which can be a week before they paid.
  const placed = new Date(order.processed_at || order.created_at || "");
  const orderDetails = {
    shopifyOrderId: String(order.id),
    orderName: order.name ? String(order.name) : null,
    ...(Number.isNaN(placed.getTime()) ? {} : { orderedAt: placed }),
    otherLineItems: otherLineItems.length > 0 ? otherLineItems : Prisma.DbNull,
    customerName:
      ship?.name ||
      [order.customer?.first_name, order.customer?.last_name].filter(Boolean).join(" ") ||
      null,
    shippingAddress: teamAddress
      ? (teamAddress as Prisma.InputJsonObject)
      : ship
        ? {
            name: ship.name ?? null,
            company: ship.company ?? null,
            address1: ship.address1 ?? null,
            address2: ship.address2 ?? null,
            zip: ship.zip ?? null,
            city: ship.city ?? null,
            country: ship.country ?? null,
            countryCode: ship.country_code ?? null,
            phone: ship.phone ?? order.phone ?? null,
            email: order.email ?? null,
          }
        : Prisma.DbNull,
  };

  /*
   * Namn och Siffror: a team's names and numbers are one gang sheet, sold
   * as a cart line per size ("Namn 7 cm × 15", "Nummer 25 cm × 15") that
   * all point at it. The sheet is one job printed once, its pieces cut out;
   * a line's quantity is pieces, not copies of the sheet.
   */
  const namesSheets = new Set<string>();
  /** Names sheets found and linked to this order, checked against their lines below. */
  const linkedNames = new Set<string>();

  // Each line item is handled on its own so one bad line cannot fail the
  // webhook — Shopify retries non-200 responses over and over.
  for (const lineItem of lineItems) {
    try {
      const printType = printTypeOf(lineItem);
      if (!printType) continue;

      const lineDetails = {
        shopifyLineItemId: String(lineItem.id),
        printType,
        productTitle: lineItem.title ?? null,
        variantTitle: lineItem.variant_title ?? null,
        lineQuantity: lineItem.quantity ?? 1,
        lineProperties: visibleProperties(lineItem.properties || []).map((p) => ({
          name: String(p.name),
          value: String(p.value),
        })) as Prisma.InputJsonArray,
      };

      const gangSheetId = gangSheetIdOf(lineItem);
      if (gangSheetId && (lineItem.properties || []).some((p) => p.name === "_nn")) {
        if (namesSheets.has(gangSheetId)) continue;
        namesSheets.add(gangSheetId);
        lineDetails.lineQuantity = 1;
        lineDetails.lineProperties = [
          { name: NAMES_NOTE, value: "Klipp ut varje namn och nummer" },
          ...(lineDetails.lineProperties as Array<{ name: string; value: string }>),
        ] as Prisma.InputJsonArray;
      }
      const jobId = gangSheetId
        ? await linkGangSheet(shop, gangSheetId, order.id)
        : await createFileJob(shop, order.id, lineItem);
      if (!jobId) continue;
      if (gangSheetId && namesSheets.has(gangSheetId)) linkedNames.add(jobId);

      // A roll typed in by hand is made as long as the whole line ("1 meter"
      // × 4 is one 4 m roll), so it is printed once, not once per meter.
      if (!gangSheetId && orderedMetres(lineItem) !== null) lineDetails.lineQuantity = 1;

      // A sheet billed by the decimetre (any length but whole metres, and
      // every ready-made sheet) has quantity = decimetres × sheets. The
      // print shop needs the number of sheets: 15 on a 1,5 m sheet used to
      // read as "15 copies".
      const dmProp = (lineItem.properties || []).find((p) => p.name === "_decimeters")?.value;
      const perDecimetre = Boolean(dmProp) || /decimeter|\bdm\b/i.test(lineItem.variant_title || "");
      if (perDecimetre) {
        let dm = parseInt(String(dmProp ?? ""), 10);
        if (!(dm > 0)) {
          const sheet = await prisma.gangSheet.findUnique({ where: { id: jobId }, select: { heightMm: true } });
          dm = sheet ? Math.round(sheet.heightMm / 100) : 0;
        }
        if (dm > 0) lineDetails.lineQuantity = Math.max(1, Math.round((lineItem.quantity ?? dm) / dm));
      }

      // A redelivery of an order already in production must not send it back
      // to "Preparing file" — that used to reset printed sheets.
      const current = await prisma.gangSheet.findUnique({
        where: { id: jobId },
        select: { status: true },
      });
      const fresh = !current || current.status === "draft" || current.status === "pending";

      await prisma.gangSheet.update({
        where: { id: jobId },
        data: { ...orderDetails, ...lineDetails, ...(fresh ? { status: "pending" } : {}) },
      });
      if (!fresh) continue;

      // Deterministic jobId, so a webhook redelivery does not queue it twice.
      const jobData: ExportJobData = { gangSheetId: jobId, shopDomain: shop };
      await getExportQueue().add(`export-${jobId}`, jobData, {
        jobId: `export-${jobId}-${order.id}`,
      });
    } catch (error) {
      console.error(
        `[order-intake] Failed to process line item ${lineItem?.id} of order ${order.id}:`,
        error,
      );
    }
  }

  /*
   * Namn och Siffror: the pieces on each sheet against what its lines paid
   * for. A count changed in the cart never reached the sheet (#1342: 7 ESLÖV
   * paid, 1 printed). A mismatch gets a note on the job and a mail. Not
   * awaited: the mail must not hold up Shopify's 200.
   */
  for (const gangSheetId of linkedNames) {
    const lines = lineItems
      .filter((li) => gangSheetIdOf(li) === gangSheetId && (li.properties || []).some((p) => p.name === "_nn"))
      .map((li) => ({ variantTitle: li.variant_title, quantity: li.quantity ?? 1 }));
    void checkNamesSheet({ shop, gangSheetId, orderName: order.name ?? null, lines }).catch((error) =>
      console.error(`[order-intake] Could not check names sheet ${gangSheetId} of order ${order.id}:`, error),
    );
  }

  // Clothes are dropshipped from Printgood: their own list, never a print job.
  try {
    await intakeGarments(shop, order, productTypes);
  } catch (error) {
    console.error(`[order-intake] Could not record the clothes of order ${order.id}:`, error);
  }

  // Team orders: New Wave shirts and stock digits, their own list.
  try {
    await intakeTeamOrder(shop, order, productTypes);
  } catch (error) {
    console.error(`[order-intake] Could not record the team order ${order.id}:`, error);
  }

  /*
   * Optional: book the BWS pickup and label the moment the order is paid.
   * Off unless BWS_AUTO_BOOK=true — every booking sends a real courier to
   * the print shop. Not awaited, so Shopify gets its 200 within its timeout;
   * bookOrderShipment claims the order first, so a redelivery cannot book
   * twice. Orders that also hold presses or blanks are booked by hand.
   */
  if (process.env.BWS_AUTO_BOOK === "true" && otherLineItems.length === 0) {
    const linked = await prisma.gangSheet.count({
      where: { shopDomain: shop, shopifyOrderId: String(order.id) },
    });
    if (linked > 0) {
      void bookOrderShipment({
        shopDomain: shop,
        shopifyOrderId: String(order.id),
      }).catch((error) =>
        console.error(`[order-intake] BWS auto-booking failed for ${order.id}:`, error),
      );
    }
  }

}

/** The app-built gang sheet on this line, if it exists and is this shop's. */
async function linkGangSheet(shop: string, gangSheetId: string, orderId: number) {
  const gangSheet = await prisma.gangSheet.findUnique({
    where: { id: gangSheetId },
    select: { id: true, shopDomain: true },
  });
  if (!gangSheet) {
    console.warn(`[order-intake] Gang sheet ${gangSheetId} not found (order ${orderId}, shop ${shop})`);
    return null;
  }
  if (gangSheet.shopDomain !== shop) {
    console.warn(`[order-intake] Gang sheet ${gangSheetId} belongs to ${gangSheet.shopDomain}, not ${shop} — skipping`);
    return null;
  }
  return gangSheet.id;
}

/** Metres of roll a "per meter" line is for: "2 meter" × quantity, or null. */
function orderedMetres(lineItem: WebhookLineItem): number | null {
  const name = [lineItem.title, lineItem.variant_title].filter(Boolean).join(" ");
  if (!/per\s*met(er|re)|gang[\s-]?sheet/i.test(name)) return null;
  const variant = lineItem.variant_title || "";
  const num = (s: string) => parseFloat(s.replace(",", "."));
  // "Per decimeter" × 15 is 1,5 m, not 15 m.
  const dm = /(\d+(?:[.,]\d+)?)?\s*(?:decimet|dm\b)/i.exec(variant);
  const match = /(\d+(?:[.,]\d+)?)\s*(m\b|meter|metre)/i.exec(variant);
  const perUnit = dm ? (dm[1] ? num(dm[1]) : 1) / 10 : match ? num(match[1]) : 1;
  return perUnit * (lineItem.quantity ?? 1);
}

/**
 * A job for a line the app did not build. Usually the customer's motif,
 * printed the ordered number of times and cut out. A "per meter" line
 * without a builder sheet — an order typed in by hand in the admin, for a
 * company on invoice — is a roll of 58 cm film whose file is uploaded later
 * on the order page. Found again by line item id, so a webhook redelivery
 * does not create a second job.
 */
async function createFileJob(shop: string, orderId: number, lineItem: WebhookLineItem) {
  const existing = await prisma.gangSheet.findFirst({
    where: { shopDomain: shop, shopifyLineItemId: String(lineItem.id) },
    select: { id: true },
  });
  if (existing) return existing.id;

  const properties = lineItem.properties || [];
  const quantity = lineItem.quantity ?? 1;
  const unitPrice = parseFloat(lineItem.price || "");
  const metres = orderedMetres(lineItem);

  const job = await prisma.gangSheet.create({
    data: {
      sessionId: `order-${orderId}`,
      shopDomain: shop,
      ...(metres
        ? { kind: "gang_sheet", widthMm: SHEET_WIDTH_MM, heightMm: Math.round(metres * 1000) }
        : {
            kind: "cut",
            widthMm: propertyMm(properties, /bredd|width/i),
            heightMm: propertyMm(properties, /höjd|hojd|height/i),
          }),
      sourceFileUrl: findUploadedFile(properties),
      priceSEK: Number.isFinite(unitPrice) ? Math.round(unitPrice * quantity) : null,
      status: "pending",
    },
    select: { id: true },
  });
  return job.id;
}
