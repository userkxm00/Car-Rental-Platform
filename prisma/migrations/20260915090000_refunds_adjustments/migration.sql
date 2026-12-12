-- PHASE-09 / 09-C refunds and financial adjustments. (09-C01)
-- refund_records mirrors the 09-A manual confirmation workflow so money
-- flows back to the customer only after staff confirmation, and the
-- confirmed refund sum can never exceed confirmed payments. (09-C03 /
-- 09-C04) financial_adjustments charges/credits extend the collectible
-- total of a payment intent without ever rewriting the immutable price
-- snapshot. Corrections void the row, nothing is edited in place
-- (docs/06 financial integrity).

ALTER TYPE "LedgerTransactionKind" ADD VALUE 'REFUND_CONFIRMED';
ALTER TYPE "LedgerTransactionKind" ADD VALUE 'REFUND_VOIDED';
ALTER TYPE "LedgerTransactionKind" ADD VALUE 'DEPOSIT_REFUNDED';
ALTER TYPE "LedgerTransactionKind" ADD VALUE 'DEPOSIT_FORFEITED';
ALTER TYPE "LedgerTransactionKind" ADD VALUE 'ADJUSTMENT_APPLIED';
ALTER TYPE "LedgerTransactionKind" ADD VALUE 'ADJUSTMENT_VOIDED';

CREATE TYPE "RefundReason" AS ENUM ('CANCELLATION', 'OVERPAYMENT', 'GOODWILL', 'DAMAGE_DEPOSIT', 'OTHER');
CREATE TYPE "RefundRecordStatus" AS ENUM ('PENDING_CONFIRMATION', 'CONFIRMED', 'VOIDED');
CREATE TYPE "AdjustmentKind" AS ENUM ('CHARGE', 'CREDIT');
CREATE TYPE "AdjustmentReason" AS ENUM ('DAMAGE', 'FUEL', 'LATE_RETURN', 'CLEANING', 'CANCELLATION_FEE', 'GOODWILL', 'OTHER');
CREATE TYPE "AdjustmentStatus" AS ENUM ('APPLIED', 'VOIDED');

CREATE TABLE "refund_records" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "bookingId" UUID NOT NULL,
    "method" "PaymentMethod" NOT NULL,
    "reason" "RefundReason" NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "reference" TEXT,
    "note" TEXT,
    "status" "RefundRecordStatus" NOT NULL DEFAULT 'PENDING_CONFIRMATION',
    "paymentRecordId" UUID,
    "recordedById" UUID,
    "confirmedById" UUID,
    "confirmedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "refund_records_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "financial_adjustments" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "bookingId" UUID NOT NULL,
    "kind" "AdjustmentKind" NOT NULL,
    "reason" "AdjustmentReason" NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "note" TEXT,
    "status" "AdjustmentStatus" NOT NULL DEFAULT 'APPLIED',
    "appliedById" UUID,
    "voidedById" UUID,
    "voidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "financial_adjustments_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "refund_records_bookingId_createdAt_idx" ON "refund_records"("bookingId", "createdAt");
CREATE INDEX "refund_records_tenantId_createdAt_idx" ON "refund_records"("tenantId", "createdAt");
CREATE INDEX "financial_adjustments_bookingId_createdAt_idx" ON "financial_adjustments"("bookingId", "createdAt");
CREATE INDEX "financial_adjustments_tenantId_createdAt_idx" ON "financial_adjustments"("tenantId", "createdAt");

ALTER TABLE "refund_records" ADD CONSTRAINT "refund_records_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "refund_records" ADD CONSTRAINT "refund_records_bookingId_fkey"
    FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "refund_records" ADD CONSTRAINT "refund_records_paymentRecordId_fkey"
    FOREIGN KEY ("paymentRecordId") REFERENCES "payment_records"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "refund_records" ADD CONSTRAINT "refund_records_recordedById_fkey"
    FOREIGN KEY ("recordedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "refund_records" ADD CONSTRAINT "refund_records_confirmedById_fkey"
    FOREIGN KEY ("confirmedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "financial_adjustments" ADD CONSTRAINT "financial_adjustments_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "financial_adjustments" ADD CONSTRAINT "financial_adjustments_bookingId_fkey"
    FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "financial_adjustments" ADD CONSTRAINT "financial_adjustments_appliedById_fkey"
    FOREIGN KEY ("appliedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "financial_adjustments" ADD CONSTRAINT "financial_adjustments_voidedById_fkey"
    FOREIGN KEY ("voidedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
