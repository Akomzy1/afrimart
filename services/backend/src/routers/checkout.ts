import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { TRPCError } from "@trpc/server";
import { prisma } from "../db.js";
import { buyerProcedure, publicProcedure, router } from "../trpc.js";
import { LocalCarrierGateway } from "../shipping/carrier.js";
import { checkoutCarrier, EasyPostRates } from "../shipping/easypost.js";
import { route } from "../routing/engine.js";
import { priceOrder } from "../routing/pricing.js";
import { splitPayment } from "../payments/split.js";
import { checkoutResult, checkoutProvider, type CheckoutSnapshot } from "../payments/checkout.js";
import { visibleListings } from "../quality/categoryAccess.js";
import type { BasketLine, CandidateListing, RoutingPlan } from "../routing/types.js";

/**
 * PRD 6.5 / 6.7 / 6.8 — the checkout surface over the routing engine.
 *
 * `quote` is pure: it routes, prices and discloses without writing anything, so
 * the cart and checkout screens can call it on every change. `place` runs the
 * same routing and then persists the result. Both go through the same engine —
 * the quote a buyer approves is the plan that gets shipped.
 */

function parcelSource(carrier: LocalCarrierGateway, storeId: string) {
  return carrier instanceof EasyPostRates && !carrier.usesEstimate(storeId) ? "easypost" as const : "estimate" as const;
}

function deliveryQuote(plan: RoutingPlan, carrier: LocalCarrierGateway) {
  const sources = new Set(plan.parcels.map(p => parcelSource(carrier, p.storeId)));
  const source = sources.size > 1 ? "mixed" as const : sources.has("easypost") ? "easypost" as const : "estimate" as const;
  const parcels = plan.parcels.map(p => ({
    ...(source === "mixed" ? { source: parcelSource(carrier, p.storeId) } : {}),
    storeId: p.storeId, temperatureClass: p.temperatureClass, carrier: p.carrier,
    service: p.service, cents: p.carrierCostCents, transitDays: p.transitDays,
  })).sort((a, b) => a.storeId.localeCompare(b.storeId) || a.temperatureClass.localeCompare(b.temperatureClass));
  const key = createHash("sha256").update(JSON.stringify({ source, parcels })).digest("hex");
  // Persist the packed size and origin for fulfilment, never expose them to the buyer.
  const saved = parcels.map(p => {
    const group = plan.parcels.find(g => g.storeId === p.storeId && g.temperatureClass === p.temperatureClass)!;
    if (!(carrier instanceof EasyPostRates) || carrier.usesEstimate(p.storeId)) return { ...p, coldPackCents: group.coldPackCostCents };
    const origin = carrier.originFor(p.storeId)!;
    const { lengthIn: length, widthIn: width, heightIn: height } = group.dimensions;
    return { ...p, coldPackCents: group.coldPackCostCents, labelInput: { origin, parcel: { length, width, height, weight: group.weightOz } } };
  });
  return { source, parcels: saved, key };
}

const basketInput = z.object({
  items: z.array(z.object({ listingId: z.string(), quantity: z.number().int().positive() })).min(1),
  destination: z.object({
    street: z.string(),
    city: z.string(),
    state: z.string(),
    zip: z.string(),
  }),
});
type BasketInput = z.infer<typeof basketInput>;

/**
 * The buyer picked specific listings, but routing works in canonical terms so
 * it is free to move a line to a different store (CART-2). We keep the
 * requested quantity and the canonical identity, and discard the store choice.
 */
