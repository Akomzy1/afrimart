import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PrismaClient } from "@prisma/client";
import { assertDevOnlyAllowed } from "../runtime.js";

const schema = "email_test_" + randomUUID().replaceAll("-", "");
const source = new PrismaClient();
let db: PrismaClient | undefined;
let created = false;
let stage = "preflight";

async function verify() {
  assertDevOnlyAllowed();
  const url = new URL(process.env.DATABASE_URL!);
  assert(["localhost", "127.0.0.1"].includes(url.hostname) && process.env.NODE_ENV !== "production");
  assert(/^email_test_[a-f0-9]{32}$/.test(schema));
  stage = "migrations";
  await source.$executeRawUnsafe('CREATE SCHEMA "' + schema + '"');
  created = true;
  url.searchParams.set("schema", schema);
  Object.assign(process.env, { DATABASE_URL: url.href, SMS_ENABLED: "no", EMAIL_ENABLED: "no",
    EASYPOST_API_KEY: "", EASYPOST_ORIGINS: "", STRIPE_SECRET_KEY: "", RESEND_API_KEY: "",
    BUYER_APP_URL: "https://buyer.example.test", MERCHANT_APP_URL: "https://seller.example.test" });
  const engine = resolve("../../node_modules/@prisma/engines/schema-engine-windows.exe");
  execFileSync(process.execPath, [createRequire(import.meta.url).resolve("prisma"), "migrate", "deploy"], {
    stdio: "pipe", windowsHide: true,
    env: { ...process.env, ...(existsSync(engine) && { PRISMA_SCHEMA_ENGINE_BINARY: engine }) },
  });
  const { prisma } = await import("../db.js");
  db = prisma;
  const [current] = await prisma.$queryRaw<{ name: string }[]>`SELECT current_schema()::text AS name`;
  assert.equal(current?.name, schema);
  stage = "seller settings";
  const { callerFor } = await import("./callers.js");
  const { setSenders, MemoryEmailSender, FileEmailSender, MemoryPushSender, DisabledSmsSender } = await import("../notifications/senders.js");
  const { setRefundIssuer, LocalRefundIssuer } = await import("../payments/refunds.js");
  const { queueOrderConfirmation, handleTrackingEvent } = await import("../notifications/pipeline.js");
  const { drain } = await import("../notifications/outbox.js");
  const codes = new MemoryEmailSender();
  setSenders({ email: codes, push: new MemoryPushSender(), sms: new DisabledSmsSender() });
  setRefundIssuer(new LocalRefundIssuer());
  const hub = await prisma.hubMetro.create({ data: { name: "Houston", state: "TX" } });
  async function shop(name: string) {
    const store = await prisma.store.create({ data: { name, ownerName: "Test", sellerType: "store",
      onboardingStatus: "live", verificationStatus: "verified", hubMetroId: hub.id,
      ownerPhoneVerifiedAt: new Date(), payoutSetupEmail: "payout-only@example.test" } });
    const api = callerFor({ identity: "store:" + store.id }).merchant;
    assert.equal((await api.orderEmail()).orderEmail, null);
    return { id: store.id, api };
  }
  const a = await shop("Palm Pantry");
  const b = await shop("Lagos Market");
  const first = "palm@example.test";
  const second = "lagos@example.test";
  for (const [seller, email] of [[a, first], [b, second]] as const) {
    await seller.api.requestOrderEmail({ email });
    const message = codes.captured.at(-1)!;
    assert.equal(message.to, email);
    const code = message.html.match(/<strong>(\d{6})<\/strong>/)?.[1];
    assert(code);
    const input = { email, code };
    await assert.rejects((seller === a ? b : a).api.confirmOrderEmail(input));
    assert.equal((await seller.api.confirmOrderEmail(input)).orderEmail, email);
    await assert.rejects(seller.api.confirmOrderEmail(input));
  }
  console.log("Verified inbox ownership, isolation and single-use codes.");
  const folder = resolve(".mail", "qa", schema);
  const email = new FileEmailSender(folder);
  setSenders({ email });
  const buyer = await prisma.buyer.create({ data: { email: "buyer@example.test" } });
  stage = "fixtures";
  const parcels = await Promise.all([a, b].map(async (store, i) => {
    const name = i ? "Ofada Rice" : "Jasmine Rice";
    const priceCents = i ? 1500 : 2500;
    const product = await prisma.canonicalProduct.create({ data: { canonicalName: name, shortDescription: "Rice",
      usedDescription: "Pantry", category: "Rice", cuisine: "African", images: [], packSize: "16 oz",
      temperatureClass: "ambient", shippingWeightOz: 16 } });
    const listing = await prisma.listing.create({ data: { canonicalProductId: product.id, storeId: store.id,
      temperatureClass: "ambient", shippingWeightOz: 16, priceCents } });
    return { storeId: store.id, temperatureClass: "ambient" as const, items: { create: {
      listingId: listing.id, canonicalProductId: product.id, nameSnapshot: name, categorySnapshot: "Rice",
      packSizeSnapshot: "16 oz", unitPriceCents: priceCents, lineTotalCents: priceCents, quantity: 1,
    } } };
  }));
  const sale = () => prisma.order.create({ data: { buyerId: buyer.id, totalCents: 5952,
    shippingCents: 1602, taxCents: 350, shipments: { create: parcels },
    payment: { create: { buyerChargeCents: 5952, stripePaymentIntentId: "pi_fixture_" + randomUUID(), status: "succeeded" } },
  }, include: { shipments: true } });
  const send = (id: string) => drain(50, undefined, id, true);
  const inbox = (to: string) => email.captured.filter(m => m.to === to);
  stage = "confirmation";
  const order = await sale();
  for (let i = 0; i < 2; i++) await prisma.$transaction(tx => queueOrderConfirmation(tx, order.id));
  await Promise.all([send(order.id), send(order.id)]);
  assert.equal(email.captured.length, 3);
  assert.match(inbox(first)[0]!.html, /Jasmine Rice/);
  assert.match(inbox(second)[0]!.html, /Ofada Rice/);
  const confirmation = inbox(buyer.email)[0]!.html;
  for (const detail of ["$59.52", "Jasmine Rice", "Ofada Rice", order.id]) assert(confirmation.includes(detail));
  console.log("Duplicate confirmation and parallel workers produced one receipt per inbox.");

  stage = "delivery";
  for (const [i, parcel] of order.shipments.entries()) {
    for (const status of ["picked_up", "delivered"]) {
      const event = { provider: "simulated", providerEventId: randomUUID(), shipmentId: parcel.id, status,
        carrier: "USPS", trackingNumber: "TEST123" + i, occurredAt: new Date() };
      await handleTrackingEvent(event);
      await handleTrackingEvent(event);
      await send(order.id);
    }
    assert.equal(inbox(buyer.email).filter(m => m.subject.includes("arrived")).length, i);
  }
  assert.equal(inbox(buyer.email).filter(m => m.html.includes("TEST123")).length, 2);
  assert.equal(inbox(first).length, 3);
  assert.equal(inbox(second).length, 3);
  console.log("Two tracking notices and a single completed delivery for the buyer.");

  async function staff(role: "operations" | "finance") {
    const user = await prisma.staffUser.create({ data: { name: "Test", email: role + "@example.test",
      role, passwordHash: "disabled-fixture" } });
    return callerFor({ staff: { staffUserId: user.id, role, email: user.email, name: user.name,
      sessionId: "test", mfaVerified: true, mfaEnrolled: true } }).admin;
  }
  const ops = await staff("operations");
  const finance = await staff("finance");
  for (const full of [false, true]) {
    stage = full ? "cancellation" : "decline";
    const saleOrder = await sale();
    const shipmentId = saleOrder.shipments.find(s => s.storeId === b.id)!.id;
    const before: number = email.captured.length;
    if (full) await ops.interveneShipment({ shipmentId, action: "cancel_order" });
    else await b.api.decline({ shipmentId, reason: "Out of stock" });
    await send(saleOrder.id);
    const recipients = full ? [first, second, buyer.email] : [second, buyer.email];
    assert.deepEqual(email.captured.slice(before).map(m => m.to).sort(), recipients.sort());
    assert(email.captured.slice(before).every(m => m.subject.includes(full ? "cancelled" : "declined")));
    stage += " refund";
    const claim = await prisma.refundClaim.findFirstOrThrow({ where: { orderId: saleOrder.id } });
    const input = { claimId: claim.id, decision: "approve" as const, expectedRefundCents: claim.amountCents,
      recoveryTarget: "platform" as const };
    await finance.resolveRefundClaim(input);
    await finance.resolveRefundClaim(input);
    await send(saleOrder.id);
    const receipts = email.captured.slice(before + recipients.length);
    assert.deepEqual(receipts.map(m => m.to).sort(), recipients.sort());
    assert(receipts.find(m => m.to === buyer.email)?.subject.includes("$" + (claim.amountCents / 100).toFixed(2)));
    console.log("Verified recipients and refund amount for", stage);
  }
  stage = "retry and opt-out";
  const retry = await sale();
  const before: number = email.captured.length;
  await prisma.$transaction(tx => queueOrderConfirmation(tx, retry.id));
  const keys = new Set<string>();
  setSenders({ email: { name: "offline", async send(message) {
    keys.add(message.idempotencyKey!);
    throw new Error("temporary failure");
  } } });
  assert.equal((await send(retry.id)).failed, 3);
  assert.equal((await send(retry.id)).failed, 0);
  await a.api.disableOrderEmail();
  await prisma.notification.updateMany({ where: { orderId: retry.id }, data: { nextAttemptAt: null } });
  setSenders({ email });
  assert.equal((await send(retry.id)).suppressed, 1);
  assert.deepEqual(email.captured.slice(before).map(m => m.to).sort(), [buyer.email, second].sort());
  for (const message of email.captured.slice(before)) assert(keys.has(message.idempotencyKey!));
  assert.equal(inbox("payout-only@example.test").length, 0);
  for (const m of inbox(first)) assert.doesNotMatch(m.html, /Lagos Market|Ofada Rice|59\.52|buyer@example/);
  for (const m of inbox(second)) assert.doesNotMatch(m.html, /Palm Pantry|Jasmine Rice|59\.52|buyer@example/);
  console.log("Verified seller privacy, retry keys, backoff and opt-out.");

  // Self-contained gallery. Only synthetic transactional messages, never verification codes.
  const previews = email.captured.slice(0, before).map(m => ({ to: m.to, subject: m.subject, html: m.html }));
  await writeFile(resolve(folder, "index.html"), `<!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1"><title>AfriMart · Email previews</title>
    <style>body{margin:0;background:#f5f2e9;font:16px Arial;color:#1f3d2b}header{background:#1f3d2b;color:white;padding:18px}
    main,header div{max-width:790px;margin:auto}main{padding:18px}select{padding:12px;width:100%;font:inherit;border-radius:8px}
    iframe{width:100%;height:75vh;border:none}strong{font:700 22px Georgia;color:#f6c575}label{display:block;margin-bottom:8px}</style>
    <header><div><strong>AfriMart</strong> &nbsp; Email previews · Test data only</div></header>
    <main><label for="mail">Choose an email to preview. Links use test addresses.</label><select id="mail"></select>
    <iframe sandbox title="Email preview"></iframe></main>
    <script>const messages=${JSON.stringify(previews).replaceAll("<", "\\u003c")};
    const select=document.querySelector('select');
    messages.forEach((m,i)=>select.add(new Option(m.to+' · '+m.subject,i)));
    select.onchange=()=>document.querySelector('iframe').srcdoc=messages[select.value].html;
    select.onchange();</script></html>`);
  console.log("Local previews:", previews.length, resolve(folder, "index.html"));
}

try {
  await verify();
} catch (error) {
  const e = error as { name?: string; code?: string; stack?: string };
  console.error("Email check failed", stage, e.name, e.code, e.stack?.match(/verify-email\.ts:\d+/)?.[0]);
  process.exitCode = 1;
} finally {
  await db?.$disconnect();
  if (created && /^email_test_[a-f0-9]{32}$/.test(schema)) {
    await source.$executeRawUnsafe('DROP SCHEMA "' + schema + '" CASCADE');
    console.log("Removed isolated email schema.");
  }
  await source.$disconnect();
}
