import { settleSession } from "./checkout.js";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import Stripe from "stripe";
import { confirmRefundEvent } from "../quality/claimService.js";
import { prisma } from "../db.js";

export async function stripeRefundWebhook(app: FastifyInstance, opts: { stripe?: Stripe; signingSecret?: string }) {
  const stripe = opts.stripe ?? (process.env.STRIPE_SECRET_KEY
    ? new Stripe(process.env.STRIPE_SECRET_KEY, { timeout: 5000, maxNetworkRetries: 0 }) : undefined);
  const secret = opts.signingSecret ?? process.env.STRIPE_WEBHOOK_SECRET;
  // Signature verification needs the exact bytes. This parser is scoped to this plugin.
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
  app.post<{ Body: Buffer }>("/webhooks/stripe/refunds", { bodyLimit: 1024 * 1024 }, async (req, reply) => {
    if (!stripe || !secret) return reply.code(503).send();
    const signature = req.headers["stripe-signature"];
    if (typeof signature !== "string") return reply.code(400).send();
    let event: Stripe.Event;
    try {
      event = stripe.webhooks.constructEvent(req.body, signature, secret);
    } catch {
      return reply.code(400).send();
    }
    // Buyer payments belong to the platform. Connected-account refunds concern a different balance.
    if (event.account) return reply.code(204).send();
    if (event.type === "checkout.session.completed" || event.type === "checkout.session.expired") {
      await settleSession(event.data.object);
      return reply.code(204).send();
    }
    let chargeId: string;
    let intentId: string | null;
    if (event.type === "charge.refunded") {
      const charge = event.data.object;
      chargeId = charge.id;
      intentId = typeof charge.payment_intent === "string" ? charge.payment_intent : null;
    } else if (event.type === "refund.created" || event.type === "refund.updated" || event.type === "refund.failed") {
      const refund = event.data.object;
      if (typeof refund.charge !== "string") return reply.code(204).send();
      chargeId = refund.charge;
      intentId = typeof refund.payment_intent === "string" ? refund.payment_intent : null;
    } else {
      return reply.code(204).send();
    }
    if (!intentId) return reply.code(204).send();

    // Treat each delivery as a request for current provider state. An old event
    // can arrive last and a failed refund can legitimately reduce the total.
    const token = randomUUID();
    const payment = await prisma.payment.findUnique({ where: { stripePaymentIntentId: intentId } });
    if (!payment) return reply.code(503).send(); // Retry if the checkout transaction has not committed.
    await prisma.payment.update({ where: { id: payment.id, stripePaymentIntentId: intentId }, data: { refundSyncToken: token } });
    try {
      const charge = await stripe.charges.retrieve(chargeId);
      if (charge.id !== chargeId || charge.payment_intent !== intentId || charge.livemode !== event.livemode ||
          !charge.paid || !charge.captured || charge.currency !== "usd" || charge.amount_captured !== payment.buyerChargeCents ||
          !Number.isSafeInteger(charge.amount_refunded) || charge.amount_refunded < 0 || charge.amount_refunded > charge.amount_captured) {
        req.log.warn({ eventId: event.id, paymentId: payment.id }, "Stripe charge does not match the payment");
        return reply.code(503).send();
      }
      const cents = charge.amount_refunded;
      const status = cents === 0 ? "succeeded" : cents === charge.amount_captured ? "refunded" : "partially_refunded";
      // A slower response cannot replace a later refresh. A failed refresh
      // leaves the hold in place until Stripe retries and a valid read commits.
      const updated = await prisma.payment.updateMany({
        where: { id: payment.id, refundSyncToken: token, stripePaymentIntentId: intentId, buyerChargeCents: charge.amount_captured },
        data: { providerRefundedCents: cents, refundSyncToken: null, status },
      });
      if (!updated.count && await prisma.payment.count({ where: { id: payment.id, refundSyncToken: token } })) {
        return reply.code(503).send();
      }
      if (!event.livemode && (event.type === "refund.created" || event.type === "refund.updated")) {
        const refund = event.data.object;
        const claimId = refund.metadata?.afrimart_claim_id;
        if (claimId && refund.metadata?.afrimart_order_id === payment.orderId) {
          await confirmRefundEvent(stripe, refund.id, claimId, payment.orderId, payment);
        }
      }
    } catch {
      req.log.warn({ eventId: event.id, paymentId: payment.id }, "Stripe refund refresh needs a retry");
      return reply.code(503).send();
    }
    return reply.code(204).send();
  });
}
