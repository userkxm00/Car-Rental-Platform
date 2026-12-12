import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PaymentsRepository } from '../infrastructure/payments.repository';
import { LedgerService } from '../../billing/application/ledger.service';
import { parseBookingTotals } from '../../pricing/domain/booking-totals';
import {
  computeIntentStatus,
  isDepositReleasableStatus,
  isPaymentEligibleStatus,
  outstandingMinor,
  PaymentsErrorCode,
  validatePaymentRecordInput,
} from '../domain/payment-rules';
import type {
  DepositHoldResponse,
  AdjustmentResponse,
  PaymentRecordResponse,
  PaymentSummaryResponse,
  RefundRecordResponse,
} from '../domain/payment-contract';
import {
  canRecordRefund,
  computeCancellationOutcome,
  computeEffectiveTotalMinor,
  isAdjustmentReasonEligible,
  isRefundEligibleStatus,
  validateAdjustmentInput,
  validateRefundInput,
} from '../domain/refund-adjustment-rules';
import type {
  DepositHold,
  FinancialAdjustment,
  PaymentIntent,
  PaymentRecord,
  RefundRecord,
} from '@prisma/client';

/**
 * PHASE-09 / 09-A use-cases: the booking payment intent (09-A01),
 * manual payment records with evidence (09-A02/09-A03), pay-at-agency
 * state (09-A04), partial payments and balances (09-A05), the deposit
 * hold lifecycle (09-A06) and the manual confirmation workflow
 * (09-A08).
 *
 * Server-authoritative: amounts come from the immutable booking price
 * snapshot; the outstanding balance is always derived from the
 * CONFIRMED records (docs/06); nothing here ever deletes money — voids
 * and refunds are append-oriented state changes.
 */
@Injectable()
export class PaymentsService {
  constructor(
    private readonly repository: PaymentsRepository,
    private readonly ledger: LedgerService,
  ) {}

  // ── intent + summary (09-A01/09-A04/09-A05) ───────────────────────────────

  async getBookingPayments(tenantId: string, bookingId: string): Promise<PaymentSummaryResponse> {
    const intent = await this.ensureIntent(tenantId, bookingId);
    const [withRelations, context, refunds, adjustments] = await Promise.all([
      this.repository.findIntentWithRelations(tenantId, bookingId),
      this.repository.findBookingFinanceContext(tenantId, bookingId),
      this.repository.listRefundsForBooking(tenantId, bookingId),
      this.repository.listAdjustmentsForBooking(tenantId, bookingId),
    ]);
    return this.toSummary(
      intent,
      withRelations?.records ?? [],
      withRelations?.depositHold ?? null,
      context?.status ?? 'CONFIRMED',
      refunds,
      adjustments,
    );
  }

  /** Me-portal: the booking customer reads their own payment state. */
  async getBookingPaymentsForUser(
    userId: string,
    bookingId: string,
  ): Promise<PaymentSummaryResponse> {
    const context = await this.repository.findBookingFinanceContextForUser(userId, bookingId);
    if (!context) {
      throw new NotFoundException({
        code: PaymentsErrorCode.PAYMENT_BOOKING_NOT_FOUND,
        message: 'Booking not found.',
      });
    }
    const intent = await this.ensureIntent(context.tenantId, bookingId);
    const [withRelations, refunds, adjustments] = await Promise.all([
      this.repository.findIntentWithRelations(context.tenantId, bookingId),
      this.repository.listRefundsForBooking(context.tenantId, bookingId),
      this.repository.listAdjustmentsForBooking(context.tenantId, bookingId),
    ]);
    return this.toSummary(
      intent,
      withRelations?.records ?? [],
      withRelations?.depositHold ?? null,
      context.status,
      refunds,
      adjustments,
    );
  }

  // ── records (09-A02/09-A03/09-A05/09-A08) ─────────────────────────────────

