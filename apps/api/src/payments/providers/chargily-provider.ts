import { createHmac, timingSafeEqual } from 'node:crypto';
import { ProviderEventEnvelope, PaymentProviderPort } from './payment-provider.port';

/**
 * PHASE-09 / 09-D05 — future Chargily Pay adapter contract (skeleton).
 *
 * Chargily Pay advertises CIB / EDAHABIA / QR payments with API
 * integration (docs/43 — a future integration reference, not a hard
 * dependency). This adapter ships DISABLED by default: while disabled it
 * verifies nothing and every webhook is refused. Enabling a live provider
 * requires the docs/43 checklist first (merchant eligibility, fees/limits,
 * settlement behavior, verified webhooks, reconciliation, refund/failure/
 * duplicate testing, legal review).
 *
 * Webhook authenticity (09-D03): HMAC-SHA256 hex of the raw request body
 * with the tenant/platform webhook secret, compared in constant time.
 */
export interface ChargilyConfig {
  enabled: boolean;
  webhookSecret: string | null;
}

/** Chargily-style event payload (reference shape for the future adapter). */
interface ChargilyWebhookPayload {
  id?: unknown;
  type?: unknown;
  data?: {
    id?: unknown;
    metadata?: unknown;
    amount?: unknown;
    currency?: unknown;
  };
}

export class ChargilyPaymentProvider implements PaymentProviderPort {
  readonly providerId = 'chargily';
  readonly displayName = 'Chargily Pay (CIB / EDAHABIA / QR) — future';

  readonly capabilities = { onlineCheckout: true, refunds: true, webhooks: true } as const;

  constructor(private readonly config: ChargilyConfig) {}

  /** Configured adapters sign events; a disabled adapter refuses all. */
  verifyWebhookSignature(rawBody: Buffer, signatureHeader: string | undefined): boolean {
    if (!this.config.enabled || !this.config.webhookSecret || !signatureHeader) {
      return false;
    }
    const expected = createHmac('sha256', this.config.webhookSecret).update(rawBody).digest('hex');
    const received = signatureHeader.trim().replace(/^sha256=/i, '');
    if (expected.length !== received.length) {
      return false;
    }
    return timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(received, 'utf8'));
  }

  parseWebhookEvent(rawBody: Buffer): ProviderEventEnvelope {
    const parsed = JSON.parse(rawBody.toString('utf8')) as ChargilyWebhookPayload;
    const externalEventId = typeof parsed.id === 'string' ? parsed.id : '';
    const eventType = typeof parsed.type === 'string' ? parsed.type : '';
    if (!externalEventId || !eventType) {
      throw new Error('Chargily webhook payload misses id/type.');
    }
    const metadata =
      parsed.data && typeof parsed.data.metadata === 'object' && parsed.data.metadata !== null
        ? (parsed.data.metadata as Record<string, unknown>)
        : {};
    const envelope: ProviderEventEnvelope = {
      externalEventId,
      eventType,
      payload: parsed as Record<string, unknown>,
    };
    if (typeof metadata.bookingId === 'string') {
      envelope.bookingId = metadata.bookingId;
    }
    if (typeof metadata.tenantId === 'string') {
      envelope.tenantId = metadata.tenantId;
    }
    if (typeof metadata.paymentRecordId === 'string') {
      envelope.paymentRecordId = metadata.paymentRecordId;
    }
    return envelope;
  }
}
