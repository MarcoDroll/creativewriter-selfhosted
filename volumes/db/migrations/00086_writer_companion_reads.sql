-- Migration: Beat Ideas readings (the Writer Companion's first part, #1745)
--
-- Beat Ideas reads the story at one beat and suggests what its instruction could be. The last three
-- readings of a beat are kept here so they reach the author's other devices when Ideas opens there.
--
-- One row per (user_id, beat_id), as in beat_histories. A beat id survives copy and paste, so a
-- pasted beat shares its source's readings (accepted, the same as beat versions); an import gives
-- beats new ids, so readings stay behind; a snapshot restore keeps the ids, so they come back.
-- Deleting the story deletes its readings (story_id, on delete cascade). There is no orphan sweep:
-- a delete by inference could remove the readings of a beat that is merely not loaded, or whose
-- removal was undone.
--
-- Deliberately NOT in the supabase_realtime publication: readings are re-read when Ideas opens,
-- never pushed.
--
-- Sizes, mirrored in src/app/stories/services/beat-ideas/beat-ideas.limits.ts
-- (scripts/check-shared-constants.mjs keeps them equal):
--   * a reading is at most 8192 bytes of JSON (the client trims to that before writing);
--   * a row keeps at most 3 readings, newest first;
--   * a row's readings are at most 32768 bytes in all.

create table if not exists public.writer_companion_reads (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users(id) on delete cascade,
  story_id   uuid not null references public.stories(id) on delete cascade,
  beat_id    text not null,
  reads      jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, beat_id)
);

-- The cascade from stories scans story_id.
create index if not exists idx_writer_companion_reads_story_id on public.writer_companion_reads(story_id);

alter table public.writer_companion_reads
  drop constraint if exists writer_companion_reads_reads_shape;
alter table public.writer_companion_reads
  add constraint writer_companion_reads_reads_shape
  check (jsonb_typeof(reads) = 'array' and jsonb_array_length(reads) <= 3);

alter table public.writer_companion_reads
  drop constraint if exists writer_companion_reads_reads_size;
alter table public.writer_companion_reads
  add constraint writer_companion_reads_reads_size
  check (octet_length(reads::text) <= 32768);

alter table public.writer_companion_reads enable row level security;

drop policy if exists "writer_companion_reads_owner_all" on public.writer_companion_reads;
create policy "writer_companion_reads_owner_all"
  on public.writer_companion_reads for all
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop trigger if exists set_updated_at on public.writer_companion_reads;
create trigger set_updated_at
  before update on public.writer_companion_reads
  for each row execute function public.update_updated_at();

grant select, insert, update, delete on table public.writer_companion_reads to authenticated;
grant all on table public.writer_companion_reads to service_role;

-- Every write goes through here, in ONE statement, so two devices never overwrite each other's
-- readings:
--
--   p_replaces null      prepend p_read and keep the newest 3. A retry of a write that already
--                        landed (same p_read->>'id') does not add it twice.
--   p_replaces '<id>'    a ↻: replace the NEWEST reading, and only when its id is p_replaces.
--                        Anything else (no row, or another device's newer reading on top) changes
--                        nothing and answers null.
--
-- Answers the row's readings after the write, or null when a ↻ found nothing to replace.
-- SECURITY INVOKER: row-level security applies, and the caller must own the story.
create or replace function public.writer_companion_save_read(
  p_story_id uuid,
  p_beat_id  text,
  p_read     jsonb,
  p_replaces text default null
) returns jsonb
language plpgsql
security invoker
set search_path = public
as $function$
declare
  v_uid   uuid := auth.uid();
  v_reads jsonb;
begin
  if v_uid is null then
    raise exception 'writer_companion_save_read: not signed in' using errcode = '42501';
  end if;
  if p_beat_id is null or length(p_beat_id) = 0 or length(p_beat_id) > 200 then
    raise exception 'writer_companion_save_read: bad beat id' using errcode = '22023';
  end if;
  if p_read is null or jsonb_typeof(p_read) <> 'object' or coalesce(p_read->>'id', '') = '' then
    raise exception 'writer_companion_save_read: a reading is an object with an id' using errcode = '22023';
  end if;
  if octet_length(p_read::text) > 8192 then
    raise exception 'writer_companion_save_read: a reading is at most 8192 bytes' using errcode = '23514';
  end if;
  if not exists (select 1 from public.stories s where s.id = p_story_id and s.user_id = v_uid) then
    raise exception 'writer_companion_save_read: no such story' using errcode = '42501';
  end if;

  if p_replaces is not null then
    update public.writer_companion_reads w
       set reads = jsonb_set(w.reads, '{0}', p_read)
     where w.user_id = v_uid
       and w.beat_id = p_beat_id
       and w.reads->0->>'id' = p_replaces
    returning w.reads into v_reads;
    return v_reads;
  end if;

  insert into public.writer_companion_reads as w (user_id, story_id, beat_id, reads)
  values (v_uid, p_story_id, p_beat_id, jsonb_build_array(p_read))
  on conflict (user_id, beat_id) do update
    set reads = (
      select coalesce(jsonb_agg(t.e order by t.o), '[]'::jsonb)
        from (
          select e, o
            from jsonb_array_elements(
                   jsonb_build_array(p_read)
                   || coalesce((select jsonb_agg(x) from jsonb_array_elements(w.reads) x
                                 where x->>'id' is distinct from p_read->>'id'), '[]'::jsonb)
                 ) with ordinality as a(e, o)
           order by o
           limit 3
        ) t
    ),
    story_id = excluded.story_id
  returning w.reads into v_reads;
  return v_reads;
end;
$function$;

revoke all on function public.writer_companion_save_read(uuid, text, jsonb, text) from public;
revoke all on function public.writer_companion_save_read(uuid, text, jsonb, text) from anon;
grant execute on function public.writer_companion_save_read(uuid, text, jsonb, text) to authenticated;
grant execute on function public.writer_companion_save_read(uuid, text, jsonb, text) to service_role;