  async recordPayment(
    tenantId: string,
    bookingId: string,
    actorUserId: string | null,
    input: unknown,
  ): Promise<PaymentRecordResponse> {
    const validated = validatePaymentRecordInput(input);
    if (!validated) {
      throw new ConflictException({
        code: PaymentsErrorCode.PAYMENT_RECORD_INPUT_INVALID,
        message:
          'method must be CASH/BANK_TRANSFER/OTHER_MANUAL, amountMinor a positive integer, and BANK_TRANSFER requires a reference.',
      });
    }
    const intent = await this.ensureIntent(tenantId, bookingId);
    const confirmed = await this.repository.confirmedMinorForIntent(intent.id);
    // 09-C03/09-C04: settlement charges extend (credits reduce) what can be collected.
    const adjustmentTotals = await this.repository.adjustmentTotalsForBooking(bookingId);
    const effectiveTotalMinor = computeEffectiveTotalMinor(
      intent.totalMinor,
      adjustmentTotals.chargesMinor,
      adjustmentTotals.creditsMinor,
    );
    if (confirmed + validated.amountMinor > effectiveTotalMinor) {
      throw new ConflictException({
        code: PaymentsErrorCode.PAYMENT_EXCEEDS_OUTSTANDING,
        message: 'This record would exceed the outstanding balance.',
      });
    }
    const record = await this.repository.createRecord({
      tenantId,
      intentId: intent.id,
      method: validated.method,
      amountMinor: validated.amountMinor,
      reference: validated.reference,
      note: validated.note,
      recordedById: actorUserId,
    });
    return this.toRecordResponse(record);
  }

  /** 09-A08: confirm pending money — the authoritative settlement gate. */
  async confirmRecord(
    tenantId: string,
    bookingId: string,
    recordId: string,
    actorUserId: string | null,
  ): Promise<PaymentRecordResponse> {
    const intent = await this.ensureIntent(tenantId, bookingId);
    const outcome = await this.repository.confirmRecordWithinOutstanding(
      tenantId,
      intent.id,
      recordId,
      actorUserId,
    );
    if (outcome === 'NOT_FOUND') {
      throw new NotFoundException({
        code: PaymentsErrorCode.PAYMENT_RECORD_NOT_FOUND,
        message: 'Payment record not found for this booking.',
      });
    }
    if (outcome === 'STATE') {
      throw new ConflictException({
        code: PaymentsErrorCode.PAYMENT_RECORD_STATE,
        message: 'Only pending records can be confirmed.',
      });
    }
    if (outcome === 'EXCEEDS') {
      throw new ConflictException({
        code: PaymentsErrorCode.PAYMENT_EXCEEDS_OUTSTANDING,
        message: 'Confirming this record would exceed the outstanding balance.',
      });
    }
    const record = await this.repository.findRecord(tenantId, recordId);
    await this.ledger.append(
      tenantId,
      bookingId,
      {
        kind: 'PAYMENT_CONFIRMED',
        currency: intent.currency,
        amountMinor: record?.amountMinor ?? 0,
        sourceType: 'PAYMENT_RECORD',
        sourceId: recordId,
        description: null,
      },
      actorUserId,
    );
    return this.toRecordResponse(record as PaymentRecord);
  }

  /** 09-A08: void a pending record (confirmed money never voids). */
  async voidRecord(
    tenantId: string,
    bookingId: string,
    recordId: string,
  ): Promise<PaymentRecordResponse> {
    const intent = await this.ensureIntent(tenantId, bookingId);
    const record = await this.repository.findRecord(tenantId, recordId);
    if (!record || record.intentId !== intent.id) {
      throw new NotFoundException({
        code: PaymentsErrorCode.PAYMENT_RECORD_NOT_FOUND,
        message: 'Payment record not found for this booking.',
      });
    }
    if (record.status !== 'PENDING_CONFIRMATION') {
      throw new ConflictException({
        code: PaymentsErrorCode.PAYMENT_RECORD_STATE,
        message: 'Only pending records can be voided.',
      });
    }
    const voided = await this.repository.voidRecord(recordId);
    await this.ledger.append(
      tenantId,
      bookingId,
      {
        kind: 'PAYMENT_VOIDED',
        currency: intent.currency,
        amountMinor: 0,
        sourceType: 'PAYMENT_RECORD',
        sourceId: recordId,
        description: 'Pending record voided',
      },
      null,
    );
    return this.toRecordResponse(voided);
  }

  // ── deposit lifecycle (09-A06) ────────────────────────────────────────────

