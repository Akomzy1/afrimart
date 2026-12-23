import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { PrismaClient } from "@prisma/client";
import Fastify from "fastify";
import Stripe from "stripe";
import { assertDevOnlyAllowed } from "../runtime.js";
import { startStripeTestListener } from "./stripeTestListener.js";

// Never select a recipient by position in Stripe's account list. This is the
// project's dedicated sandbox seller, copied into an isolated database schema.
const sellerId = "afrimart-seller-onboarding-test-20261203";
const sellerName = "AfriMart Sandbox Payout Seller";
const schema = "finance_test_" + randomUUID().replaceAll("-", "");
const require = createRequire(import.meta.url);
const source = new PrismaClient();
const app = Fastify({ logger: false });
let db: PrismaClient | undefined;
let listener: Awaited<ReturnType<typeof startStripeTestListener>> | undefined;
let created = false;
let stage = "preflight";

async function verify() {
  assertDevOnlyAllowed();
  const url = new URL(process.env.DATABASE_URL!);
  assert(["localhost", "127.0.0.1"].includes(url.hostname) && process.env.NODE_ENV !== "production");
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key?.startsWith("sk_test_")) throw new Error("Stripe test credentials required");
  const stripe = new Stripe(key, { timeout: 25000, maxNetworkRetries: 1 });
  const seller = await source.store.findUniqueOrThrow({ where: { id: sellerId }, select: { name: true, payoutAccountId: true } });
  assert(seller.name === sellerName && seller.payoutAccountId);
  const account = await stripe.accounts.retrieve(seller.payoutAccountId);
  assert(account.metadata?.afrimart_store_id === sellerId && account.capabilities?.transfers === "active");
  const balance = await stripe.balance.retrieve();
  assert(!balance.livemode);

  stage = "temporary database migrations";
  assert(/^finance_test_[a-f0-9]{32}$/.test(schema));
  await source.$executeRawUnsafe('CREATE SCHEMA "' + schema + '"');
  created = true;
  url.searchParams.set("schema", schema);
  process.env.DATABASE_URL = url.href;
  process.env.SMS_ENABLED = "no";
  const engine = resolve("../../node_modules/@prisma/engines/schema-engine-windows.exe");
  execFileSync(process.execPath, [require.resolve("prisma"), "migrate", "deploy"], {
    stdio: "pipe", windowsHide: true,
    env: { ...process.env, ...(existsSync(engine) && { PRISMA_SCHEMA_ENGINE_BINARY: engine }) },
  });
  // No application import that can initialize prisma until the isolated URL is set.
  const { prisma } = await import("../db.js");
  db = prisma;
  const [current] = await prisma.$queryRaw<{ name: string }[]>`SELECT current_schema()::text AS name`;
  assert(current.name === schema);
  console.log("Isolated finance database ready. Verified test recipient and transfer capability.");

  stage = "fixtures";
  const { callerFor } = await import("./callers.js");
  const { setSenders } = await import("../notifications/senders.js");
  const { stripeRefundWebhook } = await import("../payments/refundWebhook.js");
  const { setPayoutStripe } = await import("../payments/transfers.js");
  const { setRefundIssuer, StripeRefundIssuer } = await import("../payments/refunds.js");
  const { splitPayment } = await import("../payments/split.js");
  const { route } = await import("../routing/engine.js");
  const { priceOrder } = await import("../routing/pricing.js");
  const { LocalCarrierGateway } = await import("../shipping/carrier.js");
  const { REFUND_WINDOW_DAYS, TAKE_RATE_BPS, FULFILMENT_FEE_CENTS } = await import("../config.js");
  assert(REFUND_WINDOW_DAYS > 0);
  setPayoutStripe(stripe);
  setRefundIssuer(new StripeRefundIssuer(stripe));
  setSenders({ email: { name: "test", async send() {} }, push: { name: "test", async send() { return true; } },
    sms: { name: "test", enabled: false, async send() {} } });
  const hub = await prisma.hubMetro.create({ data: { name: "Houston", state: "TX" } });
  const store = await prisma.store.create({ data: { id: sellerId, name: sellerName, ownerName: "Sandbox", sellerType: "store",
    onboardingStatus: "live", verificationStatus: "verified", hubMetroId: hub.id, payoutAccountId: account.id } });
  const buyer = await prisma.buyer.create({ data: { email: "finance-buyer@example.test" } });
  const shopper = callerFor({ identity: "buyer:" + buyer.id });
  const user = await prisma.staffUser.create({ data: { name: "Test finance", email: "finance@example.test",
    role: "finance", passwordHash: "disabled-fixture" } });
  const finance = callerFor({ staff: { staffUserId: user.id, role: user.role, email: user.email, name: user.name,
    sessionId: "test", mfaVerified: true, mfaEnrolled: true } }).admin;

  if (process.argv.includes("--multi-seller")) {
    stage = "multi-seller order";
    const { verifyMultiSeller } = await import("./multiSellerOrder.js");
    return verifyMultiSeller(stripe, store, buyer.id, finance, step => { stage = step; });
  }

  // Fixed mock carrier quote from the shipping pilot. The payment, transfers
  // and refunds below use authenticated Stripe sandbox API calls.
  const carrier = new LocalCarrierGateway();
  carrier.rates = async () => [{ costCents: 801, carrier: "USPS", service: "GroundAdvantage", transitDays: 4, billableWeightOz: 16 }];
  const listings = await Promise.all([500, 2000].map(async priceCents => {
    const product = await prisma.canonicalProduct.create({ data: { canonicalName: "Test item " + priceCents,
      shortDescription: "Pantry", usedDescription: "Test", category: "Rice", cuisine: "African",
      packSize: "8 oz", images: [], temperatureClass: "ambient", shippingWeightOz: 8 } });
    const listing = await prisma.listing.create({ data: { storeId: sellerId, canonicalProductId: product.id,
      priceCents, temperatureClass: "ambient", shippingWeightOz: 8 } });
    return { ...listing, listingId: listing.id, storeName: store.name, metro: hub.name, sellerType: store.sellerType,
      verificationStatus: store.verificationStatus };
  }));
  const plan = await route(listings.map(l => ({ canonicalProductId: l.canonicalProductId, quantity: 1 })), listings, carrier, { toZip: "78701" });
  const { totalCents, shippingCents, taxCents } = priceOrder(plan, "TX");
  const split = splitPayment(plan, totalCents, taxCents, shippingCents);
  const [share] = split.stores;
  const commission = Math.round(2500 * TAKE_RATE_BPS / 10000);
  const net = 2500 - commission - FULFILMENT_FEE_CENTS;
  assert(split.stores.length === 1 && share.grossCents === 2500 && net > 0 && totalCents < 5000);
  assert.equal(share.platformFeeCents, commission);
  assert.equal(share.netCents, net);
  assert.equal(share.fulfilmentFeeCents, FULFILMENT_FEE_CENTS);
  assert.equal(split.platformNetCents, commission + FULFILMENT_FEE_CENTS);
  assert.equal(totalCents, net + commission + FULFILMENT_FEE_CENTS + taxCents + shippingCents);
  console.log("Per order (USD cents)", { totalCents, shippingCents, taxCents, commission, fee: share.fulfilmentFeeCents, net });

  stage = "Stripe refund listener";
  const events = await startStripeTestListener("finance");
  listener = events;
  await app.register(stripeRefundWebhook, { stripe, signingSecret: events.secret });
  await app.ready();
  events.attach(app);

  async function collect() {
    const orderId = randomUUID();
    const intent = await stripe.paymentIntents.create({
      // Stripe's US instant-availability test card funds this run's refunds
      // and transfer without consuming the balance left by another verifier.
      amount: totalCents, currency: "usd", payment_method: "pm_card_bypassPending", confirm: true,
      automatic_payment_methods: { enabled: true, allow_redirects: "never" },
      metadata: { afrimart_checkout_id: orderId, purpose: "afrimart_finance_test" },
    }, { idempotencyKey: "qa-payment-" + orderId });
    assert(!intent.livemode && intent.status === "succeeded" && intent.amount_received === totalCents);
    events.intents.add(intent.id);
    const order = await prisma.order.create({ data: { id: orderId, buyerId: buyer.id, totalCents, shippingCents, taxCents,
      payment: { create: { stripePaymentIntentId: intent.id, buyerChargeCents: totalCents, status: "succeeded" } },
      shipments: { create: { storeId: sellerId, temperatureClass: "ambient", status: "in_transit",
        items: { create: listings.map(l => ({ listingId: l.id, canonicalProductId: l.canonicalProductId, quantity: 1,
          unitPriceCents: l.priceCents, lineTotalCents: l.priceCents, nameSnapshot: "Test", categorySnapshot: "Rice", packSizeSnapshot: "8 oz" })) } } },
    }, include: { shipments: { include: { items: true } } } });
    const payout = await prisma.payout.create({ data: { orderId, storeId: sellerId, grossCents: share.grossCents,
      netCents: share.netCents, takeRateBps: share.takeRateBps, fulfilmentFeeCents: share.fulfilmentFeeCents } });
    const release = () => finance.releasePayout({ payoutId: payout.id });
    const transfers = () => stripe.transfers.list({ transfer_group: payout.id, limit: 2 });
    const shipment = order.shipments[0];
    async function deliver(ageDays: number) {
      await prisma.shipment.update({ where: { id: shipment.id }, data: { status: "delivered",
        deliveredAt: new Date(Date.now() - ageDays * 86400000) } });
      await prisma.order.update({ where: { id: orderId }, data: { status: "delivered" } });
    }
    return { orderId, intent, shipment, payout, release, transfers, deliver };
  }

  async function refund(sample: Awaited<ReturnType<typeof collect>>, claimId: string, full: boolean) {
    const amount = full ? totalCents : 500;
    const approve = () => finance.resolveRefundClaim({ claimId, decision: "approve",
      recoveryTarget: full ? "seller" : "platform", fullOrder: full, expectedRefundCents: amount });
    // If a response is lost, require proof Stripe already accepted this exact
    // claim before retrying. Never start a second refund to satisfy the check.
    const receipt = await approve().catch(async (error: unknown) => {
      const message = error instanceof Error ? error.message : "";
      if (!message.startsWith("Approved, but the refund is not confirmed")) throw error;
      const reason = message.match(/Transaction already closed|transaction timeout|timed out|expired transaction|deadlock|Stripe could not confirm the refund \(\w+\)|Stripe reports this refund as \w+|Unique constraint failed|Foreign key constraint|[\w.]+ is not a function|cannot read properties of (?:undefined|null)|ENOENT/i);
      console.warn("Initial confirmation failed", reason?.[0] ?? "unclassified receipt error");
      const accepted = await stripe.refunds.list({ payment_intent: sample.intent.id, limit: 2 });
      const first = accepted.data[0];
      if (accepted.data.length !== 1 || first.status !== "succeeded" || first.amount !== amount ||
          first.metadata?.afrimart_claim_id !== claimId || first.metadata.afrimart_order_id !== sample.orderId) throw error;
      console.log("Stripe confirmed this claim. Checking recovery with the original claim ID.");
      return approve();
    });
    assert(receipt.refundId && receipt.refundedAt);
    assert.equal((await approve()).refundId, receipt.refundId);
    const refunds = await stripe.refunds.list({ payment_intent: sample.intent.id, limit: 2 });
    assert.equal(refunds.data.length, 1);
    const refund = refunds.data[0];
    assert(refund.id === receipt.refundId && refund.amount === amount && refund.status === "succeeded");
    assert(refund.metadata?.afrimart_claim_id === claimId && refund.metadata.afrimart_order_id === sample.orderId);
    // Several events can arrive together. An older handler returning 204
    // can still leave a newer handler responsible for the provider refresh.
    const readPayment = () => prisma.payment.findUniqueOrThrow({ where: { orderId: sample.orderId } });
    let payment = await readPayment();
    for (let i = 0; i < 120; i++) {
      if (events.received.has(sample.intent.id) && !payment.refundSyncToken && payment.providerRefundedCents === amount) break;
      await wait(500);
      payment = await readPayment();
    }
    assert(events.received.has(sample.intent.id), "No verified Stripe refund event");
    assert.equal(payment.refundSyncToken, null);
    assert.equal(payment.providerRefundedCents, amount);
    assert.equal(payment.status, full ? "refunded" : "partially_refunded");
    assert.equal(await prisma.notification.count({ where: { dedupeKey: "email:refund-issued:" + claimId } }), 1);
    assert.equal(await prisma.auditLogEntry.count({ where: { action: "refund.approve", subjectId: claimId } }), 1);
    console.log("Confirmed refund, webhook, one audit entry and one notice after retry.", { amount, full });
  }

  stage = "two test payments";
  const cancelled = await collect();
  const sale = await collect();
  // A succeeded intent can briefly precede its balance transaction. Wait
  // for both test charges to settle before attempting to spend those funds.
  stage = "test balance availability";
  for (let attempt = 0; ; attempt++) {
    const funded = await stripe.balance.retrieve();
    if (funded.available.some(b => b.currency === "usd" && b.amount >= totalCents + net + 500)) break;
    if (attempt >= 30) throw new Error("Insufficient available test balance for the refunds and transfer");
    await wait(1500);
  }
  stage = "pre-release refund and hold";
  await assert.rejects(cancelled.release(), /Awaiting delivery/);
  await cancelled.deliver(0);
  await assert.rejects(cancelled.release(), /held until/);
  const report = await shopper.claims.submitParcelReport({ shipmentId: cancelled.shipment.id, note: "Sandbox parcel report" });
  assert.equal(report.amountCents, 2500);
  await refund(cancelled, report.claimId, true);
  const recovered = await prisma.payout.findUniqueOrThrow({ where: { id: cancelled.payout.id } });
  assert(recovered.status === "settled_by_refund" && recovered.netCents === 0 && !recovered.stripeTransferId);
  await assert.rejects(cancelled.release(), /settled by refund/);
  assert.equal((await cancelled.transfers()).data.length, 0);
  console.log("Delivery and refund hold enforced. Full refund offset the unpaid seller share with no transfer.");

  stage = "eligible payout";
  await sale.deliver(REFUND_WINDOW_DAYS + 1);
  await assert.rejects(shopper.admin.releasePayout({ payoutId: sale.payout.id }), { code: "UNAUTHORIZED" });
  const payout = await sale.release();
  await assert.rejects(sale.release(), /already been paid/);
  const transfers = await sale.transfers();
  assert.equal(transfers.data.length, 1);
  const transfer = transfers.data[0];
  assert(!transfer.livemode && transfer.id === payout.stripeTransferId && transfer.destination === account.id);
  assert(transfer.amount === net && transfer.currency === "usd" && !transfer.reversed);
  assert.equal(await prisma.sellerMessage.count({ where: { payoutId: payout.id, amountCents: net } }), 1);
  assert.equal(await prisma.auditLogEntry.count({ where: { action: "payout.release", subjectId: payout.id } }), 1);
  console.log("One eligible Connect transfer, one seller message.", { net, simulatedHoldDays: REFUND_WINDOW_DAYS });

  stage = "post-release item refund";
  const item = sale.shipment.items.find(i => i.lineTotalCents === 500)!;
  const claim = await prisma.refundClaim.create({ data: { buyerId: buyer.id, orderId: sale.orderId,
    shipmentId: sale.shipment.id, amountCents: 500, reason: "missing", status: "manual_review",
    items: { create: { shipmentItemId: item.id, lineTotalCents: 500 } } } });
  await refund(sale, claim.id, false);
  assert.equal((await stripe.transfers.retrieve(transfer.id)).amount_reversed, 0);

  stage = "reconciliation";
  const totals = await finance.reconciliation();
  assert.equal(totals.sellerPaidCents, net);
  assert.equal(totals.refundOffsetCents, net);
  assert.equal(totals.sellerUnpaidCents, 0);
  assert.equal(totals.commissionCents, 2 * commission);
  assert.equal(totals.fulfilmentFeeCents, 2 * FULFILMENT_FEE_CENTS);
  assert.equal(totals.reconciliationDriftCents, 0);
  console.log("Reconciled both orders. Seller split difference (cents)", totals.reconciliationDriftCents);
}

try {
  await verify();
} catch (error) {
  const e = error as { name?: string; code?: string; param?: string; stack?: string; cause?: { code?: string } };
  console.error("Finance verification failed", stage, e.name, e.code, e.param, e.cause?.code, e.stack?.match(/(?:verify-finance|multiSellerOrder|multiSellerRefunds|stripeTestCheckout)\.ts:\d+/)?.[0]);
  process.exitCode = 1;
} finally {
  await listener?.close();
  await app.close();
  await db?.$disconnect();
  if (created && /^finance_test_[a-f0-9]{32}$/.test(schema)) {
    await source.$executeRawUnsafe('DROP SCHEMA "' + schema + '" CASCADE');
    console.log("Removed isolated finance schema.");
  }
  await source.$disconnect();
}
