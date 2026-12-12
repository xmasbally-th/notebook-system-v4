-- Run on a disposable local PostgreSQL fixture with local socket access.
\set ON_ERROR_STOP on
CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA extensions;
SET search_path = public, extensions;
SET plpgsql.check_asserts = on;

DO $$
DECLARE
    mutation oid := to_regprocedure('public.admin_change_reservation_atomic(uuid,uuid,text,timestamptz,text,jsonb)');
BEGIN
    ASSERT mutation IS NOT NULL, 'Admin reservation mutations must compare the displayed snapshot in one transaction';
    ASSERT NOT has_function_privilege('anon', mutation, 'EXECUTE');
    ASSERT NOT has_function_privilege('authenticated', mutation, 'EXECUTE');
    ASSERT has_function_privilege('service_role', mutation, 'EXECUTE');
    ASSERT (SELECT NOT prosecdef FROM pg_proc WHERE oid = mutation);
END;
$$;

BEGIN;
INSERT INTO auth.users (id, email) VALUES
    ('81000000-0000-4000-8000-000000000001', 'reservation-admin@example.invalid'),
    ('81000000-0000-4000-8000-000000000002', 'reservation-staff@example.invalid'),
    ('81000000-0000-4000-8000-000000000003', 'reservation-borrower@example.invalid');
UPDATE public.profiles SET status = 'approved', role = 'admin' WHERE id = '81000000-0000-4000-8000-000000000001';
UPDATE public.profiles SET status = 'approved', role = 'staff' WHERE id = '81000000-0000-4000-8000-000000000002';
UPDATE public.profiles SET status = 'approved' WHERE id = '81000000-0000-4000-8000-000000000003';

\ir fixtures/verify_fixture_borrower_types.sql
SELECT pg_temp.verify_fixture_borrower_types(ARRAY['81000000-0000-4000-8000-000000000003']::uuid[]);

INSERT INTO public.equipment (id, equipment_number, name)
VALUES ('82000000-0000-4000-8000-000000000001', 'W03-PICKUP', 'Reservation pickup fixture'),
       ('82000000-0000-4000-8000-000000000002', 'W03-MULTI', 'Several reservations fixture'),
       ('82000000-0000-4000-8000-000000000003', 'W03-BORROW', 'Alternate active loan fixture');

-- Without a reserved label, the second hold must leave the original ready state intact.
UPDATE public.equipment SET status = 'ready' WHERE equipment_number = 'W03-MULTI';

INSERT INTO public.reservations (id, user_id, equipment_id, status, start_date, end_date, updated_at)
VALUES ('83000000-0000-4000-8000-000000000001', '81000000-0000-4000-8000-000000000003',
        '82000000-0000-4000-8000-000000000001', 'ready', now(), now() + interval '1 day', NULL),
       ('83000000-0000-4000-8000-000000000002', '81000000-0000-4000-8000-000000000003',
        '82000000-0000-4000-8000-000000000002', 'pending', now(), now() + interval '1 day', NULL),
       ('83000000-0000-4000-8000-000000000003', '81000000-0000-4000-8000-000000000003',
        '82000000-0000-4000-8000-000000000002', 'ready', now() + interval '3 days', now() + interval '4 days', NULL),
       ('83000000-0000-4000-8000-000000000004', '81000000-0000-4000-8000-000000000003',
        '82000000-0000-4000-8000-000000000003', 'ready', now() + interval '3 days', now() + interval '4 days', NULL);

INSERT INTO public."loanRequests" (user_id, equipment_id, status, start_date, end_date)
VALUES ('81000000-0000-4000-8000-000000000003', '82000000-0000-4000-8000-000000000003',
        'approved', now(), now() + interval '1 day');
COMMIT;

DO $$
DECLARE
    actor CONSTANT uuid := '81000000-0000-4000-8000-000000000001';
    staff CONSTANT uuid := '81000000-0000-4000-8000-000000000002';
    pickup_id CONSTANT uuid := '83000000-0000-4000-8000-000000000001';
    edit_id CONSTANT uuid := '83000000-0000-4000-8000-000000000002';
    other_id CONSTANT uuid := '83000000-0000-4000-8000-000000000003';
    borrowed_id CONSTANT uuid := '83000000-0000-4000-8000-000000000004';
    pending_cancel_id CONSTANT uuid := '83000000-0000-4000-8000-000000000006';
    pending_delete_id CONSTANT uuid := '83000000-0000-4000-8000-000000000007';
    multi_item CONSTANT uuid := '82000000-0000-4000-8000-000000000002';
    mutated_at timestamptz;
    linked_loan uuid;
    operation text;
    open_status text;
    pickup_notification_count bigint;
    deadline timestamptz;
    uses_reserved boolean := EXISTS (
        SELECT 1 FROM pg_enum WHERE enumtypid = 'public.equipment_status'::regtype AND enumlabel = 'reserved'
    );