  async releaseDeposit(
    tenantId: string,
    bookingId: string,
    actorUserId: string | null,
    note: string | null,
  ): Promise<DepositHoldResponse> {
    const context = await this.repository.findBookingFinanceContext(tenantId, bookingId);
    if (!context) {
      throw new NotFoundException({
        code: PaymentsErrorCode.PAYMENT_BOOKING_NOT_FOUND,
        message: 'Booking not found in this agency.',
      });
    }
    if (!isDepositReleasableStatus(context.status)) {
      throw new ConflictException({
        code: PaymentsErrorCode.PAYMENT_DEPOSIT_NOT_RELEASABLE,
        message: 'The deposit releases once the rental has returned.',
      });
    }
    const hold = await this.repository.findDepositHoldByBooking(tenantId, bookingId);
    if (!hold) {
      throw new ConflictException({
        code: PaymentsErrorCode.PAYMENT_DEPOSIT_MISSING,
        message: 'This booking has no deposit hold.',
      });
    }
    if (hold.status !== 'HELD') {
      throw new ConflictException({
        code: PaymentsErrorCode.PAYMENT_DEPOSIT_STATE,
        message: `Deposit is already ${hold.status.toLowerCase()}.`,
      });
    }
    const released = await this.repository.releaseDepositHold(
      hold.id,
      actorUserId,
      note,
      new Date(),
    );
    await this.ledger.append(
      tenantId,
      bookingId,
      {
        kind: 'DEPOSIT_RELEASED',
        currency: context.currency,
        amountMinor: 0,
        sourceType: 'DEPOSIT_HOLD',
        sourceId: hold.id,
        description: note ?? 'Deposit released',
      },
      actorUserId,
    );
    return this.toDepositHoldResponse(released);
  }

  // ── 09-C01 refunds (record → confirm → void) ───────────────────────────────

  async recordRefund(
    tenantId: string,
    bookingId: string,
    actorUserId: string | null,
    input: unknown,
  ): Promise<RefundRecordResponse> {
    const validated = validateRefundInput(input);
    if (!validated) {
      throw new ConflictException({
        code: PaymentsErrorCode.PAYMENT_REFUND_INPUT_INVALID,
        message:
          'method must be CASH/BANK_TRANSFER/OTHER_MANUAL with a reason, amountMinor a positive integer, and BANK_TRANSFER requires a reference.',
      });
    }
    await this.requireRefundEligibleBooking(tenantId, bookingId);
    let paymentRecordId: string | null = null;
    if (
      input !== null &&
      typeof input === 'object' &&
      typeof (input as { paymentRecordId?: unknown }).paymentRecordId === 'string'
    ) {
      const candidate = (input as { paymentRecordId: string }).paymentRecordId;
      const record = await this.repository.findConfirmedRecordForBooking(
        tenantId,
        bookingId,
        candidate,
      );
      if (!record) {
        throw new NotFoundException({
          code: PaymentsErrorCode.PAYMENT_RECORD_NOT_FOUND,
          message: 'Confirmed payment record not found for this booking.',
        });
      }
      paymentRecordId = record.id;
    }
    const amounts = await this.repository.refundAmountsForBooking(bookingId);
    if (
      !canRecordRefund(
        amounts.confirmedPaymentsMinor,
        amounts.confirmedRefundsMinor,
        validated.amountMinor,
      )
    ) {
      throw new ConflictException({
        code: PaymentsErrorCode.PAYMENT_REFUND_EXCEEDS_RECEIVED,
        message: 'Refunds can never exceed confirmed payments.',
      });
    }
    const refund = await this.repository.createRefund({
      tenantId,
      bookingId,
      method: validated.method,
      reason: validated.reason,
      amountMinor: validated.amountMinor,
      reference: validated.reference,
      note: validated.note,
      paymentRecordId,
      recordedById: actorUserId,
    });
    return this.toRefundResponse(refund);
  }

