/**
 * Signed goods-received route for the leadership portal (no network, no DB).
 * Run: npx --yes tsx lib/bfg-po-receive/bfg-po-receive.test.ts
 */
import assert from 'node:assert/strict';
import { signBfgPayload, REQUEST_SIGNING_PREFIX } from '@/lib/bfg-shop-sync/signature';
import type { ReceiveFromPoResult } from '@/lib/procurement/receive-from-po';
import {
  PO_RECEIVE_SIGNING_PREFIX,
  processPoReceiveRequest,
  readPoReceiveConfig,
  type PoReceiveDeps,
} from './process';

const SECRET = 'test-secret-not-real';
const NOW = 1_796_000_000_000;
const ts = String(Math.floor(NOW / 1000));
const config = { state: 'ok' as const, secret: SECRET, profileId: 102 };

function req(body: unknown, opts: { prefix?: string; ts?: string; key?: string | null; sig?: string } = {}) {
  const raw = JSON.stringify(body);
  const t = opts.ts ?? ts;
  return {
    rawBody: raw,
    headers: {
      timestamp: t,
      signature: opts.sig ?? signBfgPayload(opts.prefix ?? PO_RECEIVE_SIGNING_PREFIX, SECRET, t, raw),
      idempotencyKey: opts.key === undefined ? 'grn-PO0009-A-0001' : opts.key,
      contentLength: String(Buffer.byteLength(raw)),
    },
  };
}

const okReceive: ReceiveFromPoResult = {
  ok: true,
  receivedLines: 1,
  skippedLines: 0,
  qtyTotal: 60,
  createdProducts: 0,
  warnings: [],
  receipt: {
    ok: true,
    idempotent_replay: false,
    dry_run: false,
    receipt_id: 501,
    receipt_ref: 'GRN-A',
    po_id: 9,
    po_number: 'PO-0009',
    warehouse_id: 1,
    journal_timing: 'receipt',
    journal_status: 'posted',
    total_qty: 60,
    total_cost: 600,
    po_status: 'partially_received',
    receipt_status: 'partially_received',
    lines: [],
    books: { status: 'posted', journalId: 88, amount: 600 },
  },
};

function deps(over: Partial<PoReceiveDeps> = {}): PoReceiveDeps & { seen: Record<string, unknown>[] } {
  const seen: Record<string, unknown>[] = [];
  return {
    config,
    nowMs: () => NOW,
    receive: async (o) => {
      seen.push(o as unknown as Record<string, unknown>);
      return okReceive;
    },
    closeShort: async (o) => {
      seen.push(o as unknown as Record<string, unknown>);
      return { ok: true, idempotent_replay: false, po_status: 'closed_short', short_by_line: { 0: 40 } };
    },
    seen,
    ...over,
  };
}

const body = {
  profile_id: 102,
  po_id: 9,
  receipt_ref: 'GRN-A',
  received_by: 'kelpack-dock',
  warehouse_id: 1,
  lines: [{ line_index: 0, received_qty: 60, lot_number: 'L1', production_date: '2026-12-01' }],
};

let n = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  await fn();
  n += 1;
  console.log(`ok ${n} - ${name}`);
}

