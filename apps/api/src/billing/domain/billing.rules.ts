/**
 * 09-B billing domain rules.
 *
 * Financial integrity (docs/06) carries over from 09-A:
 *  - ledger entries are append-only — nothing updates or deletes them;
 *  - every ledger entry is anchored to a booking and its currency comes
 *    from the immutable snapshot (never client input);
 *  - invoice totals are assembled from a server-side item composition
 *    plan, never from client-supplied numbers;
 *  - voiding an invoice preserves the historical row and ledger path
 *    (a corrected settlement is void + a fresh numbered invoice).
 */

export const BILLING_INVOICE_PREFIX = 'INV';

export interface LedgerWrite {
  kind:
    | 'PAYMENT_CONFIRMED'
    | 'PAYMENT_VOIDED'
    | 'DEPOSIT_HELD'
    | 'DEPOSIT_RELEASED'
    | 'INVOICE_ISSUED'
    | 'INVOICE_VOIDED'
    | 'REFUND_CONFIRMED'
    | 'REFUND_VOIDED'
    | 'DEPOSIT_REFUNDED'
    | 'DEPOSIT_FORFEITED'
    | 'ADJUSTMENT_APPLIED'
    | 'ADJUSTMENT_VOIDED';
  currency: string;
  amountMinor: number;
  sourceType:
    'PAYMENT_RECORD' | 'DEPOSIT_HOLD' | 'INVOICE' | 'REFUND_RECORD' | 'FINANCIAL_ADJUSTMENT';
  sourceId: string | null;
  description: string | null;
}

export interface InvoiceCompositionItem {
  kind: string;
  description: string;
  amountMinor: number;
}

export interface InvoiceComposition {
  currency: string;
  totalMinor: number;
  items: InvoiceCompositionItem[];
}

/** The amount may not reference anything except a well-formed plan. */
export function composeInvoiceItemsFromTotals(totals: {
  currency: string;
  totalMinor: number;
  depositMinor: number;
}): InvoiceComposition {
  const items: InvoiceCompositionItem[] = [];
  if (totals.depositMinor > 0) {
    items.push({
      kind: 'DEPOSIT',
      description: 'Deposit on booking start',
      amountMinor: totals.depositMinor,
    });
  }
  items.push({
    kind: 'RENTAL',
    description: 'Rental charges',
    amountMinor: totals.totalMinor - totals.depositMinor,
  });
  return { currency: totals.currency, totalMinor: totals.totalMinor, items };
}

/** One active (ISSUED) invoice per booking — corrected settlements go through void + re-issue. */
export function composeInvoiceNumber(bookingNumber: string, sequence: number): string {
  const n = `${sequence}`.padStart(3, '0');
  return `${BILLING_INVOICE_PREFIX}-${bookingNumber}-${n}`;
}

export interface LedgerLine<T> {
  kind: T;
  description: string | null;
  amountMinor: number;
  sourceId: string | null;
  createdAt: Date;
}

/** Invariants on a ledger window: chronological order and no holes. */
export function isLedgerLineOrdered(createdAt: Date, previous: Date | null): boolean {
  if (previous === null) {
    return true;
  }
  return createdAt.getTime() >= previous.getTime();
}

/** DZD 1,000.00 as "1 000,00 DZD" — a conservative presentational helper. */
export function formatMinorAmountForDisplay(currency: string, amountMinor: number): string {
  const fractionDigits = currency === 'TND' ? 3 : 2;
  const major = amountMinor / Math.pow(10, fractionDigits);
  const formatted = new Intl.NumberFormat('fr-DZ', {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  })
    .format(major)
    // ICU may emit U+202F (narrow no-break space) as the group
    // separator — normalise it so display output is stable everywhere.
    .replace(/\u202f/g, '\u00a0')
    .replace(/\u00a0/g, ' ');
  return `${formatted} ${currency}`;
}

// ── 09-B07 reconciliation ────────────────────────────────────────────────────

/**
 * 09-B07: the staff reconciliation view re-derives every money projection
 * from its raw sources (09-A records/holds, the invoice rows and the
 * append-only ledger) and cross-checks them — a drift introduced by an
 * out-of-band write must surface as `reconciled: false`, never be
 * silently absorbed (docs/06 financial integrity).
 */

export interface FinanceSourceRecord {
  id: string;
  status: 'PENDING_CONFIRMATION' | 'CONFIRMED' | 'VOIDED';
  amountMinor: number;
}

export interface FinanceSourceIntent {
  status: 'OPEN' | 'PARTIALLY_SETTLED' | 'SETTLED';
  totalMinor: number;
  depositMinor: number;
}

export interface FinanceSourceHold {
  id: string;
  status: 'HELD' | 'RELEASED' | 'REFUNDED' | 'FORFEITED';
  amountMinor: number;
}

export interface FinanceSourceInvoice {
  id: string;
  status: 'ISSUED' | 'VOIDED';
  totalMinor: number;
}