  /** 09-C01: confirm a pending refund against the received-money ceiling. */
  async confirmRefund(
    tenantId: string,
    bookingId: string,
    refundId: string,
    actorUserId: string | null,
  ): Promise<RefundRecordResponse> {
    const context = await this.requireRefundEligibleBooking(tenantId, bookingId);
    const outcome = await this.repository.confirmRefundWithinReceived(
      tenantId,
      bookingId,
      refundId,
      actorUserId,
    );
    if (outcome === 'NOT_FOUND') {
      throw new NotFoundException({
        code: PaymentsErrorCode.PAYMENT_REFUND_NOT_FOUND,
        message: 'Refund record not found for this booking.',
      });
    }
    if (outcome === 'STATE') {
      throw new ConflictException({
        code: PaymentsErrorCode.PAYMENT_REFUND_STATE,
        message: 'Only pending refunds can be confirmed.',
      });
    }
    if (outcome === 'EXCEEDS') {
      throw new ConflictException({
        code: PaymentsErrorCode.PAYMENT_REFUND_EXCEEDS_RECEIVED,
        message: 'Confirming this refund would exceed confirmed payments.',
      });
    }
    const refund = await this.repository.findRefund(tenantId, refundId);
    await this.ledger.append(
      tenantId,
      bookingId,
      {
        kind: 'REFUND_CONFIRMED',
        currency: context.currency,
        amountMinor: refund?.amountMinor ?? 0,
        sourceType: 'REFUND_RECORD',
        sourceId: refundId,
        description: refund?.reason ?? null,
      },
      actorUserId,
    );
    return this.toRefundResponse(refund as RefundRecord);
  }

  /** 09-C01: void a pending refund (confirmed refunds never void). */
  async voidRefund(
    tenantId: string,
    bookingId: string,
    refundId: string,
  ): Promise<RefundRecordResponse> {
    const context = await this.requireRefundEligibleBooking(tenantId, bookingId);
    const refund = await this.repository.findRefund(tenantId, refundId);
    if (!refund || refund.bookingId !== bookingId) {
      throw new NotFoundException({
        code: PaymentsErrorCode.PAYMENT_REFUND_NOT_FOUND,
        message: 'Refund record not found for this booking.',
      });
    }
    if (refund.status !== 'PENDING_CONFIRMATION') {
      throw new ConflictException({
        code: PaymentsErrorCode.PAYMENT_REFUND_STATE,
        message: 'Only pending refunds can be voided.',
      });
    }
    const voided = await this.repository.voidRefund(refundId);
    await this.ledger.append(
      tenantId,
      bookingId,
      {
        kind: 'REFUND_VOIDED',
        currency: context.currency,
        amountMinor: 0,
        sourceType: 'REFUND_RECORD',
        sourceId: refundId,
        description: 'Pending refund voided',
      },
      null,
    );
    return this.toRefundResponse(voided);
  }

  // ── 09-C03/09-C04 financial adjustments ─────────────────────────────────────

  async applyAdjustment(
    tenantId: string,
    bookingId: string,
    actorUserId: string | null,
    input: unknown,
  ): Promise<AdjustmentResponse> {
    const validated = validateAdjustmentInput(input);
    if (!validated) {
      throw new ConflictException({
        code: PaymentsErrorCode.PAYMENT_ADJUSTMENT_INPUT_INVALID,
        message: 'kind must be CHARGE/CREDIT with a reason and amountMinor a positive integer.',
      });
    }
    const context = await this.requireRefundEligibleBooking(tenantId, bookingId);
    if (!isAdjustmentReasonEligible(validated.reason, context.status)) {
      throw new ConflictException({
        code: PaymentsErrorCode.PAYMENT_ADJUSTMENT_NOT_ELIGIBLE,
        message: `A ${validated.reason} adjustment is not allowed while the booking is ${context.status}.`,
      });
    }
    const adjustment = await this.repository.createAdjustment({
      tenantId,
      bookingId,
      kind: validated.kind,
      reason: validated.reason,
      amountMinor: validated.amountMinor,
      note: validated.note,
      appliedById: actorUserId,
    });
    await this.ledger.append(
      tenantId,
      bookingId,
      {
        kind: 'ADJUSTMENT_APPLIED',
        currency: context.currency,
        amountMinor: adjustment.amountMinor,
        sourceType: 'FINANCIAL_ADJUSTMENT',
        sourceId: adjustment.id,
        description: `${adjustment.kind} ${adjustment.reason}`,
      },
      actorUserId,
    );
    await this.refreshIntentStatus(tenantId, bookingId);
    return this.toAdjustmentResponse(adjustment);
  }

