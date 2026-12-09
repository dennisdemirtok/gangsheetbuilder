import { useEffect, useState } from "react";
import type { LoaderFunctionArgs, ActionFunctionArgs } from "@remix-run/node";
import { json } from "@remix-run/node";
import { useLoaderData, useFetcher, useNavigate, useRevalidator } from "@remix-run/react";
import {
  Page,
  Layout,
  Card,
  BlockStack,
  Text,
  Badge,
  Button,
  InlineStack,
  Box,
  TextField,
  DataTable,
  Banner,
  Checkbox,
  Popover,
  FormLayout,
  Modal,
  ButtonGroup,
} from "@shopify/polaris";
import { TitleBar, useAppBridge } from "@shopify/app-bridge-react";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import {
  getPresignedAttachmentUrl,
  getPresignedDownloadUrl,
} from "../lib/r2.server";
import {
  formatDateTime,
  orderLabel,
  printFileName,
  statusInfo,
} from "../lib/order-status";
import { orderPayment, syncOrderAddress, withOrderDetails } from "../lib/order-details.server";
import { NAMES_NOTE, cutJobCount, jobSize, noteProperties, printLabel, type LineProperty } from "../lib/print-jobs";
import { orderStatusOf } from "../lib/order-list.server";
import { normalizePhone } from "../lib/phone";
import { isVectorFormat, liveTextFonts, storeJobFile } from "../lib/job-file.server";
import { isPhoneScreenshot } from "../lib/screenshot";
import { saveBlob } from "../lib/save-file";
import { saveUrl } from "../lib/save-file";
import {
  BWS_SERVICES,
  getPickupAddress,
  isBwsTestEnvironment,
  missingPickupConfig,
  PACKAGE_CM,
  PICKUP_TIME,
  isSimulationEnabled,
  SIMULATED_PREFIX,
} from "../lib/bws-shipping.server";
import {
  markOrderShipped,
  registerManualBooking,
  bookOrderShipment,
  sendTrackingToCustomer,
  summarizeOrderShipment,
} from "../lib/order-shipment.server";
import { BwsShippingCard } from "../components/BwsShippingCard";
import { ExtraShipmentCard } from "../components/ExtraShipmentCard";
import { bookExtraShipment, listExtraShipments } from "../lib/extra-shipment.server";
import { missingMailConfig } from "../lib/mailer.server";
import { preparePrintFiles, sendOrderToPrintShop, smallMotifErrors } from "../lib/print-shop-email.server";
import { mergeCutJobs, splitSheet } from "../lib/merge-sheet.server";
import { applyFix, listSheetDesigns, previewFix, type FixTool } from "../lib/motif-fix.server";

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);

  let found = await prisma.gangSheet.findUnique({ where: { id: params.id } });
  if (!found || found.shopDomain !== session.shop) {
    throw new Response("Not found", { status: 404 });
  }
  // A name or address corrected on the order in Shopify shows here too.
  if (found.shopifyOrderId && (await syncOrderAddress(admin, session.shop, found.shopifyOrderId))) {
    found = (await prisma.gangSheet.findUnique({ where: { id: params.id } })) ?? found;
  }

  /*
   * The page is the whole Shopify order. Every printed line is its own job
   * in the database, and the page used to show just one of them: an order
   * with four cut motifs meant four pages to go through.
   */
  const allJobs = await prisma.gangSheet.findMany({
    where: found.shopifyOrderId
      ? { shopDomain: session.shop, shopifyOrderId: found.shopifyOrderId }
      : { id: found.id },
    orderBy: { createdAt: "asc" },
    include: {
      exports: { orderBy: { createdAt: "desc" }, take: 1 },
      images: { select: { dpiX: true, originalFilename: true, originalUrl: true, widthPx: true, heightPx: true, displayWidth: true } },
      _count: { select: { images: true } },
    },
  });

  // Cut jobs combined into one sheet are printed by it: shown on the sheet.
  const jobs = allJobs.filter((j) => !j.mergedIntoId);
  const combined = new Map<string, { count: number; pieces: number }>();
  for (const j of allJobs) {
    if (!j.mergedIntoId) continue;
    const c = combined.get(j.mergedIntoId) ?? { count: 0, pieces: 0 };
    combined.set(j.mergedIntoId, { count: c.count + 1, pieces: c.pieces + (j.lineQuantity ?? 1) });
  }
  const combinable = jobs.filter((j) => j.kind === "cut" && j.status !== "shipped" && j.status !== "draft");
  const combinablePieces = combinable.reduce((s, j) => s + (j.lineQuantity ?? 1), 0);

  const [[gangSheet], notes, previews, summary, extraShipments, payment, liveText] = await Promise.all([
    withOrderDetails(admin, session.shop, [found]),
    prisma.gangSheetNote.findMany({
      where: { gangSheetId: { in: allJobs.map((j) => j.id) } },
      orderBy: { createdAt: "desc" },
    }),
    Promise.all(jobs.map((j) => (j.previewUrl ? getPresignedDownloadUrl(j.previewUrl) : null))),
    found.shopifyOrderId ? summarizeOrderShipment(session.shop, found.shopifyOrderId) : null,
    found.shopifyOrderId ? listExtraShipments(session.shop, found.shopifyOrderId) : [],
    found.shopifyOrderId ? orderPayment(admin, found.shopifyOrderId) : null,
    // SVG text that is not outlines prints in a stand-in font (#1154).
    Promise.all(jobs.map((j) => liveTextFonts(j.images))),
  ]);
  const money = (amount: number, currency: string) =>
    currency === "SEK"
      ? `${Math.round(amount).toLocaleString("sv-SE")} kr`
      : `${amount.toLocaleString("en-GB", { maximumFractionDigits: 2 })} ${currency}`;

  const orderStatus = orderStatusOf(jobs);
  const onHold = jobs.find((j) => j.awaitingCustomerSince);
  const awaiting =
    onHold && orderStatus !== "shipped"
      ? { since: formatDateTime(onHold.awaitingCustomerSince!), note: onHold.awaitingCustomerNote }
      : null;

  const shipping = summary
    ? {
        summary,
        pickup: getPickupAddress(),
        pickupFrom: PICKUP_TIME,
        packageCm: { ...PACKAGE_CM },
        missingConfig: missingPickupConfig(),
        services: BWS_SERVICES,
        printShop: {
          defaultTo: process.env.PRINT_SHOP_EMAIL || "biuro@fancywork.pl",
          missingMail: missingMailConfig(),
          customerEmail:
            ((gangSheet.shippingAddress as { email?: string | null } | null)?.email) || null,
        },
        isTest: isBwsTestEnvironment(),
        simulation: isSimulationEnabled(),
        simulated: Boolean(gangSheet.bwsBookingId?.startsWith(SIMULATED_PREFIX)),
      }
    : null;

  return json({
    gangSheet: { ...gangSheet, status: orderStatus, notes },
    orderStatus,
    awaiting,
    orderedAt: formatDateTime(gangSheet.orderedAt ?? gangSheet.createdAt),
    hasLabel: Boolean(gangSheet.shippingLabelKey),
    shipping,
    // What the customer paid, to pick the service and the order of bookings.
    paid: payment
      ? {
          total: money(payment.total, payment.currency),
          shipping: payment.shipping
            ? {
                title: payment.shipping.title,
                price: money(payment.shipping.price, payment.currency),
                service: payment.shipping.service,
              }
            : null,
        }
      : null,
    // A second pickup is for an order whose first parcel has gone.
    extraShipments:
      shipping && (gangSheet.shippingStatus === "booked" || orderStatus === "shipped" || extraShipments.length > 0)
        ? extraShipments.map((x) => ({
            id: x.id,
            reference: x.reference,
            reason: x.reason,
            bwsBookingId: x.bwsBookingId,
            trackingNumber: x.trackingNumber,
            trackingUrl: x.trackingUrl,
            hasLabel: Boolean(x.shippingLabelKey),
            pickupDate: x.pickupDate,
            service: x.shippingService,
            price: x.shippingPrice != null ? `${x.shippingPrice} ${x.shippingCurrency ?? ""}`.trim() : null,
            bookedAt: formatDateTime(x.createdAt),
          }))
        : null,
    // Many cut motifs are hours of cutting: they can go on one sheet instead.
    combine:
      combinablePieces >= 2 && orderStatus !== "shipped"
        ? { jobs: combinable.length, pieces: combinablePieces }
        : null,
    jobs: jobs.map((job, i) => {
      const file = job.exports[0];
      const vector = job.kind === "cut" && isVectorFormat(file?.format);
      const dpi = job.kind === "cut" && !vector ? job.images[0]?.dpiX ?? null : null;
      /*
       * A gang sheet's print file is made at 300 DPI, but what prints sharp is
       * each design at the size the customer placed it. The lowest of those
       * is what to check.
       */
      const designDpis =
        job.kind === "gang_sheet"
          ? job.images
              .filter((img) => img.widthPx > 0 && (img.displayWidth ?? 0) > 0)
              .map((img) => Math.round(img.widthPx / ((img.displayWidth as number) / 25.4)))
          : [];
      const minDesignDpi = designDpis.length > 0 ? Math.min(...designDpis) : null;
      return {
        id: job.id,
        label: printLabel(job),
        cut: job.kind === "cut",
        size: jobSize(job),
        status: job.status,
        filmType: job.filmType,
        designs: job._count.images,
        dpi,
        sheetDpi: job.kind === "gang_sheet" ? file?.dpi ?? null : null,
        minDesignDpi,
        props: noteProperties((job.lineProperties as LineProperty[] | null) || []),
        previewUrl: previews[i],
        liveTextFonts: liveText[i],
        // A phone screenshot prints the whole screen: clock, search bar.
        screenshots: [
          ...new Set(job.images.filter((img) => isPhoneScreenshot(img.widthPx, img.heightPx)).map((img) => img.originalFilename)),
        ],
        hasFile: Boolean(file),
        vector,
        cutJob: job.kind === "cut",
        filename: job.kind === "cut" ? job.images[0]?.originalFilename ?? null : null,
        // Orders typed in by hand have no file until one is uploaded here.
        missingFile: !file && !job.sourceFileUrl && (job.kind === "cut" || job._count.images === 0),
        widthCm: job.widthMm / 10,
        heightCm: job.heightMm / 10,
        pieces: job.lineQuantity ?? 1,
        combinedFrom: combined.get(job.id) ?? null,
        // Namn och Siffror: the print shop cuts every piece, even on a combined sheet.
        namesSheet: ((job.lineProperties as LineProperty[] | null) || []).some((p) => p.name === NAMES_NOTE),
        fileMeta: file
          ? `${file.format.toUpperCase()}${file.fileSizeBytes ? ` ${(file.fileSizeBytes / 1024 / 1024).toFixed(1)} MB` : ""}`
          : null,
      };
    }),
  });
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  const formData = await request.formData();
  const action = formData.get("action") as string;
  // Private or company delivery as ticked on the card; unset = by the address.
  const residential =
    formData.get("residential") === "1" ? true : formData.get("residential") === "0" ? false : undefined;

  const gangSheet = await prisma.gangSheet.findUnique({
    where: { id: params.id },
  });

  if (!gangSheet || gangSheet.shopDomain !== session.shop) {
    return json({ error: "Not found" }, { status: 404 });
  }

  if (action === "download") {
    /*
     * The link is made at click time rather than on page load: a presigned
     * URL rendered into the page expired after an hour, and a print shop
     * leaves an order open far longer than that.
     */
    if (formData.get("kind") === "extra_label") {
      const extra = await prisma.extraShipment.findFirst({
        where: {
          id: String(formData.get("shipmentId") || ""),
          shopDomain: session.shop,
          shopifyOrderId: gangSheet.shopifyOrderId ?? "",
        },
      });
      if (!extra?.shippingLabelKey) return json({ error: "No label" }, { status: 404 });
      const ext = extra.shippingLabelKey.split(".").pop() || "pdf";
      return json({
        downloadUrl: await getPresignedAttachmentUrl(
          extra.shippingLabelKey,
          `${extra.reference.replace(/^#/, "")}_label.${ext}`,
        ),
      });
    }
    if (formData.get("kind") === "label") {
      if (!gangSheet.shippingLabelKey) {
        return json({ error: "No label" }, { status: 404 });
      }
      const ext = gangSheet.shippingLabelKey.split(".").pop() || "pdf";
      const name = `${orderLabel(gangSheet).replace(/^#/, "")}_label.${ext}`;
      return json({
        downloadUrl: await getPresignedAttachmentUrl(gangSheet.shippingLabelKey, name),
      });
    }

    // Any job of this order; the page lists them all.
    const jobId = String(formData.get("jobId") || gangSheet.id);
    const job = await prisma.gangSheet.findFirst({
      where: {
        id: jobId,
        shopDomain: session.shop,
        ...(gangSheet.shopifyOrderId ? { shopifyOrderId: gangSheet.shopifyOrderId } : { id: gangSheet.id }),
      },
    });
    const file = job
      ? await prisma.gangSheetExport.findFirst({
          where: { gangSheetId: job.id },
          orderBy: { createdAt: "desc" },
        })
      : null;
    if (!job || !file) return json({ error: "No print file yet" }, { status: 404 });

    // Downloading leaves the status alone. It used to count as handing the
    // order over, from when the print shop downloaded the files itself; now
    // the files are emailed, and a file downloaded to check it put #1031,
    // #1061 and #1063 under "With print shop" without being sent.
    return json({
      downloadUrl: await getPresignedAttachmentUrl(file.url, printFileName(job, file.format)),
    });
  }

  if (action === "update_phone") {
    // Couriers need a phone number; many orders come in without one.
    const address = (gangSheet.shippingAddress as Record<string, unknown> | null) || {};
    const phone = normalizePhone(String(formData.get("phone") || ""), address.countryCode as string | null);
    if (phone && !/^\+\d{7,15}$/.test(phone)) {
      return json({ errors: [`"${formData.get("phone")}" does not look like a phone number.`] });
    }
    const sheets = await prisma.gangSheet.findMany({
      where: gangSheet.shopifyOrderId
        ? { shopDomain: session.shop, shopifyOrderId: gangSheet.shopifyOrderId }
        : { id: gangSheet.id },
      select: { id: true, shippingAddress: true },
    });
    await prisma.$transaction(
      sheets.map((sheet) =>
        prisma.gangSheet.update({
          where: { id: sheet.id },
          data: {
            shippingAddress: {
              ...((sheet.shippingAddress as Record<string, unknown> | null) || {}),
              phone: phone || null,
            },
          },
        }),
      ),
    );
    return json({ phoneSaved: phone || "removed" });
  }

  if (action === "register_booking") {
    if (!gangSheet.shopifyOrderId) {
      return json({ errors: ["This sheet is not part of an order."] }, { status: 400 });
    }
    const label = formData.get("label");
    const hasLabel = label instanceof Blob && label.size > 0;
    if (hasLabel && label.size > 20 * 1024 * 1024) {
      return json({ errors: ["The label file is larger than 20 MB."] });
    }
    const service = String(formData.get("service") || "");
    const result = await registerManualBooking({
      shopDomain: session.shop,
      shopifyOrderId: gangSheet.shopifyOrderId,
      bookingId: String(formData.get("bookingId") || ""),
      trackingNumber: String(formData.get("trackingNumber") || ""),
      pickupDate: String(formData.get("pickupDate") || ""),
      service: BWS_SERVICES.some((s) => s.code === service) ? service : undefined,
      label: hasLabel
        ? { buffer: Buffer.from(await label.arrayBuffer()), filename: (label as File).name || "label.pdf" }
        : undefined,
    });
    return json(result.ok ? { success: true, notice: "Booking saved. You can send the order to the print shop now." } : { errors: result.errors });
  }

  if (action === "book_extra") {
    if (!gangSheet.shopifyOrderId) {
      return json({ errors: ["This sheet is not part of an order."] }, { status: 400 });
    }
    const field = (name: string) => String(formData.get(name) || "").trim();
    const weight = parseFloat(field("weightKg").replace(",", "."));
    const pickupDate = field("pickupDate");
    const service = field("service");
    const result = await bookExtraShipment({
      shopDomain: session.shop,
      shopifyOrderId: gangSheet.shopifyOrderId,
      orderName: orderLabel(gangSheet),
      reason: field("reason"),
      recipient: {
        name: field("name"),
        company: field("company"),
        address1: field("address1"),
        address2: field("address2"),
        zip: field("zip"),
        city: field("city"),
        countryCode: field("countryCode").toUpperCase(),
        phone: field("phone"),
        email: field("email"),
      },
      pickupDate: /^\d{4}-\d{2}-\d{2}$/.test(pickupDate) ? pickupDate : undefined,
      weightKg: weight > 0 && weight <= 30 ? weight : undefined,
      service: BWS_SERVICES.some((s) => s.code === service) ? service : undefined,
      residential,
    });
    return json(
      result.ok
        ? {
            success: true,
            notice: `${result.reference} booked${result.trackingNumbers.length ? ` · tracking ${result.trackingNumbers.join(", ")}` : ""}. Nobody was emailed.`,
            errors: result.labelMissing
              ? ["BWS booked it but the label was not saved. Get it from the BWS portal."]
              : undefined,
          }
        : { errors: result.errors },
    );
  }

  if (action === "set_size") {
    /*
     * Orders typed in by hand carry no size: the customer sent the motif by
     * email. A cut job is width × height × pieces; a roll is 58 cm wide and
     * only its length is set.
     */
    const job = await prisma.gangSheet.findFirst({
      where: {
        id: String(formData.get("jobId") || ""),
        shopDomain: session.shop,
        ...(gangSheet.shopifyOrderId ? { shopifyOrderId: gangSheet.shopifyOrderId } : { id: gangSheet.id }),
      },
      include: { images: { select: { id: true, widthPx: true }, take: 1 } },
    });
    if (!job) return json({ errors: ["Print job not found."] }, { status: 404 });
    if (job.status === "shipped") return json({ errors: ["This job has already shipped."] });

    const cm = (name: string) => parseFloat(String(formData.get(name) || "").replace(",", "."));
    const heightMm = Math.round(cm("heightCm") * 10);
    const widthMm = job.kind === "cut" ? Math.round(cm("widthCm") * 10) : job.widthMm;
    const pieces = job.kind === "cut" ? parseInt(String(formData.get("pieces") || ""), 10) : null;

    const errors: string[] = [];
    if (job.kind === "cut" && !(widthMm >= 10 && widthMm <= 580)) errors.push("Width must be 1–58 cm.");
    if (!(heightMm >= 10 && heightMm <= (job.kind === "cut" ? 1000 : 100_000))) {
      errors.push(job.kind === "cut" ? "Height must be 1–100 cm." : "Length must be 1 cm–1000 m.");
    }
    if (pieces !== null && !(pieces >= 1 && pieces <= 100_000)) errors.push("Pieces must be at least 1.");
    if (errors.length) return json({ errors });

    const image = job.images[0];
    const dpi = job.kind === "cut" && image && image.widthPx > 0 ? Math.round(image.widthPx / (widthMm / 25.4)) : null;
    await prisma.$transaction([
      prisma.gangSheet.update({
        where: { id: job.id },
        data: { widthMm, heightMm, ...(pieces !== null ? { lineQuantity: pieces } : {}) },
      }),
      ...(job.kind === "cut" && image
        ? [
            prisma.gangSheetImage.update({
              where: { id: image.id },
              data: {
                displayWidth: widthMm,
                displayHeight: heightMm,
                ...(pieces !== null ? { quantity: pieces } : {}),
                ...(dpi ? { dpiX: dpi, dpiY: dpi } : {}),
              },
            }),
          ]
        : []),
    ]);
    return json({ sizeSaved: true });
  }

  if (action === "replace_file") {
    /*
     * Swap a customer's file for a corrected one before it goes to the print
     * shop — e.g. a logo that came in as an unusable EPS. The old file stays
     * in storage; a note on the order records the swap.
     */
    const jobId = String(formData.get("jobId") || "");
    const job = await prisma.gangSheet.findFirst({
      where: {
        id: jobId,
        shopDomain: session.shop,
        ...(gangSheet.shopifyOrderId ? { shopifyOrderId: gangSheet.shopifyOrderId } : { id: gangSheet.id }),
      },
      include: { images: { select: { originalFilename: true }, take: 1 } },
    });
    const upload = formData.get("file");
    if (!job) return json({ errors: ["Print job not found."] }, { status: 404 });
    if (!(upload instanceof Blob) || upload.size === 0) {
      return json({ errors: ["Choose a file to upload."] });
    }
    if (upload.size > 150 * 1024 * 1024) {
      return json({ errors: ["The file is larger than 150 MB."] });
    }
    const name = (upload as File).name || "motif";
    const result = await storeJobFile({
      jobId: job.id,
      buffer: Buffer.from(await upload.arrayBuffer()),
      filename: name,
      contentType: upload.type,
    });
    await prisma.gangSheetNote.create({
      data: {
        gangSheetId: job.id,
        author: session.shop,
        body: `File replaced: ${name} (was ${
          job.kind === "gang_sheet" ? "the sheet generated from the builder" : job.images[0]?.originalFilename ?? "no file"
        })`,
      },
    });
    return json({
      replaced: true,
      notice: `${name} uploaded${result.vector ? " · vector" : result.dpi ? ` · ${result.dpi} DPI at print size` : ""}${result.hasPreview ? "" : " · no preview for this format"}`,
    });
  }

  if (action === "fix_preview" || action === "fix_apply" || action === "fix_designs") {
    /*
     * Remove a background or sharpen a logo for the customer instead of
     * mailing them about it: shown before and after, then used. A job on
     * this order only, as with replace_file.
     */
    const jobId = String(formData.get("jobId") || "");
    const job = await prisma.gangSheet.findFirst({
      where: {
        id: jobId,
        shopDomain: session.shop,
        ...(gangSheet.shopifyOrderId ? { shopifyOrderId: gangSheet.shopifyOrderId } : { id: gangSheet.id }),
      },
      select: { id: true },
    });
    if (!job) return json({ errors: ["Print job not found."] }, { status: 404 });
    if (action === "fix_designs") return json({ designs: await listSheetDesigns(session.shop, job.id) });
    const asked = formData.get("tool");
    const tool: FixTool = asked === "sharpen" ? "sharpen" : asked === "background-all" ? "background-all" : "background";
    const designId = (formData.get("designId") as string) || null;
    try {
      if (action === "fix_preview") {
        const result = await previewFix({ shop: session.shop, jobId: job.id, designId, tool });
        return json(result.ok ? { preview: { ...result, tool, designId } } : { errors: [result.error] });
      }
      const result = await applyFix({
        shop: session.shop,
        jobId: job.id,
        designId,
        tool,
        key: String(formData.get("key") || ""),
        author: session.shop,
      });
      return json(result.ok ? { applied: true, notice: result.notice } : { errors: [result.error] });
    } catch (error) {
      console.error(`[motif-fix] ${action} ${job.id}:`, error);
      return json({ errors: [`Could not fix the file: ${(error as Error).message}`] });
    }
  }

  // Status buttons act on the whole order: every job is printed together.
  if (action === "combine_cut_jobs") {
    if (!gangSheet.shopifyOrderId) {
      return json({ errors: ["This sheet is not part of an order."] }, { status: 400 });
    }
    const result = await mergeCutJobs({
      shopDomain: session.shop,
      shopifyOrderId: gangSheet.shopifyOrderId,
      author: session.shop,
    });
    if (!result.ok) return json({ errors: [result.error] });
    const jobsCombined = result.sheets.reduce((s, x) => s + x.jobs, 0);
    const pieces = result.sheets.reduce((s, x) => s + x.pieces, 0);
    const lengths = result.sheets.map((x) => `${x.heightMm / 10} cm`).join(" + ");
    return json({
      success: true,
      notice: `Combined ${cutJobCount(jobsCombined)} (${pieces} motifs) into ${result.sheets.length > 1 ? `${result.sheets.length} sheets` : "one sheet"}, ${lengths}.${
        result.reshaped.length > 0 ? ` ${result.reshaped.length} kept their own shape inside the size ordered, see the note.` : ""
      } The print file is being made.`,
      errors: result.skipped.length > 0 ? [`Left as cut jobs: ${result.skipped.join(", ")}`] : undefined,
    });
  }

  if (action === "split_sheet") {
    const result = await splitSheet({
      shopDomain: session.shop,
      sheetId: String(formData.get("sheetId") || ""),
      author: session.shop,
    });
    if (!result.ok) return json({ errors: [result.error] });
    // The combined sheet is gone; this page may have been its page.
    return json({ success: true, goTo: `/app/orders/${result.firstJobId}`, notice: "Back to one cut job per motif." });
  }

  const wholeOrder = gangSheet.shopifyOrderId
    ? { shopDomain: session.shop, shopifyOrderId: gangSheet.shopifyOrderId }
    : { id: gangSheet.id };

  // Moving the order on means the customer has answered.
  const resume = () =>
    prisma.gangSheet.updateMany({
      where: { ...wholeOrder, awaitingCustomerSince: { not: null } },
      data: { awaitingCustomerSince: null, awaitingCustomerNote: null },
    });

  if (action === "set_awaiting") {
    const note = String(formData.get("note") || "").trim().slice(0, 500);
    await prisma.gangSheet.updateMany({
      where: { ...wholeOrder, status: { not: "shipped" } },
      data: { awaitingCustomerSince: new Date(), awaitingCustomerNote: note || null },
    });
    await prisma.gangSheetNote.create({
      data: { gangSheetId: gangSheet.id, author: session.shop, body: `Waiting on customer${note ? `: ${note}` : ""}` },
    });
    return json({ success: true, notice: "Marked as waiting on customer" });
  } else if (action === "shipment_checked") {
    // The parcel had no carrier scan and was looked into: stop the daily reminder.
    await prisma.gangSheet.updateMany({ where: wholeOrder, data: { shipmentCheckedAt: new Date() } });
    const note = String(formData.get("note") || "").trim().slice(0, 500);
    await prisma.gangSheetNote.create({
      data: {
        gangSheetId: gangSheet.id,
        author: session.shop,
        body: `Parcel without carrier scan checked${note ? `: ${note}` : ""}`,
      },
    });
    return json({ success: true, notice: "Removed from the daily parcel reminder" });
  } else if (action === "clear_awaiting") {
    await resume();
    await prisma.gangSheetNote.create({
      data: { gangSheetId: gangSheet.id, author: session.shop, body: "Customer replied" },
    });
    return json({ success: true, notice: "Back in the queue" });
  } else if (action === "mark_printed") {
    await prisma.gangSheet.updateMany({
      where: { ...wholeOrder, status: { not: "shipped" } },
      data: { status: "printed" },
    });
    await resume();
  } else if (action === "mark_shipped") {
    const tracking = String(formData.get("trackingNumber") || "");
    if (!gangSheet.shopifyOrderId) {
      await prisma.gangSheet.update({
        where: { id: gangSheet.id },
        data: { status: "shipped", shippedAt: new Date(), trackingNumber: tracking.trim() || null },
      });
      return json({ success: true });
    }
    const result = await markOrderShipped({
      shopDomain: session.shop,
      shopifyOrderId: gangSheet.shopifyOrderId,
      trackingNumber: tracking,
      notifyCustomer: formData.get("notifyCustomer") === "1",
    });
    await resume();
    return json(
      result.ok
        ? { success: true, notice: result.notified ? "Marked as shipped · customer emailed the tracking." : "Marked as shipped." }
        : { errors: [`Marked as shipped, but Shopify was not updated: ${result.error}`] },
    );
  } else if (action === "book_bws") {
    if (!gangSheet.shopifyOrderId) {
      return json({ errors: ["This sheet is not part of an order."] }, { status: 400 });
    }
    const weight = parseFloat(String(formData.get("weightKg") || ""));
    const pickupDate = String(formData.get("pickupDate") || "");
    const service = String(formData.get("service") || "").trim();
    // The label gets the name and address the order has in Shopify now.
    await syncOrderAddress(admin, session.shop, gangSheet.shopifyOrderId);
    const result = await bookOrderShipment({
      shopDomain: session.shop,
      shopifyOrderId: gangSheet.shopifyOrderId,
      pickupDate: /^\d{4}-\d{2}-\d{2}$/.test(pickupDate) ? pickupDate : undefined,
      weightKg: weight > 0 && weight <= 30 ? weight : undefined,
      service: BWS_SERVICES.some((s) => s.code === service) ? service : undefined,
      residential,
    });
    return json(result.ok ? { success: true } : { errors: result.errors });
  } else if (action === "send_print_shop") {
    if (!gangSheet.shopifyOrderId) {
      return json({ errors: ["This sheet is not part of an order."] }, { status: 400 });
    }
    // One or more addresses, e.g. the print shop and a copy to ourselves.
    const recipients = String(formData.get("to") || "")
      .split(/[,;\s]+/)
      .map((a) => a.trim())
      .filter(Boolean);
    const invalid = recipients.filter((a) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a));
    if (recipients.length === 0 || invalid.length > 0 || recipients.length > 5) {
      return json({
        errors: [
          invalid.length > 0
            ? `Not a valid email address: ${invalid.join(", ")}`
            : "Enter up to five email addresses, separated by commas.",
        ],
      });
    }
    const to = [...new Set(recipients)].join(", ");
    // Files at print size, and a motif far smaller than ordered stops it here,
    // before a pickup is booked (#1326).
    const allowSmall = formData.get("allowSmall") === "1";
    const prepared = await preparePrintFiles(session.shop, gangSheet.shopifyOrderId);
    if (!prepared.ok) return json({ errors: [prepared.error] });
    if (prepared.small.length > 0 && !allowSmall) {
      return json({ errors: smallMotifErrors(prepared.small), smallMotifs: true });
    }
    // The label and the email get the name and address the order has in Shopify now.
    await syncOrderAddress(admin, session.shop, gangSheet.shopifyOrderId);
    // Book first when asked, so the label goes in the same email.
    if (formData.get("book") === "1" && gangSheet.shippingStatus !== "booked") {
      const weight = parseFloat(String(formData.get("weightKg") || ""));
      const pickupDate = String(formData.get("pickupDate") || "");
      const service = String(formData.get("service") || "").trim();
      const booking = await bookOrderShipment({
        shopDomain: session.shop,
        shopifyOrderId: gangSheet.shopifyOrderId,
        pickupDate: /^\d{4}-\d{2}-\d{2}$/.test(pickupDate) ? pickupDate : undefined,
        weightKg: weight > 0 && weight <= 30 ? weight : undefined,
        service: BWS_SERVICES.some((s) => s.code === service) ? service : undefined,
        residential,
      });
      if (!booking.ok) {
        return json({ errors: ["BWS booking failed, nothing was sent.", ...booking.errors] });
      }
    }
    const sent = await sendOrderToPrintShop({
      shopDomain: session.shop,
      shopifyOrderId: gangSheet.shopifyOrderId,
      to,
      message: String(formData.get("message") || ""),
      notifyCustomer: formData.get("notifyCustomer") === "1",
      allowSmall,
      prepared,
    });
    if (!sent.ok) return json({ errors: sent.errors, smallMotifs: sent.smallMotifs });
    await resume();
    return json({
      success: true,
      errors: sent.errors,
      notice: `Sent to ${to}${sent.attachedFiles ? " with the files attached" : " with download links"}${sent.customerNotified ? " · customer told production has started" : ""}.`,
    });
  } else if (action === "send_tracking") {
    if (!gangSheet.shopifyOrderId) {
      return json({ errors: ["This sheet is not part of an order."] }, { status: 400 });
    }
    const result = await sendTrackingToCustomer(session.shop, gangSheet.shopifyOrderId);
    return json(result.ok ? { success: true } : { errors: [result.error] });
  } else if (action === "add_note") {
    const body = String(formData.get("body") || "").trim();
    if (body) {
      await prisma.gangSheetNote.create({
        data: {
          gangSheetId: params.id!,
          author: session.shop,
          body: body.slice(0, 2000),
        },
      });
    }
  }

  return json({ success: true });
};

