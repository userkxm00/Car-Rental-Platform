import type { HttpException } from '@nestjs/common';
import type {
  DepositHold,
  FinancialAdjustment,
  PaymentIntent,
  PaymentRecord,
  RefundRecord,
} from '@prisma/client';
import { PaymentsService } from './payments.service';
import {
  PaymentsRepository,
  type BookingFinanceContext,
} from '../infrastructure/payments.repository';
import { PaymentsErrorCode } from '../domain/payment-rules';

/** PHASE-09 / 09-A service orchestration over mocked persistence. */

const bookingFinance = (overrides: Partial<BookingFinanceContext> = {}): BookingFinanceContext => ({
  id: 'b1',
  status: 'CONFIRMED',
  currency: 'DZD',
  priceSnapshots: [{ pricingJson: { currency: 'DZD', totalMinor: 45000, depositMinor: 10000 } }],
  ...overrides,
});

const intentRow = (overrides: Partial<PaymentIntent> = {}): PaymentIntent => ({
  id: 'int1',
  tenantId: 't1',
  bookingId: 'b1',
  currency: 'DZD',
  totalMinor: 45000,
  depositMinor: 10000,
  status: 'OPEN',
  createdAt: new Date('2026-09-04T00:00:00Z'),
  updatedAt: new Date('2026-09-04T00:00:00Z'),
  ...overrides,
});

const recordRow = (overrides: Partial<PaymentRecord> = {}): PaymentRecord => ({
  id: 'rec1',
  tenantId: 't1',
  intentId: 'int1',
  method: 'CASH',
  amountMinor: 20000,
  reference: null,
  note: null,
  status: 'PENDING_CONFIRMATION',
  recordedById: 'u-staff',
  confirmedById: null,
  confirmedAt: null,
  createdAt: new Date('2026-09-04T10:00:00Z'),
  ...overrides,
});

const refundRow = (overrides: Partial<RefundRecord> = {}): RefundRecord => ({
  id: 'ref1',
  tenantId: 't1',
  bookingId: 'b1',
  method: 'CASH',
  reason: 'CANCELLATION',
  amountMinor: 20000,
  reference: null,
  note: null,
  status: 'PENDING_CONFIRMATION',
  paymentRecordId: null,
  recordedById: 'u-staff',
  confirmedById: null,
  confirmedAt: null,
  createdAt: new Date('2026-09-04T12:00:00Z'),
  ...overrides,
});

const adjustmentRow = (overrides: Partial<FinancialAdjustment> = {}): FinancialAdjustment => ({
  id: 'adj1',
  tenantId: 't1',
  bookingId: 'b1',
  kind: 'CHARGE',
  reason: 'DAMAGE',
  amountMinor: 15000,
  note: null,
  status: 'APPLIED',
  appliedById: 'u-staff',
  voidedById: null,
  voidedAt: null,
  createdAt: new Date('2026-09-04T13:00:00Z'),
  ...overrides,
});

const holdRow = (overrides: Partial<DepositHold> = {}): DepositHold => ({
  id: 'hold1',
  tenantId: 't1',
  intentId: 'int1',
  bookingId: 'b1',
  amountMinor: 10000,
  status: 'HELD',
  releasedById: null,
  releasedAt: null,
  note: null,
  createdAt: new Date('2026-09-04T00:00:00Z'),
  updatedAt: new Date('2026-09-04T00:00:00Z'),
  ...overrides,
});

/** Extract the Nest error code carried in getResponse(). */
async function codeOf(this: void, promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    const response = (error as HttpException).getResponse();
    return (response as { code?: string })?.code ?? '';
  }
  throw new Error('expected the promise to reject');
}

interface Mocks {
  findBookingFinanceContext: jest.Mock;
  findBookingFinanceContextForUser: jest.Mock;
  findIntentByBooking: jest.Mock;
  findIntentWithRelations: jest.Mock;
  createIntent: jest.Mock;
  createDepositHold: jest.Mock;
  createRecord: jest.Mock;
  findRecord: jest.Mock;
  confirmRecordWithinOutstanding: jest.Mock;
  voidRecord: jest.Mock;
  findDepositHoldByBooking: jest.Mock;
  releaseDepositHold: jest.Mock;
  confirmedMinorForIntent: jest.Mock;
  listRefundsForBooking: jest.Mock;
  listAdjustmentsForBooking: jest.Mock;
  adjustmentTotalsForBooking: jest.Mock;
  refundAmountsForBooking: jest.Mock;
  createRefund: jest.Mock;
  findRefund: jest.Mock;
  confirmRefundWithinReceived: jest.Mock;
  voidRefund: jest.Mock;
  findConfirmedRecordForBooking: jest.Mock;
  createAdjustment: jest.Mock;
  findAdjustment: jest.Mock;
  voidAdjustment: jest.Mock;
  refundDepositHold: jest.Mock;
  forfeitDepositHold: jest.Mock;
  append: jest.Mock;
}

