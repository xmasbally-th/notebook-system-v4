\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;
BEGIN;

INSERT INTO auth.users(id,email) VALUES
    ('a1200000-0000-4000-8000-000000000001','qr-approval-staff@example.invalid'),
    ('a1200000-0000-4000-8000-000000000003','qr-approval-admin@example.invalid'),
    ('a1200000-0000-4000-8000-000000000002','qr-approval-borrower@example.invalid');
UPDATE public.profiles SET role = 'admin', status = 'approved' WHERE id='a1200000-0000-4000-8000-000000000003';
UPDATE public.profiles SET role = 'staff', status = 'approved' WHERE id='a1200000-0000-4000-8000-000000000001';
UPDATE public.profiles SET status = 'approved' WHERE id='a1200000-0000-4000-8000-000000000002';
\ir fixtures/verify_fixture_borrower_types.sql
SELECT pg_temp.verify_fixture_borrower_types(ARRAY['a1200000-0000-4000-8000-000000000002']::uuid[]);

INSERT INTO public.equipment(id, equipment_number, name) VALUES
    ('a1200000-0000-4000-8000-000000000011', 'QR-APPROVAL-1', 'QR loan approval fixture'),
    ('a1200000-0000-4000-8000-000000000013', 'QR-APPROVAL-3', 'Admin rejection fixture'),
    ('a1200000-0000-4000-8000-000000000014', 'QR-APPROVAL-4', 'Admin approval fixture'),
    ('a1200000-0000-4000-8000-000000000012', 'QR-APPROVAL-2', 'Audit failure fixture');
INSERT INTO public."loanRequests" (id, user_id, equipment_id, start_date, end_date, return_time, status)
VALUES
    ('a1200000-0000-4000-8000-000000000021', 'a1200000-0000-4000-8000-000000000002',
     'a1200000-0000-4000-8000-000000000011', '2099-08-05 09:00+07', '2099-08-05 16:00+07', '16:00', 'pending'),
    ('a1200000-0000-4000-8000-000000000023', 'a1200000-0000-4000-8000-000000000002',
     'a1200000-0000-4000-8000-000000000013', '2099-08-07 09:00+07', '2099-08-07 16:00+07', '16:00', 'pending'),
    ('a1200000-0000-4000-8000-000000000024', 'a1200000-0000-4000-8000-000000000002',
     'a1200000-0000-4000-8000-000000000014', '2099-08-08 09:00+07', '2099-08-08 16:00+07', '16:00', 'pending'),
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
    admin_id constant uuid := 'a1200000-0000-4000-8000-000000000003';
    rejected_id constant uuid := 'a1200000-0000-4000-8000-000000000023';
    approved_id constant uuid := 'a1200000-0000-4000-8000-000000000024';
    original_status constant text := (SELECT status::text FROM public.equipment WHERE equipment_number='QR-APPROVAL-2');
    failed_constraint text;
