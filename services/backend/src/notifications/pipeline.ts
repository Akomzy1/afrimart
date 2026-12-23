import { prisma } from "../db.js";
import { canAdvanceOrder, canAdvanceShipment, deriveOrderStatus, mapCarrierStatus } from "./state.js";
import { enqueue } from "./outbox.js";
import { queueOrderEmails } from "./orderEmails.js";
import { orderRefFor, renderEmail, subjectFor, type EmailItem } from "./render.js";

/**
 * NTF-1/NTF-2/NTF-3 — carrier events in, order state and notifications out.
 *
 * Everything here runs inside one transaction per event: the event record,
 * the state change and the queued emails commit together or not at all. The
 * send happens afterwards, from the outbox.
 */

export interface TrackingEvent {
  provider: string;
  /** The carrier's own id for this event — the deduplication key. */
  providerEventId: string;
  shipmentId: string;
  status: string;
  occurredAt: Date;
  carrier?: string;
  trackingNumber?: string;
  easyPost?: { trackerId: string; shipmentId: string };
  payload?: unknown;
}

export interface HandleResult {
  applied: boolean;
  reason?: string;
  shipmentStatus?: string;
  orderStatus?: string;
  queued: string[];
}

/**
 * Applies one carrier event.
 *
 * Three ways an event is accepted but not applied, each returned rather than
 * thrown because none of them is an error:
 *   - already seen (a retry)
 *   - a status we do not model
 *   - a backwards move (an out-of-order delivery scan)
 */
export async function handleTrackingEvent(event: TrackingEvent): Promise<HandleResult> {
  return prisma.$transaction(async (tx): Promise<HandleResult> => {
    // Serialize sibling parcels before deriving the order and queuing receipts.
    await tx.$queryRaw`SELECT o."id" FROM "Order" o JOIN "Shipment" s ON s."orderId" = o."id"
      WHERE s."id" = ${event.shipmentId} FOR UPDATE OF o`;
    await tx.$queryRaw`SELECT "id" FROM "Shipment" WHERE "id" = ${event.shipmentId} FOR UPDATE`;
    const mapped = mapCarrierStatus(event.status);

    const recorded = await tx.webhookEvent.createMany({
        skipDuplicates: true,
        data: {
          provider: event.provider,
          providerEventId: event.providerEventId,
          shipmentId: event.shipmentId,
          rawStatus: event.status,
          occurredAt: event.occurredAt,
          payload: (event.payload ?? {}) as object,
        },
      });
    if (!recorded.count) return { applied: false, reason: "duplicate", queued: [] };

    if (!mapped) {
      await tx.webhookEvent.update({
        where: { providerEventId: event.providerEventId },
        data: { processedAt: new Date(), ignoredReason: `unmapped carrier status "${event.status}"` },
      });
      return { applied: false, reason: "unmapped", queued: [] };
    }

    const shipment = await tx.shipment.findUnique({
      where: { id: event.shipmentId },
      include: {
        order: { include: { shipments: true } },
      },
    });
    if (!shipment) return { applied: false, reason: "unknown shipment", queued: [] };

    const ep = event.easyPost;
    if (shipment.order.status === "cancelled" || (shipment.easyPostTrackerId || ep) && (
      !ep || ep.trackerId !== shipment.easyPostTrackerId || ep.shipmentId !== shipment.easyPostShipmentId ||
      shipment.carrier !== event.carrier || shipment.trackingNumber !== event.trackingNumber ||
      !shipment.packingPhotoUrl || !["picked_up", "in_transit", "exception"].includes(shipment.status) ||
      (shipment.carrierUpdatedAt && shipment.carrierUpdatedAt > event.occurredAt)
    )) {
      await tx.webhookEvent.update({ where: { providerEventId: event.providerEventId },
        data: { processedAt: new Date(), ignoredReason: "Inactive, mismatched or stale tracker" } });
      return { applied: false, reason: "inactive", queued: [] };
    }

    const scan = ep ? { carrierStatus: event.status, carrierUpdatedAt: event.occurredAt } : {};
    if (ep && shipment.status === mapped && shipment.carrierStatus !== event.status &&
        !(shipment.carrierStatus === "out_for_delivery" && event.status === "in_transit")) {
      await tx.shipment.update({ where: { id: shipment.id }, data: scan });
    }
    if (!canAdvanceShipment(shipment.status, mapped)) {
      // The out-of-order case: a delivered parcel must not revert to in-transit.
      await tx.webhookEvent.update({
        where: { providerEventId: event.providerEventId },
        data: {
          processedAt: new Date(),
          ignoredReason: `would move ${shipment.status} -> ${mapped}, which is not forward`,
        },
      });
      return { applied: false, reason: "out-of-order", shipmentStatus: shipment.status, queued: [] };
    }

    const parcels = shipment.order.shipments.filter(p => p.status !== "declined");
    const queued: string[] = [];
    const changed = await tx.shipment.updateMany({
      where: { id: shipment.id, status: { notIn: ["declined", "delivered"] } },
      data: {
        status: mapped,
        ...scan,
        ...(mapped === "delivered" && { nextTrackingAt: null }),
        ...(mapped === "delivered" && { deliveredAt: event.occurredAt }),
        ...(event.carrier ? { carrier: event.carrier } : {}),
        ...(event.trackingNumber ? { trackingNumber: event.trackingNumber } : {}),
      },
    });

    if (!changed.count) {
      await tx.webhookEvent.update({ where: { providerEventId: event.providerEventId }, data: { processedAt: new Date(), ignoredReason: "Parcel was already delivered or declined" } });
      return { applied: false, reason: "out-of-order", queued: [] };
    }
    const statuses = parcels.map((p) => (p.id === shipment.id ? mapped : p.status));
    const nextOrder = deriveOrderStatus(statuses, shipment.order.status);
    if (canAdvanceOrder(shipment.order.status, nextOrder)) {
      await tx.order.update({ where: { id: shipment.orderId }, data: { status: nextOrder } });
    }

    if (mapped === "delivered" || mapped === "picked_up" || mapped === "in_transit") {
      queued.push(...await queueOrderEmails(tx, shipment.orderId, {
        type: mapped === "delivered" ? "delivered" : "shipped", shipmentId: shipment.id,
      }));
    }

    await tx.webhookEvent.update({
      where: { providerEventId: event.providerEventId },
      data: { processedAt: new Date() },
    });
    const after = await tx.order.findUnique({ where: { id: shipment.orderId } });
    return { applied: true, shipmentStatus: mapped, orderStatus: after?.status, queued };
  });
}

