import type { Prisma } from "@prisma/client";
import { TRPCError } from "@trpc/server";
import type { CheckoutSnapshot } from "../payments/checkout.js";
import { remainingOrderCharge } from "./fullOrderRefund.js";

export const fulfilmentReasons = ["seller_declined", "order_cancelled"];

type Parcel = { id: string; storeId: string; temperatureClass: string; items: { lineTotalCents: number }[] };
const subtotal = (s: Parcel) => s.items.reduce((sum, i) => sum + i.lineTotalCents, 0);

// Allocate the saved cents, never current catalogue prices or rates. Taking
// differences between rounded cumulative totals preserves the last penny.
export function allocate(cents: number, weights: number[]) {
  const total = weights.reduce((a, b) => a + b, 0);
  let sum = 0, previous = 0;
  return weights.map(weight => {
    sum += weight;
    const current = total ? Math.round(cents * sum / total) : 0;
    const share = current - previous;
    previous = current;
    return share;
  });
}

export function parcelAmounts(parcels: Parcel[], total: number, shipping: number, tax: number,
  rates?: { storeId: string; temperatureClass: string; cents: number; coldPackCents?: number }[]) {
  const goods = parcels.map(subtotal);
  const matched = parcels.map(p => rates?.find(r => r.storeId === p.storeId && r.temperatureClass === p.temperatureClass));
  const cold = total - tax - shipping - goods.reduce((a, b) => a + b, 0);
  if (cold < 0 || total <= tax) throw new TRPCError({ code: "CONFLICT", message: "Review the order totals with Finance." });
  // Older checkouts may only have aggregate shipping and packaging totals.
  const freight = matched.every(r => r) && matched.reduce((n, r) => n + r!.cents, 0) === shipping
    ? matched.map(r => r!.cents) : allocate(shipping, goods);
  const packs = matched.reduce((n, r) => n + (r?.coldPackCents ?? 0), 0) === cold
    ? matched.map(r => r?.coldPackCents ?? 0)
    : allocate(cold, parcels.some(p => p.temperatureClass !== "ambient")
      ? parcels.map(p => Number(p.temperatureClass !== "ambient")) : goods);
  const bases = goods.map((item, i) => item + freight[i]! + packs[i]!);
  const taxes = allocate(tax, bases);
  return bases.map((base, i) => base + taxes[i]!);
}

const conflict = () => new TRPCError({ code: "CONFLICT",
  message: "Review pending refunds and transfers with Finance before changing this order." });

// Called under the same order lock as the stock release. These rows only
// request review. Operations and sellers can never issue a Stripe refund.
export async function requestRefundReview(tx: Prisma.TransactionClient, orderId: string, shipmentId?: string) {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: {
    payment: true, checkout: { select: { snapshot: true } },
    shipments: { orderBy: { id: "asc" }, include: { items: true } },
  } });
  const payment = order.payment;
  if (!payment || !["succeeded", "partially_refunded"].includes(payment.status)) return;
  const claims = await tx.refundClaim.findMany({ where: { orderId } });
  if (claims.some(c => c.fullOrder || (shipmentId && c.shipmentId === shipmentId && c.reason === "seller_declined"))) return;
  const parcel = order.shipments.find(s => s.id === shipmentId);
  if (shipmentId && !parcel) throw conflict();
  const transfers = await tx.payout.findFirst({ where: { orderId, ...(parcel && { storeId: parcel.storeId }),
    OR: [{ stripeTransferId: { not: null } }, { transferDestination: { not: null } }] } });
  if (transfers) throw conflict();
  const remaining = remainingOrderCharge(payment, claims, "");
  if (remaining === null || payment.buyerChargeCents !== order.totalCents) throw conflict();
  let amountCents = remaining;
  if (parcel) {
    if (claims.some(c => c.shipmentId === parcel.id && (c.refundedAt || c.status === "approved"))) throw conflict();
    const snapshot = order.checkout?.snapshot as CheckoutSnapshot | undefined;
    const amounts = parcelAmounts(order.shipments, order.totalCents, order.shippingCents, order.taxCents,
      snapshot?.delivery?.parcels);
    amountCents = amounts[order.shipments.indexOf(parcel)]!;
    if (amountCents > remaining || amountCents <= 0) throw conflict();
  }
  // A full cancellation replaces outstanding parcel reviews. Never replace a
  // receipt or a decision already sent for payment.
  await tx.refundClaim.updateMany({ where: { orderId, ...(parcel && { shipmentId: parcel.id }),
    status: "manual_review", refundedAt: null }, data: { status: "superseded", resolvedAt: new Date() } });
  await tx.refundClaim.create({ data: { orderId, buyerId: order.buyerId, shipmentId: parcel?.id,
    kind: "parcel", reason: parcel ? "seller_declined" : "order_cancelled", amountCents, recoveryTarget: "platform" } });
}

// Remove only the unearned share after Stripe confirms the refund. This is
// separate from any recovery Finance records for a damaged or missing item.
export async function settleUnfulfilled(tx: Prisma.TransactionClient, claim: {
  id: string; orderId: string; shipmentId: string | null; amountCents: number;
}) {
  const parcels = await tx.shipment.findMany({ where: { orderId: claim.orderId }, orderBy: { id: "asc" }, include: { items: true } });
  const seller = parcels.find(p => p.id === claim.shipmentId);
  if (claim.shipmentId && !seller) throw conflict();
  const payouts = await tx.payout.findMany({ where: { orderId: claim.orderId, ...(seller && { storeId: seller.storeId }),
    paidAt: null, transferDestination: null, netCents: { gt: 0 } } });
  let remaining = claim.amountCents;
  for (const payout of payouts) {
    const group = parcels.filter(p => p.storeId === payout.storeId);
    const original = payout.grossCents - Math.round(payout.grossCents * payout.takeRateBps / 10000) - payout.fulfilmentFeeCents;
    const share = seller ? allocate(original, group.map(subtotal))[group.indexOf(seller)]! : payout.netCents;
    const amountCents = Math.min(share, payout.netCents, remaining);
    if (amountCents <= 0) continue;
    const netCents = payout.netCents - amountCents;
    await tx.refundPayoutOffset.create({ data: { payoutId: payout.id, claimId: claim.id, amountCents } });
    await tx.payout.update({ where: { id: payout.id }, data: { netCents,
      ...(netCents === 0 && { status: "settled_by_refund", paidAt: new Date(), heldUntil: null, holdReason: null }) } });
    remaining -= amountCents;
  }
}
