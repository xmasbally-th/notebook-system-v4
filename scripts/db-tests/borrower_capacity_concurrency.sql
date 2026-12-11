-- Run with psql as a superuser on a disposable database with local socket access.
\set ON_ERROR_STOP on
CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA extensions;
SET search_path = public, extensions;
SET plpgsql.check_asserts = on;

CREATE TEMP TABLE former_capacity AS
SELECT * FROM public.system_config WHERE id = 1;

BEGIN;
INSERT INTO auth.users (id, email)
SELECT format('72000000-0000-4000-8000-%s', lpad(n::text, 12, '0'))::uuid,
       format('capacity-fixture-%s@example.invalid', n)
FROM generate_series(1, 8) n;
UPDATE public.profiles SET status = 'approved'
WHERE id::text LIKE '72000000-0000-4000-8000-%';
\ir fixtures/verify_fixture_borrower_types.sql
SELECT pg_temp.verify_fixture_borrower_types(ARRAY(
    SELECT id FROM public.profiles WHERE id::text LIKE '72000000-0000-4000-8000-%'
      AND right(id::text, 1) NOT IN ('2', '5', '6')
));
SELECT pg_temp.verify_fixture_borrower_types(ARRAY['72000000-0000-4000-8000-000000000002']::uuid[], 'lecturer');
SELECT pg_temp.verify_fixture_borrower_types(ARRAY['72000000-0000-4000-8000-000000000005','72000000-0000-4000-8000-000000000006']::uuid[], 'staff');
UPDATE public.profiles SET role = 'staff'
WHERE id = '72000000-0000-4000-8000-000000000007';

INSERT INTO public.equipment_types (id, name) VALUES
    ('73000000-0000-4000-8000-000000000001', 'Capacity test type limited'),
    ('73000000-0000-4000-8000-000000000002', 'Capacity test type unrestricted');
INSERT INTO public.equipment (id, equipment_number, name, equipment_type_id)
SELECT format('74000000-0000-4000-8000-%s', lpad(n::text, 12, '0'))::uuid,
       format('CAPACITY-%s', n), format('Capacity fixture %s', n),
       CASE WHEN n IN (3, 4, 10) THEN '73000000-0000-4000-8000-000000000001'::uuid
            WHEN n IN (11, 12) THEN '73000000-0000-4000-8000-000000000002'::uuid
       END
FROM generate_series(1, 16) n;
UPDATE public.system_config SET
    loan_limits_by_type = '{
      "student": 1,
      "lecturer": {"max_items":4,"type_limits":{"73000000-0000-4000-8000-000000000001":1,"73000000-0000-4000-8000-000000000002":0}},
      "staff": {"max_items":0}
    }',
    max_reservations_per_user = 1
WHERE id = 1;
INSERT INTO public.reservations (id, user_id, equipment_id, start_date, end_date, status)
VALUES ('75000000-0000-4000-8000-000000000007', '72000000-0000-4000-8000-000000000004',
        '74000000-0000-4000-8000-000000000007', '2099-12-01 08:30+07', '2099-12-01 16:30+07', 'ready');
INSERT INTO public."loanRequests" (id, user_id, equipment_id, start_date, end_date, status)
VALUES ('75000000-0000-4000-8000-000000000013', '72000000-0000-4000-8000-000000000003',
        '74000000-0000-4000-8000-000000000013', '2099-12-01 08:30+07', '2099-12-01 16:30+07', 'rejected');
COMMIT;

-- Execute the real insert under the same caller role used by the Data API.
CREATE FUNCTION public.capacity_test_request(kind text, borrower integer, item integer)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER AS $$
DECLARE
    booking_id uuid := format('75000000-0000-4000-8000-%s', lpad(item::text, 12, '0'))::uuid;
    profile_id uuid := format('72000000-0000-4000-8000-%s', lpad(borrower::text, 12, '0'))::uuid;
    equipment_id uuid := format('74000000-0000-4000-8000-%s', lpad(item::text, 12, '0'))::uuid;
    error_detail text;
