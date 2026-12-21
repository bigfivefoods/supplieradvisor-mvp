/**
 * Brief 130 — remaining cron/ops secret gates and invoice feedback token fallback.
 * Run: npx --yes tsx lib/auth/brief130-secret-gates.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NextRequest } from 'next/server';
import { GET as cronGet, POST as cronPost } from '../../app/api/banking/cron-sync/route';
import { GET as applePayGet } from '../../app/api/system/apple-pay-domain-status/route';
import { requireReferralOps } from '../billing/referral-controls';
import { POST as storefrontSeedPost } from '../../app/api/storefront/seed/route';
import { timingSafeSecretEqual } from './secret-compare';
import {
  buildInvoiceFeedbackToken,
  parseInvoiceFeedbackToken,
} from '../customers/invoice-feedback-token';

type Env = Record<string, string | undefined>;
const ENV_KEYS = [
  'CRON_SECRET',
  'BANK_CRON_SECRET',
  'CUSTOMER_INVITE_EXPIRE_SECRET',
  'REFERRAL_OPS_SECRET',
  'PLATFORM_OPS_SECRET',
  'INVOICE_FEEDBACK_SECRET',
  'DOC_SHARE_SECRET',
  'PAYSTACK_SECRET_KEY',
  'NODE_ENV',
  'VERCEL_ENV',
  'STOREFRONT_SEED_SECRET',
  'STOREFRONT_SEED_OPEN',
  'SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
];

function snapshotEnv(): Env {
  const snap: Env = {};
  for (const k of ENV_KEYS) snap[k] = process.env[k];
  return snap;
}

function setEnv(values: Env) {
  for (const k of ENV_KEYS) {
    const v = k in values ? values[k] : undefined;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function restoreEnv(snap: Env) {
  for (const k of ENV_KEYS) {
    if (snap[k] === undefined) delete process.env[k];
    else process.env[k] = snap[k];
  }
}

const NORMALIZED_401 = {
  error: 'Authentication required. Send Authorization: Bearer <Privy access token>.',
  code: 'UNAUTHORIZED',
};

async function main() {
  const original = snapshotEnv();
  try {
    // 1. banking cron-sync
    setEnv({
      CRON_SECRET: 'brief130-cron-secret',
      NODE_ENV: 'development',
      VERCEL_ENV: 'development',
    });
    const cases: Array<{ name: string; url: string; headers?: Record<string, string> }> = [
      { name: 'no auth', url: 'http://localhost/api/banking/cron-sync' },
      {
        name: 'wrong bearer',
        url: 'http://localhost/api/banking/cron-sync',
        headers: { authorization: 'Bearer wrong-secret-value' },
      },
      {
        name: 'wrong x-cron-secret',
        url: 'http://localhost/api/banking/cron-sync',
        headers: { 'x-cron-secret': 'wrong' },
      },
      { name: 'dev=1 bypass removed', url: 'http://localhost/api/banking/cron-sync?dev=1' },
    ];
    for (const method of ['GET', 'POST'] as const) {
      const handler = method === 'GET' ? cronGet : cronPost;
      for (const c of cases) {
        const res = await handler(new NextRequest(c.url, { method, headers: c.headers }));
        const text = await res.text();
        assert.equal(res.status, 401, method + ' ' + c.name);
        assert.deepEqual(JSON.parse(text), NORMALIZED_401, method + ' ' + c.name);
        assert.ok(!text.includes('CRON_SECRET'), method + ' ' + c.name + ' leaks CRON_SECRET');
        assert.ok(!text.includes('AUTH_REQUIRED'), method + ' ' + c.name + ' leaks AUTH_REQUIRED');
      }
    }
    const cronSource = readFileSync('app/api/banking/cron-sync/route.ts', 'utf8');
    assert.match(cronSource, /assertCronSecret\(request\)/);
    assert.doesNotMatch(cronSource, /devOk/);
    assert.doesNotMatch(cronSource, /===\s*cronSecret|cronSecret\s*===/);

    // BANK_CRON_SECRET alias: only when CRON_SECRET unset, constant-time, same 401 body.
    setEnv({
      BANK_CRON_SECRET: 'brief130-bank-alias',
      NODE_ENV: 'development',
    });
    let aliasPassedAuth = false;
    try {
      const aliasOk = await cronGet(
        new NextRequest('http://localhost/api/banking/cron-sync', {
          headers: { authorization: 'Bearer brief130-bank-alias' },
        })
      );
      aliasPassedAuth = aliasOk.status !== 401 && aliasOk.status !== 503;
    } catch (e) {
      // Past the auth gate the handler reaches Supabase, which is not configured here.
      aliasPassedAuth = /SUPABASE/.test(String(e));
    }
    assert.ok(aliasPassedAuth, 'BANK_CRON_SECRET alias accepted when CRON_SECRET unset');

    const aliasBad = await cronGet(
      new NextRequest('http://localhost/api/banking/cron-sync?dev=1', {
        headers: { 'x-cron-secret': 'brief130-bank-alia' },
      })
    );
    assert.equal(aliasBad.status, 401);
    assert.deepEqual(await aliasBad.json(), NORMALIZED_401);

    // 2. apple-pay-domain-status ?register=1
    setEnv({
      CRON_SECRET: 'brief130-ops-secret',
      NODE_ENV: 'production',
      VERCEL_ENV: 'production',
    });
    const appleNoAuth = await applePayGet(
      new NextRequest('http://localhost/api/system/apple-pay-domain-status?register=1')
    );
    assert.equal(appleNoAuth.status, 200);
    const appleNoAuthBody = await appleNoAuth.json();
    assert.equal(appleNoAuthBody.opsOk, false);
    assert.deepEqual(appleNoAuthBody.paystack.registerResults, [{ error: 'Unauthorized' }]);
    const appleNoAuthText = JSON.stringify(appleNoAuthBody.paystack.registerResults);
    assert.ok(!appleNoAuthText.includes('CRON_SECRET'));
    assert.ok(!appleNoAuthText.includes('x-cron-secret'));

    const appleWrong = await applePayGet(
      new NextRequest('http://localhost/api/system/apple-pay-domain-status?register=1', {
        headers: { authorization: 'Bearer brief130-ops-secre' },
      })
    );
    const appleWrongBody = await appleWrong.json();
    assert.equal(appleWrongBody.opsOk, false);
    assert.deepEqual(appleWrongBody.paystack.registerResults, [{ error: 'Unauthorized' }]);

    for (const headers of [
      { authorization: 'Bearer brief130-ops-secret' },
      { 'x-cron-secret': 'brief130-ops-secret' },
    ]) {
      const ok = await applePayGet(
        new NextRequest('http://localhost/api/system/apple-pay-domain-status?register=1', {
          headers,
        })
      );
      const body = await ok.json();
      assert.equal(body.opsOk, true, 'valid ops secret accepted');
      // PAYSTACK_SECRET_KEY is unset in this test, so registration is not attempted.
      assert.deepEqual(body.paystack.registerResults, [
        { error: 'PAYSTACK_SECRET_KEY not configured' },
      ]);
    }

    // 3. requireReferralOps
    setEnv({
      REFERRAL_OPS_SECRET: 'brief130-referral-ops',
      NODE_ENV: 'production',
      VERCEL_ENV: 'production',
    });
    const refOk = await requireReferralOps(
      new NextRequest('http://localhost/api/business/referrals/ops', {
        headers: { 'x-referral-ops-secret': 'brief130-referral-ops' },
      })
    );
    assert.equal(refOk.ok, true);
    if (refOk.ok) assert.equal(refOk.via, 'secret');
    const refOkBearer = await requireReferralOps(
      new NextRequest('http://localhost/api/business/referrals/ops', {
        headers: { authorization: 'Bearer brief130-referral-ops' },
      })
    );
    assert.equal(refOkBearer.ok, true);

    for (const bad of ['brief130-referral-op', 'brief130-referral-ops-longer', 'x']) {
      const res = await requireReferralOps(
        new NextRequest('http://localhost/api/business/referrals/ops', {
          headers: { 'x-referral-ops-secret': bad },
        })
      );
      assert.equal(res.ok, false, 'rejects ' + bad);
    }
    const refNone = await requireReferralOps(
      new NextRequest('http://localhost/api/business/referrals/ops')
    );
    assert.equal(refNone.ok, false);

    assert.equal(timingSafeSecretEqual('abc', 'abc'), true);
    assert.equal(timingSafeSecretEqual('abc', 'abcd'), false);
    assert.equal(timingSafeSecretEqual('', ''), false);
    assert.equal(timingSafeSecretEqual(null, 'abc'), false);
    const compareSource = readFileSync('lib/auth/secret-compare.ts', 'utf8');
    assert.match(compareSource, /timingSafeEqual/);
    for (const f of [
      'lib/billing/referral-controls.ts',
      'app/api/system/apple-pay-domain-status/route.ts',
    ]) {
      const src = readFileSync(f, 'utf8');
      assert.doesNotMatch(src, /===\s*opsSecret|opsSecret\s*===/, f);
    }

    // 5. storefront seed secret
    setEnv({
      STOREFRONT_SEED_SECRET: 'brief130-storefront-seed',
      NODE_ENV: 'production',
      VERCEL_ENV: 'production',
    });
    const seedReq = (headers?: Record<string, string>) =>
      new NextRequest('http://localhost/api/storefront/seed', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(headers || {}) },
        body: JSON.stringify({}),
      });
    for (const bad of [
      undefined,
      'brief130-storefront-see',
      'brief130-storefront-seed-longer',
      'wrong',
    ]) {
      const res = await storefrontSeedPost(
        seedReq(bad === undefined ? undefined : { 'x-storefront-seed-secret': bad })
      );
      assert.equal(res.status, 401, 'storefront seed rejects ' + String(bad));
    }
    // Supabase env is unset here, so a request that passes auth stops at the
    // missing-config error (500) and can never write anything.
    const seedOk = await storefrontSeedPost(
      seedReq({ 'x-storefront-seed-secret': 'brief130-storefront-seed' })
    );
    assert.notEqual(seedOk.status, 401, 'storefront seed accepts valid secret');
    assert.match(await seedOk.text(), /SUPABASE/);
    const seedSource = readFileSync('app/api/storefront/seed/route.ts', 'utf8');
    assert.doesNotMatch(seedSource, /header === secret/);
    assert.match(seedSource, /timingSafeSecretEqual\(header, secret\)/);

    // 4. invoice feedback token fails closed in production
    const build = () =>
      buildInvoiceFeedbackToken({ companyId: 102, invoiceId: 9, invoiceNumber: 'M1WD' });

    setEnv({ NODE_ENV: 'production' });
    assert.throws(build, /required in production/);
    setEnv({ VERCEL_ENV: 'production', NODE_ENV: 'development' });
    assert.throws(build, /required in production/);
    setEnv({ NODE_ENV: 'production' });
    assert.equal(parseInvoiceFeedbackToken('i1.abc.def'), null);

    setEnv({ NODE_ENV: 'production', CRON_SECRET: 'brief130-cron-secret' });
    const withCron = build();
    assert.match(withCron, /^i1\./);
    assert.equal(parseInvoiceFeedbackToken(withCron)?.invoiceId, 9);

    setEnv({ VERCEL_ENV: 'production', INVOICE_FEEDBACK_SECRET: 'brief130-feedback' });
    const withFeedback = build();
    assert.match(withFeedback, /^i1\./);
    assert.equal(parseInvoiceFeedbackToken(withFeedback)?.companyId, 102);

    setEnv({ NODE_ENV: 'development', VERCEL_ENV: 'development' });
    const devToken = build();
    assert.match(devToken, /^i1\./);
    assert.equal(parseInvoiceFeedbackToken(devToken)?.invoiceNumber, 'M1WD');

    console.log('brief130-secret-gates.test.ts ok');
  } finally {
    restoreEnv(original);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
