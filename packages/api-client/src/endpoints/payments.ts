import { ApiClient } from '../client';

/**
 * Typed rental-payment endpoints (PHASE-09 09-A). Mirrors
 * apps/api/src/payments/presentation/payments.controller.ts and the
 * me-portal customer surface. Amounts are integer minor units of the
 * booking currency; the server derives all totals from the immutable
 * booking price snapshot.
 */

export type PaymentIntentStatusDto = 'OPEN' | 'PARTIALLY_SETTLED' | 'SETTLED';
export type PaymentMethodDto = 'CASH' | 'BANK_TRANSFER' | 'OTHER_MANUAL';
export type PaymentRecordStatusDto = 'PENDING_CONFIRMATION' | 'CONFIRMED' | 'VOIDED';
export type DepositHoldStatusDto = 'HELD' | 'RELEASED' | 'REFUNDED' | 'FORFEITED';

export interface PaymentRecordResponseDto {
  id: string;
  method: PaymentMethodDto;
  amountMinor: number;
  reference: string | null;
  note: string | null;
  status: PaymentRecordStatusDto;
  recordedById: string | null;
  confirmedById: string | null;
  confirmedAt: string | null;
  createdAt: string;
}

export interface DepositHoldResponseDto {
  id: string;
  amountMinor: number;
  status: DepositHoldStatusDto;
  releasedById: string | null;
  releasedAt: string | null;
  note: string | null;
}

// ── 09-C refunds / financial adjustments ─────────────────────────────────────

export type RefundReasonDto =
  'CANCELLATION' | 'OVERPAYMENT' | 'GOODWILL' | 'DAMAGE_DEPOSIT' | 'OTHER';
export type RefundRecordStatusDto = 'PENDING_CONFIRMATION' | 'CONFIRMED' | 'VOIDED';
export type AdjustmentKindDto = 'CHARGE' | 'CREDIT';
export type AdjustmentReasonDto =
  'DAMAGE' | 'FUEL' | 'LATE_RETURN' | 'CLEANING' | 'CANCELLATION_FEE' | 'GOODWILL' | 'OTHER';
export type AdjustmentStatusDto = 'APPLIED' | 'VOIDED';

export interface RefundRecordInputDto {
  method: PaymentMethodDto;
  reason: RefundReasonDto;
  amountMinor: number;
  reference?: string;
  note?: string;
  /** Optional link to a CONFIRMED payment record of the same booking. */
  paymentRecordId?: string;
}

export interface RefundRecordResponseDto {
  id: string;
  method: string;
  reason: string;
  amountMinor: number;
  reference: string | null;
  note: string | null;
  status: RefundRecordStatusDto;
  paymentRecordId: string | null;
  recordedById: string | null;
  confirmedById: string | null;
  confirmedAt: string | null;
  createdAt: string;
}

export interface AdjustmentInputDto {
  kind: AdjustmentKindDto;
  reason: AdjustmentReasonDto;
  amountMinor: number;
  note?: string;
}

export interface AdjustmentResponseDto {
  id: string;
  kind: AdjustmentKindDto;
  reason: string;
  amountMinor: number;
  note: string | null;
  status: AdjustmentStatusDto;
  appliedById: string | null;
  voidedById: string | null;
  voidedAt: string | null;
  createdAt: string;
}

/** 09-C02 cancellation financial outcome; null while the booking lives. */
export interface CancellationOutcomeDto {
  refundDueMinor: number;
  confirmedRefundMinor: number;
  outstandingRefundMinor: number;
}

export interface PaymentSummaryResponseDto {
  bookingId: string;
  currency: string;
  totalMinor: number;
  depositMinor: number;
  status: PaymentIntentStatusDto;
  paidMinor: number;
  outstandingMinor: number;
  records: PaymentRecordResponseDto[];
  depositHold: DepositHoldResponseDto | null;
  /** 09-C03/09-C04 applied adjustments and the extended collectible. */
  adjustments: { chargesMinor: number; creditsMinor: number };
  effectiveTotalMinor: number;
  /** 09-C01 confirmed / pending refund money. */
  refundedMinor: number;
  pendingRefundMinor: number;
  refundRecords: RefundRecordResponseDto[];
  adjustmentRecords: AdjustmentResponseDto[];
  /** 09-C02: present only for CANCELLED / NO_SHOW bookings. */
  cancellation: CancellationOutcomeDto | null;
}

export interface PaymentRecordInputDto {
  method: PaymentMethodDto;
  amountMinor: number;
  reference?: string;
  note?: string;
}

