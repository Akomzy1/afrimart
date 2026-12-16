CREATE TABLE "CheckoutAttempt" (
  "id" TEXT PRIMARY KEY,
  "buyerId" TEXT NOT NULL REFERENCES "Buyer"("id"),
  "requestId" TEXT NOT NULL,
  "fingerprint" TEXT NOT NULL,
  "sessionId" TEXT NOT NULL UNIQUE,
  "totalCents" INTEGER NOT NULL,
  "snapshot" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'open',
  "orderId" TEXT UNIQUE REFERENCES "Order"("id"),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("buyerId", "requestId")
);
