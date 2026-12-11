-- Run only against a disposable local Supabase database. All changes roll back.
\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;
BEGIN;

DO $$
DECLARE
    legacy oid := to_regprocedure('public.run_data_archive()');
    restricted oid := to_regprocedure('public.run_data_archive(uuid)');
BEGIN
    IF legacy IS NOT NULL THEN
        ASSERT NOT has_function_privilege('authenticated', legacy, 'EXECUTE'),
            'Authenticated API clients must not execute the legacy archive';
        ASSERT NOT has_function_privilege('anon', legacy, 'EXECUTE');
        ASSERT NOT has_function_privilege('service_role', legacy, 'EXECUTE');
    END IF;
    ASSERT restricted IS NOT NULL, 'An archive entry point must accept a verified actor';
    ASSERT NOT has_function_privilege('authenticated', restricted, 'EXECUTE');
    ASSERT NOT has_function_privilege('anon', restricted, 'EXECUTE');
    ASSERT has_function_privilege('service_role', restricted, 'EXECUTE');
    ASSERT (SELECT NOT prosecdef FROM pg_proc WHERE oid = restricted),
        'The archive must run as the explicitly granted server role';
END;
$$;

INSERT INTO auth.users (id, email)
VALUES
    ('51000000-0000-4000-8000-000000000001', 'archive-fixture-admin@example.invalid'),
    ('51000000-0000-4000-8000-000000000002', 'archive-fixture-borrower@example.invalid');

UPDATE public.profiles SET role = 'admin', status = 'approved'
WHERE id = '51000000-0000-4000-8000-000000000001';
UPDATE public.profiles SET status = 'approved'
WHERE id = '51000000-0000-4000-8000-000000000002';

\ir fixtures/verify_fixture_borrower_types.sql
SELECT pg_temp.verify_fixture_borrower_types(ARRAY['51000000-0000-4000-8000-000000000002']::uuid[]);

INSERT INTO public.equipment (id, equipment_number, name)
VALUES
    ('52000000-0000-4000-8000-000000000001', 'ARCHIVE-T1', 'Archive fixture equipment 1'),
    ('52000000-0000-4000-8000-000000000002', 'ARCHIVE-T2', 'Archive fixture equipment 2');

INSERT INTO public."loanRequests" (id, user_id, equipment_id, start_date, end_date, status)
VALUES ('53000000-0000-4000-8000-000000000001', '51000000-0000-4000-8000-000000000002',
        '52000000-0000-4000-8000-000000000001', now() - interval '1 day', now() + interval '1 day', 'approved');

INSERT INTO public.reservations (id, user_id, equipment_id, start_date, end_date, status)
VALUES ('54000000-0000-4000-8000-000000000001', '51000000-0000-4000-8000-000000000002',
        '52000000-0000-4000-8000-000000000002', now() + interval '1 day', now() + interval '2 days', 'ready');

INSERT INTO public.special_loan_requests (
    id, borrower_name, external_borrower_name, equipment_type_name, quantity, loan_date, return_date, purpose, created_by
)
VALUES ('55000000-0000-4000-8000-000000000001', 'Archive fixture', 'Archive fixture',
        'Archive fixture type', 2, current_date, current_date + 1, 'Archive test',
        '51000000-0000-4000-8000-000000000001');

INSERT INTO public.notifications (id, user_id, type, title, created_at)
VALUES
    ('56000000-0000-4000-8000-000000000001', '51000000-0000-4000-8000-000000000002',
     'general', 'Archive fixture expired', now() - interval '31 days'),
    ('56000000-0000-4000-8000-000000000002', '51000000-0000-4000-8000-000000000002',
     'general', 'Archive fixture exact cutoff', now() - interval '30 days'),
    ('56000000-0000-4000-8000-000000000003', '51000000-0000-4000-8000-000000000002',
     'reservation', 'Archive fixture recent active notice', now() - interval '1 day');

UPDATE public.system_config
SET archive_notifications_after_days = 0, last_archived_at = NULL
WHERE id = 1;

