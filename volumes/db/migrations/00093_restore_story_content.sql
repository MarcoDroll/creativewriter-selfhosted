-- 00093: restore_story_content — a restore's update, delete and inserts in ONE transaction (#2508).
--
-- WHY. StoryService.restoreStoryContent (a snapshot restore, and the plain-text, Markdown and
-- NovelCrafter imports) sent four requests: update the story row, delete every chapter (the scenes
-- cascade), insert the chapters, insert the scenes. A connection dropped or a row refused after the
-- delete left the story with no chapters, or with chapters and no scenes. Here a failure at any
-- point rolls everything back, and the story keeps the text it had.
--
-- WHAT the caller sends:
--   * p_story: { title, settings, codex_id } and, only when the cover is to be written, all four of
--     cover_image, cover_thumb, cover_gallery, active_cover_id. No `cover_image` key means the
--     cover and its gallery stay as they are (the client's `keepCover`, #1492); a null one clears.
--     A missing or null title or settings keeps the story's.
--   * p_chapters: [{ id, title, order, chapter_number }]. The ids are made on the device, so each
--     scene names its chapter without a round trip (#2501).
--   * p_scenes: [{ chapter_id, title, content, word_count, summary, ..., order, scene_number }].
--     A scene's own id is the column's default, as before.
-- A key a row leaves out is null in SQL. A nullable column stores that null. A NOT NULL column gets
-- its default, which is what PostgREST wrote when no row named the key.
--
-- * The UPDATE on the story row comes first: it is the ownership check, and it locks the row, so a
--   retry sent while the first call still runs waits for it, then replaces what it wrote. Two calls
--   never leave both sets of chapters.
-- * A story that is gone or another author's is refused (42501) before anything is deleted. The old
--   requests updated zero rows and carried on. A list that is missing or not an array is refused too
--   (22023): read as "no chapters", a malformed call would empty the story.
-- * SECURITY INVOKER: row-level security applies on all three tables, and the explicit user_id
--   filters hold even if a policy changes. The author is auth.uid(), never an argument.
-- * updated_at: the story's set_updated_at trigger moves it, new rows take now(). Realtime delivers
--   the same rows as before, after the commit instead of between the steps.
--
-- Time: one call is one statement for `authenticated`'s statement_timeout (8 s on Supabase), where
-- each request had its own. On a developer machine's Postgres 15: 1,200 scenes (6 MB) 0.12 s, 2,000
-- (20 MB) 0.4 s, 5,000 (50 MB) 1.0 s.
-- The index below is for the delete. codex_entry_current_state.last_scene_id is ON DELETE SET NULL
-- and had no index, so every deleted scene scanned that whole table, all authors' rows: with 50,000
-- rows there, the same 1,200 scenes took 2.7 s, and 0.12 s with the index.
--
-- Replay-safe: one definition, CREATE OR REPLACE, signature and return type never changed. Asserted
-- against Postgres by scripts/db-tests/restore-story-content.sql.

CREATE INDEX IF NOT EXISTS idx_cecs_last_scene_id
  ON public.codex_entry_current_state (last_scene_id);

CREATE OR REPLACE FUNCTION public.restore_story_content(
  p_story_id uuid,
  p_story jsonb,
  p_chapters jsonb,
  p_scenes jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid := auth.uid();
  v_cover boolean := coalesce(p_story ? 'cover_image', false);
BEGIN
  IF jsonb_typeof(p_story) IS DISTINCT FROM 'object'
     OR jsonb_typeof(p_chapters) IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_scenes) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'restore_story_content takes a story object, a chapters array and a scenes array'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  UPDATE public.stories AS s
     SET title = coalesce(p_story->>'title', s.title),
         settings = coalesce(nullif(p_story->'settings', 'null'::jsonb), s.settings),
         codex_id = (p_story->>'codex_id')::uuid,
         cover_image = CASE WHEN v_cover THEN p_story->>'cover_image' ELSE s.cover_image END,
         cover_thumb = CASE WHEN v_cover THEN p_story->>'cover_thumb' ELSE s.cover_thumb END,
         cover_gallery = CASE WHEN v_cover THEN p_story->'cover_gallery' ELSE s.cover_gallery END,
         active_cover_id = CASE WHEN v_cover THEN p_story->>'active_cover_id' ELSE s.active_cover_id END
   WHERE s.id = p_story_id
     AND s.user_id = v_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Story not found or access denied'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- The scenes go with their chapters (ON DELETE CASCADE).
  DELETE FROM public.chapters AS c
   WHERE c.story_id = p_story_id
     AND c.user_id = v_user_id;

  INSERT INTO public.chapters (id, story_id, user_id, title, "order", chapter_number)
  SELECT r.id, p_story_id, v_user_id,
         coalesce(r.title, 'New Chapter'), coalesce(r."order", 0), coalesce(r.chapter_number, 1)
    FROM jsonb_to_recordset(p_chapters)
      AS r(id uuid, title text, "order" integer, chapter_number integer);

  INSERT INTO public.scenes (
    chapter_id, story_id, user_id, title, content, word_count,
    summary, summary_generated_at, summary_source_hash, summary_source_words, summary_kept_lines,
    intent, "order", scene_number
  )
  SELECT r.chapter_id, p_story_id, v_user_id,
         coalesce(r.title, 'New Scene'), coalesce(r.content, ''), r.word_count,
         r.summary, r.summary_generated_at, r.summary_source_hash, r.summary_source_words, r.summary_kept_lines,
         r.intent, coalesce(r."order", 0), coalesce(r.scene_number, 1)
    FROM jsonb_to_recordset(p_scenes)
      AS r(chapter_id uuid, title text, content text, word_count integer,
           summary text, summary_generated_at timestamptz, summary_source_hash text,
           summary_source_words integer, summary_kept_lines text[],
           intent text, "order" integer, scene_number integer);
END;
$$;

REVOKE ALL ON FUNCTION public.restore_story_content(uuid, jsonb, jsonb, jsonb) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.restore_story_content(uuid, jsonb, jsonb, jsonb) TO authenticated;
