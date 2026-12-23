import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../db.js";
import type { CheckoutSnapshot } from "../payments/checkout.js";
import { usAddress } from "./easypost.js";

export const sandboxEnabled = () => process.env.EASYPOST_API_KEY?.trim().startsWith("EZTK") === true;
const unavailable = () => new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "EasyPost could not confirm this test shipment. Try again to check the same label." });

export async function easyPost(path: string, body?: object): Promise<unknown> {
  if (!sandboxEnabled()) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "EasyPost test credentials are required." });
  try {
    const response = await fetch("https://api.easypost.com/v2/" + path, {
      method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { Authorization: "Basic " + Buffer.from(process.env.EASYPOST_API_KEY!.trim() + ":").toString("base64"), "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) throw unavailable();
    return await response.json();
  } catch { throw unavailable(); }
}

const shipment = z.object({
  id: z.string().regex(/^shp_[a-zA-Z0-9]+$/), mode: z.literal("test"), reference: z.string(),
  rates: z.array(z.unknown()), postage_label: z.unknown(), selected_rate: z.unknown(),
  tracking_code: z.string().nullish(), tracker: z.unknown(),
});
const service = z.object({
  id: z.string().regex(/^rate_[a-zA-Z0-9]+$/), mode: z.literal("test"), carrier: z.string(),
  service: z.string(), currency: z.literal("USD"), rate: z.string().regex(/^\d+(\.\d{1,2})?$/),
});
const safeUrl = z.string().url().refine(value => {
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password;
});
const label = z.object({ label_pdf_url: safeUrl.nullish(), label_url: safeUrl, label_file_type: z.string().nullish() });
export const trackerSchema = z.object({
  id: z.string().regex(/^trk_[a-zA-Z0-9]+$/), mode: z.literal("test"), shipment_id: z.string(),
  tracking_code: z.string().min(1), carrier: z.string().min(1), status: z.string(),
  public_url: safeUrl.nullish(), updated_at: z.string().datetime({ offset: true }),
});
type Quote = NonNullable<CheckoutSnapshot["delivery"]>["parcels"][number];

function readShipment(raw: unknown, reference: string, id?: string) {
  const parsed = shipment.safeParse(raw);
  if (!parsed.success || parsed.data.reference !== reference || (id && parsed.data.id !== id)) throw unavailable();
  return parsed.data;
}

function matchingRate(rows: unknown[], quote: Quote) {
  for (const row of rows) {
    const r = service.safeParse(row);
    if (r.success && r.data.carrier === quote.carrier && r.data.service === quote.service &&
        Math.round(Number(r.data.rate) * 100) === quote.cents) return r.data;
  }
  throw new TRPCError({ code: "CONFLICT", message: "The paid delivery rate is no longer available. Contact AfriMart before packing." });
}

export function parcelIsPaid(id: string, payment: {
  status: string; buyerChargeCents: number; providerRefundedCents: number | null; refundSyncToken: string | null;
} | null, refunds: { shipmentId: string | null; amountCents: number; fullOrder: boolean; refundedAt: Date | null }[]) {
  if (!payment || payment.refundSyncToken) return false;
  if (refunds.some(r => r.fullOrder || !r.shipmentId || r.shipmentId === id || !r.refundedAt)) return false;
  const issued = refunds.reduce((n, r) => n + r.amountCents, 0);
  if (issued === 0) return payment.status === "succeeded" && !payment.providerRefundedCents;
  return payment.status === "partially_refunded" && payment.providerRefundedCents === issued &&
    issued < payment.buyerChargeCents;
}

export async function requirePaidParcel(db: Prisma.TransactionClient, orderId: string, id: string) {
  const payment = await db.payment.findUnique({ where: { orderId } });
  const refunds = await db.refundClaim.findMany({ where: { orderId, OR: [
    { refundedAt: { not: null } }, { status: { in: ["approved", "auto_approved"] } },
  ] }, select: { shipmentId: true, amountCents: true, fullOrder: true, refundedAt: true } });
  if (!parcelIsPaid(id, payment, refunds)) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Check the payment and refunds for this parcel before packing." });
  }
}

export async function prepareLabel(id: string, storeId: string) {
  const row = await prisma.shipment.findFirst({ where: { id, storeId }, select: {
    orderId: true, status: true, labelUrl: true, easyPostShipmentId: true, temperatureClass: true,
    order: { select: { status: true, checkout: { select: { status: true, snapshot: true } } } },
  } });
  if (!row || row.status !== "pending" || row.labelUrl || row.order.status === "cancelled") return null;
  const checkout = row.order.checkout;
  const delivery = (checkout?.snapshot as CheckoutSnapshot | undefined)?.delivery;
  if (!delivery || delivery.source === "estimate") return null;
  const quote = delivery.parcels.find(p => p.storeId === storeId && p.temperatureClass === row.temperatureClass);
  if (delivery.source === "mixed" && quote?.source === "estimate") return null;
  if (!quote?.labelInput || checkout?.status !== "paid" ||
      row.temperatureClass !== "ambient" || (delivery.source === "mixed" && quote.source !== "easypost")) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "A paid ambient parcel with a saved shipping quote is required. Contact AfriMart." });
  }
  await requirePaidParcel(prisma, row.orderId, id);
  if (!row.easyPostShipmentId) {
    const draft = readShipment(await easyPost("shipments", { shipment: {
      reference: id, options: { label_format: "PDF", label_size: "4x6" },
      from_address: { company: "AfriMart Test", ...usAddress(quote.labelInput.origin) },
      to_address: { name: "AfriMart Test Recipient", ...usAddress(delivery.destination) },
      parcel: quote.labelInput.parcel,
    } }), id);
    matchingRate(draft.rates, quote);
    // Concurrent accepts may create unused quotes, but only the committed ID
    // can ever be bought. It survives a dropped response or a DB rollback.
    await prisma.shipment.updateMany({ where: { id, storeId, status: "pending", easyPostShipmentId: null, labelUrl: null },
      data: { easyPostShipmentId: draft.id } });
  }
  return quote;
}

// Called under the parcel lock. Always reconcile the durable ID before buying.
export async function issueLabel(id: string, providerId: string, quote: Quote) {
  if (!/^shp_[a-zA-Z0-9]+$/.test(providerId)) throw unavailable();
  const path = "shipments/" + providerId;
  let remote = readShipment(await easyPost(path), id, providerId);
  if (!remote.postage_label && !remote.selected_rate && !remote.tracking_code) {
    const rate = matchingRate(remote.rates, quote);
    remote = readShipment(await easyPost(path + "/buy", { rate: { id: rate.id } }), id, providerId);
  }
  matchingRate([remote.selected_rate], quote);
  const pdf = label.safeParse(remote.postage_label);
  const tracker = trackerSchema.safeParse(remote.tracker);
  if (!pdf.success || !tracker.success || tracker.data.shipment_id !== providerId ||
      tracker.data.tracking_code !== remote.tracking_code || tracker.data.carrier !== quote.carrier) throw unavailable();
  const labelUrl = pdf.data.label_pdf_url ?? pdf.data.label_url;
  if (!pdf.data.label_pdf_url && pdf.data.label_file_type?.toLowerCase() !== "application/pdf" &&
      !new URL(labelUrl).pathname.toLowerCase().endsWith(".pdf")) throw unavailable();
  return { labelUrl, trackingNumber: tracker.data.tracking_code, easyPostTrackerId: tracker.data.id,
    trackingUrl: tracker.data.public_url ?? null, carrierStatus: "pre_transit", carrier: quote.carrier };
}
