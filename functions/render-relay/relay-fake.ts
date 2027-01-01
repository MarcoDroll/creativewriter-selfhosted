/**
 * The in-process fakes both relay test files drive: a store that records rows and parked objects, and a
 * fetch that answers from a script and records every URL it was asked for (with its init), because what
 * the function may reach is the security property, not what it returns. Not a test file itself.
 */

import { resetPurgeClock, type RelayDeps, type RelayOutcome, type StartAnswer } from './relay.ts';
import { RELAY_HANDED_OVER } from './relay-core.ts';

export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
export const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9]);
export const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
export const ID = '0b0e5f0e-8a8e-4f0c-9d55-2f6a1b7d3c11';
export const USER = 'user-1';
export const HEADERS = { 'Access-Control-Allow-Origin': 'https://creativewriter.dev' };

export type Script = (url: string, init?: RequestInit) => Response | Promise<Response>;

/**
 * One row. `code` is the running row's own (a hand-over) until `finish` writes the outcome's; `user`, `provider` and
 * `createdAt` (the fake clock) are what `readOwn` filters and ages by. A test may plant a row directly.
 */
export interface FakeRow {
  status: string;
  outcome?: RelayOutcome;
  note?: string;
  code?: string;
  user?: string;
  provider?: string;
  createdAt?: number;
}

export interface Fake {
  deps: RelayDeps;
  rows: Map<string, FakeRow>;
  parked: Map<string, string>;
  /** Every park ever asked for, kept after an unpark — "parks nothing" means never wrote, not wrote and took back. */
  parkCalls: string[];
  fetched: string[];
  /** Every fetch with its init, in order — for what was sent, not only where. */
  calls: { url: string; init?: RequestInit }[];
  waited: Promise<unknown>[];
  clock: { now: number };
}

export function fake(script: Script, opts: { start?: StartAnswer; env?: Record<string, string>; stale?: string[] } = {}): Fake {
  const rows = new Map<string, FakeRow>();
  const parked = new Map<string, string>();
  const parkCalls: string[] = [];
  const fetched: string[] = [];
  const calls: { url: string; init?: RequestInit }[] = [];
  const waited: Promise<unknown>[] = [];
  const clock = { now: 1_000_000 };
  let stale = [...(opts.stale ?? [])];
  resetPurgeClock();
  const deps: RelayDeps = {
    store: {
      start(_jwt, id, provider) {
        const answer = opts.start ?? (rows.has(id) ? 'duplicate' : 'started');
        if (answer === 'started') rows.set(id, { status: 'running', user: USER, provider, createdAt: clock.now });
        return Promise.resolve(answer);
      },
      statusOf: id => Promise.resolve(rows.get(id)?.status ?? null),
      finish(id, outcome) {
        const row = rows.get(id);
        if (!row || row.status !== 'running') return Promise.resolve(false);
        rows.set(id, { ...row, status: outcome.status, outcome, code: outcome.code });
        return Promise.resolve(true);
      },
      note(id, message) {
        const row = rows.get(id);
        if (row?.status === 'running') row.note = message;
        return Promise.resolve();
      },
      handOver(id) {
        const row = rows.get(id);
        if (row?.status !== 'running') return Promise.resolve(false);
        row.code = RELAY_HANDED_OVER;
        return Promise.resolve(true);
      },
      readOwn(id, userId) {
        const row = rows.get(id);
        if (!row || (row.user ?? USER) !== userId) return Promise.resolve(null);
        const outcome = row.outcome;
        return Promise.resolve({
          provider: row.provider ?? 'sogni',
          status: row.status,
          code: row.code ?? outcome?.code ?? null,
          httpStatus: outcome?.httpStatus ?? null,
          // The cancel RPC leaves the note in place, as the real one does: only `finish` writes the outcome's.
          message: outcome ? (outcome.message ?? null) : (row.note ?? null),
          urls: outcome?.urls ?? null,
          ageSeconds: Math.floor((clock.now - (row.createdAt ?? clock.now)) / 1000),
        });
      },
      park(path, _bytes, contentType) {
        parkCalls.push(path);
        parked.set(path, contentType);
        return Promise.resolve();
      },
      unpark(paths) {
        for (const path of paths) parked.delete(path);
        stale = stale.filter(path => !paths.includes(path));
        return Promise.resolve();
      },
      staleObjects: limit => Promise.resolve(stale.slice(0, limit)),
      deleteOldRows: () => Promise.resolve(0),
    },
    authenticate: () => Promise.resolve({ userId: USER }),
    fetch: ((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      fetched.push(url);
      calls.push({ url, init });
      return Promise.resolve(script(url, init));
    }) as typeof fetch,
    waitUntil: work => { waited.push(work); },
    env: name => opts.env?.[name],
    sleep: ms => { clock.now += ms; return Promise.resolve(); },
    now: () => clock.now,
  };
  return { deps, rows, parked, parkCalls, fetched, calls, waited, clock };
}

export function relayRequest(provider: string, payload: unknown, extra: Record<string, string> = {}): Request {
  return new Request(`https://edge.test/functions/v1/render-relay/${provider}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer jwt', 'X-API-Key': 'own-key', 'Content-Type': 'application/json', ...extra },
    body: JSON.stringify(payload),
  });
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
