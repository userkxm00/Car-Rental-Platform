-- 09-D02: the payment-provider webhook inbox. Append-only receipt log —
-- persistence precedes processing, and the (provider, external_event_id)
-- pair is unique so replays short-circuit (09-D04 idempotency). Money
-- never moves from a provider event directly: verification → idempotent
-- reconciliation → the internal 09-A payment pipeline (docs/43).

CREATE TYPE "PaymentProviderEventStatus" AS ENUM ('RECEIVED', 'PROCESSED', 'IGNORED', 'REJECTED');

CREATE TABLE "payment_provider_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenantId" UUID,
    "provider" TEXT NOT NULL,
    "externalEventId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "signatureValid" BOOLEAN NOT NULL,
    "status" "PaymentProviderEventStatus" NOT NULL,
    "processedAt" TIMESTAMP(3),
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_provider_events_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "payment_provider_events"
    ADD CONSTRAINT "payment_provider_events_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE UNIQUE INDEX "payment_provider_events_provider_externalEventId_key"
    ON "payment_provider_events"("provider", "externalEventId");

CREATE INDEX "payment_provider_events_tenantId_createdAt_idx"
    ON "payment_provider_events"("tenantId", "createdAt");
