import type { HttpException } from '@nestjs/common';
import { WebhookInboxService } from './webhook-inbox.service';
import { PaymentsRepository } from '../infrastructure/payments.repository';
import { PaymentProviderPort } from '../providers/payment-provider.port';

/** PHASE-09 / 09-D02..04 webhook inbox orchestration over mocked persistence. */

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    const response = (error as HttpException).getResponse();
    return (response as { code?: string })?.code ?? '';
  }
  throw new Error('expected the promise to reject');
}

const stubProvider = (overrides: Partial<PaymentProviderPort> = {}): PaymentProviderPort => ({
  providerId: 'stub',
  displayName: 'Stub',
  capabilities: { onlineCheckout: true, refunds: true, webhooks: true },
  verifyWebhookSignature: () => true,
  parseWebhookEvent: () => ({
    externalEventId: 'evt-1',
    eventType: 'checkout.paid',
    payload: { id: 'evt-1' },
    tenantId: '11111111-1111-4111-8111-111111111111',
    bookingId: '22222222-2222-4222-8222-222222222222',
  }),
  ...overrides,
});

const buildService = (providerOverrides: Partial<PaymentProviderPort> = {}) => {
  const repository = {
    insertProviderEventIfAbsent: jest.fn(),
    markProviderEventProcessed: jest.fn(),
    findBookingFinanceContext: jest.fn(),
  };
  const service = new WebhookInboxService(
    repository as unknown as PaymentsRepository,
    [stubProvider(providerOverrides)],
  );
  return { service, repository };
};

describe('WebhookInboxService (09-D02/03/04)', () => {
  const raw = Buffer.from('{"id":"evt-1"}');

  it('404s unknown providers before any persistence', async () => {
    const { service, repository } = buildService();
    await expect(codeOf(service.receive('nope', raw, 'sig'))).resolves.toBe(
      'PAYMENT_PROVIDER_UNKNOWN',
    );
    expect(repository.insertProviderEventIfAbsent).not.toHaveBeenCalled();
  });

  it('400s without a raw body — signatures verify over raw bytes only', async () => {
    const { service } = buildService();
    await expect(codeOf(service.receive('stub', undefined, 'sig'))).resolves.toBe(
      'PAYMENT_WEBHOOK_PAYLOAD_MISSING',
    );
    await expect(codeOf(service.receive('stub', Buffer.alloc(0), 'sig'))).resolves.toBe(
      'PAYMENT_WEBHOOK_PAYLOAD_MISSING',
    );
  });

  it('401s an invalid signature and persists nothing (09-D03)', async () => {
    const { service, repository } = buildService({ verifyWebhookSignature: () => false });
    await expect(codeOf(service.receive('stub', raw, 'bad'))).resolves.toBe(
      'PAYMENT_WEBHOOK_SIGNATURE_INVALID',
    );
    expect(repository.insertProviderEventIfAbsent).not.toHaveBeenCalled();
    expect(repository.markProviderEventProcessed).not.toHaveBeenCalled();
  });

  it('400s a verified but malformed payload', async () => {
    const { service, repository } = buildService({
      parseWebhookEvent: () => {
        throw new Error('garbage');
      },
    });
    await expect(codeOf(service.receive('stub', raw, 'sig'))).resolves.toBe(
      'PAYMENT_WEBHOOK_PAYLOAD_INVALID',
    );
    expect(repository.insertProviderEventIfAbsent).not.toHaveBeenCalled();
  });

  it('persists then dispatches: resolvable envelopes PROCESS, others IGNORE', async () => {
    const { service, repository } = buildService();
    repository.insertProviderEventIfAbsent.mockResolvedValue({ id: 'evt-row-1' });
    repository.findBookingFinanceContext.mockResolvedValue({
      id: '22222222-2222-4222-8222-222222222222',
      tenantId: '11111111-1111-4111-8111-111111111111',
    });
    const result = await service.receive('stub', raw, 'sig');
    expect(result).toEqual({ status: 'received', eventId: 'evt-row-1', externalEventId: 'evt-1' });
    // The provider tenant hint is never trusted at receipt.
    expect(repository.insertProviderEventIfAbsent).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'stub', externalEventId: 'evt-1' }),
    );
    const insertArg = repository.insertProviderEventIfAbsent.mock
      .calls[0] as unknown as Record<string, unknown>;
    expect(insertArg).not.toHaveProperty('tenantId');
    expect(repository.markProviderEventProcessed).toHaveBeenCalledWith(
      'evt-row-1',
      'PROCESSED',
      expect.any(Date),
      '11111111-1111-4111-8111-111111111111',
    );

    const unresolvable = buildService({
      parseWebhookEvent: () => ({ externalEventId: 'evt-2', eventType: 'ping', payload: {} }),
    });
    unresolvable.repository.insertProviderEventIfAbsent.mockResolvedValue({ id: 'evt-row-2' });
    unresolvable.repository.findBookingFinanceContext.mockResolvedValue(null);
    await unresolvable.service.receive('stub', raw, 'sig');
    expect(unresolvable.repository.markProviderEventProcessed).toHaveBeenCalledWith(
      'evt-row-2',
      'IGNORED',
      expect.any(Date),
      undefined,
    );
  });

  it('replays short-circuit as duplicates — never applied twice (09-D04)', async () => {
    const { service, repository } = buildService();
    repository.insertProviderEventIfAbsent.mockResolvedValue(null);
    const result = await service.receive('stub', raw, 'sig');
    expect(result.status).toBe('duplicate');
    expect(repository.markProviderEventProcessed).not.toHaveBeenCalled();
  });
});