export interface PaymentsApi {
  /** GET /agencies/:agencyId/bookings/:bookingId/payments. */
  summary(agencyId: string, bookingId: string): Promise<PaymentSummaryResponseDto>;
  /** POST /agencies/:agencyId/bookings/:bookingId/payments/records (201, pending). */
  record(
    agencyId: string,
    bookingId: string,
    input: PaymentRecordInputDto,
  ): Promise<PaymentRecordResponseDto>;
  /** POST …/records/:recordId/confirm (201; the authoritative settlement gate). */
  confirm(agencyId: string, bookingId: string, recordId: string): Promise<PaymentRecordResponseDto>;
  /** POST …/records/:recordId/void (201; pending records only). */
  voidRecord(
    agencyId: string,
    bookingId: string,
    recordId: string,
  ): Promise<PaymentRecordResponseDto>;
  /** POST /agencies/:agencyId/bookings/:bookingId/deposit/release (201). */
  releaseDeposit(
    agencyId: string,
    bookingId: string,
    note?: string,
  ): Promise<DepositHoldResponseDto>;
  /** POST …/payments/refunds (201, pending; approval boundary payment.refund — 09-C01/05). */
  recordRefund(
    agencyId: string,
    bookingId: string,
    input: RefundRecordInputDto,
  ): Promise<RefundRecordResponseDto>;
  /** POST …/payments/refunds/:refundId/confirm (201; capped at confirmed receipts). */
  confirmRefund(
    agencyId: string,
    bookingId: string,
    refundId: string,
  ): Promise<RefundRecordResponseDto>;
  /** POST …/payments/refunds/:refundId/void (201; pending refunds only). */
  voidRefund(
    agencyId: string,
    bookingId: string,
    refundId: string,
  ): Promise<RefundRecordResponseDto>;
  /** POST …/payments/adjustments (201; APPLIED immediately — 09-C03). */
  applyAdjustment(
    agencyId: string,
    bookingId: string,
    input: AdjustmentInputDto,
  ): Promise<AdjustmentResponseDto>;
  /** POST …/payments/adjustments/:adjustmentId/void (201; append-only reversal — 09-C04). */
  voidAdjustment(
    agencyId: string,
    bookingId: string,
    adjustmentId: string,
  ): Promise<AdjustmentResponseDto>;
  /** POST …/deposit/refund (201; HELD → REFUNDED after return). */
  refundDeposit(
    agencyId: string,
    bookingId: string,
    note?: string,
  ): Promise<DepositHoldResponseDto>;
  /** POST …/deposit/forfeit (201; HELD → FORFEITED for damage settlement). */
  forfeitDeposit(
    agencyId: string,
    bookingId: string,
    note?: string,
  ): Promise<DepositHoldResponseDto>;
}

export interface MePaymentsApi {
  /** GET /me/bookings/:bookingId/payments (own bookings only). */
  summary(bookingId: string): Promise<PaymentSummaryResponseDto>;
}

export function createPaymentsApi(client: ApiClient): PaymentsApi {
  const base = (agencyId: string, bookingId: string) =>
    `/agencies/${agencyId}/bookings/${bookingId}/payments`;
  return {
    summary: (agencyId, bookingId) => client.get(base(agencyId, bookingId)),
    record: (agencyId, bookingId, input) =>
      client.post(`${base(agencyId, bookingId)}/records`, input),
    confirm: (agencyId, bookingId, recordId) =>
      client.post(`${base(agencyId, bookingId)}/records/${recordId}/confirm`, {}),
    voidRecord: (agencyId, bookingId, recordId) =>
      client.post(`${base(agencyId, bookingId)}/records/${recordId}/void`, {}),
    releaseDeposit: (agencyId, bookingId, note) =>
      client.post(`/agencies/${agencyId}/bookings/${bookingId}/deposit/release`, { note }),
    recordRefund: (agencyId, bookingId, input) =>
      client.post(`${base(agencyId, bookingId)}/refunds`, input),
    confirmRefund: (agencyId, bookingId, refundId) =>
      client.post(`${base(agencyId, bookingId)}/refunds/${refundId}/confirm`, {}),
    voidRefund: (agencyId, bookingId, refundId) =>
      client.post(`${base(agencyId, bookingId)}/refunds/${refundId}/void`, {}),
    applyAdjustment: (agencyId, bookingId, input) =>
      client.post(`${base(agencyId, bookingId)}/adjustments`, input),
    voidAdjustment: (agencyId, bookingId, adjustmentId) =>
      client.post(`${base(agencyId, bookingId)}/adjustments/${adjustmentId}/void`, {}),
    refundDeposit: (agencyId, bookingId, note) =>
      client.post(`/agencies/${agencyId}/bookings/${bookingId}/deposit/refund`, { note }),
    forfeitDeposit: (agencyId, bookingId, note) =>
      client.post(`/agencies/${agencyId}/bookings/${bookingId}/deposit/forfeit`, { note }),
  };
}

export function createMePaymentsApi(client: ApiClient): MePaymentsApi {
  return {
    summary: (bookingId) => client.get(`/me/bookings/${bookingId}/payments`),
  };
}