interface ShippingAddress {
  name?: string | null;
  company?: string | null;
  address1?: string | null;
  address2?: string | null;
  zip?: string | null;
  city?: string | null;
  country?: string | null;
  phone?: string | null;
  email?: string | null;
}

export default function OrderDetailPage() {
  const { gangSheet, orderStatus, awaiting, orderedAt, hasLabel, shipping, paid, extraShipments, jobs, combine } =
    useLoaderData<typeof loader>();
  const shopify = useAppBridge();
  const address = (gangSheet.shippingAddress as ShippingAddress | null) || null;
  const status = statusInfo(awaiting ? "awaiting" : orderStatus);
  const hasFiles = jobs.some((j) => j.hasFile);
  const missing = jobs.filter((j) => j.missingFile).length;
  const lowRes = jobs.filter((j) => j.dpi != null && j.dpi < 200).length;

  const nextStep =
    orderStatus === "pending"
      ? "Paid. The files are being prepared."
      : orderStatus === "exported"
        ? missing > 0
          ? `${missing} of the print jobs has no file. Contact the customer before printing.`
          : `Send the order to the print shop (right), or download ${jobs.length > 1 ? "all files" : "the file"} and print.`
        : status.hint;

  // Separate fetchers, so downloading does not spin the status buttons.
  const statusFetcher = useFetcher();
  const noteFetcher = useFetcher<{ success?: boolean }>();
  const downloadFetcher = useFetcher<{ downloadUrl?: string; error?: string }>();
  const [downloading, setDownloading] = useState<string | null>(null);
  const [zipping, setZipping] = useState(false);
  const [zoom, setZoom] = useState<{ url: string; title: string } | null>(null);
  const [note, setNote] = useState("");
  const revalidator = useRevalidator();

  const download = (kind: "file" | "label" | "extra_label", id?: string) => {
    setDownloading(id ?? kind);
    downloadFetcher.submit(
      { action: "download", kind, ...(id ? (kind === "extra_label" ? { shipmentId: id } : { jobId: id }) : {}) },
      { method: "post" },
    );
  };

  /** Every file of the order in one ZIP, like the bulk download in the list. */
  const downloadAll = async () => {
    if (jobs.length === 1) return download("file", jobs[0].id);
    setZipping(true);
    try {
      const res = await fetch(`/app/orders/download?orders=${gangSheet.shopifyOrderId}`);
      if (!res.ok) throw new Error(await res.text());
      saveBlob(await res.blob(), `${orderLabel(gangSheet).replace(/^#/, "")}_print-files.zip`);
      revalidator.revalidate();
    } catch (err) {
      console.error(err);
      shopify.toast.show("Could not download the files", { isError: true });
    } finally {
      setZipping(false);
    }
  };

  useEffect(() => {
    if (downloadFetcher.state !== "idle" || !downloadFetcher.data) return;
    if (downloadFetcher.data.downloadUrl) {
      saveUrl(downloadFetcher.data.downloadUrl);
    } else if (downloadFetcher.data.error) {
      shopify.toast.show(downloadFetcher.data.error, { isError: true });
    }
    setDownloading(null);
  }, [downloadFetcher.state, downloadFetcher.data, shopify]);

  useEffect(() => {
    if (noteFetcher.state === "idle" && noteFetcher.data?.success) setNote("");
  }, [noteFetcher.state, noteFetcher.data]);

  // While files are prepared, check back so the page moves on by itself.
  useEffect(() => {
    if (orderStatus !== "pending") return;
    const t = setInterval(() => revalidator.revalidate(), 10_000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderStatus]);

  const statusBusy = statusFetcher.state !== "idle";
  // Any order not yet shipped can be put on hold while the customer answers.
  const canHold = orderStatus !== "shipped" && orderStatus !== "draft";
  const [holdOpen, setHoldOpen] = useState(false);
  const clearAwaiting = () => statusFetcher.submit({ action: "clear_awaiting" }, { method: "post" });
  const downloadAllLabel = jobs.length > 1 ? `Download all files (${jobs.length})` : "Download file";

  return (
    <Page
      backAction={{ content: "Orders", url: "/app/orders" }}
      title={orderLabel(gangSheet)}
      titleMetadata={
        <InlineStack gap="200">
          <Badge tone={status.tone}>{status.label}</Badge>
          {paid?.shipping?.service === "EXP" && <Badge tone="attention">Express</Badge>}
        </InlineStack>
      }
      subtitle={[
        gangSheet.customerName,
        `Ordered ${orderedAt}`,
        paid?.total,
        paid?.shipping && `${paid.shipping.title} ${paid.shipping.price}`,
      ]
        .filter(Boolean)
        .join(" · ")}
      secondaryActions={[
        ...(canHold
          ? [
              awaiting
                ? { content: "Customer replied", onAction: clearAwaiting, loading: statusBusy }
                : { content: "Waiting on customer", onAction: () => setHoldOpen(true) },
            ]
          : []),
        ...(gangSheet.shopifyOrderId
          ? [{ content: "Open in Shopify", url: `shopify://admin/orders/${gangSheet.shopifyOrderId}` }]
          : []),
      ]}
    >
      <AwaitingModal open={holdOpen} onClose={() => setHoldOpen(false)} />
      <TitleBar title={orderLabel(gangSheet)} />
      {zoom && <Lightbox {...zoom} onClose={() => setZoom(null)} />}
      <Layout>
        <Layout.Section>
          <BlockStack gap="400">
            {/* The single thing to do next, for the whole order. */}
            <Card>
              <BlockStack gap="300">
                <Text as="h2" variant="headingMd">
                  Next step
                </Text>
                {awaiting ? (
                  <Banner
                    tone="warning"
                    title={`Waiting on the customer since ${awaiting.since}`}
                  >
                    <BlockStack gap="200">
                      {awaiting.note && <Text as="p">{awaiting.note}</Text>}
                      <Text as="p" variant="bodySm" tone="subdued">
                        The order is out of the To do list until they reply.
                      </Text>
                      <statusFetcher.Form method="post">
                        <input type="hidden" name="action" value="clear_awaiting" />
                        <Button submit loading={statusBusy}>Customer replied</Button>
                      </statusFetcher.Form>
                    </BlockStack>
                  </Banner>
                ) : (
                  <Text as="p" variant="bodyMd">
                    {nextStep}
                  </Text>
                )}
                {lowRes > 0 && (
                  <Banner tone="warning">
                    {`${lowRes} motif${lowRes > 1 ? "s have" : " has"} under 200 DPI at the ordered size and may print blurry.`}
                  </Banner>
                )}

                {(orderStatus === "exported" || orderStatus === "downloaded") && (
                  <InlineStack gap="200">
                    {hasFiles && (
                      <Button
                        variant={orderStatus === "exported" ? "primary" : undefined}
                        onClick={downloadAll}
                        loading={zipping || (jobs.length === 1 && downloading === jobs[0].id)}
                      >
                        {orderStatus === "downloaded" ? "Download again" : downloadAllLabel}
                      </Button>
                    )}
                    <statusFetcher.Form method="post">
                      <input type="hidden" name="action" value="mark_printed" />
                      <Button submit variant={orderStatus === "downloaded" ? "primary" : undefined} loading={statusBusy}>
                        Mark as printed
                      </Button>
                    </statusFetcher.Form>
                  </InlineStack>
                )}

                {(orderStatus === "printed" ||
                  orderStatus === "exported" ||
                  orderStatus === "downloaded") && (
                  <ShippedForm
                    primary={orderStatus === "printed"}
                    booked={gangSheet.shippingStatus === "booked"}
                  />
                )}

                {!awaiting && canHold && (
                  <InlineStack>
                    <Button onClick={() => setHoldOpen(true)}>Waiting on customer</Button>
                  </InlineStack>
                )}

                {orderStatus === "shipped" && (
                  <BlockStack gap="100">
                    {gangSheet.shippedAt && (
                      <Text as="p" variant="bodySm" tone="subdued">
                        Shipped {formatDateTime(gangSheet.shippedAt)}
                      </Text>
                    )}
                    {gangSheet.trackingNumber && (
                      <Text as="p" variant="bodySm">
                        Tracking: {gangSheet.trackingNumber}
                      </Text>
                    )}
                  </BlockStack>
                )}
              </BlockStack>
            </Card>

            {/* Every print job of the order, each with its file. */}
            <Card padding="0">
              <Box padding="400" paddingBlockEnd="200">
                <InlineStack align="space-between" blockAlign="center" gap="200">
                  <Text as="h2" variant="headingMd">
                    {jobs.length > 1 ? `Print jobs (${jobs.length})` : "Print job"}
                  </Text>
                  {combine && <CombineButton jobs={combine.jobs} pieces={combine.pieces} />}
                </InlineStack>
              </Box>
              {jobs.map((job) => (
                <Box
                  key={job.id}
                  padding="400"
                  borderBlockStartWidth="025"
                  borderColor="border-secondary"
                >
                  <InlineStack gap="400" wrap={false} blockAlign="start">
                    <div
                      style={{
                        width: 96,
                        height: 96,
                        flexShrink: 0,
                        borderRadius: 8,
                        border: "1px solid #e1e3e5",
                        // Mid-grey checks: white logos vanish on a white one.
                        background: "repeating-conic-gradient(#9e9e9e 0% 25%, #bdbdbd 0% 50%) 50%/12px 12px",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        overflow: "hidden",
                      }}
                    >
                      {job.previewUrl ? (
                        <button
                          type="button"
                          onClick={() => setZoom({ url: job.previewUrl!, title: `${job.label} · ${job.size}` })}
                          title="Show larger"
                          style={{ all: "unset", cursor: "zoom-in", display: "flex", width: "100%", height: "100%", alignItems: "center", justifyContent: "center" }}
                        >
                          <img
                            src={job.previewUrl}
                            alt=""
                            style={{ maxWidth: "100%", maxHeight: "100%", display: "block" }}
                          />
                        </button>
                      ) : (
                        <Text as="span" variant="bodyXs" tone="subdued">
                          {job.status === "pending" ? "Preparing" : "No preview"}
                        </Text>
                      )}
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <BlockStack gap="100">
                        <InlineStack gap="200" blockAlign="center">
                          <Badge tone={job.cut ? "info" : undefined}>{job.label}</Badge>
                          {job.filmType !== "standard" && <Badge>{job.filmType}</Badge>}
                          {job.liveTextFonts && <Badge tone="warning">SVG text not outlined</Badge>}
                          {job.screenshots.length > 0 && <Badge tone="warning">Phone screenshot</Badge>}
                        </InlineStack>
                        <Text as="p" variant="bodyMd" fontWeight="semibold">
                          {job.size}
                        </Text>
                        <Text as="p" variant="bodySm" tone="subdued">
                          {[
                            job.cut
                              ? "Print and cut out each copy"
                              : job.designs > 0
                                ? `Print as is · ${job.designs} design${job.designs === 1 ? "" : "s"}`
                                : "Print as is",
                            job.vector
                              ? "Vector file"
                              : job.dpi != null
                                ? `${job.dpi} DPI at print size`
                                : job.sheetDpi != null
                                  ? `${job.sheetDpi} DPI print file`
                                  : null,
                            job.minDesignDpi != null ? `designs from ${job.minDesignDpi} DPI` : null,
                            job.filename,
                            job.fileMeta,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </Text>
                        {job.minDesignDpi != null && (
                          <Text as="p" variant="bodySm" tone={job.minDesignDpi < 200 ? "caution" : "success"}>
                            {job.minDesignDpi < 200
                              ? "Some designs are low resolution at their placed size."
                              : "Resolution OK for print."}
                          </Text>
                        )}
                        {job.dpi != null && job.dpi < 200 && (
                          <Text as="p" variant="bodySm" tone="caution">
                            Low resolution for this size.
                          </Text>
                        )}
                        {job.liveTextFonts && (
                          <Text as="p" variant="bodySm" tone="caution">
                            An SVG has live text
                            {job.liveTextFonts.length > 0 ? ` in ${job.liveTextFonts.join(", ")}` : ""}: it prints in a
                            stand-in font, sometimes as symbols. Check the preview, or ask the customer for the text as
                            outlines.
                          </Text>
                        )}
                        {job.screenshots.length > 0 && (
                          <Text as="p" variant="bodySm" tone="caution">
                            {job.screenshots.length === 1 ? "A design is" : `${job.screenshots.length} designs are`} the
                            size of a phone screen ({job.screenshots.slice(0, 3).join(", ")}
                            {job.screenshots.length > 3 ? ", …" : ""}): if it is a screenshot, the clock and search bar
                            print too. Check the preview before sending to the print shop.
                          </Text>
                        )}
                        {job.missingFile && (
                          <Text as="p" variant="bodySm" tone="critical">
                            No print file yet. Upload it before sending to the print shop.
                          </Text>
                        )}
                        {job.props.map((p) => (
                          <Text as="p" variant="bodySm" key={p.name}>
                            <Text as="span" tone="subdued">{p.name}: </Text>
                            {p.value}
                          </Text>
                        ))}
                        {job.combinedFrom && (
                          <Text as="p" variant="bodySm" tone="subdued">
                            Combined from {cutJobCount(job.combinedFrom.count)} ({job.combinedFrom.pieces} motifs).{" "}
                            {job.namesSheet ? "The print shop cuts out each piece." : "The customer cuts them out."}
                          </Text>
                        )}
                      </BlockStack>
                    </div>
                    <BlockStack gap="200" inlineAlign="end">
                      {job.hasFile && (
                        <Button onClick={() => download("file", job.id)} loading={downloading === job.id}>
                          Download
                        </Button>
                      )}
                      <ReplaceFileButton jobId={job.id} label={job.hasFile ? "Replace file" : "Upload file"} />
                      {job.hasFile && <FixFileButton jobId={job.id} cut={job.cut} title={`${job.label} · ${job.size}`} />}
                      <EditSizeButton job={job} />
                      {job.combinedFrom && orderStatus !== "shipped" && <SplitSheetButton sheetId={job.id} />}
                    </BlockStack>
                  </InlineStack>
                </Box>
              ))}
            </Card>
          </BlockStack>
        </Layout.Section>

        <Layout.Section variant="oneThird">
          <BlockStack gap="400">
            <Card>
              <BlockStack gap="200">
                <Text as="h2" variant="headingMd">
                  Ship to
                </Text>
                {address ? (
                  <BlockStack gap="050">
                    <Text as="p" variant="bodyMd" fontWeight="semibold">
                      {address.name || gangSheet.customerName || "—"}
                    </Text>
                    {address.company && <Text as="p" variant="bodyMd">{address.company}</Text>}
                    <Text as="p" variant="bodyMd">{address.address1}</Text>
                    {address.address2 && <Text as="p" variant="bodyMd">{address.address2}</Text>}
                    <Text as="p" variant="bodyMd">
                      {[address.zip, address.city].filter(Boolean).join(" ")}
                    </Text>
                    <Text as="p" variant="bodyMd">{address.country}</Text>
                    <Box paddingBlockStart="100">
                      <PhoneField phone={address.phone ?? null} />
                      {address.email && (
                        <Text as="p" variant="bodySm" tone="subdued">{address.email}</Text>
                      )}
                    </Box>
                  </BlockStack>
                ) : (
                  <Text as="p" variant="bodySm" tone="subdued">
                    No shipping address on this order.
                  </Text>
                )}
              </BlockStack>
            </Card>

            {shipping && (
              <BwsShippingCard
                sheet={{ ...gangSheet, status: orderStatus }}
                shipping={shipping}
                paidShipping={paid?.shipping ?? null}
                company={Boolean(address?.company)}
                hasLabel={hasLabel}
                onDownloadLabel={() => download("label")}
                downloadingLabel={downloading === "label"}
              />
            )}

            {shipping && extraShipments && (
              <ExtraShipmentCard
                shipments={extraShipments}
                address={gangSheet.shippingAddress as Record<string, string | null> | null}
                customerName={gangSheet.customerName}
                defaults={{
                  pickupDate: shipping.summary.pickupDate,
                  weightKg: shipping.summary.weightKg,
                  service: gangSheet.shippingService || "EXP",
                }}
                services={shipping.services}
                pickupFrom={shipping.pickupFrom}
                isTest={shipping.isTest}
                missingConfig={shipping.missingConfig}
                onDownloadLabel={(id) => download("extra_label", id)}
                downloading={downloading}
              />
            )}

            {/* Notes — somewhere for the print shop and the store to talk
                about a job without leaving the app. */}
            <Card>
              <BlockStack gap="300">
                <Text as="h2" variant="headingMd">
                  Notes
                </Text>
                {gangSheet.notes.length > 0 && (
                  <BlockStack gap="200">
                    {gangSheet.notes.map((n) => (
                      <Box
                        key={n.id}
                        padding="300"
                        background="bg-surface-secondary"
                        borderRadius="200"
                      >
                        <BlockStack gap="100">
                          <Text as="p" variant="bodyMd">
                            {n.body}
                          </Text>
                          <Text as="p" variant="bodyXs" tone="subdued">
                            {formatDateTime(n.createdAt)}
                          </Text>
                        </BlockStack>
                      </Box>
                    ))}
                  </BlockStack>
                )}
                <noteFetcher.Form method="post">
                  <input type="hidden" name="action" value="add_note" />
                  <BlockStack gap="200">
                    <TextField
                      label="New note"
                      labelHidden
                      name="body"
                      value={note}
                      onChange={setNote}
                      multiline={2}
                      autoComplete="off"
                      placeholder="e.g. Reprinted because of a colour issue"
                    />
                    <InlineStack>
                      <Button submit disabled={!note.trim()} loading={noteFetcher.state !== "idle"}>
                        Add note
                      </Button>
                    </InlineStack>
                  </BlockStack>
                </noteFetcher.Form>
              </BlockStack>
            </Card>
          </BlockStack>
        </Layout.Section>
      </Layout>
    </Page>
  );
}

/**
 * Upload a corrected file for one print job. The file input is hidden; the
 * button opens it, and the upload starts as soon as a file is picked.
 */
function ReplaceFileButton({ jobId, label }: { jobId: string; label: string }) {
  const fetcher = useFetcher<{ replaced?: boolean; notice?: string; errors?: string[] }>();
  const shopify = useAppBridge();
  const inputId = `replace-${jobId}`;

  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data) return;
    if (fetcher.data.replaced) shopify.toast.show(fetcher.data.notice || "File replaced");
    else if (fetcher.data.errors) shopify.toast.show(fetcher.data.errors.join(" "), { isError: true });
  }, [fetcher.state, fetcher.data, shopify]);

  return (
    <>
      <input
        id={inputId}
        type="file"
        accept=".png,.jpg,.jpeg,.webp,.tif,.tiff,.eps,.ai,.pdf,.svg"
        style={{ display: "none" }}
        onChange={(e) => {
          const file = e.currentTarget.files?.[0];
          if (!file) return;
          const data = new FormData();
          data.append("action", "replace_file");
          data.append("jobId", jobId);
          data.append("file", file);
          fetcher.submit(data, { method: "post", encType: "multipart/form-data" });
          e.currentTarget.value = "";
        }}
      />
      <Button
        variant="plain"
        loading={fetcher.state !== "idle"}
        onClick={() => document.getElementById(inputId)?.click()}
      >
        {label}
      </Button>
    </>
  );
}

