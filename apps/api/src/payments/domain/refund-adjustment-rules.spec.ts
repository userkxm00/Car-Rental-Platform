import {
  canRecordRefund,
  computeCancellationOutcome,
  computeEffectiveTotalMinor,
  isAdjustmentReasonEligible,
  isRefundEligibleStatus,
  validateAdjustmentInput,
  validateRefundInput,
} from './refund-adjustment-rules';

describe('refund & adjustment domain rules (09-C)', () => {
  describe('eligibility windows', () => {
    it('refunds apply to committed and cancelled/no-show bookings, never drafts', () => {
      expect(isRefundEligibleStatus('CONFIRMED')).toBe(true);
      expect(isRefundEligibleStatus('COMPLETED')).toBe(true);
      expect(isRefundEligibleStatus('CANCELLED')).toBe(true);
      expect(isRefundEligibleStatus('NO_SHOW')).toBe(true);
      expect(isRefundEligibleStatus('DRAFT')).toBe(false);
      expect(isRefundEligibleStatus('PENDING_CONFIRMATION')).toBe(false);
      expect(isRefundEligibleStatus('EXPIRED')).toBe(false);
    });

    it('gates adjustment reasons to the booking state', () => {
      // Post-use charges open after the rental returned.
      expect(isAdjustmentReasonEligible('DAMAGE', 'CONFIRMED')).toBe(false);
      expect(isAdjustmentReasonEligible('DAMAGE', 'RETURNED')).toBe(true);
      expect(isAdjustmentReasonEligible('FUEL', 'SETTLEMENT_PENDING')).toBe(true);
      expect(isAdjustmentReasonEligible('LATE_RETURN', 'COMPLETED')).toBe(true);
      // Cancellation fees belong to cancelled/no-show outcomes.
      expect(isAdjustmentReasonEligible('CANCELLATION_FEE', 'CONFIRMED')).toBe(false);
      expect(isAdjustmentReasonEligible('CANCELLATION_FEE', 'CANCELLED')).toBe(true);
      expect(isAdjustmentReasonEligible('CANCELLATION_FEE', 'NO_SHOW')).toBe(true);
      // Goodwill works wherever refunds are eligible.
      expect(isAdjustmentReasonEligible('GOODWILL', 'CONFIRMED')).toBe(true);
      expect(isAdjustmentReasonEligible('GOODWILL', 'DRAFT')).toBe(false);
    });
  });

  describe('validateRefundInput (09-C01)', () => {
    it('accepts a cash refund with a mandatory reason', () => {
      expect(
        validateRefundInput({
          method: 'CASH',
          reason: 'CANCELLATION',
          amountMinor: 20000,
          note: 'counter',
        }),
      ).toEqual({
        method: 'CASH',
        reason: 'CANCELLATION',
        amountMinor: 20000,
        reference: null,
        note: 'counter',
      });
    });

    it('rejects a bank refund without its reference evidence', () => {
      expect(
        validateRefundInput({ method: 'BANK_TRANSFER', reason: 'OTHER', amountMinor: 100 }),
      ).toBeNull();
      expect(
        validateRefundInput({
          method: 'BANK_TRANSFER',
          reason: 'OTHER',
          amountMinor: 100,
          reference: 'VIR-1',
        }),
      ).toEqual({
        method: 'BANK_TRANSFER',
        reason: 'OTHER',
        amountMinor: 100,
        reference: 'VIR-1',
        note: null,
      });
    });

    it('rejects missing reason, bad method and non-integer or out-of-range amounts', () => {
      expect(validateRefundInput({ method: 'CASH', amountMinor: 100 })).toBeNull();
      expect(validateRefundInput({ method: 'CARD', reason: 'OTHER', amountMinor: 100 })).toBeNull();
      expect(
        validateRefundInput({ method: 'CASH', reason: 'OTHER', amountMinor: 12.5 }),
      ).toBeNull();
      expect(validateRefundInput({ method: 'CASH', reason: 'OTHER', amountMinor: 0 })).toBeNull();
      expect(validateRefundInput({ method: 'CASH', reason: 'NOPE', amountMinor: 100 })).toBeNull();
      expect(validateRefundInput('x')).toBeNull();
    });
  });

  describe('validateAdjustmentInput (09-C03/09-C04)', () => {
    it('accepts a damage charge and a goodwill credit', () => {
      expect(
        validateAdjustmentInput({ kind: 'CHARGE', reason: 'DAMAGE', amountMinor: 15000 }),
      ).toEqual({
        kind: 'CHARGE',
        reason: 'DAMAGE',
        amountMinor: 15000,
        note: null,
      });
      expect(
        validateAdjustmentInput({
          kind: 'CREDIT',
          reason: 'GOODWILL',
          amountMinor: 5000,
          note: 'loyal customer',
        }),
      ).toEqual({ kind: 'CREDIT', reason: 'GOODWILL', amountMinor: 5000, note: 'loyal customer' });
    });

    it('rejects bad kind/reason and non-positive or fractional amounts', () => {
      expect(
        validateAdjustmentInput({ kind: 'FEE', reason: 'DAMAGE', amountMinor: 100 }),
      ).toBeNull();
      expect(
        validateAdjustmentInput({ kind: 'CHARGE', reason: 'NOPE', amountMinor: 100 }),
      ).toBeNull();
      expect(
        validateAdjustmentInput({ kind: 'CHARGE', reason: 'DAMAGE', amountMinor: -10 }),
      ).toBeNull();
      expect(
        validateAdjustmentInput({ kind: 'CHARGE', reason: 'DAMAGE', amountMinor: 10.5 }),
      ).toBeNull();
      expect(validateAdjustmentInput(null)).toBeNull();
    });
  });

  describe('money projections', () => {
    it('extends the collectible total with charges minus credits, floored at zero', () => {
      expect(computeEffectiveTotalMinor(45000, 15000, 0)).toBe(60000);
      expect(computeEffectiveTotalMinor(45000, 0, 5000)).toBe(40000);
      expect(computeEffectiveTotalMinor(45000, 2000, 0)).toBe(47000);
      expect(computeEffectiveTotalMinor(3000, 0, 9999)).toBe(0);
    });

    it('caps refunds at confirmed payments (09-C01)', () => {
      expect(canRecordRefund(45000, 0, 45000)).toBe(true);
      expect(canRecordRefund(45000, 44999, 1)).toBe(true);
      expect(canRecordRefund(45000, 45000, 1)).toBe(false);
      expect(canRecordRefund(0, 0, 1)).toBe(false);
      expect(canRecordRefund(45000, 0, 0)).toBe(false);
    });

    it('derives the cancellation outcome against retained charges (09-C02)', () => {
      expect(
        computeCancellationOutcome({
          bookingStatus: 'CANCELLED',
          confirmedPaymentsMinor: 45000,
          chargesMinor: 10000,
          creditsMinor: 0,
          confirmedRefundsMinor: 20000,
        }),
      ).toEqual({
        refundDueMinor: 35000,
        confirmedRefundMinor: 20000,
        outstandingRefundMinor: 15000,
      });
      // Credits cannot push the retained amount negative.
      expect(
        computeCancellationOutcome({
          bookingStatus: 'NO_SHOW',
          confirmedPaymentsMinor: 45000,
          chargesMinor: 0,
          creditsMinor: 5000,
          confirmedRefundsMinor: 45000,
        }),
      ).toEqual({ refundDueMinor: 45000, confirmedRefundMinor: 45000, outstandingRefundMinor: 0 });
    });

    it('reports no cancellation outcome while the booking is alive', () => {
      expect(
        computeCancellationOutcome({
          bookingStatus: 'CONFIRMED',
          confirmedPaymentsMinor: 45000,
          chargesMinor: 0,
          creditsMinor: 0,
          confirmedRefundsMinor: 0,
        }),
      ).toBeNull();
    });
  });
});
