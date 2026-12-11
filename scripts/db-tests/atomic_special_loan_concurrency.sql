-- Run as a superuser on a disposable local database with socket access.
\set ON_ERROR_STOP on
CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA extensions;
SET search_path = public, extensions;
SET plpgsql.check_asserts = on;

BEGIN;
INSERT INTO auth.users (id, email)
VALUES ('14000000-0000-4000-8000-000000000001', 'special-race-admin@example.invalid'),
       ('14000000-0000-4000-8000-000000000002', 'special-race-borrower@example.invalid');
UPDATE public.profiles SET role = 'admin', status = 'approved'
WHERE id = '14000000-0000-4000-8000-000000000001';
UPDATE public.profiles SET status = 'approved'
WHERE id = '14000000-0000-4000-8000-000000000002';
\ir fixtures/verify_fixture_borrower_types.sql
SELECT pg_temp.verify_fixture_borrower_types(ARRAY['14000000-0000-4000-8000-000000000002']::uuid[], 'lecturer');

INSERT INTO public.equipment_types (id, name)
VALUES ('24000000-0000-4000-8000-000000000001', 'Special loan race fixture type');
INSERT INTO public.equipment (id, equipment_number, name, equipment_type_id)
VALUES
  ('34000000-0000-4000-8000-000000000001', 'SP-RACE-1', 'Special race 1', '24000000-0000-4000-8000-000000000001'),
  ('34000000-0000-4000-8000-000000000002', 'SP-RACE-2', 'Special race 2', '24000000-0000-4000-8000-000000000001');
COMMIT;

CREATE FUNCTION pg_temp.wait_for_special_loan_lock() RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  deadline timestamptz := clock_timestamp() + interval '5 seconds';
BEGIN
  LOOP
    PERFORM pg_stat_clear_snapshot();
    EXIT WHEN EXISTS (
      SELECT 1 FROM pg_stat_activity waiting
      JOIN pg_stat_activity blocking ON blocking.pid = ANY(pg_blocking_pids(waiting.pid))
      WHERE waiting.application_name = 'notebook_special_race_second'
        AND blocking.application_name = 'notebook_special_race_first'
    );
    IF clock_timestamp() > deadline THEN
      RAISE EXCEPTION 'Second transaction did not wait on the first transaction';
    END IF;
    PERFORM pg_sleep(0.025);
  END LOOP;
END;
$$;

DO $$
DECLARE
  actor_id CONSTANT uuid := '14000000-0000-4000-8000-000000000001';
  borrower CONSTANT uuid := '14000000-0000-4000-8000-000000000002';
  type_id CONSTANT uuid := '24000000-0000-4000-8000-000000000001';
  equipment_one CONSTANT uuid := '34000000-0000-4000-8000-000000000001';
  equipment_two CONSTANT uuid := '34000000-0000-4000-8000-000000000002';
  request_one CONSTANT uuid := '44000000-0000-4000-8000-000000000001';
  request_two CONSTANT uuid := '44000000-0000-4000-8000-000000000002';
  quantity_request CONSTANT uuid := '44000000-0000-4000-8000-000000000003';
  create_query CONSTANT text := 'SELECT applied FROM public.create_special_loan_atomic(
    %L, %L, %L, NULL, NULL, NULL, %L, 2, %L, ''2026-12-01'', ''2026-12-01'', ''Fixture purpose'', NULL
  )';
  applied boolean;
  remote_sql text;
