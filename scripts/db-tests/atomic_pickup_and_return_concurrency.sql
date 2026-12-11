-- Run with psql as a superuser on a disposable local database.
-- Separate sessions must be able to connect over the local PostgreSQL socket.
\set ON_ERROR_STOP on
CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA extensions;
SET search_path = public, extensions;
SET plpgsql.check_asserts = on;

BEGIN;
INSERT INTO auth.users (id, email)
VALUES
  ('11000000-0000-4000-8000-000000000001', 'concurrent-staff@example.invalid'),
  ('11000000-0000-4000-8000-000000000002', 'concurrent-admin@example.invalid'),
  ('11000000-0000-4000-8000-000000000003', 'concurrent-borrower@example.invalid');
UPDATE public.profiles SET role = 'staff', status = 'approved' WHERE id = '11000000-0000-4000-8000-000000000001';
UPDATE public.profiles SET role = 'admin', status = 'approved' WHERE id = '11000000-0000-4000-8000-000000000002';
UPDATE public.profiles SET status = 'approved' WHERE id = '11000000-0000-4000-8000-000000000003';

\ir fixtures/verify_fixture_borrower_types.sql
SELECT pg_temp.verify_fixture_borrower_types(ARRAY['11000000-0000-4000-8000-000000000003']::uuid[]);

INSERT INTO public.equipment (id, equipment_number, name)
VALUES
  ('21000000-0000-4000-8000-000000000001', 'ATOMIC-CONCURRENT', 'Concurrent test equipment'),
  ('21000000-0000-4000-8000-000000000002', 'ATOMIC-NEW-BOOKING', 'Concurrent booking test equipment');

INSERT INTO public.reservations (id, user_id, equipment_id, status, start_date, end_date)
VALUES
  ('31000000-0000-4000-8000-000000000001', '11000000-0000-4000-8000-000000000003',
   '21000000-0000-4000-8000-000000000001', 'ready', '2026-12-01 08:00+07', '2026-12-01 17:00+07'),
  ('31000000-0000-4000-8000-000000000002', '11000000-0000-4000-8000-000000000003',
   '21000000-0000-4000-8000-000000000001', 'ready', '2026-12-02 08:00+07', '2026-12-02 17:00+07');
COMMIT;

CREATE FUNCTION pg_temp.wait_for_equipment_lock() RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  deadline timestamptz := clock_timestamp() + interval '5 seconds';
BEGIN
  LOOP
    PERFORM pg_stat_clear_snapshot();
    EXIT WHEN EXISTS (
      SELECT 1 FROM pg_stat_activity waiting
      JOIN pg_stat_activity blocking ON blocking.pid = ANY(pg_blocking_pids(waiting.pid))
      WHERE waiting.application_name = 'notebook_atomic_second'
        AND blocking.application_name = 'notebook_atomic_first'
    );
    IF clock_timestamp() > deadline THEN
      RAISE EXCEPTION 'Second operation did not wait for the equipment lock';
    END IF;
    PERFORM pg_sleep(0.025);
  END LOOP;
END;
$$;

DO $$
DECLARE
  staff_id CONSTANT uuid := '11000000-0000-4000-8000-000000000001';
  admin_id CONSTANT uuid := '11000000-0000-4000-8000-000000000002';
  borrower_id CONSTANT uuid := '11000000-0000-4000-8000-000000000003';
  equipment_id CONSTANT uuid := '21000000-0000-4000-8000-000000000001';
  booking_equipment CONSTANT uuid := '21000000-0000-4000-8000-000000000002';
  reservation_one CONSTANT uuid := '31000000-0000-4000-8000-000000000001';
  reservation_two CONSTANT uuid := '31000000-0000-4000-8000-000000000002';
  new_booking text;
  new_loan text;
  picked_up record;
  competing record;
  applied boolean;