function buildMocks(): Mocks {
  return {
    findBookingFinanceContext: jest.fn(),
    findBookingFinanceContextForUser: jest.fn(),
    findIntentByBooking: jest.fn(),
    findIntentWithRelations: jest.fn(),
    createIntent: jest.fn(),
    createDepositHold: jest.fn(),
    createRecord: jest.fn(),
    findRecord: jest.fn(),
    confirmRecordWithinOutstanding: jest.fn(),
    voidRecord: jest.fn(),
    findDepositHoldByBooking: jest.fn(),
    releaseDepositHold: jest.fn(),
    confirmedMinorForIntent: jest.fn(),
    listRefundsForBooking: jest.fn().mockResolvedValue([]),
    listAdjustmentsForBooking: jest.fn().mockResolvedValue([]),
    adjustmentTotalsForBooking: jest.fn().mockResolvedValue({ chargesMinor: 0, creditsMinor: 0 }),
    refundAmountsForBooking: jest
      .fn()
      .mockResolvedValue({ confirmedPaymentsMinor: 0, confirmedRefundsMinor: 0 }),
    createRefund: jest.fn(),
    findRefund: jest.fn(),
    confirmRefundWithinReceived: jest.fn(),
    voidRefund: jest.fn(),
    findConfirmedRecordForBooking: jest.fn(),
    createAdjustment: jest.fn(),
    findAdjustment: jest.fn(),
    voidAdjustment: jest.fn(),
    refundDepositHold: jest.fn(),
    forfeitDepositHold: jest.fn(),
    append: jest.fn(),
  };
}

function wireMocks(mocks: Mocks): { service: PaymentsService } {
  const repository = {
    findBookingFinanceContext: mocks.findBookingFinanceContext,
    findBookingFinanceContextForUser: mocks.findBookingFinanceContextForUser,
    findIntentByBooking: mocks.findIntentByBooking,
    findIntentWithRelations: mocks.findIntentWithRelations,
    createIntent: mocks.createIntent,
    createDepositHold: mocks.createDepositHold,
    createRecord: mocks.createRecord,
    findRecord: mocks.findRecord,
    confirmRecordWithinOutstanding: mocks.confirmRecordWithinOutstanding,
    voidRecord: mocks.voidRecord,
    findDepositHoldByBooking: mocks.findDepositHoldByBooking,
    releaseDepositHold: mocks.releaseDepositHold,
    confirmedMinorForIntent: mocks.confirmedMinorForIntent,
    listRefundsForBooking: mocks.listRefundsForBooking,
    listAdjustmentsForBooking: mocks.listAdjustmentsForBooking,
    adjustmentTotalsForBooking: mocks.adjustmentTotalsForBooking,
    refundAmountsForBooking: mocks.refundAmountsForBooking,
    createRefund: mocks.createRefund,
    findRefund: mocks.findRefund,
    confirmRefundWithinReceived: mocks.confirmRefundWithinReceived,
    voidRefund: mocks.voidRefund,
    findConfirmedRecordForBooking: mocks.findConfirmedRecordForBooking,
    createAdjustment: mocks.createAdjustment,
    findAdjustment: mocks.findAdjustment,
    voidAdjustment: mocks.voidAdjustment,
    refundDepositHold: mocks.refundDepositHold,
    forfeitDepositHold: mocks.forfeitDepositHold,
  } as unknown as PaymentsRepository;
  const ledger = { append: mocks.append } as never;
  return { service: new PaymentsService(repository, ledger) };
}

