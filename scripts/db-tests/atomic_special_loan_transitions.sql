-- Run against a migrated disposable Supabase database as its owner.
\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;
BEGIN;

INSERT INTO auth.users (id, email)
VALUES
  ('13000000-0000-4000-8000-000000000001', 'special-fixture-admin@example.invalid'),
  ('13000000-0000-4000-8000-000000000002', 'special-fixture-lecturer@example.invalid');
UPDATE public.profiles SET status = 'approved', role = 'admin'
WHERE id = '13000000-0000-4000-8000-000000000001';
UPDATE public.profiles SET status = 'approved',
    first_name = 'Fixture', last_name = 'Lecturer', phone_number = '0000000000'
WHERE id = '13000000-0000-4000-8000-000000000002';

\ir fixtures/verify_fixture_borrower_types.sql
SELECT pg_temp.verify_fixture_borrower_types(ARRAY['13000000-0000-4000-8000-000000000002']::uuid[], 'lecturer');

INSERT INTO public.equipment_types (id, name)
VALUES ('23000000-0000-4000-8000-000000000001', 'Special loan fixture type');
INSERT INTO public.equipment (id, equipment_type_id, equipment_number, name)
VALUES
  ('33000000-0000-4000-8000-000000000001', '23000000-0000-4000-8000-000000000001', 'SP-ATOMIC-1', 'Special fixture 1'),
  ('33000000-0000-4000-8000-000000000002', '23000000-0000-4000-8000-000000000001', 'SP-ATOMIC-2', 'Special fixture 2'),
  ('33000000-0000-4000-8000-000000000003', '23000000-0000-4000-8000-000000000001', 'SP-ATOMIC-3', 'Special fixture 3'),
  ('33000000-0000-4000-8000-000000000004', '23000000-0000-4000-8000-000000000001', 'SP-ATOMIC-4', 'Special fixture 4'),
  ('33000000-0000-4000-8000-000000000005', '23000000-0000-4000-8000-000000000001', 'SP-ATOMIC-5', 'Special fixture 5');

ALTER TABLE public.equipment ADD CONSTRAINT special_test_reject_release
CHECK (id <> '33000000-0000-4000-8000-000000000005' OR status <> 'ready') NOT VALID;

INSERT INTO public.reservations (user_id, equipment_id, start_date, end_date)
VALUES ('13000000-0000-4000-8000-000000000002',
        '33000000-0000-4000-8000-000000000003', '2026-12-01 08:00+07', '2026-12-01 17:00+07');
INSERT INTO public."loanRequests" (user_id, equipment_id, start_date, end_date)
VALUES ('13000000-0000-4000-8000-000000000002',
        '33000000-0000-4000-8000-000000000004', '2026-12-01 08:00+07', '2026-12-01 17:00+07');

INSERT INTO public.special_loan_requests (
  id, borrower_name, external_borrower_name, equipment_type_name, quantity, loan_date, return_date, purpose, created_by
) VALUES (
  '43000000-0000-4000-8000-000000000001', 'Legacy External', 'Legacy External', 'Legacy type', 4,
  '2026-12-01', '2026-12-01', 'Legacy quantity-only record', '13000000-0000-4000-8000-000000000001'
);

SET LOCAL ROLE service_role;
DO $$
DECLARE
  actor_id CONSTANT uuid := '13000000-0000-4000-8000-000000000001';
  borrower CONSTANT uuid := '13000000-0000-4000-8000-000000000002';
  type_id CONSTANT uuid := '23000000-0000-4000-8000-000000000001';
  e1 CONSTANT uuid := '33000000-0000-4000-8000-000000000001';
  e2 CONSTANT uuid := '33000000-0000-4000-8000-000000000002';
  e3 CONSTANT uuid := '33000000-0000-4000-8000-000000000003';
  e4 CONSTANT uuid := '33000000-0000-4000-8000-000000000004';
  e5 CONSTANT uuid := '33000000-0000-4000-8000-000000000005';
  legacy_id CONSTANT uuid := '43000000-0000-4000-8000-000000000001';
  internal_id CONSTANT uuid := '43000000-0000-4000-8000-000000000002';
  external_id CONSTANT uuid := '43000000-0000-4000-8000-000000000003';
  conflict_id CONSTANT uuid := '43000000-0000-4000-8000-000000000004';
  rollback_id CONSTANT uuid := '43000000-0000-4000-8000-000000000005';
  begins CONSTANT date := '2026-12-01';
  hold_status CONSTANT text := CASE WHEN 'reserved' = ANY(enum_range(NULL::public.equipment_status)::text[])
    THEN 'reserved' ELSE 'ready' END;
  created record;
  equipment_in_conflict uuid;
