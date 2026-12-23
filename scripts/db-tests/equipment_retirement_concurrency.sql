-- Run only on a disposable local PostgreSQL fixture with local socket access.
\set ON_ERROR_STOP on
CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA extensions;
SET search_path = public, extensions;
SET plpgsql.check_asserts = on;

BEGIN;
INSERT INTO auth.users (id, email) VALUES
    ('71000000-0000-4000-8000-000000000001', 'retirement-admin@example.invalid'),
    ('71000000-0000-4000-8000-000000000002', 'retirement-staff@example.invalid'),
    ('71000000-0000-4000-8000-000000000003', 'retirement-borrower@example.invalid');
UPDATE public.profiles SET status = 'approved', role = 'admin' WHERE id = '71000000-0000-4000-8000-000000000001';
UPDATE public.profiles SET status = 'approved', role = 'staff' WHERE id = '71000000-0000-4000-8000-000000000002';
UPDATE public.profiles SET status = 'approved' WHERE id = '71000000-0000-4000-8000-000000000003';
\ir fixtures/verify_fixture_borrower_types.sql
SELECT pg_temp.verify_fixture_borrower_types(ARRAY['71000000-0000-4000-8000-000000000003']::uuid[]);

INSERT INTO public.equipment_types (id, name)
VALUES ('75000000-0000-4000-8000-000000000001', 'Retirement special-loan fixture type');

INSERT INTO public.equipment (id, equipment_number, name)
VALUES ('72000000-0000-4000-8000-000000000001', 'RETIRE-FIRST', 'Retire first'),
       ('72000000-0000-4000-8000-000000000002', 'CHECKOUT-FIRST', 'Checkout first'),
       ('72000000-0000-4000-8000-000000000003', 'RETIRE-RESERVED', 'Reservation fixture'),
       ('72000000-0000-4000-8000-000000000004', 'RETIRE-AUDIT', 'Audit fixture'),
       ('72000000-0000-4000-8000-000000000005', 'RETIRE-NULL', 'Legacy state fixture'),
       ('72000000-0000-4000-8000-000000000006', 'RETIRE-SPECIAL', 'Special-loan fixture'),
       ('72000000-0000-4000-8000-000000000007', 'RETIRE-REPAIR', 'Damaged return and next pickup fixture'),
       ('72000000-0000-4000-8000-000000000008', 'AVAIL-RACE', 'Concurrent booking fixture');
-- Pin the before-state for both rollback checks, including on installations defaulting to active.
UPDATE public.equipment SET status = 'ready' WHERE id = '72000000-0000-4000-8000-000000000004';
UPDATE public.equipment SET is_active = NULL WHERE id = '72000000-0000-4000-8000-000000000005';
UPDATE public.equipment SET equipment_type_id = '75000000-0000-4000-8000-000000000001'
WHERE id IN ('72000000-0000-4000-8000-000000000001', '72000000-0000-4000-8000-000000000006');
INSERT INTO public.reservations (id, user_id, equipment_id, status, start_date, end_date)
VALUES ('73000000-0000-4000-8000-000000000001',
        '71000000-0000-4000-8000-000000000003', '72000000-0000-4000-8000-000000000003',
        'ready', now(), now() + interval '1 day'),
       ('73000000-0000-4000-8000-000000000002',
        '71000000-0000-4000-8000-000000000003', '72000000-0000-4000-8000-000000000007',
        'ready', now() - interval '1 hour', now() + interval '1 hour'),
       ('73000000-0000-4000-8000-000000000003',
        '71000000-0000-4000-8000-000000000003', '72000000-0000-4000-8000-000000000007',
        'ready', now() + interval '2 hours', now() + interval '3 hours');
COMMIT;

CREATE FUNCTION pg_temp.wait_for_retirement_lock() RETURNS void LANGUAGE plpgsql AS $$
DECLARE
    deadline timestamptz := clock_timestamp() + interval '5 seconds';
BEGIN
    LOOP
        PERFORM pg_stat_clear_snapshot();
        EXIT WHEN EXISTS (
            SELECT 1 FROM pg_stat_activity waiting
            JOIN pg_stat_activity blocking ON blocking.pid = ANY(pg_blocking_pids(waiting.pid))
            WHERE waiting.application_name = 'notebook_retirement_second'
              AND blocking.application_name = 'notebook_retirement_first'
        );
        IF clock_timestamp() > deadline THEN
            RAISE EXCEPTION 'The competing operation did not wait for the equipment lock';
        END IF;
        PERFORM pg_sleep(0.025);
    END LOOP;
END;
$$;

