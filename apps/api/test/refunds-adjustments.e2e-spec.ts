import { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { loadEnvSchema } from '@kavriqo/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { APP_ENV } from '../src/config/app-env.token';
import { MembershipService } from '../src/memberships/application/membership.service';
import { TenantService } from '../src/tenants/application/tenant.service';
import type { ApiErrorBody } from '../src/common/errors/api-error.contract';
import type { RoleValue } from '../src/authorization/roles';
import type { BookingStatus } from '@prisma/client';
import type { Test as SuperTest } from 'supertest';
import { api } from './http';
import { JwksTestServer, startJwksTestServer } from './helpers/jwks-test-server';

/**
 * PHASE-09 / 09-C integration: refunds (09-C01), the cancellation
 * financial outcome (09-C02), financial adjustments (09-C03/09-C04),
 * the approval boundary (09-C05) and the deposit refund/forfeit
 * settlement outcomes — over real HTTP + PostgreSQL, tenant-scoped,
 * with the reconciliation view staying coherent throughout.
 */

const LOCAL_TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:5432/car_rental';
const JWKS_PORT = 4174;

interface SummaryBody {
  bookingId: string;
  currency: string;
  totalMinor: number;
  depositMinor: number;
  status: string;
  paidMinor: number;
  outstandingMinor: number;
  adjustments: { chargesMinor: number; creditsMinor: number };
  effectiveTotalMinor: number;
  refundedMinor: number;
  pendingRefundMinor: number;
  refundRecords: Array<{ id: string; status: string; amountMinor: number; reason: string }>;
  adjustmentRecords: Array<{
    id: string;
    kind: string;
    reason: string;
    status: string;
    amountMinor: number;
  }>;
  cancellation: {
    refundDueMinor: number;
    confirmedRefundMinor: number;
    outstandingRefundMinor: number;
  } | null;
  depositHold: { id: string; status: string; amountMinor: number } | null;
}

interface RefundBody {
  id: string;
  status: string;
  reason: string;
  amountMinor: number;
  paymentRecordId: string | null;
}

interface AdjustmentBody {
  id: string;
  kind: string;
  reason: string;
  status: string;
  amountMinor: number;
}

interface FinanceBody {
  adjustments: { chargesMinor: number; creditsMinor: number; applied: number };
  effectiveTotalMinor: number | null;
  refunds: { confirmed: number; pending: number; voided: number; confirmedTotalMinor: number };
  checks: { refundsWithinPayments: boolean; eventsComplete: boolean };
  reconciled: boolean;
}

type LedgerBody = Array<{ kind: string; sourceId: string | null }>;

describe('Refunds and financial adjustments (09-C, integration)', () => {
  let jwks: JwksTestServer;
  let app: INestApplication;
  let prisma: PrismaClient;
  let tenants: TenantService;
  let memberships: MembershipService;
  let agencyId: string;
  let otherAgencyId: string;
  let customerId: string;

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
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();
    tenants = app.get(TenantService);
    memberships = app.get(MembershipService);

    const pool = new Pool({ connectionString: LOCAL_TEST_DATABASE_URL });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

    const slug = `ref-${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const agency = await tenants.create({ name: `Refunds ${slug}`, slug });
    agencyId = agency.id;
    otherAgencyId = (await tenants.create({ name: `Refunds Other ${slug}`, slug: `${slug}-other` }))
      .id;
    customerId = (
      await prisma.customer.create({
        data: { tenantId: agencyId, firstName: 'Lina', lastName: 'Haddad' },
        select: { id: true },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.tenant.deleteMany({ where: { slug: { startsWith: 'ref-' } } });
    await prisma.$disconnect();
    await app.close();
    await jwks.close();
  });

  async function errorOf(test: SuperTest): Promise<{ status: number; code: string }> {
    const response = await test;
    return { status: response.status, code: (response.body as ApiErrorBody).error.code };
  }

  async function token(subject: string): Promise<string> {
    return jwks.signToken({ sub: subject, email: `${subject}@kavriqo.test`, email_verified: true });
  }

  async function appUserId(subject: string): Promise<string> {
    const res = await api(app)
      .get('/api/v1/me')
      .set('Authorization', `Bearer ${await token(subject)}`)
      .expect(200);
    return (res.body as { id: string }).id;
  }

  async function memberToken(
    subject: string,
    tenantId: string,
    roles: RoleValue[],
  ): Promise<string> {
    const userId = await appUserId(subject);
    const existing = (await memberships.listForTenant(tenantId)).find((m) => m.userId === userId);
    if (!existing) {
      await memberships.invite(tenantId, userId, roles);
      const membership = (await memberships.listForTenant(tenantId)).find(
        (m) => m.userId === userId,
      );
      if (membership) {
        await memberships.accept(userId, membership.id);
      }
    }
    return token(subject);
  }

  const getAs = (bearer: string, url: string) =>
    api(app).get(url).set('Authorization', `Bearer ${bearer}`);
  const postAs = (bearer: string, url: string, body?: unknown) => {
    let request = api(app).post(url).set('Authorization', `Bearer ${bearer}`);
    if (body !== undefined) {
      request = request.send(body as object);
    }
    return request;
  };

  const paymentsUrl = (bookingId: string) =>
    `/api/v1/agencies/${agencyId}/bookings/${bookingId}/payments`;

  async function createBooking(
    tag: string,
    status: BookingStatus,
    totalMinor = 45000,
    depositMinor = 10000,
  ): Promise<string> {
    const seq = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const booking = await prisma.booking.create({
      data: {
        tenantId: agencyId,
        bookingNumber: `REF-${tag}-${seq}`,
        channel: 'STAFF',
        inventoryMode: 'VEHICLE',
        status,
        customerId,
        startsAt: new Date(Date.now() + 24 * 3600_000),
        endsAt: new Date(Date.now() + 30 * 3600_000),
      },
      select: { id: true },
    });
    await prisma.bookingPriceSnapshot.create({
      data: {
        bookingId: booking.id,
        pricingJson: { currency: 'DZD', totalMinor, depositMinor },
      },
    });
    return booking.id;
  }

  /** Open the intent lazily, then record + confirm a full cash settlement. */
  async function settleFully(
    bearer: string,
    bookingId: string,
    amountMinor = 45000,
  ): Promise<string> {
    await getAs(bearer, paymentsUrl(bookingId)).expect(200);
    const record = await postAs(bearer, `${paymentsUrl(bookingId)}/records`, {
      method: 'CASH',
      amountMinor,
    }).expect(201);
    const recordId = (record.body as { id: string }).id;
    await postAs(bearer, `${paymentsUrl(bookingId)}/records/${recordId}/confirm`).expect(201);
    return recordId;
  }

  it('records, voids and confirms refunds — capped at confirmed receipts (09-C01)', async () => {
    const bearer = await memberToken('ref-owner', agencyId, ['AGENCY_OWNER_ADMIN']);
    const bookingId = await createBooking('A', 'CONFIRMED');

    // No confirmed money yet: nothing can be refunded.
    const empty = await errorOf(
      postAs(bearer, `${paymentsUrl(bookingId)}/refunds`, {
        method: 'CASH',
        reason: 'OTHER',
        amountMinor: 1,
      }),
    );
    expect(empty).toEqual({ status: 409, code: 'PAYMENT_REFUND_EXCEEDS_RECEIVED' });

    const paymentRecordId = await settleFully(bearer, bookingId);

    // Input validation mirrors the payment evidence rules.
    const noReference = await errorOf(
      postAs(bearer, `${paymentsUrl(bookingId)}/refunds`, {
        method: 'BANK_TRANSFER',
        reason: 'OVERPAYMENT',
        amountMinor: 5000,
      }),
    );
    expect(noReference).toEqual({ status: 409, code: 'PAYMENT_REFUND_INPUT_INVALID' });
    const badReason = await errorOf(
      postAs(bearer, `${paymentsUrl(bookingId)}/refunds`, {
        method: 'CASH',
        reason: 'NOPE',
        amountMinor: 5000,
      }),
    );
    expect(badReason).toEqual({ status: 409, code: 'PAYMENT_REFUND_INPUT_INVALID' });

    // Record → pending, linked to the confirmed payment; void releases it.
    const pending = await postAs(bearer, `${paymentsUrl(bookingId)}/refunds`, {
      method: 'CASH',
      reason: 'OVERPAYMENT',
      amountMinor: 10000,
      paymentRecordId,
    }).expect(201);
    const pendingBody = pending.body as RefundBody;
    expect(pendingBody.status).toBe('PENDING_CONFIRMATION');
    expect(pendingBody.paymentRecordId).toBe(paymentRecordId);

    let summary = (await getAs(bearer, paymentsUrl(bookingId)).expect(200)).body as SummaryBody;
    expect(summary.pendingRefundMinor).toBe(10000);
    expect(summary.refundedMinor).toBe(0);

    const voided = await postAs(
      bearer,
      `${paymentsUrl(bookingId)}/refunds/${pendingBody.id}/void`,
    ).expect(201);
    expect((voided.body as RefundBody).status).toBe('VOIDED');

    // The voided refund is terminal.
    const confirmVoided = await errorOf(
      postAs(bearer, `${paymentsUrl(bookingId)}/refunds/${pendingBody.id}/confirm`),
    );
    expect(confirmVoided).toEqual({ status: 409, code: 'PAYMENT_REFUND_STATE' });

    // A fresh refund confirms and moves confirmed money.
    const refund = await postAs(bearer, `${paymentsUrl(bookingId)}/refunds`, {
      method: 'BANK_TRANSFER',
      reason: 'OVERPAYMENT',
      amountMinor: 10000,
      reference: 'VIR-OUT-0001',
    }).expect(201);
    const refundId = (refund.body as RefundBody).id;
    await postAs(bearer, `${paymentsUrl(bookingId)}/refunds/${refundId}/confirm`).expect(201);

    summary = (await getAs(bearer, paymentsUrl(bookingId)).expect(200)).body as SummaryBody;
    expect(summary.refundedMinor).toBe(10000);
    expect(summary.pendingRefundMinor).toBe(0);
    expect(summary.refundRecords).toHaveLength(2);

    // Confirmed refunds never void; unknown ids 404.
    const voidConfirmed = await errorOf(
      postAs(bearer, `${paymentsUrl(bookingId)}/refunds/${refundId}/void`),
    );
    expect(voidConfirmed).toEqual({ status: 409, code: 'PAYMENT_REFUND_STATE' });
    const unknown = await errorOf(
      postAs(bearer, `${paymentsUrl(bookingId)}/refunds/${randomUUID()}/confirm`),
    );
    expect(unknown).toEqual({ status: 404, code: 'PAYMENT_REFUND_NOT_FOUND' });

    // The cap: 45000 received − 10000 refunded = 35000 headroom.
    const over = await errorOf(
      postAs(bearer, `${paymentsUrl(bookingId)}/refunds`, {
        method: 'CASH',
        reason: 'OTHER',
        amountMinor: 35001,
      }),
    );
    expect(over).toEqual({ status: 409, code: 'PAYMENT_REFUND_EXCEEDS_RECEIVED' });
  });

  it('derives the cancellation outcome and applies cancellation fees (09-C02)', async () => {
    const bearer = await memberToken('ref-owner', agencyId, ['AGENCY_OWNER_ADMIN']);
    const bookingId = await createBooking('B', 'CONFIRMED', 45000, 0);
    await settleFully(bearer, bookingId, 20000);

    await prisma.booking.update({ where: { id: bookingId }, data: { status: 'CANCELLED' } });

    let summary = (await getAs(bearer, paymentsUrl(bookingId)).expect(200)).body as SummaryBody;
    expect(summary.cancellation).toEqual({
      refundDueMinor: 20000,
      confirmedRefundMinor: 0,
      outstandingRefundMinor: 20000,
    });

    // A cancellation fee retains part of the money.
    const fee = await postAs(bearer, `${paymentsUrl(bookingId)}/adjustments`, {
      kind: 'CHARGE',
      reason: 'CANCELLATION_FEE',
      amountMinor: 5000,
      note: 'late cancellation',
    }).expect(201);
    expect((fee.body as AdjustmentBody).status).toBe('APPLIED');

    summary = (await getAs(bearer, paymentsUrl(bookingId)).expect(200)).body as SummaryBody;
    expect(summary.cancellation).toEqual({
      refundDueMinor: 15000,
      confirmedRefundMinor: 0,
      outstandingRefundMinor: 15000,
    });

    const refund = await postAs(bearer, `${paymentsUrl(bookingId)}/refunds`, {
      method: 'CASH',
      reason: 'CANCELLATION',
      amountMinor: 15000,
    }).expect(201);
    await postAs(
      bearer,
      `${paymentsUrl(bookingId)}/refunds/${(refund.body as RefundBody).id}/confirm`,
    ).expect(201);

    summary = (await getAs(bearer, paymentsUrl(bookingId)).expect(200)).body as SummaryBody;
    expect(summary.cancellation).toEqual({
      refundDueMinor: 15000,
      confirmedRefundMinor: 15000,
      outstandingRefundMinor: 0,
    });
  });

  it('applies post-use charges to the effective total, voided only as corrections (09-C03/04)', async () => {
    const bearer = await memberToken('ref-owner', agencyId, ['AGENCY_OWNER_ADMIN']);
    const bookingId = await createBooking('C', 'CONFIRMED', 45000, 0);
    await getAs(bearer, paymentsUrl(bookingId)).expect(200);

    // Damage charges need the rental back.
    const tooEarly = await errorOf(
      postAs(bearer, `${paymentsUrl(bookingId)}/adjustments`, {
        kind: 'CHARGE',
        reason: 'DAMAGE',
        amountMinor: 15000,
      }),
    );
    expect(tooEarly).toEqual({ status: 409, code: 'PAYMENT_ADJUSTMENT_NOT_ELIGIBLE' });

    await prisma.booking.update({ where: { id: bookingId }, data: { status: 'RETURNED' } });

    const charge = await postAs(bearer, `${paymentsUrl(bookingId)}/adjustments`, {
      kind: 'CHARGE',
      reason: 'DAMAGE',
      amountMinor: 15000,
      note: 'door panel',
    }).expect(201);
    const chargeId = (charge.body as AdjustmentBody).id;
    expect(charge.body as AdjustmentBody).toMatchObject({
      kind: 'CHARGE',
      reason: 'DAMAGE',
      status: 'APPLIED',
    });

    // The collectible grows: 45000 confirmed settles only partially.
    await settleFully(bearer, bookingId);
    let summary = (await getAs(bearer, paymentsUrl(bookingId)).expect(200)).body as SummaryBody;
    expect(summary.effectiveTotalMinor).toBe(60000);
    expect(summary.outstandingMinor).toBe(15000);
    expect(summary.status).toBe('PARTIALLY_SETTLED');

    // Correction: voiding the charge restores the snapshot total.
    const voided = await postAs(
      bearer,
      `${paymentsUrl(bookingId)}/adjustments/${chargeId}/void`,
    ).expect(201);
    expect((voided.body as AdjustmentBody).status).toBe('VOIDED');

    summary = (await getAs(bearer, paymentsUrl(bookingId)).expect(200)).body as SummaryBody;
    expect(summary.effectiveTotalMinor).toBe(45000);
    expect(summary.adjustments).toEqual({ chargesMinor: 0, creditsMinor: 0 });
    expect(summary.adjustmentRecords).toHaveLength(1);
    expect(summary.status).toBe('SETTLED');

    const revoid = await errorOf(
      postAs(bearer, `${paymentsUrl(bookingId)}/adjustments/${chargeId}/void`),
    );
    expect(revoid).toEqual({ status: 409, code: 'PAYMENT_ADJUSTMENT_STATE' });
    const unknown = await errorOf(
      postAs(bearer, `${paymentsUrl(bookingId)}/adjustments/${randomUUID()}/void`),
    );
    expect(unknown).toEqual({ status: 404, code: 'PAYMENT_ADJUSTMENT_NOT_FOUND' });

    // Invalid kinds never reach the booking rules.
    const badKind = await errorOf(
      postAs(bearer, `${paymentsUrl(bookingId)}/adjustments`, {
        kind: 'FEE',
        reason: 'DAMAGE',
        amountMinor: 1000,
      }),
    );
    expect(badKind).toEqual({ status: 409, code: 'PAYMENT_ADJUSTMENT_INPUT_INVALID' });
  });

  it('settles the deposit through refund or forfeit after the return (09-C)', async () => {
    const bearer = await memberToken('ref-owner', agencyId, ['AGENCY_OWNER_ADMIN']);
    const refundBooking = await createBooking('D', 'CONFIRMED');
    const forfeitBooking = await createBooking('E', 'CONFIRMED');
    await getAs(bearer, paymentsUrl(refundBooking)).expect(200);
    await getAs(bearer, paymentsUrl(forfeitBooking)).expect(200);

    // Both transitions need the rental back.
    const tooEarly = await errorOf(
      postAs(bearer, `/api/v1/agencies/${agencyId}/bookings/${refundBooking}/deposit/refund`, {}),
    );
    expect(tooEarly).toEqual({ status: 409, code: 'PAYMENT_DEPOSIT_NOT_RELEASABLE' });

    await prisma.booking.update({ where: { id: refundBooking }, data: { status: 'RETURNED' } });
    await prisma.booking.update({ where: { id: forfeitBooking }, data: { status: 'RETURNED' } });

    const refunded = await postAs(
      bearer,
      `/api/v1/agencies/${agencyId}/bookings/${refundBooking}/deposit/refund`,
      { note: 'clean return' },
    ).expect(201);
    expect((refunded.body as { status: string }).status).toBe('REFUNDED');

    const forfeited = await postAs(
      bearer,
      `/api/v1/agencies/${agencyId}/bookings/${forfeitBooking}/deposit/forfeit`,
      { note: 'damage claim retained' },
    ).expect(201);
    expect((forfeited.body as { status: string }).status).toBe('FORFEITED');

    // Terminal holds refuse any further transition.
    const again = await errorOf(
      postAs(bearer, `/api/v1/agencies/${agencyId}/bookings/${refundBooking}/deposit/forfeit`, {}),
    );
    expect(again).toEqual({ status: 409, code: 'PAYMENT_DEPOSIT_STATE' });
  });

  it('enforces the payment.refund approval boundary on every 09-C write (09-C05)', async () => {
    const owner = await memberToken('ref-owner', agencyId, ['AGENCY_OWNER_ADMIN']);
    const bookingId = await createBooking('F', 'CONFIRMED', 45000, 0);
    await settleFully(owner, bookingId);

    const staff = await memberToken('ref-staff', agencyId, ['STAFF_AGENT']);
    const manager = await memberToken('ref-manager', agencyId, ['BRANCH_MANAGER']);
    const finance = await memberToken('ref-finance', agencyId, ['FINANCE']);

    const writes: Array<() => SuperTest> = [
      () =>
        postAs(staff, `${paymentsUrl(bookingId)}/refunds`, {
          method: 'CASH',
          reason: 'OTHER',
          amountMinor: 100,
        }),
      () =>
        postAs(manager, `${paymentsUrl(bookingId)}/refunds`, {
          method: 'CASH',
          reason: 'OTHER',
          amountMinor: 100,
        }),
      () =>
        postAs(staff, `${paymentsUrl(bookingId)}/adjustments`, {
          kind: 'CREDIT',
          reason: 'GOODWILL',
          amountMinor: 100,
        }),
      () =>
        postAs(manager, `/api/v1/agencies/${agencyId}/bookings/${bookingId}/deposit/refund`, {}),
    ];
    for (const write of writes) {
      const denied = await write();
      expect(denied.status).toBe(403);
    }

    // FINANCE holds payment.refund and passes the boundary.
    const refund = await postAs(finance, `${paymentsUrl(bookingId)}/refunds`, {
      method: 'CASH',
      reason: 'GOODWILL',
      amountMinor: 1000,
    }).expect(201);
    await postAs(
      finance,
      `${paymentsUrl(bookingId)}/refunds/${(refund.body as RefundBody).id}/confirm`,
    ).expect(201);

    const adjustment = await postAs(finance, `${paymentsUrl(bookingId)}/adjustments`, {
      kind: 'CREDIT',
      reason: 'GOODWILL',
      amountMinor: 500,
    }).expect(201);
    expect((adjustment.body as AdjustmentBody).status).toBe('APPLIED');
  });

  it('keeps the reconciliation view coherent through every 09-C event (09-B07)', async () => {
    const bearer = await memberToken('ref-owner', agencyId, ['AGENCY_OWNER_ADMIN']);
    const bookingId = await createBooking('G', 'CONFIRMED');
    await settleFully(bearer, bookingId);

    const refund = await postAs(bearer, `${paymentsUrl(bookingId)}/refunds`, {
      method: 'CASH',
      reason: 'OVERPAYMENT',
      amountMinor: 5000,
    }).expect(201);
    const refundId = (refund.body as RefundBody).id;
    await postAs(bearer, `${paymentsUrl(bookingId)}/refunds/${refundId}/confirm`).expect(201);

    const charge = await postAs(bearer, `${paymentsUrl(bookingId)}/adjustments`, {
      kind: 'CHARGE',
      reason: 'CANCELLATION_FEE',
      amountMinor: 7000,
    });
    expect(charge.status).toBe(409); // CANCELLATION_FEE is not eligible on a live booking
    await prisma.booking.update({ where: { id: bookingId }, data: { status: 'RETURNED' } });
    await postAs(bearer, `${paymentsUrl(bookingId)}/adjustments`, {
      kind: 'CHARGE',
      reason: 'CLEANING',
      amountMinor: 3000,
    }).expect(201);
    await postAs(bearer, `/api/v1/agencies/${agencyId}/bookings/${bookingId}/deposit/refund`, {
      note: 'deposit returned minus nothing',
    }).expect(201);

    const finance = (
      await getAs(bearer, `/api/v1/agencies/${agencyId}/bookings/${bookingId}/finance`).expect(200)
    ).body as FinanceBody;
    expect(finance.adjustments).toEqual({ chargesMinor: 3000, creditsMinor: 0, applied: 1 });
    expect(finance.effectiveTotalMinor).toBe(48000);
    expect(finance.refunds).toEqual({
      confirmed: 1,
      pending: 0,
      voided: 0,
      confirmedTotalMinor: 5000,
    });
    expect(finance.checks.refundsWithinPayments).toBe(true);
    expect(finance.checks.eventsComplete).toBe(true);
    expect(finance.reconciled).toBe(true);

    const ledger = (
      await getAs(bearer, `/api/v1/agencies/${agencyId}/bookings/${bookingId}/ledger`).expect(200)
    ).body as LedgerBody;
    const kinds = ledger.map((entry) => entry.kind);
    expect(kinds).toEqual(
      expect.arrayContaining([
        'PAYMENT_CONFIRMED',
        'REFUND_CONFIRMED',
        'ADJUSTMENT_APPLIED',
        'DEPOSIT_HELD',
        'DEPOSIT_REFUNDED',
      ]),
    );
  });

  it('isolates refunds and adjustments across tenants', async () => {
    const bearer = await memberToken('ref-owner', agencyId, ['AGENCY_OWNER_ADMIN']);
    const bookingId = await createBooking('H', 'CONFIRMED');
    await settleFully(bearer, bookingId);

    const otherBearer = await memberToken('ref-other-owner', otherAgencyId, ['AGENCY_OWNER_ADMIN']);
    const foreignPath = await postAs(
      otherBearer,
      `/api/v1/agencies/${otherAgencyId}/bookings/${bookingId}/payments/refunds`,
      { method: 'CASH', reason: 'OTHER', amountMinor: 100 },
    );
    expect(foreignPath.status).toBe(404);

    const foreignScope = await postAs(
      bearer,
      `/api/v1/agencies/${otherAgencyId}/bookings/${bookingId}/payments/refunds`,
      { method: 'CASH', reason: 'OTHER', amountMinor: 100 },
    );
    expect(foreignScope.status).toBe(403);

    const unauth = await api(app)
      .post(`${paymentsUrl(bookingId)}/refunds`)
      .send({
        method: 'CASH',
        reason: 'OTHER',
        amountMinor: 100,
      });
    expect(unauth.status).toBe(401);
  });
});
