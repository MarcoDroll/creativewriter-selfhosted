/**
 * Deno tests for the hosted-instance gate around `persistSelfHostedLicenseValidation`
 * inside `validateJwtAndGetSubscription` (#194).
 *
 * Run locally with:
 *   deno test --node-modules-dir=none --allow-env --allow-net supabase/functions/_shared/_tests_/license-persist-gate.test.ts
 *
 * The line under test (stripe-helpers.ts, the license branch):
 *
 *   if (!(await isHosted())) {
 *     await persistSelfHostedLicenseValidation(userId, licenseResult.tier, licenseResult.expiresAt);
 *   }
 *
 * A valid license needs a JWT signed with the production Ed25519 key, which is not in this
 * repo, and `isGenuineHostedInstance()` always probes against the real public key. So these
 * tests generate their own keypair, sign a license with it, and drive the function through
 * its test-only `seams` parameter (`licensePublicKeyPem`, `isGenuineHostedInstance`). No
 * production caller passes `seams`; the "defaults" section pins that they still verify
 * against the real key.
 *
 * Persistence is observed on the wire: `supabase-js` reads `fetch` off `globalThis` per
 * call, so a stubbed fetch records the `cw_license_validations` upsert (or its absence).
 */

import { assert, assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { exportJWK, exportSPKI, generateKeyPair, SignJWT } from 'npm:jose@6';

const JWT_SECRET = 'license-persist-gate-test-secret-min-32-chars';
const ISSUER = 'https://test.example.com/auth/v1';
const SUPABASE_URL = 'https://test.example.com';
const USER_ID = '00000000-0000-4000-8000-000000000194';
const USER_EMAIL = 'licensed@example.com';

const { validateJwtAndGetSubscription, resetHostedInstanceCacheForTests } = await import('../stripe-helpers.ts');
const { validateLicenseKey } = await import('../license.ts');

// A throwaway keypair standing in for the license signing key. Never leaves this process.
const testKeys = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
const TEST_PUBLIC_PEM = await exportSPKI(testKeys.publicKey);
const LICENSE_EXP = Math.floor(Date.now() / 1000) + 3600;

const TEST_LICENSE = await new SignJWT({ tier: 'premium', email: USER_EMAIL })
  .setProtectedHeader({ alg: 'EdDSA' })
  .setIssuer('creativewriter')
  .setSubject('license')
  .setAudience('creativewriter-selfhosted')
  .setIssuedAt()
  .setExpirationTime(LICENSE_EXP)
  .sign(testKeys.privateKey);

async function makeUserJwt(): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(JWT_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return await new SignJWT({ email: USER_EMAIL })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(ISSUER)
    .setSubject(USER_ID)
    .setAudience('authenticated')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(key);
}

async function licensedRequest(): Promise<Request> {
  return new Request(`${SUPABASE_URL}/stripe/verify`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${await makeUserJwt()}`, 'X-License-Key': TEST_LICENSE },
  });
}

const ENV_KEYS = [
  'SELF_HOSTED', 'JWT_SECRET', 'SUPABASE_URL', 'SUPABASE_PUBLIC_URL', 'SUPABASE_SERVICE_ROLE_KEY',
  'LICENSE_KEY', 'LICENSE_SIGNING_KEY', 'STRIPE_API_KEY', 'STRIPE_TRIAL_DAYS',
];

/**
 * Sets the env for offline HS256 auth (SELF_HOSTED + JWT_SECRET only pick the auth mode —
 * they do not drive any trust decision) and records every fetch, then restores both and
 * the memoized hosted-instance caches so no other test file inherits this state.
 */
async function withStubs(
  fn: (calls: { url: string; init?: RequestInit }[]) => Promise<void>,
  env: Record<string, string> = {},
): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) saved.set(key, Deno.env.get(key));
  for (const key of ENV_KEYS) Deno.env.delete(key);
  Deno.env.set('SELF_HOSTED', 'true');
  Deno.env.set('JWT_SECRET', JWT_SECRET);
  Deno.env.set('SUPABASE_URL', SUPABASE_URL);
  Deno.env.set('SUPABASE_PUBLIC_URL', SUPABASE_URL);
  Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-key');
  for (const [key, value] of Object.entries(env)) Deno.env.set(key, value);
  resetHostedInstanceCacheForTests();

  const calls: { url: string; init?: RequestInit }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : input.toString();
    calls.push({ url, init });
    // The app-trial lookup (auth admin getUserById) gets a user created just now; every
    // other request (the cw_license_validations upsert) gets an empty row.
    const body = url.includes('/auth/v1/admin/users/')
      ? { id: USER_ID, email: USER_EMAIL, created_at: new Date().toISOString() }
      : [{}];
    return Promise.resolve(
      new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
  };

  try {
    await fn(calls);
  } finally {
    globalThis.fetch = realFetch;
    for (const [key, value] of saved) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
    resetHostedInstanceCacheForTests();
  }
}

function persistCalls(calls: { url: string; init?: RequestInit }[]) {
  return calls.filter(c => c.url.includes('/rest/v1/cw_license_validations'));
}

function assertLicensedPremium(result: Awaited<ReturnType<typeof validateJwtAndGetSubscription>>): void {
  if (result instanceof Response) throw new Error(`Expected JwtValidationResult, got Response ${result.status}`);
  assertEquals(result.valid, true);
  assertEquals(result.tier, 'premium');
  assertEquals(result.userId, USER_ID);
  assertEquals(result.customerId, `license:${USER_ID}`);
  assertEquals(result.subData?.currentPeriodEnd, LICENSE_EXP);
}

// --- The gate, in context: a valid license, and each answer of isGenuineHostedInstance() ---

Deno.test('self-hosted runtime + valid license → the license validation is persisted, once', async () => {
  await withStubs(async calls => {
    let hostedChecks = 0;
    const result = await validateJwtAndGetSubscription(await licensedRequest(), {}, {
      licensePublicKeyPem: TEST_PUBLIC_PEM,
      isGenuineHostedInstance: () => { hostedChecks++; return Promise.resolve(false); },
    });

    assertLicensedPremium(result);
    assertEquals(hostedChecks, 1);
    // Every request, not only the table's: a stray auth or trial lookup would show up here.
    assertEquals(calls.length, 1);
    const persisted = persistCalls(calls);
    assertEquals(persisted.length, 1);
    assert(persisted[0].url.includes('on_conflict=user_id'));
    const body = JSON.parse(persisted[0].init!.body as string);
    assertEquals(body.user_id, USER_ID);
    assertEquals(body.tier, 'premium');
    assertEquals(body.expires_at, new Date(LICENSE_EXP * 1000).toISOString());
  });
});

Deno.test('genuine hosted runtime + valid license → nothing is persisted', async () => {
  // The leaked-license case persistSelfHostedLicenseValidation's doc comment guards against:
  // the response still says premium for this one request, but no row the cw_current_tier()
  // trigger trusts may be written on the real hosted database.
  await withStubs(async calls => {
    let hostedChecks = 0;
    const result = await validateJwtAndGetSubscription(await licensedRequest(), {}, {
      licensePublicKeyPem: TEST_PUBLIC_PEM,
      isGenuineHostedInstance: () => { hostedChecks++; return Promise.resolve(true); },
    });

    assertLicensedPremium(result);
    assertEquals(hostedChecks, 1);
    assertEquals(calls.length, 0);
  });
});

// --- The same seam answers the hosted-trust gate when there is no valid license ---

function unlicensedRequest(jwt: string): Request {
  return new Request(`${SUPABASE_URL}/stripe/verify`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${jwt}` },
  });
}

