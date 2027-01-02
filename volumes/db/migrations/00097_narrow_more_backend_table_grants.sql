-- 00097: `authenticated` (a signed-in author) keeps only SELECT on five more backend-written tables, and nothing on
-- admin_users (#2865). The same step as 00096, for the tables it did not name.
--
-- WHY. Supabase's default privileges give `authenticated` everything on every new `public` table, and 00042 granted
-- the writes again. 00043 took them back on admin_users, ai_usage, audit_log and subscription_cache, but by name, so
-- TRUNCATE, REFERENCES and TRIGGER stayed (on hosted, Postgres 17, MAINTAIN too); stripe_customers and
-- journey_tracking_config kept everything. No row-level security policy lets an author write a row of the six, so
-- nothing was open; on those last two, one permissive policy added by mistake would have opened it. TRUNCATE is not
-- subject to row-level security, and the Data API cannot send it.
--
-- What uses the six as `authenticated`: the app reads journey_tracking_config, and the read-own policies of ai_usage
-- and subscription_cache look the customer up in stripe_customers as the author. Everything else goes through
-- SECURITY DEFINER functions (log_journey_events, cw_current_tier) or the service role. SELECT stays wherever a
-- policy lets an author read. No policy changes, and no row is touched.
--
-- Replay-safe: GRANT and REVOKE are no-ops when they already hold. A replay of 00042 gives the writes back, and this
-- file, later in the same run, takes them away again.

-- One block, so that no request meets a table between the REVOKE and the GRANT. REVOKE ALL rather than a list:
-- Postgres 15 (self-hosted) does not know the word MAINTAIN.
DO $migration$
BEGIN
  REVOKE ALL ON TABLE
    public.admin_users,
    public.ai_usage,
    public.audit_log,
    public.journey_tracking_config,
    public.stripe_customers,
    public.subscription_cache
  FROM authenticated;

  -- Not admin_users: it has no policy, so an author never read a row of it.
  GRANT SELECT ON TABLE
    public.ai_usage,
    public.audit_log,
    public.journey_tracking_config,
    public.stripe_customers,
    public.subscription_cache
  TO authenticated;
END
$migration$;
