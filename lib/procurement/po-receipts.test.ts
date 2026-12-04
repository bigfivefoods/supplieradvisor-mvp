/**
 * Goods receipts + receipt-time 1140 journal (mocked rpc; no database).
 * The SQL itself is exercised against a throwaway Postgres in
 * lib/inventory/bfg-stock-migration.test.ts.
 * Run: npx --yes tsx lib/procurement/po-receipts.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { StockRpcClient } from '@/lib/inventory/post-stock';
import {
  closePoShort,
  defaultReceiptRef,
  parseReceiptLinesBody,
  poJournalTiming,
  receiptJournalDecision,
  receivePoGoods,
  sastDate,
  toBfgReceivePoArgs,
  validateReceivePoInput,
} from './po-receipts';
import { planOpenReceiptLines, receivedByLine } from './receive-from-po';
import {
  buildReceiveForm,
  lineNeedsVarianceReason,
  receiveFormErrors,
  receiveFormToBody,
} from './po-receipt-form';
import { acceptTimeBooksApply, poStatusPostsAcceptBooks } from '@/lib/accounting/po-accept-books';
import { isSrmBuyerTransitionAllowed, poStatusBadgeClass, PO_STATUSES } from './types';

type Call = { fn: string; args: Record<string, unknown> };
function mockClient(reply: (c: Call) => { data: unknown; error: { message?: string; details?: string } | null }) {
  const calls: Call[] = [];
  const client: StockRpcClient = {
    rpc: async (fn, args) => {
      const c = { fn, args };
      calls.push(c);
      return reply(c);
    },
  };
  return { client, calls };
}

const receiptReply = (over: Record<string, unknown> = {}) => ({
  ok: true,
  idempotent_replay: false,
  dry_run: false,
  receipt_id: 501,
  receipt_ref: 'GRN-9-A',
  po_id: 9,
  po_number: 'PO-0009',
  warehouse_id: 1,
  journal_timing: 'receipt',
  journal_status: 'pending',
  journal_entry_id: null,
  total_qty: 60,
  total_cost: 600,
  po_status: 'partially_received',
  receipt_status: 'partially_received',
  lines: [
    {
      receipt_line_id: 1,
      line_index: 0,
      product_id: 2,
      ordered_qty: 100,
      prior_received_qty: 0,
      received_qty: 60,
      variance_qty: -40,
      variance_reason: null,
      lot_number: 'L1',
      production_date: '2026-12-01',
      unit_cost: 10,
      line_cost: 600,
      movement_id: 44,
      qty_on_hand: 60,
    },
  ],
  ...over,
});

let n = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  await fn();
  n += 1;
  console.log(`ok ${n} - ${name}`);
}

async function main() {
  await test('rpc args follow the SQL contract', () => {
    const args = toBfgReceivePoArgs({
      companyId: 102,
      poId: 9,
      receiptRef: ' GRN-9-A ',
      actor: 'u1',
      lines: [{ lineIndex: 0, receivedQty: 60, lotNumber: 'L1', productionDate: '2026-12-01T00:00:00Z' }],
      idempotencyKey: 'k-1',
      dryRun: true,
    });
    assert.equal(args.p_profile_id, 102);
    assert.equal(args.p_po_id, 9);
    assert.equal(args.p_receipt_ref, 'GRN-9-A');
    assert.equal(args.p_warehouse_id, null);
    assert.equal(args.p_source, 'supplieradvisor');
    assert.equal(args.p_dry_run, true);
    assert.deepEqual((args.p_lines as unknown[])[0], {
      line_index: 0,
      received_qty: 60,
      product_id: undefined,
      lot_number: 'L1',
      production_date: '2026-12-01',
      expiry_date: undefined,
      variance_reason: undefined,
    });
  });

  await test('validation', () => {
    const base = { companyId: 102, poId: 9, receiptRef: 'G', actor: 'u', lines: [{ lineIndex: 0, receivedQty: 1 }] };
    assert.equal(validateReceivePoInput(base), null);
    assert.ok(validateReceivePoInput({ ...base, receiptRef: '' }));
    assert.ok(validateReceivePoInput({ ...base, lines: [] }));
    assert.ok(validateReceivePoInput({ ...base, lines: [{ lineIndex: -1, receivedQty: 1 }] }));
    assert.ok(validateReceivePoInput({ ...base, lines: [{ lineIndex: 0, receivedQty: -1 }] }));
    assert.match(defaultReceiptRef(9, new Date('2026-12-04T09:00:00Z')), /^GRN-9-20261204090000$/);
  });

  await test('journal timing: new POs post per receipt; legacy POs never; no double 1140', () => {
    assert.deepEqual(receiptJournalDecision({ timing: 'receipt', totalCost: 600, hasAcceptJournal: false }), { action: 'post', reason: 'goods_received' });
    assert.equal(receiptJournalDecision({ timing: 'accept', totalCost: 600, hasAcceptJournal: false }).action, 'skip');
    assert.equal(receiptJournalDecision({ timing: 'receipt', totalCost: 600, hasAcceptJournal: true }).reason, 'accept_journal_exists');
    assert.equal(receiptJournalDecision({ timing: 'receipt', totalCost: 0, hasAcceptJournal: false }).reason, 'zero_amount');
    // retry after a crash between journal insert and status update → link, never post again
    assert.deepEqual(
      receiptJournalDecision({ timing: 'receipt', totalCost: 600, hasAcceptJournal: false, journalStatus: 'pending', existingReceiptJournalId: 88 }),
      { action: 'link', reason: 'journal_exists' }
    );
    assert.equal(
      receiptJournalDecision({ timing: 'receipt', totalCost: 600, hasAcceptJournal: false, journalStatus: 'posted', journalEntryId: 88 }).reason,
      'already_posted'
    );
    // legacy accept-time books still apply to old POs only
    assert.equal(acceptTimeBooksApply('accept'), true);
    assert.equal(acceptTimeBooksApply('receipt'), false);
    assert.equal(poStatusPostsAcceptBooks('received'), true);
    assert.equal(poStatusPostsAcceptBooks('partially_received'), true);
    assert.equal(poStatusPostsAcceptBooks('sent'), false);
    assert.equal(sastDate('2026-12-04T23:30:00Z'), '2026-12-05');
  });

  await test('timing comes from the DB (bfg_po_journal_timing), not from which app created the PO', async () => {
    const { client, calls } = mockClient(() => ({ data: 'receipt', error: null }));
    assert.equal(await poJournalTiming(6, { client }), 'receipt');
    assert.equal(calls[0].fn, 'bfg_po_journal_timing');
    assert.deepEqual(calls[0].args, { p_po_id: 6 });
    const missing = mockClient(() => ({ data: null, error: { message: 'function public.bfg_po_journal_timing does not exist' } }));
    assert.equal(await poJournalTiming(6, { client: missing.client }), 'accept', 'before the migration: today\'s behaviour');
    const src = readFileSync(resolve('supabase/migrations/20261204_bfg_shared_stock_poster.sql'), 'utf8');
    assert.match(src, /CREATE OR REPLACE FUNCTION public\.bfg_po_journal_timing\(p_po_id bigint\)/);
    assert.doesNotMatch(src.slice(src.indexOf('bfg_po_journal_timing')), /created_by_app|origin\s*=\s*'supplieradvisor'/);
  });

  await test('receive: partial → books posted once, result mapped', async () => {
    const { client, calls } = mockClient(() => ({ data: receiptReply(), error: null }));
    const booked: number[] = [];
    const res = await receivePoGoods(
      { companyId: 102, poId: 9, receiptRef: 'GRN-9-A', actor: 'u1', lines: [{ lineIndex: 0, receivedQty: 60 }] },
      {
        client,
        postBooks: async ({ receiptId }) => {
          booked.push(receiptId);
          return { status: 'posted', journalId: 88, amount: 600 };
        },
      }
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].fn, 'bfg_receive_po');
    assert.ok(res.ok);
    if (res.ok) {
      assert.equal(res.po_status, 'partially_received');
      assert.equal(res.lines[0].variance_qty, -40);
      assert.equal(res.lines[0].movement_id, 44);
      assert.equal(res.journal_status, 'posted');
      assert.equal(res.books.journalId, 88);
    }
    assert.deepEqual(booked, [501]);
  });

  await test('receive replay: books re-run (heals a pending journal), never double', async () => {
    const { client } = mockClient(() => ({ data: receiptReply({ idempotent_replay: true, journal_status: 'posted' }), error: null }));
    let decisions = 0;
    const res = await receivePoGoods(
      { companyId: 102, poId: 9, receiptRef: 'GRN-9-A', actor: 'u1', lines: [{ lineIndex: 0, receivedQty: 60 }] },
      {
        client,
        postBooks: async () => {
          decisions += 1;
          return { status: 'posted', journalId: 88, amount: 600, reason: 'already_posted' };
        },
      }
    );
    assert.ok(res.ok && res.idempotent_replay);
    assert.equal(decisions, 1);
  });

  await test('dry run never posts books', async () => {
    const { client } = mockClient(() => ({ data: receiptReply({ dry_run: true, receipt_id: null }), error: null }));
    const res = await receivePoGoods(
      { companyId: 102, poId: 9, receiptRef: 'GRN-9-A', actor: 'u1', lines: [{ lineIndex: 0, receivedQty: 60 }], dryRun: true },
      { client, postBooks: async () => assert.fail('must not post on dry run') }
    );
    assert.ok(res.ok && res.dry_run && res.books.status === 'dry_run');
  });

  await test('over-receipt without a reason → BFG_VARIANCE_REASON_REQUIRED 422', async () => {
    const { client } = mockClient(() => ({ data: null, error: { message: 'BFG_VARIANCE_REASON_REQUIRED', details: '{"line_index":0}' } }));
    const res = await receivePoGoods(
      { companyId: 102, poId: 9, receiptRef: 'GRN-9-B', actor: 'u1', lines: [{ lineIndex: 0, receivedQty: 130 }] },
      { client, postBooks: async () => assert.fail('no books on error') }
    );
    assert.ok(!res.ok && res.code === 'BFG_VARIANCE_REASON_REQUIRED' && res.status === 422);
  });

  await test('close short', async () => {
    const { client, calls } = mockClient(() => ({ data: { ok: true, idempotent_replay: false, po_status: 'closed_short', short_by_line: { 0: 40 } }, error: null }));
    const res = await closePoShort({ companyId: 102, poId: 9, actor: 'u1', reason: 'supplier out of stock' }, { client });
    assert.ok(res.ok && res.po_status === 'closed_short');
    assert.equal(calls[0].fn, 'bfg_close_po_short');
    const noReason = await closePoShort({ companyId: 102, poId: 9, actor: 'u1', reason: ' ' }, { client });
    assert.equal(noReason.ok, false);
    assert.equal(calls.length, 1);
  });

  await test('request body lines', () => {
    assert.deepEqual(parseReceiptLinesBody(undefined), { lines: [] });
    assert.ok(parseReceiptLinesBody('x').error);
    assert.ok(parseReceiptLinesBody([{ line_index: 0, received_qty: -1 }]).error);
    const ok = parseReceiptLinesBody([{ line_index: 1, received_qty: '7.5', lot_number: ' L9 ', production_date: '2026-11-30', variance_reason: '' }]);
    assert.deepEqual(ok.lines[0], {
      lineIndex: 1,
      receivedQty: 7.5,
      productId: null,
      lotNumber: 'L9',
      productionDate: '2026-11-30',
      expiryDate: null,
      varianceReason: null,
    });
  });

  await test('open-qty plan: partial x2, lots split, scale, nothing left', () => {
    const items = [
      { item_name: 'A', quantity: 100, unit_price: 10 },
      { item_name: 'B', quantity: 10, unit_price: 5 },
    ] as never[];
    assert.deepEqual(planOpenReceiptLines({ items, received: {} }), [
      { lineIndex: 0, receivedQty: 100 },
      { lineIndex: 1, receivedQty: 10 },
    ]);
    const meta = { received_by_line: { '0': { received: 60 }, '1': 10 } };
    assert.deepEqual(receivedByLine(meta), { 0: 60, 1: 10 });
    assert.deepEqual(planOpenReceiptLines({ items, received: receivedByLine(meta) }), [{ lineIndex: 0, receivedQty: 40 }]);
    assert.deepEqual(planOpenReceiptLines({ items, received: { 0: 100, 1: 12 } }), []);
    const lots = new Map([[0, [{ batch_number: 'L1', qty: 30, produced_at: '2026-12-01' }, { batch_number: 'L2', qty: 70 }]]]);
    assert.deepEqual(planOpenReceiptLines({ items: [items[0]], received: {}, batchesByLine: lots }), [
      { lineIndex: 0, receivedQty: 30, lotNumber: 'L1', productionDate: '2026-12-01', expiryDate: null },
      { lineIndex: 0, receivedQty: 70, lotNumber: 'L2', productionDate: null, expiryDate: null },
    ]);
    assert.deepEqual(planOpenReceiptLines({ items: [items[0]], received: {}, deliveredQuantity: 80 }), [{ lineIndex: 0, receivedQty: 80 }]);
  });

  await test('PO desk receive form', () => {
    const form = buildReceiveForm(
      { id: 9, items: [{ item_name: 'A', quantity: 100 }, { item_name: 'B', quantity: 10 }] as never[], metadata: { received_by_line: { 0: 60 } } },
      new Date('2026-12-04T09:00:00Z')
    );
    assert.equal(form.lines[0].qty, '40');
    assert.equal(form.lines[1].qty, '10');
    assert.equal(form.receiptRef, 'GRN-9-202612040900');
    assert.deepEqual(receiveFormErrors(form), []);
    form.lines[0].qty = '55';
    assert.equal(lineNeedsVarianceReason(form.lines[0]), true);
    assert.match(receiveFormErrors(form).join(' '), /reason/);
    form.lines[0].varianceReason = 'supplier sent extra';
    form.lines[1].qty = '0';
    const body = receiveFormToBody(form);
    assert.equal(body.action, 'receive_inventory');
    assert.equal(body.idempotency_key, 'po-desk:GRN-9-202612040900');
    assert.deepEqual((body.lines as Record<string, unknown>[]).map((l) => l.line_index), [0]);
  });

  await test('statuses', () => {
    for (const s of ['partially_received', 'received', 'over_received', 'closed_short']) {
      assert.ok((PO_STATUSES as readonly string[]).includes(s));
      assert.notEqual(poStatusBadgeClass(s), 'bg-neutral-100 text-neutral-600');
      assert.ok(isSrmBuyerTransitionAllowed(s, 'completed'));
    }
  });

  await test('wiring: PO desk + signed portal route use the same receive logic', () => {
    const route = readFileSync(resolve('app/api/suppliers/purchase-orders/route.ts'), 'utf8');
    assert.match(route, /receivePurchaseOrderToInventory\(\{[\s\S]{0,600}lines: parsedLines\.lines/);
    assert.match(route, /action === 'close_short'/);
    // status changes no longer auto-receive the ordered qty
    assert.doesNotMatch(route, /po\.receive_inventory\.auto/);
    const hook = readFileSync(resolve('app/api/webhooks/bfg-po-receive/route.ts'), 'utf8');
    assert.match(hook, /receive: receivePurchaseOrderToInventory/);
    assert.match(hook, /closeShort: closePoShort/);
    const recv = readFileSync(resolve('lib/procurement/receive-from-po.ts'), 'utf8');
    assert.match(recv, /receivePoGoods\(/);
    // a second receipt is not refused because the PO was received before
    assert.doesNotMatch(recv, /if \(meta\.inventory_received_at\)/);
    const books = readFileSync(resolve('lib/accounting/po-accept-books.ts'), 'utf8');
    assert.doesNotMatch(books, /receivePurchaseOrderToInventory/);
    assert.match(books, /books_on_receipt/);
  });

  console.log(`${n} passed`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
