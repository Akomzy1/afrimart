ALTER TABLE "Shipment"
    ADD COLUMN "easyPostShipmentId" TEXT,
    ADD COLUMN "easyPostTrackerId" TEXT,
    ADD COLUMN "trackingUrl" TEXT,
    ADD COLUMN "carrierStatus" TEXT,
    ADD COLUMN "carrierUpdatedAt" TIMESTAMP(3),
    ADD COLUMN "nextTrackingAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "Shipment_easyPostShipmentId_key" ON "Shipment"("easyPostShipmentId");
CREATE UNIQUE INDEX "Shipment_easyPostTrackerId_key" ON "Shipment"("easyPostTrackerId");
CREATE INDEX "Shipment_nextTrackingAt_idx" ON "Shipment"("nextTrackingAt");