BEGIN
    PERFORM public.admin_change_reservation_atomic(edit_id, actor, 'pending', NULL, 'edit', '{"pickupTime":"09:30"}');
    SELECT updated_at INTO STRICT mutated_at FROM public.reservations WHERE id = edit_id;
    ASSERT mutated_at IS NOT NULL;
    ASSERT (SELECT pickup_time = '09:30' AND status = 'pending' FROM public.reservations WHERE id = edit_id);
    ASSERT (SELECT count(*) = 1 FROM public.staff_activity_log WHERE target_id = edit_id::text AND
            action_type = 'edit_reservation' AND staff_id = actor AND details->'updated_fields' @> '["pickupTime"]');
    BEGIN
        PERFORM public.admin_change_reservation_atomic(edit_id, actor, 'pending', NULL, 'edit', '{"pickupTime":"10:30"}');
        RAISE EXCEPTION 'Same-status stale timestamp overwrote another edit';
    EXCEPTION WHEN SQLSTATE 'PT412' THEN
        NULL;
    END;
    ASSERT (SELECT pickup_time = '09:30' FROM public.reservations WHERE id = edit_id);

    PERFORM public.admin_change_reservation_atomic(edit_id, actor, 'pending', mutated_at, 'edit', '{"status":"approved"}');
    SELECT updated_at INTO STRICT mutated_at FROM public.reservations WHERE id = edit_id;
    ASSERT (SELECT status = 'approved' FROM public.reservations WHERE id = edit_id);
    ASSERT (SELECT count(*) = 1 FROM public.notifications WHERE related_entity_id = edit_id AND
            user_id = '81000000-0000-4000-8000-000000000003');
    PERFORM public.admin_change_reservation_atomic(edit_id, actor, 'approved', mutated_at, 'cancel', '{"reason":"Fixture cancellation"}');
    ASSERT (SELECT status = 'cancelled' FROM public.reservations WHERE id = edit_id);
    ASSERT (SELECT count(*) = 1 FROM public.staff_activity_log WHERE target_id = edit_id::text AND
            action_type = 'cancel_reservation' AND details->>'reason' = 'Fixture cancellation');
    ASSERT (SELECT status::text = CASE WHEN uses_reserved THEN 'reserved' ELSE 'ready' END
            FROM public.equipment WHERE id = multi_item), 'Another ready reservation kept its equipment hold';

    PERFORM public.admin_change_reservation_atomic(other_id, actor, 'ready', NULL, 'delete');
    ASSERT NOT EXISTS (SELECT 1 FROM public.reservations WHERE id = other_id);
    ASSERT (SELECT status = 'ready' FROM public.equipment WHERE id = multi_item);
    ASSERT (SELECT count(*) = 1 FROM public.staff_activity_log WHERE target_id = other_id::text AND
            action_type = 'soft_delete_data' AND details->>'action' = 'hard_delete_reservation');

    PERFORM public.admin_change_reservation_atomic(borrowed_id, actor, 'ready', NULL, 'cancel');
    ASSERT (SELECT status = 'borrowed' FROM public.equipment WHERE id = '82000000-0000-4000-8000-000000000003'),
        'Cancel must preserve a different active loan on the same equipment';

    SELECT count(*) INTO pickup_notification_count FROM public.notifications WHERE related_entity_id = pickup_id;
    PERFORM dblink_connect('w03_pickup', 'dbname=' || current_database() || ' application_name=w03_pickup');
    PERFORM dblink_connect('w03_edit', 'dbname=' || current_database() || ' application_name=w03_edit');
    PERFORM dblink_exec('w03_pickup', 'SET ROLE service_role');
    PERFORM dblink_exec('w03_edit', 'SET ROLE service_role');
    PERFORM dblink_exec('w03_pickup', 'SET statement_timeout = ''10s''');
    PERFORM dblink_exec('w03_edit', 'SET statement_timeout = ''10s''');
    PERFORM dblink_exec('w03_pickup', 'BEGIN');
    SELECT result.loan_id INTO STRICT linked_loan FROM dblink(
        'w03_pickup', format('SELECT loan_id FROM public.pickup_reservation_atomic(%L,%L)', pickup_id, staff)
    ) AS result(loan_id uuid);
    PERFORM dblink_send_query('w03_edit', format(
        'SELECT public.admin_change_reservation_atomic(%L,%L,''ready'',NULL,''cancel'')', pickup_id, actor
    ));
    deadline := clock_timestamp() + interval '5 seconds';
    LOOP
        PERFORM pg_stat_clear_snapshot();
        EXIT WHEN EXISTS (
            SELECT 1 FROM pg_stat_activity waiting
            JOIN pg_stat_activity blocking ON blocking.pid = ANY(pg_blocking_pids(waiting.pid))
            WHERE waiting.application_name = 'w03_edit' AND blocking.application_name = 'w03_pickup'
        );
        ASSERT clock_timestamp() < deadline, 'Admin cancellation did not wait for the pickup equipment lock';
        PERFORM pg_sleep(0.025);
    END LOOP;
    PERFORM dblink_exec('w03_pickup', 'COMMIT');
    BEGIN
        PERFORM * FROM dblink_get_result('w03_edit') AS result(outcome text);
        RAISE EXCEPTION 'Old Admin cancellation changed the handed-off reservation';
    EXCEPTION WHEN SQLSTATE 'PT412' THEN
        NULL;
    END;
    PERFORM dblink_disconnect('w03_edit');
    PERFORM dblink_disconnect('w03_pickup');

    FOREACH operation IN ARRAY ARRAY['edit', 'cancel', 'delete'] LOOP
        BEGIN
            PERFORM public.admin_change_reservation_atomic(pickup_id, actor, 'ready', NULL, operation,
                CASE WHEN operation = 'edit' THEN '{"status":"approved"}'::jsonb ELSE '{}'::jsonb END);
            RAISE EXCEPTION 'Old Admin % changed the handed-off reservation', operation;
        EXCEPTION WHEN SQLSTATE 'PT412' THEN
            NULL;
        END;
        BEGIN
            PERFORM public.admin_change_reservation_atomic(pickup_id, actor, 'completed',
                (SELECT updated_at FROM public.reservations WHERE id = pickup_id), operation);
            RAISE EXCEPTION 'Admin % changed a reservation linked to an active loan', operation;
        EXCEPTION WHEN SQLSTATE 'PT409' THEN
            NULL;
        END;
    END LOOP;
    ASSERT (SELECT status = 'completed' AND loan_id = linked_loan FROM public.reservations WHERE id = pickup_id);
    ASSERT (SELECT status = 'approved' FROM public."loanRequests" WHERE id = linked_loan);
    ASSERT (SELECT status = 'borrowed' FROM public.equipment WHERE id = '82000000-0000-4000-8000-000000000001');
    ASSERT NOT EXISTS (SELECT 1 FROM public.staff_activity_log WHERE target_id = pickup_id::text AND
                       action_type IN ('edit_reservation', 'cancel_reservation', 'soft_delete_data'));
    ASSERT (SELECT count(*) = pickup_notification_count FROM public.notifications WHERE related_entity_id = pickup_id);

    PERFORM public.return_loan_atomic(
        linked_loan, '82000000-0000-4000-8000-000000000001', 'good', NULL, staff, 'staff'
    );
    SELECT updated_at INTO STRICT mutated_at FROM public.reservations WHERE id = pickup_id;
    PERFORM public.admin_change_reservation_atomic(
        pickup_id, actor, 'completed', mutated_at, 'edit', '{"pickupTime":"10:00"}'
    );
    SELECT updated_at INTO STRICT mutated_at FROM public.reservations WHERE id = pickup_id;
    ASSERT (SELECT pickup_time = '10:00' AND status = 'completed' AND loan_id = linked_loan
            FROM public.reservations WHERE id = pickup_id), 'Admin can correct returned-loan reservation history';
    FOREACH open_status IN ARRAY ARRAY['pending', 'approved', 'ready'] LOOP
        BEGIN
            PERFORM public.admin_change_reservation_atomic(
                pickup_id, actor, 'completed', mutated_at, 'edit', jsonb_build_object('status', open_status)
            );
            RAISE EXCEPTION 'A reservation linked to a returned loan must never reopen as %', open_status;
        EXCEPTION WHEN SQLSTATE 'PT409' THEN
            NULL;
        END;
    END LOOP;
    ASSERT (SELECT count(*) = 1 FROM public.staff_activity_log WHERE target_id = pickup_id::text AND
            action_type = 'edit_reservation');
    ASSERT (SELECT status = 'ready' FROM public.equipment WHERE id = '82000000-0000-4000-8000-000000000001');
    PERFORM public.admin_change_reservation_atomic(pickup_id, actor, 'completed', mutated_at, 'delete');
    ASSERT NOT EXISTS (SELECT 1 FROM public.reservations WHERE id = pickup_id);
    ASSERT (SELECT status = 'returned' FROM public."loanRequests" WHERE id = linked_loan);

    -- The earlier pickup is committed before these inserts take the same borrower's advisory lock.
    INSERT INTO public.reservations (id, user_id, equipment_id, status, start_date, end_date, updated_at)
    VALUES (pending_cancel_id, '81000000-0000-4000-8000-000000000003', multi_item, 'pending',
            now() + interval '1 day', now() + interval '2 days', NULL),
           (pending_delete_id, '81000000-0000-4000-8000-000000000003', multi_item, 'pending',
            now() + interval '3 days', now() + interval '4 days', NULL);
    PERFORM public.admin_change_reservation_atomic(pending_cancel_id, actor, 'pending', NULL, 'cancel');
    PERFORM public.admin_change_reservation_atomic(pending_delete_id, actor, 'pending', NULL, 'delete');
    ASSERT (SELECT status = 'cancelled' FROM public.reservations WHERE id = pending_cancel_id);
    ASSERT NOT EXISTS (SELECT 1 FROM public.reservations WHERE id = pending_delete_id);
    ASSERT (SELECT status = 'ready' FROM public.equipment WHERE id = multi_item);
    ASSERT (SELECT count(*) = 2 FROM public.staff_activity_log
            WHERE (target_id = pending_cancel_id::text AND action_type = 'cancel_reservation')
               OR (target_id = pending_delete_id::text AND action_type = 'soft_delete_data'));
