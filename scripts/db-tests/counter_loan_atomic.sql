-- Run against a disposable local database with psql. Changes roll back.
\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;
BEGIN;

DO $$
DECLARE
    handoff oid := to_regprocedure('public.create_counter_loan_atomic(uuid,uuid,uuid,uuid,text,text,text,text,date,time)');
BEGIN
    ASSERT handoff IS NOT NULL, 'The counter must use one transaction for checkout';
    ASSERT NOT has_function_privilege('anon', handoff, 'EXECUTE');
    ASSERT NOT has_function_privilege('authenticated', handoff, 'EXECUTE');
    ASSERT has_function_privilege('service_role', handoff, 'EXECUTE');
    ASSERT (SELECT NOT prosecdef FROM pg_proc WHERE oid = handoff);
END;
$$;

INSERT INTO auth.users (id, email)
VALUES
    ('61000000-0000-4000-8000-000000000001', 'counter-staff@example.invalid'),
    ('61000000-0000-4000-8000-000000000002', 'counter-borrower@example.invalid'),
    ('61000000-0000-4000-8000-000000000003', 'counter-admin@example.invalid');
UPDATE public.profiles SET role = 'staff', status = 'approved'
WHERE id = '61000000-0000-4000-8000-000000000001';
UPDATE public.profiles SET first_name = 'Fixture', last_name = 'Borrower', status = 'approved'
WHERE id = '61000000-0000-4000-8000-000000000002';
UPDATE public.profiles SET role = 'admin', status = 'approved'
WHERE id = '61000000-0000-4000-8000-000000000003';

\ir fixtures/verify_fixture_borrower_types.sql
SELECT pg_temp.verify_fixture_borrower_types(ARRAY['61000000-0000-4000-8000-000000000002']::uuid[]);

INSERT INTO public.equipment (id, equipment_number, name)
VALUES
    ('62000000-0000-4000-8000-000000000001', 'COUNTER-AT1', 'Counter fixture 1'),
    ('62000000-0000-4000-8000-000000000002', 'COUNTER-AT2', 'Counter fixture 2'),
    ('62000000-0000-4000-8000-000000000003', 'COUNTER-AT3', 'Counter fixture 3'),
    ('62000000-0000-4000-8000-000000000004', 'COUNTER-AT4', 'Counter fixture 4');
ALTER TABLE public.equipment ADD CONSTRAINT counter_fixture_reject_sync
CHECK (id <> '62000000-0000-4000-8000-000000000003' OR status <> 'borrowed') NOT VALID;

INSERT INTO public.reservations (user_id, equipment_id, start_date, end_date, status)
VALUES ('61000000-0000-4000-8000-000000000002', '62000000-0000-4000-8000-000000000004',
        now() + interval '6 hours', now() + interval '12 hours', 'pending');

SET LOCAL ROLE service_role;
DO $$
DECLARE
    counter_operator CONSTANT uuid := '61000000-0000-4000-8000-000000000001';
    customer CONSTANT uuid := '61000000-0000-4000-8000-000000000002';
    admin_id CONSTANT uuid := '61000000-0000-4000-8000-000000000003';
    equipment_one CONSTANT uuid := '62000000-0000-4000-8000-000000000001';
    equipment_two CONSTANT uuid := '62000000-0000-4000-8000-000000000002';
    equipment_fail CONSTANT uuid := '62000000-0000-4000-8000-000000000003';
    equipment_reserved CONSTANT uuid := '62000000-0000-4000-8000-000000000004';
    checkout_id CONSTANT uuid := '63000000-0000-4000-8000-000000000001';
    external_id CONSTANT uuid := '63000000-0000-4000-8000-000000000002';
    failed_id CONSTANT uuid := '63000000-0000-4000-8000-000000000003';
    conflicting_id CONSTANT uuid := '63000000-0000-4000-8000-000000000004';
    due_date CONSTANT date := (now() AT TIME ZONE 'Asia/Bangkok')::date + 2;
    before_failure CONSTANT public.equipment_status := (SELECT status FROM public.equipment WHERE id=equipment_fail);
    checkout record;
    retry record;
BEGIN
    SELECT * INTO STRICT checkout FROM public.create_counter_loan_atomic(
        checkout_id, counter_operator, equipment_one, customer, NULL, NULL, NULL, 'Fixture internal checkout', due_date, '16:30'
    );
    ASSERT checkout.applied AND checkout.loan_id = checkout_id AND checkout.borrower_name = 'Fixture Borrower';
    ASSERT checkout.due_at = (due_date + time '16:30') AT TIME ZONE 'Asia/Bangkok';
    ASSERT (SELECT status = 'approved' AND approved_by = counter_operator AND user_id = customer
            FROM public."loanRequests" WHERE id = checkout_id);
    ASSERT (SELECT status = 'borrowed' FROM public.equipment WHERE id = equipment_one);

    SELECT * INTO STRICT retry FROM public.create_counter_loan_atomic(
        checkout_id, counter_operator, equipment_one, customer, NULL, NULL, NULL, 'Fixture internal checkout', due_date, '16:30'
    );
    ASSERT NOT retry.applied AND retry.loan_id = checkout.loan_id AND retry.started_at = checkout.started_at;
    ASSERT (SELECT count(*) = 1 FROM public.staff_activity_log log WHERE log.target_id = checkout_id::text
            AND log.staff_id = counter_operator AND log.action_type = 'approve_loan');
    BEGIN
        PERFORM public.create_counter_loan_atomic(
            checkout_id, counter_operator, equipment_one, customer, NULL, NULL, NULL, 'Different purpose', due_date, '16:30'
        );
        RAISE EXCEPTION 'A reused request identifier must retain the original intent';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN
        NULL;
    END;

    BEGIN
        PERFORM public.create_counter_loan_atomic(
            conflicting_id, counter_operator, equipment_reserved, customer, NULL, NULL, NULL, 'Overlapping checkout', due_date, '16:30'
        );
        RAISE EXCEPTION 'An active reservation must block handoff';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN
        NULL;
    END;
    ASSERT NOT EXISTS (SELECT 1 FROM public."loanRequests" WHERE id = conflicting_id);

    SELECT * INTO STRICT checkout FROM public.create_counter_loan_atomic(
        external_id, admin_id, equipment_two, NULL, 'External Fixture', 'Fixture Org', NULL, 'Fixture external checkout', due_date, '16:30'
    );
    ASSERT checkout.applied AND checkout.borrower_id = admin_id AND checkout.borrower_org = 'Fixture Org';
    ASSERT (SELECT approved_by = admin_id AND user_id = admin_id AND strpos(reason, 'External Fixture') > 0
            FROM public."loanRequests" WHERE id = external_id);

    BEGIN
        PERFORM public.create_counter_loan_atomic(
            failed_id, counter_operator, equipment_fail, customer, NULL, NULL, NULL, 'Failure fixture', due_date, '16:30'
        );
        RAISE EXCEPTION 'The fixture must reject the equipment update';
    EXCEPTION WHEN check_violation THEN
        NULL;
    END;
    ASSERT NOT EXISTS (SELECT 1 FROM public."loanRequests" WHERE id = failed_id);
    ASSERT (SELECT status = before_failure FROM public.equipment WHERE id = equipment_fail);
    ASSERT NOT EXISTS (SELECT 1 FROM public.staff_activity_log WHERE target_id = failed_id::text);
END;
$$;
RESET ROLE;
ROLLBACK;
\echo Counter loan transaction assertions passed.