/**
 * NTF-2 — order confirmation, queued when the order is placed rather than by
 * a webhook. Chilled orders get the variant that explains the cold-pack line.
 */
export async function queueOrderConfirmation(
  tx: Parameters<typeof enqueue>[0],
  orderId: string,
): Promise<string | null> {
  const queued = await queueOrderEmails(tx, orderId, { type: "confirmed" });
  return queued.find(template => template.startsWith("order-confirmed")) ?? null;
}

/**
 * Merchant web push for a new order — one per seller per order, not per
 * parcel.
 *
 * A seller whose items split across a chilled and an ambient parcel has one
 * job to do, not two, and two buzzing alerts for the same order reads as a
 * duplicate rather than as information. The dedupe key is therefore
 * store + order, so the second parcel's call is a no-op.
 */
export async function queueMerchantAlerts(
  tx: Parameters<typeof enqueue>[0],
  orderId: string,
): Promise<string[]> {
  const shipments = await tx.shipment.findMany({
    where: { orderId },
    include: { items: true },
  });

  // Fold the order's parcels down to one entry per seller first.
  const byStore = new Map<string, { items: number; parcels: number }>();
  for (const s of shipments) {
    const current = byStore.get(s.storeId) ?? { items: 0, parcels: 0 };
    current.items += s.items.reduce((n, i) => n + i.quantity, 0);
    current.parcels += 1;
    byStore.set(s.storeId, current);
  }

  const alerted: string[] = [];
  for (const [storeId, { items, parcels }] of byStore) {
    const body =
      parcels > 1
        ? `${items} ${items === 1 ? "item" : "items"} to pack, in ${parcels} parcels.`
        : `${items} ${items === 1 ? "item" : "items"} to pack.`;
    if (
      await enqueue(tx, {
        channel: "push",
        template: "merchant-new-order",
        recipient: storeId,
        subject: "New order",
        body,
        dedupeKey: `push:new-order:${orderId}:${storeId}`,
        orderId,
      })
    ) {
      alerted.push(storeId);
    }
  }
  return alerted;
}

/**
 * QC-3 — "we have your report", queued in the same transaction that records it.
 * An item-level report lists the items it covers; a parcel-level one names the
 * order only, since the whole parcel is the subject. One per report: the dedupe
 * key is the claim, so a retried request cannot send it twice.
 */
export async function queueReportReceived(
  tx: Parameters<typeof enqueue>[0],
  args: {
    claimId: string;
    kind: "item" | "parcel";
    orderId: string;
    shipmentId: string;
    buyerEmail: string;
    reportRef: string;
    items?: EmailItem[];
  },
): Promise<boolean> {
  const template = args.kind === "item" ? "report-received-item" : "report-received-parcel";
  const ctx = { orderId: args.orderId, orderRef: orderRefFor(args.orderId), reportRef: args.reportRef, items: args.items };
  return enqueue(tx, {
    channel: "email",
    template,
    recipient: args.buyerEmail,
    subject: subjectFor(template, ctx),
    body: await renderEmail(template, ctx),
    dedupeKey: `email:report-received:${args.claimId}`,
    orderId: args.orderId,
    shipmentId: args.shipmentId,
  });
}

/**
 * QC-8 — "we have refunded you", queued only once a refund has actually been
 * issued. Never for a decision alone: the email says the money is on its way,
 * and it must be.
 */
export async function queueRefundIssued(
  tx: Parameters<typeof enqueue>[0],
  args: {
    claimId: string;
    orderId: string;
    shipmentId: string | null;
    buyerEmail: string;
    reportRef: string;
    amountCents: number;
    items?: EmailItem[];
  },
): Promise<boolean> {
  const ctx = {
    orderId: args.orderId,
    orderRef: orderRefFor(args.orderId),
    reportRef: args.reportRef,
    paymentMethod: "your original payment method",
    refundAmount: `$${(args.amountCents / 100).toFixed(2)}`,
    items: args.items,
  };
  return enqueue(tx, {
    channel: "email",
    template: "refund-issued",
    recipient: args.buyerEmail,
    subject: subjectFor("refund-issued", ctx),
    body: await renderEmail("refund-issued", ctx),
    dedupeKey: `email:refund-issued:${args.claimId}`,
    orderId: args.orderId,
    shipmentId: args.shipmentId ?? undefined,
  });
}
