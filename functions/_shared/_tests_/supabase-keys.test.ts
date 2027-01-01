/**
 * Deno tests for which Supabase API key the functions use (#2869).
 *
 *   deno test --node-modules-dir=none --allow-env --allow-net supabase/functions/_shared/_tests_/supabase-keys.test.ts
 *
 * Two halves. The first picks a key out of an environment and is pure. The second reads what the two
 * clients put on the wire, for every way the functions use them, because a key that was picked and
 * then not sent would pass the first half. `supabase-js` reads `fetch` off `globalThis` per call.
 *
 * Each case imports its own copy of a module, by a query string: `getAdminClient` keeps one client per
 * module, and the log line is printed once per load. The specifiers are literals, because a computed one
 * would need `--allow-read`, which CI does not give.
 */

import { assert, assertEquals, assertThrows } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { describeSupabaseKeys, supabasePublishableKey, supabaseSecretKey } from '../supabase-keys.ts';
import { getUserClient } from '../supabase-user.ts';

const SECRET = 'sb_secret_for-tests';
const OTHER_SECRET = 'sb_secret_other-one';
const PUBLISHABLE = 'sb_publishable_for-tests';
const LEGACY_SERVICE = 'legacy.service_role.jwt';
const LEGACY_ANON = 'legacy.anon.jwt';

const env = (values: Record<string, string>) => (name: string): string | undefined => values[name];
const secretFrom = (keys: string | undefined) =>
  supabaseSecretKey(env({ SUPABASE_SERVICE_ROLE_KEY: LEGACY_SERVICE, ...(keys === undefined ? {} : { SUPABASE_SECRET_KEYS: keys }) }));

// --- which key ------------------------------------------------------------------------------------

Deno.test('the secret key named default is used, wherever it stands', () => {
  assertEquals(secretFrom(JSON.stringify({ billing: OTHER_SECRET, default: SECRET })), { value: SECRET, kind: 'secret', name: 'default' });
});

Deno.test('without a default, the first secret key is used, never the legacy one', () => {
  assertEquals(secretFrom(JSON.stringify({ functions: SECRET })), { value: SECRET, kind: 'secret', name: 'functions' });
  assertEquals(secretFrom(JSON.stringify({ functions: SECRET, billing: OTHER_SECRET })), { value: SECRET, kind: 'secret', name: 'functions' });
  assertEquals(secretFrom(JSON.stringify({ default: ' ', functions: SECRET })), { value: SECRET, kind: 'secret', name: 'functions' });
});

Deno.test('a missing, empty or malformed dictionary falls back to the service_role key', () => {
  const unusable = [
    undefined, '', '  ', '{}', '[]', 'null', '"sb_secret_bare"', '42', '{"default":', 'sb_secret_bare',
    '{"default":""}', '{"default":null}', '{"default":{"api_key":"sb_secret_nested"}}', '["sb_secret_listed"]',
  ];
  for (const keys of unusable) {
    assertEquals(secretFrom(keys), { value: LEGACY_SERVICE, kind: 'legacy', name: 'service_role' }, `for ${keys}`);
  }
});

Deno.test('a legacy key inside the dictionary is still reported as legacy', () => {
  assertEquals(secretFrom(JSON.stringify({ default: LEGACY_SERVICE }))?.kind, 'legacy');
});

Deno.test('the publishable key works the same way, with the anon key behind it', () => {
  assertEquals(
    supabasePublishableKey(env({ SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({ default: PUBLISHABLE }), SUPABASE_ANON_KEY: LEGACY_ANON })),
    { value: PUBLISHABLE, kind: 'publishable', name: 'default' },
  );
  assertEquals(
    supabasePublishableKey(env({ SUPABASE_PUBLISHABLE_KEYS: '{', SUPABASE_ANON_KEY: LEGACY_ANON })),
    { value: LEGACY_ANON, kind: 'legacy', name: 'anon' },
  );
});

Deno.test('with no key at all there is no answer', () => {
  assertEquals(supabaseSecretKey(env({})), null);
  assertEquals(supabasePublishableKey(env({ SUPABASE_ANON_KEY: '' })), null);
});

// --- the line in the log --------------------------------------------------------------------------

