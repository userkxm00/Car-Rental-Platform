#!/usr/bin/env node
/**
 * PHASE-09 / 09-D live HTTP smoke against the preview API (port 4000).
 *
 * The provider boundary over real HTTP + the real `car_rental_preview`
 * schema (migration #29):
 *
 *  - the public webhook endpoint exists and needs no JWT
 *  - unknown providers 404 before any verification
 *  - the manual R1 provider refuses every webhook (staff confirmation is
 *    the settlement signal — docs/43)
 *  - the disabled Chargily skeleton refuses every webhook (09-D05)
 *  - a missing raw body is a 400, never a silent parse
 *  - refused events persist NOTHING (the inbox stores verified events only)
 *
 * Usage: node scripts/qa-09d-provider-boundary-smoke.cjs
 */
'use strict';

const { Client } = require('pg');

const API = 'http://127.0.0.1:4000/api/v1';
const DB_URL = 'postgresql://postgres:postgres@127.0.0.1:5432/car_rental_preview';

async function postRaw(url, raw, headers = {}) {
  const res = await fetch(`${API}${url}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: raw,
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
  const pg = new Client({ connectionString: DB_URL });
  await pg.connect();

  const payload = JSON.stringify({ id: 'evt-smoke', type: 'checkout.paid' });

  // Unknown provider → 404 before any signature work.
  const unknown = await postRaw('/payments/webhooks/nope', payload, { 'x-signature': 'x' });
  assert(
    unknown.status === 404 && unknown.body?.error?.code === 'PAYMENT_PROVIDER_UNKNOWN',
    `unknown provider 404 (${unknown.status})`,
  );

  // Manual R1 provider: no webhooks exist — every event refused with 401,
  // and no JWT was needed to reach the boundary (the error is the
  // signature boundary's, not the auth guard's).
  const manual = await postRaw('/payments/webhooks/manual', payload, { 'x-signature': 'x' });
  assert(
    manual.status === 401 && manual.body?.error?.code === 'PAYMENT_WEBHOOK_SIGNATURE_INVALID',
    'manual provider refuses webhooks (staff confirmation is the signal)',
  );

  // Disabled Chargily skeleton: verifies nothing until configured.
  const chargily = await postRaw('/payments/webhooks/chargily', payload, { 'x-signature': 'x' });
  assert(
    chargily.status === 401 && chargily.body?.error?.code === 'PAYMENT_WEBHOOK_SIGNATURE_INVALID',
    'disabled Chargily adapter refuses webhooks',
  );

  // Empty raw body → 400 (signatures verify over raw bytes only).
  const empty = await postRaw('/payments/webhooks/chargily', '', { 'x-signature': 'x' });
  assert(
    empty.status === 400 && empty.body?.error?.code === 'PAYMENT_WEBHOOK_PAYLOAD_MISSING',
    `missing raw body 400 (${empty.status})`,
  );

  // Nothing refused above may persist.
  const rows = await pg.query(
    `SELECT COUNT(*)::int AS n FROM payment_provider_events WHERE provider IN ('manual', 'chargily', 'nope')`,
  );
  assert(rows.rows[0].n === 0, 'refused events persist nothing');

  await pg.end();
  console.log(`\n09-D live smoke: ALL CHECKS PASSED (${checks})`);
}

main().catch((error) => {
  console.error('smoke failed:', error);
  process.exit(1);
});