BEGIN
  SELECT * INTO STRICT created FROM public.create_special_loan_atomic(
    internal_id, actor_id, borrower, NULL, NULL, NULL, type_id, 2, ARRAY[e2,e1], begins, begins, 'Fixture activity', NULL
  );
  ASSERT created.applied AND created.loan_id = internal_id
    AND created.borrower_name = 'Fixture Lecturer'
    AND created.equipment_type_name = 'Special loan fixture type'
    AND created.equipment_numbers = ARRAY['SP-ATOMIC-1','SP-ATOMIC-2'], 'Create derives authoritative display data';
  ASSERT (SELECT count(*) = 2 FROM public.equipment WHERE id IN (e1,e2) AND status = 'borrowed');
  ASSERT (SELECT borrower_phone = '0000000000' AND created_by = actor_id
          FROM public.special_loan_requests WHERE id = internal_id);

  SELECT * INTO STRICT created FROM public.create_special_loan_atomic(
    internal_id, actor_id, borrower, NULL, NULL, NULL, type_id, 2, ARRAY[e1,e2], begins, begins, 'Fixture activity', NULL
  );
  ASSERT NOT created.applied AND created.loan_id = internal_id, 'Create retry observes the original request';
  BEGIN
    PERFORM public.create_special_loan_atomic(
      internal_id, actor_id, borrower, NULL, NULL, NULL, type_id, 2, ARRAY[e1,e2], begins, begins, 'Different purpose', NULL
    );
    RAISE EXCEPTION 'A request identifier cannot be reused for a different payload';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN
    NULL;
  END;

  FOREACH equipment_in_conflict IN ARRAY ARRAY[e1,e3,e4] LOOP
    BEGIN
      PERFORM public.create_special_loan_atomic(
        conflict_id, actor_id, borrower, NULL, NULL, NULL, type_id, 1, ARRAY[equipment_in_conflict],
        begins, begins, 'Date conflict fixture', NULL
      );
      RAISE EXCEPTION 'The special loan must respect existing special, regular reservation, and normal loan dates';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN
      NULL;
    END;
  END LOOP;
  ASSERT NOT EXISTS (SELECT 1 FROM public.special_loan_requests WHERE id = conflict_id);

  INSERT INTO public.reservations (user_id, equipment_id, start_date, end_date, status)
  VALUES (borrower, e1, '2026-12-02 08:00+07', '2026-12-02 17:00+07', 'approved');

  ASSERT public.transition_special_loan_atomic(internal_id, actor_id, 'returned'), 'Initial return applies';
  ASSERT NOT public.transition_special_loan_atomic(internal_id, actor_id, 'returned'), 'Duplicate return is a no-op';
  ASSERT (SELECT status = 'returned' AND returned_at IS NOT NULL AND returned_by = actor_id
          FROM public.special_loan_requests WHERE id = internal_id);
  ASSERT (SELECT status::text = hold_status FROM public.equipment WHERE id = e1), 'Return preserves another reservation';
  ASSERT EXISTS (SELECT 1 FROM public.reservations WHERE equipment_id = e1 AND status = 'approved');
  ASSERT (SELECT status = 'ready' FROM public.equipment WHERE id = e2), 'Return releases unassigned equipment';
  BEGIN
    PERFORM public.transition_special_loan_atomic(internal_id, actor_id, 'cancelled');
    RAISE EXCEPTION 'Cancellation cannot replace a return';
  EXCEPTION WHEN SQLSTATE 'PT409' THEN
    NULL;
  END;

  SELECT * INTO STRICT created FROM public.create_special_loan_atomic(
    external_id, actor_id, NULL, 'External Fixture', 'Partner Fixture', '0000000001',
    type_id, 12, ARRAY[]::uuid[], begins, begins, 'Quantity-only fixture', NULL
  );
  ASSERT created.applied AND created.quantity = 12 AND cardinality(created.equipment_numbers) = 0;
  ASSERT (SELECT borrower_id IS NULL AND borrower_name = 'External Fixture'
          AND external_borrower_org = 'Partner Fixture' AND borrower_phone = '0000000001'
          FROM public.special_loan_requests WHERE id = external_id);
  ASSERT public.transition_special_loan_atomic(external_id, actor_id, 'cancelled');
  ASSERT NOT public.transition_special_loan_atomic(external_id, actor_id, 'cancelled');
  ASSERT (SELECT status = 'cancelled' AND returned_at IS NULL
          FROM public.special_loan_requests WHERE id = external_id);
  ASSERT public.transition_special_loan_atomic(legacy_id, actor_id, 'returned'), 'Legacy quantity-only return works';

  SELECT * INTO STRICT created FROM public.create_special_loan_atomic(
    rollback_id, actor_id, borrower, NULL, NULL, NULL, type_id, 1, ARRAY[e5], begins, begins, 'Rollback fixture', NULL
  );
  ASSERT created.applied;
  BEGIN
    PERFORM public.transition_special_loan_atomic(rollback_id, actor_id, 'returned');
    RAISE EXCEPTION 'Fixture constraint should block equipment release';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
  ASSERT (SELECT status = 'active' AND returned_at IS NULL AND returned_by IS NULL
          FROM public.special_loan_requests WHERE id = rollback_id), 'Equipment failure rolls back the transition';
  ASSERT (SELECT status = 'borrowed' FROM public.equipment WHERE id = e5);

  ASSERT NOT has_function_privilege(
    'authenticated', 'public.transition_special_loan_atomic(uuid, uuid, text)', 'EXECUTE'
  );
  ASSERT COALESCE(NOT has_function_privilege('anon', to_regprocedure('public.complete_special_loan(uuid, uuid)'), 'EXECUTE'), true);
  ASSERT COALESCE(NOT has_function_privilege('authenticated', to_regprocedure('public.cancel_special_loan(uuid)'), 'EXECUTE'), true);
  ASSERT NOT has_table_privilege('authenticated', 'public.special_loan_requests', 'INSERT');
  ASSERT has_table_privilege('authenticated', 'public.special_loan_requests', 'SELECT');
