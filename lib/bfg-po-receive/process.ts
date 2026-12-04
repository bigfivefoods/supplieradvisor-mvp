/**
 * Signed server-to-server goods receipt for the bigfivegroup.africa
 * leadership portal PO desk: POST /api/webhooks/bfg-po-receive.
 *
 * Same signing scheme as the shop sync (lib/bfg-shop-sync/signature.ts) with
 * its own prefix so a shop-sync request cannot be replayed here:
 *
 *   signed_string = "bfg-po-receive.v1." + X-BFG-Timestamp + "." + RAW_BODY
 *   X-BFG-Signature = "v1=" + hex(HMAC_SHA256(BFG_SYNC_SIGNING_SECRET, signed_string))
 *
 * Env (documented only; nothing is added on Vercel by this change):
 *   BFG_PO_RECEIVE_ENABLED   "true" to switch the route on (default OFF → 503)
 *   BFG_SYNC_SIGNING_SECRET  shared HMAC secret (reused from the shop sync)
 *   BFG_SYNC_PROFILE_ID      must be 102 (Big Five Foods), as for the shop sync
 *
 * The receipt runs through receivePurchaseOrderToInventory → receivePoGoods →
 * bfg_receive_po + postPoReceiptBooks: exactly the logic behind the
 * SupplierAdvisor® PO desk receive screen. Values are never logged.
 */
import { ALLOWED_PROFILE_ID, MAX_BODY_BYTES, TIMESTAMP_WINDOW_SECONDS } from '@/lib/bfg-shop-sync/config';
import { timestampInWindow, verifyBfgSyncSignature } from '@/lib/bfg-shop-sync/signature';
import { parseReceiptLinesBody, type ReceiptLineInput } from '@/lib/procurement/po-receipts';
import type { ReceiveFromPoResult } from '@/lib/procurement/receive-from-po';

export const PO_RECEIVE_SIGNING_PREFIX = 'bfg-po-receive.v1.';
export const PO_RECEIVE_SOURCE = 'bfg_portal';

type Env = Record<string, string | undefined>;

export type PoReceiveConfig =
  | { state: 'disabled' }
  | { state: 'misconfigured' }
  | { state: 'ok'; secret: string; profileId: number };

export function readPoReceiveConfig(env: Env = process.env): PoReceiveConfig {
  if (String(env.BFG_PO_RECEIVE_ENABLED || '').trim().toLowerCase() !== 'true') return { state: 'disabled' };
  const secret = String(env.BFG_SYNC_SIGNING_SECRET || '').trim();
  if (!secret) return { state: 'misconfigured' };
  const profileRaw = String(env.BFG_SYNC_PROFILE_ID || '').trim();
  if (!/^\d+$/.test(profileRaw) || Number(profileRaw) !== ALLOWED_PROFILE_ID) return { state: 'misconfigured' };
  return { state: 'ok', secret, profileId: ALLOWED_PROFILE_ID };
}

export type PoReceiveRequest = {
  rawBody: string;
  headers: {
    timestamp: string | null;
    signature: string | null;
    idempotencyKey: string | null;
    contentLength: string | null;
  };
};

export type PoReceiveResponse = { status: number; body: Record<string, unknown> };

export type PoReceiveDeps = {
  env?: Env;
  config?: PoReceiveConfig;
  nowMs?: () => number;
  receive: (opts: {
    companyId: number;
    poId: number;
    warehouseId: number | null;
    lines: ReceiptLineInput[];
    receiptRef: string;
    receivedAt: string | null;
    notes: string | null;
    idempotencyKey: string;
    actor: string;
    source: string;
    dryRun: boolean;
    createMissingProducts: boolean;
  }) => Promise<ReceiveFromPoResult>;
  closeShort: (opts: { companyId: number; poId: number; actor: string; reason: string }) => Promise<
    | { ok: true; idempotent_replay: boolean; po_status: string; short_by_line: unknown }
    | { ok: false; error: string; status?: number; code?: string; detail?: unknown }
  >;
};

function err(status: number, code: string, message: string, extra: Record<string, unknown> = {}): PoReceiveResponse {
  return { status, body: { ok: false, error: { code, message }, ...extra } };
}

// 8-200 chars of letters, digits, '.', '_', '-' and ':' (checked per ':'
// segment so no bracketed class with a colon appears in source for Tailwind's scanner).
function validKey(key: string): boolean {
  return key.length >= 8 && key.length <= 200 && key.split(':').every((part) => /^[\w.-]*$/.test(part));
}

