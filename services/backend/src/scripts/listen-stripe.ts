import Fastify from "fastify";
import { prisma } from "../db.js";
import { stripeRefundWebhook } from "../payments/refundWebhook.js";
import { startStripeTestListener } from "./stripeTestListener.js";

// Keep the CLI's temporary signing secret separate from deployed webhook secrets.
// The forwarding socket is restricted to loopback by startStripeTestListener.
const listener = await startStripeTestListener("local");
const app = Fastify({ logger: false });
try {
  await app.register(stripeRefundWebhook, { signingSecret: listener.secret });
  await app.ready();
  listener.attach(app);
  process.once("SIGINT", listener.close);
  process.once("SIGTERM", listener.close);
  console.log("Listening for local Stripe test checkouts and refunds.");
  await listener.stopped;
} finally {
  listener.close();
  await app.close();
  await prisma.$disconnect();
}