async function resolveBasket(input: BasketInput) {
  // visibility-exempt: this only maps a cart line to its canonical product. A
  // hidden listing therefore still resolves, and the line is then routed from
  // whichever visible seller stocks that product (or reported unavailable) by
  // the pool below, which is filtered.
  const requested = await prisma.listing.findMany({
    where: { id: { in: input.items.map((i) => i.listingId) } },
    select: { id: true, canonicalProductId: true },
  });
  if (requested.length !== input.items.length) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "One or more listings no longer exist." });
  }

  const byListingId = new Map(requested.map((l) => [l.id, l.canonicalProductId]));

  // Merge duplicate lines for the same canonical product.
  const quantities = new Map<string, number>();
  for (const item of input.items) {
    const cp = byListingId.get(item.listingId)!;
    quantities.set(cp, (quantities.get(cp) ?? 0) + item.quantity);
  }
  const lines: BasketLine[] = [...quantities].map(([canonicalProductId, quantity]) => ({
    canonicalProductId,
    quantity,
  }));

  // CART-2 needs every store's offer for these products, not just the chosen ones.
  // QC-1 — hidden listings are not offered to routing at all, so a basket can
  // never be filled from a listing a buyer could not see. If another seller
  // stocks the same product, the line routes there instead.
  const rows = await prisma.listing.findMany({
    where: await visibleListings(prisma, { canonicalProductId: { in: lines.map((l) => l.canonicalProductId) } }, "routing"),
    include: { store: { include: { hubMetro: true } } },
  });

  // Only onboarding is filtered here. Seller eligibility (SEL-2/SEL-4) is
  // deliberately left to the routing engine, so the rule holds for every caller
  // rather than depending on each query remembering to apply it.
  const pool: CandidateListing[] = rows
    .filter((r) => r.store.onboardingStatus === "live")
    .map((r) => ({
      listingId: r.id,
      storeId: r.storeId,
      storeName: r.store.name,
      metro: r.store.hubMetro.name,
      canonicalProductId: r.canonicalProductId,
      priceCents: r.priceCents,
      stockStatus: r.stockStatus,
      batchQuantityCap: r.batchQuantityCap,
      unitsAvailable: r.unitsAvailable,
      temperatureClass: r.temperatureClass,
      shippingWeightOz: r.shippingWeightOz,
      lengthIn: r.lengthIn,
      widthIn: r.widthIn,
      heightIn: r.heightIn,
      sellerType: r.store.sellerType,
      verificationStatus: r.store.verificationStatus,
    }));

  return { lines, pool };
}

