-- Run with psql against the local migrated Supabase database.
-- All fixture data and scenario changes roll back.
\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;
BEGIN;

INSERT INTO auth.users (id, email)
VALUES
  ('10000000-0000-4000-8000-000000000001', 'staff-fixture@example.invalid'),
  ('10000000-0000-4000-8000-000000000002', 'admin-fixture@example.invalid'),
  ('10000000-0000-4000-8000-000000000003', 'borrower-fixture@example.invalid'),
  ('10000000-0000-4000-8000-000000000004', 'pending-fixture@example.invalid');

UPDATE public.profiles SET role = 'staff', status = 'approved'
WHERE id = '10000000-0000-4000-8000-000000000001';
UPDATE public.profiles SET role = 'admin', status = 'approved'
WHERE id = '10000000-0000-4000-8000-000000000002';
UPDATE public.profiles SET status = 'approved'
WHERE id IN ('10000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000004');

\ir fixtures/verify_fixture_borrower_types.sql
SELECT pg_temp.verify_fixture_borrower_types(ARRAY['10000000-0000-4000-8000-000000000003','10000000-0000-4000-8000-000000000004']::uuid[]);

INSERT INTO public.equipment (id, equipment_number, name)
VALUES
  ('20000000-0000-4000-8000-000000000001', 'ATOMIC-1', 'Atomic test equipment 1'),
  ('20000000-0000-4000-8000-000000000002', 'ATOMIC-2', 'Atomic test equipment 2'),
  ('20000000-0000-4000-8000-000000000003', 'ATOMIC-3', 'Atomic test equipment 3');

INSERT INTO public.reservations (id, user_id, equipment_id, status, start_date, end_date, return_time)
VALUES
  ('30000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000003',
   '20000000-0000-4000-8000-000000000001', 'ready', '2026-12-01 08:00+07', '2026-12-01 17:00+07', '17:00'),
  ('30000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000003',
   '20000000-0000-4000-8000-000000000002', 'approved', '2026-12-01 08:00+07', '2026-12-01 17:00+07', '17:00'),
  ('30000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000004',
   '20000000-0000-4000-8000-000000000003', 'ready', '2026-12-01 08:00+07', '2026-12-01 17:00+07', '17:00');
UPDATE public.profiles SET status = 'pending'
WHERE id = '10000000-0000-4000-8000-000000000004';

-- A fixture-only constraint forces failure after pickup has begun, and another
-- forces failure while synchronizing equipment during a return.
ALTER TABLE public."loanRequests" ADD CONSTRAINT atomic_test_reject_insert
CHECK (equipment_id <> '20000000-0000-4000-8000-000000000003');
ALTER TABLE public.equipment ADD CONSTRAINT atomic_test_reject_maintenance
CHECK (id <> '20000000-0000-4000-8000-000000000002' OR status <> 'maintenance');

SET LOCAL ROLE service_role;
DO $$
DECLARE
  staff_id CONSTANT uuid := '10000000-0000-4000-8000-000000000001';
  admin_id CONSTANT uuid := '10000000-0000-4000-8000-000000000002';
  borrower CONSTANT uuid := '10000000-0000-4000-8000-000000000003';
  legacy_borrower CONSTANT uuid := '10000000-0000-4000-8000-000000000004';
  equipment_one CONSTANT uuid := '20000000-0000-4000-8000-000000000001';
  equipment_two CONSTANT uuid := '20000000-0000-4000-8000-000000000002';
  equipment_three CONSTANT uuid := '20000000-0000-4000-8000-000000000003';
  reservation_one CONSTANT uuid := '30000000-0000-4000-8000-000000000001';
  reservation_two CONSTANT uuid := '30000000-0000-4000-8000-000000000002';
  reservation_three CONSTANT uuid := '30000000-0000-4000-8000-000000000003';
  pickup record;
  retry record;
  returned record;
