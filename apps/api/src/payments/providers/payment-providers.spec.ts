import { createHmac } from 'node:crypto';
import { ChargilyPaymentProvider } from './chargily-provider';
import { ManualPaymentProvider } from './manual-provider';

/** PHASE-09 / 09-D01/03/05 provider adapter contracts. */

describe('ManualPaymentProvider (09-D01)', () => {
  const provider = new ManualPaymentProvider();

  it('declares the manual R1 surface: no checkout, no refunds, no webhooks', () => {
    expect(provider.providerId).toBe('manual');
    expect(provider.capabilities).toEqual({
      onlineCheckout: false,
      refunds: false,
      webhooks: false,
    });
  });

  it('refuses every webhook — manual money settles via staff confirmation only', () => {
    expect(provider.verifyWebhookSignature(Buffer.from('{}'), 'anything')).toBe(false);
    expect(() => provider.parseWebhookEvent()).toThrow(/no webhook events/);
  });
});

describe('ChargilyPaymentProvider (09-D05 skeleton)', () => {
  const secret = 'whsec_test_0123456789abcdef0123456789abcdef';
  const body = Buffer.from(
    JSON.stringify({
      id: 'evt_01',
      type: 'checkout.paid',
      data: { metadata: { tenantId: 't1', bookingId: 'b1', paymentRecordId: 'r1' } },
    }),
  );
  const sign = (payload: Buffer, key: string) =>
    createHmac('sha256', key).update(payload).digest('hex');

  it('disabled by default: verifies nothing until the docs/43 checklist clears', () => {
    const provider = new ChargilyPaymentProvider({ enabled: false, webhookSecret: secret });
    expect(provider.capabilities).toEqual({ onlineCheckout: true, refunds: true, webhooks: true });
    expect(provider.verifyWebhookSignature(body, sign(body, secret))).toBe(false);
  });

  it('enabled without a secret still refuses events', () => {
    const provider = new ChargilyPaymentProvider({ enabled: true, webhookSecret: null });
    expect(provider.verifyWebhookSignature(body, sign(body, secret))).toBe(false);
  });

  it('verifies the HMAC-SHA256 hex of the raw body in constant time', () => {
    const provider = new ChargilyPaymentProvider({ enabled: true, webhookSecret: secret });
    expect(provider.verifyWebhookSignature(body, sign(body, secret))).toBe(true);
    expect(provider.verifyWebhookSignature(body, `sha256=${sign(body, secret)}`)).toBe(true);
    expect(provider.verifyWebhookSignature(body, sign(body, 'wrong-secret'))).toBe(false);
    expect(
      provider.verifyWebhookSignature(Buffer.from('{"tampered":true}'), sign(body, secret)),
    ).toBe(false);
    expect(provider.verifyWebhookSignature(body, undefined)).toBe(false);
    expect(provider.verifyWebhookSignature(body, 'zz')).toBe(false); // length mismatch path
  });

  it('normalizes verified payloads into the internal envelope', () => {
    const provider = new ChargilyPaymentProvider({ enabled: true, webhookSecret: secret });
    const envelope = provider.parseWebhookEvent(body);
    expect(envelope).toMatchObject({
      externalEventId: 'evt_01',
      eventType: 'checkout.paid',
      tenantId: 't1',
      bookingId: 'b1',
      paymentRecordId: 'r1',
    });
    expect(() => provider.parseWebhookEvent(Buffer.from('{"type":"x"}'))).toThrow(/id\/type/);
  });
});
