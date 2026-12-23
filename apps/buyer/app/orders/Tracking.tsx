type Parcel = {
  status: string;
  packed: boolean;
  carrierStatus: string | null;
  carrier: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
  testTracking: boolean;
};

export function parcelStatus(p: Parcel) {
  switch (p.status) {
    case "pending": return "Waiting for the seller";
    case "label_created": return p.packed ? "Packed by seller" : "Seller preparing your parcel";
    case "picked_up": return "Handed to carrier";
    case "in_transit": return p.carrierStatus === "out_for_delivery" ? "Out for delivery"
      : p.carrierStatus === "available_for_pickup" ? "Available for pickup" : "In transit";
    case "delivered": return "Delivered";
    case "declined": return "Declined by seller";
    default: return p.carrierStatus === "return_to_sender" ? "Returning to seller" : "Delivery exception";
  }
}

export function CarrierTracking({ parcel: p }: { parcel: Parcel }) {
  if (!p.trackingNumber || p.status === "declined" || p.trackingNumber.startsWith("TRK") && !p.testTracking) return null;
  return <div style={{ padding: "0 16px 14px", fontSize: 13, overflowWrap: "anywhere" }}>
    {p.testTracking && <strong>Test tracking · </strong>}
    {p.carrier} {p.trackingUrl ? <a style={{ textDecoration: "underline" }} href={p.trackingUrl} target="_blank" rel="noopener noreferrer">
      {p.trackingNumber}
    </a> : p.trackingNumber}
  </div>;
}

export function Timeline({ parcel: p }: { parcel: Parcel }) {
  const label = parcelStatus(p);
  const shipped = ["picked_up", "in_transit", "exception", "delivered"].includes(p.status);
  const done = p.status === "delivered";
  const steps = p.status === "declined" ? ["Order confirmed", label] : [
    "Order confirmed",
    shipped || p.packed ? "Packed by seller" : label,
    shipped && !done ? label : "Shipped",
    "Delivered",
  ];
  const current = done ? 4 : shipped ? 2 : 1;
  return <div className="tl">
    {steps.map((step, index) => <div className={"tstep " + (index < current ? "done" : index === current ? "now" : "")} key={step}>
      <div className="lbl">{step}</div>
      {index === 1 && !shipped && p.packed && <div className="sub">Waiting for carrier handoff</div>}
    </div>)}
  </div>;
}
