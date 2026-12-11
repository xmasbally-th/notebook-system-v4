-- Durable delivery for the regular pickup and return RPCs. Existing in-app
-- notification triggers still run in the same transaction as the transition.
CREATE SCHEMA notification_internal;
REVOKE ALL ON SCHEMA notification_internal FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA notification_internal TO service_role;

CREATE TABLE public.notification_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_key text NOT NULL CHECK (event_key IN ('reservation_converted', 'loan_returned')),
    target_id uuid NOT NULL,
    actor_id uuid NOT NULL,
    source text NOT NULL CHECK (source IN ('staff', 'admin')),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (event_key, target_id)
);

CREATE TABLE public.notification_deliveries (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id uuid NOT NULL REFERENCES public.notification_events(id) ON DELETE CASCADE,
    channel text NOT NULL CHECK (channel IN ('discord', 'borrower_welpru', 'admin_welpru')),
    recipient text NOT NULL,
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 6),
    available_at timestamptz NOT NULL DEFAULT now(),
    lease_token uuid,
    lease_until timestamptz,
    completed_at timestamptz,
    dead_at timestamptz,
    UNIQUE (event_id, channel, recipient)
);

CREATE INDEX notification_deliveries_due ON public.notification_deliveries (available_at, id)
WHERE completed_at IS NULL AND dead_at IS NULL;

ALTER TABLE public.notification_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notification_deliveries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.notification_events, public.notification_deliveries FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON public.notification_events TO service_role;
GRANT SELECT, INSERT, UPDATE ON public.notification_deliveries TO service_role;

CREATE FUNCTION notification_internal.enqueue_notification_event(
    p_event_key text, p_target_id uuid, p_actor_id uuid, p_source text, p_recipient text
)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
    event_id uuid;
    config record;
