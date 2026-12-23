import { isDevelopment } from "../runtime.js";

export type TemplateName =
  | "order-confirmed" | "order-confirmed-no-chilled" | "order-cancelled" | "parcel-declined"
  | "parcel-shipped-1-of-3" | "parcel-shipped-2-of-3" | "parcel-shipped-3-of-3"
  | "delivered" | "chilled-parcel-delivered"
  | "report-received-item" | "report-received-parcel" | "refund-issued"
  | "seller-order-confirmed" | "seller-order-cancelled" | "seller-parcel-declined"
  | "seller-shipped" | "seller-delivered" | "seller-refund-issued";

export interface EmailItem {
  name: string;
  subtitle: string;
  lineTotal: string;
  quantityLine: string;
}

export interface RenderContext {
  orderRef: string;
  orderId?: string;
  parcelLabel?: string | null;
  parcelCount?: number;
  carrier?: string;
  trackingNumber?: string;
  storeName?: string;
  paymentMethod?: string;
  reportRef?: string;
  refundAmount?: string;
  total?: string;
  items?: EmailItem[];
}

export const orderRefFor = (orderId: string) => `AM-${orderId.slice(-7).toUpperCase()}`;

function esc(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function subjectFor(name: TemplateName, ctx: RenderContext): string {
  switch (name) {
    case "order-confirmed":
    case "order-confirmed-no-chilled": return `Order confirmed: ${ctx.orderRef}`;
    case "order-cancelled": return `Order ${ctx.orderRef} was cancelled`;
    case "parcel-declined": return `A parcel in order ${ctx.orderRef} was declined`;
    case "delivered": return "Your order has arrived";
    case "chilled-parcel-delivered": return "Your chilled parcel was delivered — refrigerate it now";
    case "report-received-item":
    case "report-received-parcel": return "We have received your report";
    case "refund-issued": return `We've refunded ${ctx.refundAmount ?? "your order"} to your card`;
    case "seller-order-confirmed": return `New order ${ctx.orderRef} to accept`;
    case "seller-order-cancelled": return `Order ${ctx.orderRef} was cancelled`;
    case "seller-parcel-declined": return `Parcel declined for order ${ctx.orderRef}`;
    case "seller-shipped": return `Your parcel for ${ctx.orderRef} is on its way`;
    case "seller-delivered": return `Your parcel for ${ctx.orderRef} was delivered`;
    case "seller-refund-issued": return `Refund issued for order ${ctx.orderRef}`;
    default: return ctx.parcelLabel ? `${ctx.parcelLabel} is on its way` : "Your order is on its way";
  }
}

function detail(name: TemplateName, ctx: RenderContext) {
  const parcels = ctx.parcelCount && ctx.parcelCount > 1
    ? `Your order will arrive in ${ctx.parcelCount} parcels.` : "Your order will arrive in one parcel.";
  switch (name) {
    case "order-confirmed":
    case "order-confirmed-no-chilled": return `${parcels} We’ll send tracking details when each parcel ships.` +
      (name === "order-confirmed" ? " Refrigerate chilled items as soon as they arrive." : "");
    case "order-cancelled": return "Your order will no longer ship. Check your order for refund updates. We’ll email you when a refund is issued.";
    case "parcel-declined": return `${ctx.storeName ?? "The seller"} can’t fulfil the items below. The other parcels in your order are unaffected. Check your order for refund updates.`;
    case "delivered": return "The items below were delivered. If something is wrong, open your order to report it.";
    case "chilled-parcel-delivered": return "Bring your parcel inside promptly and put cold items in the fridge or freezer.";
    case "report-received-item":
    case "report-received-parcel": return "We’ll review the details. Follow the progress of your report in your order.";
    case "refund-issued": return "The refund has been issued to your original payment method. Your bank may take a few days to post it.";
    case "seller-order-confirmed": return "Open Orders to accept or decline the items below. Take a packing photo before handing over each parcel.";
    case "seller-order-cancelled": return "Stop packing this order. Do not hand the listed items to a carrier.";
    case "seller-parcel-declined": return "We recorded your decision. Do not ship these items.";
    case "seller-shipped": return "The carrier has your parcel. We’ll let you know when it arrives.";
    case "seller-delivered": return "The carrier confirmed delivery. Any applicable payout hold still applies.";
    case "seller-refund-issued": return "A buyer refund was confirmed for this order. Check your AfriMart messages for payout updates.";
    default: return ctx.storeName ? `Your parcel from ${ctx.storeName} has shipped. Check your order for tracking updates.` : "Check your order for tracking updates.";
  }
}

function actionUrl(seller: boolean, id?: string) {
  const configured = seller ? process.env.MERCHANT_APP_URL : process.env.BUYER_APP_URL;
  const fallback = seller ? "http://localhost:3001" : "http://localhost:3000";
  const base = configured || (isDevelopment() ? fallback : "");
  if (!URL.canParse(base)) return null;
  const url = new URL(base);
  if (url.username || url.password || (url.protocol !== "https:" &&
      !(url.protocol === "http:" && isDevelopment() && ["localhost", "127.0.0.1"].includes(url.hostname)))) return null;
  return new URL(seller ? "/" : id ? "/account/orders/" + encodeURIComponent(id) : "/account", url.origin).href;
}

// Render only from the transaction's snapshots. Prototype files contain
// example customers, carriers and totals and must never become delivery data.
export async function renderEmail(name: TemplateName, ctx: RenderContext): Promise<string> {
  const seller = name.startsWith("seller-");
  const title = esc(subjectFor(name, ctx));
  const href = actionUrl(seller, ctx.orderId);
  const rows = (ctx.items ?? []).map(item => `<tr>
    <td style="padding:14px 10px 14px 0;border-top:1px solid #deded3"><strong>${esc(item.name)}</strong>
      <div style="font-size:14px;color:#596454">${esc(item.subtitle)}</div></td>
    <td align="right" style="padding:14px 0;border-top:1px solid #deded3;white-space:nowrap"><strong>${esc(item.lineTotal)}</strong>
      <div style="font-size:14px;color:#596454">${esc(item.quantityLine)}</div></td></tr>`).join("");
  const tracking = [ctx.carrier, ctx.trackingNumber].filter(Boolean).join(" · ");
  const label = seller ? ctx.storeName : ctx.reportRef;
  const action = seller ? "Open merchant app" : name.startsWith("parcel-shipped") ? "Track my order" : "View my order";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${title}</title></head><body style="margin:0;background:#f5f2e9;color:#1f3025;font:16px/1.5 Arial,sans-serif">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 10px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:568px;background:#fffef9;border-radius:14px;overflow:hidden">
    <tr><td style="background:#1f3d2b;color:#fffef9;padding:22px 26px;font:bold 27px Georgia,serif">Afri<span style="color:#f6c575">Mart</span>
    <span style="float:right;padding-top:9px;font:12px Arial,sans-serif;letter-spacing:1px">${esc(ctx.orderRef)}</span></td></tr>
    <tr><td style="padding:26px;overflow-wrap:anywhere">
    ${label ? `<p style="margin:0 0 12px;color:#69562c;font-size:14px">${esc(label)}</p>` : ""}
    <h1 style="margin:0;font: bold 28px/1.2 Georgia,serif;color:#1f3d2b">${title}</h1>
    <p style="margin:14px 0 22px">${esc(detail(name, ctx))}</p>
    ${tracking ? `<p style="padding:12px;background:#f5f2e9">${esc(tracking)}</p>` : ""}
    ${rows ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}</table>` : ""}
    ${ctx.total ? `<p style="text-align:right;font-size:18px"><strong>Total paid &nbsp; ${esc(ctx.total)}</strong></p>` : ""}
    ${href ? `<p style="margin:24px 0 0"><a href="${esc(href)}" style="display:inline-block;padding:13px 22px;background:#1f3d2b;color:#fff;border-radius:8px;text-decoration:none;font-weight:bold">${action}</a></p>` : ""}
    </td></tr></table><p style="font-size:13px;color:#566254">AfriMart &middot; ${seller ? "Manage order emails in your AfriMart thread." : "Order update"}</p>
    </td></tr></table></body></html>`;
}

export function shippedTemplateFor(index: number, total: number): TemplateName {
  if (index <= 1 || total <= 1) return "parcel-shipped-1-of-3";
  if (index >= total) return "parcel-shipped-3-of-3";
  return "parcel-shipped-2-of-3";
}