/**
 * Remove a background or sharpen a logo. A cut job's file is fixed as a
 * whole; on a gang sheet the shop picks the design first. The fix is made
 * and shown next to the file as it is, and "Use" puts it in its place.
 */
function FixFileButton({ jobId, cut, title }: { jobId: string; cut: boolean; title: string }) {
  type Design = {
    id: string;
    filename: string;
    copies: number;
    widthMm: number;
    dpi: number | null;
    vector: boolean;
    bgRemoved: boolean;
    thumbnail: string | null;
  };
  type Preview = { key: string; before: string; after: string; summary: string; warning: string | null; inside: string | null; tool: string; designId: string | null };
  const fetcher = useFetcher<{ preview?: Preview; applied?: boolean; notice?: string; designs?: Design[]; errors?: string[] }>();
  const shopify = useAppBridge();
  const [open, setOpen] = useState(false);
  const [designs, setDesigns] = useState<Design[] | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A grey logo (#1151) all but vanishes on grey checks: look at it on white or black too.
  const [backdrop, setBackdrop] = useState<"checks" | "white" | "black">("checks");
  const busy = fetcher.state !== "idle";
  const pending = busy ? String(fetcher.formData?.get("action") ?? "") : "";

  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data) return;
    const data = fetcher.data;
    if (data.designs) setDesigns(data.designs);
    if (data.preview) {
      setPreview(data.preview);
      setError(null);
    }
    if (data.errors) setError(data.errors.join(" "));
    if (data.applied) {
      setOpen(false);
      setPreview(null);
      shopify.toast.show(data.notice || "File fixed");
    }
  }, [fetcher.state, fetcher.data, shopify]);

  const submit = (fields: Record<string, string>) => {
    setError(null);
    fetcher.submit({ jobId, ...fields }, { method: "post" });
  };
  const run = (tool: "background" | "background-all" | "sharpen", designId?: string) =>
    submit({ action: "fix_preview", tool, ...(designId ? { designId } : {}) });
  const show = () => {
    setOpen(true);
    setPreview(null);
    setError(null);
    if (!cut) submit({ action: "fix_designs" });
  };
  const checks = {
    checks: "repeating-conic-gradient(#9e9e9e 0% 25%, #bdbdbd 0% 50%) 50%/14px 14px",
    white: "#ffffff",
    black: "#111111",
  }[backdrop];
  const backdrops = (
    <InlineStack gap="200" blockAlign="center">
      <Text as="span" variant="bodySm" tone="subdued">Background</Text>
      <ButtonGroup variant="segmented">
        {(["checks", "white", "black"] as const).map((b) => (
          <Button key={b} size="slim" pressed={backdrop === b} onClick={() => setBackdrop(b)}>
            {b === "checks" ? "Checks" : b === "white" ? "White" : "Black"}
          </Button>
        ))}
      </ButtonGroup>
    </InlineStack>
  );
  const picture = (url: string, label: string) => (
    <BlockStack gap="100">
      <Text as="p" variant="bodySm" tone="subdued">{label}</Text>
      <div style={{ background: checks, border: "1px solid #e1e3e5", borderRadius: 8, height: 300, display: "flex", alignItems: "center", justifyContent: "center", overflow: "hidden" }}>
        <img src={url} alt="" style={{ maxWidth: "100%", maxHeight: "100%", display: "block" }} />
      </div>
    </BlockStack>
  );

  return (
    <>
      <Button variant="plain" onClick={show}>
        {cut ? "Remove background / sharpen" : "Fix designs"}
      </Button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={`Fix the file · ${title}`}
        size="large"
        primaryAction={
          preview
            ? {
                content: preview.tool === "sharpen" ? "Use the sharpened logo" : "Use without background",
                loading: pending === "fix_apply",
                disabled: busy && pending !== "fix_apply",
                onAction: () =>
                  submit({
                    action: "fix_apply",
                    tool: preview.tool,
                    key: preview.key,
                    ...(preview.designId ? { designId: preview.designId } : {}),
                  }),
              }
            : undefined
        }
        secondaryActions={[
          ...(preview && !cut ? [{ content: "Back to the designs", onAction: () => setPreview(null) }] : []),
          { content: "Close", onAction: () => setOpen(false) },
        ]}
      >
        <Modal.Section>
          <BlockStack gap="400">
            {error && <Banner tone="warning">{error}</Banner>}
            {cut && !preview && (
              <BlockStack gap="300">
                <Text as="p">
                  Remove background makes a one-colour box around the motif transparent (also for PDF, EPS
                  and AI) and fits what is left to the size ordered. Everywhere also takes that colour where
                  the motif shuts it in, inside letters and shapes; on a file that is transparent already, the
                  white left inside (#1163). Sharpen logo traces a flat logo into clean shapes and draws it
                  again at 600 DPI; photos and paintings are left alone.
                </Text>
                <InlineStack gap="200">
                  <Button onClick={() => run("background")} loading={pending === "fix_preview" && fetcher.formData?.get("tool") === "background"} disabled={busy}>
                    Remove background
                  </Button>
                  <Button onClick={() => run("background-all")} loading={pending === "fix_preview" && fetcher.formData?.get("tool") === "background-all"} disabled={busy}>
                    Remove everywhere (inside letters too)
                  </Button>
                  <Button onClick={() => run("sharpen")} loading={pending === "fix_preview" && fetcher.formData?.get("tool") === "sharpen"} disabled={busy}>
                    Sharpen logo
                  </Button>
                </InlineStack>
              </BlockStack>
            )}
            {!cut && !preview && (
              <BlockStack gap="300">
                {designs && designs.length > 0 && backdrops}
                {!designs && <Text as="p" tone="subdued">Loading the designs…</Text>}
                {designs?.length === 0 && <Text as="p" tone="subdued">No placed designs on this sheet.</Text>}
                {designs?.map((d) => (
                  <InlineStack key={d.id} gap="300" blockAlign="center" wrap={false}>
                    <div style={{ width: 64, height: 64, flexShrink: 0, background: checks, borderRadius: 6, display: "flex", alignItems: "center", justifyContent: "center", overflow: "hidden" }}>
                      {d.thumbnail && <img src={d.thumbnail} alt="" style={{ maxWidth: "100%", maxHeight: "100%" }} />}
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <Text as="p" variant="bodyMd" truncate>{d.filename}</Text>
                      <Text as="p" variant="bodySm" tone={d.dpi != null && d.dpi < 200 && !d.vector ? "caution" : "subdued"}>
                        {[`${d.copies} ×`, `up to ${d.widthMm / 10} cm`, d.vector ? "vector" : d.dpi != null ? `${d.dpi} DPI` : null, d.bgRemoved ? "background removed" : null]
                          .filter(Boolean)
                          .join(" · ")}
                      </Text>
                    </div>
                    {!d.vector && (
                      <InlineStack gap="200" wrap={false}>
                        {d.bgRemoved ? (
                          <Button size="slim" onClick={() => run("background-all", d.id)} disabled={busy}
                            loading={pending === "fix_preview" && fetcher.formData?.get("designId") === d.id && fetcher.formData?.get("tool") === "background-all"}>
                            Remove white inside
                          </Button>
                        ) : (
                          <Button size="slim" onClick={() => run("background", d.id)} disabled={busy}
                            loading={pending === "fix_preview" && fetcher.formData?.get("designId") === d.id && fetcher.formData?.get("tool") === "background"}>
                            Remove background
                          </Button>
                        )}
                        <Button size="slim" onClick={() => run("sharpen", d.id)} disabled={busy}
                          loading={pending === "fix_preview" && fetcher.formData?.get("designId") === d.id && fetcher.formData?.get("tool") === "sharpen"}>
                          Sharpen
                        </Button>
                      </InlineStack>
                    )}
                  </InlineStack>
                ))}
              </BlockStack>
            )}
            {preview && (
              <BlockStack gap="300">
                {preview.warning && <Banner tone="warning">{preview.warning}</Banner>}
                {preview.inside && (
                  <Banner tone="info">
                    <BlockStack gap="200">
                      <Text as="p">{preview.inside}</Text>
                      <InlineStack>
                        <Button onClick={() => run("background-all", preview.designId ?? undefined)} loading={pending === "fix_preview"} disabled={busy}>
                          Remove it inside too
                        </Button>
                      </InlineStack>
                    </BlockStack>
                  </Banner>
                )}
                {backdrops}
                <InlineStack gap="400" wrap={false}>
                  <div style={{ flex: 1 }}>{picture(preview.before, "Now")}</div>
                  <div style={{ flex: 1 }}>{picture(preview.after, preview.summary)}</div>
                </InlineStack>
                <Text as="p" variant="bodySm" tone="subdued">
                  {cut
                    ? "Using it replaces the print file; the old one stays in storage and a note records the swap."
                    : "Using it changes every copy of this design on the sheet and makes the print file again."}
                </Text>
              </BlockStack>
            )}
          </BlockStack>
        </Modal.Section>
      </Modal>
    </>
  );
}