BEGIN
    INSERT INTO public.notification_events (event_key, target_id, actor_id, source)
    VALUES (p_event_key, p_target_id, p_actor_id, p_source)
    ON CONFLICT (event_key, target_id) DO NOTHING RETURNING id INTO event_id;
    IF NOT FOUND THEN RETURN; END IF;

    -- admin_welpru_ids is absent in some older installations.
    SELECT notification_settings -> p_event_key AS prefs, welpru_notifications_enabled AS push_enabled,
           to_jsonb(c) -> 'admin_welpru_ids' AS admin_ids
    INTO config FROM public.system_config c WHERE id = 1;

    IF config.prefs -> 'discord' IS DISTINCT FROM 'false'::jsonb THEN
        INSERT INTO public.notification_deliveries (event_id, channel, recipient)
        VALUES (event_id, 'discord', '');
    END IF;
    IF config.push_enabled IS TRUE THEN
        IF nullif(btrim(p_recipient), '') IS NOT NULL AND config.prefs -> 'welpru' IS DISTINCT FROM 'false'::jsonb THEN
            INSERT INTO public.notification_deliveries (event_id, channel, recipient)
            VALUES (event_id, 'borrower_welpru', btrim(p_recipient));
        END IF;
        IF config.prefs -> 'admin_welpru' = 'true'::jsonb AND jsonb_typeof(config.admin_ids) = 'array' THEN
            INSERT INTO public.notification_deliveries (event_id, channel, recipient)
            SELECT DISTINCT event_id, 'admin_welpru', btrim(recipient #>> '{}')
            FROM jsonb_array_elements(config.admin_ids) AS recipient
            WHERE jsonb_typeof(recipient) = 'string' AND nullif(btrim(recipient #>> '{}'), '') IS NOT NULL;
        END IF;
    END IF;
END;
$$;

-- Move the already-verified transition implementations out of the Data API.
-- Public wrappers keep compatibility and make the event and audit write atomic.
ALTER FUNCTION public.pickup_reservation_atomic(uuid, uuid) SET SCHEMA notification_internal;
ALTER FUNCTION public.return_loan_atomic(uuid, uuid, text, text, uuid) SET SCHEMA notification_internal;

CREATE FUNCTION public.pickup_reservation_atomic(p_reservation_id uuid, p_actor_id uuid)
RETURNS TABLE (
    applied boolean, loan_id uuid, borrower_id uuid, start_date timestamptz, end_date timestamptz,
    equipment_name text, equipment_number text, borrower_first_name text, borrower_last_name text,
    borrower_notification_id text, department_name text
)
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
    SELECT * FROM notification_internal.pickup_reservation_atomic(p_reservation_id, p_actor_id);
$$;

CREATE FUNCTION public.pickup_reservation_atomic(p_reservation_id uuid, p_actor_id uuid, p_source text)
RETURNS TABLE (
    applied boolean, loan_id uuid, borrower_id uuid, start_date timestamptz, end_date timestamptz,
    equipment_name text, equipment_number text, borrower_first_name text, borrower_last_name text,
    borrower_notification_id text, department_name text
)
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
    outcome record;
BEGIN
    IF p_source IS DISTINCT FROM 'staff' THEN RAISE invalid_parameter_value; END IF;
    SELECT * INTO STRICT outcome FROM notification_internal.pickup_reservation_atomic(p_reservation_id, p_actor_id);
    IF outcome.applied THEN
        PERFORM notification_internal.enqueue_notification_event(
            'reservation_converted', p_reservation_id, p_actor_id, p_source, outcome.borrower_notification_id
        );
        INSERT INTO public.staff_activity_log (staff_id, staff_role, action_type, target_type, target_id,
                                               target_user_id, is_self_action, details)
        SELECT p.id, p.role, 'convert_to_loan', 'reservation', p_reservation_id::text, outcome.borrower_id,
               p.id = outcome.borrower_id, jsonb_build_object('loan_id', outcome.loan_id)
        FROM public.profiles p WHERE p.id = p_actor_id;
    END IF;
    RETURN QUERY SELECT outcome.applied, outcome.loan_id, outcome.borrower_id, outcome.start_date, outcome.end_date,
        outcome.equipment_name, outcome.equipment_number, outcome.borrower_first_name, outcome.borrower_last_name,
        outcome.borrower_notification_id, outcome.department_name;
END;
$$;

CREATE FUNCTION public.return_loan_atomic(
    p_loan_id uuid, p_equipment_id uuid, p_condition text, p_notes text, p_actor_id uuid, p_source text
)
RETURNS TABLE (
    applied boolean, return_condition text, borrower_id uuid, equipment_name text,
    equipment_number text, borrower_first_name text, borrower_last_name text, borrower_notification_id text
)
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
    outcome record;
BEGIN
    IF p_source IS NULL OR p_source NOT IN ('staff', 'admin') THEN RAISE invalid_parameter_value; END IF;
    SELECT * INTO STRICT outcome
    FROM notification_internal.return_loan_atomic(p_loan_id, p_equipment_id, p_condition, p_notes, p_actor_id);
    IF outcome.applied THEN
        PERFORM notification_internal.enqueue_notification_event(
            'loan_returned', p_loan_id, p_actor_id, p_source, outcome.borrower_notification_id
        );
        INSERT INTO public.staff_activity_log (staff_id, staff_role, action_type, target_type, target_id,
                                               target_user_id, is_self_action, details)
        SELECT p.id, p.role, 'mark_returned', 'loan', p_loan_id::text, outcome.borrower_id,
               p.id = outcome.borrower_id,
               jsonb_strip_nulls(jsonb_build_object('condition', outcome.return_condition, 'notes', p_notes,
                   'equipment_name', outcome.equipment_name, 'equipment_number', outcome.equipment_number))
        FROM public.profiles p WHERE p.id = p_actor_id;
    END IF;
    RETURN QUERY SELECT outcome.applied, outcome.return_condition, outcome.borrower_id, outcome.equipment_name,
        outcome.equipment_number, outcome.borrower_first_name, outcome.borrower_last_name, outcome.borrower_notification_id;
END;
$$;

CREATE FUNCTION public.return_loan_atomic(
    p_loan_id uuid, p_equipment_id uuid, p_condition text, p_notes text, p_actor_id uuid
)
RETURNS TABLE (
    applied boolean, return_condition text, borrower_id uuid, equipment_name text,
    equipment_number text, borrower_first_name text, borrower_last_name text, borrower_notification_id text
)
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
    SELECT * FROM notification_internal.return_loan_atomic(p_loan_id, p_equipment_id, p_condition, p_notes, p_actor_id);
$$;

CREATE FUNCTION public.claim_notification_deliveries(p_limit integer)
RETURNS SETOF public.notification_deliveries
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
    batch_size integer := least(10, greatest(1, coalesce(p_limit, 10)));
    claimed_at timestamptz := clock_timestamp();
BEGIN
    -- A worker may have disappeared while handling its last permitted attempt.
    WITH expired AS (
        SELECT id FROM public.notification_deliveries
        WHERE completed_at IS NULL AND dead_at IS NULL AND attempts = 6 AND lease_until <= claimed_at
        ORDER BY available_at, id LIMIT batch_size FOR UPDATE SKIP LOCKED
    )
    UPDATE public.notification_deliveries d
    SET dead_at = claimed_at, lease_token = NULL, lease_until = NULL
    FROM expired WHERE d.id = expired.id;

    RETURN QUERY
    WITH due AS (
        SELECT id FROM public.notification_deliveries
        WHERE completed_at IS NULL AND dead_at IS NULL AND attempts < 6
          AND available_at <= claimed_at AND (lease_until IS NULL OR lease_until <= claimed_at)
        ORDER BY available_at, id LIMIT batch_size FOR UPDATE SKIP LOCKED
    )
    UPDATE public.notification_deliveries d SET attempts = d.attempts + 1,
        lease_token = gen_random_uuid(), lease_until = claimed_at + interval '90 seconds'
    FROM due WHERE d.id = due.id RETURNING d.*;
END;
$$;

CREATE FUNCTION public.finish_notification_delivery(p_id uuid, p_lease_token uuid, p_success boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
    finished_at timestamptz := clock_timestamp();
BEGIN
    IF p_success IS NULL THEN RAISE invalid_parameter_value; END IF;
    UPDATE public.notification_deliveries d
    SET lease_token = NULL, lease_until = NULL,
        completed_at = CASE WHEN p_success THEN finished_at END,
        dead_at = CASE WHEN NOT p_success AND d.attempts >= 6 THEN finished_at END,
        available_at = CASE WHEN p_success THEN d.available_at
            ELSE finished_at + make_interval(secs => 30 * (1 << (d.attempts - 1))) END
    WHERE d.id = p_id AND d.lease_token = p_lease_token AND d.lease_until > finished_at
        AND d.completed_at IS NULL AND d.dead_at IS NULL;
    RETURN FOUND;
END;
$$;

REVOKE EXECUTE ON FUNCTION notification_internal.enqueue_notification_event(text, uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION notification_internal.enqueue_notification_event(text, uuid, uuid, text, text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.pickup_reservation_atomic(uuid, uuid), public.pickup_reservation_atomic(uuid, uuid, text),
    public.return_loan_atomic(uuid, uuid, text, text, uuid),
    public.return_loan_atomic(uuid, uuid, text, text, uuid, text),
    public.claim_notification_deliveries(integer), public.finish_notification_delivery(uuid, uuid, boolean)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pickup_reservation_atomic(uuid, uuid), public.pickup_reservation_atomic(uuid, uuid, text),
    public.return_loan_atomic(uuid, uuid, text, text, uuid),
    public.return_loan_atomic(uuid, uuid, text, text, uuid, text),
    public.claim_notification_deliveries(integer), public.finish_notification_delivery(uuid, uuid, boolean)
TO service_role;
NOTIFY pgrst, 'reload schema';
