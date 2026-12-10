import { NextRequest, NextResponse } from 'next/server';
import { assertCronSecret } from '@/lib/auth/api-auth';
import { getSupabaseServer } from '@/lib/supabase/server-client';
import { stockAlerts, shortAlertText, type StockAlert } from '@/lib/inventory/allocation';

/**
 * GET /api/inventory/allocations/alerts-cron (Vercel cron, CRON_SECRET)
 * Once a day: for every company with open allocations, write ONE in-app admin notification listing short
 * (back-ordered) lines with SKU and quantity, ledger drift, negative stock and stale allocations. In-app only:
 * nothing is emailed or sent to customers. Deduplicated per company per day.
 */
export async function GET(request: NextRequest) {
  const gate = assertCronSecret(request);
  if (!gate.ok) return gate.response;
  const supabase = getSupabaseServer();
  const { data, error } = await supabase.from('stock_allocations').select('profile_id').eq('status', 'open').limit(5000);
  if (error) return NextResponse.json({ ok: true, skipped: 'allocation not enabled' });
  const profiles = [...new Set(((data || []) as Array<{ profile_id: number }>).map((r) => Number(r.profile_id)))];
  const day = new Date().toISOString().slice(0, 10);
  const results: Array<Record<string, unknown>> = [];
  for (const profileId of profiles) {
    const alerts = await stockAlerts(profileId);
    if (!Array.isArray(alerts) || !alerts.length) continue;
    const { data: names } = await supabase.from('products').select('id, name').eq('profile_id', profileId);
    const nameOf = new Map(((names || []) as Array<{ id: number; name: string }>).map((p) => [Number(p.id), String(p.name)]));
    const body = summarise(alerts, (id) => (id == null ? 'product' : nameOf.get(id) || 'product ' + id));
    const { data: existing } = await supabase
      .from('notifications')
      .select('id')
      .eq('profile_id', profileId)
      .eq('type', 'stock_allocation_alert')
      .contains('metadata', { day })
      .limit(1);
    if ((existing || []).length) {
      results.push({ profileId, skipped: 'already sent today' });
      continue;
    }
    await supabase.from('notifications').insert({
      profile_id: profileId,
      type: 'stock_allocation_alert',
      title: 'Stock: ' + alerts.length + ' item(s) need attention',
      body,
      metadata: { day, counts: countBy(alerts) },
      read: false,
    });
    results.push({ profileId, alerts: alerts.length });
  }
  return NextResponse.json({ ok: true, results });
}

function countBy(alerts: StockAlert[]) {
  const out: Record<string, number> = {};
  for (const a of alerts) out[a.kind] = (out[a.kind] || 0) + 1;
  return out;
}

function summarise(alerts: StockAlert[], name: (id: number | null) => string): string {
  const parts: string[] = [];
  const shorts = alerts.filter((a) => a.kind === 'short');
  if (shorts.length) parts.push('Short: ' + shortAlertText(shorts.map((s) => ({ name: name(s.productId), qty: s.qty, ref: s.ref }))));
  const stale = alerts.filter((a) => a.kind === 'stale_allocation');
  if (stale.length) parts.push('Allocated but not shipped for ' + String(stale[0].detail.threshold_days ?? 14) + '+ days: ' + stale.map((s) => (s.ref || '') + ' ' + name(s.productId)).join('; '));
  const drift = alerts.filter((a) => a.kind.startsWith('drift') || a.kind === 'negative_on_hand');
  if (drift.length) parts.push('Ledger check failed (' + drift.length + '): ' + drift.map((d) => d.kind + ' ' + name(d.productId)).join('; '));
  return parts.join('\n');
}
