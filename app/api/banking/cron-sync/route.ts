import { NextRequest, NextResponse } from 'next/server';
import { getSupabaseServer } from '@/lib/supabase/server-client';
import {
  assertCronSecret,
  fail,
  type AuthFail,
  type AuthOk,
} from '@/lib/auth/api-auth';
import { matchesCronSecret } from '@/lib/auth/cron-secret';
import {
  AUTH_REQUIRED_CODE,
  AUTH_REQUIRED_ERROR,
} from '@/lib/auth/unauthorized-response';
import {
  banklinkConfig,
  fetchBankLinkTransactions,
  fetchFnbTransactions,
  fnbConfig,
  isFnbIntegrationCompany,
  ingestCanonicalTxns,
  startSyncRun,
  finishSyncRun,
  sandboxSamplesAllowed,
  sandboxTransactions,
  triggerBankLinkSync,
} from '@/lib/banking';

/**
 * GET/POST /api/banking/cron-sync
 *
 * Scheduled sync of all active bank_connections (Vercel Cron).
 * Auth: Authorization: Bearer $CRON_SECRET  (or x-cron-secret header),
 * checked with the shared assertCronSecret gate.
 *
 * Optional: ?companyId=123 to scope to one company.
 *
 * Cron auth via the shared gate (constant-time compare, normalized 401).
 * BANK_CRON_SECRET stays supported only as an alias when CRON_SECRET is unset,
 * compared in constant time, with the same normalized 401 body.
 */
function authorizeCron(request: NextRequest): AuthOk | AuthFail {
  const alias = (process.env.BANK_CRON_SECRET || '').trim();
  if (!process.env.CRON_SECRET && alias) {
    const auth = request.headers.get('authorization') || '';
    const header = (request.headers.get('x-cron-secret') || '').trim();
    const bearer = auth.replace(/^Bearer\s+/i, '').trim();
    const headerMatch = header.length > 0 && matchesCronSecret(header, alias);
    const bearerMatch = bearer.length > 0 && matchesCronSecret(bearer, alias);
    if (headerMatch || bearerMatch) {
      return { ok: true, userId: 'cron:system', verified: true, emails: [] };
    }
    return fail(401, AUTH_REQUIRED_ERROR, AUTH_REQUIRED_CODE);
  }
  return assertCronSecret(request);
}

async function runCron(request: NextRequest) {
  const gate = authorizeCron(request);
  if (!gate.ok) return gate.response;

  const scopedCompany = request.nextUrl.searchParams.get('companyId');
  const companyFilter =
    scopedCompany && Number.isFinite(Number(scopedCompany))
      ? Number(scopedCompany)
      : null;

  const supabase = getSupabaseServer();
  let q = supabase
    .from('bank_connections')
    .select('*')
    .eq('status', 'active')
    .order('last_sync_at', { ascending: true, nullsFirst: true })
    .limit(50);

  if (companyFilter) q = q.eq('profile_id', companyFilter);

  const { data: connections, error } = await q;
  if (error) {
    return NextResponse.json(
      {
        error: error.message,
        hint: 'Run supabase/migrations/20260711_bank_middleware.sql',
      },
      { status: 400 }
    );
  }

  const cfg = banklinkConfig();
  const results: Array<Record<string, unknown>> = [];

  for (const conn of connections || []) {
    const companyId = Number(conn.profile_id);
    const bankAccountId = Number(conn.bank_account_id);
    if (!Number.isFinite(companyId) || !Number.isFinite(bankAccountId)) {
      results.push({
        connectionId: conn.id,
        skipped: true,
        reason: 'missing company or bank account',
      });
      continue;
    }

    const externalAccountId = String(
      conn.external_account_id || conn.external_connection_id || ''
    );

    try {
      if (conn.provider === 'banklink' && cfg.mode === 'live' && externalAccountId) {
        await triggerBankLinkSync(externalAccountId);
      }

      // Sample data only for sandbox/demo connections. Live FNB connections
      // always call the real FNB provider, regardless of BankLink mode.
      const sampleFeed =
        conn.provider === 'sandbox' ||
        (cfg.mode === 'sandbox' && conn.provider !== 'fnb');
      if (sampleFeed && !sandboxSamplesAllowed()) {
        results.push({
          connectionId: conn.id,
          skipped: true,
          reason: 'sample bank feed is not loaded on production',
        });
        continue;
      }
      let txns = sampleFeed ? sandboxTransactions() : [];

      if (conn.provider === 'fnb') {
        let fnbError: string | null = null;
        if (!isFnbIntegrationCompany(companyId)) {
          fnbError = 'FNB Integration Channel is not available for this company';
        } else {
          const accountNumber = String(
            externalAccountId || fnbConfig().accountNumber || ''
          ).replace(/\s+/g, '');
          const pulled = await fetchFnbTransactions({ accountNumber });
          if (pulled.error && !pulled.txns.length) {
            fnbError = pulled.error;
          } else {
            txns = pulled.txns;
          }
        }
        if (fnbError) {
          const runId = await startSyncRun({
            companyId,
            connectionId: Number(conn.id),
            bankAccountId,
            provider: 'fnb',
            trigger: 'cron',
          });
          await finishSyncRun(runId, {
            fetched: 0,
            inserted: 0,
            duplicates: 0,
            errors: 1,
            error_message: fnbError,
            status: 'error',
          });
          await supabase
            .from('bank_connections')
            .update({
              last_error: fnbError,
              updated_at: new Date().toISOString(),
            })
            .eq('id', conn.id);
          results.push({ connectionId: conn.id, error: fnbError });
          continue;
        }
      }

      if (conn.provider === 'banklink' && cfg.mode === 'live' && externalAccountId) {
        const pulled = await fetchBankLinkTransactions({
          accountId: externalAccountId,
        });
        if (pulled.error && !pulled.txns.length) {
          results.push({
            connectionId: conn.id,
            error: pulled.error,
          });
          await supabase
            .from('bank_connections')
            .update({
              last_error: pulled.error,
              updated_at: new Date().toISOString(),
            })
            .eq('id', conn.id);
          continue;
        }
        txns = pulled.txns;
      }

      if (!txns.length) {
        results.push({
          connectionId: conn.id,
          skipped: true,
          reason: 'no transactions returned',
        });
        continue;
      }

      const runId = await startSyncRun({
        companyId,
        connectionId: Number(conn.id),
        bankAccountId,
        provider: String(conn.provider || 'banklink'),
        trigger: 'cron',
      });

      const ingest = await ingestCanonicalTxns({
        companyId,
        bankAccountId,
        txns,
        connectionId: Number(conn.id),
        syncRunId: runId,
        currency: String(conn.currency || 'ZAR'),
        autoMatch: true,
        autoMatchMinConfidence: 90,
      });

      await finishSyncRun(runId, ingest);

      await supabase
        .from('bank_connections')
        .update({
          last_sync_at: new Date().toISOString(),
          last_error: ingest.error_message || null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', conn.id);

      results.push({
        connectionId: conn.id,
        companyId,
        inserted: ingest.inserted,
        duplicates: ingest.duplicates,
        auto_matched: ingest.auto_matched || 0,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'sync failed';
      results.push({ connectionId: conn.id, error: msg });
      await supabase
        .from('bank_connections')
        .update({
          last_error: msg,
          updated_at: new Date().toISOString(),
        })
        .eq('id', conn.id);
    }
  }

  return NextResponse.json({
    success: true,
    mode: cfg.mode,
    connections: (connections || []).length,
    results,
  });
}

export async function GET(request: NextRequest) {
  return runCron(request);
}

export async function POST(request: NextRequest) {
  return runCron(request);
}
