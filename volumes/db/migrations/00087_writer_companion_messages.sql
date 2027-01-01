-- The Writer Companion's Discussion (#1745): the author's questions about one beat and the
-- companion's answers, kept per beat so a discussion survives a reload and reaches other devices.
--
-- **Keyed by story as well as beat.** A beat id travels with the beat's markup, so a beat copied into
-- another story keeps its id. Readings (00086) accept that; a Discussion does not: the copy must
-- neither show nor trim the first story's conversation. So the seq lock, the trim and every read the
-- client makes include `story_id`.
--
-- **One row per message, capped.** `text` is at most 8192 bytes (the client cuts by UTF-8 bytes on a
-- code-point boundary before it writes, `capMessageText`), and a beat keeps its newest 40 messages:
-- an AFTER INSERT trigger deletes everything at or below `new.seq - 40`. Worst case 40 × 8 KB =
-- 320 KB per discussed beat; a typical one is 20–40 KB. Only beats that were discussed have rows.
--
-- **`seq` is assigned in the INSERT**, as 00078 and 00082 do for the roleplay transcripts: a
-- transaction-scoped advisory lock keyed on (story, beat) serialises two tabs appending at once, and
-- `max(seq) + 1` is read after the lock, so the second insert takes the next position instead of a
-- 23505. 1-based; after a Clear the next message starts at 1 again. The story must be the author's
-- before the lock is taken (a lock keyed on a value the client sends), refused with 23503 like a
-- foreign-key violation — under RLS "someone else's" and "gone" are the same answer.
--
-- SECURITY INVOKER triggers, as 00082: the `max` and the trim run under the inserting author's RLS,
-- which is `auth.uid() = user_id`, so they see that author's rows and nothing else.
--
-- **Not in the `supabase_realtime` publication.** A Discussion is read when its tab opens; nothing is
-- pushed. Cost per Discuss turn: two inserts, each returning ~150 B (`id, seq, created_at`); opening
-- the tab is one select of at most 20 messages (`id, seq, role, text, created_at`).
--
-- Replay-safe: `if not exists` on the table and index, constraints and policies dropped before they
-- are created, `create or replace` functions, triggers dropped before they are created. The text cap is
-- the exception: 00089 raised it, so a replay leaves a cap above 8192 alone (#2223, the DO block below).

create table if not exists public.writer_companion_messages (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users(id) on delete cascade,
  story_id   uuid not null references public.stories(id) on delete cascade,
  beat_id    text not null,
  seq        integer not null,
  role       text not null,
  text       text not null,
  created_at timestamptz not null default now(),
  unique (user_id, story_id, beat_id, seq)
);

create index if not exists idx_writer_companion_messages_story_id on public.writer_companion_messages(story_id);

alter table public.writer_companion_messages
  drop constraint if exists writer_companion_messages_beat_id_length;
alter table public.writer_companion_messages
  add constraint writer_companion_messages_beat_id_length
  check (length(beat_id) between 1 and 200);

alter table public.writer_companion_messages
  drop constraint if exists writer_companion_messages_role;
alter table public.writer_companion_messages
  add constraint writer_companion_messages_role
  check (role in ('user', 'assistant'));

-- 00089 raised this cap to 16 KB (#2215). On a replay of this file (the stuck-user scenario, or a self-hosted
-- `_cw_migrations` in that state) re-adding 8192 would validate the rows already there and abort with 23514 on any
-- message over 8 KB, before 00089 runs again. So a cap that already allows more is left alone (#2223); one that is
-- missing, or at or below 8192, is set to 8192 as before. A definition this cannot read is left alone too: 00089
-- sets it right after.
DO $migration$
DECLARE
  v_def   text;
  v_bound bigint;
BEGIN
  SELECT pg_get_constraintdef(c.oid) INTO v_def
    FROM pg_constraint c
   WHERE c.conrelid = 'public.writer_companion_messages'::regclass
     AND c.conname = 'writer_companion_messages_text_size';

  IF v_def IS NOT NULL THEN
    v_bound := (regexp_match(v_def, '<=\s*(\d+)'))[1]::bigint;
    IF v_bound IS NULL THEN
      RAISE NOTICE 'writer_companion_messages_text_size left as it is: %', v_def;
      RETURN;
    END IF;
    IF v_bound > 8192 THEN
      RETURN;
    END IF;
  END IF;

  ALTER TABLE public.writer_companion_messages
    DROP CONSTRAINT IF EXISTS writer_companion_messages_text_size;
  ALTER TABLE public.writer_companion_messages
    ADD CONSTRAINT writer_companion_messages_text_size
    CHECK (octet_length(text) <= 8192);
END
$migration$;

alter table public.writer_companion_messages enable row level security;

drop policy if exists "writer_companion_messages_owner_all" on public.writer_companion_messages;
create policy "writer_companion_messages_owner_all"
  on public.writer_companion_messages for all
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

-- No update: a message is written once. A Clear deletes.
grant select, insert, delete on table public.writer_companion_messages to authenticated;
grant all on table public.writer_companion_messages to service_role;

create or replace function public.cw_writer_companion_message_seq()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if not exists (select 1 from public.stories s where s.id = new.story_id) then
    raise exception 'story % does not exist', new.story_id
      using errcode = '23503';
  end if;

  perform pg_advisory_xact_lock(
    hashtext('cw_writer_companion_message_seq'), hashtext(new.story_id::text || ':' || new.beat_id)
  );

  select coalesce(max(m.seq), 0) + 1
    into new.seq
    from public.writer_companion_messages m
   where m.user_id = new.user_id
     and m.story_id = new.story_id
     and m.beat_id = new.beat_id;

  return new;
end;
$$;

drop trigger if exists cw_writer_companion_message_seq on public.writer_companion_messages;
create trigger cw_writer_companion_message_seq before insert on public.writer_companion_messages
  for each row execute function public.cw_writer_companion_message_seq();

-- Keeps a beat's newest 40 messages. Runs after the row is in, under the same lock its seq took.
create or replace function public.cw_writer_companion_message_trim()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  delete from public.writer_companion_messages m
   where m.user_id = new.user_id
     and m.story_id = new.story_id
     and m.beat_id = new.beat_id
     and m.seq <= new.seq - 40;
  return null;
end;
$$;

drop trigger if exists cw_writer_companion_message_trim on public.writer_companion_messages;
create trigger cw_writer_companion_message_trim after insert on public.writer_companion_messages
  for each row execute function public.cw_writer_companion_message_trim();

comment on table public.writer_companion_messages is
  'The Writer Companion''s Discussion (#1745): one row per question or answer about one beat of one '
  'story, newest 40 kept per (user, story, beat) by cw_writer_companion_message_trim. seq is assigned '
  'by cw_writer_companion_message_seq (max + 1, 1-based). Not in supabase_realtime.';
