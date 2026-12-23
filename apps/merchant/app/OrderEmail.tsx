"use client";

import { useState } from "react";
import { trpc } from "@afrimart/api-client";

export function OrderEmail() {
  const utils = trpc.useUtils();
  const current = trpc.merchant.orderEmail.useQuery(undefined, { retry: false });
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [sentTo, setSentTo] = useState("");
  const [notice, setNotice] = useState("");
  function reset(message = "") {
    setCode("");
    setEmail("");
    setSentTo("");
    setNotice(message);
  }
  const request = trpc.merchant.requestOrderEmail.useMutation({
    onSuccess: (_, input) => { setSentTo(input.email); setCode(""); },
    onError: error => setNotice(error.message),
  });
  const confirm = trpc.merchant.confirmOrderEmail.useMutation({
    onSuccess: data => {
      utils.merchant.orderEmail.setData(undefined, data);
      reset("Order emails are on.");
    },
    onError: error => setNotice(error.message),
  });
  const disable = trpc.merchant.disableOrderEmail.useMutation({
    onSuccess: () => {
      utils.merchant.orderEmail.setData(undefined, { orderEmail: null });
      reset("Order emails are off.");
    },
    onError: error => setNotice(error.message),
  });
  const busy = request.isPending || confirm.isPending || disable.isPending;
  const active = current.data?.orderEmail;
  return (
    <details className="b-in support payout mr-order-email">
      <summary>Order emails{current.data && (active ? " · On" : " · Off")}</summary>
      <p>Get new orders, cancellations, refunds and delivery updates by email. Your Stripe email stays the same.</p>
      {current.isLoading && <p role="status">Checking your settings…</p>}
      {current.isError && <button type="button" className="mr-bigbtn ghost" onClick={() => current.refetch()}>Try again</button>}
      {active && <p>Sending to <strong>{active}</strong></p>}
      {current.data && <form onSubmit={event => {
        event.preventDefault();
        if (busy) return;
        setNotice("");
        if (sentTo) confirm.mutate({ email: sentTo, code });
        else request.mutate({ email: email.trim() });
      }}>
        {sentTo ? <>
          <label htmlFor="order-code">Enter the 6-digit code sent to {sentTo}</label>
          <input id="order-code" autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{6}"
            maxLength={6} required value={code} disabled={busy} onChange={e => setCode(e.target.value)} />
          <button className="mr-bigbtn ghost" disabled={busy}>{busy ? "Verifying…" : "Verify email"}</button>
          <button className="mr-bigbtn ghost" type="button" disabled={busy} onClick={() => {
            setSentTo(""); setNotice(""); setCode("");
          }}>Change email or request a new code</button>
        </> : <>
          <label htmlFor="order-email">{active ? "Change order email" : "Email for orders"}</label>
          <input id="order-email" type="email" autoComplete="email" maxLength={254} required
            value={email} disabled={busy} onChange={e => setEmail(e.target.value)} />
          <button className="mr-bigbtn ghost" disabled={busy}>{request.isPending ? "Sending…" : "Send verification code"}</button>
        </>}
      </form>}
      {active && <button type="button" className="mr-bigbtn ghost" disabled={busy}
        onClick={() => disable.mutate()}>Turn off order emails</button>}
      {notice && <p role="status">{notice}</p>}
    </details>
  );
}
