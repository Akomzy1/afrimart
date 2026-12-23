import { test } from "node:test";
import assert from "node:assert/strict";
import { allocate, parcelAmounts } from "./unfulfilled.js";
import { deriveOrderStatus } from "../notifications/state.js";
import { payoutAvailability } from "../payments/payout.js";

const parcels = [
  { id: "a", storeId: "one", temperatureClass: "ambient", items: [{ lineTotalCents: 2500 }] },
  { id: "b", storeId: "two", temperatureClass: "ambient", items: [{ lineTotalCents: 1500 }] },
];

test("a decline includes exactly the declined goods, freight and tax share", () => {
  const rates = parcels.map(p => ({ ...p, cents: 801 }));
  assert.deepEqual(parcelAmounts(parcels, 5952, 1602, 350, rates), [3507, 2445]);
  assert.deepEqual(parcelAmounts(parcels, 5952, 1602, 350, rates.reverse()), [3507, 2445]);
});

test("two temperatures at the same store keep separate freight and cold packaging", () => {
  const mixed = [parcels[0]!, { ...parcels[1]!, storeId: "one", temperatureClass: "chilled" }];
  const rates = [{ ...mixed[1]!, cents: 900, coldPackCents: 400 }, { ...mixed[0]!, cents: 600 }];
  assert.deepEqual(parcelAmounts(mixed, 5900, 1500, 0, rates), [3100, 2800]);
  assert.deepEqual(parcelAmounts(mixed, 5900, 1500, 0), [3438, 2462]);
  assert.throws(() => parcelAmounts(mixed, 3500, 1500, 0));
});

test("rounding preserves every cent of a split refund and an unpaid seller share", () => {
  for (let cents = 1; cents <= 1000; cents++) {
    const shares = allocate(cents, [150, 150, 150, 1]);
    assert(shares.every(n => n >= 0));
    assert.equal(shares.reduce((a, b) => a + b, 0), cents);
  }
});

test("only active parcels count toward delivery and an all-declined basket is cancelled", () => {
  assert.equal(deriveOrderStatus(["declined", "pending"], "placed"), "placed");
  assert.equal(deriveOrderStatus(["declined", "in_transit"], "placed"), "shipped");
  assert.equal(deriveOrderStatus(["delivered", "declined"], "shipped"), "delivered");
  assert.equal(deriveOrderStatus(["declined", "declined"], "placed"), "cancelled");
  assert.equal(deriveOrderStatus(["declined", "delivered"], "cancelled"), "cancelled");
});

test("even established sellers cannot release a declined-only payout", () => {
  const declined = { payoutId: "p", orderStatus: "shipped", paymentStatus: "partially_refunded",
    refundReview: false, providerRefundedCents: 400, issuedClaimCents: 400, refundSyncPending: false,
    declined: true, deliveredAt: null };
  const record = { cleanDeliveredOrders: 10000, disputedOrders: 0 };
  assert(payoutAvailability(null, record, [declined], new Date()).blocked);
  const delivered = { ...declined, declined: false, deliveredAt: new Date(0) };
  assert(!payoutAvailability(null, undefined, [declined, delivered], new Date()).blocked);
  for (const group of [[{ ...declined, refundReview: true }, delivered], [delivered, { ...declined, refundReview: true }]]) {
    assert(payoutAvailability(null, undefined, group, new Date()).blocked);
  }
});