END;
$$;
RESET ROLE;

-- Simulate a deployment whose equipment enum has no reserved label.
DO $$
DECLARE
  actor_id CONSTANT uuid := '13000000-0000-4000-8000-000000000001';
  borrower CONSTANT uuid := '13000000-0000-4000-8000-000000000002';
  e2 CONSTANT uuid := '33000000-0000-4000-8000-000000000002';
  fallback_id CONSTANT uuid := '43000000-0000-4000-8000-000000000006';
BEGIN
  PERFORM public.create_special_loan_atomic(
    fallback_id, actor_id, borrower, NULL, NULL, NULL, '23000000-0000-4000-8000-000000000001',
    1, ARRAY[e2], '2026-12-01', '2026-12-01', 'Enum compatibility fixture', NULL
  );
  INSERT INTO public.reservations (user_id, equipment_id, start_date, end_date, status)
  VALUES (borrower, e2, '2026-12-02 08:00+07', '2026-12-02 17:00+07', 'approved');
  UPDATE public.equipment SET status = 'borrowed' WHERE id = e2;
  IF 'reserved' = ANY(enum_range(NULL::public.equipment_status)::text[]) THEN
    ALTER TYPE public.equipment_status RENAME VALUE 'reserved' TO 'special_test_fixture_reserved';
  END IF;
  ASSERT public.transition_special_loan_atomic(fallback_id, actor_id, 'returned');
  ASSERT (SELECT status = 'ready' FROM public.equipment WHERE id = e2);
  ASSERT (SELECT status = 'approved' FROM public.reservations WHERE equipment_id = e2);
END;
$$;
ROLLBACK;
\echo Special-loan transaction assertions passed.
