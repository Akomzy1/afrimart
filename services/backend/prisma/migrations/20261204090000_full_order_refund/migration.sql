ALTER TABLE "RefundClaim" ADD COLUMN "fullOrder" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "reportedAmountCents" INTEGER;
CREATE UNIQUE INDEX "RefundClaim_full_order_once" ON "RefundClaim" ("orderId") WHERE "fullOrder";
CREATE TABLE "RefundPayoutOffset" (
  "claimId" TEXT NOT NULL REFERENCES "RefundClaim"("id") ON UPDATE CASCADE ON DELETE CASCADE,
  "payoutId" TEXT NOT NULL REFERENCES "Payout"("id") ON UPDATE CASCADE ON DELETE CASCADE,
  "amountCents" INTEGER NOT NULL CHECK ("amountCents" > 0),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("claimId", "payoutId")
);
CREATE INDEX "RefundPayoutOffset_payoutId_idx" ON "RefundPayoutOffset" ("payoutId");
