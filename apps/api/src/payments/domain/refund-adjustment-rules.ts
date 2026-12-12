import { MAX_MONEY_MINOR } from '../../pricing/domain/money';
import { isPaymentMethod, type PaymentMethodValue } from './payment-rules';

/**
 * PHASE-09 / 09-C domain rules: refund records (09-C01), the
 * cancellation financial outcome (09-C02), damage settlement charges
 * (09-C03) and manual adjustments (09-C04) with their approval boundary
 * (09-C05). Pure functions only — money stays in integer minor units;
 * confirmed money is never edited or deleted, corrections void.
 */

// ---- eligibility -------------------------------------------------------------

/**
 * Refunds and adjustments only exist where money can exist: committed
 * bookings (09-A04) plus cancelled/no-show bookings whose already
 * confirmed money still needs a documented financial outcome (09-C02).
 */
export const REFUND_ELIGIBLE_BOOKING_STATUSES = [
  'CONFIRMED',
  'READY_FOR_PICKUP',
  'ACTIVE',
  'RETURN_PENDING',
  'RETURNED',
  'SETTLEMENT_PENDING',
  'COMPLETED',
  'CANCELLED',
  'NO_SHOW',
] as const;

export function isRefundEligibleStatus(status: string): boolean {
  return (REFUND_ELIGIBLE_BOOKING_STATUSES as readonly string[]).includes(status);
}

/** Post-use charges (damage, fuel, late return, cleaning) need the rental back. */
export const POST_USE_BOOKING_STATUSES = ['RETURNED', 'SETTLEMENT_PENDING', 'COMPLETED'] as const;

export function isPostUseStatus(status: string): boolean {
  return (POST_USE_BOOKING_STATUSES as readonly string[]).includes(status);
}

// ---- catalogs -----------------------------------------------------------------

export const REFUND_REASONS = [
  'CANCELLATION',
  'OVERPAYMENT',
  'GOODWILL',
  'DAMAGE_DEPOSIT',
  'OTHER',
] as const;
export type RefundReasonValue = (typeof REFUND_REASONS)[number];

export const ADJUSTMENT_KINDS = ['CHARGE', 'CREDIT'] as const;
export type AdjustmentKindValue = (typeof ADJUSTMENT_KINDS)[number];

export const ADJUSTMENT_REASONS = [
  'DAMAGE',
  'FUEL',
  'LATE_RETURN',
  'CLEANING',
  'CANCELLATION_FEE',
  'GOODWILL',
  'OTHER',
] as const;
export type AdjustmentReasonValue = (typeof ADJUSTMENT_REASONS)[number];

export const ADJUSTMENT_STATUSES = ['APPLIED', 'VOIDED'] as const;
export const REFUND_RECORD_STATUSES = ['PENDING_CONFIRMATION', 'CONFIRMED', 'VOIDED'] as const;

/**
 * 09-C03/09-C04: reason → booking-state gating. Post-use charges open
 * only after the rental returned; a cancellation fee belongs to
 * cancelled/no-show bookings; goodwill and misc follow the general
 * refund-eligibility window.
 */
export function isAdjustmentReasonEligible(
  reason: AdjustmentReasonValue,
  bookingStatus: string,
): boolean {
  if (!isRefundEligibleStatus(bookingStatus)) {
    return false;
  }
  if (
    reason === 'DAMAGE' ||
    reason === 'FUEL' ||
    reason === 'LATE_RETURN' ||
    reason === 'CLEANING'
  ) {
    return isPostUseStatus(bookingStatus);
  }
  if (reason === 'CANCELLATION_FEE') {
    return bookingStatus === 'CANCELLED' || bookingStatus === 'NO_SHOW';
  }
  return true;
}

// ---- input validation ---------------------------------------------------------

export const REFUND_REASON_REQUIRED = true;
export const PAYMENT_NOTE_MAX_LOCAL = 500;

export interface RefundRecordInput {
  method: PaymentMethodValue;
  reason: RefundReasonValue;
  amountMinor: number;
  reference: string | null;
  note: string | null;
}

