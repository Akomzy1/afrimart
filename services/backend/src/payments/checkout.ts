import Stripe from "stripe";
import type { CheckoutAttempt, TemperatureClass } from "@prisma/client";
import { TRPCError } from "@trpc/server";
import { prisma } from "../db.js";
import { queueMerchantAlerts, queueOrderConfirmation } from "../notifications/pipeline.js";
import { drain } from "../notifications/outbox.js";

function checkoutStripe() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key?.startsWith("sk_test_")) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Stripe test checkout is unavailable." });
  }
  return new Stripe(key, { timeout: 15000, maxNetworkRetries: 0 });
}

type Item = {
  listingId: string; canonicalProductId: string; nameSnapshot: string; packSizeSnapshot: string;
  categorySnapshot: string; quantity: number; reservedUnits: number; unitPriceCents: number; lineTotalCents: number;
};
export type CheckoutSnapshot = {
  delivery?: {
    source: "easypost" | "estimate" | "mixed";
    destination: { street: string; city: string; state: string; zip: string };
    parcels: {
      source?: "easypost" | "estimate";
      labelInput?: {
        origin: { street: string; city: string; state: string; zip: string };
        parcel: { length: number; width: number; height: number; weight: number };
      };
      storeId: string; temperatureClass: TemperatureClass; carrier: string; service: string; cents: number; coldPackCents?: number; transitDays: number;
    }[];
  };
  shippingCents: number;
  taxCents: number;
  parcels: {
    storeId: string; temperatureClass: TemperatureClass; carrier: string; estimatedDelivery: string; items: Item[];
  }[];
  payouts: { storeId: string; grossCents: number; takeRateBps: number; fulfilmentFeeCents: number; netCents: number }[];
};

async function openSession(id: string, requestId: string, cents: number) {
  const returnUrl = new URL("/checkout", process.env.BUYER_APP_URL ?? "http://localhost:3000");
  returnUrl.searchParams.set("attempt", requestId);
  const session = await checkoutStripe().checkout.sessions.create({
    mode: "payment",
    allowed_payment_method_types: ["card"],
    client_reference_id: id,
    metadata: { afrimart_checkout_id: id },
    payment_intent_data: { metadata: { afrimart_checkout_id: id } },
    line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: cents, product_data: { name: "AfriMart order including shipping and tax" } } }],
    success_url: returnUrl.href,
    cancel_url: returnUrl.href,
    expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
  }, { idempotencyKey: id });
  if (session.livemode || !session.url) throw new Error("Stripe did not return a test checkout URL.");
  return { id: session.id, url: session.url };
}

export const checkoutProvider = { openSession };

// Called with a session retrieved from Stripe or delivered in a signed webhook.
export async function settleSession(session: Pick<Stripe.Checkout.Session, "id" | "metadata" | "client_reference_id" | "livemode" | "status" | "payment_status" | "payment_intent" | "mode" | "currency" | "amount_total">) {
  const id = session.metadata?.afrimart_checkout_id;
  if (!id || session.livemode) return;
  const paid = session.status === "complete" && session.payment_status === "paid";
  if (!paid && session.status !== "expired") return;
  const intentId = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
  const created = await prisma.$transaction(async tx => {
    const [attempt] = await tx.$queryRaw<CheckoutAttempt[]>`SELECT * FROM "CheckoutAttempt" WHERE "id" = ${id} FOR UPDATE`;
    if (!attempt) return false;
    if (attempt.sessionId !== session.id || session.client_reference_id !== id ||
        session.mode !== "payment" || session.currency !== "usd" || session.amount_total !== attempt.totalCents) {
      throw new Error("Checkout session does not match the reserved basket.");
    }
    if (attempt.status !== "open") return false;
    const snapshot = attempt.snapshot as unknown as CheckoutSnapshot;
    if (!paid) {
      const reserved = snapshot.parcels.flatMap(p => p.items).filter(i => i.reservedUnits > 0);
      for (const item of reserved.sort((a, b) => a.listingId.localeCompare(b.listingId))) {
        await tx.listing.update({ where: { id: item.listingId }, data: { unitsAvailable: { increment: item.reservedUnits } } });
      }
      await tx.checkoutAttempt.update({ where: { id }, data: { status: "expired" } });
      return false;
    }
    if (!intentId) throw new Error("Paid session has no PaymentIntent.");
    await tx.order.create({ data: {
      id, buyerId: attempt.buyerId, totalCents: attempt.totalCents,
      shippingCents: snapshot.shippingCents, taxCents: snapshot.taxCents,
      shipments: { create: snapshot.parcels.map(({ items, ...parcel }) => ({ ...parcel, items: { create: items } })) },
      payment: { create: { buyerChargeCents: attempt.totalCents, stripePaymentIntentId: intentId, status: "succeeded" } },
    } });
    await tx.payout.createMany({ data: snapshot.payouts.map(p => ({ ...p, orderId: id })) });
    await queueOrderConfirmation(tx, id);
    await queueMerchantAlerts(tx, id);
    await tx.checkoutAttempt.update({ where: { id }, data: { orderId: id, status: "paid" } });
    return true;
  }, { timeout: 20000 });
  if (created) await drain(100, undefined, id);
}

export async function checkoutResult(attempt: CheckoutAttempt) {
  if (attempt.status !== "open") return { status: attempt.status, orderId: attempt.orderId, url: null };
  const session = await checkoutStripe().checkout.sessions.retrieve(attempt.sessionId);
  await settleSession(session);
  const current = await prisma.checkoutAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
  return { status: current.status, orderId: current.orderId, url: current.status === "open" ? session.url : null };
}
