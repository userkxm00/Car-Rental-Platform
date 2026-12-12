/**
 * PHASE-09 / 09-A API contract: the booking payment intent, manual
 * payment records and the deposit hold. All amounts are integer minor
 * units of the booking currency (DZD for Release 1).
 */

export interface PaymentRecordInputBody {
  method: 'CASH' | 'BANK_TRANSFER' | 'OTHER_MANUAL';
  amountMinor: number;
  reference?: string;
  note?: string;
}

export interface PaymentRecordResponse {
  id: string;
  method: string;
  amountMinor: number;
  reference: string | null;
  note: string | null;
  status: 'PENDING_CONFIRMATION' | 'CONFIRMED' | 'VOIDED';
  recordedById: string | null;
  confirmedById: string | null;
  confirmedAt: string | null;
  createdAt: string;
}

export interface DepositHoldResponse {
  id: string;
  amountMinor: number;
  status: 'HELD' | 'RELEASED' | 'REFUNDED' | 'FORFEITED';
  releasedById: string | null;
  releasedAt: string | null;
  note: string | null;
}

// ── 09-C ─────────────────────────────────────────────────────────────────────

export interface RefundRecordInputBody {
  method: 'CASH' | 'BANK_TRANSFER' | 'OTHER_MANUAL';
  reason: 'CANCELLATION' | 'OVERPAYMENT' | 'GOODWILL' | 'DAMAGE_DEPOSIT' | 'OTHER';
  amountMinor: number;
  reference?: string;
  note?: string;
  paymentRecordId?: string;
}

export interface RefundRecordResponse {
  id: string;
  method: string;
  reason: string;
  amountMinor: number;
  reference: string | null;
  note: string | null;
  status: 'PENDING_CONFIRMATION' | 'CONFIRMED' | 'VOIDED';
  paymentRecordId: string | null;
  recordedById: string | null;
  confirmedById: string | null;
  confirmedAt: string | null;
  createdAt: string;
}

export interface AdjustmentInputBody {
  kind: 'CHARGE' | 'CREDIT';
  reason:
    'DAMAGE' | 'FUEL' | 'LATE_RETURN' | 'CLEANING' | 'CANCELLATION_FEE' | 'GOODWILL' | 'OTHER';
  amountMinor: number;
  note?: string;
}

export interface AdjustmentResponse {
  id: string;
  kind: 'CHARGE' | 'CREDIT';
  reason: string;
  amountMinor: number;
  note: string | null;
  status: 'APPLIED' | 'VOIDED';
  appliedById: string | null;
  voidedById: string | null;
  voidedAt: string | null;
  createdAt: string;
}

/** 09-C02 cancellation financial outcome; null while the booking lives. */
export interface CancellationOutcomeResponse {
  refundDueMinor: number;
  confirmedRefundMinor: number;
  outstandingRefundMinor: number;
}

export interface PaymentSummaryResponse {
  bookingId: string;
  currency: string;
  totalMinor: number;
  depositMinor: number;
  status: 'OPEN' | 'PARTIALLY_SETTLED' | 'SETTLED';
  paidMinor: number;
  outstandingMinor: number;
  records: PaymentRecordResponse[];
  depositHold: DepositHoldResponse | null;
  /** 09-C03/09-C04 applied adjustments and the extended collectible. */
  adjustments: { chargesMinor: number; creditsMinor: number };
  effectiveTotalMinor: number;
  /** 09-C01 confirmed / pending refund money. */
  refundedMinor: number;
  pendingRefundMinor: number;
  refundRecords: RefundRecordResponse[];
  adjustmentRecords: AdjustmentResponse[];
  /** 09-C02: present only for CANCELLED / NO_SHOW bookings. */
  cancellation: CancellationOutcomeResponse | null;
}