/**
 * Put the order's cut motifs on one sheet. DTF Transfers By Size is printed
 * and cut out motif by motif; dozens of small motifs in different sizes
 * (#1063: 47 jobs, 70 motifs) is hours of cutting. On one sheet it prints
 * as one file and the customer cuts it out.
 */
function CombineButton({ jobs, pieces }: { jobs: number; pieces: number }) {
  const fetcher = useFetcher<{ success?: boolean; notice?: string; errors?: string[] }>();
  const shopify = useAppBridge();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data) return;
    if (fetcher.data.success) {
      setOpen(false);
      if (fetcher.data.notice) shopify.toast.show(fetcher.data.notice);
    }
    if (fetcher.data.errors) {
      shopify.toast.show(fetcher.data.errors.join(" "), { isError: !fetcher.data.success });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetcher.state, fetcher.data, shopify]);

  return (
    <>
      <Button onClick={() => setOpen(true)}>Combine into one sheet</Button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Combine into one sheet"
        primaryAction={{
          content: "Combine",
          loading: fetcher.state !== "idle",
          onAction: () => fetcher.submit({ action: "combine_cut_jobs" }, { method: "post" }),
        }}
        secondaryActions={[{ content: "Cancel", onAction: () => setOpen(false) }]}
      >
        <Modal.Section>
          <BlockStack gap="300">
            <Text as="p">
              {pieces} motifs from {cutJobCount(jobs)} are packed onto one 58 cm sheet
              at the sizes ordered. The print shop prints it as one file instead of
              cutting every motif; the customer cuts them out.
            </Text>
            <Text as="p" tone="subdued">
              The order's lines stay and ship as before. Undo it from the sheet any
              time before the order ships.
            </Text>
          </BlockStack>
        </Modal.Section>
      </Modal>
    </>
  );
}

