"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  PageHeader,
  CheckoutSection,
  FormField,
  OrderSummary,
  ActionBar,
  BigButton,
  TruckIcon,
  CheckIcon,
  LockIcon,
} from "@afrimart/ui";
import { trpc } from "@afrimart/api-client";
import { useCart } from "../cart-context";
import { SignInPanel, useBuyerSession } from "../sign-in";

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const dayShort = (offset: number) =>
  new Date(Date.now() + offset * 86400000).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });

type Submission = {
  requestId: string;
  items: { listingId: string; quantity: number }[];
  destination: { street: string; city: string; state: string; zip: string };
  expectedTotalCents: number;
  shippingQuoteKey?: string;
};

/** AfriMart Buyer - Cart and Checkout.html — checkout view. */
export default function CheckoutPage() {
  const router = useRouter();
  const cart = useCart();
  const { items } = cart;
  const [name, setName] = useState("");
  const [street, setStreet] = useState("");
  const [city, setCity] = useState("");
  const [state, setState] = useState("");
  const [zip, setZip] = useState("");
  const [attempted, setAttempted] = useState(false);
  const [returnId, setReturnId] = useState("");
  const [notice, setNotice] = useState("");
  const busy = useRef(false);
  const resume = trpc.checkout.resume.useMutation();
  const place = trpc.checkout.place.useMutation();
  // Looking at the basket needs no account; placing the order does. The panel
  // appears at that moment and the form (and the basket) are exactly as left.
  const session = useBuyerSession();
  const [askSignIn, setAskSignIn] = useState(false);

  const zipValid = /^\d{5}$/.test(zip);
  const invalid = {
    name: attempted && !name.trim(),
    street: attempted && !street.trim(),
    city: attempted && !city.trim(),
    state: attempted && !state.trim(),
    zip: attempted && !zipValid,
  };
  const formValid = Boolean(name.trim() && street.trim() && city.trim() && state.trim() && zipValid);

  const basket = useMemo(() => ({
    items,
    destination: { street: street.trim(), city: city.trim(), state: state.trim().toUpperCase(), zip },
  }), [items, street, city, state, zip]);
  const quoteKey = JSON.stringify(basket);
  const { mutateAsync: quoteBasket } = trpc.checkout.quote.useMutation();
  type Quote = Awaited<ReturnType<typeof quoteBasket>>;
  const [review, setReview] = useState<{ key: string; quote: Quote } | null>(null);
  const [quoteRevision, setQuoteRevision] = useState(0);
  const [quoteError, setQuoteError] = useState("");
  useEffect(() => {
    if (!formValid || !basket.items.length || returnId) return;
    let active = true;
    setQuoteError("");
    const timer = setTimeout(() => {
      quoteBasket(basket).then(quote => {
        if (!active) return;
        if (quote.unfulfillable.length || quote.blockedByVerification.length) {
          setQuoteError("An item is unavailable. Review your basket before paying.");
        } else {
          setReview({ key: quoteKey, quote });
        }
      }).catch((error: unknown) => {
        if (active) setQuoteError(error instanceof Error ? error.message : "Could not quote delivery. Check the address and try again.");
      });
    }, 250);
    return () => { active = false; clearTimeout(timer); };
  }, [formValid, basket, quoteKey, quoteBasket, returnId, quoteRevision]);
  const approved = review?.key === quoteKey && !quoteError ? review.quote : null;
  const { totalCents, shippingCents, coldPackCents, taxCents } = approved?.pricing ?? cart;
  const subtotalCents = approved?.pricing.itemsSubtotalCents ?? cart.subtotalCents;
  const parcels = approved ? approved.parcels.map(p => ({
    key: p.storeId + p.temperatureClass, storeName: p.storeName, chilled: p.temperatureClass !== "ambient",
    arrivesInDays: p.transitDays, lineCount: p.lines.length,
    service: [approved.shippingSource === "estimate" ? "Estimated service" : "", p.carrier, p.service].filter(Boolean).join(" "),
  })) : cart.parcels.map(p => ({ ...p, lineCount: p.lines.length, service: "" }));
  const count = items.reduce((sum, item) => sum + item.quantity, 0);
  const sellerCount = new Set(parcels.map(p => p.storeName)).size;
  const coldParcelCount = parcels.filter(p => p.chilled).length;
  const storageKey = "afrimart-checkout:" + session.email;
  const { mutate: checkStatus } = resume;
  useEffect(() => {
    const returned = new URLSearchParams(location.search).get("attempt");
    const raw = session.state === "in" ? sessionStorage.getItem(storageKey) : null;
    const saved: Submission | null = raw ? JSON.parse(raw) : null;
    const id = returned ?? saved?.requestId;
    if (id) {
      setReturnId(id);
      if (session.state === "in") checkStatus({ requestId: id });
    }
  }, [session.state, storageKey, checkStatus]);
  const { finishCheckout } = cart;
  useEffect(() => {
    if (!resume.data?.orderId || !returnId) return;
    const raw = sessionStorage.getItem(storageKey);
    const saved: Submission | null = raw ? JSON.parse(raw) : null;
    if (saved?.requestId === returnId) {
      history.replaceState(history.state, "", "/checkout?attempt=" + returnId);
      finishCheckout(saved.items);
      sessionStorage.removeItem(storageKey);
    }
  }, [resume.data?.orderId, returnId, storageKey, finishCheckout]);
  async function recoverSubmission() {
    const raw = sessionStorage.getItem(storageKey);
    if (resume.error?.data?.code === "NOT_FOUND" && raw) {
      const saved: Submission = JSON.parse(raw);
      if (saved.requestId === returnId) {
        try {
          const recovered = await place.mutateAsync(saved);
          if (recovered.url) location.assign(recovered.url);
          else checkStatus({ requestId: returnId });
        } catch (error) {
          setNotice(error instanceof Error ? error.message : "Could not resume checkout.");
        }
        return;
      }
    }
    checkStatus({ requestId: returnId });
  }
  async function placeOrder() {
    setAttempted(true);
    if (!formValid || busy.current) return;
    if (session.state !== "in") { setAskSignIn(true); return; }
    if (!approved || quoteError) return;
    busy.current = true;
    setNotice("");
    try {
      const payload = { ...basket, expectedTotalCents: totalCents, shippingQuoteKey: approved.shippingQuoteKey };
      const saved = sessionStorage.getItem(storageKey);
      const last: Submission | null = saved ? JSON.parse(saved) : null;
      const { requestId: oldId, ...previous } = last ?? { requestId: "" };
      const requestId = oldId && JSON.stringify(previous) === JSON.stringify(payload) ? oldId : crypto.randomUUID();
      sessionStorage.setItem(storageKey, JSON.stringify({ requestId, ...payload }));
      const result = await place.mutateAsync({ requestId, ...payload });
      if (result.url) location.assign(result.url);
      else location.assign("/checkout?attempt=" + requestId);
    } catch (error) {
      setReview(null);
      setQuoteRevision(n => n + 1);
      setNotice(error instanceof Error ? error.message : "Could not open Stripe Checkout. Please try again.");
    } finally {
      busy.current = false;
    }
  }

  if ((askSignIn || returnId) && session.state === "out") {
    return (
      <SignInPanel
        heading="Sign in to place your order"
        lede="Enter your email address and we'll send you a code. Your basket and delivery details are kept."
      />
    );
  }

  if (returnId) {
    const result = resume.data;
    return <section className="confirm" aria-live="polite">
      {result?.receipt && <div className="seal"><div className="ring" /><div className="core"><CheckIcon strokeWidth={2.2} /></div></div>}
      <h1>{result?.orderId ? "Payment received" : result?.status === "expired" ? "Checkout expired" :
        result?.url ? "Your order is awaiting payment" : "Checking your payment"}</h1>
      {result?.receipt && <><p className="lede">Your payment of {money(result.receipt.totalCents)} is confirmed.</p>
        <div className="ordid">Order {result.orderId}</div>
        <div className="timeline"><div className="tl-t">Your delivery</div><div className="tl">
          {result.receipt.shipments.map(parcel => <div className="step" key={parcel.id}>
            <div className="lbl">Parcel from {parcel.store.name}</div>
            {parcel.estimatedDelivery && <div className="sub">Expected {new Date(parcel.estimatedDelivery).toLocaleDateString("en-US", { month: "short", day: "numeric" })}</div>}
          </div>)}
        </div></div>
        <button className="doneb" onClick={() => router.push("/orders")}>Track my order</button></>}
      {result?.url && <a className="doneb" href={result.url}>Continue payment at Stripe</a>}
      {result?.status === "expired" && <button className="doneb" onClick={() => {
        sessionStorage.removeItem(storageKey); location.assign("/checkout");
      }}>Return to checkout</button>}
      {resume.isError && <p role="alert">{resume.error.message} <button onClick={recoverSubmission}>Check again</button></p>}
      {notice && <p role="alert">{notice}</p>}
      {resume.error?.data?.code === "NOT_FOUND" && <button onClick={() => {
        sessionStorage.removeItem(storageKey); location.assign("/checkout");
      }}>Review basket</button>}
    </section>;
  }

  return (
    <>
      <div className="mobile-chrome">
        <PageHeader back="/cart" eyebrow="Checkout" title="Almost there" />
      </div>

      <div className="cart-layout">
        <div className="checkoutMain">
          <CheckoutSection step={1} title="Where it's going">
            <FormField label="Full name" value={name} onChange={setName} placeholder="Adaeze Okafor"
              invalid={invalid.name} message="Please enter your name" />
            <FormField label="Street address" value={street} onChange={setStreet} placeholder="1200 Heritage Lane"
              invalid={invalid.street} message="Please enter your address" />
            <div className="row2">
              <FormField label="City" value={city} onChange={setCity} placeholder="Houston"
                invalid={invalid.city} message="Required" />
              <FormField label="State" value={state} onChange={setState} placeholder="TX" maxLength={2}
                invalid={invalid.state} message="Req." />
            </div>
            <FormField label="ZIP code" value={zip} onChange={setZip} placeholder="77002" inputMode="numeric" maxLength={5}
              invalid={invalid.zip} message="Enter a 5-digit ZIP"
              right={zipValid ? <span className="ok"><CheckIcon /> Serviced</span> : undefined} />
          </CheckoutSection>

          {/* CART-6 — every parcel's arrival stated before payment. */}
          <CheckoutSection step={2} title="When it arrives">
            <div className="arrlist">
              {parcels.map((parcel) => (
                <div className="a" key={parcel.key}>
                  <div className="ic">
                    <TruckIcon />
                  </div>
                  <div className="m">
                    <div className="t">
                      From {parcel.storeName}
                      {parcel.chilled ? " · chilled" : ""}
                    </div>
                    <div className="s">
                      {parcel.lineCount} {parcel.lineCount === 1 ? "item" : "items"}{parcel.service && ` · ${parcel.service}`}
                    </div>
                  </div>
                  <div className="d">{dayShort(parcel.arrivesInDays)}</div>
                </div>
              ))}
            </div>
          </CheckoutSection>

          <CheckoutSection step={3} title="How you're paying">
            <p>You will enter your card details on the secure Stripe test checkout.</p>
          </CheckoutSection>
        </div>

        <div className="checkoutRail">
          <div className="cart-summary">
            <OrderSummary
              itemCount={count}
              sellerCount={sellerCount}
              parcelCount={parcels.length}
              subtotalLabel={money(subtotalCents)}
              shippingLabel={shippingCents === 0 ? "Free" : money(shippingCents)}
              coldPackLabel={coldPackCents > 0 ? money(coldPackCents) : undefined}
              coldParcelCount={coldParcelCount}
              totalLabel={money(totalCents)}
            />
          </div>
          <p>Estimated tax included: {money(taxCents)}</p>
          {(notice || quoteError) && <p role="alert">{notice || quoteError}</p>}
          {quoteError && <button onClick={() => setQuoteRevision(n => n + 1)}>Refresh quote</button>}
          <div className="dRailActions">
            <BigButton disabled={place.isPending || Boolean(formValid && !approved)} onClick={placeOrder}>
              {place.isPending ? "Placing your order…" : `Pay ${money(totalCents)}`}
            </BigButton>
            <div className="trust">
              <LockIcon /> Encrypted payment · money-back freshness guarantee
            </div>
          </div>
        </div>
      </div>

      <div className="cart-spacer" />

      <ActionBar summaryLeft="Total" summaryRight={<b>{money(totalCents)}</b>} trust="Encrypted payment">
        <BigButton disabled={place.isPending || Boolean(formValid && !approved)} onClick={placeOrder}>Pay {money(totalCents)}</BigButton>
      </ActionBar>
    </>
  );
}
