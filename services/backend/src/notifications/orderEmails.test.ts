import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultEmailSender } from "./senders.js";
import { renderEmail } from "./render.js";

test("email requires explicit activation and never falls back to file delivery on production", () => {
  const configured = { RESEND_API_KEY: "test-token", EMAIL_FROM: "orders@example.test" };
  assert.equal(defaultEmailSender(configured).name, "file");
  assert.equal(defaultEmailSender({ NODE_ENV: "production" }).name, "disabled");
  assert.equal(defaultEmailSender({ DATABASE_URL: "postgresql://remote.example.test/orders" }).name, "disabled");
  assert.throws(() => defaultEmailSender({ EMAIL_ENABLED: "yes" }), /EMAIL_FROM/);
  assert.throws(() => defaultEmailSender({ ...configured, EMAIL_ENABLED: "yes", EMAIL_FROM: "from\ncopy" }));
  assert.equal(defaultEmailSender({ ...configured, EMAIL_ENABLED: "yes" }).name, "resend");
});

test("Resend receives one recipient and a stable key, and rejects unconfirmed delivery", async t => {
  const sender = defaultEmailSender({ EMAIL_ENABLED: "yes", RESEND_API_KEY: "test-token", EMAIL_FROM: "orders@example.test" });
  const message = { to: "shop@example.test", html: "<p>Order</p>", subject: "Order", idempotencyKey: "afrimart/test" };
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://api.resend.com/emails");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("Idempotency-Key"), message.idempotencyKey);
    assert.equal(headers.get("Authorization"), "Bearer test-token");
    assert.deepEqual(JSON.parse(String(init.body)), {
      from: "orders@example.test", to: [message.to], subject: "Order", html: message.html,
    });
    calls++;
    if (calls === 1) return new Response("sensitive provider error", { status: 503 });
    return Response.json(calls === 2 ? {} : { id: "ok" });
  });
  await assert.rejects(sender.send(message), { message: "Email delivery failed (HTTP 503)" });
  await assert.rejects(sender.send(message), /not confirmed/);
  await sender.send(message);
  assert.equal(calls, 3);
});

test("order HTML escapes snapshots, tracking and references and uses the correct app", async t => {
  const previous = process.env;
  process.env = { ...previous, BUYER_APP_URL: "https://buyer.example.test", MERCHANT_APP_URL: "https://shop.example.test" };
  t.after(() => { process.env = previous; });
  const data = { orderId: "a/b", orderRef: "AM-<ref>", storeName: "Food & Co",
    carrier: "USPS", trackingNumber: "<scan>", items: [{
      name: "<img src=x>", subtitle: "Palm & nut", lineTotal: "$12.00", quantityLine: "2 × $6.00",
    }] };
  const html = await renderEmail("parcel-shipped-1-of-3", data);
  assert(html.includes("https://buyer.example.test/account/orders/a%2Fb"));
  assert(html.includes("USPS · &lt;scan&gt;"));
  assert(html.includes("AM-&lt;ref&gt;"));
  assert(html.includes("&lt;img src=x&gt;"));
  assert(html.includes("Palm &amp; nut"));
  assert.doesNotMatch(html, /<img|<ref>|<scan>|shop\.example/);
  const seller = await renderEmail("seller-shipped", data);
  assert(seller.includes("Food &amp; Co"));
  assert(seller.includes("https://shop.example.test/"));
  assert(!seller.includes("buyer.example.test"));
  process.env.MERCHANT_APP_URL = "javascript:alert(1)";
  assert(!(await renderEmail("seller-order-confirmed", data)).includes("href="));
});
