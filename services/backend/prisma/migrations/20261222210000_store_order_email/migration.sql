-- No backfill from Stripe. Sellers opt in and confirm their own inbox.
ALTER TABLE "Store" ADD COLUMN "orderEmail" TEXT;