Deno.test('the description names the kind and the name of each key, and no value', () => {
  const both = describeSupabaseKeys(env({
    SUPABASE_FUNCTION_SLUG: 'stripe',
    SUPABASE_SECRET_KEYS: JSON.stringify({ default: SECRET }), SUPABASE_SERVICE_ROLE_KEY: LEGACY_SERVICE,
    SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({ web: PUBLISHABLE }), SUPABASE_ANON_KEY: LEGACY_ANON,
  }));
  assertEquals(both, '[SupabaseKeys] stripe: server key secret "default", public key publishable "web"');
  assertEquals(
    describeSupabaseKeys(env({ SUPABASE_SERVICE_ROLE_KEY: LEGACY_SERVICE, SUPABASE_ANON_KEY: LEGACY_ANON })),
    '[SupabaseKeys] server key legacy "service_role", public key legacy "anon"',
  );
  assertEquals(describeSupabaseKeys(env({})), '[SupabaseKeys] server key missing, public key missing');
});

/** Everything the module prints while it loads under `vars`. */
async function printedAtLoad(load: () => Promise<unknown>, vars: Record<string, string>): Promise<string[]> {
  const printed: string[] = [];
  const names = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const real = names.map(name => console[name]);
  for (const name of names) console[name] = (...args: unknown[]) => { printed.push(args.map(String).join(' ')); };
  try {
    await withEnv(vars, async () => { await load(); });
  } finally {
    names.forEach((name, i) => { console[name] = real[i]; });
  }
  return printed;
}

Deno.test('loading the module prints that one line, and a malformed dictionary prints nothing of itself', async () => {
  assertEquals(await printedAtLoad(() => import('../supabase-keys.ts?hosted'), { SB_EXECUTION_ID: 'x', SUPABASE_SECRET_KEYS: JSON.stringify({ default: SECRET }), SUPABASE_ANON_KEY: LEGACY_ANON }), [
    '[SupabaseKeys] server key secret "default", public key legacy "anon"',
  ]);
  const malformed = await printedAtLoad(() => import('../supabase-keys.ts?malformed'), { SB_REGION: 'x', SUPABASE_SECRET_KEYS: `{"default":"${SECRET}"`, SUPABASE_SERVICE_ROLE_KEY: LEGACY_SERVICE });
  assertEquals(malformed, ['[SupabaseKeys] server key legacy "service_role", public key missing']);
});

Deno.test('a self-hosted install prints nothing, and neither does a script that imports a helper', async () => {
  assertEquals(await printedAtLoad(() => import('../supabase-keys.ts?self-hosted'), { SELF_HOSTED: 'true', SB_EXECUTION_ID: 'x', SUPABASE_SERVICE_ROLE_KEY: LEGACY_SERVICE }), []);
  assertEquals(await printedAtLoad(() => import('../supabase-keys.ts?script'), { SUPABASE_SERVICE_ROLE_KEY: LEGACY_SERVICE }), []);
});

// --- on the wire ----------------------------------------------------------------------------------

const KEY_VARS = [
  'SUPABASE_URL', 'SUPABASE_SECRET_KEYS', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_PUBLISHABLE_KEYS', 'SUPABASE_ANON_KEY',
  'SUPABASE_FUNCTION_SLUG', 'SELF_HOSTED', 'SB_EXECUTION_ID', 'SB_REGION', 'DENO_DEPLOYMENT_ID',
];

/** Run `fn` with exactly these key variables set, and put the old ones back. */
async function withEnv(vars: Record<string, string>, fn: () => Promise<void>): Promise<void> {
  const saved = KEY_VARS.map(name => [name, Deno.env.get(name)] as const);
  for (const name of KEY_VARS) Deno.env.delete(name);
  for (const [name, value] of Object.entries(vars)) Deno.env.set(name, value);
  try {
    await fn();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) Deno.env.delete(name);
      else Deno.env.set(name, value);
    }
  }
}

interface Sent { route: string; apikey: string | null; authorization: string | null }

/** The key headers of every request `fn` makes. */
async function sentBy(fn: () => Promise<unknown>): Promise<Sent[]> {
  const sent: Sent[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const url = new URL(input instanceof Request ? input.url : String(input));
    sent.push({ route: `${init?.method ?? 'GET'} ${url.pathname}`, apikey: headers.get('apikey'), authorization: headers.get('Authorization') });
    return Promise.resolve(new Response('[]', { headers: { 'content-type': 'application/json' } }));
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = real;
  }
  return sent;
}

type AdminModule = typeof import('../supabase-admin.ts');