/** Undo a combined sheet: back to one cut job per motif. */
function SplitSheetButton({ sheetId }: { sheetId: string }) {
  const fetcher = useFetcher<{ success?: boolean; notice?: string; goTo?: string; errors?: string[] }>();
  const shopify = useAppBridge();
  const navigate = useNavigate();

  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data) return;
    if (fetcher.data.errors) shopify.toast.show(fetcher.data.errors.join(" "), { isError: true });
    if (fetcher.data.success) {
      if (fetcher.data.notice) shopify.toast.show(fetcher.data.notice);
      if (fetcher.data.goTo) navigate(fetcher.data.goTo);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetcher.state, fetcher.data, shopify]);

  return (
    <Button
      variant="plain"
      tone="critical"
      loading={fetcher.state !== "idle"}
      onClick={() => fetcher.submit({ action: "split_sheet", sheetId }, { method: "post" })}
    >
      Undo combine
    </Button>
  );
}

/**
 * Put the order on hold while the customer fixes something. A note says
 * what was asked, so whoever opens the order later knows what to look for.
 */
function AwaitingModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const fetcher = useFetcher<{ success?: boolean; notice?: string }>();
  const shopify = useAppBridge();
  const [note, setNote] = useState("");

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.success) {
      onClose();
      setNote("");
      if (fetcher.data.notice) shopify.toast.show(fetcher.data.notice);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetcher.state, fetcher.data, shopify]);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Waiting on customer"
      primaryAction={{
        content: "Mark as waiting",
        loading: fetcher.state !== "idle",
        onAction: () => fetcher.submit({ action: "set_awaiting", note }, { method: "post" }),
      }}
      secondaryActions={[{ content: "Cancel", onAction: onClose }]}
    >
      <Modal.Section>
        <BlockStack gap="300">
          <Text as="p">
            The order leaves To do until the customer replies. Click Customer
            replied when they do; sending the order to the print shop also
            clears it.
          </Text>
          <TextField
            label="What are we waiting for?"
            value={note}
            onChange={setNote}
            placeholder="e.g. Asked for the logo as a vector file"
            multiline={2}
            autoComplete="off"
          />
        </BlockStack>
      </Modal.Section>
    </Modal>
  );
}

