ALTER TABLE "Payout"
    ADD COLUMN "transferDestination" TEXT,
    ADD COLUMN "transferRequestKey" TEXT,
    ADD COLUMN "transferDeductions" JSONB,
    ADD COLUMN "stripeTransferId" TEXT;

CREATE UNIQUE INDEX "Payout_stripeTransferId_key" ON "Payout"("stripeTransferId");