/** 09-C refund records feeding the reconciliation source. */
export interface FinanceSourceRefund {
  id: string;
  status: 'PENDING_CONFIRMATION' | 'CONFIRMED' | 'VOIDED';
  amountMinor: number;
}

/** 09-C financial adjustments feeding the reconciliation source. */
export interface FinanceSourceAdjustment {
  id: string;
  kind: 'CHARGE' | 'CREDIT';
  status: 'APPLIED' | 'VOIDED';
  amountMinor: number;
}

export interface FinanceSourceLedgerRow {
  kind: string;
  sourceId: string | null;
}

export interface FinanceSource {
  currency: string;
  snapshot: { totalMinor: number; depositMinor: number } | null;
  intent: FinanceSourceIntent | null;
  records: FinanceSourceRecord[];
  hold: FinanceSourceHold | null;
  invoices: FinanceSourceInvoice[];
  refunds: FinanceSourceRefund[];
  adjustments: FinanceSourceAdjustment[];
  ledger: FinanceSourceLedgerRow[];
}

export interface FinanceReconciliation {
  currency: string;
  snapshotPresent: boolean;
  /** Σ APPLIED charges / credits (09-C) — drive the effective collectible. */
  chargesMinor: number;
  creditsMinor: number;
  /** max(0, intentTotal + charges − credits) — what the booking may actually collect. */
  effectiveTotalMinor: number;
  /** Σ CONFIRMED refunds (09-C). */
  refundedConfirmedMinor: number;
  /** paid = Σ CONFIRMED records; the intent derives against the effective total. */
  intentMatchesRecords: boolean;
  /** Σ CONFIRMED refunds never exceeds Σ CONFIRMED payments (09-C cap). */
  refundsWithinPayments: boolean;
  /** Intent (when created) carries the immutable snapshot totals. */
  intentMatchesSnapshot: boolean;
  /** The active (ISSUED) invoice, when one exists, totals the snapshot. */
  invoiceMatchesSnapshot: boolean;
  /** Every money fact has exactly its expected ledger events — no more, no less. */
  eventsComplete: boolean;
  reconciled: boolean;
}

const countRowsFor = (ledger: FinanceSourceLedgerRow[], kind: string, sourceId: string): number =>
  ledger.filter((row) => row.kind === kind && row.sourceId === sourceId).length;

