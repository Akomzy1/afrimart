import assert from "node:assert/strict";
import { test } from "node:test";
import { checkoutCarrier, EasyPostRates } from "./easypost.js";
import { route } from "../routing/engine.js";
import { priceOrder } from "../routing/pricing.js";
import type { CandidateListing } from "../routing/types.js";
import type { ParcelSpec } from "./carrier.js";

const from = { street: "10 Test St", city: "Houston", state: "TX", zip: "77002" };
const to = { street: "12 Test Ave", city: "Austin", state: "TX", zip: "78701" };
const listing: CandidateListing = {
  listingId: "l", storeId: "seller", storeName: "Test store", metro: "Houston", canonicalProductId: "p",
  priceCents: 350, stockStatus: "in_stock", batchQuantityCap: null, temperatureClass: "ambient",
  shippingWeightOz: 8, lengthIn: 5, widthIn: 4, heightIn: 2, sellerType: "store", verificationStatus: "verified",
};
const spec: ParcelSpec = { storeId: "seller", fromMetro: "Houston", toZip: to.zip, weightOz: 16,
  dimensions: { lengthIn: 5, widthIn: 4, heightIn: 4 }, temperatureClass: "ambient" };
const ground = { carrier: "USPS", service: "GroundAdvantage", currency: "USD", rate: "8.20", delivery_days: 3 };

test("checkout routing sends the seller origin and packed parcel, then passes through the selected rate", async () => {
  const gateway = new EasyPostRates("fixture", { seller: from }, to, async (url, init) => {
    assert.equal(url, "https://api.easypost.com/beta/rates");
    assert.equal(init?.method, "POST");
    const { shipment } = JSON.parse(String(init.body));
    assert.deepEqual(shipment.from_address, { street1: from.street, city: from.city, state: "TX", zip: from.zip, country: "US" });
    assert.deepEqual(shipment.to_address, { street1: to.street, city: to.city, state: "TX", zip: to.zip, country: "US" });
    assert.deepEqual(shipment.parcel, { length: 5, width: 4, height: 4, weight: 16 });
    return Response.json({ rates: [ground, { ...ground, service: "Express", rate: "19.00", delivery_days: 1 },
      { ...ground, rate: "1.00", currency: "CAD" }, { ...ground, rate: "2.00", delivery_days: null }] });
  });
  const plan = await route([{ canonicalProductId: "p", quantity: 2 }], [listing], gateway, { toZip: to.zip });
  assert.equal(plan.parcels[0]?.carrier, "USPS");
  assert.equal(plan.parcels[0]?.service, "GroundAdvantage");
  assert.equal(priceOrder(plan, "TX").shippingCents, 820);
});

test("only designated local demo stores get estimates during a test-key pilot", async () => {
  const gateway = new EasyPostRates("fixture", { seller: from }, to,
    async () => new Response(null, { status: 503 }), new Set(["demo", "seller"]));
  assert.ok((await gateway.rates({ ...spec, storeId: "demo" })).length > 0);
  await assert.rejects(gateway.rates(spec), /temporarily unavailable/);
  await assert.rejects(gateway.rates({ ...spec, storeId: "unknown" }), /not configured/);
});

test("demo estimates cannot be enabled with production credentials or in production", () => {
  const original = process.env;
  try {
    process.env = { ...original, NODE_ENV: "development", DATABASE_URL: "", ALLOW_DEV_ONLY_STAND_INS: "",
      EASYPOST_API_KEY: "not-a-test-key", EASYPOST_ORIGINS: JSON.stringify({ seller: from }), EASYPOST_DEMO_ESTIMATE_STORES: "demo" };
    assert.throws(() => checkoutCarrier(to), /test key/);
    process.env.EASYPOST_API_KEY = "EZTKfixture";
    process.env.NODE_ENV = "production";
    assert.throws(() => checkoutCarrier(to), /disabled/);
  } finally {
    process.env = original;
  }
});

test("missing origins, provider outages and ineligible services do not produce a substitute price", async () => {
  const unavailable = new EasyPostRates("fixture", { seller: from }, to, async () => new Response(null, { status: 503 }));
  await assert.rejects(unavailable.rates({ ...spec, storeId: "other" }), /not configured for this seller/);
  await assert.rejects(unavailable.rates(spec), /temporarily unavailable/);
  const slow = new EasyPostRates("fixture", { seller: from }, to, async () => Response.json({ rates: [ground] }));
  await assert.rejects(slow.rates({ ...spec, temperatureClass: "frozen" }), /No eligible carrier/);
});
