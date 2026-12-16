import Stripe from "stripe";
import { assertDevOnlyAllowed } from "../runtime.js";

/**
 * The port through which money goes back to a buyer.
 *
 * QC-8 says refund first and recover afterwards, so issuing a refund is its own
 * step, separate from deciding who ends up bearing the cost. Behind an interface
 * for the same reason `CarrierGateway` is: the provider (Stripe, INT-2) is the
 * swappable part and the claim logic should not know it exists.
 *
 * Development verification scripts inject LocalRefundIssuer for their fixtures.
 * The application only issues Stripe sandbox refunds on linked payments.
 */

export interface RefundRequest {
  claimId: string;
  orderId: string;
  amountCents: number;
  payment?: { stripePaymentIntentId: string; buyerChargeCents: number } | null;
}

export interface RefundReceipt {
  refundId: string;
  amountCents: number;
  issuedAt: Date;
}

export interface RefundIssuer {
  /**
   * Must be idempotent per `claimId`: calling it again for the same claim
   * returns the same refund and pays nothing further (Stripe's idempotency key
   * is the claim id). Callers rely on this to retry safely after a crash.
   */
  issue(request: RefundRequest): Promise<RefundReceipt>;
}

export class LocalRefundIssuer implements RefundIssuer {
  async issue(request: RefundRequest): Promise<RefundReceipt> {
    // Same three production signals as the dev identity stub and the staff seed.
    assertDevOnlyAllowed();
    if (!Number.isInteger(request.amountCents) || request.amountCents <= 0) {
      throw new Error("A refund must be a positive whole number of cents.");
    }
    // Deterministic in the claim, which is what makes it idempotent.
    return { refundId: `re_local_${request.claimId}`, amountCents: request.amountCents, issuedAt: new Date() };
  }
}

export function confirmedRefund(refund: Stripe.Refund, request: RefundRequest): RefundReceipt {
  if (!request.payment || refund.payment_intent !== request.payment.stripePaymentIntentId ||
      refund.currency !== "usd" || refund.amount !== request.amountCents ||
      refund.metadata?.afrimart_claim_id !== request.claimId || refund.metadata?.afrimart_order_id !== request.orderId) {
    throw new Error("The Stripe refund differs from this claim. Review the refund in Stripe.");
  }
  if (refund.status !== "succeeded") {
    throw new Error(`Stripe reports this refund as ${refund.status ?? "unconfirmed"}.`);
  }
  return { refundId: refund.id, amountCents: refund.amount, issuedAt: new Date(refund.created * 1000) };
}

export class StripeRefundIssuer implements RefundIssuer {
  constructor(private readonly stripe?: Stripe) {}

  async issue(request: RefundRequest): Promise<RefundReceipt> {
    if (!this.stripe) throw new Error("Configure a Stripe test secret key to issue refunds.");
    const { payment, claimId, orderId, amountCents } = request;
    if (!payment || !/^pi_[a-zA-Z0-9]+$/.test(payment.stripePaymentIntentId)) {
      throw new Error("This order needs a linked Stripe payment.");
    }
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents > payment.buyerChargeCents) {
      throw new Error("The refund amount must be positive and within the buyer's charge.");
    }
    const intentId = payment.stripePaymentIntentId;
    try {
      const intent = await this.stripe.paymentIntents.retrieve(intentId);
      if (intent.livemode || intent.status !== "succeeded" || intent.currency !== "usd" ||
          intent.amount_received !== payment.buyerChargeCents) {
        throw new Error("The collected Stripe test payment does not match this order.");
      }
      // The metadata survives Stripe's idempotency-key retention window.
      // Iterate all pages so an older accepted refund can always be recovered.
      for await (const refund of this.stripe.refunds.list({ payment_intent: intentId, limit: 100 })) {
        if (refund.metadata?.afrimart_claim_id === claimId) return confirmedRefund(refund, request);
      }
      const refund = await this.stripe.refunds.create({
        payment_intent: intentId, amount: amountCents,
        metadata: { afrimart_claim_id: claimId, afrimart_order_id: orderId },
      }, { idempotencyKey: `afrimart-claim-refund-${claimId}` });
      return confirmedRefund(refund, request);
    } catch (error) {
      // Stripe authentication errors can echo part of a credential.
      if (error instanceof Stripe.errors.StripeError) {
        throw new Error(`Stripe could not confirm the refund (${error.code ?? error.type}).`);
      }
      throw error;
    }
  }
}

const key = process.env.STRIPE_SECRET_KEY;
export let refundIssuer: RefundIssuer = new StripeRefundIssuer(key?.startsWith("sk_test_")
  ? new Stripe(key, { timeout: 15000, maxNetworkRetries: 1 }) : undefined);

export function setRefundIssuer(issuer: RefundIssuer) {
  refundIssuer = issuer;
}