export function deriveFinanceReconciliation(source: FinanceSource): FinanceReconciliation {
  const snapshotPresent = source.snapshot !== null;

  // 09-C: the effective collectible shifts with APPLIED adjustments — the
  // reconciliation mirrors the same projection the payment summary exposes.
  const applied = source.adjustments.filter((adjustment) => adjustment.status === 'APPLIED');
  const chargesMinor = applied
    .filter((adjustment) => adjustment.kind === 'CHARGE')
    .reduce((sum, adjustment) => sum + adjustment.amountMinor, 0);
  const creditsMinor = applied
    .filter((adjustment) => adjustment.kind === 'CREDIT')
    .reduce((sum, adjustment) => sum + adjustment.amountMinor, 0);
  const refundedConfirmedMinor = source.refunds
    .filter((refund) => refund.status === 'CONFIRMED')
    .reduce((sum, refund) => sum + refund.amountMinor, 0);

  const paidMinor = source.records
    .filter((record) => record.status === 'CONFIRMED')
    .reduce((sum, record) => sum + record.amountMinor, 0);
  const effectiveTotalMinor = Math.max(
    0,
    (source.intent?.totalMinor ?? 0) + chargesMinor - creditsMinor,
  );
  const pendingOrVoidOnly = source.records.every(
    (record) => record.status === 'PENDING_CONFIRMATION' || record.status === 'VOIDED',
  );
  const expectedIntentStatus =
    source.intent === null
      ? null
      : paidMinor === 0
        ? 'OPEN'
        : paidMinor < effectiveTotalMinor
          ? 'PARTIALLY_SETTLED'
          : 'SETTLED';
  const intentMatchesRecords =
    source.intent === null
      ? pendingOrVoidOnly
      : paidMinor >= 0 &&
        paidMinor <= effectiveTotalMinor &&
        source.intent.status === expectedIntentStatus;

  const refundsWithinPayments = refundedConfirmedMinor <= paidMinor;

  const snapshot = source.snapshot;
  const intentMatchesSnapshot =
    source.intent === null ||
    (snapshot !== null &&
      source.intent.totalMinor === snapshot.totalMinor &&
      source.intent.depositMinor === snapshot.depositMinor);

  const activeInvoice = source.invoices.find((invoice) => invoice.status === 'ISSUED') ?? null;
  const invoiceMatchesSnapshot =
    activeInvoice === null ||
    (snapshot !== null && activeInvoice.totalMinor === snapshot.totalMinor);

  const recordEvents = source.records.every((record) => {
    if (record.status === 'CONFIRMED') {
      return countRowsFor(source.ledger, 'PAYMENT_CONFIRMED', record.id) === 1;
    }
    if (record.status === 'VOIDED') {
      return countRowsFor(source.ledger, 'PAYMENT_VOIDED', record.id) === 1;
    }
    return (
      countRowsFor(source.ledger, 'PAYMENT_CONFIRMED', record.id) === 0 &&
      countRowsFor(source.ledger, 'PAYMENT_VOIDED', record.id) === 0
    );
  });
  // 09-C: every terminal hold outcome carries exactly its DEPOSIT_* row.
  const holdEvents =
    source.hold === null
      ? source.ledger.every(
          (row) =>
            row.kind !== 'DEPOSIT_HELD' &&
            row.kind !== 'DEPOSIT_RELEASED' &&
            row.kind !== 'DEPOSIT_REFUNDED' &&
            row.kind !== 'DEPOSIT_FORFEITED',
        )
      : countRowsFor(source.ledger, 'DEPOSIT_HELD', source.hold.id) === 1 &&
        (source.hold.status === 'RELEASED'
          ? countRowsFor(source.ledger, 'DEPOSIT_RELEASED', source.hold.id) === 1 &&
            countRowsFor(source.ledger, 'DEPOSIT_REFUNDED', source.hold.id) === 0 &&
            countRowsFor(source.ledger, 'DEPOSIT_FORFEITED', source.hold.id) === 0
          : source.hold.status === 'REFUNDED'
            ? countRowsFor(source.ledger, 'DEPOSIT_REFUNDED', source.hold.id) === 1 &&
              countRowsFor(source.ledger, 'DEPOSIT_RELEASED', source.hold.id) === 0 &&
              countRowsFor(source.ledger, 'DEPOSIT_FORFEITED', source.hold.id) === 0
            : source.hold.status === 'FORFEITED'
              ? countRowsFor(source.ledger, 'DEPOSIT_FORFEITED', source.hold.id) === 1 &&
                countRowsFor(source.ledger, 'DEPOSIT_RELEASED', source.hold.id) === 0 &&
                countRowsFor(source.ledger, 'DEPOSIT_REFUNDED', source.hold.id) === 0
              : countRowsFor(source.ledger, 'DEPOSIT_RELEASED', source.hold.id) === 0 &&
                countRowsFor(source.ledger, 'DEPOSIT_REFUNDED', source.hold.id) === 0 &&
                countRowsFor(source.ledger, 'DEPOSIT_FORFEITED', source.hold.id) === 0);
  const invoiceEvents = source.invoices.every((invoice) =>
    invoice.status === 'ISSUED'
      ? countRowsFor(source.ledger, 'INVOICE_ISSUED', invoice.id) === 1 &&
        countRowsFor(source.ledger, 'INVOICE_VOIDED', invoice.id) === 0
      : countRowsFor(source.ledger, 'INVOICE_ISSUED', invoice.id) === 1 &&
        countRowsFor(source.ledger, 'INVOICE_VOIDED', invoice.id) === 1,
  );
  // 09-C: refund and adjustment rows carry exactly their status events.
  const refundEvents = source.refunds.every((refund) => {
    if (refund.status === 'CONFIRMED') {
      return (
        countRowsFor(source.ledger, 'REFUND_CONFIRMED', refund.id) === 1 &&
        countRowsFor(source.ledger, 'REFUND_VOIDED', refund.id) === 0
      );
    }
    if (refund.status === 'VOIDED') {
      return (
        countRowsFor(source.ledger, 'REFUND_VOIDED', refund.id) === 1 &&
        countRowsFor(source.ledger, 'REFUND_CONFIRMED', refund.id) === 0
      );
    }
    return (
      countRowsFor(source.ledger, 'REFUND_CONFIRMED', refund.id) === 0 &&
      countRowsFor(source.ledger, 'REFUND_VOIDED', refund.id) === 0
    );
  });
  const adjustmentEvents = source.adjustments.every((adjustment) => {
    if (adjustment.status === 'APPLIED') {
      return (
        countRowsFor(source.ledger, 'ADJUSTMENT_APPLIED', adjustment.id) === 1 &&
        countRowsFor(source.ledger, 'ADJUSTMENT_VOIDED', adjustment.id) === 0
      );
    }
    return (
      countRowsFor(source.ledger, 'ADJUSTMENT_APPLIED', adjustment.id) === 1 &&
      countRowsFor(source.ledger, 'ADJUSTMENT_VOIDED', adjustment.id) === 1
    );
  });
  const eventsComplete =
    recordEvents && holdEvents && invoiceEvents && refundEvents && adjustmentEvents;

  return {
    currency: source.currency,
    snapshotPresent,
    chargesMinor,
    creditsMinor,
    effectiveTotalMinor,
    refundedConfirmedMinor,
    intentMatchesRecords,
    refundsWithinPayments,
    intentMatchesSnapshot,
    invoiceMatchesSnapshot,
    eventsComplete,
    reconciled:
      snapshotPresent &&
      intentMatchesRecords &&
      refundsWithinPayments &&
      intentMatchesSnapshot &&
      invoiceMatchesSnapshot &&
      eventsComplete,
  };
}
