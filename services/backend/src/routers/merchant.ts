import { requestSignInCode, consumeSignInCode } from "../auth/signInCodes.js";
import { createHash } from "node:crypto";
import { isDevelopment } from "../runtime.js";
import { issueLabel, prepareLabel, requirePaidParcel } from "../shipping/easyPostLabels.js";
import { testLabelPdf } from "../shipping/testLabel.js";
import { LocalCarrierGateway } from "../shipping/carrier.js";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { prisma } from "../db.js";
import { merchantProcedure, router } from "../trpc.js";
import { PERMIT_STATEMENT_VERSION } from "../config.js";
import { sellerCategoryNotices, visibleListings } from "../quality/categoryAccess.js";
import { PhotoRejected, decodeUpload, sanitizePhoto } from "../storage/photos.js";
import { assertCanKeepDocuments, photoStore } from "../storage/store.js";
import { signedPhotoUrl } from "../storage/access.js";
import { ensureLicenceExpiryNotice, licenceCounts, licenceState } from "../quality/licence.js";
import { DashboardUnavailable, payoutDashboard } from "../payments/dashboard.js";
import { payoutSetupLink, payoutSetupStatus } from "../payments/connect.js";
import { CONTROLLED_CATEGORY_LABEL, isHomeTier, permitStatement } from "../quality/listingStandards.js";

import { requestRefundReview } from "../quality/unfulfilled.js";
import { queueOrderEmails } from "../notifications/orderEmails.js";
import { deriveOrderStatus } from "../notifications/state.js";
import { deliveryInput, matchDelivery, receiveDelivery, releaseReservations } from "../catalogue/delivery.js";
import { readDelivery } from "../catalogue/providers.js";
import { deviceInput, vapidConfig } from "../notifications/webPush.js";

const CONTROLLED = ["meat", "poultry", "fish", "dairy"] as const;

/**
 * PRD 6.2 — the merchant app's order surface (MCH-2 accept, MCH-4 fulfil).
 *
 * A store works in *shipments*, not orders. An order can span stores, and a
 * store must only ever see its own parcel: its own lines, its own label, its
 * own temperature stream. Keying this router on Shipment rather than Order is
 * what enforces that — there is no query here that can return another store's
 * items, because the relation does not lead there.
 *
 * Which store is asking comes from the signed-in session on the request
 * (`ctx.storeId`, resolved in trpc.ts from the texted-code sign-in), never from
 * input: no procedure here accepts a store id.
 */

