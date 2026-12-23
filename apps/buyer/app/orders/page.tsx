"use client";

import Link from "next/link";
import { trpc } from "@afrimart/api-client";
import { PageHeader, ProductGlyph, TruckIcon } from "@afrimart/ui";
import { glyphForCategory } from "../../lib/glyph";
import { SignInGate } from "../sign-in";
import { CarrierTracking, Timeline } from "./Tracking";

export default function OrdersPage() {
  return <SignInGate><MyOrders /></SignInGate>;
}

function MyOrders() {
  const orders = trpc.orders.list.useQuery(undefined, { retry: false, refetchInterval: 60_000 });
  return <>
    <div className="mobile-chrome">
      <PageHeader back="/" eyebrow="Orders" title="Track your parcels" />
    </div>
    <div className="track-layout">
      {orders.isLoading && <p className="od-note">Loading your orders…</p>}
      {orders.isError && <div className="zero" role="alert">
        <p>We couldn’t refresh your orders.</p>
        <button type="button" className="btn btn-primary" onClick={() => void orders.refetch()}>Try again</button>
      </div>}
      {orders.data?.length === 0 && <div className="zero">
        <div className="ic"><TruckIcon /></div>
        <h3 className="serif">No orders yet</h3>
        <p>When you place an order, you can follow each parcel here.</p>
        <Link href="/shop" className="btn btn-primary" style={{ marginTop: 20 }}>Start shopping</Link>
      </div>}
      {orders.data?.map(order => <section key={order.orderId} id={order.orderId} style={{ scrollMarginTop: 96 }}>
        <div className="trk-sum">
          <div className="line">
            <b>{order.ref}</b> · {new Date(order.placedAt).toLocaleDateString("en-US", { dateStyle: "medium" })} ·{" "}
            {order.parcels.length} {order.parcels.length === 1 ? "parcel" : "parcels"}
          </div>
        </div>
        <div className="parcels-track">
          {order.parcels.map(p => <div className="parcel-t" key={p.shipmentId}>
            <div className="ph">
              <div className="ic"><TruckIcon /></div>
              <div className="m" style={{ overflowWrap: "anywhere" }}>
                <div className="t">From {p.storeName}</div>
                <div className="s">{p.items.map(i => i.quantity + " × " + i.name).join(", ")}</div>
              </div>
            </div>
            {order.status === "cancelled" ? <p className="od-note">Order cancelled</p> : <>
              <Timeline parcel={p} />
              <CarrierTracking parcel={p} />
            </>}
            <div className="trk-items" style={{ flexWrap: "wrap" }}>
              {p.items.map(i => <div className="ti" key={i.id} title={i.name}><ProductGlyph kind={glyphForCategory(i.category)} /></div>)}
            </div>
          </div>)}
        </div>
        <div className="issue"><Link href={"/account/orders/" + order.orderId}>View order or report a problem</Link></div>
      </section>)}
      <div className="cart-spacer" />
    </div>
  </>;
}