/** Set a job's print size: width × height × pieces, or a roll's length. */
function EditSizeButton({
  job,
}: {
  job: { id: string; cut: boolean; widthCm: number; heightCm: number; pieces: number };
}) {
  const fetcher = useFetcher<{ sizeSaved?: boolean; errors?: string[] }>();
  const shopify = useAppBridge();
  const [open, setOpen] = useState(false);
  const [width, setWidth] = useState(job.widthCm ? String(job.widthCm) : "");
  const [height, setHeight] = useState(
    job.heightCm ? String(job.cut ? job.heightCm : job.heightCm / 100) : "",
  );
  const [pieces, setPieces] = useState(String(job.pieces));

  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data) return;
    if (fetcher.data.sizeSaved) {
      setOpen(false);
      shopify.toast.show("Size saved");
    } else if (fetcher.data.errors) {
      shopify.toast.show(fetcher.data.errors.join(" "), { isError: true });
    }
  }, [fetcher.state, fetcher.data, shopify]);

  const save = () => {
    const data = new FormData();
    data.append("action", "set_size");
    data.append("jobId", job.id);
    if (job.cut) {
      data.append("widthCm", width);
      data.append("heightCm", height);
      data.append("pieces", pieces);
    } else {
      // A roll's length is entered in metres.
      data.append("heightCm", String(parseFloat(height.replace(",", ".")) * 100));
    }
    fetcher.submit(data, { method: "post" });
  };

  return (
    <Popover
      active={open}
      onClose={() => setOpen(false)}
      preferredAlignment="right"
      activator={
        <Button variant="plain" onClick={() => setOpen((v) => !v)}>
          {job.widthCm && job.heightCm ? "Edit size" : "Set size"}
        </Button>
      }
    >
      <Box padding="400" minWidth="260px">
        <FormLayout>
          {job.cut ? (
            <>
              <FormLayout.Group condensed>
                <TextField label="Width" suffix="cm" type="number" min={1} max={58} step={0.1} value={width} onChange={setWidth} autoComplete="off" />
                <TextField label="Height" suffix="cm" type="number" min={1} step={0.1} value={height} onChange={setHeight} autoComplete="off" />
              </FormLayout.Group>
              <TextField label="Pieces" type="number" min={1} value={pieces} onChange={setPieces} autoComplete="off" />
            </>
          ) : (
            <TextField
              label="Length"
              suffix="m"
              type="number"
              min={0.1}
              step={0.1}
              value={height}
              onChange={setHeight}
              helpText="58 cm wide roll"
              autoComplete="off"
            />
          )}
          <Button variant="primary" onClick={save} loading={fetcher.state !== "idle"}>
            Save size
          </Button>
        </FormLayout>
      </Box>
    </Popover>
  );
}

