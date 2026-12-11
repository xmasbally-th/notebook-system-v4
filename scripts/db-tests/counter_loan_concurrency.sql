-- Run with psql as a superuser on a disposable database with local socket access.
\set ON_ERROR_STOP on
CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA extensions;
SET search_path = public, extensions;
SET plpgsql.check_asserts = on;

BEGIN;
INSERT INTO auth.users (id, email)
VALUES ('64000000-0000-4000-8000-000000000001', 'counter-race-operator@example.invalid'),
       ('64000000-0000-4000-8000-000000000002', 'counter-race-borrower@example.invalid');
UPDATE public.profiles SET status = 'approved', role = 'staff' WHERE id = '64000000-0000-4000-8000-000000000001';
UPDATE public.profiles SET status = 'approved' WHERE id = '64000000-0000-4000-8000-000000000002';
\ir fixtures/verify_fixture_borrower_types.sql
SELECT pg_temp.verify_fixture_borrower_types(ARRAY['64000000-0000-4000-8000-000000000002']::uuid[]);

INSERT INTO public.equipment (id, equipment_number, name)
VALUES ('65000000-0000-4000-8000-000000000001', 'COUNTER-RACE', 'Counter race fixture');
COMMIT;

CREATE FUNCTION pg_temp.wait_for_counter_lock() RETURNS void LANGUAGE plpgsql AS $$
DECLARE
    deadline timestamptz := clock_timestamp() + interval '5 seconds';
BEGIN
    LOOP
        PERFORM pg_stat_clear_snapshot();
        EXIT WHEN EXISTS (
            SELECT 1 FROM pg_stat_activity waiting
            JOIN pg_stat_activity blocking ON blocking.pid = ANY(pg_blocking_pids(waiting.pid))
            WHERE waiting.application_name = 'notebook_counter_second'
              AND blocking.application_name = 'notebook_counter_first'
        );
        IF clock_timestamp() > deadline THEN
            RAISE EXCEPTION 'The competing operation did not wait';
        END IF;
        PERFORM pg_sleep(0.025);
    END LOOP;
END;
$$;

DO $$
DECLARE
    operator_id CONSTANT uuid := '64000000-0000-4000-8000-000000000001';
    customer_id CONSTANT uuid := '64000000-0000-4000-8000-000000000002';
    equipment_id CONSTANT uuid := '65000000-0000-4000-8000-000000000001';
    first_loan_id CONSTANT uuid := '66000000-0000-4000-8000-000000000001';
    next_loan_id CONSTANT uuid := '66000000-0000-4000-8000-000000000002';
    due_day CONSTANT date := (now() AT TIME ZONE 'Asia/Bangkok')::date + 3;
    checkout_sql CONSTANT text := 'SELECT applied, loan_id FROM public.create_counter_loan_atomic(
        %L, %L, %L, %L, NULL, NULL, NULL, ''Synthetic race fixture'', %L, ''16:30''
    )';
    initial_request text;
    outcome record;
BEGIN
    PERFORM dblink_connect('first', 'dbname=' || current_database() || ' application_name=notebook_counter_first');
    PERFORM dblink_connect('second', 'dbname=' || current_database() || ' application_name=notebook_counter_second');
    PERFORM dblink_exec('first', 'SET ROLE service_role');
    PERFORM dblink_exec('second', 'SET ROLE service_role');

    initial_request := format(checkout_sql, first_loan_id, operator_id, equipment_id, customer_id, due_day);
    PERFORM dblink_exec('first', 'BEGIN');
    SELECT * INTO STRICT outcome FROM dblink('first', initial_request) AS result(applied boolean, loan_id uuid);
    ASSERT outcome.applied AND outcome.loan_id = first_loan_id;

    PERFORM dblink_send_query('second', initial_request);
    PERFORM pg_temp.wait_for_counter_lock();
    PERFORM dblink_exec('first', 'COMMIT');
    SELECT * INTO STRICT outcome FROM dblink_get_result('second') AS result(applied boolean, loan_id uuid);
    PERFORM * FROM dblink_get_result('second') AS result(applied boolean, loan_id uuid);
    ASSERT NOT outcome.applied AND outcome.loan_id = first_loan_id;
    ASSERT (SELECT count(*) = 1 FROM public.staff_activity_log WHERE target_id = first_loan_id::text);

    PERFORM dblink_exec('first', 'BEGIN');
    SELECT * INTO STRICT outcome FROM dblink('first', format(
        'SELECT applied, return_condition FROM public.return_loan_atomic(%L, %L, %L, NULL, %L)',
        first_loan_id, equipment_id, 'good', operator_id
    )) AS result(applied boolean, condition text);
    ASSERT outcome.applied AND outcome.condition = 'good';

    PERFORM dblink_send_query('second', format(checkout_sql, next_loan_id, operator_id, equipment_id, customer_id, due_day));
    PERFORM pg_temp.wait_for_counter_lock();
    PERFORM dblink_exec('first', 'COMMIT');
    SELECT * INTO STRICT outcome FROM dblink_get_result('second') AS result(applied boolean, loan_id uuid);
    PERFORM * FROM dblink_get_result('second') AS result(applied boolean, loan_id uuid);
    ASSERT outcome.applied AND outcome.loan_id = next_loan_id, 'New handoff waits for the old return';
    ASSERT (SELECT status = 'returned' FROM public."loanRequests" WHERE id = first_loan_id);
    ASSERT (SELECT status = 'approved' FROM public."loanRequests" WHERE id = next_loan_id);
    ASSERT (SELECT status = 'borrowed' FROM public.equipment WHERE id = equipment_id);

    PERFORM dblink_disconnect('first');
    PERFORM dblink_disconnect('second');
END;
$$;

BEGIN;
DELETE FROM public.notifications WHERE related_entity_id IN (
    '64000000-0000-4000-8000-000000000001', '64000000-0000-4000-8000-000000000002',
    '66000000-0000-4000-8000-000000000001', '66000000-0000-4000-8000-000000000002'
);
DELETE FROM public.staff_activity_log
WHERE target_id IN ('66000000-0000-4000-8000-000000000001', '66000000-0000-4000-8000-000000000002');
DELETE FROM public."loanRequests"
WHERE id IN ('66000000-0000-4000-8000-000000000001', '66000000-0000-4000-8000-000000000002');
DELETE FROM public.equipment WHERE id = '65000000-0000-4000-8000-000000000001';
DELETE FROM public.profiles WHERE id IN ('64000000-0000-4000-8000-000000000001', '64000000-0000-4000-8000-000000000002');
DELETE FROM auth.users WHERE id IN ('64000000-0000-4000-8000-000000000001', '64000000-0000-4000-8000-000000000002');
COMMIT;
\echo Concurrent counter handoff assertions passed.
