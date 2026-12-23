import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { assertDevOnlyAllowed } from "../runtime.js";
import { billableWeightOz, LocalCarrierGateway, type AddressInput, type ParcelSpec, type RateQuote } from "./carrier.js";

const address = z.object({
  street: z.string().trim().min(1).max(255), city: z.string().trim().min(1).max(100),
  state: z.string().trim().regex(/^[A-Za-z]{2}$/), zip: z.string().trim().regex(/^\d{5}(-\d{4})?$/),
});
const rate = z.object({
  carrier: z.string().trim().min(1), service: z.string().trim().min(1),
  currency: z.literal("USD"), rate: z.string().regex(/^\d+(\.\d{1,2})?$/),
  delivery_days: z.number().int().nonnegative().nullable().optional(),
  est_delivery_days: z.number().int().nonnegative().nullable().optional(),
});

export function usAddress(value: AddressInput) {
  return { street1: value.street, city: value.city, state: value.state.toUpperCase(), zip: value.zip, country: "US" };
}

/** The stateless endpoint rates the packed parcel without buying postage. */
export class EasyPostRates extends LocalCarrierGateway {
  constructor(private key: string, private origins: Record<string, AddressInput>, private destination: AddressInput,
    private request: typeof fetch = fetch, private demoStores: ReadonlySet<string> = new Set()) { super(); }

  // Only explicitly selected demo stores keep estimates during a local pilot.
  // A configured origin always uses EasyPost, including after a provider error.
  usesEstimate(storeId: string) {
    return this.demoStores.has(storeId) && !Object.hasOwn(this.origins, storeId);
  }

  originFor(storeId: string) {
    return this.origins[storeId];
  }

  override async rates(spec: ParcelSpec): Promise<RateQuote[]> {
    if (spec.storeId && this.usesEstimate(spec.storeId)) return super.rates(spec);
    const origin = spec.storeId && this.origins[spec.storeId];
    if (!origin) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Shipping is not configured for this seller." });
    const { lengthIn: length, widthIn: width, heightIn: height } = spec.dimensions;
    if (![length, width, height, spec.weightOz].every(n => Number.isFinite(n) && n > 0)) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This parcel needs a shipping weight and dimensions." });
    }
    let rows: unknown[];
    try {
      const response = await this.request("https://api.easypost.com/beta/rates", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
        headers: { Authorization: "Basic " + Buffer.from(this.key + ":").toString("base64"), "Content-Type": "application/json" },
        body: JSON.stringify({ shipment: { from_address: usAddress(origin), to_address: usAddress(this.destination),
          parcel: { length, width, height, weight: spec.weightOz } } }),
      });
      if (!response.ok) throw new Error("Rate request failed");
      rows = z.object({ rates: z.array(z.unknown()) }).parse(await response.json()).rates;
    } catch {
      throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Carrier rates are temporarily unavailable. Refresh your quote to retry." });
    }
    const quotes: RateQuote[] = [];
    for (const row of rows) {
      const parsed = rate.safeParse(row);
      if (!parsed.success) continue;
      const r = parsed.data;
      const transitDays = r.delivery_days ?? r.est_delivery_days;
      const costCents = Math.round(Number(r.rate) * 100);
      if (transitDays == null || !Number.isSafeInteger(costCents) || costCents <= 0) continue;
      if (spec.temperatureClass !== "ambient" && transitDays > 2) continue;
      quotes.push({ carrier: r.carrier, service: r.service, transitDays, costCents,
        billableWeightOz: billableWeightOz(spec.weightOz, spec.dimensions) });
    }
    if (!quotes.length) throw new TRPCError({ code: "BAD_REQUEST", message: "No eligible carrier service is available for this parcel and address." });
    return quotes;
  }
}

export function checkoutCarrier(destination: AddressInput, estimateOnly = false) {
  if (estimateOnly) return new LocalCarrierGateway();
  const key = process.env.EASYPOST_API_KEY?.trim();
  if (!key && !process.env.EASYPOST_ORIGINS?.trim()) {
    assertDevOnlyAllowed();
    return new LocalCarrierGateway();
  }
  if (!key) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Carrier rates have not been configured." });
  const to = address.safeParse(destination);
  if (!to.success) throw new TRPCError({ code: "BAD_REQUEST", message: "Enter a complete US delivery address." });
  let origins: Record<string, AddressInput>;
  try { origins = z.record(address).parse(JSON.parse(process.env.EASYPOST_ORIGINS || "{}")); }
  catch { throw new TRPCError({ code: "PRECONDITION_FAILED", message: "The seller shipping configuration is invalid." }); }
  const demoStores = new Set(process.env.EASYPOST_DEMO_ESTIMATE_STORES?.split(",").map(id => id.trim()).filter(Boolean));
  if (demoStores.size) {
    assertDevOnlyAllowed();
    if (!key.startsWith("EZTK")) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Demo store estimates require an EasyPost test key." });
  }
  return new EasyPostRates(key, origins, to.data, fetch, demoStores);
}