async function main() {
  await test('off by default; own flag; profile must be 102', () => {
    assert.equal(readPoReceiveConfig({}).state, 'disabled');
    assert.equal(readPoReceiveConfig({ BFG_SYNC_ENABLED: 'true', BFG_SYNC_SIGNING_SECRET: 'x', BFG_SYNC_PROFILE_ID: '102' }).state, 'disabled');
    assert.equal(readPoReceiveConfig({ BFG_PO_RECEIVE_ENABLED: 'true', BFG_SYNC_PROFILE_ID: '102' }).state, 'misconfigured');
    assert.equal(readPoReceiveConfig({ BFG_PO_RECEIVE_ENABLED: 'true', BFG_SYNC_SIGNING_SECRET: 'x', BFG_SYNC_PROFILE_ID: '110' }).state, 'misconfigured');
    assert.equal(readPoReceiveConfig({ BFG_PO_RECEIVE_ENABLED: 'true', BFG_SYNC_SIGNING_SECRET: 'x', BFG_SYNC_PROFILE_ID: '102' }).state, 'ok');
  });

  await test('disabled → 503 before anything else', async () => {
    const d = deps({ config: { state: 'disabled' } });
    const res = await processPoReceiveRequest(req(body), d);
    assert.equal(res.status, 503);
    assert.equal(d.seen.length, 0);
  });

  await test('bad signature / shop-sync prefix replay / stale → 401', async () => {
    const d = deps();
    assert.equal((await processPoReceiveRequest(req(body, { sig: 'v1=' + '0'.repeat(64) }), d)).status, 401);
    const cross = await processPoReceiveRequest(req(body, { prefix: REQUEST_SIGNING_PREFIX }), d);
    assert.equal(cross.status, 401);
    assert.equal((cross.body.error as { code: string }).code, 'bad_signature');
    const stale = await processPoReceiveRequest(req(body, { ts: String(Number(ts) - 301) }), d);
    assert.equal((stale.body.error as { code: string }).code, 'stale_timestamp');
    assert.equal(d.seen.length, 0);
  });

  await test('idempotency key header required', async () => {
    const d = deps();
    assert.equal((await processPoReceiveRequest(req(body, { key: null }), d)).status, 400);
    assert.equal((await processPoReceiveRequest(req(body, { key: 'short' }), d)).status, 400);
  });

  await test('other profile → 403', async () => {
    const d = deps();
    const res = await processPoReceiveRequest(req({ ...body, profile_id: 110 }), d);
    assert.equal(res.status, 403);
    assert.equal(d.seen.length, 0);
  });

  await test('receive calls the shared logic with portal actor, key and no stub products', async () => {
    const d = deps();
    const res = await processPoReceiveRequest(req(body), d);
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.receipt_id, 501);
    assert.equal(res.body.journal_entry_id, 88);
    const call = d.seen[0];
    assert.equal(call.companyId, 102);
    assert.equal(call.poId, 9);
    assert.equal(call.receiptRef, 'GRN-A');
    assert.equal(call.idempotencyKey, 'bfg-po-receive:grn-PO0009-A-0001');
    assert.equal(call.actor, 'portal:kelpack-dock');
    assert.equal(call.source, 'bfg_portal');
    assert.equal(call.createMissingProducts, false);
    assert.equal(call.dryRun, false);
    assert.deepEqual((call.lines as Record<string, unknown>[])[0].lotNumber, 'L1');
  });

  await test('dry run passes through', async () => {
    const d = deps();
    await processPoReceiveRequest(req({ ...body, dry_run: true }), d);
    assert.equal(d.seen[0].dryRun, true);
  });

  await test('domain errors keep their status and code', async () => {
    const d = deps({
      receive: async () => ({ ok: false, receivedLines: 0, skippedLines: 0, qtyTotal: 0, createdProducts: 0, warnings: [], error: 'reason required', code: 'BFG_VARIANCE_REASON_REQUIRED', status: 422 }),
    });
    const res = await processPoReceiveRequest(req(body), d);
    assert.equal(res.status, 422);
    assert.equal((res.body.error as { code: string }).code, 'BFG_VARIANCE_REASON_REQUIRED');
  });

  await test('validation: receipt_ref, lines, received_by', async () => {
    const d = deps();
    assert.equal((await processPoReceiveRequest(req({ ...body, receipt_ref: '' }), d)).status, 400);
    assert.equal((await processPoReceiveRequest(req({ ...body, lines: [] }), d)).status, 400);
    assert.equal((await processPoReceiveRequest(req({ ...body, received_by: '' }), d)).status, 400);
    assert.equal((await processPoReceiveRequest(req({ ...body, warehouse_id: -1 }), d)).status, 400);
    assert.equal(d.seen.length, 0);
  });

  await test('close short', async () => {
    const d = deps();
    const res = await processPoReceiveRequest(req({ profile_id: 102, po_id: 9, action: 'close_short', received_by: 'ops', reason: 'supplier short' }), d);
    assert.equal(res.status, 200);
    assert.equal(res.body.po_status, 'closed_short');
    assert.equal(d.seen[0].reason, 'supplier short');
    assert.equal((await processPoReceiveRequest(req({ profile_id: 102, po_id: 9, action: 'close_short', received_by: 'ops' }), d)).status, 400);
  });

  console.log(`${n} passed`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
