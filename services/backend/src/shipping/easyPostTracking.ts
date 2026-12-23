import { createHmac, timingSafeEqual } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../db.js";
import { handleTrackingEvent } from "../notifications/pipeline.js";
import { drain } from "../notifications/outbox.js";
import { easyPost, sandboxEnabled, trackerSchema } from "./easyPostLabels.js";

const endpoint = "/webhooks/easypost";
const eventSchema = z.object({
  id: z.string().regex(/^evt_[a-zA-Z0-9]+$/), mode: z.literal("test"),
  description: z.enum(["tracker.created", "tracker.updated"]), result: trackerSchema,
});

async function applyScan(tracker: z.infer<typeof trackerSchema>, eventId: string) {
  const parcel = await prisma.shipment.findUnique({
    where: { easyPostTrackerId: tracker.id }, select: { id: true, orderId: true },
  });
  if (!parcel) return;
  const result = await handleTrackingEvent({
    provider: "easypost", providerEventId: "easypost:" + eventId, shipmentId: parcel.id,
    easyPost: { trackerId: tracker.id, shipmentId: tracker.shipment_id },
    status: tracker.status, occurredAt: new Date(tracker.updated_at),
    carrier: tracker.carrier, trackingNumber: tracker.tracking_code,
  });
  if (result.queued.length) {
    const key = result.shipmentStatus === "delivered" ? "email:delivered:" + parcel.orderId : "email:shipped:" + parcel.id;
    await drain(1, key).catch(() => undefined);
  }
}

export async function easyPostWebhook(server: FastifyInstance) {
  server.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
  server.post(endpoint, { bodyLimit: 512 * 1024 }, async (req, reply) => {
    const secret = process.env.EASYPOST_WEBHOOK_SECRET;
    if (!secret || !sandboxEnabled()) return reply.code(503).send();
    const stamp = req.headers["x-timestamp"];
    const signature = req.headers["x-hmac-signature-v2"];
    const age = typeof stamp === "string" ? Date.now() - Date.parse(stamp) : NaN;
    if (typeof signature !== "string" || !/^hmac-sha256-hex=[0-9a-f]{64}$/.test(signature) ||
        !Number.isFinite(age) || age > 60_000 || age < -30_000 || !Buffer.isBuffer(req.body) ||
        req.headers["x-path"] !== endpoint || req.url !== endpoint) return reply.code(401).send();
    const expected = createHmac("sha256", secret).update(stamp + "POST" + endpoint).update(req.body).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature.slice("hmac-sha256-hex=".length), "hex"))) return reply.code(401).send();
    let raw: unknown;
    try { raw = JSON.parse(req.body.toString("utf8")); } catch { return reply.code(400).send(); }
    const event = eventSchema.safeParse(raw);
    if (event.success) await applyScan(event.data.result, event.data.id);
    return reply.code(204).send();
  });
}

export async function pollTracker(id: string) {
  if (!/^trk_[a-zA-Z0-9]+$/.test(id)) throw new Error("Invalid tracker ID");
  const data = trackerSchema.safeParse(await easyPost("trackers/" + id));
  if (!data.success || data.data.id !== id) throw new Error("Unexpected test tracker");
  const tracker = data.data;
  await applyScan(tracker, ["poll", id, tracker.status, tracker.updated_at].join(":"));
  return tracker;
}

export async function runTrackingWorker(signal: AbortSignal) {
  while (!signal.aborted && sandboxEnabled()) {
    try {
      const due = await prisma.shipment.findMany({
        where: { nextTrackingAt: { lte: new Date() }, easyPostTrackerId: { not: null },
          status: { in: ["picked_up", "in_transit", "exception"] }, order: { status: { not: "cancelled" } } },
        orderBy: { nextTrackingAt: "asc" }, take: 20,
        select: { id: true, easyPostTrackerId: true, nextTrackingAt: true },
      });
      for (const row of due) {
        if (signal.aborted) return;
        const lease = await prisma.shipment.updateMany({ where: row,
          data: { nextTrackingAt: new Date(Date.now() + 10 * 60_000) } });
        if (lease.count) await pollTracker(row.easyPostTrackerId!).catch(() => {
          console.warn("EasyPost tracker unavailable. Retrying on the next scheduled check.");
        });
      }
    } catch { console.warn("Could not check pending EasyPost trackers."); }
    await delay(60_000, undefined, { signal, ref: false }).catch(() => undefined);
  }
}
