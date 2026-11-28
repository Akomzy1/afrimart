ALTER TABLE "Payment"
    ADD COLUMN "providerRefundedCents" INTEGER,
    ADD COLUMN "refundSyncToken" TEXT,
    ADD CONSTRAINT "Payment_providerRefundedCents_range"
        CHECK ("providerRefundedCents" BETWEEN 0 AND "buyerChargeCents");

CREATE UNIQUE INDEX "Payment_stripePaymentIntentId_key" ON "Payment"("stripePaymentIntentId");