Deno.test('no license, isGenuineHostedInstance seam false → the hosted-trust gate stays closed', async () => {
  await withStubs(async calls => {
    const result = await validateJwtAndGetSubscription(unlicensedRequest(await makeUserJwt()), {}, {
      isGenuineHostedInstance: () => Promise.resolve(false),
    });
    if (result instanceof Response) throw new Error(`Expected JwtValidationResult, got Response ${result.status}`);
    assertEquals(result.tier, 'none');
    assertEquals(result.subData, undefined);
    assertEquals(calls.length, 0);
  }, { STRIPE_TRIAL_DAYS: '7' });
});

Deno.test('no license, isGenuineHostedInstance seam true → the hosted path runs (app trial)', async () => {
  // No STRIPE_API_KEY on a SELF_HOSTED auth setup → getStripe() is null → the app-trial
  // lookup, which the stub answers with a user created now. Reaching it proves the seam
  // also decides the hosted-trust gate, not only the persistence gate.
  await withStubs(async calls => {
    const result = await validateJwtAndGetSubscription(unlicensedRequest(await makeUserJwt()), {}, {
      isGenuineHostedInstance: () => Promise.resolve(true),
    });
    if (result instanceof Response) throw new Error(`Expected JwtValidationResult, got Response ${result.status}`);
    assertEquals(result.subData?.status, 'app_trial');
    assertEquals(calls.length, 1);
    assert(calls[0].url.includes(`/auth/v1/admin/users/${USER_ID}`));
  }, { STRIPE_TRIAL_DAYS: '7' });
});