describe('PaymentsService (09-A)', () => {
  describe('payment intent (09-A01/09-A04)', () => {
    it('creates the intent lazily from the immutable price snapshot', async () => {
      const mocks = buildMocks();
      const { service } = wireMocks(mocks);
      mocks.findIntentByBooking.mockResolvedValue(null);
      mocks.findBookingFinanceContext.mockResolvedValue(bookingFinance());
      mocks.createIntent.mockResolvedValue(intentRow());
      mocks.createDepositHold.mockResolvedValue(holdRow());
      mocks.findIntentWithRelations.mockResolvedValue({
        ...intentRow(),
        records: [],
        depositHold: holdRow(),
      });

      const summary = await service.getBookingPayments('t1', 'b1');

      expect(mocks.createIntent).toHaveBeenCalledWith({
        tenantId: 't1',
        bookingId: 'b1',
        currency: 'DZD',
        totalMinor: 45000,
        depositMinor: 10000,
      });
      expect(summary.status).toBe('OPEN');
      expect(summary.totalMinor).toBe(45000);
      expect(summary.depositMinor).toBe(10000);
      expect(summary.paidMinor).toBe(0);
      expect(summary.outstandingMinor).toBe(45000);
      expect(summary.depositHold?.amountMinor).toBe(10000);
      expect(mocks.append).toHaveBeenCalledWith(
        't1',
        'b1',
        expect.objectContaining({
          kind: 'DEPOSIT_HELD',
          currency: 'DZD',
          amountMinor: 10000,
          sourceType: 'DEPOSIT_HOLD',
        }),
        null,
      );
    });

    it('skips the deposit hold when the snapshot carries no deposit', async () => {
      const mocks = buildMocks();
      const { service } = wireMocks(mocks);
      mocks.findIntentByBooking.mockResolvedValue(null);
      mocks.findBookingFinanceContext.mockResolvedValue(
        bookingFinance({
          priceSnapshots: [
            { pricingJson: { currency: 'DZD', totalMinor: 45000, depositMinor: 0 } },
          ],
        }),
      );
      mocks.createIntent.mockResolvedValue(intentRow({ depositMinor: 0 }));
      mocks.findIntentWithRelations.mockResolvedValue({
        ...intentRow({ depositMinor: 0 }),
        records: [],
        depositHold: null,
      });

      const summary = await service.getBookingPayments('t1', 'b1');

      expect(mocks.createDepositHold).not.toHaveBeenCalled();
      expect(mocks.append).not.toHaveBeenCalledWith(
        't1',
        'b1',
        expect.objectContaining({ kind: 'DEPOSIT_HELD' }),
        null,
      );
      expect(summary.depositHold).toBeNull();
    });

    it('refuses draft, pending and cancelled bookings', async () => {
      const mocks = buildMocks();
      const { service } = wireMocks(mocks);
      mocks.findIntentByBooking.mockResolvedValue(null);
      mocks.findBookingFinanceContext.mockResolvedValue(bookingFinance({ status: 'CANCELLED' }));
      expect(await codeOf(service.getBookingPayments('t1', 'b1'))).toBe(
        PaymentsErrorCode.PAYMENT_BOOKING_NOT_ELIGIBLE,
      );
    });

    it('404s unknown bookings and refuses missing snapshots', async () => {
      const mocks = buildMocks();
      const { service } = wireMocks(mocks);
      mocks.findIntentByBooking.mockResolvedValue(null);
      mocks.findBookingFinanceContext.mockResolvedValue(null);
      expect(await codeOf(service.getBookingPayments('t1', 'b1'))).toBe(
        PaymentsErrorCode.PAYMENT_BOOKING_NOT_FOUND,
      );

      mocks.findBookingFinanceContext.mockResolvedValue(
        bookingFinance({ priceSnapshots: [{ pricingJson: { currency: 'DZD' } }] }),
      );
      expect(await codeOf(service.getBookingPayments('t1', 'b1'))).toBe(
        PaymentsErrorCode.PAYMENT_PRICING_MISSING,
      );
    });

    it('projects the balance from confirmed records only', async () => {
      const mocks = buildMocks();
      const { service } = wireMocks(mocks);
      mocks.findIntentByBooking.mockResolvedValue(intentRow());
      mocks.findIntentWithRelations.mockResolvedValue({
        ...intentRow(),
        records: [
          recordRow({ id: 'r1', status: 'CONFIRMED', amountMinor: 20000, confirmedAt: new Date() }),
          recordRow({ id: 'r2', status: 'PENDING_CONFIRMATION', amountMinor: 25000 }),
        ],
        depositHold: holdRow(),
      });

      const summary = await service.getBookingPayments('t1', 'b1');

      expect(summary.status).toBe('PARTIALLY_SETTLED');
      expect(summary.paidMinor).toBe(20000);
      expect(summary.outstandingMinor).toBe(25000);
    });
  });

  describe('payment records (09-A02/09-A03/09-A05/09-A08)', () => {
    it('records a manual payment as pending confirmation', async () => {
      const mocks = buildMocks();
      const { service } = wireMocks(mocks);
      mocks.findIntentByBooking.mockResolvedValue(intentRow());
      mocks.confirmedMinorForIntent.mockResolvedValue(0);
      mocks.createRecord.mockResolvedValue(recordRow());

      const response = await service.recordPayment('t1', 'b1', 'u-staff', {
        method: 'CASH',
        amountMinor: 20000,
        note: 'counter',
      });

      expect(mocks.createRecord).toHaveBeenCalledWith({
        tenantId: 't1',
        intentId: 'int1',
        method: 'CASH',
        amountMinor: 20000,
        reference: null,
        note: 'counter',
        recordedById: 'u-staff',
      });
      expect(response.status).toBe('PENDING_CONFIRMATION');
      expect(response.amountMinor).toBe(20000);
    });

    it('rejects invalid records and over-outstanding amounts', async () => {
      const mocks = buildMocks();
      const { service } = wireMocks(mocks);
      mocks.findIntentByBooking.mockResolvedValue(intentRow());
      expect(await codeOf(service.recordPayment('t1', 'b1', 'u-staff', { method: 'CASH' }))).toBe(
        PaymentsErrorCode.PAYMENT_RECORD_INPUT_INVALID,
      );
      expect(
        await codeOf(
          service.recordPayment('t1', 'b1', 'u-staff', {
            method: 'BANK_TRANSFER',
            amountMinor: 1000,
          }),
        ),
      ).toBe(PaymentsErrorCode.PAYMENT_RECORD_INPUT_INVALID);

      mocks.confirmedMinorForIntent.mockResolvedValue(40000);
      expect(
        await codeOf(
          service.recordPayment('t1', 'b1', 'u-staff', { method: 'CASH', amountMinor: 10000 }),
        ),
      ).toBe(PaymentsErrorCode.PAYMENT_EXCEEDS_OUTSTANDING);
    });

    it('confirms pending records and surfaces the recomputed state', async () => {
      const mocks = buildMocks();
      const { service } = wireMocks(mocks);
      mocks.findIntentByBooking.mockResolvedValue(intentRow());
      mocks.confirmRecordWithinOutstanding.mockResolvedValue('OK');
      mocks.findRecord.mockResolvedValue(
        recordRow({
          status: 'CONFIRMED',
          confirmedById: 'u-admin',
          confirmedAt: new Date('2026-09-04T11:00:00Z'),
        }),
      );

      const response = await service.confirmRecord('t1', 'b1', 'rec1', 'u-admin');

      expect(mocks.confirmRecordWithinOutstanding).toHaveBeenCalledWith(
        't1',
        'int1',
        'rec1',
        'u-admin',
      );
      expect(response.status).toBe('CONFIRMED');
      expect(response.confirmedById).toBe('u-admin');
      expect(mocks.append).toHaveBeenCalledWith(
        't1',
        'b1',
        expect.objectContaining({
          kind: 'PAYMENT_CONFIRMED',
          currency: 'DZD',
          amountMinor: 20000,
          sourceType: 'PAYMENT_RECORD',
          sourceId: 'rec1',
        }),
        'u-admin',
      );
    });

    it('maps the atomic-gate outcomes to 409/404 errors', async () => {
      const mocks = buildMocks();
      const { service } = wireMocks(mocks);
      mocks.findIntentByBooking.mockResolvedValue(intentRow());

      mocks.confirmRecordWithinOutstanding.mockResolvedValue('NOT_FOUND');
      expect(await codeOf(service.confirmRecord('t1', 'b1', 'rec1', 'u-admin'))).toBe(
        PaymentsErrorCode.PAYMENT_RECORD_NOT_FOUND,
      );
      mocks.confirmRecordWithinOutstanding.mockResolvedValue('STATE');
      expect(await codeOf(service.confirmRecord('t1', 'b1', 'rec1', 'u-admin'))).toBe(
        PaymentsErrorCode.PAYMENT_RECORD_STATE,
      );
      mocks.confirmRecordWithinOutstanding.mockResolvedValue('EXCEEDS');
      expect(await codeOf(service.confirmRecord('t1', 'b1', 'rec1', 'u-admin'))).toBe(
        PaymentsErrorCode.PAYMENT_EXCEEDS_OUTSTANDING,
      );
    });

    it('voids only pending records and never confirmed money', async () => {
      const mocks = buildMocks();
      const { service } = wireMocks(mocks);
      mocks.findIntentByBooking.mockResolvedValue(intentRow());
      mocks.findRecord.mockResolvedValue(recordRow());
      mocks.voidRecord.mockResolvedValue(recordRow({ status: 'VOIDED' }));

      const response = await service.voidRecord('t1', 'b1', 'rec1');

      expect(response.status).toBe('VOIDED');
      expect(mocks.voidRecord).toHaveBeenCalledWith('rec1');
      expect(mocks.append).toHaveBeenCalledWith(
        't1',
        'b1',
        expect.objectContaining({ kind: 'PAYMENT_VOIDED', amountMinor: 0, sourceId: 'rec1' }),
        null,
      );

      mocks.findRecord.mockResolvedValue(recordRow({ status: 'CONFIRMED' }));
      expect(await codeOf(service.voidRecord('t1', 'b1', 'rec1'))).toBe(
        PaymentsErrorCode.PAYMENT_RECORD_STATE,
      );
    });

    it('hides records that belong to another booking intent', async () => {
      const mocks = buildMocks();
      const { service } = wireMocks(mocks);
      mocks.findIntentByBooking.mockResolvedValue(intentRow());
      mocks.findRecord.mockResolvedValue(recordRow({ intentId: 'other-intent' }));
      expect(await codeOf(service.voidRecord('t1', 'b1', 'rec1'))).toBe(
        PaymentsErrorCode.PAYMENT_RECORD_NOT_FOUND,
      );
    });
  });

  describe('deposit lifecycle (09-A06)', () => {
    it('releases the hold after the rental returns', async () => {
      const mocks = buildMocks();
      const { service } = wireMocks(mocks);
      mocks.findBookingFinanceContext.mockResolvedValue(bookingFinance({ status: 'RETURNED' }));
      mocks.findDepositHoldByBooking.mockResolvedValue(holdRow());
      mocks.releaseDepositHold.mockResolvedValue(
        holdRow({
          status: 'RELEASED',
          releasedById: 'u-admin',
          releasedAt: new Date('2026-09-04T12:00:00Z'),
          note: 'ok',
        }),
      );

      const response = await service.releaseDeposit('t1', 'b1', 'u-admin', 'ok');

      expect(mocks.releaseDepositHold).toHaveBeenCalledWith(
        'hold1',
        'u-admin',
        'ok',
        expect.any(Date) as never,
      );
      expect(response.status).toBe('RELEASED');
      expect(response.releasedById).toBe('u-admin');
      expect(mocks.append).toHaveBeenCalledWith(
        't1',
        'b1',
        expect.objectContaining({
          kind: 'DEPOSIT_RELEASED',
          amountMinor: 0,
          sourceType: 'DEPOSIT_HOLD',
          sourceId: 'hold1',
        }),
        'u-admin',
      );
    });

    it('guards state, eligibility and missing holds', async () => {
      const mocks = buildMocks();
      const { service } = wireMocks(mocks);

      mocks.findBookingFinanceContext.mockResolvedValue(bookingFinance({ status: 'ACTIVE' }));
      expect(await codeOf(service.releaseDeposit('t1', 'b1', 'u-admin', null))).toBe(
        PaymentsErrorCode.PAYMENT_DEPOSIT_NOT_RELEASABLE,
      );

      mocks.findBookingFinanceContext.mockResolvedValue(bookingFinance({ status: 'RETURNED' }));
      mocks.findDepositHoldByBooking.mockResolvedValue(null);
      expect(await codeOf(service.releaseDeposit('t1', 'b1', 'u-admin', null))).toBe(
        PaymentsErrorCode.PAYMENT_DEPOSIT_MISSING,
      );

      mocks.findDepositHoldByBooking.mockResolvedValue(holdRow({ status: 'REFUNDED' }));
      expect(await codeOf(service.releaseDeposit('t1', 'b1', 'u-admin', null))).toBe(
        PaymentsErrorCode.PAYMENT_DEPOSIT_STATE,
      );
    });
  });

  describe('me-portal (09-A04)', () => {
    it('serves own bookings only', async () => {
      const mocks = buildMocks();
      const { service } = wireMocks(mocks);
      mocks.findBookingFinanceContextForUser.mockResolvedValue(null);
      expect(await codeOf(service.getBookingPaymentsForUser('u-other', 'b1'))).toBe(
        PaymentsErrorCode.PAYMENT_BOOKING_NOT_FOUND,
      );
    });

    it('resolves the intent through the customer booking', async () => {
      const mocks = buildMocks();
      const { service } = wireMocks(mocks);
      mocks.findBookingFinanceContextForUser.mockResolvedValue({
        ...bookingFinance(),
        tenantId: 't1',
      });
      mocks.findIntentByBooking.mockResolvedValue(intentRow());
      mocks.findIntentWithRelations.mockResolvedValue({
        ...intentRow(),
        records: [],
        depositHold: null,
      });

      const summary = await service.getBookingPaymentsForUser('u1', 'b1');

      expect(summary.bookingId).toBe('b1');
      expect(summary.records).toEqual([]);
    });
  });
});