BEGIN
  PERFORM dblink_connect('first', 'dbname=' || current_database() || ' application_name=notebook_atomic_first');
  PERFORM dblink_connect('second', 'dbname=' || current_database() || ' application_name=notebook_atomic_second');
  PERFORM dblink_exec('first', 'SET ROLE service_role');
  PERFORM dblink_exec('second', 'SET ROLE service_role');

  PERFORM dblink_exec('first', 'BEGIN');
  SELECT * INTO STRICT picked_up
  FROM dblink('first', format(
    'SELECT applied, loan_id FROM public.pickup_reservation_atomic(%L, %L)', reservation_one, staff_id
  )) AS pickup(applied boolean, loan_id uuid);
  ASSERT picked_up.applied;
  PERFORM dblink_send_query('second', format(
    'SELECT applied, loan_id FROM public.pickup_reservation_atomic(%L, %L)', reservation_one, admin_id
  ));
  PERFORM pg_temp.wait_for_equipment_lock();
  PERFORM dblink_exec('first', 'COMMIT');
  SELECT * INTO STRICT competing FROM dblink_get_result('second') AS pickup(applied boolean, loan_id uuid);
  PERFORM * FROM dblink_get_result('second') AS pickup(applied boolean, loan_id uuid);
  ASSERT NOT competing.applied AND competing.loan_id = picked_up.loan_id, 'Concurrent pickup creates only one loan';

  PERFORM dblink_exec('first', 'BEGIN');
  SELECT returned.applied INTO STRICT applied
  FROM dblink('first', format(
    'SELECT applied FROM public.return_loan_atomic(%L, %L, %L, NULL, %L)',
    picked_up.loan_id, equipment_id, 'good', staff_id
  )) AS returned(applied boolean);
  ASSERT applied;
  PERFORM dblink_send_query('second', format(
    'SELECT applied, loan_id FROM public.pickup_reservation_atomic(%L, %L)', reservation_two, admin_id
  ));
  PERFORM pg_temp.wait_for_equipment_lock();
  PERFORM dblink_exec('first', 'COMMIT');
  SELECT * INTO STRICT picked_up FROM dblink_get_result('second') AS pickup(applied boolean, loan_id uuid);
  PERFORM * FROM dblink_get_result('second') AS pickup(applied boolean, loan_id uuid);
  ASSERT picked_up.applied, 'Pickup observes the committed return for the same equipment';
  ASSERT (SELECT status = 'borrowed' FROM public.equipment WHERE id = equipment_id);

  PERFORM dblink_exec('first', 'BEGIN');
  SELECT returned.applied INTO STRICT applied
  FROM dblink('first', format(
    'SELECT applied FROM public.return_loan_atomic(%L, %L, %L, NULL, %L)',
    picked_up.loan_id, equipment_id, 'lost', staff_id
  )) AS returned(applied boolean);
  ASSERT applied;
  PERFORM dblink_send_query('second', format(
    'SELECT applied, return_condition FROM public.return_loan_atomic(%L, %L, %L, NULL, %L)',
    picked_up.loan_id, equipment_id, 'good', admin_id
  ));
  PERFORM pg_temp.wait_for_equipment_lock();
  PERFORM dblink_exec('first', 'COMMIT');
  SELECT * INTO STRICT competing FROM dblink_get_result('second') AS returned(applied boolean, condition text);
  PERFORM * FROM dblink_get_result('second') AS returned(applied boolean, condition text);
  ASSERT NOT competing.applied AND competing.condition = 'lost', 'Concurrent return preserves the first condition';
  ASSERT (SELECT status = 'maintenance' FROM public.equipment WHERE id = equipment_id);
  ASSERT (SELECT return_condition = 'lost' FROM public."loanRequests" WHERE id = picked_up.loan_id);

  PERFORM dblink_exec('first', 'SET ROLE authenticated');
  PERFORM dblink_exec('second', 'SET ROLE authenticated');
  PERFORM dblink_exec('first', format('SET request.jwt.claim.sub = %L', borrower_id));
  PERFORM dblink_exec('second', format('SET request.jwt.claim.sub = %L', borrower_id));
  new_booking := format($statement$
    INSERT INTO public.reservations (user_id, equipment_id, start_date, end_date)
    VALUES (%L, %L, '2026-12-01 08:00+07', '2026-12-01 17:00+07')
  $statement$, borrower_id, booking_equipment);

  PERFORM dblink_exec('first', 'BEGIN');
  PERFORM dblink_exec('first', new_booking);
  PERFORM dblink_send_query('second', new_booking || ' RETURNING id');
  PERFORM pg_temp.wait_for_equipment_lock();
  PERFORM dblink_exec('first', 'COMMIT');
  PERFORM * FROM dblink_get_result('second', false) AS reservation(id uuid);
  ASSERT NOT FOUND AND dblink_error_message('second') LIKE '%OVERLAP_RESERVATION:%',
    'The second booking sees the winning transaction and receives the normal conflict error';
  ASSERT (SELECT count(*) = 1 FROM public.reservations r WHERE r.equipment_id = booking_equipment);
  PERFORM * FROM dblink_get_result('second', false) AS reservation(id uuid);

  new_loan := format($statement$
    INSERT INTO public."loanRequests" (user_id, equipment_id, start_date, end_date)
    VALUES (%L, %L, '2026-12-02 08:00+07', '2026-12-02 17:00+07')
  $statement$, borrower_id, booking_equipment);
  new_booking := replace(new_booking, '2026-12-01', '2026-12-02');
  PERFORM dblink_exec('first', 'BEGIN');
  PERFORM dblink_exec('first', new_loan);
  PERFORM dblink_send_query('second', new_booking || ' RETURNING id');
  PERFORM pg_temp.wait_for_equipment_lock();
  PERFORM dblink_exec('first', 'COMMIT');
  PERFORM * FROM dblink_get_result('second', false) AS reservation(id uuid);
  ASSERT NOT FOUND AND dblink_error_message('second') LIKE '%OVERLAP_RESERVATION:%',
    'An overlapping reservation sees the newly committed normal loan';

  PERFORM dblink_disconnect('first');
  PERFORM dblink_disconnect('second');
