import assert from "node:assert/strict";
import { test } from "node:test";
import { issueLabel, parcelIsPaid } from "./easyPostLabels.js";

test("a reconciled refund for another parcel permits a label only on the paid parcel", () => {
  const payment = { status: "partially_refunded", buyerChargeCents: 5952, providerRefundedCents: 2445, refundSyncToken: null };
  const refund = { shipmentId: "declined", fullOrder: false, refundedAt: new Date(), amountCents: 2445 };
  assert(parcelIsPaid("kept", payment, [refund]));
  assert(!parcelIsPaid("declined", payment, [refund]));
  assert(!parcelIsPaid("kept", payment, []));
  for (const change of [{ shipmentId: null }, { fullOrder: true }, { refundedAt: null }, { amountCents: 2444 }]) {
    assert(!parcelIsPaid("kept", payment, [{ ...refund, ...change }]));
  }
  for (const change of [{ status: "refunded" }, { refundSyncToken: "sync" }, { providerRefundedCents: null }]) {
    assert(!parcelIsPaid("kept", { ...payment, ...change }, [refund]));
  }
});

const quote = { storeId: "seller", temperatureClass: "ambient" as const, carrier: "USPS", service: "GroundAdvantage", cents: 801, transitDays: 4 };
const rate = { mode: "test", carrier: "USPS", service: "GroundAdvantage", currency: "USD", rate: "8.01", id: "rate_123" };
const draft = { mode: "test", reference: "parcel", id: "shp_123", rates: [rate], selected_rate: null, postage_label: null, tracking_code: null };
const bought = { ...draft, selected_rate: rate, postage_label: { label_url: "https://example.test/label.pdf" },
  tracking_code: "12345", tracker: { id: "trk_123", mode: "test", shipment_id: draft.id, tracking_code: "12345", carrier: "USPS",
    public_url: "https://example.test/track", status: "pre_transit", updated_at: "2026-12-22T12:00:00Z" } };

test("only an exact match on a test shipment can be purchased or recovered", async t => {
  const key = process.env.EASYPOST_API_KEY;
  t.after(() => {
    if (key === undefined) delete process.env.EASYPOST_API_KEY;
    else process.env.EASYPOST_API_KEY = key;
  });
  let remote: object = draft;
  let calls = 0;
  let buys = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    calls++;
    if (init.method === "POST") {
      buys++;
      assert.deepEqual(JSON.parse(String(init.body)), { rate: { id: rate.id } });
      return Response.json(bought);
    }
    return Response.json(remote);
  });
  const issue = () => issueLabel("parcel", draft.id, quote);
  process.env.EASYPOST_API_KEY = "production-key";
  await assert.rejects(issue(), { code: "PRECONDITION_FAILED" });
  assert.equal(calls, 0);
  process.env.EASYPOST_API_KEY = "EZTKfixture";
  for (const mismatch of [{ rate: "8.02" }, { carrier: "UPS" }, { currency: "CAD" }, { service: "Priority" }, { mode: "production" }]) {
    remote = { ...draft, rates: [{ ...rate, ...mismatch }] };
    await assert.rejects(issue(), { code: "CONFLICT" });
  }
  for (const bad of [{ ...draft, mode: "production" }, { ...draft, reference: "other" }, { ...draft, id: "shp_other" },
      { ...bought, tracker: { ...bought.tracker, shipment_id: "shp_other" } },
      { ...bought, tracker: { ...bought.tracker, tracking_code: "wrong" } },
      { ...bought, postage_label: { label_url: "http://example.test/not-secure.pdf" } }]) {
    remote = bad;
    await assert.rejects(issue(), { code: "SERVICE_UNAVAILABLE" });
  }
  assert.equal(buys, 0);
  remote = draft;
  const issued = await issue();
  assert.equal(issued.easyPostTrackerId, bought.tracker.id);
  remote = bought;
  assert.deepEqual(await issue(), issued);
  assert.equal(buys, 1);
});
