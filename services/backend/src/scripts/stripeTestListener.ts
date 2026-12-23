import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import { assertDevOnlyAllowed } from "../runtime.js";

const checkoutEvents = ["checkout.session.completed", "checkout.session.expired"];
const refundEvents = ["refund.created", "refund.updated", "refund.failed", "charge.refunded"];

// A verifier accepts only the Stripe objects it created. The standalone listener
// relies on the signed handler to match local reservations and payments.
export async function startStripeTestListener(scope: "verifier" | "finance" | "local" = "verifier") {
  assertDevOnlyAllowed();
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key?.startsWith("sk_test_")) throw new Error("A Stripe test key is required");
  const path = "/webhooks/stripe/refunds";
  const events = scope === "finance" ? refundEvents : scope === "local" ? [...checkoutEvents, ...refundEvents] : checkoutEvents;
  const sessions = new Set<string>();
  const intents = new Set<string>();
  const received = new Set<string>();
  let app: FastifyInstance | undefined;
  const http = createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== path || !app) { res.writeHead(404).end(); return; }
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const part of req) {
        length += part.length;
        if (length > 1024 * 1024) { res.writeHead(413).end(); return; }
        chunks.push(part);
      }
      const payload = Buffer.concat(chunks);
      const event = JSON.parse(payload.toString("utf8"));
      const checkout = checkoutEvents.includes(event.type);
      const id = checkout ? event.data?.object?.id : event.data?.object?.payment_intent;
      if (event.livemode !== false || event.account || !events.includes(event.type) ||
          typeof id !== "string" || !id.startsWith(checkout ? "cs_test_" : "pi_") ||
          (scope !== "local" && !(checkout ? sessions : intents).has(id))) {
        res.writeHead(204).end();
        return;
      }
      const server = app;
      const forward = () => server.inject({ method: "POST", url: path, headers: {
        "content-type": "application/json", "stripe-signature": String(req.headers["stripe-signature"] ?? ""),
      }, payload });
      let result = await forward();
      // The verifier uses a short-lived CLI endpoint. Redeliver one transient
      // failure with the original bytes and signature, never a fabricated event.
      if (scope === "verifier" && result.statusCode >= 500) {
        const code = result.body.match(/"code":"(P\d{4}|FST_ERR_\w+)"/)?.[1];
        console.warn("Retrying signed checkout event after HTTP", result.statusCode, code ?? "unclassified");
        await wait(1000);
        result = await forward();
      }
      if (result.statusCode === 204) {
        if (scope !== "local") received.add(id);
        console.log("Received and verified Stripe CLI event", event.type);
      } else console.warn("Webhook returned HTTP", result.statusCode);
      res.writeHead(result.statusCode).end();
    } catch { res.writeHead(400).end(); }
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("No local Stripe listener");
  const cli = spawn("stripe", ["listen", "--events", events.join(","),
    "--forward-to", "http://127.0.0.1:" + address.port + path], {
    env: { ...process.env, STRIPE_API_KEY: key }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  const stopped = new Promise<void>(resolve => cli.once("exit", () => resolve()));
  // Finish any signed requests before a verifier disconnects its database.
  const closed = new Promise<void>(resolve => http.once("close", () => resolve()));
  const close = () => { cli.kill(); http.close(); return closed; };
  try {
    const secret = await new Promise<string>((resolve, reject) => {
      const fail = () => reject(new Error("Stripe CLI listener did not start"));
      const timer = setTimeout(fail, 90000);
      cli.once("error", fail);
      cli.once("exit", fail);
      let output = "";
      function read(chunk: Buffer) {
        output = (output + chunk.toString()).slice(-2048);
        const match = output.match(/whsec_[A-Za-z0-9]+(?=\s|\[|\x1b)/);
        if (match) { clearTimeout(timer); resolve(match[0]); }
      }
      cli.stdout.on("data", read);
      cli.stderr.on("data", read);
      timer.unref();
    });
    console.log("Stripe sandbox forwarding ready.");
    return { secret, close, stopped, sessions, intents, received, attach(server: FastifyInstance) { app = server; } };
  } catch (error) {
    close();
    throw error;
  }
}
