/**
 * Purchase-to-pay: supplier matching, the "no stock payments straight to COGS" controls, PO deposits
 * offset against bills, supplier statements and aged payables.
 * Run: npx tsx lib/accounting/purchase-to-pay.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  ageSupplierLedger,
  bankCogsDecision,
  buildSupplierStatement,
  isCogsAccount,
  manualCogsJournalDecision,
  matchKnownSupplier,
  planApDepositApplication,
  poDepositCheck,
  readSupplierP2p,
  type KnownSupplier,
} from './purchase-to-pay';

let passed = 0;
function t(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log('ok -', name);
}

const coPacker: KnownSupplier = {
  id: 12,
  name: 'Co-packer (Pty) Ltd',
  glAccountId: 172,
  glAccountCode: '2180-0000012',
  p2p: readSupplierP2p({ p2p: { group: 'stock', default_cost_account: '1140', cost_via: 'po_receipt', vat_status: 'registered', vat_rate: 15, bank_match: ['COPACK', 'BIG001'] } }),
};
const courier: KnownSupplier = {
  id: 37,
  name: 'JKJ Express',
  glAccountId: 924,
  glAccountCode: '2180-0000037',
  p2p: readSupplierP2p({ p2p: { group: 'service', default_cost_account: '5130', bank_match: ['JKJ EXPRESS'] } }),
};
const legal: KnownSupplier = {
  id: 39,
  name: 'Quattro Legal',
  glAccountId: 926,
  glAccountCode: '2180-0000039',
  p2p: readSupplierP2p({ p2p: { group: 'service', default_cost_account: '6600' } }),
};
const all = [coPacker, courier, legal];

t('readSupplierP2p defaults safely', () => {
  const p = readSupplierP2p({});
  assert.equal(p.group, 'other');
  assert.equal(p.defaultCostAccount, null);
  assert.equal(p.vatStatus, 'unknown');
  assert.deepEqual(p.bankMatch, []);
  assert.equal(coPacker.p2p.vatRate, 15);
});

t('matches a bank line by keyword in description or reference', () => {
  assert.equal(matchKnownSupplier({ description: 'SAMPLES', reference: 'BIG001' }, all)?.id, 12);
  assert.equal(matchKnownSupplier({ description: 'FNB OB 000000001 COPACK' }, all)?.id, 12);
  assert.equal(matchKnownSupplier({ description: 'JKJ EXPRESS - TRANSP', reference: 'BIG FIVE FOODS' }, all)?.id, 37);
});

t('matches by trading name when no keyword, and never guesses', () => {
  assert.equal(matchKnownSupplier({ description: 'QUATTRO LEGAL', reference: 'X' }, all)?.id, 39);
  assert.equal(matchKnownSupplier({ description: 'PURCH WOOLWORTHS' }, all), null);
  assert.equal(matchKnownSupplier({ description: 'JKJ EXPRESS BIG001' }, all), null, 'two suppliers match -> no guess');
  assert.equal(matchKnownSupplier({ description: '' }, all), null);
});

t('COGS account detection', () => {
  assert.equal(isCogsAccount({ code: '5100', accountType: 'cogs' }), true);
  assert.equal(isCogsAccount({ code: '5110', accountType: null }), true);
  assert.equal(isCogsAccount({ code: '1140', accountType: 'asset' }), false);
  assert.equal(isCogsAccount({ code: '6400', accountType: 'expense' }), false);
});

t('known supplier payment to 5100 is blocked and steered to the supplier account', () => {
  const d = bankCogsDecision({ account: { code: '5100', accountType: 'cogs' }, perpetualCogs: false, supplier: coPacker });
  assert.equal(d.blocked, true);
  if (d.blocked) {
    assert.equal(d.suggestedGlAccountId, 172);
    assert.equal(d.supplierId, 12);
    assert.match(d.error, /2180-0000012/);
  }
});

t('override without a reason does not unblock a known supplier', () => {
  const d = bankCogsDecision({ account: { code: '5100', accountType: 'cogs' }, perpetualCogs: true, supplier: coPacker, override: true, reason: 'x' });
  assert.equal(d.blocked, true);
});

t('override with a written reason is allowed and flagged', () => {
  const d = bankCogsDecision({ account: { code: '5100', accountType: 'cogs' }, perpetualCogs: true, supplier: coPacker, override: true, reason: 'Write-off of damaged samples per Craig' });
  assert.deepEqual(d, { blocked: false, overridden: true });
});

t('stock supplier is blocked from any COGS line (e.g. 5120), not just 5100', () => {
  const d = bankCogsDecision({ account: { code: '5120', accountType: 'cogs' }, perpetualCogs: false, supplier: coPacker });
  assert.equal(d.blocked, true);
});

t('service supplier may use its own default cost line (5130) but never 5100', () => {
  assert.deepEqual(bankCogsDecision({ account: { code: '5130', accountType: 'cogs' }, perpetualCogs: true, supplier: courier }), { blocked: false, overridden: false });
  assert.equal(bankCogsDecision({ account: { code: '5100', accountType: 'cogs' }, perpetualCogs: true, supplier: courier }).blocked, true);
});

t('unknown payee keeps the existing perpetual-COGS rule', () => {
  assert.equal(bankCogsDecision({ account: { code: '5100', accountType: 'cogs' }, perpetualCogs: true, supplier: null }).blocked, true);
  assert.deepEqual(bankCogsDecision({ account: { code: '5100', accountType: 'cogs' }, perpetualCogs: true, supplier: null, override: true }), { blocked: false, overridden: true });
  assert.deepEqual(bankCogsDecision({ account: { code: '5100', accountType: 'cogs' }, perpetualCogs: false, supplier: null }), { blocked: false, overridden: false });
  assert.deepEqual(bankCogsDecision({ account: { code: '6400', accountType: 'expense' }, perpetualCogs: true, supplier: coPacker }), { blocked: false, overridden: false });
});

t('manual journal to COGS needs a reason or owner/admin override', () => {
  const lines = [
    { code: '5100', accountType: 'cogs', debit: 100 },
    { code: '1110', accountType: 'asset', credit: 100 },
  ];
  const noReason = manualCogsJournalDecision({ lines, role: 'finance' });
  assert.equal(noReason.ok, false);
  if (!noReason.ok) assert.equal(noReason.status, 422);
  assert.equal(manualCogsJournalDecision({ lines, role: 'finance', reason: 'Year-end stock count variance' }).ok, true);
  assert.equal(manualCogsJournalDecision({ lines, role: 'owner', adminOverride: true }).ok, true);
  assert.equal(manualCogsJournalDecision({ lines, role: 'finance', adminOverride: true }).ok, false, 'finance cannot use the admin override');
  const member = manualCogsJournalDecision({ lines, role: 'member', reason: 'Year-end stock count variance' });
  assert.equal(member.ok, false);
  if (!member.ok) assert.equal(member.status, 403);
  assert.deepEqual(manualCogsJournalDecision({ lines: [{ code: '6400', accountType: 'expense', debit: 5 }, { code: '1110', credit: 5 }], role: 'member' }), { ok: true, touchesCogs: false });
});

t('deposit offsets a bill and leaves the balance owing', () => {
  // PO R44,479.13 incl VAT; deposit R22,250 paid; bill arrives for the full PO.
  const p = planApDepositApplication({ billTotal: 44479.13, alreadyPaid: 0, deposits: [{ id: 1, amount: 22250, applied: 0 }] });
  assert.equal(p.applied, 22250);
  assert.equal(p.balanceOwing, 22229.13);
  assert.equal(p.status, 'partial');
});

t('deposits apply oldest first, never beyond the bill, and skip used deposits', () => {
  const p = planApDepositApplication({
    billTotal: 1000,
    alreadyPaid: 100,
    deposits: [
      { id: 'a', amount: 500, applied: 500 },
      { id: 'b', amount: 600, applied: 0 },
      { id: 'c', amount: 600, applied: 0 },
    ],
  });
  assert.deepEqual(p.applications, [
    { depositId: 'b', amount: 600 },
    { depositId: 'c', amount: 300 },
  ]);
  assert.equal(p.newPaid, 1000);
  assert.equal(p.status, 'paid');
  assert.equal(planApDepositApplication({ billTotal: 50, alreadyPaid: 0, deposits: [] }).status, 'unpaid');
});

t('supplier statement: running balance, deposit vs payment, prepaid shown negative', () => {
  const s = buildSupplierStatement([
    { date: '2026-12-10', debit: 22250, credit: 0, source: 'bank_allocation', purchaseOrderId: 6, ref: 'JE-1' },
    { date: '2026-12-15', debit: 0, credit: 44479.13, source: 'po_inventory', ref: 'JE-2' },
    { date: '2026-12-20', debit: 22229.13, credit: 0, source: 'invoice_settlement', ref: 'JE-3' },
  ]);
  assert.deepEqual(s.rows.map((r) => r.kind), ['deposit', 'bill', 'payment']);
  assert.deepEqual(s.rows.map((r) => r.balance), [-22250, 22229.13, 0]);
  assert.equal(s.closing, 0);
  assert.equal(s.billed, 44479.13);
});

t('aged payables: FIFO, buckets by age, prepayment separate', () => {
  const a = ageSupplierLedger(
    [
      { date: '2026-08-01', debit: 0, credit: 1000 },
      { date: '2026-10-20', debit: 0, credit: 500 },
      { date: '2026-12-01', debit: 0, credit: 300 },
      { date: '2026-12-05', debit: 1200, credit: 0 },
    ],
    '2026-12-10'
  );
  assert.equal(a.d90_plus, 0);
  assert.equal(a.d31_60, 300);
  assert.equal(a.current, 300);
  assert.equal(a.owing, 600);
  assert.equal(a.prepaid, 0);
  assert.equal(a.balance, 600);
  const pre = ageSupplierLedger([{ date: '2026-12-10', debit: 22250, credit: 0 }], '2026-12-10');
  assert.equal(pre.prepaid, 22250);
  assert.equal(pre.balance, -22250);
  const future = ageSupplierLedger([{ date: '2027-01-01', debit: 0, credit: 5 }], '2026-12-10');
  assert.equal(future.owing, 0, 'entries after asOf are ignored');
});

t('PO deposit validation', () => {
  const po = { id: 6, buyer_profile_id: 102, supplier_id: null, supplier_name: 'Co-packer (Pty) Ltd', status: 'accepted' };
  assert.deepEqual(poDepositCheck({ po, profileId: 102, supplier: { id: 12, name: 'Co-packer (Pty) Ltd' } }), { ok: true });
  assert.equal(poDepositCheck({ po, profileId: 110, supplier: { id: 12, name: 'Co-packer (Pty) Ltd' } }).ok, false);
  assert.equal(poDepositCheck({ po, profileId: 102, supplier: { id: 37, name: 'JKJ Express' } }).ok, false);
  assert.equal(poDepositCheck({ po: { ...po, supplier_id: 37 }, profileId: 102, supplier: { id: 12, name: 'Co-packer (Pty) Ltd' } }).ok, false);
  assert.equal(poDepositCheck({ po: { ...po, status: 'cancelled' }, profileId: 102, supplier: { id: 12, name: 'x' } }).ok, false);
  assert.equal(poDepositCheck({ po: null, profileId: 102, supplier: null }).ok, false);
});

t('wiring: bank allocation, bills, manual journals and the bank screen use the P2P rules', () => {
  const root = resolve(__dirname, '../..');
  const alloc = readFileSync(resolve(root, 'lib/accounting/allocate.ts'), 'utf8');
  assert.match(alloc, /bankCogsDecision\(/);
  assert.match(alloc, /matchKnownSupplier\(/);
  assert.match(alloc, /recordPoDepositFromBank\(/);
  assert.match(alloc, /purchaseOrderId:\s*\n?\s*depositPo/);
  const route = readFileSync(resolve(root, 'app/api/accounting/bank/allocate/route.ts'), 'utf8');
  assert.match(route, /purchase_order_id/);
  assert.match(route, /cogs_override_reason/);
  assert.match(route, /suggested_gl_account_id/);
  const igl = readFileSync(resolve(root, 'lib/accounting/invoice-gl.ts'), 'utf8');
  assert.match(igl, /applyApDepositsToBill/);
  assert.match(igl, /businessUnitId: s\.businessUnitId/);
  const jr = readFileSync(resolve(root, 'app/api/accounting/journals/route.ts'), 'utf8');
  assert.ok((jr.match(/await manualCogsGuard\(/g) || []).length >= 4, 'POST, post-draft, update_draft and correct are guarded');
  const bank = readFileSync(resolve(root, 'app/dashboard/accounting/bank-reconciliation/page.tsx'), 'utf8');
  assert.match(bank, /purchase_order_id: allocPoId/);
  assert.match(bank, /suggested_gl_account_id/);
});

console.log('\n' + passed + ' purchase-to-pay tests passed');
