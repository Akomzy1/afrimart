import { enqueue } from "./outbox.js";
import { orderRefFor, renderEmail, shippedTemplateFor, subjectFor, type RenderContext, type TemplateName } from "./render.js";

type Tx = Parameters<typeof enqueue>[0];
type OrderEvent =
  | { type: "confirmed" | "cancelled" }
  | { type: "declined" | "shipped" | "delivered"; shipmentId: string }
  | { type: "refund"; claimId: string; shipmentId: string | null; fullOrder: boolean };

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

// Called inside the same transaction as the event. Always scope the seller
// before building their message. Even the order total is buyer-only.
export async function queueOrderEmails(tx: Tx, orderId: string, event: OrderEvent): Promise<string[]> {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: {
    totalCents: true, buyer: { select: { email: true } },
    shipments: { orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: {
      id: true, storeId: true, status: true, carrier: true, trackingNumber: true, temperatureClass: true,
      store: { select: { name: true, orderEmail: true } },
      items: { select: { nameSnapshot: true, packSizeSnapshot: true, lineTotalCents: true, unitPriceCents: true, quantity: true } },
    } },
  } });
  type Parcel = typeof order.shipments[number];
  const active = order.shipments.filter(p => p.status !== "declined");
  const orderRef = orderRefFor(orderId);
  const queued: string[] = [];
  function items(parcels: Parcel[]) {
    return parcels.flatMap(p => p.items.map(i => ({
      name: i.nameSnapshot, subtitle: i.packSizeSnapshot + " · " + p.store.name,
      lineTotal: money(i.lineTotalCents), quantityLine: i.quantity + " × " + money(i.unitPriceCents),
    })));
  }
  async function mail(template: TemplateName, recipient: string, key: string, data: Omit<RenderContext, "orderRef">,
    shipmentId?: string) {
    const ctx = { ...data, orderId, orderRef };
    if (await enqueue(tx, { channel: "email", template, recipient, orderId, shipmentId, dedupeKey: "email:" + key,
      subject: subjectFor(template, ctx), body: await renderEmail(template, ctx) })) queued.push(template);
  }
  async function sellers(template: Extract<TemplateName, `seller-${string}`>, scope: Parcel[], key: string) {
    const groups = new Map<string, Parcel[]>();
    for (const p of scope) {
      if (!p.store.orderEmail) continue;
      const group = groups.get(p.storeId) ?? [];
      group.push(p);
      groups.set(p.storeId, group);
    }
    for (const [storeId, group] of groups) {
      const p = group[0]!;
      await mail(template, p.store.orderEmail!, [template, key, storeId].join(":"), {
        storeName: p.store.name,
        items: event.type === "refund" ? [] : items(group),
        ...(event.type === "shipped" && tracking(p)),
      }, p.id);
    }
  }
  function tracking(p: Parcel) {
    return p.trackingNumber && !p.trackingNumber.startsWith("TRK") ? {
      carrier: p.carrier ?? undefined, trackingNumber: p.trackingNumber,
    } : {};
  }
  if (event.type === "confirmed") {
    const template = active.some(s => s.temperatureClass !== "ambient") ? "order-confirmed" : "order-confirmed-no-chilled";
    await mail(template, order.buyer.email, "confirmed:" + orderId, {
      items: items(active), total: money(order.totalCents), parcelCount: active.length,
    });
    await sellers("seller-order-confirmed", active, orderId);
  } else if (event.type === "cancelled") {
    await mail("order-cancelled", order.buyer.email, "cancelled:" + orderId, { items: items(order.shipments) });
    await sellers("seller-order-cancelled", order.shipments, orderId);
  } else if (event.type === "refund") {
    // A partial refund without a known parcel cannot safely be attributed to every seller.
    const scope = event.fullOrder ? order.shipments : order.shipments.filter(p => p.id === event.shipmentId);
    await sellers("seller-refund-issued", scope, event.claimId);
  } else if ("shipmentId" in event) {
    const parcel = order.shipments.find(p => p.id === event.shipmentId);
    if (!parcel) throw new Error("Notification parcel does not belong to this order");
    const index = active.indexOf(parcel) + 1;
    const ctx = { storeName: parcel.store.name, items: items([parcel]),
      parcelLabel: active.length > 1 && index > 0 ? `Parcel ${index} of ${active.length}` : null };
    if (event.type === "declined") {
      await mail("parcel-declined", order.buyer.email, "declined:" + parcel.id, ctx, parcel.id);
      await sellers("seller-parcel-declined", [parcel], parcel.id);
    } else if (event.type === "shipped") {
      await mail(shippedTemplateFor(index, active.length), order.buyer.email, "shipped:" + parcel.id,
        { ...ctx, ...tracking(parcel) }, parcel.id);
      await sellers("seller-shipped", [parcel], parcel.id);
    } else {
      if (parcel.temperatureClass !== "ambient") {
        await mail("chilled-parcel-delivered", order.buyer.email, "chilled-delivered:" + parcel.id, ctx, parcel.id);
      }
      await sellers("seller-delivered", [parcel], parcel.id);
    }
    // A late decline can also complete the remaining delivery.
    if (active.length && active.every(p => p.status === "delivered")) {
      await mail("delivered", order.buyer.email, "delivered:" + orderId, { items: items(active) });
    }
  }
  return queued;
}