SET LOCAL ROLE service_role;
DO $$
BEGIN
    BEGIN
        PERFORM public.run_data_archive('51000000-0000-4000-8000-000000000001');
        RAISE EXCEPTION 'An invalid retention policy must stop the archive';
    EXCEPTION WHEN invalid_parameter_value THEN
        NULL;
    END;
    ASSERT (SELECT last_archived_at IS NULL FROM public.system_config WHERE id = 1);
    ASSERT EXISTS (SELECT 1 FROM public.notifications WHERE id = '56000000-0000-4000-8000-000000000001');
    ASSERT NOT EXISTS (SELECT 1 FROM public.staff_activity_log WHERE target_id = 'notification_archive'
                       AND staff_id = '51000000-0000-4000-8000-000000000001');
END;
$$;
RESET ROLE;

UPDATE public.system_config SET archive_notifications_after_days = 30, archive_enabled = false WHERE id = 1;

-- Force the audit insert to fail after an authorized purge has begun.
ALTER TABLE public.staff_activity_log ADD CONSTRAINT archive_audit_failure_fixture
CHECK (target_id <> 'notification_archive') NOT VALID;
SET LOCAL ROLE service_role;
DO $$
DECLARE
    failed_constraint text;
BEGIN
    BEGIN
        PERFORM public.run_data_archive('51000000-0000-4000-8000-000000000001');
        RAISE EXCEPTION 'The fixture must reject the audit row';
    EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS failed_constraint = CONSTRAINT_NAME;
        ASSERT failed_constraint = 'archive_audit_failure_fixture';
    END;
    ASSERT (SELECT last_archived_at IS NULL FROM public.system_config WHERE id = 1);
    ASSERT EXISTS (SELECT 1 FROM public.notifications WHERE id = '56000000-0000-4000-8000-000000000001'),
        'An audit failure must roll back the purge';
END;
$$;
RESET ROLE;
ALTER TABLE public.staff_activity_log DROP CONSTRAINT archive_audit_failure_fixture;

SET LOCAL ROLE service_role;
DO $$
DECLARE
    actor_id CONSTANT uuid := '51000000-0000-4000-8000-000000000001';
    expected_deleted bigint;
    result jsonb;
BEGIN
    SELECT count(*) INTO expected_deleted FROM public.notifications WHERE created_at < now() - interval '30 days';
    result := public.run_data_archive(actor_id);

    ASSERT (result->>'deleted_notifications')::bigint = expected_deleted;
    ASSERT (SELECT last_archived_at = (result->>'archived_at')::timestamptz FROM public.system_config WHERE id = 1);
    ASSERT NOT EXISTS (SELECT 1 FROM public.notifications WHERE id = '56000000-0000-4000-8000-000000000001');
    ASSERT (SELECT count(*) = 2 FROM public.notifications
            WHERE id IN ('56000000-0000-4000-8000-000000000002', '56000000-0000-4000-8000-000000000003')),
        'The cutoff instant and newer notifications must survive';

    ASSERT (SELECT status = 'approved' FROM public."loanRequests" WHERE id = '53000000-0000-4000-8000-000000000001');
    ASSERT (SELECT status = 'ready' FROM public.reservations WHERE id = '54000000-0000-4000-8000-000000000001');
    ASSERT (SELECT status = 'active' FROM public.special_loan_requests WHERE id = '55000000-0000-4000-8000-000000000001');
    ASSERT (SELECT status = 'borrowed' FROM public.equipment WHERE id = '52000000-0000-4000-8000-000000000001');
    ASSERT (SELECT CASE WHEN 'reserved' = ANY(enum_range(NULL::public.equipment_status)::text[])
        THEN status::text = 'reserved' ELSE status::text IN ('ready', 'active') END
        FROM public.equipment WHERE id = '52000000-0000-4000-8000-000000000002');
    ASSERT (SELECT count(*) = 2 FROM public.profiles
            WHERE id IN ('51000000-0000-4000-8000-000000000001', '51000000-0000-4000-8000-000000000002'));
    ASSERT (SELECT count(*) = 1 FROM public.staff_activity_log
            WHERE staff_id = actor_id AND action_type = 'hard_delete_notifications'
              AND target_id = 'notification_archive'
              AND (details->>'deleted_notifications')::bigint = expected_deleted
              AND details->>'retention_days' = '30'),
        'The audit actor, count and retention must match the actual purge';
END;
$$;
RESET ROLE;

ROLLBACK;
\echo Archive authorization, retention and active-record assertions passed.