BEGIN
  ASSERT has_function_privilege('service_role', 'public.pickup_reservation_atomic(uuid, uuid)', 'EXECUTE');
  ASSERT NOT has_function_privilege('authenticated', 'public.pickup_reservation_atomic(uuid, uuid)', 'EXECUTE');
  ASSERT NOT has_function_privilege('anon', 'public.return_loan_atomic(uuid, uuid, text, text, uuid)', 'EXECUTE');
  ASSERT NOT has_function_privilege('authenticated', 'public.lock_equipment_on_booking_insert()', 'EXECUTE');

  SELECT * INTO STRICT pickup FROM public.pickup_reservation_atomic(reservation_one, staff_id);
  ASSERT pickup.applied AND pickup.borrower_id = borrower, 'Staff pickup returns the committed transition';
  ASSERT (
    SELECT status = 'completed' AND loan_id = pickup.loan_id AND completed_by = staff_id
    FROM public.reservations WHERE id = reservation_one
  ), 'Pickup links and completes the original reservation';
  ASSERT (
    SELECT status = 'approved' AND equipment_id = equipment_one AND user_id = borrower AND return_time = '17:00'::time
    FROM public."loanRequests" WHERE id = pickup.loan_id
  ), 'Pickup copies the original loan fields';
  ASSERT (SELECT status = 'borrowed' FROM public.equipment WHERE id = equipment_one);

  SELECT * INTO STRICT retry FROM public.pickup_reservation_atomic(reservation_one, admin_id);
  ASSERT NOT retry.applied AND retry.loan_id = pickup.loan_id, 'Another operator retry observes the same loan';
  ASSERT (SELECT count(*) = 1 FROM public."loanRequests" WHERE equipment_id = equipment_one);
  ASSERT (
    SELECT count(*) = 2 AND count(DISTINCT n.user_id) = 2
    FROM public.notifications n
    WHERE n.related_entity_id = pickup.loan_id AND n.type = 'loan'
      AND n.user_id IN (staff_id, admin_id)
  ), 'Each fixture staff/admin profile receives exactly one new-loan notice';

  BEGIN
    PERFORM public.return_loan_atomic(pickup.loan_id, equipment_two, 'good', NULL, staff_id);
    RAISE EXCEPTION 'A stale equipment selection should fail';
  EXCEPTION WHEN no_data_found THEN
    NULL;
  END;
  ASSERT (SELECT status = 'borrowed' FROM public.equipment WHERE id = equipment_one);

  SELECT * INTO STRICT returned FROM public.return_loan_atomic(pickup.loan_id, equipment_one, 'missing_parts', 'fixture notes', staff_id);
  ASSERT returned.applied AND returned.return_condition = 'missing_parts';
  ASSERT (SELECT status = 'maintenance' FROM public.equipment WHERE id = equipment_one);

  SELECT * INTO STRICT retry FROM public.return_loan_atomic(pickup.loan_id, equipment_one, 'good', 'different notes', admin_id);
  ASSERT NOT retry.applied AND retry.return_condition = 'missing_parts', 'Retry reports the stored condition';
  ASSERT (
    SELECT status = 'returned' AND return_condition = 'missing_parts' AND return_notes = 'fixture notes'
       AND returned_at IS NOT NULL
    FROM public."loanRequests" WHERE id = pickup.loan_id
  ), 'Retry leaves the original return intact';
  ASSERT (SELECT status = 'maintenance' FROM public.equipment WHERE id = equipment_one);

  SELECT * INTO STRICT pickup FROM public.pickup_reservation_atomic(reservation_two, admin_id);
  ASSERT pickup.applied, 'Admin can pick up an approved reservation';
  BEGIN
    PERFORM public.return_loan_atomic(pickup.loan_id, equipment_two, 'damaged', 'fixture failure', admin_id);
    RAISE EXCEPTION 'Equipment synchronization should fail in this fixture';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
  ASSERT (
    SELECT status = 'approved' AND returned_at IS NULL AND return_condition IS NULL AND return_notes IS NULL
    FROM public."loanRequests" WHERE id = pickup.loan_id
  ), 'Equipment failure rolls back the entire return';
  ASSERT (SELECT status = 'borrowed' FROM public.equipment WHERE id = equipment_two);

  SELECT * INTO STRICT returned FROM public.return_loan_atomic(pickup.loan_id, equipment_two, 'good', NULL, admin_id);
  ASSERT returned.applied AND returned.return_condition = 'good';
  ASSERT (SELECT status = 'ready' FROM public.equipment WHERE id = equipment_two), 'Good return makes the equipment ready';

  BEGIN
    PERFORM public.pickup_reservation_atomic(reservation_three, staff_id);
    RAISE check_violation USING MESSAGE = 'Pending borrower must use the account approval workflow';
  EXCEPTION WHEN raise_exception THEN
    ASSERT SQLERRM LIKE 'USER_NOT_APPROVED:%', 'Pickup retains the approved borrower validation';
  END;
  ASSERT (SELECT status = 'pending' FROM public.profiles WHERE id = legacy_borrower);
  ASSERT (SELECT status = 'ready' AND loan_id IS NULL FROM public.reservations WHERE id = reservation_three);

  UPDATE public.profiles SET status = 'approved' WHERE id = legacy_borrower;
  BEGIN
    PERFORM public.pickup_reservation_atomic(reservation_three, staff_id);
    RAISE EXCEPTION 'Loan insert should fail in this fixture';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
  ASSERT (SELECT status = 'ready' AND loan_id IS NULL FROM public.reservations WHERE id = reservation_three),
    'Loan failure rolls back reservation completion';
  ASSERT (SELECT CASE WHEN 'reserved' = ANY(enum_range(NULL::public.equipment_status)::text[])
      THEN status::text = 'reserved' ELSE status::text IN ('ready', 'active') END
      FROM public.equipment WHERE id = equipment_three);
  ASSERT NOT EXISTS (SELECT 1 FROM public."loanRequests" WHERE equipment_id = equipment_three);
END;
$$;

RESET ROLE;
ROLLBACK;
\echo Atomic pickup and return assertions passed.
