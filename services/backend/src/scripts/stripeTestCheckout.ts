import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import Stripe from "stripe";
import type { FastifyInstance } from "fastify";
import { prisma } from "../db.js";
import { callerFor } from "./callers.js";
import type { startStripeTestListener } from "./stripeTestListener.js";
import type { fixtureCheckout } from "./fixtureCheckout.js";

type Listener = Awaited<ReturnType<typeof startStripeTestListener>>;

export async function stripeTestCheckout(buyerId: string, basket: Parameters<typeof fixtureCheckout>[1],
  app: FastifyInstance, listener: Listener) {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key?.startsWith("sk_test_")) throw new Error("Stripe test key required");
  const stripe = new Stripe(key, { timeout: 20000, maxNetworkRetries: 1 });
  const buyer = callerFor({ identity: "buyer:" + buyerId }).checkout;
  const quote = await buyer.quote(basket);
  assert.equal(quote.shippingSource, "easypost");
  // Every checkout fixture has one unit per listing, including split orders.
  async function checkStock(unitsAvailable: number) {
    const count = await prisma.listing.count({ where: {
      id: { in: basket.items.map(item => item.listingId) }, unitsAvailable,
    } });
    assert.equal(count, basket.items.length);
  }
  const total = quote.pricing.totalCents;
  console.log("Checkout quote in cents", { total, shipping: quote.pricing.shippingCents });
  async function open() {
    const requestId = randomUUID();
    const request = { ...basket, requestId, expectedTotalCents: total, shippingQuoteKey: quote.shippingQuoteKey };
    const checkout = await buyer.place(request);
    assert(checkout.status === "open" && checkout.url);
    const attempt = await prisma.checkoutAttempt.findUniqueOrThrow({ where: { buyerId_requestId: { buyerId, requestId } } });
    assert(attempt.sessionId.startsWith("cs_test_") && !attempt.orderId);
    listener.sessions.add(attempt.sessionId);
    await checkStock(0);
    assert.equal(await prisma.order.count({ where: { buyerId } }), 0);
    const retry = await buyer.place(request);
    assert(retry.url === checkout.url && !retry.orderId);
    return { attempt, url: checkout.url, requestId };
  }
  async function waitForEvent(id: string) {
    for (let i = 0; i < 180 && !listener.received.has(id); i++) await wait(500);
    return listener.received.has(id);
  }
  const first = await open();
  const expired = await stripe.checkout.sessions.expire(first.attempt.sessionId);
  assert(!expired.livemode && expired.status === "expired");
  const expiredEvent = await waitForEvent(expired.id);
  assert(expiredEvent, "Missing verified checkout expiration");
  await checkStock(1);
  assert.equal((await buyer.resume({ requestId: first.requestId })).status, "expired");
  await checkStock(1);
  console.log("Expired Checkout released the reservation.", { expiredEvent });
  const { attempt, url, requestId } = await open();
  let returned = false;
  try {
    // The repository browser driver is outside the backend build's rootDir.
    const hosted = new URL(url);
    console.log("Hosted session checks", {
      stripeHost: hosted.origin === "https://checkout.stripe.com",
      sessionInPath: hosted.pathname.includes(attempt.sessionId),
      path: hosted.pathname.replace(/[^/]{12,}/g, "[redacted]").slice(0, 36)
    });
    const driver = await import(new URL("../../../../tools/browser/stripeCheckout.ts", import.meta.url).href);
    const pay = driver.payTestCheckout ?? driver.default?.payTestCheckout;
    assert.equal(typeof pay, "function");
    try {
      await pay(url, requestId, attempt.sessionId, quote.storeCount > 1);
      returned = true;
    } catch (error) {
      const failure = error as Error;
      console.warn("Checking Stripe after browser interruption.", failure.name,
        failure.stack?.match(/(?:cdp|stripeCheckout|stripeTestCheckout)\.ts:\d+/)?.[0]);
    }
    const session = await stripe.checkout.sessions.retrieve(attempt.sessionId);
    assert(!session.livemode && session.status === "complete" && session.payment_status === "paid");
    assert.equal(session.amount_total, total);
    assert.equal(session.currency, "usd");
    assert(typeof session.payment_intent === "string");
    const intent = await stripe.paymentIntents.retrieve(session.payment_intent);
    assert(!intent.livemode && intent.status === "succeeded" && intent.amount_received === total);
    assert(intent.metadata.afrimart_checkout_id === attempt.id);
    const paidEvent = await waitForEvent(session.id);
    assert(paidEvent, "Missing verified checkout completion");
    // Prove settlement already happened without help from the return page.
    const settled = await prisma.checkoutAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
    assert(settled.status === "paid" && settled.orderId === attempt.id);
    const result = await buyer.resume({ requestId });
    assert(result.status === "paid" && result.orderId === attempt.id && result.receipt?.totalCents === total);
    const payload = JSON.stringify({ type: "checkout.session.completed", data: { object: session } });
    const post = (signature: string) => app.inject({ method: "POST", url: "/webhooks/stripe/refunds",
      headers: { "content-type": "application/json", "stripe-signature": signature }, payload });
    assert.equal((await post("invalid")).statusCode, 400);
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: listener.secret });
    assert.equal((await post(signature)).statusCode, 204);
    assert.equal(await prisma.order.count({ where: { buyerId } }), 1);
    assert.equal(await prisma.payment.count({ where: { orderId: attempt.id, stripePaymentIntentId: intent.id, status: "succeeded" } }), 1);
    assert.equal(await prisma.notification.count({ where: { dedupeKey: "email:confirmed:" + attempt.id } }), 1);
    await checkStock(0);
    console.log("Verified Stripe sandbox payment and idempotent receipt.", { paidEvent, returned });
    if (!returned) process.exitCode = 1;
    return { orderId: attempt.id, quote };
  } finally {
    const current = await stripe.checkout.sessions.retrieve(attempt.sessionId);
    if (current.status === "open" && !current.livemode) await stripe.checkout.sessions.expire(current.id);
  }
}