DO $$
DECLARE
    admin_id CONSTANT uuid := '71000000-0000-4000-8000-000000000001';
    staff_id CONSTANT uuid := '71000000-0000-4000-8000-000000000002';
    borrower_id CONSTANT uuid := '71000000-0000-4000-8000-000000000003';
    retired_first CONSTANT uuid := '72000000-0000-4000-8000-000000000001';
    checked_out_first CONSTANT uuid := '72000000-0000-4000-8000-000000000002';
    reserved_item CONSTANT uuid := '72000000-0000-4000-8000-000000000003';
    reserved_id CONSTANT uuid := '73000000-0000-4000-8000-000000000001';
    audit_item CONSTANT uuid := '72000000-0000-4000-8000-000000000004';
    denied_loan CONSTANT uuid := '74000000-0000-4000-8000-000000000001';
    winning_loan CONSTANT uuid := '74000000-0000-4000-8000-000000000002';
    legacy_item CONSTANT uuid := '72000000-0000-4000-8000-000000000005';
    special_item CONSTANT uuid := '72000000-0000-4000-8000-000000000006';
    special_type CONSTANT uuid := '75000000-0000-4000-8000-000000000001';
    special_id CONSTANT uuid := '76000000-0000-4000-8000-000000000001';
    repaired_item CONSTANT uuid := '72000000-0000-4000-8000-000000000007';
    changing_item CONSTANT uuid := '72000000-0000-4000-8000-000000000008';
    booking_table text;
    detail text;
    damaged_pickup CONSTANT uuid := '73000000-0000-4000-8000-000000000002';
    next_pickup CONSTANT uuid := '73000000-0000-4000-8000-000000000003';
    due_day CONSTANT date := (now() AT TIME ZONE 'Asia/Bangkok')::date + 3;
    checkout_sql CONSTANT text := 'SELECT applied, loan_id FROM public.create_counter_loan_atomic(
        %L, %L, %L, %L, NULL, NULL, NULL, ''Synthetic retirement fixture'', %L, ''16:30''
    )';
    retire_sql CONSTANT text := 'SELECT applied, equipment_id FROM public.retire_equipment_atomic(%L, %L)';
    outcome record;
