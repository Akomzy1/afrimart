import type { SellerType, StockStatus, TemperatureClass } from "@prisma/client";

/** One thing the buyer wants, in canonical terms — not tied to a store yet. */
export interface BasketLine {
  canonicalProductId: string;
  quantity: number;
}

/** A store's offer for a canonical product: the raw material routing chooses from. */
export interface CandidateListing {
  listingId: string;
  storeId: string;
  storeName: string;
  metro: string;
  canonicalProductId: string;
  priceCents: number;
  stockStatus: StockStatus;
  unitsAvailable?: number | null;
  batchQuantityCap: number | null;
  temperatureClass: TemperatureClass;
  shippingWeightOz: number;
  /** CAT-5 — needed for dimensional weight; carriers bill the greater of the two. */
  lengthIn: number;
  widthIn: number;
  heightIn: number;
  /** SEL-2/SEL-4 — routing must not hand an order to a seller that hasn't passed the trust gate. */
  sellerType: SellerType;
  verificationStatus: string;
}

/** One basket line resolved to a specific store's listing. */
export interface AssignedLine {
  canonicalProductId: string;
  quantity: number;
  listing: CandidateListing;
  lineTotalCents: number;
}

/**
 * CART-3 — a parcel is one store and one temperature class. Ambient and
 * perishable never travel together, so this pairing is the unit of shipping.
 */
export interface Parcel {
  storeId: string;
  storeName: string;
  metro: string;
  temperatureClass: TemperatureClass;
  lines: AssignedLine[];
  weightOz: number;
  dimensions: { lengthIn: number; widthIn: number; heightIn: number };
  /** What the carrier actually bills on: max(actual, dimensional). */
  billableWeightOz: number;
  /** Live carrier quote for this parcel. Passed through to the buyer (CART-5). */
  carrierCostCents: number;
  /** Insulated packaging and coolant for this parcel, at cost. Zero if ambient. */
  coldPackCostCents: number;
  carrier: string;
  service: string;
  transitDays: number;
  estimatedDelivery: Date;
  missedWindow: boolean;
}

export interface RoutingPlan {
  assignment: AssignedLine[];
  parcels: Parcel[];
  itemsSubtotalCents: number;
  /** Sum of the parcel carrier quotes. This IS the buyer shipping line now. */
  trueShippingCostCents: number;
  /** Sum of the cold-pack material costs across chilled parcels. */
  trueColdPackCostCents: number;
  /** CART-2 — whether one store covered the whole basket. */
  singleStore: boolean;
  storeCount: number;
  /**
   * CART-2's "modest price difference": how much more the chosen single-store
   * basket costs than buying each line at its cheapest across all stores.
   * Surfaced rather than capped — see the note in select.ts.
   */
  singleStorePremiumCents: number;
  /** Lines no store could supply at the requested quantity. */
  unfulfillable: BasketLine[];
  /**
   * Lines that only an ineligible (unverified) seller stocks. Distinct from
   * `unfulfillable`: the market has these, the trust gate is what removed them,
   * and that is worth seeing rather than reading as "out of stock".
   */
  blockedByVerification: BasketLine[];
}
