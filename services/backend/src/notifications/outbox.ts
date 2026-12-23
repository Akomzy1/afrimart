import { setTimeout as delay } from "node:timers/promises";
import type { Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "../db.js";
import { getSenders } from "./senders.js";
import { deliverMerchantAlert, merchantAlertTemplates } from "./merchantAlerts.js";

/**
 * The transactional outbox.
 *
 * Notifications are written in the same transaction as the state change that
 * causes them, and sent only once that transaction has committed. That gives
 * two properties neither a direct send nor a post-hoc send can offer:
 *
 *   - A rolled-back change cannot notify anyone. Sending inline would email a
 *     buyer about an order that then failed to save.
 *   - A crash between commit and send loses nothing. The row is still
 *     `pending` and the next drain picks it up.
 *
 * Duplicate suppression is the unique constraint on `dedupeKey`, not a check
 * in application code: "one email per parcel per state" survives concurrent
 * callers and retries only if the database enforces it.
 */

type Tx = Prisma.TransactionClient | PrismaClient;

export interface OutboxEntry {
  channel: "email" | "push" | "sms";
  template: string;
  recipient: string;
  subject: string;
  body: string;
  /** Stable across retries: channel + subject of the event, never a timestamp. */
  dedupeKey: string;
  orderId?: string;
  shipmentId?: string;
}

/**
 * Queues a notification inside the caller's transaction. Returns false when
 * one already exists for this dedupe key, which is the normal outcome for a
 * replayed webhook and not an error.
 */
export async function enqueue(tx: Tx, entry: OutboxEntry): Promise<boolean> {
  const inserted = await tx.notification.createMany({ data: entry, skipDuplicates: true });
  return inserted.count === 1;
}

export interface DrainResult {
  sent: number;
  failed: number;
  suppressed: number;
  byTemplate: Record<string, number>;
}

/**
 * Sends everything pending. Called after a transaction commits, and safe to
 * call repeatedly — a failed send stays pending and is retried next time.
 */
export async function drain(limit = 100, dedupeKey?: string, orderId?: string, emailOnly = false): Promise<DrainResult> {
  const senders = getSenders();
  const pending = await prisma.notification.findMany({
    where: { status: "pending", dedupeKey, orderId, ...(emailOnly && { channel: "email" as const }), OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }] },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: limit,
  });

  const result: DrainResult = { sent: 0, failed: 0, suppressed: 0, byTemplate: {} };

  for (const n of pending) {
    if (merchantAlertTemplates.includes(n.template)) {
      const outcome = await deliverMerchantAlert(n.id).catch(() => "failed" as const);
      if (outcome) {
        result[outcome]++;
        result.byTemplate[n.template] = (result.byTemplate[n.template] ?? 0) + 1;
      }
      continue;
    }
    // An immediate drain and a retry worker can see the same email. Claim it
    // atomically and let an interrupted attempt expire without holding a DB lock.
    const leaseUntil = new Date(Date.now() + 5 * 60_000);
    if (n.channel === "email") {
      if (senders.email.name === "disabled") continue;
      const lease = await prisma.notification.updateMany({
        where: { id: n.id, status: "pending", nextAttemptAt: n.nextAttemptAt },
        data: { nextAttemptAt: leaseUntil },
      });
      if (!lease.count) continue;
    }
    const owned = { id: n.id, ...(n.channel === "email" && { nextAttemptAt: leaseUntil }) };
    try {
      if (n.channel === "email") {
        if (n.template.startsWith("seller-")) {
          // Never reroute an older order to a newly added inbox.
          const parcel = n.shipmentId && n.orderId && await prisma.shipment.findFirst({
            where: { id: n.shipmentId, orderId: n.orderId, store: { orderEmail: n.recipient } },
            select: { storeId: true },
          });
          const stale = !parcel || (n.template === "seller-order-confirmed" &&
            !await prisma.shipment.count({ where: { storeId: parcel.storeId, orderId: n.orderId!,
              status: "pending", order: { status: { not: "cancelled" } } } }));
          if (stale) {
            await prisma.notification.updateMany({ where: owned, data: { status: "suppressed",
              lastError: "Seller inbox or order state changed.", nextAttemptAt: null } });
            result.suppressed++;
            continue;
          }
        }
        await senders.email.send({ to: n.recipient, subject: n.subject, html: n.body, idempotencyKey: "afrimart/" + n.id });
      } else if (n.channel === "push") {
        const accepted = await senders.push.send({ storeId: n.recipient, title: n.subject, body: n.body });
        if (!accepted) throw new Error("Push service unavailable.");
      } else {
        // NTF-4 — SMS stays off until 10DLC clears. Recorded as suppressed
        // rather than sent, so the counts never overstate what reached anyone.
        await senders.sms.send({ to: n.recipient, body: n.body });
        if (!senders.sms.enabled) {
          await prisma.notification.update({
            where: { id: n.id },
            data: { status: "suppressed", sentAt: new Date() },
          });
          result.suppressed++;
          result.byTemplate[n.template] = (result.byTemplate[n.template] ?? 0) + 1;
          continue;
        }
      }

      await prisma.notification.updateMany({
        where: owned,
        data: { status: "sent", lastError: null, nextAttemptAt: null, sentAt: new Date(), attempts: { increment: 1 } },
      });
      result.sent++;
      result.byTemplate[n.template] = (result.byTemplate[n.template] ?? 0) + 1;
    } catch {
      const exhausted = n.channel === "email" && n.attempts >= 7;
      await prisma.notification.updateMany({
        where: owned,
        data: { attempts: { increment: 1 }, status: exhausted ? "failed" : "pending",
          nextAttemptAt: n.channel === "email" && !exhausted ? new Date(Date.now() + 30_000 * 2 ** n.attempts) : null,
          lastError: "Notification delivery failed." },
      });
      result.failed++;
    }
  }

  return result;
}

export async function runEmailWorker(signal: AbortSignal) {
  while (!signal.aborted) {
    try {
      if (getSenders().email.name !== "disabled") await drain(25, undefined, undefined, true);
    } catch { console.warn("Could not check pending order emails. Retrying."); }
    await delay(5000, undefined, { signal, ref: false }).catch(() => undefined);
  }
}