  /** 09-C04: void an applied adjustment (the applied row stays — corrections are append-only). */
  async voidAdjustment(
    tenantId: string,
    bookingId: string,
    adjustmentId: string,
    actorUserId: string | null,
  ): Promise<AdjustmentResponse> {
    const adjustment = await this.repository.findAdjustment(tenantId, adjustmentId);
    if (!adjustment || adjustment.bookingId !== bookingId) {
      throw new NotFoundException({
        code: PaymentsErrorCode.PAYMENT_ADJUSTMENT_NOT_FOUND,
        message: 'Adjustment not found for this booking.',
      });
    }
    if (adjustment.status !== 'APPLIED') {
      throw new ConflictException({
        code: PaymentsErrorCode.PAYMENT_ADJUSTMENT_STATE,
        message: 'Only applied adjustments can be voided.',
      });
    }
    const voided = await this.repository.voidAdjustment(adjustmentId, actorUserId, new Date());
    const context = await this.repository.findBookingFinanceContext(tenantId, bookingId);
    await this.ledger.append(
      tenantId,
      bookingId,
      {
        kind: 'ADJUSTMENT_VOIDED',
        currency: context?.currency ?? '',
        amountMinor: 0,
        sourceType: 'FINANCIAL_ADJUSTMENT',
        sourceId: adjustmentId,
        description: `${adjustment.kind} ${adjustment.reason} voided`,
      },
      actorUserId,
    );
    await this.refreshIntentStatus(tenantId, bookingId);
    return this.toAdjustmentResponse(voided);
  }

  /**
   * 09-C03/09-C04: adjustments shift the effective collectible — re-derive
   * the stored intent status so the row always matches the live projection
   * (the 09-B07 reconciliation asserts row == derived).
   */
  private async refreshIntentStatus(tenantId: string, bookingId: string): Promise<void> {
    const intent = await this.repository.findIntentByBooking(tenantId, bookingId);
    if (!intent) {
      return;
    }
    const [confirmed, totals] = await Promise.all([
      this.repository.confirmedMinorForIntent(intent.id),
      this.repository.adjustmentTotalsForBooking(bookingId),
    ]);
    const status = computeIntentStatus(
      confirmed,
      computeEffectiveTotalMinor(intent.totalMinor, totals.chargesMinor, totals.creditsMinor),
    );
    if (status !== intent.status) {
      await this.repository.setIntentStatus(intent.id, status);
    }
  }

  // ── 09-C deposit refund / forfeit ──────────────────────────────────────────

  async refundDeposit(
    tenantId: string,
    bookingId: string,
    actorUserId: string | null,
    note: string | null,
  ): Promise<DepositHoldResponse> {
    return this.transitionDeposit(tenantId, bookingId, actorUserId, note, 'REFUNDED');
  }

  async forfeitDeposit(
    tenantId: string,
    bookingId: string,
    actorUserId: string | null,
    note: string | null,
  ): Promise<DepositHoldResponse> {
    return this.transitionDeposit(tenantId, bookingId, actorUserId, note, 'FORFEITED');
  }

