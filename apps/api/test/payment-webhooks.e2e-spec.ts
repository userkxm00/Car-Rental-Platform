import { INestApplication } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { loadEnvSchema } from '@kavriqo/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { APP_ENV } from '../src/config/app-env.token';
import type { ApiErrorBody } from '../src/common/errors/api-error.contract';
import { api } from './http';
import { JwksTestServer, startJwksTestServer } from './helpers/jwks-test-server';
import {
  PAYMENT_PROVIDERS,
  PaymentProviderPort,
  ProviderEventEnvelope,
} from '../src/payments/providers/payment-provider.port';
import { ManualPaymentProvider } from '../src/payments/providers/manual-provider';
import { ChargilyPaymentProvider } from '../src/payments/providers/chargily-provider';

/**
 * PHASE-09 / 09-D integration: the provider webhook boundary — signature
 * verification over the raw body (09-D03), the persisted inbox event model
 * (09-D02) and idempotent replay short-circuiting (09-D04) — with the real
 * manual + disabled-Chargily adapters wired exactly as production, plus a
 * stub HMAC provider for the happy path (no live provider exists in R1).
 */

const LOCAL_TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:5432/car_rental';
const JWKS_PORT = 4175;
const STUB_SECRET = 'test-webhook-secret-0123456789abcdef';

class StubHmacProvider implements PaymentProviderPort {
  readonly providerId = 'stub';
  readonly displayName = 'Stub HMAC provider (test)';
  readonly capabilities = { onlineCheckout: true, refunds: true, webhooks: true } as const;

  verifyWebhookSignature(rawBody: Buffer, signatureHeader: string | undefined): boolean {
    if (!signatureHeader) {
      return false;
    }
    return createHmac('sha256', STUB_SECRET).update(rawBody).digest('hex') === signatureHeader;
  }

  parseWebhookEvent(rawBody: Buffer): ProviderEventEnvelope {
    const parsed = JSON.parse(rawBody.toString('utf8')) as {
      id?: string;
      type?: string;
      tenantId?: string;
      bookingId?: string;
    };
    return {
      externalEventId: parsed.id ?? '',
      eventType: parsed.type ?? '',
      payload: parsed,
      tenantId: parsed.tenantId,
      bookingId: parsed.bookingId,
    };
  }
}