/** The recipient's phone, editable: couriers need one and orders often lack it. */
function PhoneField({ phone }: { phone: string | null }) {
  const fetcher = useFetcher<{ phoneSaved?: string; errors?: string[] }>();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(phone ?? "");

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.phoneSaved) setEditing(false);
  }, [fetcher.state, fetcher.data]);

  if (!editing) {
    return (
      <InlineStack gap="200" blockAlign="center">
        <Text as="p" variant="bodySm" tone={phone ? "subdued" : "caution"}>
          {phone || "No phone number"}
        </Text>
        <Button variant="plain" onClick={() => { setValue(phone ?? ""); setEditing(true); }}>
          {phone ? "Edit" : "Add"}
        </Button>
      </InlineStack>
    );
  }
  return (
    <BlockStack gap="100">
      <TextField
        label="Phone"
        labelHidden
        value={value}
        onChange={setValue}
        autoComplete="off"
        placeholder="0730 25 55 76"
        helpText="Saved as +46… for the courier."
        error={fetcher.data?.errors?.join(" ")}
      />
      <InlineStack gap="200">
        <Button
          size="slim"
          loading={fetcher.state !== "idle"}
          onClick={() => fetcher.submit({ action: "update_phone", phone: value }, { method: "post" })}
        >
          Save
        </Button>
        <Button variant="plain" onClick={() => setEditing(false)}>
          Cancel
        </Button>
      </InlineStack>
    </BlockStack>
  );
}

