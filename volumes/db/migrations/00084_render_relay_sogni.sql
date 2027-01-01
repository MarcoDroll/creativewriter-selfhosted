-- Sogni joins the render relay (ADR 0026).
--
-- Sogni cannot be called from a browser: `api.sogni.ai` sends no CORS header for our origin, and
-- its keys belong on a server. So a Sogni render goes through the `render-relay` Edge Function like
-- NanoGPT, Venice and OpenRouter — with one difference that needs no schema: its pictures are never
-- parked. Sogni hands back signed links a browser can read for 48 hours, so the row carries `urls`
-- only, and `paths` stays empty.
--
-- Two changes, both to what 00075 hard-coded:
--  1. `provider` accepts 'sogni'. The check was declared inline in 00075, so its name is Postgres's
--     default; it is looked up rather than assumed, dropped, and added back under that name.
--  2. `cancel_render_relay` writes its tombstone for 'sogni' too. Without it, a cancel that
--     overtakes the start would be lost: the start then renders, and the Spark is spent.
--
-- Replay-safe: the constraint swap runs in a guarded block that drops whichever provider check
-- exists before adding the new one, and the function is `create or replace` with an unchanged
-- signature and return type.

do $migration$
declare
  existing record;
begin
  if to_regclass('public.render_relay') is null then
    return;
  end if;
  for existing in
    select c.conname
      from pg_constraint c
     where c.conrelid = 'public.render_relay'::regclass
       and c.contype = 'c'
       and pg_get_constraintdef(c.oid) like '%provider%'
  loop
    execute format('alter table public.render_relay drop constraint %I', existing.conname);
  end loop;
  alter table public.render_relay
    add constraint render_relay_provider_check
    check (provider in ('nanogpt', 'venice', 'openrouter', 'included', 'sogni'));
end
$migration$;

-- ----------------------------------------------------------------------------
-- As 00075, with 'sogni' in the tombstone branch. Only a running row changes: one that already
-- finished keeps its outcome. A row that does not exist yet gets a 'cancelled' tombstone, so the
-- start that arrives after it answers 'duplicate' and nothing is rendered or billed.
-- ----------------------------------------------------------------------------
create or replace function public.cancel_render_relay(p_id uuid, p_provider text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  me uuid := auth.uid();
  touched integer;
begin
  if me is null then
    return false;
  end if;
  update public.render_relay set status = 'cancelled'
   where id = p_id and user_id = me and status = 'running';
  get diagnostics touched = row_count;
  if touched > 0 then
    return true;
  end if;
  if p_provider in ('nanogpt', 'venice', 'openrouter', 'included', 'sogni') then
    insert into public.render_relay (id, user_id, provider, status)
    values (p_id, me, p_provider, 'cancelled')
    on conflict (id) do nothing;
    get diagnostics touched = row_count;
    if touched > 0 then
      return true;
    end if;
    update public.render_relay set status = 'cancelled'
     where id = p_id and user_id = me and status = 'running';
    get diagnostics touched = row_count;
    return touched > 0;
  end if;
  return false;
end;
$$;

REVOKE EXECUTE ON FUNCTION public.cancel_render_relay(uuid, text) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.cancel_render_relay(uuid, text) TO authenticated;