BEGIN
  PERFORM dblink_connect('first', 'dbname=' || current_database() || ' application_name=notebook_special_race_first');
  PERFORM dblink_connect('second', 'dbname=' || current_database() || ' application_name=notebook_special_race_second');
  PERFORM dblink_exec('first', 'SET ROLE service_role');
  PERFORM dblink_exec('second', 'SET ROLE service_role');

  PERFORM dblink_exec('first', 'BEGIN');
  SELECT result.applied INTO STRICT applied FROM dblink('first',
    format(create_query, request_one, actor_id, borrower, type_id, ARRAY[equipment_two,equipment_one])
  ) AS result(applied boolean);
  ASSERT applied;
  PERFORM dblink_send_query('second',
    format(create_query, request_two, actor_id, borrower, type_id, ARRAY[equipment_one,equipment_two])
  );
  PERFORM pg_temp.wait_for_special_loan_lock();
  PERFORM dblink_exec('first', 'COMMIT');
  PERFORM * FROM dblink_get_result('second', false) AS result(applied boolean);
  ASSERT NOT FOUND AND dblink_error_message('second') LIKE '%ช่วงวันที่เลือก%',
    'Competing special loan waits, then fails the overlap check';
  PERFORM * FROM dblink_get_result('second', false) AS result(applied boolean);
  ASSERT (SELECT count(*) = 1 FROM public.special_loan_requests WHERE id IN (request_one,request_two));

  PERFORM dblink_exec('first', 'BEGIN');
  SELECT result.applied INTO STRICT applied FROM dblink('first', format(
    'SELECT public.transition_special_loan_atomic(%L, %L, %L)', request_one, actor_id, 'returned'
  )) AS result(applied boolean);
  ASSERT applied;
  PERFORM dblink_send_query('second',
    format(create_query, request_two, actor_id, borrower, type_id, ARRAY[equipment_one,equipment_two])
  );
  PERFORM pg_temp.wait_for_special_loan_lock();
  PERFORM dblink_exec('first', 'COMMIT');
  SELECT result.applied INTO STRICT applied FROM dblink_get_result('second') AS result(applied boolean);
  PERFORM * FROM dblink_get_result('second') AS result(applied boolean);
  ASSERT applied, 'New special loan observes the committed return for both items';
  ASSERT (SELECT count(*) = 2 FROM public.equipment WHERE id IN (equipment_one,equipment_two) AND status = 'borrowed');

  remote_sql := format($statement$
    SELECT applied FROM public.create_special_loan_atomic(
      %L, %L, NULL, 'External fixture', 'Fixture org', NULL, %L, 8, NULL,
      '2026-12-01', '2026-12-01', 'Quantity-only fixture', NULL
    )
  $statement$, quantity_request, actor_id, type_id);
  PERFORM dblink_exec('first', 'BEGIN');
  SELECT result.applied INTO STRICT applied FROM dblink('first', remote_sql) AS result(applied boolean);
  ASSERT applied;
  PERFORM dblink_send_query('second', remote_sql);
  PERFORM pg_temp.wait_for_special_loan_lock();
  PERFORM dblink_exec('first', 'COMMIT');
  SELECT result.applied INTO STRICT applied FROM dblink_get_result('second') AS result(applied boolean);
  PERFORM * FROM dblink_get_result('second') AS result(applied boolean);
  ASSERT NOT applied, 'Concurrent quantity-only retry reuses the original request';

  PERFORM dblink_disconnect('first');
  PERFORM dblink_disconnect('second');
END;
$$;

BEGIN;
DELETE FROM public.notifications WHERE related_entity_id IN (
  '14000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-000000000002'
);
DELETE FROM public.special_loan_requests WHERE id IN (
  '44000000-0000-4000-8000-000000000001',
  '44000000-0000-4000-8000-000000000002',
  '44000000-0000-4000-8000-000000000003'
);
DELETE FROM public.equipment WHERE id IN ('34000000-0000-4000-8000-000000000001', '34000000-0000-4000-8000-000000000002');
DELETE FROM public.equipment_types WHERE id = '24000000-0000-4000-8000-000000000001';
DELETE FROM public.profiles WHERE id IN ('14000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-000000000002');
DELETE FROM auth.users WHERE id IN ('14000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-000000000002');
COMMIT;
\echo Concurrent special-loan assertions passed.