export const checkoutRouter = router({
  /** FUL-4 — validate before quoting, so a bad address fails early and cheaply. */
  validateAddress: publicProcedure
    .input(z.object({ street: z.string(), city: z.string(), state: z.string(), zip: z.string() }))
    .mutation(({ input }) => new LocalCarrierGateway().validateAddress(input)),

  /**
   * CART-2/3/5/6/8 — route the basket and return what the buyer should see:
   * one shipping figure, a parcel count, and a date per parcel.
   */
  quote: publicProcedure.input(basketInput.extend({ estimateOnly: z.boolean().optional() })).mutation(async ({ input }) => {
    const { lines, pool } = await resolveBasket(input);
    const carrier = checkoutCarrier(input.destination, input.estimateOnly);
    const plan = await route(lines, pool, carrier, { toZip: input.destination.zip });
    const delivery = deliveryQuote(plan, carrier);
    const pricing = priceOrder(plan, input.destination.state);

    // The cart screen renders items grouped under their parcel, so the quote
    // carries the routed assignment with enough product detail to draw a line
    // item. Names are joined here rather than in the pricing module, which
    // stays pure and display-agnostic.
    const productIds = plan.assignment.map((a) => a.canonicalProductId);
    const products = await prisma.canonicalProduct.findMany({
      where: { id: { in: productIds } },
      select: { id: true, canonicalName: true, shortDescription: true, packSize: true, category: true },
    });
    const byId = new Map(products.map((p) => [p.id, p]));

    const stores = await prisma.store.findMany({
      where: { id: { in: plan.parcels.map((p) => p.storeId) } },
      select: { id: true, verificationStatus: true },
    });
    const verifiedById = new Map(stores.map((s) => [s.id, s.verificationStatus === "verified"]));

    const parcels = plan.parcels.map((p, index) => ({
      ...pricing.parcels[index],
      storeId: p.storeId,
      shippingSource: parcelSource(carrier, p.storeId),
      transitDays: p.transitDays,
      carrier: p.carrier,
      service: p.service,
      lines: p.lines.map((l) => {
        const product = byId.get(l.canonicalProductId);
        return {
          listingId: l.listing.listingId,
          canonicalProductId: l.canonicalProductId,
          name: product?.canonicalName ?? "",
          altNames: product ? `${product.canonicalName} — ${product.shortDescription}` : "",
          category: product?.category ?? "",
          unitLabel: product?.packSize ?? "",
          sellerName: l.listing.storeName,
          sellerVerified: verifiedById.get(l.listing.storeId) ?? false,
          priceCents: l.listing.priceCents,
          quantity: l.quantity,
          lineTotalCents: l.lineTotalCents,
        };
      }),
    }));

    return {
      pricing,
      shippingQuoteKey: delivery.key,
      shippingSource: delivery.source,
      parcels,
      singleStore: plan.singleStore,
      storeCount: plan.storeCount,
      unfulfillable: plan.unfulfillable,
      blockedByVerification: plan.blockedByVerification,
      /** Ops-facing, not for display: see RoutingPlan.singleStorePremiumCents. */
      singleStorePremiumCents: plan.singleStorePremiumCents,
    };
  }),

  resume: buyerProcedure.input(z.object({ requestId: z.string().uuid() })).mutation(async ({ input, ctx }) => {
    const attempt = await prisma.checkoutAttempt.findUnique({
      where: { buyerId_requestId: { buyerId: ctx.buyerId, requestId: input.requestId } },
    });
    if (!attempt) throw new TRPCError({ code: "NOT_FOUND", message: "Checkout could not be found." });
    const result = await checkoutResult(attempt);
    const receipt = result.orderId ? await prisma.order.findUniqueOrThrow({
      where: { id: result.orderId, buyerId: ctx.buyerId },
      select: { totalCents: true, shipments: { select: { id: true, estimatedDelivery: true, store: { select: { name: true } } } } },
    }) : null;
    return { ...result, receipt };
  }),

  place: buyerProcedure
    .input(basketInput.extend({ requestId: z.string().uuid(), expectedTotalCents: z.number().int().positive(),
      shippingQuoteKey: z.string().length(64).optional() }))
    .mutation(async ({ input, ctx }) => {
      const buyerId = ctx.buyerId;
      const { requestId } = input;
      const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex");
      const findAttempt = (db: Prisma.TransactionClient) => db.checkoutAttempt.findUnique({
        where: { buyerId_requestId: { buyerId, requestId } },
      });
      function checkFingerprint(attempt: { fingerprint: string }) {
        if (attempt.fingerprint !== fingerprint) throw new TRPCError({ code: "CONFLICT", message: "Your basket changed. Start a new checkout." });
      }
      const existing = await findAttempt(prisma);
      if (existing) {
        checkFingerprint(existing);
        return checkoutResult(existing);
      }
      const { lines, pool } = await resolveBasket(input);
      const carrier = checkoutCarrier(input.destination);
      const plan = await route(lines, pool, carrier, { toZip: input.destination.zip });

      if (plan.unfulfillable.length || plan.blockedByVerification.length) {
        // A concurrent submission may have just reserved the last unit for this buyer.
        const reserved = await findAttempt(prisma);
        if (reserved) {
          checkFingerprint(reserved);
          return checkoutResult(reserved);
        }
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Some items are no longer available from any store.",
        });
      }

      const pricing = priceOrder(plan, input.destination.state);
      const delivery = deliveryQuote(plan, carrier);
      if ((input.shippingQuoteKey || delivery.source !== "estimate") && input.shippingQuoteKey !== delivery.key) {
        throw new TRPCError({ code: "CONFLICT", message: "Your delivery quote changed. Review the carrier, service and price before paying." });
      }
      if (pricing.totalCents !== input.expectedTotalCents) {
        throw new TRPCError({ code: "CONFLICT", message: "Your total changed. Review the updated quote and try again." });
      }
      const split = splitPayment(plan, pricing.totalCents, pricing.taxCents, pricing.shippingCents + pricing.coldPackCents);

      // Snapshot data for the parcel contents: a placed order must keep the
      // name and price it was placed at, not follow the listing afterwards.
      const snapshots = await prisma.canonicalProduct.findMany({
        where: { id: { in: plan.assignment.map((a) => a.canonicalProductId) } },
        select: { id: true, canonicalName: true, packSize: true, category: true },
      });
      const snapshotById = new Map(snapshots.map((s) => [s.id, s]));

      const result = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${buyerId + requestId}, 0))`;
        const previous = await findAttempt(tx);
        if (previous) {
          checkFingerprint(previous);
          return { attempt: previous, url: null };
        }
        // A seller can change availability after routing. Serialize that change
        // with the final order write so an active pause also covers stale carts.
        const ids = [...new Set(plan.assignment.map(a => a.listing.listingId))];
        const available = await tx.$queryRaw<{ id: string; unitsAvailable: number | null }[]>`
          SELECT "id", "unitsAvailable" FROM "Listing" WHERE "id" IN (${Prisma.join(ids)})
          AND "stockStatus" <> 'out_of_stock' AND ("pausedUntil" IS NULL OR "pausedUntil" <= CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
          ORDER BY "id" FOR UPDATE
        `;
        if (available.length !== ids.length) throw new TRPCError({ code: "CONFLICT", message: "Availability changed. Refresh your basket and try again." });
        const balances = new Map(available.map(row => [row.id, row.unitsAvailable]));
        for (const line of plan.assignment) {
          const listingId = line.listing.listingId;
          const balance = balances.get(listingId);
          if (balance == null) continue;
          if (balance < line.quantity) throw new TRPCError({ code: "CONFLICT", message: "There are fewer units available. Refresh your basket." });
          await tx.listing.update({ where: { id: listingId }, data: { unitsAvailable: { decrement: line.quantity } } });
        }
        const snapshot: CheckoutSnapshot = {
          delivery: { source: delivery.source, destination: input.destination, parcels: delivery.parcels },
          shippingCents: pricing.shippingCents, taxCents: pricing.taxCents,
          parcels: plan.parcels.map(p => ({
            storeId: p.storeId, temperatureClass: p.temperatureClass, carrier: p.carrier,
            estimatedDelivery: p.estimatedDelivery.toISOString(),
            items: p.lines.map(l => {
              const snap = snapshotById.get(l.canonicalProductId)!;
              return {
                listingId: l.listing.listingId, canonicalProductId: l.canonicalProductId,
                nameSnapshot: snap.canonicalName, packSizeSnapshot: snap.packSize, categorySnapshot: snap.category,
                quantity: l.quantity, reservedUnits: balances.get(l.listing.listingId) == null ? 0 : l.quantity,
                unitPriceCents: l.listing.priceCents, lineTotalCents: l.lineTotalCents,
              };
            }),
          })),
          payouts: split.stores.map(({ storeId, grossCents, takeRateBps, fulfilmentFeeCents, netCents }) =>
            ({ storeId, grossCents, takeRateBps, fulfilmentFeeCents, netCents })),
        };
        // Only return a payment link after its reservation has committed.
        const id = randomUUID();
        const session = await checkoutProvider.openSession(id, requestId, pricing.totalCents);
        const attempt = await tx.checkoutAttempt.create({
          data: { id, buyerId, requestId, fingerprint, sessionId: session.id, totalCents: pricing.totalCents, snapshot },
        });
        return { attempt, url: session.url };
      }, { timeout: 27000 });
      return result.url ? { status: "open", orderId: null, url: result.url } : checkoutResult(result.attempt);
    }),
});