END;
$$;

BEGIN;
DO $$
DECLARE
    actor CONSTANT uuid := '81000000-0000-4000-8000-000000000001';
    item CONSTANT uuid := '82000000-0000-4000-8000-000000000002';
    audit_id CONSTANT uuid := '83000000-0000-4000-8000-000000000005';
BEGIN
    INSERT INTO public.reservations (id, user_id, equipment_id, status, start_date, end_date, updated_at)
    VALUES (audit_id, '81000000-0000-4000-8000-000000000003', item, 'pending', now(), now() + interval '1 day', NULL);
    ALTER TABLE public.staff_activity_log ADD CONSTRAINT w03_test_reject_audit
        CHECK (target_id <> '83000000-0000-4000-8000-000000000005') NOT VALID;
    BEGIN
        PERFORM public.admin_change_reservation_atomic(audit_id, actor, 'pending', NULL, 'edit', '{"status":"approved"}');
        RAISE EXCEPTION 'Reservation edit committed despite failed audit';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;
    ASSERT (SELECT status = 'pending' AND updated_at IS NULL FROM public.reservations WHERE id = audit_id);
    ASSERT (SELECT status = 'ready' FROM public.equipment WHERE id = item);
    ASSERT NOT EXISTS (SELECT 1 FROM public.notifications
        WHERE related_entity_id = audit_id AND user_id = '81000000-0000-4000-8000-000000000003');
END;
$$;
ROLLBACK;

DELETE FROM public.staff_activity_log WHERE staff_id IN (
    '81000000-0000-4000-8000-000000000001', '81000000-0000-4000-8000-000000000002');
DELETE FROM public.notification_events WHERE target_id IN (
    SELECT id FROM public."loanRequests" WHERE equipment_id::text LIKE '82000000-0000-4000-8000-00000000000%'
);
DELETE FROM public.notifications WHERE related_entity_id::text LIKE '83000000-0000-4000-8000-00000000000%';
DELETE FROM public.reservations WHERE equipment_id::text LIKE '82000000-0000-4000-8000-00000000000%';
DELETE FROM public."loanRequests" WHERE equipment_id::text LIKE '82000000-0000-4000-8000-00000000000%';
DELETE FROM public.equipment WHERE id::text LIKE '82000000-0000-4000-8000-00000000000%';
DELETE FROM public.profiles WHERE id::text LIKE '81000000-0000-4000-8000-00000000000%';
DELETE FROM auth.users WHERE id::text LIKE '81000000-0000-4000-8000-00000000000%';

\echo 'Admin reservation transition and pickup race assertions passed.'