describe('PaymentsService (09-C)', () => {
  const wire = (overrides: (mocks: Mocks) => void) => {
    const mocks = buildMocks();
    mocks.findBookingFinanceContext.mockResolvedValue(bookingFinance());
    mocks.findBookingFinanceContextForUser.mockResolvedValue({
      ...bookingFinance(),
      tenantId: 't1',
    });
    overrides(mocks);
    return { service: wireMocks(mocks).service, mocks };
  };

  const ledgerWrites = (
    mocks: Mocks,
  ): { kind: string; amountMinor: number; sourceId: string | null }[] =>
    (mocks.append.mock.calls as unknown[][]).map(
      (call) => call[2] as { kind: string; amountMinor: number; sourceId: string | null },
    );

  describe('recordRefund / confirmRefund / voidRefund (09-C01/09-C02)', () => {
    it('records a refund pending confirmation and links a confirmed payment', async () => {
      const { service, mocks } = wire((m) => {
        m.findBookingFinanceContext.mockResolvedValue(bookingFinance({ status: 'CANCELLED' }));
        m.refundAmountsForBooking.mockResolvedValue({
          confirmedPaymentsMinor: 45000,
          confirmedRefundsMinor: 10000,
        });
        m.findConfirmedRecordForBooking.mockResolvedValue(recordRow({ status: 'CONFIRMED' }));
        m.createRefund.mockResolvedValue(refundRow({ paymentRecordId: 'rec1' }));
      });
      const response = await service.recordRefund('t1', 'b1', 'u-staff', {
        method: 'CASH',
        reason: 'CANCELLATION',
        amountMinor: 20000,
        paymentRecordId: 'rec1',
      });
      expect(response).toMatchObject({
        status: 'PENDING_CONFIRMATION',
        reason: 'CANCELLATION',
        paymentRecordId: 'rec1',
      });
      expect(mocks.createRefund).toHaveBeenCalledWith(
        expect.objectContaining({
          amountMinor: 20000,
          recordedById: 'u-staff',
          paymentRecordId: 'rec1',
        }),
      );
    });

    it('refuses a refund beyond confirmed payments and a refund on a draft booking', async () => {
      const { service } = wire((m) => {
        m.refundAmountsForBooking.mockResolvedValue({
          confirmedPaymentsMinor: 45000,
          confirmedRefundsMinor: 45000,
        });
      });
      await expect(
        codeOf(
          service.recordRefund('t1', 'b1', 'u-staff', {
            method: 'CASH',
            reason: 'OTHER',
            amountMinor: 1,
          }),
        ),
      ).resolves.toBe('PAYMENT_REFUND_EXCEEDS_RECEIVED');
      const draft = wire((m) => {
        m.findBookingFinanceContext.mockResolvedValue(bookingFinance({ status: 'DRAFT' }));
      });
      await expect(
        codeOf(
          draft.service.recordRefund('t1', 'b1', 'u-staff', {
            method: 'CASH',
            reason: 'OTHER',
            amountMinor: 1,
          }),
        ),
      ).resolves.toBe('PAYMENT_BOOKING_NOT_ELIGIBLE');
    });

    it('rejects invalid refund input and unknown payment links', async () => {
      const { service } = wire((m) => {
        m.findConfirmedRecordForBooking.mockResolvedValue(null);
      });
      await expect(
        codeOf(
          service.recordRefund('t1', 'b1', 'u-staff', {
            method: 'BANK_TRANSFER',
            reason: 'OTHER',
            amountMinor: 100,
          }),
        ),
      ).resolves.toBe('PAYMENT_REFUND_INPUT_INVALID');
      await expect(
        codeOf(
          service.recordRefund('t1', 'b1', 'u-staff', {
            method: 'CASH',
            reason: 'OTHER',
            amountMinor: 100,
            paymentRecordId: 'nope',
          }),
        ),
      ).resolves.toBe('PAYMENT_RECORD_NOT_FOUND');
    });

    it('confirms a pending refund and appends REFUND_CONFIRMED with the amount', async () => {
      const { service, mocks } = wire((m) => {
        m.confirmRefundWithinReceived.mockResolvedValue('OK');
        m.findRefund.mockResolvedValue(
          refundRow({
            status: 'CONFIRMED',
            confirmedById: 'u-fin',
            confirmedAt: new Date('2026-09-04T14:00:00Z'),
          }),
        );
      });
      const response = await service.confirmRefund('t1', 'b1', 'ref1', 'u-fin');
      expect(response.status).toBe('CONFIRMED');
      expect(
        ledgerWrites(mocks).some(
          (w) => w.kind === 'REFUND_CONFIRMED' && w.amountMinor === 20000 && w.sourceId === 'ref1',
        ),
      ).toBe(true);
    });

    it('maps refund confirm outcomes to 404/409 codes', async () => {
      for (const [outcome, code] of [
        ['NOT_FOUND', 'PAYMENT_REFUND_NOT_FOUND'],
        ['STATE', 'PAYMENT_REFUND_STATE'],
        ['EXCEEDS', 'PAYMENT_REFUND_EXCEEDS_RECEIVED'],
      ] as const) {
        const { service } = wire((m) => {
          m.confirmRefundWithinReceived.mockResolvedValue(outcome);
        });
        await expect(codeOf(service.confirmRefund('t1', 'b1', 'ref1', 'u-fin'))).resolves.toBe(
          code,
        );
      }
    });

    it('voids only pending refunds and records REFUND_VOIDED at zero', async () => {
      const confirmed = wire((m) => {
        m.findRefund.mockResolvedValue(refundRow({ status: 'CONFIRMED' }));
      });
      await expect(codeOf(confirmed.service.voidRefund('t1', 'b1', 'ref1'))).resolves.toBe(
        'PAYMENT_REFUND_STATE',
      );
      const missing = wire((m) => {
        m.findRefund.mockResolvedValue(null);
      });
      await expect(codeOf(missing.service.voidRefund('t1', 'b1', 'ref1'))).resolves.toBe(
        'PAYMENT_REFUND_NOT_FOUND',
      );
      const { service, mocks } = wire((m) => {
        m.findRefund.mockResolvedValue(refundRow());
        m.voidRefund.mockResolvedValue(refundRow({ status: 'VOIDED' }));
      });
      const response = await service.voidRefund('t1', 'b1', 'ref1');
      expect(response.status).toBe('VOIDED');
      expect(
        ledgerWrites(mocks).some((w) => w.kind === 'REFUND_VOIDED' && w.amountMinor === 0),
      ).toBe(true);
    });
  });

  describe('applyAdjustment / voidAdjustment (09-C03/09-C04)', () => {
    it('applies a damage charge once the rental returned and appends the event', async () => {
      const { service, mocks } = wire((m) => {
        m.findBookingFinanceContext.mockResolvedValue(bookingFinance({ status: 'RETURNED' }));
        m.createAdjustment.mockResolvedValue(adjustmentRow());
      });
      const response = await service.applyAdjustment('t1', 'b1', 'u-fin', {
        kind: 'CHARGE',
        reason: 'DAMAGE',
        amountMinor: 15000,
      });
      expect(response).toMatchObject({ kind: 'CHARGE', reason: 'DAMAGE', status: 'APPLIED' });
      expect(
        ledgerWrites(mocks).some((w) => w.kind === 'ADJUSTMENT_APPLIED' && w.amountMinor === 15000),
      ).toBe(true);
    });

    it('refuses reason/state mismatches and invalid input', async () => {
      const { service } = wire(() => undefined);
      await expect(
        codeOf(
          service.applyAdjustment('t1', 'b1', 'u-fin', {
            kind: 'CHARGE',
            reason: 'DAMAGE',
            amountMinor: 1000,
          }),
        ),
      ).resolves.toBe('PAYMENT_ADJUSTMENT_NOT_ELIGIBLE');
      await expect(
        codeOf(
          service.applyAdjustment('t1', 'b1', 'u-fin', {
            kind: 'FEE',
            reason: 'DAMAGE',
            amountMinor: 1000,
          }),
        ),
      ).resolves.toBe('PAYMENT_ADJUSTMENT_INPUT_INVALID');
    });

    it('voids applied adjustments as an append-only correction', async () => {
      const voided = wire((m) => {
        m.findAdjustment.mockResolvedValue(adjustmentRow({ status: 'VOIDED' }));
      });
      await expect(
        codeOf(voided.service.voidAdjustment('t1', 'b1', 'adj1', 'u-fin')),
      ).resolves.toBe('PAYMENT_ADJUSTMENT_STATE');
      const missing = wire((m) => {
        m.findAdjustment.mockResolvedValue(null);
      });
      await expect(
        codeOf(missing.service.voidAdjustment('t1', 'b1', 'adj1', 'u-fin')),
      ).resolves.toBe('PAYMENT_ADJUSTMENT_NOT_FOUND');
      const { service, mocks } = wire((m) => {
        m.findAdjustment.mockResolvedValue(adjustmentRow());
        m.voidAdjustment.mockResolvedValue(adjustmentRow({ status: 'VOIDED' }));
      });
      const response = await service.voidAdjustment('t1', 'b1', 'adj1', 'u-fin');
      expect(response.status).toBe('VOIDED');
      expect(
        ledgerWrites(mocks).some((w) => w.kind === 'ADJUSTMENT_VOIDED' && w.amountMinor === 0),
      ).toBe(true);
    });
  });

  describe('deposit refund/forfeit (09-C)', () => {
    it('refunds a held deposit and appends DEPOSIT_REFUNDED with the amount', async () => {
      const { service, mocks } = wire((m) => {
        m.findBookingFinanceContext.mockResolvedValue(bookingFinance({ status: 'RETURNED' }));
        m.findDepositHoldByBooking.mockResolvedValue(holdRow());
        m.refundDepositHold.mockResolvedValue(holdRow({ status: 'REFUNDED' }));
      });
      const response = await service.refundDeposit('t1', 'b1', 'u-fin', 'clean return');
      expect(response.status).toBe('REFUNDED');
      expect(
        ledgerWrites(mocks).some((w) => w.kind === 'DEPOSIT_REFUNDED' && w.amountMinor === 10000),
      ).toBe(true);
    });

    it('forfeits a held deposit only in the post-return window', async () => {
      const early = wire(() => undefined);
      await expect(codeOf(early.service.forfeitDeposit('t1', 'b1', 'u-fin', null))).resolves.toBe(
        'PAYMENT_DEPOSIT_NOT_RELEASABLE',
      );
      const noHold = wire((m) => {
        m.findBookingFinanceContext.mockResolvedValue(bookingFinance({ status: 'RETURNED' }));
        m.findDepositHoldByBooking.mockResolvedValue(null);
      });
      await expect(codeOf(noHold.service.forfeitDeposit('t1', 'b1', 'u-fin', null))).resolves.toBe(
        'PAYMENT_DEPOSIT_MISSING',
      );
      const { service, mocks } = wire((m) => {
        m.findBookingFinanceContext.mockResolvedValue(
          bookingFinance({ status: 'SETTLEMENT_PENDING' }),
        );
        m.findDepositHoldByBooking.mockResolvedValue(holdRow());
        m.forfeitDepositHold.mockResolvedValue(holdRow({ status: 'FORFEITED' }));
      });
      const response = await service.forfeitDeposit('t1', 'b1', 'u-fin', 'damage claim');
      expect(response.status).toBe('FORFEITED');
      expect(
        ledgerWrites(mocks).some((w) => w.kind === 'DEPOSIT_FORFEITED' && w.amountMinor === 10000),
      ).toBe(true);
    });
  });

  it('extends the summary with charges, refunds and the cancellation outcome (09-C02)', async () => {
    const { service } = wire((m) => {
      m.findBookingFinanceContext.mockResolvedValue(bookingFinance({ status: 'CANCELLED' }));
      m.findIntentByBooking.mockResolvedValue(intentRow({ status: 'SETTLED' }));
      m.findIntentWithRelations.mockResolvedValue({
        ...intentRow({ status: 'SETTLED' }),
        records: [recordRow({ status: 'CONFIRMED', amountMinor: 45000 })],
        depositHold: holdRow(),
      });
      m.listRefundsForBooking.mockResolvedValue([
        refundRow({ status: 'CONFIRMED', amountMinor: 20000 }),
        refundRow({ id: 'ref2', amountMinor: 5000 }),
      ]);
      m.listAdjustmentsForBooking.mockResolvedValue([
        adjustmentRow({ reason: 'CANCELLATION_FEE', amountMinor: 10000 }),
        adjustmentRow({ id: 'adj2', status: 'VOIDED', amountMinor: 3000 }),
      ]);
    });
    const summary = await service.getBookingPayments('t1', 'b1');
    expect(summary.adjustments).toEqual({ chargesMinor: 10000, creditsMinor: 0 });
    expect(summary.effectiveTotalMinor).toBe(55000);
    expect(summary.refundedMinor).toBe(20000);
    expect(summary.pendingRefundMinor).toBe(5000);
    expect(summary.cancellation).toEqual({
      refundDueMinor: 35000,
      confirmedRefundMinor: 20000,
      outstandingRefundMinor: 15000,
    });
  });
});
