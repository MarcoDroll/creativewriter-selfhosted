-- 00094: `anon` (a request sent without a session) holds nothing on any `public` table (#2428).
--
-- WHY. No migration ever granted `anon` anything. Supabase's default privileges did, on every new `public`
-- table. Row-level security shows `anon` no row of these, so no author's data was exposed, but a read sent
-- without a session (a failed token refresh) was answered with zero rows and NO error, which code can take for "does not exist".
-- Without the privilege it is refused with 42501. 00092 did this for user_settings alone (#2346).
--
-- `authenticated` and `service_role` keep what they hold, and so do functions and sequences.
-- Replay-safe: revoking a privilege that is not held is a no-op.

-- ============================================================================
-- Every table there is
-- ============================================================================

REVOKE ALL ON TABLE
  public.ai_usage,
  public.audit_log,
  public.beat_histories,
  public.chapters,
  public.character_chats,
  public.codex_categories,
  public.codex_entries,
  public.codex_entry_current_state,
  public.codex_entry_illustration_references,
  public.codex_entry_scene_states,
  public.codexes,
  public.custom_backgrounds,
  public.image_render_watch,
  public.journey_events,
  public.journey_tracking_config,
  public.profiles,
  public.render_relay,
  public.roleplay_arcs,
  public.roleplay_companion_messages,
  public.roleplay_messages,
  public.roleplay_personas,
  public.roleplay_sessions,
  public.scene_chats,
  public.scenes,
  public.stories,
  public.story_cliche_index,
  public.story_images,
  public.story_research,
  public.story_snapshots,
  public.story_videos,
  public.stripe_customers,
  public.subscription_cache,
  public.user_settings,
  public.writer_companion_messages,
  public.writer_companion_reads,
  -- Not an author's own rows, but nothing reads these without a session either.
  public.admin_users,
  public.cliche_phrases,
  public.cw_instance_config,
  public.cw_license_validations
FROM anon;

-- Self-hosted only: migrate.sh's own bookkeeping. It has no row-level security, so here the grant was a real
-- one: the public anon key could read, add and delete its rows. What `authenticated` holds on it is #2528.
DO $migration$
BEGIN
  IF to_regclass('public._cw_migrations') IS NOT NULL THEN
    REVOKE ALL ON TABLE public._cw_migrations FROM anon;
  END IF;
END
$migration$;

-- ============================================================================
-- Every table still to come
-- ============================================================================
-- Default privileges belong to the role that CREATES the table: `postgres` on hosted (`supabase db push`, the
-- dashboard) and for the self-hosted init schema; `supabase_admin` for self-hosted migrations and Studio.
-- On hosted, `postgres` may not change `supabase_admin`'s defaults. Supabase's own role creates no table of
-- ours there, so that half is skipped rather than failing the run. ON TABLES covers views too.

DO $migration$
DECLARE
  creator text;
BEGIN
  FOREACH creator IN ARRAY ARRAY['postgres', 'supabase_admin'] LOOP
    BEGIN
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON TABLES FROM anon', creator);
    EXCEPTION WHEN insufficient_privilege OR undefined_object THEN
      RAISE NOTICE '00094: default privileges of role % left as they are (%)', creator, SQLERRM;
    END;
  END LOOP;
END
$migration$;