/** Every way the functions use the admin client: tables, RPCs, files (render-relay, delete-account), accounts. */
async function everyAdminUse({ getAdminClient }: AdminModule): Promise<Sent[]> {
  return await sentBy(async () => {
    const admin = getAdminClient();
    await admin.from('ai_usage').select('cost_usd');
    await admin.rpc('log_audit_event', {});
    await admin.storage.from('render-relay').upload('u/r/0.png', new Uint8Array([1]), { contentType: 'image/png' });
    await admin.storage.from('render-relay').list('u');
    await admin.storage.from('story-media').remove(['u/a.png']);
    await admin.auth.admin.getUserById('0b0e5f0e-8a8e-4f0c-9d55-2f6a1b7d3c11');
    await admin.auth.admin.deleteUser('0b0e5f0e-8a8e-4f0c-9d55-2f6a1b7d3c11');
  });
}

/** The routes those calls reach. A set: how many requests one call makes is supabase-js's own business. */
const ADMIN_ROUTES = new Set([
  'GET /rest/v1/ai_usage', 'POST /rest/v1/rpc/log_audit_event', 'POST /storage/v1/object/render-relay/u/r/0.png',
  'POST /storage/v1/object/list/render-relay', 'DELETE /storage/v1/object/story-media',
  'GET /auth/v1/admin/users/0b0e5f0e-8a8e-4f0c-9d55-2f6a1b7d3c11', 'DELETE /auth/v1/admin/users/0b0e5f0e-8a8e-4f0c-9d55-2f6a1b7d3c11',
]);

Deno.test('the admin client sends the secret key on every request, and the service_role key on none', async () => {
  await withEnv({
    SUPABASE_URL: 'http://keys.test:54321', SUPABASE_SECRET_KEYS: JSON.stringify({ default: SECRET }), SUPABASE_SERVICE_ROLE_KEY: LEGACY_SERVICE,
  }, async () => {
    const sent = await everyAdminUse(await import('../supabase-admin.ts?secret'));
    assertEquals(new Set(sent.map(request => request.route)), ADMIN_ROUTES);
    for (const { route, apikey, authorization } of sent) {
      assertEquals(apikey, SECRET, route);
      // supabase-js repeats the key as the bearer here; what must not appear is a second, different credential.
      assert(authorization === null || authorization === `Bearer ${SECRET}`, route);
    }
  });
});

Deno.test('an install with only the service_role key sends it as before, on both headers', async () => {
  await withEnv({ SUPABASE_URL: 'http://keys.test:54321', SUPABASE_SERVICE_ROLE_KEY: LEGACY_SERVICE, SELF_HOSTED: 'true' }, async () => {
    const sent = await everyAdminUse(await import('../supabase-admin.ts?legacy'));
    assertEquals(new Set(sent.map(request => request.route)), ADMIN_ROUTES);
    for (const { route, apikey, authorization } of sent) {
      assertEquals({ route, apikey, authorization }, { route, apikey: LEGACY_SERVICE, authorization: `Bearer ${LEGACY_SERVICE}` });
    }
  });
});

Deno.test('the user client sends the publishable key beside the caller\'s own token', async () => {
  const cases: [Record<string, string>, string][] = [
    [{ SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({ default: PUBLISHABLE }), SUPABASE_ANON_KEY: LEGACY_ANON }, PUBLISHABLE],
    [{ SUPABASE_ANON_KEY: LEGACY_ANON }, LEGACY_ANON],
  ];
  for (const [keys, expected] of cases) {
    await withEnv({ SUPABASE_URL: 'http://keys.test:54321', ...keys }, async () => {
      const sent = await sentBy(async () => {
        await getUserClient('user-jwt').rpc('start_render_relay', {});
        await getUserClient('user-jwt').from('scenes').select('id');
        await getUserClient('user-jwt').storage.from('story-media').list('u');
      });
      assertEquals(sent.map(request => request.route), [
        'POST /rest/v1/rpc/start_render_relay', 'GET /rest/v1/scenes', 'POST /storage/v1/object/list/story-media',
      ]);
      for (const { route, apikey, authorization } of sent) {
        assertEquals({ route, apikey, authorization }, { route, apikey: expected, authorization: 'Bearer user-jwt' });
      }
    });
  }
});

Deno.test('with no key at all, asking for a client still throws', async () => {
  await withEnv({ SUPABASE_URL: 'http://keys.test:54321' }, async () => {
    const { getAdminClient } = await import('../supabase-admin.ts?none');
    assertThrows(() => getAdminClient(), Error, 'supabaseKey is required');
    assertThrows(() => getUserClient('user-jwt'), Error, 'supabaseKey is required');
  });
});
