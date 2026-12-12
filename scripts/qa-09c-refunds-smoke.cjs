#!/usr/bin/env node
/**
 * PHASE-09 / 09-C live HTTP smoke against the preview API (port 4000).
 *
 * Exercises refunds, financial adjustments, the cancellation outcome and
 * the deposit refund/forfeit settlement paths end-to-end over real HTTP
 * with JWKS-signed tokens and the real PostgreSQL schema
 * (`car_rental_preview` at migration #28):
 *
 *  - refund record → confirm → void lifecycle, capped at confirmed receipts
 *  - bank-transfer refunds require evidence, reasons/kinds validated
 *  - cancellation outcome derives refund-due from retained charges (09-C02)
 *  - post-use adjustments extend the effective collectible (09-C03)
 *  - voiding an adjustment is an append-only correction (09-C04)
 *  - the payment.refund approval boundary: STAFF/BRANCH_MANAGER 403, FINANCE 201
 *  - deposit HELD → REFUNDED / FORFEITED only after the return
 *  - the 09-B07 reconciliation stays coherent through every event
 *  - tenant isolation (403 scope guard / 404 tenant-scoped lookup)
 *
 * Usage: node scripts/qa-09c-refunds-smoke.cjs
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');

const API = 'http://127.0.0.1:4000/api/v1';
const DB_URL = 'postgresql://postgres:postgres@127.0.0.1:5432/car_rental_preview';
const ROOT = path.resolve(__dirname, '..');

const tokenOf = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').trim();
const subjectOf = (token) =>
  JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub;

async function http(method, url, { token, body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${API}${url}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON body */
  }
  return { status: res.status, body: json ?? text };
}

let checks = 0;
const assert = (condition, message) => {
  if (!condition) {
    console.error(`FAIL: ${message}`);
    process.exit(1);
  }
  checks += 1;
  console.log(`ok: ${message}`);
};

