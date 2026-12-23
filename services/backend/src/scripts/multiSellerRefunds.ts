import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import type { Store } from "@prisma/client";
import type Stripe from "stripe";
import { buildServer } from "../app.js";
import { REFUND_WINDOW_DAYS } from "../config.js";
import { prisma } from "../db.js";
import { handleTrackingEvent } from "../notifications/pipeline.js";
import { checkoutProvider, settleSession, type CheckoutSnapshot } from "../payments/checkout.js";
import { callerFor } from "./callers.js";
import { startStripeTestListener } from "./stripeTestListener.js";

// The hosted payment form is covered by verify:multi-seller. Here the session
// envelope is local and the linked charges, refunds and transfers use test mode.
export async function verifyMultiSellerRefunds(stripe: Stripe, first: Store, second: Store, buyerId: string,
  items: { listingId: string; quantity: number }[], finance: ReturnType<typeof callerFor>["admin"],
  stage: (name: string) => void) {
  const staff = await prisma.staffUser.create({ data: { role: "operations", email: "ops@example.test",
    name: "Test operations", passwordHash: "disabled-fixture" } });
  const ops = callerFor({ staff: { staffUserId: staff.id, name: staff.name, role: staff.role, email: staff.email,
    sessionId: "test-ops", mfaVerified: true, mfaEnrolled: true } }).admin;
  const buyer = callerFor({ identity: "buyer:" + buyerId });
  const a = callerFor({ identity: "store:" + first.id }).merchant;
  const b = callerFor({ identity: "store:" + second.id }).merchant;
  const stock = async () => Promise.all(items.map(async item => (await prisma.listing.findUniqueOrThrow({
    where: { id: item.listingId },
  })).unitsAvailable));
  const basket = { items, destination: { street: "710 W Cesar Chavez St", city: "Austin", state: "TX", zip: "78701" } };
  const listener = await startStripeTestListener("finance");
  process.env.STRIPE_WEBHOOK_SECRET = listener.secret;
  const server = await buildServer({ logger: false }).catch(async error => { await listener.close(); throw error; });
  listener.attach(server);
  const original = checkoutProvider.openSession;
  checkoutProvider.openSession = async () => ({ id: "cs_fixture_" + randomUUID(), url: "https://example.test/checkout" });
  async function place() {
    assert.deepEqual(await stock(), [1, 1]);
    const quote = await buyer.checkout.quote(basket);
    const total = quote.pricing.totalCents;
    assert(quote.storeCount === 2 && quote.shippingSource === "easypost" && total > 4000 && total < 9000);
    const requestId = randomUUID();
    await buyer.checkout.place({ ...basket, requestId, expectedTotalCents: total, shippingQuoteKey: quote.shippingQuoteKey });
    const attempt = await prisma.checkoutAttempt.findUniqueOrThrow({ where: { buyerId_requestId: { buyerId, requestId } } });
    const orderId = attempt.id;
    const intent = await stripe.paymentIntents.create({ currency: "usd", amount: total, payment_method: "pm_card_bypassPending",
      confirm: true, automatic_payment_methods: { enabled: true, allow_redirects: "never" },
      metadata: { afrimart_checkout_id: orderId, purpose: "afrimart_multi_refund_test" },
    }, { idempotencyKey: "multi-refund-" + orderId });
    assert(!intent.livemode && intent.status === "succeeded" && intent.amount_received === total);
    listener.intents.add(intent.id);
    await settleSession({ id: attempt.sessionId, metadata: intent.metadata, client_reference_id: orderId, livemode: false,
      status: "complete", payment_status: "paid", payment_intent: intent.id, mode: "payment", currency: "usd", amount_total: total });
    const parcels = await prisma.shipment.findMany({ where: { orderId } });
    const payouts = await prisma.payout.findMany({ where: { orderId } });
    const [left, right] = [first, second].map(store => ({
      shipmentId: parcels.find(p => p.storeId === store.id)!.id,
      payout: payouts.find(p => p.storeId === store.id)!,
    }));
    assert.deepEqual(await stock(), [0, 0]);
    const decline = { shipmentId: right!.shipmentId, reason: "Out of stock" };
    await assert.rejects(a.decline(decline), { code: "NOT_FOUND" });
    await Promise.all([b.decline(decline), b.decline(decline)]);
    assert.deepEqual(await stock(), [0, 1]);
    await assert.rejects(b.accept(decline), { code: "CONFLICT" });
    await assert.rejects(finance.releasePayout({ payoutId: right!.payout.id }), { code: "BAD_REQUEST" });
    const queue = async () => (await finance.refundClaims()).filter(c => c.orderId === orderId);
    const reviews = await queue();
    assert.equal(reviews.length, 1);
    const review = reviews[0]!;
    const snapshot = attempt.snapshot as unknown as CheckoutSnapshot;
    const freight = snapshot.delivery!.parcels.find(p => p.storeId === second.id)!.cents;
    const partial = 1500 + freight + Math.round(quote.pricing.taxCents * (1500 + freight) / (total - quote.pricing.taxCents));
    assert(review.reason === "seller_declined" && review.amountCents === partial);
    assert.equal(review.storeName, second.name);
    assert.equal((await stripe.refunds.list({ payment_intent: intent.id })).data.length, 0);
    const cancel = () => ops.interveneShipment({ shipmentId: left!.shipmentId, action: "cancel_order" });
    const detail = () => buyer.orders.detail({ orderId });
    async function refund(claimId: string, amount: number) {
      const input = { claimId, decision: "approve" as const, recoveryTarget: "platform" as const, expectedRefundCents: amount };
      await assert.rejects(ops.resolveRefundClaim(input), { code: "FORBIDDEN" });
      await assert.rejects(finance.resolveRefundClaim({ ...input, expectedRefundCents: amount - 1 }), { code: "CONFLICT" });
      const receipt = await finance.resolveRefundClaim(input);
      assert(receipt.refundId && receipt.refundedAt);
      assert.equal((await finance.resolveRefundClaim(input)).refundId, receipt.refundId);
      const refunds = await stripe.refunds.list({ payment_intent: intent.id, limit: 2 });
      assert.equal(refunds.data.length, 1);
      const result = refunds.data[0]!;
      assert(result.id === receipt.refundId && result.amount === amount && result.status === "succeeded");
      const read = () => prisma.payment.findUniqueOrThrow({ where: { orderId } });
      let payment = await read();
      for (let i = 0; i < 120; i++) {
        if (listener.received.has(intent.id) && !payment.refundSyncToken && payment.providerRefundedCents === amount) break;
        await wait(500);
        payment = await read();
      }
      assert(listener.received.has(intent.id) && !payment.refundSyncToken && payment.providerRefundedCents === amount);
      assert.equal(payment.status, total === amount ? "refunded" : "partially_refunded");
      assert.equal(await prisma.notification.count({ where: { dedupeKey: "email:refund-issued:" + claimId } }), 1);
      assert.equal(await prisma.auditLogEntry.count({ where: { action: "refund.approve", subjectId: claimId } }), 1);
      console.log("Stripe confirmed one refund after retry, in cents", { total, amount, remaining: total - amount });
    }
    return { orderId, total, partial, review, queue, cancel, refund, detail, left: left!, right: right! };
  }

  try {
    stage("decline followed by cancellation");
    const cancelled = await place();
    await Promise.all([cancelled.cancel(), cancelled.cancel()]);
    assert.deepEqual(await stock(), [1, 1]);
    const reviews = await cancelled.queue();
    assert.equal(reviews.length, 1);
    const cancel = reviews[0]!;
    assert(cancel.reason === "order_cancelled" && cancel.amountCents === cancelled.total);
    await assert.rejects(finance.resolveRefundClaim({ claimId: cancelled.review.id, decision: "approve",
      recoveryTarget: "platform", expectedRefundCents: cancelled.partial }), { code: "CONFLICT" });
    await assert.rejects(a.accept({ shipmentId: cancelled.left.shipmentId }), { code: "CONFLICT" });
    stage("full cancellation refund");
    await cancelled.refund(cancel.id, cancelled.total);
    const cancelledView = await cancelled.detail();
    assert(cancelledView.status === "cancelled" && cancelledView.cancellation?.stage === "refunded");
    const checkUnpaid = async (payoutId: string) => {
      const p = await prisma.payout.findUniqueOrThrow({ where: { id: payoutId } });
      assert(p.status === "settled_by_refund" && p.netCents === 0 && !p.stripeTransferId);
      await assert.rejects(finance.releasePayout({ payoutId }), /settled by refund/);
      assert.equal((await stripe.transfers.list({ transfer_group: payoutId, limit: 1 })).data.length, 0);
    };
    await checkUnpaid(cancelled.left.payout.id);
    await checkUnpaid(cancelled.right.payout.id);
    console.log("Cancelled order restored both units, superseded the parcel decision and paid neither seller.");

    stage("single declined parcel refund");
    const sale = await place();
    await assert.rejects(finance.resolveRefundClaim({ claimId: sale.review.id, decision: "approve",
      recoveryTarget: "platform", fullOrder: true, expectedRefundCents: sale.total }), { code: "BAD_REQUEST" });
    await sale.refund(sale.review.id, sale.partial);
    await checkUnpaid(sale.right.payout.id);
    assert.equal((await sale.detail()).parcels.find(p => p.shipmentId === sale.right.shipmentId)?.parcelClaim?.stage, "refunded");
    stage("fulfilling remaining parcel");
    const { shipmentId, payout } = sale.left;
    await a.accept({ shipmentId });
    const parcel = await prisma.shipment.update({ where: { id: shipmentId }, data: {
      packingPhotoUrl: "/photos/packing/fixture.jpg", packingPhotoAt: new Date() } });
    assert(parcel.easyPostShipmentId && parcel.easyPostTrackerId && parcel.trackingNumber && parcel.carrier);
    await a.markShipped({ shipmentId });
    await assert.rejects(sale.cancel(), { code: "CONFLICT" });
    const scan = await handleTrackingEvent({ provider: "easypost", providerEventId: "test:" + randomUUID(),
      shipmentId, easyPost: { shipmentId: parcel.easyPostShipmentId, trackerId: parcel.easyPostTrackerId },
      status: "delivered", occurredAt: new Date(Date.now() - (REFUND_WINDOW_DAYS + 1) * 86400000),
      carrier: parcel.carrier, trackingNumber: parcel.trackingNumber });
    assert(scan.applied);
    assert.equal((await sale.detail()).status, "delivered");
    const notice = await prisma.notification.findUniqueOrThrow({ where: { dedupeKey: "email:delivered:" + sale.orderId } });
    assert(!notice.body.includes("Test beans"));
    stage("unaffected seller transfer");
    const paid = await finance.releasePayout({ payoutId: payout.id });
    await assert.rejects(finance.releasePayout({ payoutId: payout.id }), /already been paid/);
    const transfers = await stripe.transfers.list({ transfer_group: payout.id, limit: 2 });
    assert.equal(transfers.data.length, 1);
    const transfer = transfers.data[0]!;
    assert(!transfer.livemode && transfer.id === paid.stripeTransferId && transfer.destination === first.payoutAccountId);
    assert.equal(transfer.amount, payout.netCents);
    const totals = await finance.reconciliation();
    assert.equal(totals.sellerPaidCents, payout.netCents);
    assert.equal(totals.sellerUnpaidCents, 0);
    assert.equal(totals.reconciliationDriftCents, 0);
    assert.deepEqual(await stock(), [0, 1]);
    console.log("Only the fulfilling seller received a transfer. Reconciled in cents", {
      paid: transfer.amount, offset: totals.refundOffsetCents, drift: totals.reconciliationDriftCents });
  } finally {
    checkoutProvider.openSession = original;
    await listener.close();
    await server.close();
  }
}
