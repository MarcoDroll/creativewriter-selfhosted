-- Take anon's privileges on user_settings away (#2346).
--
-- 00045 grants only authenticated and service_role, but Supabase's default privileges had also given
-- anon everything on the table. RLS (auth.uid() = user_id) shows anon no row, so nothing was exposed,
-- but a read sent without a session was answered with zero rows and NO error. The app cannot tell that
-- from "this user has no settings yet", and could then overwrite the real row with one device's local
-- settings. Without the privilege the same read is an error (42501), which the app treats as a failed read.
--
-- authenticated and service_role keep their grants from 00045. Replay-safe: REVOKE of a privilege that
-- is not held is a no-op.

REVOKE ALL ON TABLE public.user_settings FROM anon;
