import { ProviderEventEnvelope, PaymentProviderPort } from './payment-provider.port';

/**
 * 09-D01: the Release-1 provider — manual agency workflows only (cash,
 * bank transfer with reference, pay at agency, deposit, partial pay,
 * staff confirmation). It publishes no webhooks and settles nothing by
 * itself: staff confirmation IS the settlement signal (docs/43).
 */
export class ManualPaymentProvider implements PaymentProviderPort {
  readonly providerId = 'manual';
  readonly displayName = 'Manual / agency-recorded payments';
  readonly capabilities = { onlineCheckout: false, refunds: false, webhooks: false } as const;

  /** The manual provider accepts no webhooks — every event is refused. */
  verifyWebhookSignature(rawBody: Buffer, signatureHeader: string | undefined): boolean {
    void rawBody;
    void signatureHeader;
    return false;
  }

  parseWebhookEvent(): ProviderEventEnvelope {
    throw new Error('The manual payment provider emits no webhook events.');
  }
}