  /** Shared post-return deposit transition: HELD → {REFUNDED|FORFEITED} + ledger event. */
  private async transitionDeposit(
    tenantId: string,
    bookingId: string,
    actorUserId: string | null,
    note: string | null,
    target: 'REFUNDED' | 'FORFEITED',
  ): Promise<DepositHoldResponse> {
    const context = await this.repository.findBookingFinanceContext(tenantId, bookingId);
    if (!context) {
      throw new NotFoundException({
        code: PaymentsErrorCode.PAYMENT_BOOKING_NOT_FOUND,
        message: 'Booking not found in this agency.',
      });
    }
    if (!isDepositReleasableStatus(context.status)) {
      throw new ConflictException({
        code: PaymentsErrorCode.PAYMENT_DEPOSIT_NOT_RELEASABLE,
        message: 'The deposit settles once the rental has returned.',
      });
    }
    const hold = await this.repository.findDepositHoldByBooking(tenantId, bookingId);
    if (!hold) {
      throw new ConflictException({
        code: PaymentsErrorCode.PAYMENT_DEPOSIT_MISSING,
        message: 'This booking has no deposit hold.',
      });
    }
    if (hold.status !== 'HELD') {
      throw new ConflictException({
        code: PaymentsErrorCode.PAYMENT_DEPOSIT_STATE,
        message: `Deposit is already ${hold.status.toLowerCase()}.`,
      });
    }
    const settled =
      target === 'REFUNDED'
        ? await this.repository.refundDepositHold(hold.id, actorUserId, note, new Date())
        : await this.repository.forfeitDepositHold(hold.id, actorUserId, note, new Date());
    await this.ledger.append(
      tenantId,
      bookingId,
      {
        kind: target === 'REFUNDED' ? 'DEPOSIT_REFUNDED' : 'DEPOSIT_FORFEITED',
        currency: context.currency,
        amountMinor: hold.amountMinor,
        sourceType: 'DEPOSIT_HOLD',
        sourceId: hold.id,
        description: note ?? (target === 'REFUNDED' ? 'Deposit refunded' : 'Deposit forfeited'),
      },
      actorUserId,
    );
    return this.toDepositHoldResponse(settled);
  }

  // ── internals ─────────────────────────────────────────────────────────────

  /**
   * 09-A01: the intent is created lazily from the immutable price
   * snapshot on first payment access — amounts are never client-supplied.
   */
  private async ensureIntent(tenantId: string, bookingId: string): Promise<PaymentIntent> {
    const existing = await this.repository.findIntentByBooking(tenantId, bookingId);
    if (existing) {
      return existing;
    }
    const context = await this.repository.findBookingFinanceContext(tenantId, bookingId);
    if (!context) {
      throw new NotFoundException({
        code: PaymentsErrorCode.PAYMENT_BOOKING_NOT_FOUND,
        message: 'Booking not found in this agency.',
      });
    }
    if (!isPaymentEligibleStatus(context.status)) {
      throw new ConflictException({
        code: PaymentsErrorCode.PAYMENT_BOOKING_NOT_ELIGIBLE,
        message: 'Payments apply to committed bookings only.',
      });
    }
    const snapshot = context.priceSnapshots[0]?.pricingJson;
    const totals = parseBookingTotals(snapshot);
    if (!totals) {
      throw new ConflictException({
        code: PaymentsErrorCode.PAYMENT_PRICING_MISSING,
        message: 'The booking has no committed pricing snapshot.',
      });
    }
    const intent = await this.repository.createIntent({
      tenantId,
      bookingId,
      currency: totals.currency,
      totalMinor: totals.totalMinor,
      depositMinor: totals.depositMinor,
    });
    if (totals.depositMinor > 0) {
      const hold = await this.repository.createDepositHold({
        tenantId,
        intentId: intent.id,
        bookingId,
        amountMinor: totals.depositMinor,
      });
      await this.ledger.append(
        tenantId,
        bookingId,
        {
          kind: 'DEPOSIT_HELD',
          currency: totals.currency,
          amountMinor: totals.depositMinor,
          sourceType: 'DEPOSIT_HOLD',
          sourceId: hold.id,
          description: 'Deposit held at payment intent creation',
        },
        null,
      );
    }
    return intent;
  }

  /** 09-C: refunds/adjustments apply where money can exist — never on drafts. */
  private async requireRefundEligibleBooking(tenantId: string, bookingId: string) {
    const context = await this.repository.findBookingFinanceContext(tenantId, bookingId);
    if (!context) {
      throw new NotFoundException({
        code: PaymentsErrorCode.PAYMENT_BOOKING_NOT_FOUND,
        message: 'Booking not found in this agency.',
      });
    }
    if (!isRefundEligibleStatus(context.status)) {
      throw new ConflictException({
        code: PaymentsErrorCode.PAYMENT_BOOKING_NOT_ELIGIBLE,
        message: 'Refunds and adjustments apply to committed bookings only.',
      });
    }
    return context;
  }

