-- 00095: merge_story_settings — change some keys of a story's settings, in ONE statement (#2683).
--
-- WHY. Story Settings and the illustration style wrote the whole `stories.settings` JSON (and the title, codex id,
-- order and schema version with it) from a copy read earlier, so a title or a setting saved elsewhere since was put
-- back to its older value. This changes only the keys it is given, inside the UPDATE. Nothing can come between a
-- read and a write, and no other key or column can be overwritten. 00073 did the same for the favorites.
--
-- WHAT the caller sends:
--   * p_set: { key: value }. Each value replaces the key's whole value (one level deep: an object is replaced, not
--     merged into), so of two devices changing one key, the later write wins. A JSON null is a value like any other:
--     `systemMessage: null` is the author's "none", not "follow the default".
--   * p_remove: keys to take out. A key named in both is removed.
--
-- * No list of allowed keys: an author may already write any settings through the Data API, and a list here would
--   refuse every new setting until a migration named it.
-- * SECURITY INVOKER: row-level security applies, and the explicit user_id filter holds even if a policy changes.
-- * A story that is gone or another author's is refused (P0002, as 00073 does), so a save is never lost in silence.
-- * An ordinary UPDATE: set_updated_at moves `updated_at` and Realtime delivers the row once, as before.
-- * Settings that are NULL or not an object count as empty.
--
-- Replay-safe: one definition, CREATE OR REPLACE, signature and return type never changed. Asserted against Postgres
-- by scripts/db-tests/merge-story-settings.sql.

CREATE OR REPLACE FUNCTION public.merge_story_settings(
  p_story_id uuid,
  p_set jsonb,
  p_remove text[] DEFAULT '{}'
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid := auth.uid();
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'not authenticated' USING ERRCODE = '42501';
  END IF;
  -- `object || array` is an array: a malformed call would replace the settings with one.
  IF jsonb_typeof(p_set) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'the settings to change must be a JSON object' USING ERRCODE = '22023';
  END IF;

  UPDATE public.stories AS s
     SET settings = ((CASE WHEN jsonb_typeof(s.settings) = 'object' THEN s.settings ELSE '{}'::jsonb END)
                     || p_set) - coalesce(p_remove, '{}'::text[])
   WHERE s.id = p_story_id
     AND s.user_id = v_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'story not found' USING ERRCODE = 'P0002';
  END IF;
END;
$$;

-- Authors only. CREATE FUNCTION grants EXECUTE to PUBLIC, and the default privileges name anon and service_role;
-- neither has an auth.uid(), so either could only ever be refused.
REVOKE EXECUTE ON FUNCTION public.merge_story_settings(uuid, jsonb, text[]) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.merge_story_settings(uuid, jsonb, text[]) TO authenticated;