// --- The defaults are today's behaviour: production passes no seams ---

Deno.test('no seams → the license is verified against the real public key (a test-signed one is refused)', async () => {
  await withStubs(async calls => {
    const result = await validateJwtAndGetSubscription(await licensedRequest(), {});
    if (result instanceof Response) throw new Error(`Expected JwtValidationResult, got Response ${result.status}`);
    // Refused license → falls through to the hosted-trust gate, which (no signing key) is closed.
    assertEquals(result.valid, false);
    assertEquals(result.tier, 'none');
    assertEquals(result.subData, undefined);
    assertEquals(calls.length, 0);
  });
});

Deno.test('licensePublicKeyPem never reaches the hosted probe: holding the test key is still not hosted', async () => {
  // LICENSE_SIGNING_KEY holds the private half of the injected license key. If the injected
  // PEM leaked into isGenuineHostedInstance(), this runtime would read as hosted and skip the
  // write. The default probe must still check against the real embedded public key.
  const privateJwk = await exportJWK(testKeys.privateKey);
  await withStubs(async calls => {
    const result = await validateJwtAndGetSubscription(await licensedRequest(), {}, {
      licensePublicKeyPem: TEST_PUBLIC_PEM,
    });

    assertLicensedPremium(result);
    assertEquals(calls.length, 1);
    assertEquals(persistCalls(calls).length, 1);
  }, { LICENSE_SIGNING_KEY: JSON.stringify(privateJwk) });
});

// --- validateLicenseKey's own parameter ---

Deno.test('validateLicenseKey: the injected public key verifies the test license', async () => {
  const result = await validateLicenseKey(TEST_LICENSE, TEST_PUBLIC_PEM);
  assertEquals(result, { valid: true, tier: 'premium', email: USER_EMAIL, expiresAt: LICENSE_EXP });
});

Deno.test('validateLicenseKey: by default the real public key refuses the test license', async () => {
  assertEquals(await validateLicenseKey(TEST_LICENSE), { valid: false, tier: 'none' });
});

Deno.test('validateLicenseKey: a malformed injected key fails closed', async () => {
  assertEquals(await validateLicenseKey(TEST_LICENSE, 'not a pem'), { valid: false, tier: 'none' });
});

function signTestLicense(subject: string, expiresAt: number): Promise<string> {
  return new SignJWT({ tier: 'premium', email: USER_EMAIL })
    .setProtectedHeader({ alg: 'EdDSA' })
    .setIssuer('creativewriter')
    .setSubject(subject)
    .setAudience('creativewriter-selfhosted')
    .setExpirationTime(expiresAt)
    .sign(testKeys.privateKey);
}

Deno.test('validateLicenseKey: an expired license signed by the injected key is refused', async () => {
  const expired = await signTestLicense('license', Math.floor(Date.now() / 1000) - 60);
  assertEquals(await validateLicenseKey(expired, TEST_PUBLIC_PEM), { valid: false, tier: 'none' });
});

Deno.test('validateLicenseKey: a hosted-probe token (subject license-probe) is not a license', async () => {
  const probe = await signTestLicense('license-probe', LICENSE_EXP);
  assertEquals(await validateLicenseKey(probe, TEST_PUBLIC_PEM), { valid: false, tier: 'none' });
});
