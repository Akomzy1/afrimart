import { TRPCError } from "@trpc/server";
import Stripe from "stripe";
import { prisma } from "../db.js";
import { requirePayoutStripe } from "./transfers.js";

export function setupState(account: Stripe.Account) {
  const requirements = account.requirements;
  const ready = account.capabilities?.transfers === "active";
  if (requirements?.disabled_reason?.startsWith("rejected.") || requirements?.disabled_reason === "listed") {
    return { step: "restricted", canTransfer: false } as const;
  }
  if (requirements?.currently_due?.length || requirements?.past_due?.length || !account.details_submitted) {
    return { step: "continue", canTransfer: ready } as const;
  }
  return { step: ready ? "ready" : "review", canTransfer: ready } as const;
}

export async function connectedStatus(stripe: Stripe, accountId: string, storeId: string) {
  try {
    const account = await stripe.accounts.retrieve(accountId);
    if (account.id !== accountId || (account.metadata?.afrimart_store_id && account.metadata.afrimart_store_id !== storeId)) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Contact AfriMart to check this shop’s payout account." });
    }
    return setupState(account);
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Could not check the payout account with Stripe. Try again." });
  }
}

async function storeAccount(storeId: string) {
  return prisma.store.findUniqueOrThrow({
    where: { id: storeId }, select: { payoutAccountId: true, payoutSetupEmail: true },
  });
}

export async function payoutSetupStatus(storeId: string) {
  const store = await storeAccount(storeId);
  if (!store.payoutAccountId) return { step: store.payoutSetupEmail ? "continue" : "start", canTransfer: false } as const;
  return connectedStatus(requirePayoutStripe(), store.payoutAccountId, storeId);
}

export async function payoutSetupLink(storeId: string, email?: string) {
  const stripe = requirePayoutStripe();
  const origin = new URL(process.env.MERCHANT_APP_URL ?? "http://localhost:3001").origin;
  try {
    let store = await storeAccount(storeId);
    if (!store.payoutAccountId && !store.payoutSetupEmail && email) {
      await prisma.store.updateMany({ where: { id: storeId, payoutAccountId: null, payoutSetupEmail: null }, data: { payoutSetupEmail: email } });
      store = await storeAccount(storeId);
    }
    let id = store.payoutAccountId;
    if (!id) {
      if (!store.payoutSetupEmail) throw new TRPCError({ code: "BAD_REQUEST", message: "Enter the email you want to use with Stripe." });
      // All concurrent attempts for one store send identical parameters to Stripe.
      const contactEmail = store.payoutSetupEmail;
      const account = await stripe.v2.core.accounts.create({
        dashboard: "express", identity: { country: "us" }, contact_email: contactEmail,
        defaults: { responsibilities: { fees_collector: "application", losses_collector: "application" } },
        configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
        metadata: { afrimart_store_id: storeId },
      }, { idempotencyKey: "afrimart-connect-store-" + storeId, timeout: 30000 }).catch(async error => {
        if (error instanceof Stripe.errors.StripeError && error.statusCode === 400 &&
            (error.param === "contact_email" || (error.code === "invalid_fields" && error.message.includes("contact_email")))) {
          await prisma.store.updateMany({ where: { id: storeId, payoutAccountId: null, payoutSetupEmail: contactEmail }, data: { payoutSetupEmail: null } });
          throw new TRPCError({ code: "BAD_REQUEST", message: "Stripe could not use that email. Check the address and try again." });
        }
        throw error;
      });
      const saved = await prisma.store.updateMany({ where: { id: storeId, payoutAccountId: null }, data: { payoutAccountId: account.id } });
      id = saved.count ? account.id : (await storeAccount(storeId)).payoutAccountId;
    }
    if (!id) throw new Error("Store has no payout account");
    const status = await connectedStatus(stripe, id, storeId);
    if (status.step !== "continue") return { url: null };
    const link = await stripe.v2.core.accountLinks.create({
      account: id, use_case: { type: "account_onboarding", account_onboarding: {
        return_url: origin + "/?payoutSetup=return", refresh_url: origin + "/?payoutSetup=refresh",
      } },
    }, { timeout: 30000 });
    return { url: link.url };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Could not open Stripe payout setup. Please try again." });
  }
}
