-- Use local synthetic accounts only. All fixture writes roll back.
\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;
BEGIN;
INSERT INTO auth.users(id,email) VALUES
('a1000000-0000-4000-8000-000000000001','type-admin@example.invalid'),
('a1000000-0000-4000-8000-000000000002','type-staff@example.invalid'),
('a1000000-0000-4000-8000-000000000003','type-applicant@example.invalid'),
('a1000000-0000-4000-8000-000000000004','type-approved-null@example.invalid');
UPDATE public.profiles SET status='approved', role='admin' WHERE id='a1000000-0000-4000-8000-000000000001';
UPDATE public.profiles SET status='approved', role='staff' WHERE id='a1000000-0000-4000-8000-000000000002';
UPDATE public.profiles SET status='approved' WHERE id='a1000000-0000-4000-8000-000000000004';
INSERT INTO public.equipment(id,equipment_number,name) VALUES
('a2000000-0000-4000-8000-000000000001','TYPE-APPROVAL-1','Borrower type fixture'),
('a2000000-0000-4000-8000-000000000002','TYPE-APPROVAL-2','Existing special-loan device');
INSERT INTO public.equipment_types(id,name)
VALUES ('a3000000-0000-4000-8000-000000000001','Borrower type special-loan fixture type');
UPDATE public.equipment SET equipment_type_id = 'a3000000-0000-4000-8000-000000000001'
WHERE id = 'a2000000-0000-4000-8000-000000000002';

SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claim.sub = 'a1000000-0000-4000-8000-000000000003';
SELECT * FROM public.submit_borrower_type_request('student');
RESET ROLE;

DO $$
DECLARE
    admin_id CONSTANT uuid := 'a1000000-0000-4000-8000-000000000001';
    staff_id CONSTANT uuid := 'a1000000-0000-4000-8000-000000000002';
    applicant_id CONSTANT uuid := 'a1000000-0000-4000-8000-000000000003';
    existing_id CONSTANT uuid := 'a1000000-0000-4000-8000-000000000004';
    item_id CONSTANT uuid := 'a2000000-0000-4000-8000-000000000001';
    prior_loan CONSTANT uuid := 'a4000000-0000-4000-8000-000000000001';
    special_loan CONSTANT uuid := 'a4000000-0000-4000-8000-000000000002';
    special_type CONSTANT uuid := 'a3000000-0000-4000-8000-000000000001';
    special_item CONSTANT uuid := 'a2000000-0000-4000-8000-000000000002';
    request_id uuid;
    replaced_id uuid;
    reviewed record;
    error_detail text;
