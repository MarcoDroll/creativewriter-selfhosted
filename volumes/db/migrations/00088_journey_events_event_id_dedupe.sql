-- Journey events: drop re-sent events server-side by their event_id (#1191).
--
-- Since #821 the client keeps every journey event in localStorage until its flush is confirmed,
-- which makes delivery at-least-once: a flush that landed but whose page died before the answer
-- is sent again on the next load. Every event carries an `event_id` for this — a
-- `crypto.randomUUID()` from `newId()` in `journey-tracking.service.ts`, the shape
-- `journey-event-store.ts` already expects of its session ids (`UUID_RE`). If the client ever sends
-- something else, the guard below stores it as NULL: the event still lands, undeduped.
--
-- A re-send is dropped by the partial unique index, so duplicates no longer count toward the
-- 500-event auto-disable either. Rows from before this migration (and from clients older than
-- #821) have no id and are never deduped. Nothing re-enables an author already auto-disabled.
--
-- Cost: a 16-byte uuid per new row plus one index entry (~40 B) for rows that carry an id. Old
-- rows add nothing to the partial index, which starts empty. Bounded by the 500-event cap per
-- author and the 90-day purge: at most ~28 KB per author. No egress, invocation or Realtime change.

ALTER TABLE public.journey_events ADD COLUMN IF NOT EXISTS event_id uuid;

CREATE UNIQUE INDEX IF NOT EXISTS journey_events_user_event_id_key
  ON public.journey_events (user_id, event_id)
  WHERE event_id IS NOT NULL;

-- 00025's function, unchanged but for `event_id` and the conflict clause.
CREATE OR REPLACE FUNCTION log_journey_events(p_events JSONB)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id UUID := (select auth.uid());
  v_enabled BOOLEAN;
  v_admin_override BOOLEAN;
  v_event_count BIGINT;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  -- Check if config row already exists
  SELECT enabled, admin_override INTO v_enabled, v_admin_override
  FROM journey_tracking_config
  WHERE user_id = v_user_id;

  IF NOT FOUND THEN
    -- First call: create config row
    INSERT INTO journey_tracking_config (user_id)
    VALUES (v_user_id)
    ON CONFLICT (user_id) DO NOTHING;
    v_enabled := true;
    v_admin_override := false;
  END IF;

  -- If disabled, silently return (no unnecessary writes)
  IF NOT v_enabled THEN
    RETURN;
  END IF;

  -- Insert events (filter out malformed records). `event_id` is read as text and cast only when
  -- it is a UUID, so one malformed id cannot fail the whole batch. An event already recorded for
  -- this author (a re-send, or a duplicate inside the batch) is skipped.
  INSERT INTO journey_events (user_id, session_id, event_type, story_id, metadata, device_type, created_at, event_id)
  SELECT
    v_user_id,
    r.session_id,
    r.event_type,
    r.story_id,
    COALESCE(r.metadata, '{}'::jsonb),
    r.device_type,
    COALESCE(r.created_at, now()),
    CASE
      WHEN r.event_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN r.event_id::uuid
    END
  FROM jsonb_to_recordset(p_events) AS r(
    session_id UUID,
    event_type TEXT,
    story_id UUID,
    metadata JSONB,
    device_type TEXT,
    created_at TIMESTAMPTZ,
    event_id TEXT
  )
  WHERE r.session_id IS NOT NULL AND r.event_type IS NOT NULL
  ON CONFLICT (user_id, event_id) WHERE event_id IS NOT NULL DO NOTHING;

  -- Auto-disable check: count via index scan on (user_id, created_at)
  IF NOT v_admin_override THEN
    SELECT COUNT(*) INTO v_event_count
    FROM journey_events
    WHERE user_id = v_user_id;

    IF v_event_count > 500 THEN
      UPDATE journey_tracking_config
      SET enabled = false, disabled_at = now(), updated_at = now()
      WHERE user_id = v_user_id;
    END IF;
  END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION log_journey_events FROM public, anon;
GRANT EXECUTE ON FUNCTION log_journey_events TO authenticated;