BEGIN
    IF kind = 'loan' THEN
        INSERT INTO public."loanRequests" (id, user_id, equipment_id, start_date, end_date, status)
        VALUES (booking_id, profile_id, equipment_id, '2099-12-01 08:30+07', '2099-12-01 16:30+07', 'pending');
    ELSE
        INSERT INTO public.reservations (id, user_id, equipment_id, start_date, end_date, status)
        VALUES (booking_id, profile_id, equipment_id, '2099-12-01 08:30+07', '2099-12-01 16:30+07', 'pending');
    END IF;
    RETURN 'ok';
EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS error_detail = PG_EXCEPTION_DETAIL;
    RETURN concat(SQLSTATE, ':', error_detail);
END;
$$;

CREATE FUNCTION pg_temp.capacity_test_actor(connection_name text, actor integer)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
    actor_id text := format('72000000-0000-4000-8000-%s', lpad(actor::text, 12, '0'));
BEGIN
    PERFORM dblink_exec(connection_name, 'SET ROLE authenticated');
    PERFORM dblink_exec(connection_name, format('SET request.jwt.claim.sub = %L', actor_id));
    PERFORM dblink_exec(connection_name, format('SET request.jwt.claims = %L',
        json_build_object('sub', actor_id, 'role', 'authenticated')::text));
END;
$$;

CREATE FUNCTION pg_temp.capacity_test_wait()
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
    deadline timestamptz := clock_timestamp() + interval '5 seconds';
BEGIN
    WHILE dblink_is_busy('second') = 1 LOOP
        PERFORM pg_stat_clear_snapshot();
        IF EXISTS (
            SELECT 1 FROM pg_stat_activity waiter
            JOIN pg_stat_activity blocker ON blocker.pid = ANY(pg_blocking_pids(waiter.pid))
            WHERE waiter.application_name = 'notebook_capacity_second'
              AND blocker.application_name = 'notebook_capacity_first'
        ) THEN
            RETURN true;
        END IF;
        IF clock_timestamp() >= deadline THEN
            RAISE EXCEPTION 'Concurrent capacity test did not settle';
        END IF;
        PERFORM pg_sleep(0.025);
    END LOOP;
    RETURN false;
END;
$$;

DO $$
DECLARE
    scenario record;
    outcome text;
    waited boolean;
    outcome_id uuid;
    borrower_id CONSTANT uuid := '72000000-0000-4000-8000-000000000005';
    staff_id CONSTANT uuid := '72000000-0000-4000-8000-000000000007';
