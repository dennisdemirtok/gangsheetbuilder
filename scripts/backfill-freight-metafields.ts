/**
 * Write transfercraft.frakt (what BWS charged) to every order the app has
 * booked, for the weekly report. Safe to run again: it just rewrites the
 * same values. New bookings write it themselves.
 *
 *   npx tsx scripts/backfill-freight-metafields.ts          (write)
 *   npx tsx scripts/backfill-freight-metafields.ts --dry    (only list)
 */
import prisma from "../app/db.server";
import { collectOrderFreight, syncFreightMetafield } from "../app/lib/freight-metafield.server";

const SHOP = "viwrsi-jk.myshopify.com";
const dry = process.argv.includes("--dry");

const s = await prisma.session.findFirstOrThrow({ where: { isOnline: false, shop: SHOP } });
const gql = async (query: string, variables: Record<string, unknown>) =>
  (
    await fetch(`https://${SHOP}/admin/api/2025-04/graphql.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": s.accessToken },
      body: JSON.stringify({ query, variables }),
    })
  ).json();

const ids = new Set<string>();
for (const r of await prisma.gangSheet.findMany({
  where: { shopDomain: SHOP, shippingStatus: "booked", shopifyOrderId: { not: null } },
  select: { shopifyOrderId: true },
  distinct: ["shopifyOrderId"],
})) ids.add(r.shopifyOrderId!);
for (const r of await prisma.garmentOrder.findMany({ where: { shopDomain: SHOP, shippingStatus: "booked" }, select: { shopifyOrderId: true } })) ids.add(r.shopifyOrderId);
for (const r of await prisma.extraShipment.findMany({ where: { shopDomain: SHOP, status: "booked" }, select: { shopifyOrderId: true } })) ids.add(r.shopifyOrderId);

let ok = 0, failed = 0, total = 0, noPrice = 0;
const services: Record<string, number> = {};
for (const id of ids) {
  const name = (await prisma.gangSheet.findFirst({ where: { shopifyOrderId: id, orderName: { not: null } }, select: { orderName: true } }))?.orderName || id;
  if (dry) {
    const f = await collectOrderFreight(SHOP, id);
    if (!f) continue;
    total += f.kostnad_sek; noPrice += f.utan_pris; ok++;
    f.forsandelser.forEach((x) => (services[x.tjanst || "?"] = (services[x.tjanst || "?"] || 0) + 1));
    console.log(`${name}\t${f.kostnad_sek.toFixed(2)} kr\t${f.tjanster.join("+")}\t${f.paket} paket${f.utan_pris ? `, ${f.utan_pris} utan pris` : ""}`);
    continue;
  }
  const r = await syncFreightMetafield(SHOP, id, gql);
  if (r.ok && r.freight) {
    ok++; total += r.freight.kostnad_sek; noPrice += r.freight.utan_pris;
    r.freight.forsandelser.forEach((x) => (services[x.tjanst || "?"] = (services[x.tjanst || "?"] || 0) + 1));
    console.log(`${name}\t${r.freight.kostnad_sek.toFixed(2)} kr\t${r.freight.tjanster.join("+")}`);
  } else if (!r.ok) {
    failed++;
    console.log(`${name}\tFEL: ${r.error}`);
  }
  await new Promise((res) => setTimeout(res, 300)); // stay well under Shopify's rate limit
}
await prisma.$disconnect();
console.log(`\n${dry ? "Torrkörning: " : ""}${ok} ordrar, ${failed} fel, totalt ${total.toFixed(0)} kr i BWS-frakt, ${noPrice} paket utan pris. Tjänster: ${JSON.stringify(services)}`);
