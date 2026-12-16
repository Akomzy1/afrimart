import { TRPCError } from "@trpc/server";
import type { Prisma } from "@prisma/client";

type PaymentBalance = { buyerChargeCents: number; status: string; providerRefundedCents: number | null; refundSyncToken: string | null };
type PriorDecision = { id: string; fullOrder: boolean; status: string; refundedAt: Date | null; amountCents: number };

export function remainingOrderCharge(payment: PaymentBalance | null, claims: PriorDecision[], claimId: string) {
  if (!payment || payment.refundSyncToken || !["succeeded", "partially_refunded"].includes(payment.status)) return null;
  const others = claims.filter(c => c.id !== claimId);
  if (others.some(c => c.fullOrder || (!c.refundedAt && ["approved", "auto_approved"].includes(c.status)))) return null;
  const issued = others.reduce((sum, c) => sum + (c.refundedAt ? c.amountCents : 0), 0);
  if ((payment.providerRefundedCents ?? 0) !== issued) return null;
  const remaining = payment.buyerChargeCents - issued;
  return remaining > 0 ? remaining : null;
}

export async function checkOrderRefund(tx: Prisma.TransactionClient, orderId: string, claimId?: string) {
  const full = await tx.refundClaim.findFirst({ where: { orderId, fullOrder: true }, select: { id: true } });
  if (full && full.id !== claimId) throw new TRPCError({ code: "CONFLICT", message: "Finance has already approved a full refund for this order." });
}

// Callers lock the order before changing a claim or a payout. A prepared transfer
// with a destination may already be in flight and needs separate reconciliation.
export async function offsetRefund(tx: Prisma.TransactionClient, claimId: string) {
  const claim = await tx.refundClaim.findUniqueOrThrow({ where: { id: claimId },
    include: { items: { select: { shipmentItem: { select: { shipment: { select: { storeId: true } } } } } } } });
  if (!claim.fullOrder || !claim.refundedAt || claim.recoveryTarget !== "seller") return 0;
  let remaining = claim.amountCents - claim.recoveredCents;
  if (remaining <= 0) return 0;
  const parcels = await tx.shipment.findMany({ where: { orderId: claim.orderId,
    ...(claim.shipmentId ? { id: claim.shipmentId } : {}) }, select: { storeId: true } });
  const stores = new Set(!claim.shipmentId && claim.items.length
    ? claim.items.map(i => i.shipmentItem.shipment.storeId) : parcels.map(p => p.storeId));
  // A historical claim without a unique seller needs a manual recovery decision.
  if (stores.size !== 1) return 0;
  const payouts = await tx.payout.findMany({ where: {
    storeId: [...stores][0]!, orderId: claim.orderId, paidAt: null, netCents: { gt: 0 },
    OR: [{ transferRequestKey: null }, { transferDestination: null }],
    refundOffsets: { none: { claimId } },
  }, orderBy: { id: "asc" } });
  let deducted = 0;
  for (const payout of payouts) {
    const amountCents = Math.min(remaining, payout.netCents);
    const netCents = payout.netCents - amountCents;
    await tx.refundPayoutOffset.create({ data: { claimId, payoutId: payout.id, amountCents } });
    await tx.payout.update({ where: { id: payout.id }, data: {
      netCents, ...(netCents === 0 ? { status: "settled_by_refund", paidAt: new Date(), heldUntil: null, holdReason: null } : {}),
    } });
    deducted += amountCents;
    remaining -= amountCents;
    if (!remaining) break;
  }
  if (deducted) await tx.refundClaim.update({ where: { id: claimId }, data: { recoveredCents: { increment: deducted } } });
  return deducted;
}
