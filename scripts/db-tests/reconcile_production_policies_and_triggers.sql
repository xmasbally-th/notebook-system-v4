-- Run on a disposable schema after the reconciliation. Fixture writes roll back.
\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;
BEGIN;

INSERT INTO auth.users (id, email) VALUES
    ('d1110000-0000-4000-8000-000000000001', 'reconcile-admin@example.invalid'),
    ('d1110000-0000-4000-8000-000000000002', 'reconcile-member@example.invalid'),
    ('d1110000-0000-4000-8000-000000000003', 'reconcile-pending@example.invalid');
UPDATE public.profiles SET status = 'approved', role = 'admin' WHERE id = 'd1110000-0000-4000-8000-000000000001';
UPDATE public.profiles SET status = 'approved' WHERE id = 'd1110000-0000-4000-8000-000000000002';
UPDATE public.profiles SET role = 'admin' WHERE id = 'd1110000-0000-4000-8000-000000000003';
\ir fixtures/verify_fixture_borrower_types.sql
SELECT pg_temp.verify_fixture_borrower_types(ARRAY[
    'd1110000-0000-4000-8000-000000000001', 'd1110000-0000-4000-8000-000000000002'
]::uuid[]);

INSERT INTO public.equipment(id, equipment_number, name)
VALUES ('d1110000-0000-4000-8000-000000000004', 'QA-RECONCILE', 'Reconciliation fixture');
INSERT INTO public.notification_type_settings(type) VALUES ('qa-reconcile');
UPDATE public.system_config SET document_logo_url = '/qa-reconciliation-logo.png' WHERE id = 1;

DO $$
DECLARE
    administrator constant uuid := 'd1110000-0000-4000-8000-000000000001';
    member constant uuid := 'd1110000-0000-4000-8000-000000000002';
    pending constant uuid := 'd1110000-0000-4000-8000-000000000003';
    device constant uuid := 'd1110000-0000-4000-8000-000000000004';
    first_booking constant uuid := 'd1110000-0000-4000-8000-000000000005';
    second_booking constant uuid := 'd1110000-0000-4000-8000-000000000006';
    saved_until timestamptz;
BEGIN
    ASSERT (SELECT count(*) = 1 FROM pg_trigger
        WHERE tgrelid = 'public.reservations'::regclass AND NOT tgisinternal
        AND tgname IN ('check_reservation_overlap', 'trg_check_reservation_overlap'));
    ASSERT (SELECT count(*) = 1 FROM pg_trigger
        WHERE tgrelid = 'public.reservations'::regclass AND NOT tgisinternal
        AND tgname IN ('on_reservation_status_change', 'trg_notify_reservation_status_change'));
    ASSERT NOT EXISTS (SELECT FROM pg_policies WHERE schemaname = 'public'
        AND (policyname LIKE '% %' OR policyname IN ('equipment_all_staff', 'logs_all_staff', 'notifications_insert_system', 'notifications_insert_staff')));
    ASSERT NOT has_table_privilege('anon', 'public.system_config', 'SELECT');
    ASSERT NOT has_table_privilege('authenticated', 'public.notifications', 'INSERT');

    SET LOCAL ROLE anon;
    ASSERT NOT EXISTS (SELECT FROM public.equipment WHERE id = device);
    ASSERT public.get_public_system_config()->>'document_logo_url' = '/qa-reconciliation-logo.png';
    ASSERT NOT public.get_public_system_config() ?| ARRAY['welpru_api_key', 'discord_webhook_url', 'admin_welpru_ids'];
    RESET ROLE;

    SET LOCAL ROLE authenticated;
    PERFORM set_config('request.jwt.claim.sub', pending::text, true);
    ASSERT public.get_my_role() IS NULL;
    ASSERT EXISTS (SELECT FROM public.profiles WHERE id = pending);
    ASSERT NOT EXISTS (SELECT FROM public.equipment WHERE id = device);
    UPDATE public.notification_type_settings SET enabled = false WHERE type = 'qa-reconcile';
    ASSERT NOT FOUND;

    PERFORM set_config('request.jwt.claim.sub', member::text, true);
    ASSERT EXISTS (SELECT FROM public.equipment WHERE id = device);
    ASSERT NOT EXISTS (SELECT FROM public.system_config WHERE id = 1);
    ASSERT EXISTS (SELECT FROM public.notification_type_settings WHERE type = 'qa-reconcile');
    UPDATE public.notification_type_settings SET enabled = false WHERE type = 'qa-reconcile';
    ASSERT NOT FOUND;

    PERFORM set_config('request.jwt.claim.sub', administrator::text, true);
    ASSERT EXISTS (SELECT FROM public.system_config WHERE id = 1);
    UPDATE public.notification_type_settings SET enabled = false WHERE type = 'qa-reconcile';
    ASSERT FOUND;
    RESET ROLE;

    -- Calendar-only rows created by the legacy app have independent clock fields.
    INSERT INTO public.reservations (id, user_id, equipment_id, start_date, end_date, pickup_time, return_time, status)
    VALUES (first_booking, member, device, '2099-11-01 00:00+07', '2099-11-01 00:00+07', '09:00', '11:00', 'pending'),
           (second_booking, administrator, device, '2099-11-01 00:00+07', '2099-11-01 00:00+07', '11:00', '13:00', 'pending');

    BEGIN
        UPDATE public.reservations SET pickup_time = '10:30' WHERE id = second_booking;
        RAISE ASSERT_FAILURE USING MESSAGE = 'Time-field-only edit must detect overlap';
    EXCEPTION WHEN raise_exception THEN
        ASSERT SQLERRM LIKE 'OVERLAP_RESERVATION:%';
    END;

    BEGIN
        INSERT INTO public."loanRequests" (user_id, equipment_id, start_date, end_date, return_time, status)
        VALUES (administrator, device, '2099-11-01 08:00+07', '2099-11-01 00:00+07', '09:30', 'pending');
        RAISE ASSERT_FAILURE USING MESSAGE = 'Loans must check the stored return time';
    EXCEPTION WHEN raise_exception THEN
        ASSERT SQLERRM LIKE 'OVERLAP_LOAN:%';
    END;

    UPDATE public.reservations SET status = 'approved' WHERE id = first_booking;
    UPDATE public.reservations SET status = 'approved' WHERE id = first_booking;
    ASSERT (SELECT count(*) = 1 FROM public.notifications WHERE user_id = member AND related_entity_id = first_booking);

    INSERT INTO public.notifications(user_id, type, title)
    SELECT member, type, 'Scheduled fixture'
    FROM unnest(ARRAY['loan_due_soon', 'loan_overdue', 'reservation_expired']) AS types(type);
    INSERT INTO public.data_backups(table_name, original_id, data, deleted_by)
    VALUES ('equipment', device, '{}'::jsonb, administrator) RETURNING restore_until INTO saved_until;
    ASSERT saved_until IS NOT NULL;
END;
$$;

ROLLBACK;
\echo Reconciled catalog, approved-user access, booking slots, notification types and data backup assertions passed.