function minutesAgo(from: Date): string {
  const mins = Math.max(0, Math.round((Date.now() - from.getTime()) / 60000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

function merchantStatus(status: string): "new" | "packing" | "ready" | "declined" {
  if (status === "declined") return "declined";
  if (status === "pending") return "new";
  if (status === "label_created") return "packing";
  return "ready";
}

function listingPhoto(listing: { productPhotoUrl: string | null; updatedAt: Date }) {
  const url = listing.productPhotoUrl?.startsWith("/photos/product/") && signedPhotoUrl(listing.productPhotoUrl);
  return url ? `${url}&v=${listing.updatedAt.getTime()}` : null;
}

/**
 * A document photo the seller sent in support of an application (a kitchen
 * licence, a business registration). It is what the reviewer reads, so it is
 * kept as the application's evidence; the same metadata-stripping store as the
 * packing and claim photos holds it.
 */
async function storeDocument(photo: string): Promise<string> {
  try {
    // Not from real sellers until documents have durable, private storage.
    assertCanKeepDocuments();
    return await photoStore.put("document", decodeUpload(photo));
  } catch (e) {
    if (e instanceof PhotoRejected) throw new TRPCError({ code: "BAD_REQUEST", message: e.message });
    throw e;
  }
}

export const merchantRouter = router({
  pushSettings: merchantProcedure.query(async ({ ctx }) => {
    const key = vapidConfig()?.publicKey ?? null;
    const device = await prisma.merchantPushDevice.findUnique({ where: { sessionId: ctx.sessions.store!.sessionId },
      select: { endpoint: true, applicationKey: true } });
    return { publicKey: key, deviceHash: device && device.applicationKey === key
      ? createHash("sha256").update(device.endpoint).digest("hex") : null };
  }),

  registerPush: merchantProcedure.input(deviceInput).mutation(async ({ ctx, input }) => {
    if (input.applicationKey !== vapidConfig()?.publicKey) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Refresh to get the current push key." });
    const sessionId = ctx.sessions.store!.sessionId;
    try {
      await prisma.merchantPushDevice.upsert({ where: { sessionId }, create: { sessionId, ...input }, update: input });
    } catch (error) {
      if ((error as {code?: string}).code === "P2002") throw new TRPCError({ code: "CONFLICT", message: "Reconnect this device with a fresh subscription." });
      throw error;
    }
    return { registered: true };
  }),

  disablePush: merchantProcedure.mutation(async ({ ctx }) => {
    await prisma.merchantPushDevice.deleteMany({ where: { sessionId: ctx.sessions.store!.sessionId } });
    return { registered: false };
  }),
  /** The signed-in shop, for the app's header. UNAUTHORIZED is how the app learns it has to ask for a code. */
  me: merchantProcedure.query(async ({ ctx }) => {
    const store = await prisma.store.findUniqueOrThrow({ where: { id: ctx.storeId }, include: { hubMetro: true, filmSession: { select: { finishedAt: true } } } });
    return { name: store.name, ownerName: store.ownerName, metro: `${store.hubMetro.name}, ${store.hubMetro.state}`,
      hasShelfReview: Boolean(store.ownerPhoneVerifiedAt && store.onboardingRail === "film" && store.filmSession?.finishedAt && !["suspended","delisted"].includes(store.onboardingStatus)),
      canFilmShelves: Boolean(store.ownerPhoneVerifiedAt && store.onboardingProfileAt && store.onboardingStatus === "filming" && store.onboardingRail === "film"),
      needsOnboarding: ["pending", "filming"].includes(store.onboardingStatus) && (!store.onboardingProfileAt || !store.onboardingRail) };
  }),

  /** MCH-2 — this store's inbox: one card per shipment it has to fulfil. */
  inbox: merchantProcedure.query(async ({ ctx }) => {
    const shipments = await prisma.shipment.findMany({
      where: { storeId: ctx.storeId, status: { not: "delivered" }, order: { status: { not: "cancelled" } } },
      include: {
        pickup: true,
        items: { orderBy: { id: "asc" }, include: { listing: { select: { storeId: true, productPhotoUrl: true, updatedAt: true } } } },
        order: { include: { buyer: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    return shipments.map((s) => ({
      // The merchant's handle on the job is the shipment, but buyers and
      // support talk in order numbers, so show the order and keep both.
      shipmentId: s.id,
      orderRef: `#${s.orderId.slice(-4).toUpperCase()}`,
      buyer: s.order.buyer.email.split("@")[0],
      ago: minutesAgo(s.createdAt),
      status: merchantStatus(s.status),
      pickup: s.pickup && { state: s.pickup.state, windowStart: s.pickup.windowStart, windowEnd: s.pickup.windowEnd },
      declineReason: s.declineReason,
      temperatureClass: s.temperatureClass,
      /** QC-2 — null until the box has been photographed. A short-lived signed link: this store packed it. */
      packingPhotoUrl: signedPhotoUrl(s.packingPhotoUrl),
      carrier: s.carrier,
      estimatedDelivery: s.estimatedDelivery,
      /** This parcel's value only — not the buyer's order total. */
      valueCents: s.items.reduce((sum, i) => sum + i.lineTotalCents, 0),
      items: s.items.map((i) => ({
        id: i.id,
        productPhoto: i.listing.storeId === ctx.storeId ? listingPhoto(i.listing) : null,
        name: i.nameSnapshot,
        packSize: i.packSizeSnapshot,
        category: i.categorySnapshot,
        qty: i.quantity,
      })),
    }));
  }),

  shippingLabel: merchantProcedure
    .input(z.object({ shipmentId: z.string(), paper: z.enum(["4x6", "letter"]) }))
    .query(async ({ ctx, input }) => {
      const parcel = await prisma.shipment.findFirst({
        where: { id: input.shipmentId, storeId: ctx.storeId },
        select: { id: true, orderId: true, status: true, labelUrl: true, easyPostShipmentId: true, order: { select: { status: true } } },
      });
      if (!parcel) throw new TRPCError({ code: "NOT_FOUND", message: "That order is no longer available." });
      if (parcel.status === "pending" || parcel.status === "declined" || parcel.order.status === "cancelled") {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "No label is available for this parcel." });
      }
      if (parcel.labelUrl) {
        const url = URL.canParse(parcel.labelUrl) ? new URL(parcel.labelUrl) : null;
        if (url?.protocol === "https:" && !url.username && !url.password) return { kind: "issued" as const, url: url.href, sandbox: Boolean(parcel.easyPostShipmentId) };
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "The saved carrier label could not be opened." });
      }
      if (parcel.easyPostShipmentId || !isDevelopment()) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "The carrier label is not available yet." });
      return { kind: "test" as const, pdf: (await testLabelPdf(parcel, input.paper)).toString("base64") };
    }),

  /** Accept a parcel once and preserve any carrier tracking number. */
  accept: merchantProcedure
    .input(z.object({ shipmentId: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const where = { id: input.shipmentId, storeId: ctx.storeId };
      const quote = await prepareLabel(where.id, where.storeId);
      const fallbackTracking = `TRK${input.shipmentId.slice(-8).toUpperCase()}`;
      return prisma.$transaction(async (tx) => {
        // Cancellation takes a write lock on this order before cancelling its pickups.
        const [order] = await tx.$queryRaw<{ status: string }[]>`
          SELECT o."status" FROM "Order" o JOIN "Shipment" s ON s."orderId" = o."id"
          WHERE s."id" = ${where.id} AND s."storeId" = ${where.storeId} FOR SHARE OF o
        `;
        if (!order) throw new TRPCError({ code: "NOT_FOUND", message: "That order is no longer available." });
        if (order.status === "cancelled") throw new TRPCError({ code: "CONFLICT", message: "This order has been cancelled." });
        await tx.$queryRaw`SELECT "id" FROM "Shipment" WHERE "id" = ${where.id} FOR UPDATE`;
        let shipment = await tx.shipment.findFirstOrThrow({ where });
        if (shipment.status === "declined") throw new TRPCError({ code: "CONFLICT", message: "This order has already been declined." });
        const accepted = shipment.status === "pending";
        if (accepted) {
          if (Boolean(quote) !== Boolean(shipment.easyPostShipmentId)) {
            throw new TRPCError({ code: "CONFLICT", message: "Check this shipment again before packing." });
          }
          if (quote) {
            await tx.$queryRaw`SELECT id FROM "Payment" WHERE "orderId" = ${shipment.orderId} FOR SHARE`;
            await requirePaidParcel(tx, shipment.orderId, shipment.id);
          }
          const issued = quote && shipment.easyPostShipmentId
            ? await issueLabel(shipment.id, shipment.easyPostShipmentId, quote)
            : { trackingNumber: shipment.trackingNumber ?? fallbackTracking };
          shipment = await tx.shipment.update({ where, data: { ...issued, status: "label_created" } });
          const requestedAt = shipment.updatedAt;
          const testWindow = isDevelopment() && !shipment.labelUrl
            ? new LocalCarrierGateway().testPickupWindow(requestedAt) : null;
          await tx.shipmentPickup.create({ data: {
            shipmentId: shipment.id, requestedAt,
            ...(testWindow && { state: "test_scheduled", ...testWindow }),
          } });
        }
        return { id: shipment.id, updatedAt: shipment.updatedAt, status: shipment.status, trackingNumber: shipment.trackingNumber };
      }, { timeout: 40000 });
    }),

  decline: merchantProcedure
    .input(z.object({ shipmentId: z.string(), reason: z.string().trim().min(1, "Enter a reason.").max(500) }))
    .mutation(async ({ input, ctx }) => {
      const where = { id: input.shipmentId, storeId: ctx.storeId };
      return prisma.$transaction(async (tx) => {
        const [order] = await tx.$queryRaw<{ id: string; status: import("@prisma/client").OrderStatus }[]>`
          SELECT o.id, o.status FROM "Order" o JOIN "Shipment" s ON s."orderId" = o.id
          WHERE s.id = ${where.id} AND s."storeId" = ${where.storeId} FOR UPDATE OF o`;
        if (!order) throw new TRPCError({ code: "NOT_FOUND", message: "That order is no longer available." });
        if (order.status === "cancelled") {
          const prior = await tx.shipment.findFirst({ where: { ...where, status: "declined", declineReason: input.reason },
            select: { status: true, declineReason: true } });
          if (prior) return prior;
          throw new TRPCError({ code: "CONFLICT", message: "This order has been cancelled." });
        }
        const changed = await tx.shipment.updateMany({
          where: { ...where, status: "pending" },
          data: { status: "declined", declineReason: input.reason },
        });
        const parcel = await tx.shipment.findFirst({ where, select: { status: true, declineReason: true } });
        if (!parcel) throw new TRPCError({ code: "NOT_FOUND", message: "That order is no longer available." });
        if (parcel.status !== "declined") throw new TRPCError({ code: "CONFLICT", message: "Only a new order can be declined." });
        if (parcel.declineReason !== input.reason) throw new TRPCError({ code: "CONFLICT", message: "A different reason has already been recorded." });
        if (!changed.count) return parcel;
        await releaseReservations(tx, where);
        const parcels = await tx.shipment.findMany({ where: { orderId: order.id }, select: { status: true } });
        const next = deriveOrderStatus(parcels.map(s => s.status), order.status);
        if (next !== order.status) await tx.order.update({ where: { id: order.id }, data: { status: next } });
        await requestRefundReview(tx, order.id, next === "cancelled" ? undefined : input.shipmentId);
        await queueOrderEmails(tx, order.id, next === "cancelled" ? { type: "cancelled" } : { type: "declined", shipmentId: where.id });
        return parcel;
      });
    }),

  /**
   * QC-2 — photograph the open box before sealing it. The photo is the evidence
   * for every later dispute about what was in the parcel, including a "missing
   * from the box" claim (QC-3), so it is taken after the last item is in and
   * before the box is closed, and the shipment cannot be handed over without it.
   *
   * The image arrives as base64, is re-encoded and stripped of all metadata
   * (the GPS position of the shop included) by the photo store, and only then
   * written. Retaking replaces the saved photo.
   */
  packingPhoto: merchantProcedure
    .input(z.object({ shipmentId: z.string(), image: z.string().min(1).max(12_000_000) }))
    .mutation(async ({ input, ctx }) => {
      const shipment = await prisma.shipment.findFirst({ where: { id: input.shipmentId, storeId: ctx.storeId } });
      if (!shipment) throw new TRPCError({ code: "NOT_FOUND", message: "That order is no longer available." });
      if (shipment.status === "pending") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Accept the order before photographing the box." });
      }
      if (shipment.status === "declined") throw new TRPCError({ code: "CONFLICT", message: "This order has already been declined." });
      if (shipment.status !== "label_created") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "This order has already been handed over." });
      }

      let url: string;
      try {
        url = await photoStore.put("packing", decodeUpload(input.image));
      } catch (e) {
        if (e instanceof PhotoRejected) throw new TRPCError({ code: "BAD_REQUEST", message: e.message });
        throw e;
      }
      await prisma.shipment.update({
        where: { id: shipment.id },
        data: { packingPhotoUrl: url, packingPhotoAt: new Date() },
      });
      return { photoUrl: signedPhotoUrl(url)! };
    }),

  /** MCH-4 — everything is packed, photographed and handed to the carrier. */
  markShipped: merchantProcedure
    .input(z.object({ shipmentId: z.string() }))
    .mutation(({ input, ctx }) => prisma.$transaction(async tx => {
      const [order] = await tx.$queryRaw<{ status: string }[]>`
        SELECT o."status" FROM "Order" o JOIN "Shipment" s ON s."orderId" = o."id"
        WHERE s."id" = ${input.shipmentId} AND s."storeId" = ${ctx.storeId} FOR SHARE OF o`;
      if (order?.status === "cancelled") throw new TRPCError({ code: "CONFLICT", message: "This order has been cancelled." });
      const shipment = await tx.shipment.findFirst({ where: { id: input.shipmentId, storeId: ctx.storeId } });
      if (!shipment) throw new TRPCError({ code: "NOT_FOUND", message: "That order is no longer available." });
      // QC-2 — enforced here, not only by a disabled button: every shipment has
      // a packing photo on record before it leaves the seller's hands.
      if (shipment.status === "declined") throw new TRPCError({ code: "CONFLICT", message: "This order has already been declined." });
      if (!shipment.packingPhotoUrl) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Photograph the open box before you hand it over." });
      }
      if (shipment.status === "pending") throw new TRPCError({ code: "CONFLICT", message: "Accept the order before handing it over." });
      const result = await tx.shipment.updateMany({ where: { id: shipment.id, status: "label_created" },
        data: { status: "picked_up", ...(shipment.easyPostTrackerId && { nextTrackingAt: new Date() }) } });
      if (result.count) await queueOrderEmails(tx, shipment.orderId, { type: "shipped", shipmentId: shipment.id });
      return { id: shipment.id, status: result.count ? "picked_up" as const : shipment.status };
    })),

  /* ------------------------------------------------------------ QC-1 */

  /**
   * QC-1 — apply to have a licensed commercial kitchen recognised, which lifts
   * the chilled-and-frozen restriction. This only ever creates an application:
   * the status is `applied` until a reviewer who has checked the licence moves
   * it, so a seller cannot grant it to themselves. Stores have no use for it.
   */
  applyForKitchenLicence: merchantProcedure
    .input(
      z.object({
        licenceNumber: z.string().trim().min(1).optional(),
        issuingAuthority: z.string().trim().min(1).optional(),
        evidence: z.string().trim().optional(),
        /** A photo of the licence, as base64. Enough on its own: a reviewer reads it. */
        document: z.string().min(1).max(12_000_000).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const store = await prisma.store.findUniqueOrThrow({ where: { id: ctx.storeId } });
      if (!isHomeTier(store.sellerType)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This applies to home-based and aspiring sellers. Stores can already list chilled and frozen goods.",
        });
      }
      if (!input.document && !(input.licenceNumber && input.issuingAuthority)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Send a photo of your kitchen licence, or its number and who issued it.",
        });
      }

      // An approval that has passed its expiry date no longer counts, so it does
      // not block a renewal: applying again starts a fresh review.
      const existing = await prisma.kitchenLicence.findUnique({ where: { storeId: ctx.storeId } });
      const state = licenceState(existing);
      if (state === "applied" || state === "approved") {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            state === "approved"
              ? "Your licensed kitchen is already approved."
              : "Your application is already with our team. We'll be in touch once it has been reviewed.",
        });
      }

      // A fresh application after a refusal or revocation reuses the row and
      // goes back to the start of review. Every earlier decision stays in the
      // audit log, which is where the history lives.
      const documentUrl = input.document ? await storeDocument(input.document) : null;
      const fields = {
        status: "applied" as const,
        licenceNumber: input.licenceNumber ?? null,
        issuingAuthority: input.issuingAuthority ?? null,
        evidence: documentUrl ?? (input.evidence || null),
        reviewNote: null,
        reviewedAt: null,
        reviewedByEmail: null,
        // A fresh application is a fresh review: nothing a reviewer recorded
        // against the last one carries over (it stays in the audit log).
        verifiedLicenceNumber: null,
        verifiedIssuingAuthority: null,
        licenceExpiresOn: null,
      };
      const row = await prisma.kitchenLicence.upsert({
        where: { storeId: ctx.storeId },
        create: { storeId: ctx.storeId, ...fields },
        update: fields,
      });
      return { status: row.status };
    }),

  /**
   * CAT-8 — apply for an authenticity badge. Like the kitchen licence, this only
   * ever creates an application: the badge is `applied` until a reviewer
   * approves it, so a seller cannot award themselves one. A fresh application
   * after a refusal or revocation goes back to the start of review.
   */
  applyForBadge: merchantProcedure
    .input(
      z.object({
        kind: z.enum(["diaspora_owned", "imported_direct", "made_in_usa_african_brand"]),
        evidence: z.string().trim().optional(),
        /** A photo of the supporting document, as base64. */
        document: z.string().min(1).max(12_000_000).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const key = { storeId_kind: { storeId: ctx.storeId, kind: input.kind } };
      const existing = await prisma.sellerBadge.findUnique({ where: key });
      if (existing && (existing.status === "applied" || existing.status === "approved")) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            existing.status === "approved"
              ? "You already have this badge."
              : "Your application is already with our team. We'll be in touch once it has been reviewed.",
        });
      }
      const documentUrl = input.document ? await storeDocument(input.document) : null;
      const fields = {
        status: "applied" as const,
        evidence: documentUrl ?? (input.evidence || null),
        reviewNote: null,
        reviewedAt: null,
      };
      const row = await prisma.sellerBadge.upsert({
        where: key,
        create: { storeId: ctx.storeId, kind: input.kind, ...fields },
        update: fields,
      });
      return { status: row.status };
    }),

  /**
   * QC-1 — where this seller stands on each of meat, poultry, fish and dairy:
   * the exact words they are asked to confirm, and when they did. Home-based
   * and aspiring sellers only; for a store this is empty.
   */
  permitStatus: merchantProcedure.query(async ({ ctx }) => {
    const store = await prisma.store.findUniqueOrThrow({ where: { id: ctx.storeId } });
    if (!isHomeTier(store.sellerType)) return [];
    const confirmations = await prisma.permitConfirmation.findMany({ where: { storeId: ctx.storeId } });
    const confirmedAt = new Map(confirmations.map((c) => [c.category, c.confirmedAt]));
    return CONTROLLED.map((category) => ({
      category,
      label: CONTROLLED_CATEGORY_LABEL[category],
      statement: permitStatement(category),
      confirmedAt: confirmedAt.get(category) ?? null,
    }));
  }),

  /**
   * QC-1 — the one-time confirmation that the seller holds any permit their
   * state requires for a category, asked when they first list it. Needs an
   * explicit `acknowledged: true`, so it cannot be recorded by a default or an
   * empty call. Idempotent: confirming again keeps the original timestamp.
   */
  confirmPermit: merchantProcedure
    .input(z.object({ category: z.enum(CONTROLLED), acknowledged: z.literal(true) }))
    .mutation(async ({ input, ctx }) => {
      const store = await prisma.store.findUniqueOrThrow({ where: { id: ctx.storeId } });
      if (!isHomeTier(store.sellerType)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "A permit confirmation is only asked of home-based and aspiring sellers.",
        });
      }
      const row = await prisma.permitConfirmation.upsert({
        where: { storeId_category: { storeId: ctx.storeId, category: input.category } },
        create: { storeId: ctx.storeId, category: input.category, statementVersion: PERMIT_STATEMENT_VERSION },
        update: {},
      });
      return { category: row.category, confirmedAt: row.confirmedAt };
    }),

  /**
   * QC-1 — why some of this seller's listings are hidden, in plain words, and
   * how to reach support. Empty when nothing is switched off.
   */
  categoryNotices: merchantProcedure.query(async ({ ctx }) => {
    const store = await prisma.store.findUniqueOrThrow({ where: { id: ctx.storeId } });
    return sellerCategoryNotices(prisma, store.id, store.sellerType);
  }),

  /**
   * Where this seller stands on everything the QC-1 screens need in one read:
   * whether the home-tier rules apply to them, their licensed-kitchen and badge
   * applications, and the one-time permit confirmations already given.
   */
  standing: merchantProcedure.query(async ({ ctx }) => {
    await ensureLicenceExpiryNotice(prisma, ctx.storeId);
    const store = await prisma.store.findUniqueOrThrow({
      where: { id: ctx.storeId },
      include: { kitchenLicence: true, badges: true, permitConfirmations: true },
    });
    return {
      homeTier: isHomeTier(store.sellerType),
      /** The licence as it stands today: "expired" once an approval is past its date. */
      kitchen: licenceState(store.kitchenLicence),
      badges: store.badges.map((b) => ({ kind: b.kind, status: b.status })),
      permitsConfirmed: store.permitConfirmations.map((p) => p.category),
    };
  }),

  /**
   * "What's listed" — this store's products, each marked hidden when the QC-1
   * rules keep it from buyers. Hidden is decided by the same filter buyers'
   * reads go through, so the seller is never shown a different answer.
   */
  listings: merchantProcedure.query(async ({ ctx }) => {
    const [all, visible, store] = await Promise.all([
      prisma.listing.findMany({
        where: { storeId: ctx.storeId },
        include: { canonicalProduct: { include: { aliases: { select: { alias: true } } } } },
        orderBy: { createdAt: "asc" },
      }),
      prisma.listing.findMany({
        where: await visibleListings(prisma, { storeId: ctx.storeId }, "merchant"),
        select: { id: true },
      }),
      prisma.store.findUniqueOrThrow({ where: { id: ctx.storeId }, include: { kitchenLicence: true } }),
    ]);
    const visibleIds = new Set(visible.map((l) => l.id));
    const licensed = licenceCounts(store.kitchenLicence);
    const lapsed = licenceState(store.kitchenLicence) === "expired";
    const now = new Date();
    return all.map((l) => {
      const hidden = !visibleIds.has(l.id);
      const pausedUntil = l.pausedUntil && l.pausedUntil > now ? l.pausedUntil : null;
      return {
        id: l.id,
        name: l.canonicalProduct.canonicalName,
        aliases: l.canonicalProduct.aliases.map(a => a.alias),
        packSize: l.canonicalProduct.packSize,
        updatedAt: l.updatedAt,
        pausedUntil,
        productPhoto: listingPhoto(l),
        category: l.canonicalProduct.category,
        controlledCategory: l.canonicalProduct.controlledCategory,
        priceCents: l.priceCents,
        unitsAvailable: l.unitsAvailable,
        inStock: l.unitsAvailable !== 0 && !pausedUntil && l.stockStatus !== "out_of_stock",
        hidden,
        // Cold food without a licensed kitchen is hidden for a different reason
        // than a category being switched off, and the way out is different too.
        hiddenReason: !hidden
          ? null
          : isHomeTier(store.sellerType) && l.temperatureClass !== "ambient" && !licensed
            ? lapsed
              ? ("licence_expired" as const)
              : ("needs_kitchen_licence" as const)
            : ("category_paused" as const),
      };
    });
  }),

  previewDelivery: merchantProcedure.input(z.object({ image: z.string().min(1).max(12000000) }))
    .mutation(async ({ ctx, input }) => {
      let photo: Buffer;
      try { photo = await sanitizePhoto(decodeUpload(input.image)); }
      catch (error) {
        if (error instanceof PhotoRejected) throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
        throw error;
      }
      const listings = await prisma.listing.findMany({ where: { storeId: ctx.storeId },
        select: { id: true, canonicalProduct: { select: { canonicalName: true, packSize: true, aliases: { select: { alias: true } } } } } });
      try {
        const reading = await readDelivery(ctx.storeId, photo);
        return { available: true, rows: matchDelivery(reading.products, listings) };
      } catch {
        return { available: false, rows: [] };
      }
    }),

  receiveDelivery: merchantProcedure.input(deliveryInput).mutation(({ ctx, input }) => receiveDelivery(ctx.storeId, input)),

  saveProductPhoto: merchantProcedure
    .input(z.object({ listingId: z.string(), image: z.string().min(1).max(12_000_000) }))
    .mutation(async ({ input, ctx }) => {
      const where = { id: input.listingId, storeId: ctx.storeId };
      const listing = await prisma.listing.findFirst({ where, select: { id: true } });
      if (!listing) throw new TRPCError({ code: "NOT_FOUND", message: "That product is no longer listed." });
      const name = createHash("sha256").update(JSON.stringify([ctx.storeId, listing.id])).digest("hex").slice(0, 32) + ".jpg";
      let path: string;
      try {
        path = await photoStore.put("product", decodeUpload(input.image), name);
      } catch (error) {
        if (error instanceof PhotoRejected) throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
        throw error;
      }
      await prisma.listing.update({ where, data: { productPhotoUrl: path } });
      return { saved: true };
    }),

  pauseListing: merchantProcedure
    .input(z.object({ listingId: z.string(), until: z.string().datetime(), expectedUpdatedAt: z.string().datetime() }))
    .mutation(async ({ input, ctx }) => {
      const where = { id: input.listingId, storeId: ctx.storeId };
      const until = new Date(input.until);
      if (until <= new Date()) throw new TRPCError({ code: "BAD_REQUEST", message: "Choose a future return date." });
      return prisma.$transaction(async tx => {
        const listing = await tx.listing.findFirst({ where });
        if (!listing) throw new TRPCError({ code: "NOT_FOUND", message: "That product is no longer listed." });
        if (listing.pausedUntil?.getTime() === until.getTime()) return { until };
        const result = await tx.listing.updateMany({ where: { ...where, updatedAt: new Date(input.expectedUpdatedAt) },
          data: { pausedUntil: until, stockStatus: listing.stockStatus === "out_of_stock" ? "in_stock" : listing.stockStatus } });
        if (!result.count && !await tx.listing.count({ where: { ...where, pausedUntil: until } })) {
          throw new TRPCError({ code: "CONFLICT", message: "This listing changed. Review the update again." });
        }
        return { until };
      });
    }),

  /** Fix a price or mark a product in or out of stock. Scoped to this store. */
  updateListing: merchantProcedure
    .input(
      z.object({
        listingId: z.string(),
        priceCents: z.number().int().min(50).max(1_000_000),
        inStock: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const listing = await prisma.listing.findFirst({ where: { id: input.listingId, storeId: ctx.storeId } });
      if (!listing) throw new TRPCError({ code: "NOT_FOUND", message: "That product is no longer listed." });
      // A made-to-order product stays so unless it is being marked out.
      const stockStatus = input.inStock === false
        ? "out_of_stock"
        : listing.stockStatus === "out_of_stock"
          ? "in_stock"
          : listing.stockStatus;
      await prisma.listing.update({
        where: { id: listing.id },
        data: { priceCents: input.priceCents, ...(input.inStock !== undefined && { stockStatus, pausedUntil: null }) },
      });
      return { id: listing.id };
    }),

  /* ------------------------------------------------ the AfriMart thread */

  /**
   * Messages AfriMart has posted to this store's thread, oldest first, and how
   * many are unread. Payouts are posted here when they are made (the amount,
   * the date, the order), which is where a seller sees what they have earned.
   */
  thread: merchantProcedure.input(z.object({
    limit: z.number().int().min(1).max(200).default(200),
    before: z.object({ createdAt: z.string().datetime(), id: z.string() }).optional(),
  }).optional()).query(async ({ ctx, input }) => {
    // A lapsed licence is announced here the first time the seller looks after
    // it lapses; no job runs, and checking again posts nothing more.
    await ensureLicenceExpiryNotice(prisma, ctx.storeId);
    const limit = input?.limit ?? 200;
    const before = input?.before;
    const [rows, unread] = await prisma.$transaction([
      prisma.sellerMessage.findMany({
        include: { payout: { select: { adjustmentsCents: true } } },
        where: {
          storeId: ctx.storeId,
          ...(before && { OR: [
            { createdAt: { lt: before.createdAt } },
            { createdAt: before.createdAt, id: { lt: before.id } },
          ] }),
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit + 1,
      }),
      prisma.sellerMessage.count({ where: { storeId: ctx.storeId, readAt: null } }),
    ], { isolationLevel: "RepeatableRead" });
    const hasOlder = rows.length > limit;
    if (hasOlder) rows.pop();
    rows.reverse();
    const oldest = rows[0];
    return {
      unread,
      nextBefore: hasOlder && oldest ? { createdAt: oldest.createdAt.toISOString(), id: oldest.id } : null,
      messages: rows.map((m) => ({
        id: m.id,
        kind: m.kind,
        body: m.body,
        amountCents: m.amountCents,
        adjustmentsCents: m.payout?.adjustmentsCents ?? 0,
        paidOn: m.paidOn,
        orderRefs: m.orderRefs,
        createdAt: m.createdAt,
        unread: m.readAt === null,
      })),
    };
  }),

  /** Opening a page acknowledges only the messages delivered on that page. */
  markThreadRead: merchantProcedure.input(z.object({ ids: z.array(z.string()).min(1).max(200) })).mutation(async ({ ctx, input }) => {
    const result = await prisma.sellerMessage.updateMany({
      where: { storeId: ctx.storeId, id: { in: input.ids }, readAt: null },
      data: { readAt: new Date() },
    });
    return { marked: result.count };
  }),

  /**
   * A fresh link into this store's Stripe Express dashboard, where the full
   * payout history lives ("See all payouts"). Made on request for the signed-in
   * store's own connected account and returned; it is never stored, since a
   * login link is single-use and expires within minutes.
   */
  orderEmail: merchantProcedure.query(({ ctx }) => prisma.store.findUniqueOrThrow({
    where: { id: ctx.storeId }, select: { orderEmail: true },
  })),
  requestOrderEmail: merchantProcedure.input(z.object({ email: z.string().trim().email().max(254).toLowerCase() }))
    .mutation(async ({ ctx, input }) => {
      await requestSignInCode({ kind: "store", identifier: input.email, purpose: "order_email", storeId: ctx.storeId });
      return { requested: true };
    }),
  confirmOrderEmail: merchantProcedure.input(z.object({
    email: z.string().trim().email().max(254).toLowerCase(), code: z.string().regex(/^\d{6}$/),
  })).mutation(async ({ ctx, input }) => {
    const binding = await consumeSignInCode({ kind: "store", purpose: "order_email", storeId: ctx.storeId,
      identifier: input.email, code: input.code });
    if (binding.storeIdAtIssue !== ctx.storeId || binding.storePhoneVersion == null) throw new TRPCError({ code: "UNAUTHORIZED" });
    return prisma.store.update({ where: { id: ctx.storeId, ownerPhoneVersion: binding.storePhoneVersion },
      data: { orderEmail: input.email }, select: { orderEmail: true } });
  }),
  disableOrderEmail: merchantProcedure.mutation(async ({ ctx }) => {
    await prisma.$transaction([
      prisma.authCode.updateMany({ where: { purpose: "order_email", storeIdAtIssue: ctx.storeId, consumedAt: null },
        data: { consumedAt: new Date() } }),
      prisma.store.update({ where: { id: ctx.storeId }, data: { orderEmail: null } }),
    ]);
    return { disabled: true };
  }),

  payoutSetupStatus: merchantProcedure.query(({ ctx }) => payoutSetupStatus(ctx.storeId)),
  payoutSetupLink: merchantProcedure.input(z.object({ email: z.string().trim().email().max(254).optional() }).optional())
    .mutation(({ ctx, input }) => payoutSetupLink(ctx.storeId, input?.email)),
  payoutDashboardLink: merchantProcedure.mutation(async ({ ctx }) => {
    const store = await prisma.store.findUniqueOrThrow({ where: { id: ctx.storeId }, select: { payoutAccountId: true } });
    if (!store.payoutAccountId) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "Choose Set up payouts in your AfriMart thread first." });
    }
    try {
      return await payoutDashboard.loginLink(store.payoutAccountId);
    } catch (e) {
      if (e instanceof DashboardUnavailable) throw new TRPCError({ code: "BAD_REQUEST", message: e.message });
      throw e;
    }
  }),
});