BEGIN
    ASSERT NOT has_function_privilege('authenticated', 'public.retire_equipment_atomic(uuid,uuid)', 'EXECUTE');
    ASSERT has_function_privilege('service_role', 'public.retire_equipment_atomic(uuid,uuid)', 'EXECUTE');
    BEGIN
        PERFORM public.retire_equipment_atomic(audit_item, staff_id);
        RAISE EXCEPTION 'Staff must not retire equipment';
    EXCEPTION WHEN insufficient_privilege THEN
        NULL;
    END;
    ASSERT (SELECT status = 'ready' AND is_active FROM public.equipment WHERE id = audit_item);

    PERFORM dblink_connect('first', 'dbname=' || current_database() || ' application_name=notebook_retirement_first');
    PERFORM dblink_connect('second', 'dbname=' || current_database() || ' application_name=notebook_retirement_second');
    PERFORM dblink_exec('first', 'SET ROLE service_role');
    PERFORM dblink_exec('second', 'SET ROLE service_role');

    -- Let the booking see a ready item, then finish the status change
    -- only after the booking has started waiting for that same row.
    FOREACH booking_table IN ARRAY ARRAY['loanRequests', 'reservations'] LOOP
        PERFORM dblink_exec('first', format('UPDATE public.equipment SET status=''ready'' WHERE id=%L', changing_item));
        PERFORM dblink_exec('first', 'BEGIN');
        PERFORM dblink_exec('first', format('UPDATE public.equipment SET status=''maintenance'' WHERE id=%L', changing_item));
        PERFORM dblink_send_query('second', format(
            'INSERT INTO public.%I(user_id,equipment_id,status,start_date,end_date)
             VALUES (%L,%L,''pending'',now(),now()+interval ''1 day'') RETURNING id',
            booking_table, borrower_id, changing_item));
        PERFORM pg_temp.wait_for_retirement_lock();
        PERFORM dblink_exec('first', 'COMMIT');
        BEGIN
            PERFORM * FROM dblink_get_result('second') AS result(id uuid);
            RAISE ASSERT_FAILURE USING MESSAGE = 'Booking ignored committed maintenance state';
        EXCEPTION WHEN SQLSTATE 'PT409' THEN
            GET STACKED DIAGNOSTICS detail = PG_EXCEPTION_DETAIL;
            ASSERT detail = 'BOOKING_EQUIPMENT_UNAVAILABLE';
        END;
        PERFORM * FROM dblink_get_result('second') AS result(id uuid);
    END LOOP;
    ASSERT NOT EXISTS (SELECT FROM public."loanRequests" WHERE equipment_id=changing_item);
    ASSERT NOT EXISTS (SELECT FROM public.reservations WHERE equipment_id=changing_item);

    PERFORM dblink_exec('first', 'BEGIN');
    SELECT * INTO STRICT outcome FROM dblink('first', format(retire_sql, retired_first, admin_id))
        AS result(applied boolean, equipment_id uuid);
    ASSERT outcome.applied AND outcome.equipment_id = retired_first;
    PERFORM dblink_send_query('second', format(checkout_sql, denied_loan, staff_id, retired_first, borrower_id, due_day));
    PERFORM pg_temp.wait_for_retirement_lock();
    PERFORM dblink_exec('first', 'COMMIT');
    BEGIN
        PERFORM * FROM dblink_get_result('second') AS result(applied boolean, loan_id uuid);
        RAISE EXCEPTION 'Retired equipment must not be handed off';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN
        NULL;
    END;
    PERFORM * FROM dblink_get_result('second') AS result(applied boolean, loan_id uuid);
    SELECT * INTO STRICT outcome FROM public.retire_equipment_atomic(retired_first, admin_id);
    ASSERT NOT outcome.applied AND outcome.equipment_id = retired_first;
    ASSERT NOT EXISTS (SELECT 1 FROM public."loanRequests" WHERE id = denied_loan);
    ASSERT (SELECT status = 'retired' AND NOT is_active FROM public.equipment WHERE id = retired_first);
    ASSERT (SELECT count(*) = 1 FROM public.staff_activity_log WHERE target_id = retired_first::text);

    PERFORM dblink_exec('first', 'BEGIN');
    SELECT * INTO STRICT outcome FROM dblink('first', format(
        checkout_sql, winning_loan, staff_id, checked_out_first, borrower_id, due_day
    )) AS result(applied boolean, loan_id uuid);
    ASSERT outcome.applied AND outcome.loan_id = winning_loan;
    PERFORM dblink_send_query('second', format(retire_sql, checked_out_first, admin_id));
    PERFORM pg_temp.wait_for_retirement_lock();
    PERFORM dblink_exec('first', 'COMMIT');
    BEGIN
        PERFORM * FROM dblink_get_result('second') AS result(applied boolean, equipment_id uuid);
        RAISE EXCEPTION 'Borrowed equipment must not be retired';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN
        NULL;
    END;
    PERFORM * FROM dblink_get_result('second') AS result(applied boolean, equipment_id uuid);
    ASSERT (SELECT status = 'borrowed' AND is_active FROM public.equipment WHERE id = checked_out_first);
    ASSERT (SELECT count(*) = 1 FROM public."loanRequests" WHERE equipment_id = checked_out_first);

    BEGIN
        PERFORM public.retire_equipment_atomic(reserved_item, admin_id);
        RAISE EXCEPTION 'A ready reservation must prevent retirement';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN
        NULL;
    END;
    SELECT * INTO STRICT outcome FROM public.pickup_reservation_atomic(reserved_id, staff_id);
    ASSERT outcome.applied;
    ASSERT (SELECT status = 'borrowed' FROM public.equipment WHERE id = reserved_item);

    BEGIN
        INSERT INTO public.reservations (user_id, equipment_id, status, start_date, end_date)
        VALUES (borrower_id, retired_first, 'pending', now(), now() + interval '1 day');
        RAISE EXCEPTION 'Opening an active reservation for retired equipment must fail';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN
        NULL;
    END;
    BEGIN
        PERFORM public.set_equipment_availability_atomic(checked_out_first, admin_id, 'ready', true, 'maintenance', true);
        RAISE EXCEPTION 'The stale status edit must fail';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN
        NULL;
    END;

    BEGIN
        UPDATE public.equipment SET status = 'ready' WHERE id = retired_first;
        RAISE EXCEPTION 'A status-only legacy write must not reopen a retired item';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN
        NULL;
    END;
    BEGIN
        PERFORM public.create_special_loan_atomic(special_id, admin_id, borrower_id, NULL, NULL, NULL,
            special_type, 1, ARRAY[retired_first], due_day, due_day, 'Special retired fixture', NULL);
        RAISE EXCEPTION 'A retired equipment item must not enter a special loan';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN
        NULL;
    END;
    PERFORM public.set_equipment_availability_atomic(retired_first, admin_id, 'retired', false, 'ready', true);
    ASSERT (SELECT status = 'ready' AND is_active FROM public.equipment WHERE id = retired_first);

    PERFORM public.create_special_loan_atomic(special_id, admin_id, borrower_id, NULL, NULL, NULL,
        special_type, 1, ARRAY[special_item], due_day, due_day, 'Special active fixture', NULL);
    BEGIN
        PERFORM public.retire_equipment_atomic(special_item, admin_id);
        RAISE EXCEPTION 'An active special loan must prevent retirement';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN
        NULL;
    END;

    INSERT INTO public.reservations (user_id, equipment_id, status, start_date, end_date)
    VALUES (borrower_id, legacy_item, 'pending', now(), now() + interval '1 day');
    ASSERT (SELECT is_active IS NULL FROM public.equipment WHERE id = legacy_item);
    BEGIN
        PERFORM public.retire_equipment_atomic(legacy_item, admin_id);
        RAISE EXCEPTION 'A pending reservation must prevent retirement';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN
        NULL;
    END;
    SELECT * INTO STRICT outcome FROM public.pickup_reservation_atomic(damaged_pickup, staff_id);
    ASSERT outcome.applied;
    PERFORM public.return_loan_atomic(outcome.loan_id, repaired_item, 'damaged', NULL, staff_id);
    ASSERT (SELECT status = 'maintenance' FROM public.equipment WHERE id = repaired_item);
    ASSERT (SELECT status = 'ready' FROM public.reservations WHERE id = next_pickup);
    BEGIN
        PERFORM public.set_equipment_availability_atomic(repaired_item, admin_id, 'maintenance', true, 'ready', false);
        RAISE EXCEPTION 'Marking repaired equipment unavailable would block its next reservation';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN
        NULL;
    END;
    PERFORM public.set_equipment_availability_atomic(repaired_item, admin_id, 'maintenance', true, 'ready', true);
    SELECT * INTO STRICT outcome FROM public.pickup_reservation_atomic(next_pickup, staff_id);
    ASSERT outcome.applied;
    ASSERT (SELECT status = 'borrowed' FROM public.equipment WHERE id = repaired_item);
    PERFORM dblink_disconnect('first');
    PERFORM dblink_disconnect('second');