export async function processPoReceiveRequest(req: PoReceiveRequest, deps: PoReceiveDeps): Promise<PoReceiveResponse> {
  const config = deps.config ?? readPoReceiveConfig(deps.env ?? process.env);
  if (config.state !== 'ok') return err(503, 'unavailable', 'The goods-received endpoint is not available.');

  const declared = Number(req.headers.contentLength);
  if ((Number.isFinite(declared) && declared > MAX_BODY_BYTES) || Buffer.byteLength(req.rawBody, 'utf8') > MAX_BODY_BYTES) {
    return err(413, 'bad_request', 'Body is larger than 256 KB.');
  }
  // Signature first (constant time), then the replay window, then parse.
  if (
    !verifyBfgSyncSignature({
      secret: config.secret,
      timestamp: req.headers.timestamp,
      signature: req.headers.signature,
      rawBody: req.rawBody,
      prefix: PO_RECEIVE_SIGNING_PREFIX,
    })
  ) {
    return err(401, 'bad_signature', 'Signature check failed.');
  }
  const now = deps.nowMs ? deps.nowMs() : Date.now();
  if (!timestampInWindow(String(req.headers.timestamp), now, TIMESTAMP_WINDOW_SECONDS)) {
    return err(401, 'stale_timestamp', 'Timestamp is outside the allowed window.');
  }
  const key = String(req.headers.idempotencyKey || '').trim();
  if (!validKey(key)) return err(400, 'bad_request', 'X-BFG-Idempotency-Key is required (8-200 chars, A-Z a-z 0-9 . _ : -).');

  let json: Record<string, unknown>;
  try {
    const parsed = JSON.parse(req.rawBody);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    json = parsed as Record<string, unknown>;
  } catch {
    return err(400, 'bad_request', 'Body is not a JSON object.');
  }
  if (Number(json.profile_id) !== config.profileId) return err(403, 'profile_not_allowed', 'profile_id is not allowed.');
  const poId = Number(json.po_id);
  if (!Number.isInteger(poId) || poId <= 0) return err(400, 'bad_request', 'po_id is required.');
  const receivedBy = String(json.received_by || '').trim().slice(0, 120);
  if (!receivedBy) return err(400, 'bad_request', 'received_by is required.');
  const actor = `portal:${receivedBy}`;
  const action = String(json.action || 'receive').trim().toLowerCase();

  if (action === 'close_short') {
    const reason = String(json.reason || '').trim();
    if (!reason) return err(400, 'bad_request', 'reason is required to close short.');
    if (json.dry_run === true) return err(400, 'bad_request', 'dry_run is not supported for close_short.');
    const closed = await deps.closeShort({ companyId: config.profileId, poId, actor, reason });
    if (!closed.ok) return err(closed.status || 400, closed.code || 'error', closed.error, { detail: closed.detail ?? null });
    return {
      status: 200,
      body: {
        ok: true,
        action: 'close_short',
        idempotent_replay: closed.idempotent_replay,
        po_id: poId,
        po_status: closed.po_status,
        short_by_line: closed.short_by_line,
      },
    };
  }
  if (action !== 'receive') return err(400, 'bad_request', 'action must be receive or close_short.');

  const receiptRef = String(json.receipt_ref || '').trim();
  if (!receiptRef || receiptRef.length > 120) return err(400, 'bad_request', 'receipt_ref (GRN reference) is required.');
  const parsedLines = parseReceiptLinesBody(json.lines);
  if (parsedLines.error) return err(400, 'bad_request', parsedLines.error);
  if (!parsedLines.lines.length) return err(400, 'bad_request', 'lines are required.');
  const wh = json.warehouse_id != null ? Number(json.warehouse_id) : null;
  if (wh != null && !(Number.isInteger(wh) && wh > 0)) return err(400, 'bad_request', 'warehouse_id must be a positive integer.');

  const result = await deps.receive({
    companyId: config.profileId,
    poId,
    warehouseId: wh,
    lines: parsedLines.lines,
    receiptRef,
    receivedAt: json.received_at != null ? String(json.received_at) : null,
    notes: json.notes != null ? String(json.notes).slice(0, 2000) : null,
    idempotencyKey: `bfg-po-receive:${key}`,
    actor,
    source: PO_RECEIVE_SOURCE,
    dryRun: json.dry_run === true,
    // The portal names products on the PO; never create stub products from a webhook.
    createMissingProducts: false,
  });
  if (!result.ok) {
    return err(result.status && result.status >= 400 ? result.status : 400, result.code || 'receive_failed', result.error || 'Receive failed', {
      warnings: result.warnings,
    });
  }
  const r = result.receipt;
  return {
    status: 200,
    body: {
      ok: true,
      action: 'receive',
      idempotent_replay: r?.idempotent_replay ?? false,
      dry_run: r?.dry_run ?? false,
      receipt_id: r?.receipt_id ?? null,
      receipt_ref: r?.receipt_ref ?? receiptRef,
      po_id: poId,
      po_number: r?.po_number ?? null,
      po_status: r?.po_status ?? null,
      receipt_status: r?.receipt_status ?? null,
      warehouse_id: r?.warehouse_id ?? null,
      total_qty: r?.total_qty ?? 0,
      total_cost: r?.total_cost ?? 0,
      journal_timing: r?.journal_timing ?? null,
      journal_status: r?.journal_status ?? null,
      journal_entry_id: r?.books.journalId ?? null,
      lines: r?.lines ?? [],
      warnings: result.warnings,
    },
  };
}
