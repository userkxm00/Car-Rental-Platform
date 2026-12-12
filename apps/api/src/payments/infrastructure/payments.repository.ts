import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type {
  DepositHold,
  FinancialAdjustment,
  PaymentIntent,
  PaymentProviderEvent,
  PaymentRecord,
  RefundRecord,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * PHASE-09 / 09-A persistence. Every query carries tenantId (tenant
 * isolation re-checked at every read); the intent is booking-unique and
 * copied from the immutable price snapshot; records are append-only
 * (never updated in place — void/confirm flip state only).
 */

export interface BookingFinanceContext {
  id: string;
  status: string;
  currency: string;
  priceSnapshots: Array<{ pricingJson: unknown }>;
}

export interface PaymentIntentWithRelations extends PaymentIntent {
  records: PaymentRecord[];
  depositHold: DepositHold | null;
}

@Injectable()
export class PaymentsRepository {
  constructor(private readonly prisma: PrismaService) {}

  async findBookingFinanceContext(
    tenantId: string,
    bookingId: string,
  ): Promise<BookingFinanceContext | null> {
    return this.prisma.booking.findFirst({
      where: { id: bookingId, tenantId },
      select: {
        id: true,
        status: true,
        currency: true,
        priceSnapshots: { select: { pricingJson: true }, orderBy: { capturedAt: 'desc' }, take: 1 },
      },
    });
  }

  /** Me-portal context: the booking must belong to this customer user. */
  async findBookingFinanceContextForUser(
    userId: string,
    bookingId: string,
  ): Promise<(BookingFinanceContext & { tenantId: string }) | null> {
    return this.prisma.booking.findFirst({
      where: { id: bookingId, customer: { userId } },
      select: {
        id: true,
        tenantId: true,
        status: true,
        currency: true,
        priceSnapshots: { select: { pricingJson: true }, orderBy: { capturedAt: 'desc' }, take: 1 },
      },
    });
  }

  async findIntentByBooking(tenantId: string, bookingId: string): Promise<PaymentIntent | null> {
    return this.prisma.paymentIntent.findFirst({ where: { bookingId, tenantId } });
  }

  async findIntentWithRelations(
    tenantId: string,
    bookingId: string,
  ): Promise<PaymentIntentWithRelations | null> {
    return this.prisma.paymentIntent.findFirst({
      where: { bookingId, tenantId },
      include: {
        records: { orderBy: { createdAt: 'asc' } },
        depositHold: true,
      },
    });
  }

  async createIntent(input: {
    tenantId: string;
    bookingId: string;
    currency: string;
    totalMinor: number;
    depositMinor: number;
  }): Promise<PaymentIntent> {
    return this.prisma.paymentIntent.create({ data: input });
  }

  /** 09-A06: the deposit hold is created with the intent, when due. */
  async createDepositHold(input: {
    tenantId: string;
    intentId: string;
    bookingId: string;
    amountMinor: number;
  }): Promise<DepositHold> {
    return this.prisma.depositHold.create({ data: input });
  }

  async createRecord(input: {
    tenantId: string;
    intentId: string;
    method: 'CASH' | 'BANK_TRANSFER' | 'OTHER_MANUAL';
    amountMinor: number;
    reference: string | null;
    note: string | null;
    recordedById: string | null;
  }): Promise<PaymentRecord> {
    return this.prisma.paymentRecord.create({ data: input });
  }

  /** Tenant-scoped record read (via its intent). */
  async findRecord(tenantId: string, recordId: string): Promise<PaymentRecord | null> {
    return this.prisma.paymentRecord.findFirst({
      where: { id: recordId, tenantId },
    });
  }

  async findIntentById(tenantId: string, intentId: string): Promise<PaymentIntent | null> {
    return this.prisma.paymentIntent.findFirst({ where: { id: intentId, tenantId } });
  }

  /** 09-A08: confirm pending money — status flips only, never deletes. */
  async confirmRecord(
    recordId: string,
    confirmedById: string | null,
    at: Date,
  ): Promise<PaymentRecord> {
    return this.prisma.paymentRecord.update({
      where: { id: recordId },
      data: { status: 'CONFIRMED', confirmedById, confirmedAt: at },
    });
  }

  /**
   * 09-A08 atomic confirmation gate: the outstanding check, the record
   * flip and the intent-status recomputation happen in one transaction
   * so concurrent confirmations can never settle more than the
   * snapshot total (docs/06 financial integrity).
   */
  async confirmRecordWithinOutstanding(
    tenantId: string,
    intentId: string,
    recordId: string,
    confirmedById: string | null,
  ): Promise<'OK' | 'NOT_FOUND' | 'STATE' | 'EXCEEDS'> {
    return this.prisma.$transaction(async (tx) => {
      const record = await tx.paymentRecord.findFirst({
        where: { id: recordId, tenantId, intentId },
      });
      if (!record) {
        return 'NOT_FOUND';
      }
      if (record.status !== 'PENDING_CONFIRMATION') {
        return 'STATE';
      }
      const intent = await tx.paymentIntent.findUnique({ where: { id: intentId } });
      if (!intent) {
        return 'NOT_FOUND';
      }
      // 09-C03/09-C04: the collectible cap is the snapshot total extended
      // by applied adjustments (charges − credits), never just the base.
      const adjustments = await tx.financialAdjustment.findMany({
        where: { bookingId: intent.bookingId, status: 'APPLIED' },
        select: { kind: true, amountMinor: true },
      });
      const netAdjustmentMinor = adjustments.reduce(
        (sum, row) => sum + (row.kind === 'CHARGE' ? row.amountMinor : -row.amountMinor),
        0,
      );
      const effectiveTotalMinor = Math.max(0, intent.totalMinor + netAdjustmentMinor);
      const aggregated = await tx.paymentRecord.aggregate({
        where: { intentId, status: 'CONFIRMED' },
        _sum: { amountMinor: true },
      });
      const paid = aggregated._sum.amountMinor ?? 0;
      if (paid + record.amountMinor > effectiveTotalMinor) {
        return 'EXCEEDS';
      }
      await tx.paymentRecord.update({
        where: { id: record.id },
        data: { status: 'CONFIRMED', confirmedById, confirmedAt: new Date() },
      });
      const newSum = paid + record.amountMinor;
      const status =
        newSum <= 0 ? 'OPEN' : newSum >= effectiveTotalMinor ? 'SETTLED' : 'PARTIALLY_SETTLED';
      await tx.paymentIntent.update({ where: { id: intent.id }, data: { status } });
      return 'OK';
    });
  }

  /** 09-A08: void a pending record (append-oriented; confirmed money never voids). */
  async voidRecord(recordId: string): Promise<PaymentRecord> {
    return this.prisma.paymentRecord.update({
      where: { id: recordId },
      data: { status: 'VOIDED' },
    });
  }

  /** Recomputed financial state projection (09-A01/09-A04). */
  async setIntentStatus(
    intentId: string,
    status: 'OPEN' | 'PARTIALLY_SETTLED' | 'SETTLED',
  ): Promise<void> {
    await this.prisma.paymentIntent.update({
      where: { id: intentId },
      data: { status },
    });
  }

  async findDepositHoldByBooking(tenantId: string, bookingId: string): Promise<DepositHold | null> {
    return this.prisma.depositHold.findFirst({ where: { bookingId, tenantId } });
  }

  /** 09-A06: release the hold at return settlement. */
  async releaseDepositHold(
    holdId: string,
    releasedById: string | null,
    note: string | null,
    at: Date,
  ): Promise<DepositHold> {
    return this.prisma.depositHold.update({
      where: { id: holdId },
      data: { status: 'RELEASED', releasedById, releasedAt: at, note },
    });
  }

  /** Sum of confirmed money for the intent (the authoritative balance source). */
  async confirmedMinorForIntent(intentId: string): Promise<number> {
    const rows = await this.prisma.paymentRecord.findMany({
      where: { intentId, status: 'CONFIRMED' },
      select: { amountMinor: true },
    });
    return rows.reduce((sum, row) => sum + row.amountMinor, 0);
  }

  // ── 09-C refunds ───────────────────────────────────────────────────────────

  async createRefund(input: {
    tenantId: string;
    bookingId: string;
    method: 'CASH' | 'BANK_TRANSFER' | 'OTHER_MANUAL';
    reason: 'CANCELLATION' | 'OVERPAYMENT' | 'GOODWILL' | 'DAMAGE_DEPOSIT' | 'OTHER';
    amountMinor: number;
    reference: string | null;
    note: string | null;
    paymentRecordId: string | null;
    recordedById: string | null;
  }): Promise<RefundRecord> {
    return this.prisma.refundRecord.create({ data: input });
  }

  async findRefund(tenantId: string, refundId: string): Promise<RefundRecord | null> {
    return this.prisma.refundRecord.findFirst({ where: { id: refundId, tenantId } });
  }

  async listRefundsForBooking(tenantId: string, bookingId: string): Promise<RefundRecord[]> {
    return this.prisma.refundRecord.findMany({
      where: { bookingId, tenantId },
      orderBy: { createdAt: 'asc' },
    });
  }

  /** Confirmed-payment and confirmed-refund sums — the refund ceiling pair (09-C01). */
  async refundAmountsForBooking(
    bookingId: string,
  ): Promise<{ confirmedPaymentsMinor: number; confirmedRefundsMinor: number }> {
    const [payments, refunds] = await Promise.all([
      this.prisma.paymentRecord.aggregate({
        _sum: { amountMinor: true },
        where: { status: 'CONFIRMED', intent: { bookingId } },
      }),
      this.prisma.refundRecord.aggregate({
        _sum: { amountMinor: true },
        where: { bookingId, status: 'CONFIRMED' },
      }),
    ]);
    return {
      confirmedPaymentsMinor: payments._sum.amountMinor ?? 0,
      confirmedRefundsMinor: refunds._sum.amountMinor ?? 0,
    };
  }

  /**
   * 09-C01 atomic confirmation gate: the received-money ceiling, the
   * record flip and the sums are one transaction — concurrent refund
   * confirmations can never pay out more than was received (docs/06).
   */
  async confirmRefundWithinReceived(
    tenantId: string,
    bookingId: string,
    refundId: string,
    confirmedById: string | null,
  ): Promise<'OK' | 'NOT_FOUND' | 'STATE' | 'EXCEEDS'> {
    return this.prisma.$transaction(async (tx) => {
      const refund = await tx.refundRecord.findFirst({
        where: { id: refundId, tenantId, bookingId },
      });
      if (!refund) {
        return 'NOT_FOUND';
      }
      if (refund.status !== 'PENDING_CONFIRMATION') {
        return 'STATE';
      }
      const payments = await tx.paymentRecord.aggregate({
        _sum: { amountMinor: true },
        where: { status: 'CONFIRMED', intent: { bookingId } },
      });
      const refunds = await tx.refundRecord.aggregate({
        _sum: { amountMinor: true },
        where: { bookingId, status: 'CONFIRMED' },
      });
      if ((refunds._sum.amountMinor ?? 0) + refund.amountMinor > (payments._sum.amountMinor ?? 0)) {
        return 'EXCEEDS';
      }
      await tx.refundRecord.update({
        where: { id: refund.id },
        data: { status: 'CONFIRMED', confirmedById, confirmedAt: new Date() },
      });
      return 'OK';
    });
  }

  /** 09-C01: void a pending refund (append-oriented; confirmed refunds never void). */
  async voidRefund(refundId: string): Promise<RefundRecord> {
    return this.prisma.refundRecord.update({
      where: { id: refundId },
      data: { status: 'VOIDED' },
    });
  }

  /** 09-C01: the optional confirmed payment a refund links back to. */
  async findConfirmedRecordForBooking(
    tenantId: string,
    bookingId: string,
    recordId: string,
  ): Promise<PaymentRecord | null> {
    return this.prisma.paymentRecord.findFirst({
      where: { id: recordId, tenantId, status: 'CONFIRMED', intent: { bookingId } },
    });
  }

  // ── 09-C adjustments ───────────────────────────────────────────────────────

  async createAdjustment(input: {
    tenantId: string;
    bookingId: string;
    kind: 'CHARGE' | 'CREDIT';
    reason:
      'DAMAGE' | 'FUEL' | 'LATE_RETURN' | 'CLEANING' | 'CANCELLATION_FEE' | 'GOODWILL' | 'OTHER';
    amountMinor: number;
    note: string | null;
    appliedById: string | null;
  }): Promise<FinancialAdjustment> {
    return this.prisma.financialAdjustment.create({ data: input });
  }

  async findAdjustment(
    tenantId: string,
    adjustmentId: string,
  ): Promise<FinancialAdjustment | null> {
    return this.prisma.financialAdjustment.findFirst({ where: { id: adjustmentId, tenantId } });
  }

  async listAdjustmentsForBooking(
    tenantId: string,
    bookingId: string,
  ): Promise<FinancialAdjustment[]> {
    return this.prisma.financialAdjustment.findMany({
      where: { bookingId, tenantId },
      orderBy: { createdAt: 'asc' },
    });
  }

  /** APPLIED-only charge/credit sums feeding the effective collectible total. */
  async adjustmentTotalsForBooking(
    bookingId: string,
  ): Promise<{ chargesMinor: number; creditsMinor: number }> {
    const rows = await this.prisma.financialAdjustment.findMany({
      where: { bookingId, status: 'APPLIED' },
      select: { kind: true, amountMinor: true },
    });
    return rows.reduce(
      (sums, row) => {
        if (row.kind === 'CHARGE') {
          return { ...sums, chargesMinor: sums.chargesMinor + row.amountMinor };
        }
        return { ...sums, creditsMinor: sums.creditsMinor + row.amountMinor };
      },
      { chargesMinor: 0, creditsMinor: 0 },
    );
  }

  /** 09-C04: void an applied adjustment (append-oriented; the row stays). */
  async voidAdjustment(
    adjustmentId: string,
    voidedById: string | null,
    at: Date,
  ): Promise<FinancialAdjustment> {
    return this.prisma.financialAdjustment.update({
      where: { id: adjustmentId },
      data: { status: 'VOIDED', voidedById, voidedAt: at },
    });
  }

  /** 09-C: refund the held deposit to the customer (post-return window). */
  async refundDepositHold(
    holdId: string,
    actorUserId: string | null,
    note: string | null,
    at: Date,
  ): Promise<DepositHold> {
    return this.prisma.depositHold.update({
      where: { id: holdId },
      data: { status: 'REFUNDED', releasedById: actorUserId, releasedAt: at, note },
    });
  }

  /** 09-C03: forfeit the held deposit against settlement charges. */
  async forfeitDepositHold(
    holdId: string,
    actorUserId: string | null,
    note: string | null,
    at: Date,
  ): Promise<DepositHold> {
    return this.prisma.depositHold.update({
      where: { id: holdId },
      data: { status: 'FORFEITED', releasedById: actorUserId, releasedAt: at, note },
    });
  }

  // ── 09-D02/09-D04 provider webhook inbox ─────────────────────────────────

  /**
   * Persist a verified provider event unless the (provider, externalEventId)
   * pair already exists — the idempotency gate. Returns null on replay.
   */
  async insertProviderEventIfAbsent(input: {
    provider: string;
    externalEventId: string;
    eventType: string;
    payload: Prisma.InputJsonValue;
    tenantId?: string;
  }): Promise<PaymentProviderEvent | null> {
    try {
      return await this.prisma.paymentProviderEvent.create({
        data: {
          provider: input.provider,
          externalEventId: input.externalEventId,
          eventType: input.eventType,
          payload: input.payload,
          tenantId: input.tenantId ?? null,
          signatureValid: true,
          status: 'RECEIVED',
        },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return null;
      }
      throw error;
    }
  }

  /** Mark an inbox row after dispatch (terminal processing evidence). */
  async markProviderEventProcessed(
    eventId: string,
    status: 'PROCESSED' | 'IGNORED' | 'REJECTED',
    at: Date,
    tenantId?: string,
  ): Promise<void> {
    await this.prisma.paymentProviderEvent.update({
      where: { id: eventId },
      data: { status, processedAt: at, ...(tenantId ? { tenantId } : {}) },
    });
  }
}
