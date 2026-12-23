import { fulfilmentReasons, settleUnfulfilled } from "./unfulfilled.js";
import { offsetRefund } from "./fullOrderRefund.js";
import { prisma } from "../db.js";
import type Stripe from "stripe";
import { confirmedRefund, refundIssuer, type RefundReceipt } from "../payments/refunds.js";
import { queueOrderEmails } from "../notifications/orderEmails.js";
import { queueRefundIssued } from "../notifications/pipeline.js";
import { drain } from "../notifications/outbox.js";
import { claimRef } from "./claims.js";

const loadClaim = (claimId: string) => prisma.refundClaim.findUniqueOrThrow({
  where: { id: claimId }, include: { buyer: true, items: { include: { shipmentItem: true } } },
});
type Claim = Awaited<ReturnType<typeof loadClaim>>;

/**
 * Issue the refund for a claim, once.
 *
 * Called from two places: straight after a small clean item claim is
 * auto-approved (QC-8: refund first, recover afterwards), and when a person
 * approves a claim that went to review. Both converge here so there is one
 * place where money goes back to a buyer.
 *
 * Safe to call twice. The issuer is idempotent per claim (a retried call
 * returns the same refund rather than paying again), the claim is only marked
 * refunded if it is not already, and the buyer's email is deduplicated on the
 * claim. A crash between the provider call and the update therefore costs a
 * retry, never a second payment.
 *
 * "Refunded" is recorded only after the issuer has succeeded. If it throws,
 * nothing says the buyer has been paid, and the claim stays in the queue
 * where operations can see it.
 */
export async function refundClaim(claimId: string) {
  const claim = await loadClaim(claimId);
  if (claim.refundedAt) return { refundedAt: claim.refundedAt, refundId: claim.refundId, alreadyRefunded: true };
  if (!["approved", "auto_approved"].includes(claim.status)) throw new Error("Only an approved claim can be refunded.");
  const payment = await prisma.payment.findUnique({ where: { orderId: claim.orderId },
    select: { stripePaymentIntentId: true, buyerChargeCents: true } });
  const receipt = await refundIssuer.issue({ claimId: claim.id, orderId: claim.orderId, amountCents: claim.amountCents, payment });
  return recordReceipt(claim, receipt);
}

/** A pending Stripe refund can succeed after Finance closes the page. A webhook
 * may record an existing receipt, but must never initiate a refund. */
export async function confirmRefundEvent(stripe: Stripe, refundId: string, claimId: string, orderId: string, payment: {
  stripePaymentIntentId: string; buyerChargeCents: number;
}) {
  const claim = await prisma.refundClaim.findFirst({ where: { id: claimId, orderId, refundedAt: null,
    status: { in: ["approved", "auto_approved"] } }, include: { buyer: true, items: { include: { shipmentItem: true } } } });
  if (!claim) return;
  const refund = await stripe.refunds.retrieve(refundId);
  if (refund.status !== "succeeded") return;
  const receipt = confirmedRefund(refund, { claimId, orderId, amountCents: claim.amountCents, payment });
  await recordReceipt(claim, receipt);
}

async function recordReceipt(claim: Claim, receipt: RefundReceipt) {
  const recorded = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${claim.orderId} FOR UPDATE`;
    // Guarded so two concurrent callers cannot both record (and email) a refund.
    const marked = await tx.refundClaim.updateMany({
      where: { id: claim.id, refundedAt: null },
      data: { refundedAt: receipt.issuedAt, refundId: receipt.refundId },
    });
    if (marked.count === 0) return false;
    if (fulfilmentReasons.includes(claim.reason)) await settleUnfulfilled(tx, claim);
    else if (claim.fullOrder) await offsetRefund(tx, claim.id);
    await queueOrderEmails(tx, claim.orderId, { type: "refund", claimId: claim.id, shipmentId: claim.shipmentId, fullOrder: claim.fullOrder });
    await queueRefundIssued(tx, {
      claimId: claim.id,
      orderId: claim.orderId,
      shipmentId: claim.shipmentId,
      buyerEmail: claim.buyer.email,
      reportRef: claimRef(claim.id),
      amountCents: claim.amountCents,
      items: claim.items.map((i) => ({
        name: i.shipmentItem.nameSnapshot,
        subtitle: i.shipmentItem.packSizeSnapshot,
        lineTotal: `$${(i.lineTotalCents / 100).toFixed(2)}`,
        quantityLine: `${i.shipmentItem.quantity} × $${(i.shipmentItem.unitPriceCents / 100).toFixed(2)}`,
      })),
    });
    return true;
  });

  // Sent after the commit, like every other notification.
  if (recorded) await drain(1, `email:refund-issued:${claim.id}`).catch(() => undefined);

  const after = await prisma.refundClaim.findUniqueOrThrow({ where: { id: claim.id }, select: { refundedAt: true, refundId: true } });
  return { refundedAt: after.refundedAt!, refundId: after.refundId, alreadyRefunded: !recorded };
}
