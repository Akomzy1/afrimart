import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import type { Store } from "@prisma/client";
import type Stripe from "stripe";
import { buildServer } from "../app.js";
import { prisma } from "../db.js";
import { FULFILMENT_FEE_CENTS, REFUND_WINDOW_DAYS, TAKE_RATE_BPS } from "../config.js";
import type { CheckoutSnapshot } from "../payments/checkout.js";
import { sandboxEnabled } from "../shipping/easyPostLabels.js";
import { pollTracker } from "../shipping/easyPostTracking.js";
import { callerFor } from "./callers.js";
import { stripeTestCheckout } from "./stripeTestCheckout.js";
import { startStripeTestListener } from "./stripeTestListener.js";

// Called only after verify-finance has checked the test key, isolated the
// database, disabled outbound notifications and validated the first recipient.
export async function verifyMultiSeller(stripe: Stripe, first: Store, buyerId: string,
  finance: ReturnType<typeof callerFor>["admin"], stage: (name: string) => void) {
  stage("second sandbox recipient and shipping origin");
  assert(sandboxEnabled() && first.payoutAccountId);
  const secondId = "afrimart-multi-seller-sandbox-b";
  const recipients = [];
  for await (const account of stripe.accounts.list({ limit: 100 })) {
    if (account.metadata?.afrimart_store_id === secondId && account.metadata.purpose === "afrimart_multi_seller_test") {
      recipients.push(account);
    }
  }
  assert.equal(recipients.length, 1, "Expected one dedicated test recipient for seller B");
  const recipient = recipients[0]!;
  assert(recipient.id !== first.payoutAccountId && recipient.capabilities?.transfers === "active");
  const second = await prisma.store.create({ data: { id: secondId, name: "AfriMart QA Seller B", ownerName: "Sandbox",
    sellerType: "store", onboardingStatus: "live", verificationStatus: "verified", hubMetroId: first.hubMetroId,
    payoutAccountId: recipient.id, ownerPhoneVerifiedAt: new Date() } });
  await prisma.store.update({ where: { id: first.id }, data: { ownerPhoneVerifiedAt: new Date() } });
  const origin = Object.values(JSON.parse(process.env.EASYPOST_ORIGINS || "{}"))[0];
  assert(origin, "Configure one EasyPost test origin");
  process.env.EASYPOST_ORIGINS = JSON.stringify({ [first.id]: origin, [second.id]: origin });
  const secret = randomUUID();
  process.env.EASYPOST_WEBHOOK_SECRET = secret;
  process.env.BUYER_APP_URL = "http://localhost:3000";
  const specs = [{ store: first, gross: 2500, name: "Test rice" }, { store: second, gross: 1500, name: "Test beans" }];
  const size = { temperatureClass: "ambient" as const, shippingWeightOz: 16, lengthIn: 10, widthIn: 8, heightIn: 4 };
  const lines = await Promise.all(specs.map(async ({ store, gross, name }) => {
    const product = await prisma.canonicalProduct.create({ data: { canonicalName: name, shortDescription: name,
      usedDescription: "Testing", category: "Rice", cuisine: "African", images: [], packSize: "16 oz", ...size } });
    const listing = await prisma.listing.create({ data: { storeId: store.id, canonicalProductId: product.id,
      priceCents: gross, unitsAvailable: 1, ...size } });
    return { listingId: listing.id, quantity: 1 };
  }));
  if (process.argv.includes("--refunds")) {
    const { verifyMultiSellerRefunds } = await import("./multiSellerRefunds.js");
    return verifyMultiSellerRefunds(stripe, first, second, buyerId, lines, finance, stage);
  }
  const balance = await stripe.balance.retrieve();
  assert(!balance.livemode && balance.available.some(b => b.currency === "usd" && b.amount >= 4000),
    "At least $40 in available sandbox funds required");
  stage("hosted two-seller checkout");
  const listener = await startStripeTestListener();
  process.env.STRIPE_WEBHOOK_SECRET = listener.secret;
  const server = await buildServer({ logger: false }).catch(async error => { await listener.close(); throw error; });
  try {
    listener.attach(server);
    const { orderId, quote } = await stripeTestCheckout(buyerId, { items: lines,
      destination: { street: "710 W Cesar Chavez St", city: "Austin", state: "TX", zip: "78701" } }, server, listener);
    stage("split and order confirmation");
    const buyer = callerFor({ identity: "buyer:" + buyerId });
    const detail = () => buyer.orders.detail({ orderId });
    const attempt = await prisma.checkoutAttempt.findUniqueOrThrow({ where: { orderId } });
    const snapshot = attempt.snapshot as unknown as CheckoutSnapshot;
    const { shippingCents, taxCents, totalCents } = quote.pricing;
    assert(quote.storeCount === 2 && quote.parcels.length === 2 && !quote.singleStore);
    assert.equal(quote.pricing.itemsSubtotalCents, 4000);
    assert.equal(totalCents, 4000 + shippingCents + taxCents);
    assert(snapshot.delivery?.source === "easypost" && snapshot.delivery.parcels.length === 2);
    assert.equal(shippingCents, snapshot.delivery.parcels.reduce((n, p) => n + p.cents, 0));
    const order = await detail();
    assert(order.parcels.length === 2 && order.totalCents === totalCents && order.shippingCents === shippingCents);
    const payouts = await prisma.payout.findMany({ where: { orderId } });
    const parcels = await prisma.shipment.findMany({ where: { orderId }, include: { items: true } });
    assert(payouts.length === 2 && parcels.length === 2);
    const sellers = specs.map(({ store, gross }, i) => {
      const payout = payouts.find(p => p.storeId === store.id)!;
      const parcel = parcels.find(p => p.storeId === store.id)!;
      assert(parcel.items.length === 1 && parcel.items[0]!.listingId === lines[i]!.listingId);
      const commission = Math.round(gross * TAKE_RATE_BPS / 10000);
      const fee = payout.fulfilmentFeeCents;
      assert(Math.abs(fee - FULFILMENT_FEE_CENTS * gross / 4000) <= 0.5);
      assert.equal(payout.grossCents, gross);
      assert.equal(payout.netCents, gross - commission - fee);
      console.log("Seller split in USD cents", { gross, commission, fee, net: payout.netCents });
      return { store, parcel, payout, commission, merchant: callerFor({ identity: "store:" + store.id }).merchant,
        release: () => finance.releasePayout({ payoutId: payout.id }) };
    });
    assert.equal(payouts.reduce((n, p) => n + p.fulfilmentFeeCents, 0), FULFILMENT_FEE_CENTS);
    for (const { store } of sellers) {
      assert.equal(await prisma.notification.count({ where: {
        orderId, template: "merchant-new-order", recipient: store.id, status: "sent",
      } }), 1);
    }
    assert.equal((await finance.reconciliation()).heldCount, 2);
    console.log("One buyer charge, two sellers, one order fee.", { totalCents, shippingCents, taxCents });

    const scans: Array<(status: "in_transit" | "delivered") => Promise<void>> = [];
    const trackerIds = new Set<string>();
    const labelUrls = new Set<string>();
    const base = Date.now() - (REFUND_WINDOW_DAYS + 1) * 86400000;
    for (const [index, seller] of sellers.entries()) {
      stage("label and handoff " + (index + 1));
      const { merchant, parcel } = seller;
      const other = sellers[1 - index]!.merchant;
      const shipmentId = parcel.id;
      const input = { shipmentId, paper: "4x6" as const };
      await assert.rejects(other.accept({ shipmentId }), { code: "NOT_FOUND" });
      await merchant.accept({ shipmentId });
      await merchant.accept({ shipmentId });
      await assert.rejects(other.shippingLabel(input), { code: "NOT_FOUND" });
      const label = await merchant.shippingLabel(input);
      assert(label.kind === "issued" && label.sandbox);
      const pdf = await fetch(label.url, { signal: AbortSignal.timeout(30000) });
      assert(pdf.ok && Buffer.from(await pdf.arrayBuffer()).subarray(0, 4).toString() === "%PDF");
      labelUrls.add(label.url);
      const issued = await prisma.shipment.findUniqueOrThrow({ where: { id: shipmentId } });
      assert(issued.easyPostTrackerId && issued.trackingNumber && issued.trackingUrl);
      trackerIds.add(issued.easyPostTrackerId);
      const tracker = await pollTracker(issued.easyPostTrackerId);
      assert(tracker.shipment_id === issued.easyPostShipmentId && tracker.tracking_code === issued.trackingNumber);
      await assert.rejects(merchant.markShipped({ shipmentId }), { code: "BAD_REQUEST" });
      await prisma.shipment.update({ where: { id: shipmentId }, data: {
        packingPhotoUrl: "/photos/packing/fixture.jpg", packingPhotoAt: new Date() } });
      await assert.rejects(other.markShipped({ shipmentId }), { code: "NOT_FOUND" });
      await merchant.markShipped({ shipmentId });
      // Use signed local scans with historical timestamps to exercise the
      // actual payout hold without changing the system clock or delivery rows.
      scans.push(async status => {
        const path = "/webhooks/easypost";
        const stamp = new Date().toUTCString();
        const updated_at = new Date(base + (status === "delivered" ? 60000 : 0)).toISOString();
        const payload = JSON.stringify({ id: "evt_" + randomUUID().replaceAll("-", ""), mode: "test",
          description: "tracker.updated", result: { ...tracker, status, updated_at } });
        const sig = createHmac("sha256", secret).update(stamp + "POST" + path + payload).digest("hex");
        const res = await server.inject({ method: "POST", url: path, headers: { "content-type": "application/json",
          "x-timestamp": stamp, "x-path": path, "x-hmac-signature-v2": "hmac-sha256-hex=" + sig }, payload });
        assert.equal(res.statusCode, 204);
      });
      await scans[index]!("in_transit");
      const view = (await detail()).parcels.find(p => p.shipmentId === shipmentId)!;
      assert(view.testTracking && view.trackingUrl === tracker.public_url && !("labelUrl" in view));
      assert.equal(view.status, "in_transit");
      assert.equal(await prisma.notification.count({ where: { dedupeKey: "email:shipped:" + shipmentId } }), 1);
    }
    assert.equal(labelUrls.size, 2);
    assert.equal(trackerIds.size, 2);
    console.log("Verified two test PDFs, trackers, buyer views and cross-seller access restrictions.");

    const deliveredNotices = () => prisma.notification.count({ where: { dedupeKey: "email:delivered:" + orderId } });
    for (const [index, seller] of sellers.entries()) {
      stage("partial delivery and release " + (index + 1));
      await assert.rejects(seller.release(), /Awaiting delivery/);
      await scans[index]!("delivered");
      const view = await detail();
      assert.equal(view.parcels.filter(p => p.status === "delivered").length, index + 1);
      assert.equal(view.status, index === 0 ? "shipped" : "delivered");
      assert.equal(await deliveredNotices(), index);
      if (index === 0) await assert.rejects(sellers[1]!.release(), /Awaiting delivery/);
      const paid = await seller.release();
      await assert.rejects(seller.release(), /already been paid/);
      const transfers = await stripe.transfers.list({ transfer_group: seller.payout.id, limit: 2 });
      assert.equal(transfers.data.length, 1);
      const transfer = transfers.data[0]!;
      assert(!transfer.livemode && transfer.id === paid.stripeTransferId && transfer.destination === seller.store.payoutAccountId);
      assert(transfer.amount === seller.payout.netCents && transfer.currency === "usd" && !transfer.reversed);
      assert.equal(await prisma.sellerMessage.count({ where: { payoutId: seller.payout.id, amountCents: transfer.amount } }), 1);
      console.log("Confirmed Connect transfer in USD cents", { seller: index + 1, amount: transfer.amount, order: view.status });
    }
    stage("two-seller reconciliation");
    const totals = await finance.reconciliation();
    assert.equal(totals.orderCount, 1);
    assert.equal(totals.buyerChargedCents, totalCents);
    assert.equal(totals.sellerUnpaidCents, 0);
    assert.equal(totals.commissionCents, sellers.reduce((n, s) => n + s.commission, 0));
    assert.equal(totals.fulfilmentFeeCents, FULFILMENT_FEE_CENTS);
    assert.equal(totals.sellerPaidCents + totals.platformRevenueCents + shippingCents + taxCents, totalCents);
    assert.equal(totals.reconciliationDriftCents, 0);
    console.log("Reconciled both transfers and one delivery notice. Difference in cents", totals.reconciliationDriftCents);
  } finally {
    await listener.close();
    await server.close();
  }
}