END;
$$;

BEGIN;
DELETE FROM public.notifications n
WHERE n.related_entity_id IN (
  '11000000-0000-4000-8000-000000000001',
  '11000000-0000-4000-8000-000000000002',
  '11000000-0000-4000-8000-000000000003'
) OR EXISTS (
  SELECT 1 FROM public.reservations r
  WHERE r.id = n.related_entity_id
    AND r.equipment_id IN ('21000000-0000-4000-8000-000000000001', '21000000-0000-4000-8000-000000000002')
) OR EXISTS (
  SELECT 1 FROM public."loanRequests" l
  WHERE l.id = n.related_entity_id
    AND l.equipment_id IN ('21000000-0000-4000-8000-000000000001', '21000000-0000-4000-8000-000000000002')
);
DELETE FROM public.reservations WHERE id IN ('31000000-0000-4000-8000-000000000001', '31000000-0000-4000-8000-000000000002');
DELETE FROM public.reservations WHERE equipment_id = '21000000-0000-4000-8000-000000000002';
DELETE FROM public."loanRequests" WHERE equipment_id IN ('21000000-0000-4000-8000-000000000001', '21000000-0000-4000-8000-000000000002');
DELETE FROM public.equipment WHERE id IN ('21000000-0000-4000-8000-000000000001', '21000000-0000-4000-8000-000000000002');
DELETE FROM public.profiles WHERE id IN ('11000000-0000-4000-8000-000000000001', '11000000-0000-4000-8000-000000000002', '11000000-0000-4000-8000-000000000003');
DELETE FROM auth.users WHERE id IN ('11000000-0000-4000-8000-000000000001', '11000000-0000-4000-8000-000000000002', '11000000-0000-4000-8000-000000000003');
COMMIT;
\echo Concurrent booking, pickup and return assertions passed.
