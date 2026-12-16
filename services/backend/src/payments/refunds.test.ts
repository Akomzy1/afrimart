import assert from "node:assert/strict";
import { mock, test } from "node:test";
import Stripe from "stripe";
import { StripeRefundIssuer, type RefundRequest } from "./refunds.js";

const claim: RefundRequest = {
  claimId: "claim-1", orderId: "order-1", amountCents: 500,
  payment: { stripePaymentIntentId: "pi_test", buyerChargeCents: 1000 },
};

function fixture() {
  const sdk = new Stripe("sk_test_fixture");
  const refunds: Stripe.Refund[] = [];
  mock.method(sdk.paymentIntents, "retrieve", async () => ({
    status: "succeeded", amount_received: 1000, currency: "usd", livemode: false,
  }));
  mock.method(sdk.refunds, "list", async function* () { yield* refunds; });
  const refund: Stripe.Refund = {
    id: "re_test", created: 12345, status: "succeeded", amount: 500, currency: "usd", payment_intent: "pi_test",
    metadata: { afrimart_claim_id: claim.claimId, afrimart_order_id: claim.orderId },
    object: "refund", application: null, balance_transaction: null, charge: "ch_test", customer: null,
    customer_account: null, payment_method: null, reason: null, receipt_number: null,
    source_transfer_reversal: null, transfer_reversal: null,
  };
  const create = mock.method(sdk.refunds, "create", async (params: Stripe.RefundCreateParams, options: Stripe.RequestOptions) => {
    assert.equal(options.idempotencyKey, "afrimart-claim-refund-claim-1");
    assert.deepEqual(params, { payment_intent: "pi_test", amount: 500, metadata: refund.metadata });
    refunds.push(refund);
    throw new Error("Connection lost after acceptance");
  });
  return { issuer: new StripeRefundIssuer(sdk), refunds, refund, create };
}

test("retry discovers the accepted Stripe refund even after losing the create response", async () => {
  const { issuer, create } = fixture();
  await assert.rejects(issuer.issue(claim), /Connection lost/);
  assert.equal((await issuer.issue(claim)).refundId, "re_test");
  assert.equal(create.mock.callCount(), 1);
});

test("pending and failed Stripe refunds do not produce receipts or a second create", async () => {
  const { issuer, refunds, refund, create } = fixture();
  refunds.push(refund);
  for (const status of ["pending", "failed", "canceled"] as const) {
    refund.status = status;
    await assert.rejects(issuer.issue(claim), new RegExp(status));
  }
  refund.status = "succeeded";
  assert.equal((await issuer.issue(claim)).refundId, refund.id);
  assert.equal(create.mock.callCount(), 0);
});

test("a mismatched refund, an unlinked payment or missing sandbox credentials cannot confirm a claim", async () => {
  const { issuer, refunds, refund, create } = fixture();
  refunds.push({ ...refund, amount: 400 });
  await assert.rejects(issuer.issue(claim), /differs/);
  await assert.rejects(issuer.issue({ ...claim, payment: null }), /linked Stripe payment/);
  await assert.rejects(new StripeRefundIssuer().issue(claim), /test secret key/);
  assert.equal(create.mock.callCount(), 0);
});
