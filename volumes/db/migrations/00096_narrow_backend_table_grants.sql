-- 00096: `authenticated` (a signed-in author) keeps only what the app uses on five backend-written tables, and
-- nothing on migrate.sh's own record (#2528).
--
-- WHY. Supabase's default privileges give `authenticated` everything on every new `public` table, and 00042
-- granted the writes again on two of these. No row-level security policy allows such a write, so nothing was open
-- on the five; one permissive policy added by mistake would have opened them. 00043 did the same for four others.
-- `_cw_migrations` has no row-level security at all: on a self-hosted install any signed-in user could read, add
-- and delete its rows through the Data API, so that a migration ran again or was skipped.
--
-- What uses the five as `authenticated`: the app reads cliche_phrases. Everything else goes through SECURITY
-- DEFINER functions (log_journey_events, start_/read_/cancel_render_relay, cw_current_tier) or the service role.
-- SELECT stays wherever a policy lets an author read. No policy changes, and no row is touched.
--
-- Replay-safe: GRANT, REVOKE and ENABLE ROW LEVEL SECURITY are no-ops when they already hold. A replay of 00042
-- gives the writes back, and this file, later in the same run, takes them away again.

-- One block, so that no request meets a table between the REVOKE and the GRANT. REVOKE ALL rather than a list:
-- hosted is Postgres 17, where ALL includes MAINTAIN, a word Postgres 15 (self-hosted) does not know.
DO $migration$
BEGIN
  REVOKE ALL ON TABLE
    public.cliche_phrases,
    public.cw_instance_config,
    public.cw_license_validations,
    public.journey_events,
    public.render_relay
  FROM authenticated;

  -- Not cw_license_validations: it has no policy, so an author never read a row of it.
  GRANT SELECT ON TABLE
    public.cliche_phrases,
    public.cw_instance_config,
    public.journey_events,
    public.render_relay
  TO authenticated;
END
$migration$;

-- Self-hosted only; hosted has no such table. migrate.sh connects as the superuser supabase_admin, which neither
-- of these binds.
DO $migration$
BEGIN
  IF to_regclass('public._cw_migrations') IS NOT NULL THEN
    REVOKE ALL ON TABLE public._cw_migrations FROM authenticated;
    ALTER TABLE public._cw_migrations ENABLE ROW LEVEL SECURITY;
  END IF;
END
$migration$;
