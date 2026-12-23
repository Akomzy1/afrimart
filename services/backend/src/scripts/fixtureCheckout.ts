import { randomUUID } from "node:crypto";
import { prisma } from "../db.js";
import { checkoutProvider, settleSession } from "../payments/checkout.js";
import { callerFor } from "./callers.js";

// Only imported by database verifiers. The HTTP server always uses Stripe.
checkoutProvider.openSession = async () => ({ id: "cs_fixture_" + randomUUID(), url: "https://example.test/checkout" });

export async function fixtureCheckout(buyerId: string, basket: {
  items: { listingId: string; quantity: number }[];
  destination: { street: string; city: string; state: string; zip: string };
}) {
  const buyer = callerFor({ identity: "buyer:" + buyerId }).checkout;
  const quote = await buyer.quote(basket);
  const requestId = randomUUID();
  await buyer.place({ ...basket, requestId, expectedTotalCents: quote.pricing.totalCents, shippingQuoteKey: quote.shippingQuoteKey });
  const attempt = await prisma.checkoutAttempt.findUniqueOrThrow({ where: { buyerId_requestId: { buyerId, requestId } } });
  await settleSession({ id: attempt.sessionId, metadata: { afrimart_checkout_id: attempt.id }, client_reference_id: attempt.id,
    livemode: false, status: "complete", payment_status: "paid", payment_intent: "pi_fixture_" + attempt.id,
    mode: "payment", currency: "usd", amount_total: attempt.totalCents });
  return { orderId: attempt.id };
}
