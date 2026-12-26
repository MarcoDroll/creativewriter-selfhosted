-- 00090: The Scene Intent (#2218) — the author's note of where a scene is developing, what it
-- should build to. Stored per scene, edited in the Outline scene sheet. Not the Scene Brief: that is
-- the one-liner a scene is created FROM in Scene from Outline, and is not stored.
--
-- NULL means none; the client stores '' as NULL. The client caps at 2000 characters
-- (`SCENE_INTENT_MAX_CHARS` in `src/app/stories/services/scene-intent.limits.ts`, counted in code
-- points as `char_length` counts them), and the check below holds the same number, so a client that
-- does not cap has its write refused rather than stored. No Edge Function reads the column, so it is
-- not a `check:shared-constants` pair.
--
-- No client SELECT on a hot path names this column — `getStory`, `getStoryOutline` and `getScene`
-- are read by a frontend that CI deploys in parallel with this migration, so naming it there would
-- 400 every editor open until the migration landed. It is read only through `SceneIntentService`
-- (one scene, `id, intent`) and `StoryService.withSceneKeptLines` (export, snapshots), both of
-- which degrade to "no intent".
--
-- No new GRANTs: `scenes` is an existing frontend-facing table and already carries the
-- authenticated/service_role grants.
--
-- The constraint is added NOT VALID and validated separately, as 00074 does. Applied in one
-- transaction, the ADD's ACCESS EXCLUSIVE lock is still held through the VALIDATE, so the split saves
-- little here; it costs nothing either. The scan is short: every row is NULL, a heap read with no
-- TOAST, so it passes at once.
--
-- Replay-safe: `add column if not exists`, the constraint guarded by a pg_constraint lookup,
-- VALIDATE a no-op on an already valid constraint, and the COMMENT an unconditional replacement.

ALTER TABLE public.scenes
  ADD COLUMN IF NOT EXISTS intent text;

DO $migration$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'scenes_intent_cap'
      AND conrelid = 'public.scenes'::regclass
  ) THEN
    ALTER TABLE public.scenes
      ADD CONSTRAINT scenes_intent_cap CHECK (
        intent IS NULL OR char_length(intent) <= 2000
      ) NOT VALID;
  END IF;
END
$migration$;

ALTER TABLE public.scenes VALIDATE CONSTRAINT scenes_intent_cap;

COMMENT ON COLUMN public.scenes.intent IS
  'The Scene Intent: where the scene is developing, what it should build to (<= 2000 characters). NULL means none. Read only through a narrow select, never by the hot story reads.';
