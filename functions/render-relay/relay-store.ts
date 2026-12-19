/**
 * The real `render_relay` row store, shared by the two functions that write the table: `render-relay` and
 * `sogni-extend` (ADR 0030). One copy, so the row's lifecycle (start as the author, finish only while running, the
 * note, the hand-over mark, the owner-scoped read, the purge) cannot drift between them.
 */

import { getAdminClient } from '../_shared/supabase-admin.ts';
import { getUserClient } from '../_shared/supabase-user.ts';
import { STORAGE_BUCKET_RENDER_RELAY } from '../_shared/storage.ts';
import { RELAY_HANDED_OVER, type RelayStore, type StartAnswer } from './relay-core.ts';

/** The author's client to start a row, the service role for everything after. */
export const relayStore: RelayStore = {
  async start(jwt, id, provider) {
    const { data, error } = await getUserClient(jwt).rpc('start_render_relay', { p_id: id, p_provider: provider });
    if (error) throw error;
    return data as StartAnswer;
  },
  async statusOf(id) {
    const { data, error } = await getAdminClient().from('render_relay').select('status').eq('id', id).maybeSingle();
    if (error) throw error;
    return (data?.status as string | undefined) ?? null;
  },
  async finish(id, outcome) {
    const { data, error } = await getAdminClient().from('render_relay')
      .update({
        status: outcome.status,
        code: outcome.code ?? null,
        http_status: outcome.httpStatus ?? null,
        message: outcome.message ?? null,
        urls: outcome.urls ?? null,
        paths: outcome.paths ?? null,
      })
      .eq('id', id)
      .eq('status', 'running')
      .select('id');
    if (error) throw error;
    return (data?.length ?? 0) > 0;
  },
  async note(id, message) {
    const { error } = await getAdminClient().from('render_relay')
      .update({ message })
      .eq('id', id)
      .eq('status', 'running');
    if (error) throw error;
  },
  async handOver(id) {
    const { data, error } = await getAdminClient().from('render_relay')
      .update({ code: RELAY_HANDED_OVER })
      .eq('id', id)
      .eq('status', 'running')
      .select('id');
    if (error) throw error;
    return (data?.length ?? 0) > 0;
  },
  async readOwn(id, userId) {
    const { data, error } = await getAdminClient().from('render_relay')
      .select('provider, status, code, http_status, message, urls, created_at')
      .eq('id', id)
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw error;
    if (!data) return null;
    return {
      provider: data.provider as string,
      status: data.status as string,
      code: (data.code as string | null) ?? null,
      httpStatus: (data.http_status as number | null) ?? null,
      message: (data.message as string | null) ?? null,
      urls: (data.urls as string[] | null) ?? null,
      ageSeconds: Math.max(0, Math.floor((Date.now() - Date.parse(data.created_at as string)) / 1000)),
    };
  },
  async park(path, bytes, contentType) {
    const { error } = await getAdminClient().storage.from(STORAGE_BUCKET_RENDER_RELAY)
      .upload(path, bytes, { contentType, upsert: true });
    if (error) throw error;
  },
  async unpark(paths) {
    const { error } = await getAdminClient().storage.from(STORAGE_BUCKET_RENDER_RELAY).remove(paths);
    if (error) throw error;
  },
  async staleObjects(limit) {
    const { data, error } = await getAdminClient().rpc('stale_render_relay_objects', { p_limit: limit });
    if (error) throw error;
    return (data as string[] | null) ?? [];
  },
  async deleteOldRows() {
    const { data, error } = await getAdminClient().from('render_relay')
      .delete()
      .lt('created_at', new Date(Date.now() - 2 * 60 * 60_000).toISOString())
      .select('id');
    if (error) throw error;
    return data?.length ?? 0;
  },
};