async function main() {
  const agencyToken = tokenOf('apps/agency-web/.dev-token');
  const customerToken = tokenOf('apps/customer-web/.dev-token');
  const agencySubject = subjectOf(agencyToken);
  const customerSubject = subjectOf(customerToken);

  const pg = new Client({ connectionString: DB_URL });
  await pg.connect();

  const userIdOf = async (subject, token) => {
    await http('GET', '/me', { token });
    const rows = await pg.query(
      `SELECT u.id FROM users u JOIN user_identities i ON i."userId" = u.id WHERE i."providerSubject" = $1`,
      [subject],
    );
    return rows.rows[0].id;
  };
  const grantRole = async (tenantId, userId, role) => {
    const membership = (
      await pg.query(
        `INSERT INTO memberships (id, "tenantId", "userId", status, "updatedAt") VALUES (gen_random_uuid(), $1, $2, 'ACTIVE', now()) RETURNING id`,
        [tenantId, userId],
      )
    ).rows[0].id;
    await pg.query(
      `INSERT INTO membership_roles (id, "membershipId", role) VALUES (gen_random_uuid(), $1, $2)`,
      [membership, role],
    );
    return membership;
  };

  const ownerA = await userIdOf(agencySubject, agencyToken);
  const customerUser = await userIdOf(customerSubject, customerToken);
  const stamp = Date.now();
  const tenantA = (
    await pg.query(
      `INSERT INTO tenants (id, name, slug, "updatedAt") VALUES (gen_random_uuid(), $1, $2, now()) RETURNING id`,
      [`Ref Smoke A ${stamp}`, `ref-smk-a-${stamp}`],
    )
  ).rows[0].id;
  const tenantB = (
    await pg.query(
      `INSERT INTO tenants (id, name, slug, "updatedAt") VALUES (gen_random_uuid(), $1, $2, now()) RETURNING id`,
      [`Ref Smoke B ${stamp}`, `ref-smk-b-${stamp}`],
    )
  ).rows[0].id;
  await grantRole(tenantA, ownerA, 'AGENCY_OWNER_ADMIN');
  await grantRole(tenantB, customerUser, 'AGENCY_OWNER_ADMIN');

  const customerId = (
    await pg.query(
      `INSERT INTO customers (id, "tenantId", "userId", "firstName", "lastName", "updatedAt") VALUES (gen_random_uuid(), $1, $2, 'Lina', 'Haddad', now()) RETURNING id`,
      [tenantA, customerUser],
    )
  ).rows[0].id;

  const createBooking = async (tag, totalMinor, depositMinor) => {
    const bookingId = (
      await pg.query(
        `INSERT INTO bookings (id, "tenantId", "bookingNumber", channel, "inventoryMode", status, "customerId", "startsAt", "endsAt", currency, "updatedAt") VALUES (gen_random_uuid(), $1, $2, 'STAFF', 'VEHICLE', 'CONFIRMED', $3, now() + interval '1 day', now() + interval '1 day 6 hours', 'DZD', now()) RETURNING id`,
        [tenantA, `REF-${tag}-${stamp}`, customerId],
      )
    ).rows[0].id;
    await pg.query(
      `INSERT INTO booking_price_snapshots (id, "bookingId", "pricingJson") VALUES (gen_random_uuid(), $1, $2::jsonb)`,
      [
        bookingId,
        JSON.stringify({
          currency: 'DZD',
          totalMinor,
          depositMinor,
          calculatedAt: new Date().toISOString(),
        }),
      ],
    );
    return bookingId;
  };
  const paymentsOf = (bookingId) => `/agencies/${tenantA}/bookings/${bookingId}/payments`;
  const settle = async (bookingId, amountMinor) => {
    await http('GET', paymentsOf(bookingId), { token: agencyToken });
    const record = await http('POST', `${paymentsOf(bookingId)}/records`, {
      token: agencyToken,
      body: { method: 'CASH', amountMinor },
    });
    const confirmed = await http(
      'POST',
      `${paymentsOf(bookingId)}/records/${record.body.id}/confirm`,
      {
        token: agencyToken,
      },
    );
    return { recordId: record.body.id, status: confirmed.status };
  };
  const setStatus = async (bookingId, status) =>
    pg.query(`UPDATE bookings SET status = $2, "updatedAt" = now() WHERE id = $1`, [
      bookingId,
      status,
    ]);

  // ---- 09-C01 refund lifecycle over a fully settled booking
  const bookingA = await createBooking('A', 45000, 10000);
  const noMoney = await http('POST', `${paymentsOf(bookingA)}/refunds`, {
    token: agencyToken,
    body: { method: 'CASH', reason: 'OTHER', amountMinor: 1 },
  });
  assert(
    noMoney.status === 409 && noMoney.body?.error?.code === 'PAYMENT_REFUND_EXCEEDS_RECEIVED',
    `refund before any receipt refused (${noMoney.body?.error?.code ?? noMoney.status})`,
  );

  const { recordId } = await settle(bookingA, 45000);
  const noEvidence = await http('POST', `${paymentsOf(bookingA)}/refunds`, {
    token: agencyToken,
    body: { method: 'BANK_TRANSFER', reason: 'OVERPAYMENT', amountMinor: 5000 },
  });
  assert(
    noEvidence.status === 409 && noEvidence.body?.error?.code === 'PAYMENT_REFUND_INPUT_INVALID',
    'bank-transfer refund requires evidence',
  );

  const pending = await http('POST', `${paymentsOf(bookingA)}/refunds`, {
    token: agencyToken,
    body: { method: 'CASH', reason: 'OVERPAYMENT', amountMinor: 10000, paymentRecordId: recordId },
  });
  assert(
    pending.status === 201 &&
      pending.body.status === 'PENDING_CONFIRMATION' &&
      pending.body.paymentRecordId === recordId,
    `refund recorded pending with payment link (${pending.status})`,
  );
  const voided = await http('POST', `${paymentsOf(bookingA)}/refunds/${pending.body.id}/void`, {
    token: agencyToken,
  });
  assert(voided.status === 201 && voided.body.status === 'VOIDED', 'pending refund voids');

  const refund = await http('POST', `${paymentsOf(bookingA)}/refunds`, {
    token: agencyToken,
    body: {
      method: 'BANK_TRANSFER',
      reason: 'OVERPAYMENT',
      amountMinor: 10000,
      reference: 'VIR-OUT-0001',
    },
  });
  const confirmedRefund = await http(
    'POST',
    `${paymentsOf(bookingA)}/refunds/${refund.body.id}/confirm`,
    {
      token: agencyToken,
    },
  );
  assert(
    confirmedRefund.status === 201 && confirmedRefund.body.status === 'CONFIRMED',
    'refund confirmed',
  );

  let summary = (await http('GET', paymentsOf(bookingA), { token: agencyToken })).body;
  assert(
    summary.refundedMinor === 10000 &&
      summary.pendingRefundMinor === 0 &&
      summary.refundRecords.length === 2,
    'summary tracks confirmed refund money',
  );

  const overCap = await http('POST', `${paymentsOf(bookingA)}/refunds`, {
    token: agencyToken,
    body: { method: 'CASH', reason: 'OTHER', amountMinor: 35001 },
  });
  assert(
    overCap.status === 409 && overCap.body?.error?.code === 'PAYMENT_REFUND_EXCEEDS_RECEIVED',
    'refund cap: confirmed refunds never exceed confirmed receipts',
  );
  const voidConfirmed = await http(
    'POST',
    `${paymentsOf(bookingA)}/refunds/${refund.body.id}/void`,
    {
      token: agencyToken,
    },
  );
  assert(
    voidConfirmed.status === 409 && voidConfirmed.body?.error?.code === 'PAYMENT_REFUND_STATE',
    'confirmed refunds never void',
  );

  // ---- 09-C02 cancellation outcome: retained charges, refund-due derivation
  const bookingB = await createBooking('B', 45000, 0);
  await settle(bookingB, 20000);
  await setStatus(bookingB, 'CANCELLED');
  summary = (await http('GET', paymentsOf(bookingB), { token: agencyToken })).body;
  assert(
    summary.cancellation?.refundDueMinor === 20000 &&
      summary.cancellation?.outstandingRefundMinor === 20000,
    'cancellation outcome: full refund due before charges',
  );
  const fee = await http('POST', `${paymentsOf(bookingB)}/adjustments`, {
    token: agencyToken,
    body: {
      kind: 'CHARGE',
      reason: 'CANCELLATION_FEE',
      amountMinor: 5000,
      note: 'late cancellation',
    },
  });
  assert(
    fee.status === 201 && fee.body.status === 'APPLIED',
    `cancellation fee applied (${fee.status})`,
  );
  summary = (await http('GET', paymentsOf(bookingB), { token: agencyToken })).body;
  assert(
    summary.cancellation?.refundDueMinor === 15000 &&
      summary.cancellation?.outstandingRefundMinor === 15000,
    'cancellation fee retains 5000 of the confirmed money',
  );
  const cancelRefund = await http('POST', `${paymentsOf(bookingB)}/refunds`, {
    token: agencyToken,
    body: { method: 'CASH', reason: 'CANCELLATION', amountMinor: 15000 },
  });
  await http('POST', `${paymentsOf(bookingB)}/refunds/${cancelRefund.body.id}/confirm`, {
    token: agencyToken,
  });
  summary = (await http('GET', paymentsOf(bookingB), { token: agencyToken })).body;
  assert(summary.cancellation?.outstandingRefundMinor === 0, 'cancellation fully refunded');

  // ---- 09-C03/04 post-use adjustments extend the effective collectible
  const bookingC = await createBooking('C', 45000, 0);
  await http('GET', paymentsOf(bookingC), { token: agencyToken });
  const tooEarly = await http('POST', `${paymentsOf(bookingC)}/adjustments`, {
    token: agencyToken,
    body: { kind: 'CHARGE', reason: 'DAMAGE', amountMinor: 15000 },
  });
  assert(
    tooEarly.status === 409 && tooEarly.body?.error?.code === 'PAYMENT_ADJUSTMENT_NOT_ELIGIBLE',
    'damage charge refused before the return',
  );
  await setStatus(bookingC, 'RETURNED');
  const charge = await http('POST', `${paymentsOf(bookingC)}/adjustments`, {
    token: agencyToken,
    body: { kind: 'CHARGE', reason: 'DAMAGE', amountMinor: 15000, note: 'door panel' },
  });
  assert(
    charge.status === 201 && charge.body.status === 'APPLIED',
    'damage charge applied after return',
  );
  summary = (await http('GET', paymentsOf(bookingC), { token: agencyToken })).body;
  assert(
    summary.effectiveTotalMinor === 60000 && summary.outstandingMinor === 60000,
    'effective total extends to 60000 with the charge',
  );
  const voidedCharge = await http(
    'POST',
    `${paymentsOf(bookingC)}/adjustments/${charge.body.id}/void`,
    {
      token: agencyToken,
    },
  );
  assert(
    voidedCharge.status === 201 && voidedCharge.body.status === 'VOIDED',
    'adjustment voids as a correction',
  );
  summary = (await http('GET', paymentsOf(bookingC), { token: agencyToken })).body;
  assert(
    summary.effectiveTotalMinor === 45000 && summary.adjustments.chargesMinor === 0,
    'void restores the snapshot total (history kept)',
  );

  // ---- deposit settlement: refund + forfeit, post-return only
  const earlyDeposit = await http(
    'POST',
    `/agencies/${tenantA}/bookings/${bookingA}/deposit/refund`,
    {
      token: agencyToken,
      body: {},
    },
  );
  assert(
    earlyDeposit.status === 409 &&
      earlyDeposit.body?.error?.code === 'PAYMENT_DEPOSIT_NOT_RELEASABLE',
    'deposit refund refused before the return',
  );
  await setStatus(bookingA, 'RETURNED');
  const depositRefund = await http(
    'POST',
    `/agencies/${tenantA}/bookings/${bookingA}/deposit/refund`,
    {
      token: agencyToken,
      body: { note: 'clean return' },
    },
  );
  assert(
    depositRefund.status === 201 && depositRefund.body.status === 'REFUNDED',
    'deposit refunded after return',
  );
  const bookingD = await createBooking('D', 45000, 10000);
  await http('GET', paymentsOf(bookingD), { token: agencyToken });
  await setStatus(bookingD, 'RETURNED');
  const depositForfeit = await http(
    'POST',
    `/agencies/${tenantA}/bookings/${bookingD}/deposit/forfeit`,
    {
      token: agencyToken,
      body: { note: 'damage claim retained' },
    },
  );
  assert(
    depositForfeit.status === 201 && depositForfeit.body.status === 'FORFEITED',
    'deposit forfeited after return',
  );
  const forfeitAgain = await http(
    'POST',
    `/agencies/${tenantA}/bookings/${bookingD}/deposit/forfeit`,
    {
      token: agencyToken,
      body: {},
    },
  );
  assert(
    forfeitAgain.status === 409 && forfeitAgain.body?.error?.code === 'PAYMENT_DEPOSIT_STATE',
    'terminal deposit holds refuse further transitions',
  );

  // ---- 09-C05 approval boundary: only payment.refund roles may write
  const bookingE = await createBooking('E', 45000, 0);
  await settle(bookingE, 45000);
  const staffMembership = await grantRole(tenantA, customerUser, 'STAFF_AGENT');
  const staffRefund = await http('POST', `${paymentsOf(bookingE)}/refunds`, {
    token: customerToken,
    body: { method: 'CASH', reason: 'OTHER', amountMinor: 100 },
  });
  assert(staffRefund.status === 403, `STAFF_AGENT cannot record refunds (${staffRefund.status})`);
  const staffAdjustment = await http('POST', `${paymentsOf(bookingE)}/adjustments`, {
    token: customerToken,
    body: { kind: 'CREDIT', reason: 'GOODWILL', amountMinor: 100 },
  });
  assert(
    staffAdjustment.status === 403,
    `STAFF_AGENT cannot apply adjustments (${staffAdjustment.status})`,
  );
  await setStatus(bookingE, 'RETURNED');
  const staffDeposit = await http(
    'POST',
    `/agencies/${tenantA}/bookings/${bookingE}/deposit/refund`,
    {
      token: customerToken,
      body: {},
    },
  );
  assert(
    staffDeposit.status === 403,
    `STAFF_AGENT cannot settle deposits (${staffDeposit.status})`,
  );

  await pg.query(`UPDATE membership_roles SET role = 'BRANCH_MANAGER' WHERE "membershipId" = $1`, [
    staffMembership,
  ]);
  const managerRefund = await http('POST', `${paymentsOf(bookingE)}/refunds`, {
    token: customerToken,
    body: { method: 'CASH', reason: 'OTHER', amountMinor: 100 },
  });
  assert(
    managerRefund.status === 403,
    `BRANCH_MANAGER lacks the refund boundary (${managerRefund.status})`,
  );

  await pg.query(`UPDATE membership_roles SET role = 'FINANCE' WHERE "membershipId" = $1`, [
    staffMembership,
  ]);
  const financeRefund = await http('POST', `${paymentsOf(bookingE)}/refunds`, {
    token: customerToken,
    body: { method: 'CASH', reason: 'GOODWILL', amountMinor: 1000 },
  });
  assert(financeRefund.status === 201, `FINANCE records refunds (${financeRefund.status})`);
  const financeConfirm = await http(
    'POST',
    `${paymentsOf(bookingE)}/refunds/${financeRefund.body.id}/confirm`,
    {
      token: customerToken,
    },
  );
  assert(
    financeConfirm.status === 201 && financeConfirm.body.status === 'CONFIRMED',
    'FINANCE confirms refunds',
  );

  // ---- 09-B07 reconciliation stays coherent through every 09-C event
  const finance = (
    await http('GET', `/agencies/${tenantA}/bookings/${bookingA}/finance`, { token: agencyToken })
  ).body;
  assert(
    finance.reconciled === true &&
      finance.checks?.refundsWithinPayments === true &&
      finance.checks?.eventsComplete === true,
    'finance view reconciles after refund + deposit-refund',
  );
  assert(
    finance.refunds?.confirmedTotalMinor === 10000 && finance.refunds?.confirmed === 1,
    'finance view counts refunds',
  );

  const financeC = (
    await http('GET', `/agencies/${tenantA}/bookings/${bookingC}/finance`, { token: agencyToken })
  ).body;
  assert(
    financeC.reconciled === true &&
      financeC.adjustments?.chargesMinor === 0 &&
      financeC.effectiveTotalMinor === 45000,
    'finance view reconciles after adjustment apply + void',
  );

  const ledgerA = (
    await http('GET', `/agencies/${tenantA}/bookings/${bookingA}/ledger`, { token: agencyToken })
  ).body;
  const kindsA = ledgerA.map((row) => row.kind);
  assert(
    kindsA.includes('REFUND_CONFIRMED') &&
      kindsA.includes('REFUND_VOIDED') &&
      kindsA.includes('DEPOSIT_REFUNDED'),
    'ledger carries REFUND_CONFIRMED / REFUND_VOIDED / DEPOSIT_REFUNDED',
  );
  const ledgerC = (
    await http('GET', `/agencies/${tenantA}/bookings/${bookingC}/ledger`, { token: agencyToken })
  ).body;
  const kindsC = ledgerC.map((row) => row.kind);
  assert(
    kindsC.includes('ADJUSTMENT_APPLIED') && kindsC.includes('ADJUSTMENT_VOIDED'),
    'ledger carries ADJUSTMENT_APPLIED / ADJUSTMENT_VOIDED',
  );
  const ledgerD = (
    await http('GET', `/agencies/${tenantA}/bookings/${bookingD}/ledger`, { token: agencyToken })
  ).body;
  assert(
    ledgerD.map((row) => row.kind).includes('DEPOSIT_FORFEITED'),
    'ledger carries DEPOSIT_FORFEITED',
  );

  // ---- tenant isolation
  const scopeGuard = await http(
    'POST',
    `/agencies/${tenantB}/bookings/${bookingE}/payments/refunds`,
    {
      token: agencyToken,
      body: { method: 'CASH', reason: 'OTHER', amountMinor: 100 },
    },
  );
  assert(scopeGuard.status === 403, `foreign-agency member refused (${scopeGuard.status})`);
  const cross = await http('POST', `/agencies/${tenantB}/bookings/${bookingE}/payments/refunds`, {
    token: customerToken,
    body: { method: 'CASH', reason: 'OTHER', amountMinor: 100 },
  });
  assert(cross.status === 404, `cross-tenant booking 404 (${cross.status})`);
  const unauth = await http('POST', `${paymentsOf(bookingE)}/refunds`, {
    body: { method: 'CASH', reason: 'OTHER', amountMinor: 100 },
  });
  assert(unauth.status === 401, `unauthenticated 401 (${unauth.status})`);

  await pg.query(`DELETE FROM tenants WHERE id IN ($1, $2)`, [tenantA, tenantB]);
  await pg.end();
  console.log(`\n09-C live smoke: ALL CHECKS PASSED (${checks})`);
}

main().catch((error) => {
  console.error('smoke failed:', error);
  process.exit(1);
});
