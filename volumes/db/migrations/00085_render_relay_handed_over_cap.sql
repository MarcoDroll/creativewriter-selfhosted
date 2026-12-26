-- A Sogni Clip handed over at the relay's deadline keeps counting toward the start cap for its hour
-- (#1566, ADR 0029).
--
-- `start_render_relay` (00075) refuses a ninth render with 'busy', counting the author's running rows
-- created in the last 7 minutes: the relay's own deadline is 380 s, so a row it owned is settled well
-- before. Since #1533 a Sogni Clip still rendering at that deadline is handed over instead: its row stays
-- running with `code = 'handed-over'` until `render-relay/sogni/collect` settles it — within the client's
-- one-hour unknown window. Counted for 7 minutes only, such a Clip stopped bounding spend while Sogni
-- still rendered (and billed) it.
--
-- So a running row counts while it is younger than 7 minutes, **or** while it is handed over and younger
-- than 60 minutes. The 60-minute bound comes first so `render_relay_user_status_created_idx`
-- (user_id, status, created_at) still drives the count as a range; the rest filters inside it. A
-- handed-over row no tab collects holds its slot for the hour (accepted, ADR 0029).
--
-- Everything else is 00075's: the advisory lock, the duplicate check ahead of the count, 'busy' at 8,
-- the insert. Replay-safe: `create or replace` with an unchanged signature and return type.

create or replace function public.start_render_relay(p_id uuid, p_provider text)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  me uuid := auth.uid();
  running integer;
begin
  if me is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('render_relay:' || me::text, 0));
  if exists (select 1 from public.render_relay where id = p_id) then
    return 'duplicate';
  end if;
  select count(*) into running
    from public.render_relay
   where user_id = me
     and status = 'running'
     and created_at > now() - interval '60 minutes'
     and (created_at > now() - interval '7 minutes' or code = 'handed-over');
  if running >= 8 then
    return 'busy';
  end if;
  insert into public.render_relay (id, user_id, provider) values (p_id, me, p_provider);
  return 'started';
end;
$$;

REVOKE EXECUTE ON FUNCTION public.start_render_relay(uuid, text) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.start_render_relay(uuid, text) TO authenticated, service_role;