BEGIN
    ASSERT NOT has_function_privilege('anon', 'public.approve_staff_loan_with_audit(uuid)', 'EXECUTE');
    ASSERT NOT has_function_privilege('anon', 'public.decide_pending_loans(uuid[], text, text, text)', 'EXECUTE');
    SET LOCAL ROLE authenticated;
    PERFORM set_config('request.jwt.claim.sub', borrower_id::text, true);
    BEGIN
        PERFORM public.approve_staff_loan_with_audit(first_loan);
        RAISE ASSERT_FAILURE USING MESSAGE = 'Borrowers cannot approve their own requests';
    EXCEPTION WHEN insufficient_privilege THEN
        NULL;
    END;

    PERFORM set_config('request.jwt.claim.sub', admin_id::text, true);
    BEGIN
        PERFORM public.decide_pending_loans(ARRAY[first_loan, declined_audit], 'approved', 'admin');
        RAISE ASSERT_FAILURE USING MESSAGE = 'Audit failure must abort the whole admin batch';
    EXCEPTION WHEN check_violation THEN
        GET STACKED DIAGNOSTICS failed_constraint = CONSTRAINT_NAME;
        ASSERT failed_constraint = 'staff_approval_audit_fixture';
    END;
    ASSERT NOT EXISTS (SELECT FROM public.staff_activity_log WHERE target_id = first_loan::text);
    ASSERT (SELECT status = 'pending' FROM public."loanRequests" WHERE id = first_loan);
    RESET ROLE;
    UPDATE public.equipment SET status='maintenance' WHERE equipment_number='QR-APPROVAL-4';
    SET LOCAL ROLE authenticated;
    BEGIN
        PERFORM public.decide_pending_loans(ARRAY[approved_id], 'approved', 'admin');
        RAISE ASSERT_FAILURE USING MESSAGE = 'An item in maintenance must stay unavailable';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN
        NULL;
    END;
    PERFORM set_config('request.jwt.claim.sub', staff_id::text, true);
    BEGIN
        PERFORM public.approve_staff_loan_with_audit(approved_id);
        RAISE ASSERT_FAILURE USING MESSAGE = 'Staff must not hand out equipment in maintenance';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN
        NULL;
    END;
    ASSERT (SELECT status='pending' AND approved_by IS NULL FROM public."loanRequests" WHERE id=approved_id);
    ASSERT NOT EXISTS (SELECT FROM public.staff_activity_log WHERE target_id=approved_id::text);
    PERFORM set_config('request.jwt.claim.sub', admin_id::text, true);
    RESET ROLE;
    UPDATE public.equipment SET status=DEFAULT WHERE equipment_number='QR-APPROVAL-4';
    SET LOCAL ROLE authenticated;
    ASSERT (SELECT count(*) = 1 FROM public.decide_pending_loans(ARRAY[approved_id, approved_id], 'approved', 'admin'));
    ASSERT (SELECT array_agg(loan_id) = ARRAY[rejected_id]
        FROM public.decide_pending_loans(ARRAY[approved_id, rejected_id], 'rejected', 'admin', '  needs repair  '));
    ASSERT (SELECT rejection_reason = 'needs repair' AND status = 'rejected' AND approved_by IS NULL AND rejected_by=admin_id FROM public."loanRequests" WHERE id = rejected_id);
    ASSERT (SELECT count(*) = 1 FROM public.staff_activity_log
        WHERE target_id = rejected_id::text AND action_type = 'reject_loan'
          AND details->>'reason' = 'needs repair' AND staff_role = 'admin');
    ASSERT (SELECT count(*) = 1 FROM public.staff_activity_log a JOIN public."loanRequests" l ON l.id::text = a.target_id
        WHERE l.id = approved_id AND a.action_type = 'approve_loan' AND a.staff_id = l.approved_by AND a.staff_role = 'admin');

    PERFORM set_config('request.jwt.claim.sub', staff_id::text, true);
    RESET ROLE;
    UPDATE public.profiles SET status = 'pending' WHERE id = borrower_id;
    SET LOCAL ROLE authenticated;
    BEGIN
        PERFORM public.decide_pending_loans(ARRAY[first_loan], 'approved', 'staff');
        RAISE ASSERT_FAILURE USING MESSAGE = 'A pending borrower must wait for account approval';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN
        NULL;
    END;
    RESET ROLE;
    UPDATE public.profiles SET status = 'approved' WHERE id = borrower_id;
    UPDATE public.profiles SET status = 'rejected' WHERE id = staff_id;
    SET LOCAL ROLE authenticated;
    BEGIN
        PERFORM public.decide_pending_loans(ARRAY[first_loan], 'approved', 'staff');
        RAISE ASSERT_FAILURE USING MESSAGE = 'A suspended operator must not process pending loans';
    EXCEPTION WHEN insufficient_privilege THEN
        NULL;
    END;
    RESET ROLE;
    UPDATE public.profiles SET status = 'approved' WHERE id = staff_id;
    SET LOCAL ROLE authenticated;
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

    ASSERT (SELECT l.status='approved' AND l.approved_by=staff_id AND l.rejected_by IS NULL AND e.status='borrowed'
            FROM public."loanRequests" l JOIN public.equipment e ON e.id=l.equipment_id WHERE l.id=first_loan);
    ASSERT (SELECT count(*)=1 FROM public.staff_activity_log a JOIN public."loanRequests" l ON l.id::text=a.target_id
            WHERE l.id=first_loan AND a.action_type='approve_loan' AND a.staff_id=l.approved_by AND a.target_user_id=borrower_id);
    ASSERT (SELECT l.status='pending' AND l.approved_by IS NULL AND e.status::text=original_status
            FROM public."loanRequests" l JOIN public.equipment e ON e.id=l.equipment_id WHERE l.id=declined_audit);
    ASSERT NOT EXISTS (SELECT FROM public.staff_activity_log WHERE target_id=declined_audit::text);

    ALTER TABLE public.staff_activity_log DROP CONSTRAINT staff_approval_audit_fixture;
    SET LOCAL ROLE authenticated;
    PERFORM public.decide_pending_loans(ARRAY[declined_audit], 'rejected', 'staff', 'staff review');
    ASSERT (SELECT count(*)=1 FROM public.staff_activity_log a JOIN public."loanRequests" l ON l.id::text=a.target_id
            WHERE l.id=declined_audit AND a.action_type='reject_loan' AND a.staff_id=l.rejected_by
                AND l.rejected_by=auth.uid() AND l.approved_by IS NULL);
END;
$$;

ROLLBACK;
\echo Staff/admin decisions, reason, duplicate handling and audit rollback assertions passed.