  private toSummary(
    intent: PaymentIntent,
    records: PaymentRecord[],
    depositHold: DepositHold | null,
    bookingStatus: string,
    refunds: RefundRecord[],
    adjustments: FinancialAdjustment[],
  ): PaymentSummaryResponse {
    const confirmed = records
      .filter((record) => record.status === 'CONFIRMED')
      .reduce((sum, record) => sum + record.amountMinor, 0);
    const applied = adjustments.filter((adjustment) => adjustment.status === 'APPLIED');
    const chargesMinor = applied
      .filter((adjustment) => adjustment.kind === 'CHARGE')
      .reduce((sum, adjustment) => sum + adjustment.amountMinor, 0);
    const creditsMinor = applied
      .filter((adjustment) => adjustment.kind === 'CREDIT')
      .reduce((sum, adjustment) => sum + adjustment.amountMinor, 0);
    const effectiveTotalMinor = computeEffectiveTotalMinor(
      intent.totalMinor,
      chargesMinor,
      creditsMinor,
    );
    const refundedMinor = refunds
      .filter((refund) => refund.status === 'CONFIRMED')
      .reduce((sum, refund) => sum + refund.amountMinor, 0);
    const pendingRefundMinor = refunds
      .filter((refund) => refund.status === 'PENDING_CONFIRMATION')
      .reduce((sum, refund) => sum + refund.amountMinor, 0);
    return {
      bookingId: intent.bookingId,
      currency: intent.currency,
      totalMinor: intent.totalMinor,
      depositMinor: intent.depositMinor,
      status: computeIntentStatus(confirmed, effectiveTotalMinor),
      paidMinor: confirmed,
      outstandingMinor: outstandingMinor(confirmed, effectiveTotalMinor),
      records: records.map((record) => this.toRecordResponse(record)),
      depositHold: depositHold ? this.toDepositHoldResponse(depositHold) : null,
      adjustments: { chargesMinor, creditsMinor },
      effectiveTotalMinor,
      refundedMinor,
      pendingRefundMinor,
      refundRecords: refunds.map((refund) => this.toRefundResponse(refund)),
      adjustmentRecords: adjustments.map((adjustment) => this.toAdjustmentResponse(adjustment)),
      cancellation: computeCancellationOutcome({
        bookingStatus,
        confirmedPaymentsMinor: confirmed,
        chargesMinor,
        creditsMinor,
        confirmedRefundsMinor: refundedMinor,
      }),
    };
  }

  private toRecordResponse(record: PaymentRecord): PaymentRecordResponse {
    return {
      id: record.id,
      method: record.method,
      amountMinor: record.amountMinor,
      reference: record.reference,
      note: record.note,
      status: record.status,
      recordedById: record.recordedById,
      confirmedById: record.confirmedById,
      confirmedAt: record.confirmedAt?.toISOString() ?? null,
      createdAt: record.createdAt.toISOString(),
    };
  }

  private toDepositHoldResponse(hold: DepositHold): DepositHoldResponse {
    return {
      id: hold.id,
      amountMinor: hold.amountMinor,
      status: hold.status,
      releasedById: hold.releasedById,
      releasedAt: hold.releasedAt?.toISOString() ?? null,
      note: hold.note,
    };
  }

  private toRefundResponse(refund: RefundRecord): RefundRecordResponse {
    return {
      id: refund.id,
      method: refund.method,
      reason: refund.reason,
      amountMinor: refund.amountMinor,
      reference: refund.reference,
      note: refund.note,
      status: refund.status,
      paymentRecordId: refund.paymentRecordId,
      recordedById: refund.recordedById,
      confirmedById: refund.confirmedById,
      confirmedAt: refund.confirmedAt?.toISOString() ?? null,
      createdAt: refund.createdAt.toISOString(),
    };
  }

  private toAdjustmentResponse(adjustment: FinancialAdjustment): AdjustmentResponse {
    return {
      id: adjustment.id,
      kind: adjustment.kind,
      reason: adjustment.reason,
      amountMinor: adjustment.amountMinor,
      note: adjustment.note,
      status: adjustment.status,
      appliedById: adjustment.appliedById,
      voidedById: adjustment.voidedById,
      voidedAt: adjustment.voidedAt?.toISOString() ?? null,
      createdAt: adjustment.createdAt.toISOString(),
    };
  }
}
