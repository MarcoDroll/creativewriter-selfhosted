/**
 * Which Supabase API key the functions use.
 *
 * Supabase has two generations of keys. A project on the hosted platform gives its functions the new
 * ones in `SUPABASE_SECRET_KEYS` and `SUPABASE_PUBLISHABLE_KEYS`, each a JSON object of name → key
 * (`{"default":"sb_secret_…"}`). The legacy pair, `SUPABASE_SERVICE_ROLE_KEY` and `SUPABASE_ANON_KEY`,
 * is all a self-hosted install has. The new key wins where there is one; otherwise nothing changes.
 *
 * The two legacy keys are switched off together, so both clients read their key here.
 *
 * Never log a `value`. What may be logged is {@link describeSupabaseKeys}.
 */

export type EnvReader = (name: string) => string | undefined;

export interface SupabaseKey {
  value: string;
  /** Read off the value, not off the variable it came from: anything that is not a new key counts as `legacy`. */
  kind: 'secret' | 'publishable' | 'legacy';
  /** The key's name in the dashboard, or `service_role` / `anon` for a legacy variable. */
  name: string;
}

const fromDeno: EnvReader = name => Deno.env.get(name);

/** The key that bypasses row-level security, or null when the environment has none. */
export function supabaseSecretKey(env: EnvReader = fromDeno): SupabaseKey | null {
  return pick(env, 'SUPABASE_SECRET_KEYS', { variable: 'SUPABASE_SERVICE_ROLE_KEY', name: 'service_role' });
}

/** The key a request made for a signed-in author carries beside their own token, or null when there is none. */
export function supabasePublishableKey(env: EnvReader = fromDeno): SupabaseKey | null {
  return pick(env, 'SUPABASE_PUBLISHABLE_KEYS', { variable: 'SUPABASE_ANON_KEY', name: 'anon' });
}

/**
 * `default` first, as Supabase names a project's first key; else the first other one, which is what
 * Supabase's own server SDK does. Every secret key has the same rights, so any of them works, while
 * going back to the legacy key would stop the function on the day the legacy keys are switched off.
 */
function pick(env: EnvReader, dictionary: string, legacy: { variable: string; name: string }): SupabaseKey | null {
  const keys = parseKeys(env(dictionary));
  const chosen = keys.find(([name]) => name === 'default') ?? keys[0];
  if (chosen) return { value: chosen[1], kind: kindOf(chosen[1]), name: chosen[0] };
  const value = env(legacy.variable);
  return value ? { value, kind: kindOf(value), name: legacy.name } : null;
}

/** The usable entries. A dictionary that cannot be read has none, and says nothing: its text holds keys. */
function parseKeys(raw: string | undefined): [string, string][] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return [];
    return Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim() !== '');
  } catch {
    return [];
  }
}

function kindOf(value: string): SupabaseKey['kind'] {
  if (value.startsWith('sb_secret_')) return 'secret';
  return value.startsWith('sb_publishable_') ? 'publishable' : 'legacy';
}

/** One line that says which keys are in use, by kind and name. It holds no part of a key. */
export function describeSupabaseKeys(env: EnvReader = fromDeno): string {
  const say = (key: SupabaseKey | null) => (key ? `${key.kind} "${key.name}"` : 'missing');
  const slug = env('SUPABASE_FUNCTION_SLUG');
  return `[SupabaseKeys] ${slug ? `${slug}: ` : ''}server key ${say(supabaseSecretKey(env))}, public key ${say(supabasePublishableKey(env))}`;
}

/**
 * Printed once per cold start on Supabase's own platform, where a project can have both generations
 * and the legacy keys may only be switched off once no function uses them. A self-hosted install has
 * one generation, and a script that imports a helper from here is not a function: both stay silent.
 */
const onPlatform = ['SB_EXECUTION_ID', 'SB_REGION', 'DENO_DEPLOYMENT_ID'].some(name => fromDeno(name));
if (onPlatform && fromDeno('SELF_HOSTED') !== 'true') console.log(describeSupabaseKeys());
