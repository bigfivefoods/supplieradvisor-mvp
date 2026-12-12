'use client';

import { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { usePrivy } from '@privy-io/react-auth';
import { toast } from 'sonner';
import { getSelectedCompanyId } from '@/lib/containers/company';
import { getCanonicalUserId } from '@/lib/auth/identity';
import { formatMoney } from '@/lib/accounting/types';
import {
  AccountingHeader,
  AccountingPage,
  CompanyRequired,
} from '@/components/accounting/AccountingShell';
import { Panel } from '@/components/relationship/RelationshipChrome';

type AgedRow = {
  accountId: number;
  code: string;
  name: string;
  supplierId: number | null;
  group: string;
  defaultCostAccount: string | null;
  vatStatus: string;
  flags: string[];
  current: number;
  d31_60: number;
  d61_90: number;
  d90_plus: number;
  owing: number;
  prepaid: number;
  balance: number;
};

type Statement = {
  account: AgedRow;
  statement: {
    rows: Array<{ date: string; ref?: string | null; memo?: string | null; kind: string; debit: number; credit: number; balance: number }>;
    closing: number;
    billed: number;
    paid: number;
  };
  aged: { owing: number; prepaid: number; balance: number };
  purchaseOrders: Array<{ id: number; po_number?: string | null; status?: string | null; total_amount?: number | null; amount_paid?: number | null; payment_status?: string | null }>;
  deposits: Array<{ id: number; poId: number; amount: number; date: string; kind: string; applied: number; unapplied: number }>;
};

export default function SupplierAccountsPage() {
  return (
    <CompanyRequired>
      <Inner />
    </CompanyRequired>
  );
}

const money = (n: number) => formatMoney(Number(n || 0));

function Inner() {
  const companyId = getSelectedCompanyId()!;
  const { user } = usePrivy();
  const privyUserId = getCanonicalUserId(user?.id);
  const [rows, setRows] = useState<AgedRow[]>([]);
  const [totals, setTotals] = useState<Record<string, number> | null>(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<AgedRow | null>(null);
  const [stmt, setStmt] = useState<Statement | null>(null);
  const [stmtLoading, setStmtLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ companyId: String(companyId), view: 'aged' });
      if (privyUserId) params.set('privyUserId', privyUserId);
      const res = await fetch('/api/accounting/payables?' + params.toString());
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not load supplier accounts');
      setRows(data.rows || []);
      setTotals(data.totals || null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not load supplier accounts');
    } finally {
      setLoading(false);
    }
  }, [companyId, privyUserId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function openStatement(r: AgedRow) {
    setSelected(r);
    setStmt(null);
    setStmtLoading(true);
    try {
      const params = new URLSearchParams({ companyId: String(companyId), view: 'statement', accountId: String(r.accountId) });
      if (r.supplierId) params.set('supplierId', String(r.supplierId));
      if (privyUserId) params.set('privyUserId', privyUserId);
      const res = await fetch('/api/accounting/payables?' + params.toString());
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not load the statement');
      setStmt(data as Statement);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not load the statement');
    } finally {
      setStmtLoading(false);
    }
  }

  return (
    <AccountingPage>
      <AccountingHeader
        title="Supplier"
        titleAccent="accounts"
        description="Every supplier has its own account (2180). Raise a PO, pay a deposit against it, post the bill or goods receipt, then pay the balance. Costs land in stock (1140) or the supplier's expense line, never straight in cost of sales."
      />
      <Panel title="How supplier costs flow">
        <ol className="list-decimal space-y-1 pl-5 text-sm text-slate-600">
          <li>Raise a purchase order against the supplier (Procurement → PO).</li>
          <li>Pay a deposit: in Bank reconciliation, code the payment to the supplier's 2180 account and pick the PO. It shows as a deposit on the PO and on this statement.</li>
          <li>Goods received or supplier bill: stock suppliers post Dr Inventory 1140 + VAT 1150, Cr supplier; service suppliers post to their default expense line. The deposit is offset automatically.</li>
          <li>Pay the balance: code the payment to the same supplier account; it settles the open bill.</li>
        </ol>
      </Panel>
      <Panel title="Aged payables">
        {loading ? (
          <div className="flex items-center gap-2 text-sm text-slate-500"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase text-slate-500">
                  <th className="py-2">Supplier</th>
                  <th>Account</th>
                  <th>Group</th>
                  <th className="text-right">0–30</th>
                  <th className="text-right">31–60</th>
                  <th className="text-right">61–90</th>
                  <th className="text-right">90+</th>
                  <th className="text-right">Prepaid</th>
                  <th className="text-right">Balance owed</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr
                    key={r.accountId}
                    className={'cursor-pointer border-t border-slate-100 hover:bg-slate-50 ' + (selected?.accountId === r.accountId ? 'bg-sky-50' : '')}
                    onClick={() => void openStatement(r)}
                  >
                    <td className="py-2">
                      {r.name}
                      {r.flags.length ? <span className="ml-2 text-[11px] text-amber-600" title={r.flags.join('\n')}>⚑ {r.flags.length}</span> : null}
                    </td>
                    <td className="font-mono text-xs">{r.code}</td>
                    <td className="text-xs capitalize">{r.group}</td>
                    <td className="text-right">{money(r.current)}</td>
                    <td className="text-right">{money(r.d31_60)}</td>
                    <td className="text-right">{money(r.d61_90)}</td>
                    <td className="text-right">{money(r.d90_plus)}</td>
                    <td className="text-right">{money(r.prepaid)}</td>
                    <td className="text-right font-medium">{money(r.balance)}</td>
                  </tr>
                ))}
                {totals ? (
                  <tr className="border-t-2 border-slate-200 font-semibold">
                    <td className="py-2">Total</td>
                    <td />
                    <td />
                    <td className="text-right">{money(totals.current)}</td>
                    <td className="text-right">{money(totals.d31_60)}</td>
                    <td className="text-right">{money(totals.d61_90)}</td>
                    <td className="text-right">{money(totals.d90_plus)}</td>
                    <td className="text-right">{money(totals.prepaid)}</td>
                    <td className="text-right">{money(totals.balance)}</td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      {selected ? (
        <Panel title={'Statement · ' + selected.name + ' (' + selected.code + ')'}>
          {stmtLoading || !stmt ? (
            <div className="flex items-center gap-2 text-sm text-slate-500"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</div>
          ) : (
            <div className="space-y-4">
              <p className="text-sm text-slate-600">
                Billed {money(stmt.statement.billed)} · paid {money(stmt.statement.paid)} ·{' '}
                {stmt.statement.closing >= 0 ? 'owed ' + money(stmt.statement.closing) : 'prepaid ' + money(-stmt.statement.closing)}
                {selected.defaultCostAccount ? ' · default cost account ' + selected.defaultCostAccount : ''}
              </p>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs uppercase text-slate-500">
                      <th className="py-2">Date</th>
                      <th>Ref</th>
                      <th>Type</th>
                      <th>Memo</th>
                      <th className="text-right">Paid / deposit</th>
                      <th className="text-right">Billed</th>
                      <th className="text-right">Balance</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stmt.statement.rows.map((row, i) => (
                      <tr key={i} className="border-t border-slate-100">
                        <td className="py-1.5 whitespace-nowrap">{row.date}</td>
                        <td className="font-mono text-xs">{row.ref || ''}</td>
                        <td className="text-xs capitalize">{row.kind}</td>
                        <td className="max-w-[28rem] truncate text-xs text-slate-600" title={row.memo || ''}>{row.memo || ''}</td>
                        <td className="text-right">{row.debit ? money(row.debit) : ''}</td>
                        <td className="text-right">{row.credit ? money(row.credit) : ''}</td>
                        <td className="text-right">{money(row.balance)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {stmt.purchaseOrders.length ? (
                <div>
                  <h4 className="mb-1 text-xs font-semibold uppercase text-slate-500">Purchase orders</h4>
                  <table className="w-full text-sm">
                    <tbody>
                      {stmt.purchaseOrders.map((po) => {
                        const deps = stmt.deposits.filter((d) => d.poId === po.id && d.kind === 'deposit');
                        return (
                          <tr key={po.id} className="border-t border-slate-100">
                            <td className="py-1.5 font-mono text-xs">{po.po_number || 'PO ' + po.id}</td>
                            <td className="text-xs capitalize">{po.status}</td>
                            <td className="text-right">{money(Number(po.total_amount || 0))}</td>
                            <td className="text-right text-xs">
                              {deps.length
                                ? 'deposits ' + money(deps.reduce((s, d) => s + d.amount, 0)) + ' (unapplied ' + money(deps.reduce((s, d) => s + d.unapplied, 0)) + ')'
                                : 'no deposit'}
                            </td>
                            <td className="text-right text-xs capitalize">{po.payment_status || ''}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : null}
              {selected.flags.length ? (
                <ul className="list-disc pl-5 text-xs text-amber-700">
                  {selected.flags.map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          )}
        </Panel>
      ) : null}
    </AccountingPage>
  );
}