BEGIN
    PERFORM dblink_connect('first', 'dbname=' || current_database() || ' application_name=notebook_capacity_first');
    PERFORM dblink_connect('second', 'dbname=' || current_database() || ' application_name=notebook_capacity_second');
    PERFORM dblink_connect('other_account', 'dbname=' || current_database() || ' application_name=notebook_capacity_other');
    PERFORM pg_temp.capacity_test_actor('other_account', 8);

    FOR scenario IN SELECT * FROM (VALUES
        ('loan', 1, 1, 2, 'BOOKING_CAPACITY_LOAN_TOTAL'),
        ('loan', 2, 3, 4, 'BOOKING_CAPACITY_LOAN_TYPE'),
        ('reservation', 3, 5, 6, 'BOOKING_CAPACITY_RESERVATION')
    ) AS cases(kind, borrower, first_item, second_item, detail) LOOP
        PERFORM pg_temp.capacity_test_actor('first', scenario.borrower);
        PERFORM pg_temp.capacity_test_actor('second', scenario.borrower);
        PERFORM dblink_exec('first', 'BEGIN');
        SELECT result INTO STRICT outcome FROM dblink('first', format(
            'SELECT public.capacity_test_request(%L, %s, %s)', scenario.kind, scenario.borrower, scenario.first_item
        )) AS r(result text);
        ASSERT outcome = 'ok', format('First %s needs to succeed: %s', scenario.detail, outcome);

        PERFORM dblink_send_query('second', format(
            'SELECT public.capacity_test_request(%L, %s, %s)', scenario.kind, scenario.borrower, scenario.second_item
        ));
        waited := pg_temp.capacity_test_wait();
        IF scenario.borrower = 1 THEN
            SELECT result INTO STRICT outcome FROM dblink('other_account',
                'SELECT public.capacity_test_request(''loan'', 8, 15)') AS r(result text);
            ASSERT outcome = 'ok', 'Another borrower can submit while the first borrower is locked';
        END IF;
        PERFORM dblink_exec('first', 'COMMIT');
        SELECT result INTO STRICT outcome FROM dblink_get_result('second') AS r(result text);
        PERFORM * FROM dblink_get_result('second') AS r(result text);
        ASSERT outcome = 'PT409:' || scenario.detail, format('Second %s returned %s', scenario.detail, outcome);
        ASSERT waited, 'The second request must wait for the first borrower transaction';
    END LOOP;

    ASSERT (SELECT count(*) = 3 FROM public."loanRequests"
            WHERE id::text LIKE '75000000-0000-4000-8000-%' AND status = 'pending');
    ASSERT (SELECT count(*) = 2 FROM public.reservations WHERE id::text LIKE '75000000-0000-4000-8000-%');
    ASSERT NOT EXISTS (
        SELECT 1 FROM public.notifications WHERE related_entity_id IN (
            '75000000-0000-4000-8000-000000000002', '75000000-0000-4000-8000-000000000004',
            '75000000-0000-4000-8000-000000000006'
        )
    ), 'Losing requests must not notify';

    PERFORM dblink_exec('first', 'SET ROLE service_role');
    PERFORM dblink_exec('first', 'RESET request.jwt.claim.sub');
    PERFORM dblink_exec('first', 'RESET request.jwt.claims');
    PERFORM pg_temp.capacity_test_actor('second', 4);
    PERFORM dblink_exec('first', 'BEGIN');
    SELECT loan_id INTO STRICT outcome_id FROM dblink('first', format(
        'SELECT loan_id FROM public.pickup_reservation_atomic(%L, %L)',
        '75000000-0000-4000-8000-000000000007', staff_id
    )) AS r(loan_id uuid);
    ASSERT outcome_id IS NOT NULL;
    PERFORM dblink_send_query('second', 'SELECT public.capacity_test_request(''loan'', 4, 8)');
    waited := pg_temp.capacity_test_wait();
    PERFORM dblink_exec('first', 'COMMIT');
    SELECT result INTO STRICT outcome FROM dblink_get_result('second') AS r(result text);
    PERFORM * FROM dblink_get_result('second') AS r(result text);
    ASSERT waited AND outcome = 'PT409:BOOKING_CAPACITY_LOAN_TOTAL',
        'An ordinary loan must count a pickup committed ahead of it';

    PERFORM pg_temp.capacity_test_actor('first', 7);
    PERFORM pg_temp.capacity_test_actor('second', 3);
    PERFORM dblink_exec('first', 'BEGIN');
    ASSERT dblink_exec('first', 'UPDATE public."loanRequests" SET status = ''pending''
        WHERE id = ''75000000-0000-4000-8000-000000000013''') = 'UPDATE 1';
    PERFORM dblink_send_query('second', 'SELECT public.capacity_test_request(''loan'', 3, 16)');
    waited := pg_temp.capacity_test_wait();
    PERFORM dblink_exec('first', 'COMMIT');
    SELECT result INTO STRICT outcome FROM dblink_get_result('second') AS r(result text);
    PERFORM * FROM dblink_get_result('second') AS r(result text);
    ASSERT waited AND outcome = 'PT409:BOOKING_CAPACITY_LOAN_TOTAL',
        'A staff reactivation committed first counts toward the next borrower request';

    PERFORM dblink_exec('first', 'SET ROLE service_role');
    PERFORM dblink_exec('first', 'RESET request.jwt.claim.sub');
    PERFORM dblink_exec('first', 'RESET request.jwt.claims');
    SELECT loan_id INTO STRICT outcome_id FROM dblink('first', format(
        'SELECT loan_id FROM public.create_counter_loan_atomic(%L, %L, %L, %L,
            NULL, NULL, NULL, ''Synthetic capacity fixture'', %L, ''16:30'')',
        '75000000-0000-4000-8000-000000000009', staff_id, '74000000-0000-4000-8000-000000000009',
        borrower_id, (now() AT TIME ZONE 'Asia/Bangkok')::date + 1
    )) AS r(loan_id uuid);
    ASSERT outcome_id = '75000000-0000-4000-8000-000000000009',
        'Staff handoff remains valid for a borrower with zero self-service allowance';

    PERFORM pg_temp.capacity_test_actor('second', 6);
    SELECT result INTO STRICT outcome FROM dblink('second',
        'SELECT public.capacity_test_request(''loan'', 6, 10)') AS r(result text);
    ASSERT outcome = 'PT409:BOOKING_CAPACITY_LOAN_TOTAL', 'Zero total allowance closes self-service';

    PERFORM pg_temp.capacity_test_actor('second', 2);
    SELECT result INTO STRICT outcome FROM dblink('second',
        'SELECT public.capacity_test_request(''loan'', 2, 11)') AS r(result text);
    ASSERT outcome = 'ok';
    SELECT result INTO STRICT outcome FROM dblink('second',
        'SELECT public.capacity_test_request(''loan'', 2, 12)') AS r(result text);
    ASSERT outcome = 'ok', 'Zero type allowance retains the legacy meaning of no separate cap';

    PERFORM dblink_exec('first', 'UPDATE public.system_config SET max_reservations_per_user = 0 WHERE id = 1');
    PERFORM pg_temp.capacity_test_actor('second', 6);
    SELECT result INTO STRICT outcome FROM dblink('second',
        'SELECT public.capacity_test_request(''reservation'', 6, 14)') AS r(result text);
    ASSERT outcome = 'PT409:BOOKING_CAPACITY_RESERVATION', 'Zero reservation allowance closes self-service';

    PERFORM dblink_exec('first', 'UPDATE public.system_config
        SET loan_limits_by_type = ''{"staff":{"max_items":"invalid"}}'' WHERE id = 1');
    SELECT result INTO STRICT outcome FROM dblink('second',
        'SELECT public.capacity_test_request(''loan'', 6, 10)') AS r(result text);
    ASSERT outcome = 'PT503:BOOKING_CAPACITY_CONFIG', 'An invalid configured count cannot permit an insert';

    PERFORM dblink_exec('first', 'UPDATE public.system_config SET loan_limits_by_type =
        ''{"staff":{"max_items":1,"type_limits":{"73000000-0000-4000-8000-000000000001":null}}}'' WHERE id = 1');
    SELECT result INTO STRICT outcome FROM dblink('second',
        'SELECT public.capacity_test_request(''loan'', 6, 10)') AS r(result text);
    ASSERT outcome = 'PT503:BOOKING_CAPACITY_CONFIG', 'An explicit invalid equipment type allowance cannot permit an insert';

    PERFORM dblink_exec('first', 'DELETE FROM public.system_config WHERE id = 1');
    SELECT result INTO STRICT outcome FROM dblink('second',
        'SELECT public.capacity_test_request(''reservation'', 6, 14)') AS r(result text);
    ASSERT outcome = 'PT503:BOOKING_CAPACITY_CONFIG', 'A missing config row cannot permit an insert';

    PERFORM dblink_disconnect('first');
    PERFORM dblink_disconnect('second');
    PERFORM dblink_disconnect('other_account');
    ASSERT NOT has_function_privilege('authenticated', 'public.enforce_borrower_booking_capacity()', 'EXECUTE'),
        'The capacity trigger must not be directly executable';
END;
$$;

BEGIN;
INSERT INTO public.system_config SELECT * FROM former_capacity;
DELETE FROM public.notifications WHERE user_id::text LIKE '72000000-0000-4000-8000-%'
    OR related_entity_id::text LIKE '72000000-0000-4000-8000-%'
    OR related_entity_id::text LIKE '75000000-0000-4000-8000-%';
DELETE FROM public.staff_activity_log WHERE target_id LIKE '75000000-0000-4000-8000-%';
DELETE FROM public.reservations WHERE id::text LIKE '75000000-0000-4000-8000-%';
DELETE FROM public."loanRequests" WHERE user_id::text LIKE '72000000-0000-4000-8000-%';
DELETE FROM public.equipment WHERE id::text LIKE '74000000-0000-4000-8000-%';
DELETE FROM public.equipment_types WHERE id::text LIKE '73000000-0000-4000-8000-%';
DELETE FROM public.profiles WHERE id::text LIKE '72000000-0000-4000-8000-%';
DELETE FROM auth.users WHERE id::text LIKE '72000000-0000-4000-8000-%';
DROP FUNCTION public.capacity_test_request(text, integer, integer);
COMMIT;
\echo Borrower capacity concurrency assertions passed.