/**
 * The preview, large, on checks so transparency shows. Closes on click,
 * Escape or the button.
 */
function Lightbox({ url, title, onClose }: { url: string; title: string; onClose: () => void }) {
  const [dark, setDark] = useState(true);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div
      role="dialog"
      aria-label={title}
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1000,
        background: "rgba(0,0,0,0.75)",
        display: "flex",
        flexDirection: "column",
        padding: 24,
        gap: 12,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{ display: "flex", alignItems: "center", gap: 12, color: "#fff", fontSize: 14 }}
      >
        <span style={{ flex: 1 }}>{title}</span>
        <button
          type="button"
          onClick={() => setDark((d) => !d)}
          style={{ background: "rgba(255,255,255,0.15)", color: "#fff", border: 0, borderRadius: 8, padding: "6px 12px", cursor: "pointer" }}
        >
          {dark ? "Light background" : "Dark background"}
        </button>
        <button
          type="button"
          onClick={onClose}
          style={{ background: "#fff", color: "#111", border: 0, borderRadius: 8, padding: "6px 12px", cursor: "pointer" }}
        >
          Close
        </button>
      </div>
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          flex: 1,
          minHeight: 0,
          overflow: "auto",
          borderRadius: 10,
          display: "flex",
          alignItems: "flex-start",
          justifyContent: "center",
          background: dark
            ? "repeating-conic-gradient(#6b6b6b 0% 25%, #7d7d7d 0% 50%) 50%/20px 20px"
            : "repeating-conic-gradient(#e6e6e6 0% 25%, #fff 0% 50%) 50%/20px 20px",
        }}
      >
        <img src={url} alt={title} style={{ maxWidth: "100%", height: "auto", display: "block" }} />
      </div>
    </div>
  );
}

/**
 * Mark the order shipped with a tracking number, for parcels booked outside
 * the app. Printed orders show it open; earlier ones behind a link. The
 * tracking field was uncontrolled before and could not be typed in.
 */
function ShippedForm({ primary, booked }: { primary: boolean; booked: boolean }) {
  const fetcher = useFetcher<{ success?: boolean; notice?: string; errors?: string[] }>();
  const shopify = useAppBridge();
  const [open, setOpen] = useState(primary);
  const [tracking, setTracking] = useState("");
  const [notify, setNotify] = useState(true);

  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data) return;
    if (fetcher.data.notice) shopify.toast.show(fetcher.data.notice);
  }, [fetcher.state, fetcher.data, shopify]);

  if (!open) {
    return (
      <InlineStack>
        <Button variant="plain" onClick={() => setOpen(true)}>
          Already shipped? Add tracking
        </Button>
      </InlineStack>
    );
  }
  return (
    <BlockStack gap="200">
      <TextField
        label="Tracking number"
        value={tracking}
        onChange={setTracking}
        autoComplete="off"
        placeholder="e.g. 877962745044"
        helpText={booked ? "Leave empty to use the BWS booking's tracking." : "From the BWS portal or the label."}
      />
      <Checkbox
        label="Email the customer the tracking (Shopify shipping confirmation)"
        checked={notify}
        onChange={setNotify}
      />
      {fetcher.data?.errors && <Banner tone="critical">{fetcher.data.errors.join(" ")}</Banner>}
      <InlineStack gap="200">
        <Button
          variant={primary ? "primary" : undefined}
          loading={fetcher.state !== "idle"}
          onClick={() =>
            fetcher.submit(
              { action: "mark_shipped", trackingNumber: tracking, notifyCustomer: notify ? "1" : "0" },
              { method: "post" },
            )
          }
        >
          Mark as shipped
        </Button>
        {!primary && (
          <Button variant="plain" onClick={() => setOpen(false)}>
            Cancel
          </Button>
        )}
      </InlineStack>
    </BlockStack>
  );
}
