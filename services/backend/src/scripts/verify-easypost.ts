import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { prisma } from "../db.js";
import { buildServer } from "../app.js";
import { assertDevOnlyAllowed } from "../runtime.js";
import { setSenders } from "../notifications/senders.js";
import { sandboxEnabled } from "../shipping/easyPostLabels.js";
import { pollTracker } from "../shipping/easyPostTracking.js";
import { callerFor } from "./callers.js";
import { startStripeTestListener } from "./stripeTestListener.js";
import { stripeTestCheckout } from "./stripeTestCheckout.js";

assertDevOnlyAllowed();
assert(sandboxEnabled(), "Use an EasyPost test key");
const origins = JSON.parse(process.env.EASYPOST_ORIGINS || "{}");
const withStripe = process.argv.includes("--stripe");
const sourceId = process.argv.slice(2).find(value => value !== "--stripe") || Object.keys(origins)[0];
assert(sourceId && origins[sourceId], "Choose a configured origin");
const id = randomUUID();
process.env.EASYPOST_ORIGINS = JSON.stringify({ [id]: origins[sourceId] });
const secret: string = randomUUID();
process.env.EASYPOST_WEBHOOK_SECRET = secret;
setSenders({ email: { name: "fixture", async send() {} }, push: { name: "fixture", async send() { return true; } }, sms: { name: "fixture", enabled: false, async send() {} } });
const listener = withStripe ? await startStripeTestListener() : null;
if (listener) {
  process.env.STRIPE_WEBHOOK_SECRET = listener.secret;
  process.env.BUYER_APP_URL = "http://localhost:3000";
}
const server = await buildServer({ logger: false }).catch(error => { listener?.close(); throw error; });
listener?.attach(server);
const originalFetch = globalThis.fetch;
let stage = "fixture setup";
try {
  const { hubMetroId } = await prisma.store.findUniqueOrThrow({ where: { id: sourceId }, select: { hubMetroId: true } });
  await prisma.buyer.create({ data: { id, email: id + "@example.test" } });
  await prisma.store.create({ data: { id, hubMetroId, ownerName: "Test", name: "Shipping test",
    sellerType: "store", onboardingStatus: "live", verificationStatus: "verified", ownerPhoneVerifiedAt: new Date() } });
  const size = { temperatureClass: "ambient" as const, shippingWeightOz: 16, lengthIn: 10, widthIn: 8, heightIn: 4 };
  await prisma.canonicalProduct.create({ data: { id, canonicalName: "Test rice", shortDescription: "Rice",
    usedDescription: "For testing", category: "Rice", cuisine: "African", images: [], packSize: "16 oz", ...size } });
  await prisma.listing.create({ data: { id, storeId: id, canonicalProductId: id, priceCents: 2500, unitsAvailable: 1, ...size } });
  stage = listener ? "Stripe sandbox checkout" : "sandbox quote and fixture payment";
  const basket = { items: [{ listingId: id, quantity: 1 }],
    destination: { street: "710 W Cesar Chavez St", city: "Austin", state: "TX", zip: "78701" } };
  const { orderId } = listener
    ? await stripeTestCheckout(id, basket, server, listener)
    : await (await import("./fixtureCheckout.js")).fixtureCheckout(id, basket);
  const load = () => prisma.shipment.findFirstOrThrow({ where: { orderId, storeId: id } });
  const shipmentId = (await load()).id;
  const merchant = callerFor({ identity: "store:" + id }).merchant;
  const buyer = callerFor({ identity: "buyer:" + id });
  const input = { shipmentId, paper: "4x6" as const };
  await assert.rejects(buyer.merchant.shippingLabel(input));
  await assert.rejects(merchant.shippingLabel(input));
  stage = "label purchase";
  console.log("Verified checkout and seller access.");
  let purchases = 0;
  globalThis.fetch = async (url, init) => {
    const response = await originalFetch(url, init);
    if (String(url).endsWith("/buy") && response.ok) {
      purchases++;
      if (purchases === 1) {
        await response.arrayBuffer();
        throw new Error("Simulated lost response");
      }
    }
    return response;
  };
  await assert.rejects(merchant.accept({ shipmentId }), { code: "SERVICE_UNAVAILABLE" });
  assert.equal(purchases, 1);
  stage = "label recovery";
  await merchant.accept({ shipmentId });
  await merchant.accept({ shipmentId });
  assert.equal(purchases, 1);
  globalThis.fetch = originalFetch;
  const parcel = await load();
  assert(parcel.trackingNumber && parcel.easyPostTrackerId && parcel.trackingUrl);
  stage = "test PDF";
  const label = await merchant.shippingLabel(input);
  assert(label.kind === "issued" && label.sandbox);
  const pdf = await originalFetch(label.url, { signal: AbortSignal.timeout(20000) });
  assert(pdf.ok && Buffer.from(await pdf.arrayBuffer()).subarray(0, 4).toString() === "%PDF");
  console.log("Verified test PDF and a single purchase across retries.");
  stage = "carrier tracker";
  const tracker = await pollTracker(parcel.easyPostTrackerId);
  assert(tracker.shipment_id === parcel.easyPostShipmentId && tracker.tracking_code === parcel.trackingNumber);
  assert.equal((await load()).status, "label_created");
  await assert.rejects(merchant.markShipped({ shipmentId }), { code: "BAD_REQUEST" });
  await prisma.shipment.update({ where: { id: shipmentId }, data: { packingPhotoUrl: "/photos/packing/fixture.jpg", packingPhotoAt: new Date() } });
  await merchant.markShipped({ shipmentId });
  assert((await load()).nextTrackingAt);
  stage = "webhook replay";
  const endpoint = "/webhooks/easypost";
  const base = Date.now();
  async function post(status: string, offset: number, key = secret, age = 0, shipment = tracker.shipment_id) {
    const stamp = new Date(base - age).toUTCString();
    const payload = JSON.stringify({ id: "evt_" + id.replaceAll("-", "") + offset, mode: "test",
      description: "tracker.updated", result: { ...tracker, status, shipment_id: shipment, updated_at: new Date(base + offset).toISOString() } });
    const sig = createHmac("sha256", key).update(stamp + "POST" + endpoint + payload).digest("hex");
    const res = await server.inject({ method: "POST", url: endpoint, headers: { "content-type": "application/json",
      "x-timestamp": stamp, "x-path": endpoint, "x-hmac-signature-v2": "hmac-sha256-hex=" + sig }, payload });
    return res.statusCode;
  }
  assert.equal(await post("delivered", 1, "wrong"), 401);
  assert.equal(await post("delivered", 1, secret, 120000), 401);
  assert.equal(await post("delivered", 1, secret, 0, "shp_wrong"), 204);
  assert.equal((await load()).status, "picked_up");
  assert.deepEqual(await Promise.all([post("in_transit", 3), post("in_transit", 3)]), [204, 204]);
  assert.equal(await post("failure", 2), 204);
  assert.equal((await load()).status, "in_transit");
  assert.equal(await post("out_for_delivery", 4), 204);
  const view = (await buyer.orders.detail({ orderId })).parcels[0]!;
  assert(view.testTracking && view.trackingUrl === tracker.public_url && !("labelUrl" in view));
  assert.equal(view.carrierStatus, "out_for_delivery");
  assert.equal(await post("delivered", 5), 204);
  assert.equal(await post("in_transit", 6), 204);
  assert.equal((await buyer.orders.detail({ orderId })).status, "delivered");
  assert.equal((await load()).nextTrackingAt, null);
  assert.equal(await prisma.notification.count({ where: { dedupeKey: "email:shipped:" + shipmentId } }), 1);
  assert.equal(await prisma.notification.count({ where: { dedupeKey: "email:delivered:" + orderId } }), 1);
  console.log("Verified EasyPost tracker, handoff, signed local events, buyer view and one notice per stage.");
} catch (error) {
  const err = error as { code?: string; name?: string; stack?: string };
  console.error("Failed at", stage, err.name, err.code, err.stack?.match(/(?:verify-easypost|stripeTestCheckout|stripeTestListener)\.ts:\d+/)?.[0], (error as { cause?: { type?: string; code?: string; param?: string } }).cause?.type, (error as { cause?: { code?: string } }).cause?.code, (error as { cause?: { param?: string } }).cause?.param);
  process.exitCode = 1;
} finally {
  globalThis.fetch = originalFetch;
  listener?.close();
  await server.close();
  await prisma.$transaction(async tx => {
    const orders = await tx.order.findMany({ where: { buyerId: id }, select: { id: true } });
    const orderId = { in: orders.map(o => o.id) };
    const rows = await tx.shipment.findMany({ where: { orderId, storeId: id }, select: { id: true } });
    const shipmentId = { in: rows.map(s => s.id) };
    await tx.webhookEvent.deleteMany({ where: { shipmentId } });
    await tx.notification.deleteMany({ where: { orderId } });
    await tx.shipmentItem.deleteMany({ where: { shipmentId } });
    await tx.shipment.deleteMany({ where: { orderId, storeId: id } });
    await tx.payment.deleteMany({ where: { orderId } });
    await tx.payout.deleteMany({ where: { orderId, storeId: id } });
    await tx.checkoutAttempt.deleteMany({ where: { buyerId: id } });
    await tx.order.deleteMany({ where: { buyerId: id } });
    await tx.userSession.deleteMany({ where: { OR: [{ storeId: id }, { buyerId: id }] } });
    await tx.listing.deleteMany({ where: { id } });
    await tx.canonicalProduct.deleteMany({ where: { id } });
    await tx.store.deleteMany({ where: { id } });
    await tx.buyer.deleteMany({ where: { id } });
  }, { timeout: 20000 });
  await prisma.$disconnect();
}
