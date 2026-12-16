import Stripe from "stripe";
import { TRPCError } from "@trpc/server";

// This rollout only supports sandbox transfers. Missing or live credentials
// must never turn a financial release into a successful local-only entry.
const key = process.env.STRIPE_SECRET_KEY;
export let payoutStripe = key?.startsWith("sk_test_")
  ? new Stripe(key, { timeout: 10000, maxNetworkRetries: 0 })
  : undefined;

export function setPayoutStripe(client: Stripe) {
  payoutStripe = client;
}

export function requirePayoutStripe() {
  if (!payoutStripe) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Configure a Stripe test secret key to release seller payouts." });
  return payoutStripe;
}

export interface SellerTransfer {
  payoutId: string;
  destination: string;
  cents: number;
  requestKey: string;
}

export async function findSellerTransfer(stripe: Stripe, request: SellerTransfer) {
  const result = await stripe.transfers.list({ transfer_group: request.payoutId, limit: 2 });
  if (result.has_more || result.data.length > 1) {
    throw new TRPCError({ code: "CONFLICT", message: "Multiple Stripe transfers reference this payout. Review them in Stripe." });
  }
  return result.data[0];
}

export function createSellerTransfer(stripe: Stripe, request: SellerTransfer) {
  return stripe.transfers.create({
    amount: request.cents, currency: "usd", destination: request.destination,
    transfer_group: request.payoutId, metadata: { afrimart_payout_id: request.payoutId },
  }, { idempotencyKey: request.requestKey });
}

export function confirmSellerTransfer(transfer: Stripe.Transfer, request: SellerTransfer) {
  if (transfer.livemode || transfer.reversed || transfer.amount_reversed !== 0 ||
      transfer.amount !== request.cents || transfer.currency !== "usd" || transfer.destination !== request.destination ||
      transfer.transfer_group !== request.payoutId || transfer.metadata.afrimart_payout_id !== request.payoutId) {
    throw new TRPCError({ code: "CONFLICT", message: "The Stripe transfer differs from the prepared payout. Review it in Stripe." });
  }
  return transfer.id;
}
