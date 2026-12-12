\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;
BEGIN;

INSERT INTO auth.users(id,email) VALUES
    ('a1200000-0000-4000-8000-000000000001','qr-approval-staff@example.invalid'),
    ('a1200000-0000-4000-8000-000000000002','qr-approval-borrower@example.invalid');
UPDATE public.profiles SET role = 'staff', status = 'approved' WHERE id='a1200000-0000-4000-8000-000000000001';
UPDATE public.profiles SET status = 'approved' WHERE id='a1200000-0000-4000-8000-000000000002';
\ir fixtures/verify_fixture_borrower_types.sql
SELECT pg_temp.verify_fixture_borrower_types(ARRAY['a1200000-0000-4000-8000-000000000002']::uuid[]);

INSERT INTO public.equipment(id, equipment_number, name) VALUES
    ('a1200000-0000-4000-8000-000000000011', 'QR-APPROVAL-1', 'QR loan approval fixture'),
    ('a1200000-0000-4000-8000-000000000012', 'QR-APPROVAL-2', 'Audit failure fixture');
INSERT INTO public."loanRequests" (id, user_id, equipment_id, start_date, end_date, return_time, status)
VALUES
    ('a1200000-0000-4000-8000-000000000021', 'a1200000-0000-4000-8000-000000000002',
     'a1200000-0000-4000-8000-000000000011', '2099-08-05 09:00+07', '2099-08-05 16:00+07', '16:00', 'pending'),
    ('a1200000-0000-4000-8000-000000000022', 'a1200000-0000-4000-8000-000000000002',
     'a1200000-0000-4000-8000-000000000012', '2099-08-06 09:00+07', '2099-08-06 16:00+07', '16:00', 'pending');
ALTER TABLE public.staff_activity_log ADD CONSTRAINT staff_approval_audit_fixture
    CHECK (target_id <> 'a1200000-0000-4000-8000-000000000022') NOT VALID;

DO $$
DECLARE
    staff_id constant uuid := 'a1200000-0000-4000-8000-000000000001';
    borrower_id constant uuid := 'a1200000-0000-4000-8000-000000000002';
    first_loan constant uuid := 'a1200000-0000-4000-8000-000000000021';
    declined_audit constant uuid := 'a1200000-0000-4000-8000-000000000022';
    failed_constraint text;
BEGIN
    ASSERT NOT has_function_privilege('anon', 'public.approve_staff_loan_with_audit(uuid)', 'EXECUTE');
    SET LOCAL ROLE authenticated;
    PERFORM set_config('request.jwt.claim.sub', borrower_id::text, true);
    BEGIN
        PERFORM public.approve_staff_loan_with_audit(first_loan);
        RAISE ASSERT_FAILURE USING MESSAGE = 'Borrowers cannot approve their own requests';
    EXCEPTION WHEN insufficient_privilege THEN
        NULL;
    END;

    PERFORM set_config('request.jwt.claim.sub', staff_id::text, true);
    ASSERT public.approve_staff_loan_with_audit(first_loan);
    ASSERT NOT public.approve_staff_loan_with_audit(first_loan), 'The same request cannot be approved twice';
    BEGIN
        PERFORM public.approve_staff_loan_with_audit(declined_audit);
        RAISE ASSERT_FAILURE USING MESSAGE = 'Expected the fixture to reject the activity row';
    EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS failed_constraint = CONSTRAINT_NAME;
        ASSERT failed_constraint = 'staff_approval_audit_fixture';
    END;
    RESET ROLE;

    ASSERT (SELECT l.status='approved' AND l.approved_by=staff_id AND e.status='borrowed'
            FROM public."loanRequests" l JOIN public.equipment e ON e.id=l.equipment_id WHERE l.id=first_loan);
    ASSERT (SELECT count(*)=1 FROM public.staff_activity_log a JOIN public."loanRequests" l ON l.id::text=a.target_id
            WHERE l.id=first_loan AND a.action_type='approve_loan' AND a.staff_id=l.approved_by AND a.target_user_id=borrower_id);
    ASSERT (SELECT l.status='pending' AND l.approved_by IS NULL AND e.status='ready'
            FROM public."loanRequests" l JOIN public.equipment e ON e.id=l.equipment_id WHERE l.id=declined_audit);
    ASSERT NOT EXISTS (SELECT FROM public.staff_activity_log WHERE target_id=declined_audit::text);
END;
$$;

ROLLBACK;
\echo Staff attribution, duplicate approval and audit failure rollback assertions passed.