END;
$$;

CREATE FUNCTION pg_temp.reject_retirement_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Synthetic retirement audit error' USING ERRCODE='P0004';
END;
$$;
CREATE TRIGGER test_retirement_audit_failure BEFORE INSERT ON public.staff_activity_log
FOR EACH ROW WHEN (NEW.target_id = '72000000-0000-4000-8000-000000000004')
EXECUTE FUNCTION pg_temp.reject_retirement_audit();

DO $$
BEGIN
    BEGIN
        PERFORM public.retire_equipment_atomic('72000000-0000-4000-8000-000000000004', '71000000-0000-4000-8000-000000000001');
        RAISE EXCEPTION 'Retirement without an audit record must fail';
    EXCEPTION WHEN SQLSTATE 'P0004' THEN
        NULL;
    END;
    ASSERT (SELECT status = 'ready' AND is_active FROM public.equipment WHERE id = '72000000-0000-4000-8000-000000000004');
    ASSERT NOT EXISTS (SELECT 1 FROM public.staff_activity_log WHERE target_id = '72000000-0000-4000-8000-000000000004');
END;
$$;

DROP TRIGGER test_retirement_audit_failure ON public.staff_activity_log;
BEGIN;
DELETE FROM public.notification_events WHERE target_id IN (
    SELECT id FROM public."loanRequests" WHERE equipment_id::text LIKE '72000000-0000-4000-8000-00000000000%'
    UNION ALL SELECT id FROM public.reservations WHERE equipment_id::text LIKE '72000000-0000-4000-8000-00000000000%'
);
DELETE FROM public.staff_activity_log WHERE staff_id::text LIKE '71000000-0000-4000-8000-00000000000%';
DELETE FROM public.reservations WHERE equipment_id::text LIKE '72000000-0000-4000-8000-00000000000%';
DELETE FROM public."loanRequests" WHERE equipment_id::text LIKE '72000000-0000-4000-8000-00000000000%';
DELETE FROM public.special_loan_requests WHERE id = '76000000-0000-4000-8000-000000000001';
DELETE FROM public.equipment WHERE id::text LIKE '72000000-0000-4000-8000-00000000000%';
DELETE FROM public.equipment_types WHERE id = '75000000-0000-4000-8000-000000000001';
DELETE FROM public.profiles WHERE id::text LIKE '71000000-0000-4000-8000-00000000000%';
DELETE FROM auth.users WHERE id::text LIKE '71000000-0000-4000-8000-00000000000%';
COMMIT;
\echo Equipment retirement and handoff assertions passed.