BEGIN
    SELECT user_type_request_id INTO STRICT request_id FROM public.profiles p WHERE p.id=applicant_id;
    ASSERT request_id IS NOT NULL;
    ASSERT (SELECT user_type IS NULL AND pending_user_type='student' AND status='pending' FROM public.profiles p WHERE p.id=applicant_id);
    ASSERT NOT has_function_privilege('authenticated', 'public.review_borrower_type_request(uuid,uuid,uuid,boolean,boolean,text,text)', 'EXECUTE');
    ASSERT NOT has_function_privilege('anon', 'public.submit_borrower_type_request(public.user_type)', 'EXECUTE');

    SET LOCAL ROLE service_role;
    BEGIN
        UPDATE public.profiles SET status='approved' WHERE id=applicant_id;
        RAISE EXCEPTION 'Service table write must not enable an unverified applicant';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN
        GET STACKED DIAGNOSTICS error_detail = PG_EXCEPTION_DETAIL;
        ASSERT error_detail='BORROWER_TYPE_UNVERIFIED';
    END;
    BEGIN
        PERFORM public.review_borrower_type_request(applicant_id, request_id, staff_id, true, true, 'pending');
        RAISE EXCEPTION 'Staff must not review borrower type';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    SELECT * INTO STRICT reviewed FROM public.review_borrower_type_request(applicant_id, request_id, admin_id, true, true, 'pending');
    ASSERT reviewed.user_type='student' AND reviewed.pending_user_type IS NULL AND reviewed.status='approved';

    BEGIN
        UPDATE public.profiles SET user_type='staff' WHERE id=applicant_id;
        RAISE EXCEPTION 'Service table write must not change the reviewed type';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    RESET ROLE;

    SET LOCAL ROLE authenticated;
    PERFORM set_config('request.jwt.claim.sub', applicant_id::text, true);
    BEGIN
        UPDATE public.profiles SET user_type='staff' WHERE id=applicant_id;
        RAISE EXCEPTION 'Borrower must not edit effective type';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
        UPDATE public.profiles SET pending_user_type='staff' WHERE id=applicant_id;
        RAISE EXCEPTION 'Borrower must use the request workflow';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    SELECT user_type_request_id INTO request_id FROM public.submit_borrower_type_request('staff');
    SELECT user_type_request_id INTO replaced_id FROM public.submit_borrower_type_request('lecturer');
    ASSERT request_id IS DISTINCT FROM replaced_id;
    ASSERT (SELECT user_type='student' AND pending_user_type='lecturer' FROM public.profiles p WHERE p.id=applicant_id);
    RESET ROLE;

    SET LOCAL ROLE service_role;
    BEGIN
        PERFORM public.review_borrower_type_request(applicant_id, request_id, admin_id, true);
        RAISE EXCEPTION 'A stale review must not approve a replacement request';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN
        GET STACKED DIAGNOSTICS error_detail = PG_EXCEPTION_DETAIL;
        ASSERT error_detail='BORROWER_TYPE_REQUEST_CHANGED';
    END;
    SELECT * INTO STRICT reviewed
    FROM public.review_borrower_type_request(applicant_id, replaced_id, admin_id, false, false, NULL, 'Fixture decision');
    ASSERT reviewed.user_type='student' AND reviewed.pending_user_type IS NULL;
    ASSERT reviewed.rejected_user_type='lecturer' AND reviewed.user_type_reject_reason='Fixture decision';

    BEGIN
        INSERT INTO public."loanRequests"(user_id,equipment_id,start_date,end_date,status)
        VALUES (existing_id,item_id,now(),now()+interval '1 hour','pending');
        RAISE EXCEPTION 'An unverified approved profile cannot borrow';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN
        GET STACKED DIAGNOSTICS error_detail = PG_EXCEPTION_DETAIL;
        ASSERT error_detail='BORROWER_TYPE_UNVERIFIED';
    END;
    BEGIN
        INSERT INTO public.reservations(user_id,equipment_id,start_date,end_date,status)
        VALUES (existing_id,item_id,now(),now()+interval '1 hour','pending');
        RAISE EXCEPTION 'An unverified approved profile cannot reserve';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN
        GET STACKED DIAGNOSTICS error_detail = PG_EXCEPTION_DETAIL;
        ASSERT error_detail='BORROWER_TYPE_UNVERIFIED';
    END;
    BEGIN
        PERFORM public.create_counter_loan_atomic(gen_random_uuid(),staff_id,item_id,existing_id,NULL,NULL,NULL,
            'Synthetic internal counter borrower',(now() AT TIME ZONE 'Asia/Bangkok')::date+1,'16:30');
        RAISE EXCEPTION 'An unverified internal borrower cannot use the counter';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN
        GET STACKED DIAGNOSTICS error_detail = PG_EXCEPTION_DETAIL;
        ASSERT error_detail='BORROWER_TYPE_UNVERIFIED';
    END;

    SELECT * INTO STRICT reviewed FROM public.create_counter_loan_atomic(
        gen_random_uuid(),staff_id,item_id,NULL,'Synthetic guest',NULL,NULL,'Fixture external checkout',
        (now() AT TIME ZONE 'Asia/Bangkok')::date+1,'16:30');
    ASSERT reviewed.applied;
    PERFORM public.return_loan_atomic(reviewed.loan_id,item_id,'good',NULL,staff_id);
    ASSERT (SELECT status='ready' FROM public.equipment e WHERE e.id=item_id);

    -- These loans already exist when the profile becomes unverified, as in a rollout.
    INSERT INTO public."loanRequests"(id,user_id,equipment_id,start_date,end_date,status)
    VALUES (prior_loan,applicant_id,item_id,now(),now()+interval '1 hour','approved');
    PERFORM public.create_special_loan_atomic(special_loan,admin_id,applicant_id,NULL,NULL,NULL,
        special_type,1,ARRAY[special_item],current_date,current_date,'Existing loan fixture',NULL);
    RESET ROLE;
    UPDATE public.profiles SET user_type=NULL,pending_user_type='student',
        user_type_request_id=gen_random_uuid(),user_type_requested_at=now()
    WHERE id=applicant_id;

    SET LOCAL ROLE service_role;
    BEGIN
        INSERT INTO public.reservations(user_id,equipment_id,start_date,end_date,status)
        VALUES (applicant_id,item_id,now()+interval '2 days',now()+interval '3 days','pending');
        RAISE EXCEPTION 'An unverified pending category must not allow a new booking';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN
        GET STACKED DIAGNOSTICS error_detail = PG_EXCEPTION_DETAIL;
        ASSERT error_detail='BORROWER_TYPE_PENDING';
    END;
    PERFORM public.return_loan_atomic(prior_loan,item_id,'good',NULL,staff_id);
    PERFORM public.transition_special_loan_atomic(special_loan,admin_id,'returned');
    ASSERT (SELECT status='returned' FROM public."loanRequests" l WHERE l.id=prior_loan);
    ASSERT (SELECT status='returned' FROM public.special_loan_requests l WHERE l.id=special_loan);
    RESET ROLE;
END;
$$;
ROLLBACK;
\echo Borrower type request, review, borrowing, and external handoff assertions passed.