/** 09-C01: mirrors the 09-A record boundary; the reason is mandatory. */
export function validateRefundInput(input: unknown): RefundRecordInput | null {
  if (input === null || typeof input !== 'object') {
    return null;
  }
  const candidate = input as {
    method?: unknown;
    reason?: unknown;
    amountMinor?: unknown;
    reference?: unknown;
    note?: unknown;
  };
  if (!isPaymentMethod(candidate.method)) {
    return null;
  }
  if (
    typeof candidate.reason !== 'string' ||
    !(REFUND_REASONS as readonly string[]).includes(candidate.reason)
  ) {
    return null;
  }
  const amount = candidate.amountMinor;
  if (
    typeof amount !== 'number' ||
    !Number.isInteger(amount) ||
    amount <= 0 ||
    amount > MAX_MONEY_MINOR
  ) {
    return null;
  }
  if (
    candidate.reference !== undefined &&
    candidate.reference !== null &&
    typeof candidate.reference !== 'string'
  ) {
    return null;
  }
  if (
    candidate.note !== undefined &&
    candidate.note !== null &&
    typeof candidate.note !== 'string'
  ) {
    return null;
  }
  const reference =
    candidate.reference === undefined || candidate.reference === null
      ? null
      : candidate.reference.trim();
  const note =
    candidate.note === undefined || candidate.note === null ? null : candidate.note.trim();
  if (candidate.method === 'BANK_TRANSFER') {
    if (reference === null || reference.length === 0 || reference.length > 120) {
      return null;
    }
  }
  if (reference !== null && reference.length > 120) {
    return null;
  }
  if (note !== null && note.length > PAYMENT_NOTE_MAX_LOCAL) {
    return null;
  }
  return {
    method: candidate.method,
    reason: candidate.reason as RefundReasonValue,
    amountMinor: amount,
    reference,
    note,
  };
}

export interface AdjustmentInput {
  kind: AdjustmentKindValue;
  reason: AdjustmentReasonValue;
  amountMinor: number;
  note: string | null;
}

/** 09-C03/09-C04. */
export function validateAdjustmentInput(input: unknown): AdjustmentInput | null {
  if (input === null || typeof input !== 'object') {
    return null;
  }
  const candidate = input as {
    kind?: unknown;
    reason?: unknown;
    amountMinor?: unknown;
    note?: unknown;
  };
  if (
    typeof candidate.kind !== 'string' ||
    !(ADJUSTMENT_KINDS as readonly string[]).includes(candidate.kind)
  ) {
    return null;
  }
  if (
    typeof candidate.reason !== 'string' ||
    !(ADJUSTMENT_REASONS as readonly string[]).includes(candidate.reason)
  ) {
    return null;
  }
  const amount = candidate.amountMinor;
  if (
    typeof amount !== 'number' ||
    !Number.isInteger(amount) ||
    amount <= 0 ||
    amount > MAX_MONEY_MINOR
  ) {
    return null;
  }
  if (
    candidate.note !== undefined &&
    candidate.note !== null &&
    typeof candidate.note !== 'string'
  ) {
    return null;
  }
  const note =
    candidate.note === undefined || candidate.note === null ? null : candidate.note.trim();
  if (note !== null && note.length > PAYMENT_NOTE_MAX_LOCAL) {
    return null;
  }
  return {
    kind: candidate.kind as AdjustmentKindValue,
    reason: candidate.reason as AdjustmentReasonValue,
    amountMinor: amount,
    note,
  };
}

// ---- projections --------------------------------------------------------------

/**
 * 09-C03/09-C04: charges extend the collectible total, credits reduce
 * it — the immutable snapshot total itself never changes.
 */
export function computeEffectiveTotalMinor(
  totalMinor: number,
  chargesMinor: number,
  creditsMinor: number,
): number {
  return Math.max(0, totalMinor + chargesMinor - creditsMinor);
}

/**
 * 09-C01: the refund ceiling — confirmed refunds can never exceed
 * confirmed payments on the same booking (nobody refunds money that was
 * never received; docs/06).
 */
export function canRecordRefund(
  confirmedPaymentsMinor: number,
  confirmedRefundsMinor: number,
  amountMinor: number,
): boolean {
  return amountMinor > 0 && confirmedRefundsMinor + amountMinor <= confirmedPaymentsMinor;
}

export interface CancellationOutcome {
  /** Money still owed TO the customer after retained charges. */
  refundDueMinor: number;
  confirmedRefundMinor: number;
  outstandingRefundMinor: number;
}

/**
 * 09-C02: the financial outcome of a cancelled/no-show booking. Charges
 * applied to the booking are what the agency retains; the rest of the
 * confirmed money is due back. Not applicable while the booking lives.
 */
export function computeCancellationOutcome(input: {
  bookingStatus: string;
  confirmedPaymentsMinor: number;
  chargesMinor: number;
  creditsMinor: number;
  confirmedRefundsMinor: number;
}): CancellationOutcome | null {
  if (input.bookingStatus !== 'CANCELLED' && input.bookingStatus !== 'NO_SHOW') {
    return null;
  }
  const retainedMinor = Math.max(0, input.chargesMinor - input.creditsMinor);
  const refundDueMinor = Math.max(0, input.confirmedPaymentsMinor - retainedMinor);
  return {
    refundDueMinor,
    confirmedRefundMinor: input.confirmedRefundsMinor,
    outstandingRefundMinor: Math.max(0, refundDueMinor - input.confirmedRefundsMinor),
  };
}
