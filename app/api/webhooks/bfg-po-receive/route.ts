import { NextRequest, NextResponse } from 'next/server';
import { processPoReceiveRequest } from '@/lib/bfg-po-receive/process';
import { receivePurchaseOrderToInventory } from '@/lib/procurement/receive-from-po';
import { closePoShort } from '@/lib/procurement/po-receipts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/webhooks/bfg-po-receive
 *
 * Goods received (or close short) on a SupplierAdvisor® purchase order from
 * the bigfivegroup.africa leadership portal. OFF unless
 * BFG_PO_RECEIVE_ENABLED=true. The path contains "webhook", so the middleware
 * passes it without a user session: the HMAC (verifyBfgSyncSignature, own
 * prefix) is the only gate, checked before the replay window and parsing.
 */
export async function POST(request: NextRequest) {
  const rawBody = await request.text();
  const res = await processPoReceiveRequest(
    {
      rawBody,
      headers: {
        timestamp: request.headers.get('x-bfg-timestamp'),
        signature: request.headers.get('x-bfg-signature'),
        idempotencyKey: request.headers.get('x-bfg-idempotency-key'),
        contentLength: request.headers.get('content-length'),
      },
    },
    { receive: receivePurchaseOrderToInventory, closeShort: closePoShort }
  );
  return NextResponse.json(res.body, { status: res.status, headers: { 'Cache-Control': 'no-store' } });
}