describe('Payment provider webhook boundary (09-D, integration)', () => {
  let jwks: JwksTestServer;
  let app: INestApplication;
  let prisma: PrismaClient;

  beforeAll(async () => {
    jwks = await startJwksTestServer(JWKS_PORT);
    const env = loadEnvSchema({
      NODE_ENV: 'test',
      DATABASE_URL: LOCAL_TEST_DATABASE_URL,
      TEST_DATABASE_URL: LOCAL_TEST_DATABASE_URL,
      SUPABASE_JWT_ISSUER: jwks.issuer,
      SUPABASE_JWKS_URL: jwks.jwksUrl,
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_ENV)
      .useValue(env)
      .overrideProvider(PAYMENT_PROVIDERS)
      .useValue([
        new ManualPaymentProvider(),
        new ChargilyPaymentProvider({ enabled: false, webhookSecret: null }),
        new StubHmacProvider(),
      ])
      .compile();
    app = moduleRef.createNestApplication({ logger: false, rawBody: true });
    configureApp(app);
    await app.init();

    const pool = new Pool({ connectionString: LOCAL_TEST_DATABASE_URL });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  });

  afterAll(async () => {
    await prisma.paymentProviderEvent.deleteMany({ where: { provider: 'stub' } });
    await prisma.tenant.deleteMany({ where: { slug: { startsWith: 'wh-' } } });
    await prisma.$disconnect();
    await app.close();
    await jwks.close();
  });

  const webhook = (provider: string) => `/api/v1/payments/webhooks/${provider}`;
  const sign = (raw: string) => createHmac('sha256', STUB_SECRET).update(raw, 'utf8').digest('hex');
  const postRaw = (url: string, raw: string, signature?: string) => {
    let request = api(app).post(url).set('content-type', 'application/json');
    if (signature !== undefined) {
      request = request.set('x-signature', signature);
    }
    return request.send(raw);
  };

  it('rejects unknown providers, the manual adapter and the disabled Chargily skeleton', async () => {
    const unknown = await postRaw(webhook('nope'), '{}', 'sig');
    expect(unknown.status).toBe(404);
    expect((unknown.body as ApiErrorBody).error.code).toBe('PAYMENT_PROVIDER_UNKNOWN');

    const manual = await postRaw(webhook('manual'), '{}', 'sig');
    expect(manual.status).toBe(401);
    expect((manual.body as ApiErrorBody).error.code).toBe('PAYMENT_WEBHOOK_SIGNATURE_INVALID');

    const chargily = await postRaw(webhook('chargily'), '{}', 'sig');
    expect(chargily.status).toBe(401);
    expect((chargily.body as ApiErrorBody).error.code).toBe('PAYMENT_WEBHOOK_SIGNATURE_INVALID');
  });

  it('refuses unsigned and badly signed stub events without persisting anything', async () => {
    const raw = JSON.stringify({ id: 'evt-unsigned', type: 'checkout.paid' });
    const unsigned = await postRaw(webhook('stub'), raw);
    expect(unsigned.status).toBe(401);

    const badSig = await postRaw(webhook('stub'), raw, 'deadbeef');
    expect(badSig.status).toBe(401);
    expect((badSig.body as ApiErrorBody).error.code).toBe('PAYMENT_WEBHOOK_SIGNATURE_INVALID');

    const rows = await prisma.paymentProviderEvent.findMany({ where: { provider: 'stub' } });
    expect(rows).toHaveLength(0);
  });

  it('accepts a verified event, persists the inbox row and resolves ownership', async () => {
    const tenant = await prisma.tenant.create({
      data: { name: `Wh ${Date.now()}`, slug: `wh-${Date.now()}` },
      select: { id: true },
    });
    const booking = await prisma.booking.create({
      data: {
        tenantId: tenant.id,
        bookingNumber: `WH-${Date.now()}`,
        channel: 'STAFF',
        inventoryMode: 'VEHICLE',
        status: 'CONFIRMED',
        startsAt: new Date(Date.now() + 24 * 3600_000),
        endsAt: new Date(Date.now() + 30 * 3600_000),
      },
      select: { id: true },
    });

    const raw = JSON.stringify({
      id: 'evt-001',
      type: 'checkout.paid',
      tenantId: tenant.id,
      bookingId: booking.id,
    });
    const res = await postRaw(webhook('stub'), raw, sign(raw)).expect(200);
    expect(res.body).toMatchObject({ status: 'received', externalEventId: 'evt-001' });

    const row = await prisma.paymentProviderEvent.findUniqueOrThrow({
      where: { provider_externalEventId: { provider: 'stub', externalEventId: 'evt-001' } },
    });
    expect(row.eventType).toBe('checkout.paid');
    expect(row.signatureValid).toBe(true);
    expect(row.status).toBe('PROCESSED');
    expect(row.processedAt).not.toBeNull();
    // Ownership is resolved against real rows, not the provider's claim.
    expect(row.tenantId).toBe(tenant.id);

    const moneyRows = await prisma.paymentRecord.count({
      where: { intent: { bookingId: booking.id } },
    });
    expect(moneyRows).toBe(0); // a provider event never settles money by itself
    // The tenant row stays until afterAll — deleting it would cascade away
    // the inbox row and defeat the replay test's idempotency assertion.
  });

  it('short-circuits replays as duplicates (09-D04)', async () => {
    const raw = JSON.stringify({ id: 'evt-001', type: 'checkout.paid' });
    const replay = await postRaw(webhook('stub'), raw, sign(raw)).expect(200);
    expect(replay.body).toMatchObject({ status: 'duplicate', externalEventId: 'evt-001' });

    const rows = await prisma.paymentProviderEvent.findMany({
      where: { provider: 'stub', externalEventId: 'evt-001' },
    });
    expect(rows).toHaveLength(1);
  });

  it('ignores events without resolvable references and rejects malformed envelopes', async () => {
    const orphan = JSON.stringify({ id: 'evt-002', type: 'ping' });
    await postRaw(webhook('stub'), orphan, sign(orphan)).expect(200);
    const ignored = await prisma.paymentProviderEvent.findUniqueOrThrow({
      where: { provider_externalEventId: { provider: 'stub', externalEventId: 'evt-002' } },
    });
    expect(ignored.status).toBe('IGNORED');

    const malformed = JSON.stringify({ note: 'no id/type here' });
    const res = await postRaw(webhook('stub'), malformed, sign(malformed));
    expect(res.status).toBe(400);
    expect((res.body as ApiErrorBody).error.code).toBe('PAYMENT_WEBHOOK_PAYLOAD_INVALID');
  });
});
