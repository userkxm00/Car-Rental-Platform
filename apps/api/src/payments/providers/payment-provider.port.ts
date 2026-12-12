/**
 * PHASE-09 / 09-D01 — the payment-provider port.
 *
 * Release 1 is manual-first (docs/43): money moves through the 09-A
 * record/confirm pipeline (cash, bank transfer with reference, pay at
 * agency, deposit, partial pay, staff confirmation). Online providers are
 * optional R2+ adapters behind this port — never a hard dependency.
 *
 * The boundary rule (docs/43): provider status is NOT internal financial
 * truth. A provider event flows
 *   receipt → signature verification → idempotent inbox persistence →
 *   reconciliation → internal payment transaction
 * and a client redirect alone never settles money.
 */

/** Normalized provider event after signature verification (09-D02). */
export interface ProviderEventEnvelope {
  /** The provider's own unique event id — drives 09-D04 idempotency. */
  externalEventId: string;
  /** Provider event type (e.g. 'checkout.paid'); adapter-owned vocabulary. */
  eventType: string;
  /** Parsed payload as delivered by the provider (stored verbatim). */
  payload: Record<string, unknown>;
  /** Optional reconciliation hints the adapter extracts from the payload. */
  tenantId?: string;
  bookingId?: string;
  paymentRecordId?: string;
  amountMinor?: number;
  currency?: string;
}

export interface PaymentProviderCapabilities {
  /** The provider can host an online checkout flow. */
  onlineCheckout: boolean;
  /** The provider can execute refunds programmatically. */
  refunds: boolean;
  /** The provider delivers signed webhooks. */
  webhooks: boolean;
}

export interface PaymentProviderPort {
  /** Stable adapter id used in webhook URLs and the inbox uniqueness key. */
  readonly providerId: string;
  readonly displayName: string;
  readonly capabilities: PaymentProviderCapabilities;

  /**
   * 09-D03: verify the authenticity of an inbound webhook over the RAW
   * body. Adapters without webhook support always return false — their
   * endpoint refuses every event (the manual R1 provider works this way).
   */
  verifyWebhookSignature(rawBody: Buffer, signatureHeader: string | undefined): boolean;

  /**
   * Normalize a VERIFIED raw payload into the internal envelope. Called
   * only after verifyWebhookSignature passed; throws on malformed payloads.
   */
  parseWebhookEvent(rawBody: Buffer): ProviderEventEnvelope;
}

/** Injection token for the provider registry (array of adapters). */
export const PAYMENT_PROVIDERS = Symbol('PAYMENT_PROVIDERS');
