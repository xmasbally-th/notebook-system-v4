BEGIN;

-- The previous signature allowed browser API roles to run archive directly.
-- Retire it without cascading any deployment-specific dependencies.
DROP FUNCTION IF EXISTS public.run_data_archive();

CREATE OR REPLACE FUNCTION public.run_data_archive(p_actor_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    retention_days integer;
    deleted_notifications bigint;
    archived_at timestamptz := transaction_timestamp();
BEGIN
    -- Hold the approved actor's profile through the purge and audit write.
    PERFORM 1
    FROM public.profiles p
    WHERE p.id = p_actor_id AND p.role = 'admin' AND p.status = 'approved'
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE insufficient_privilege;
    END IF;

    -- Serialize manual runs with each other and with edits to the saved policy.
    SELECT COALESCE(c.archive_notifications_after_days, 90) INTO STRICT retention_days
    FROM public.system_config c WHERE c.id = 1 FOR UPDATE;

    IF retention_days NOT BETWEEN 30 AND 3650 THEN
        RAISE invalid_parameter_value USING MESSAGE = 'Archive retention must be between 30 and 3650 days';
    END IF;

    DELETE FROM public.notifications n
    WHERE n.created_at < archived_at - make_interval(days => retention_days);
    GET DIAGNOSTICS deleted_notifications = ROW_COUNT;

    UPDATE public.system_config c SET last_archived_at = archived_at WHERE c.id = 1;

    INSERT INTO public.staff_activity_log (staff_id, staff_role, action_type, target_type, target_id, details)
    VALUES (p_actor_id, 'admin', 'hard_delete_notifications', 'notification', 'notification_archive',
            jsonb_build_object('retention_days', retention_days, 'deleted_notifications', deleted_notifications));

    RETURN jsonb_build_object(
        'deleted_tickets', 0,
        'deleted_notifications', deleted_notifications,
        'archived_at', archived_at
    );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.run_data_archive(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.run_data_archive(uuid) TO service_role;
NOTIFY pgrst, 'reload schema';

COMMIT;
