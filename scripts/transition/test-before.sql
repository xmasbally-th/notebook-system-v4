-- Disposable release fixture only. The three initial actors must be synthetic.
BEGIN;
DO $$
BEGIN
    ASSERT (SELECT count(*)=3 AND bool_and(email LIKE 'release-%@example.test') FROM auth.users);
END;
$$;
INSERT INTO auth.users(id,email) VALUES
('c1100000-0000-4000-8000-000000000004','release-no-type@example.test'),
('c1100000-0000-4000-8000-000000000005','release-changed@example.test');
UPDATE public.profiles SET status='approved',user_type=NULL WHERE id='c1100000-0000-4000-8000-000000000004';
UPDATE public.profiles SET status='approved',user_type='student' WHERE id='c1100000-0000-4000-8000-000000000005';
SET LOCAL ROLE authenticated;
DO $$
DECLARE
    borrower constant uuid := 'c1100000-0000-4000-8000-000000000003';
    actor constant uuid := 'c1100000-0000-4000-8000-000000000001';
BEGIN
    PERFORM set_config('request.jwt.claim.sub','c1100000-0000-4000-8000-000000000002',true);
    BEGIN
        PERFORM public.stage_borrower_review(borrower,'student');
        RAISE ASSERT_FAILURE;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    PERFORM set_config('request.jwt.claim.sub',actor::text,true);
    BEGIN
        PERFORM public.stage_borrower_review(borrower,'staff');
        RAISE ASSERT_FAILURE;
    EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL;
    END;
    PERFORM public.stage_borrower_review(borrower,'student');
    PERFORM public.stage_borrower_review(borrower,'student');
    PERFORM public.stage_borrower_review('c1100000-0000-4000-8000-000000000005','student');
END;
$$;
RESET ROLE;
UPDATE public.profiles SET user_type='staff' WHERE id='c1100000-0000-4000-8000-000000000005';
UPDATE public.profiles SET user_type='student' WHERE id='c1100000-0000-4000-8000-000000000005';
DO $$
BEGIN
    ASSERT (SELECT count(*)=1 FROM borrower_transition.decisions);
    ASSERT (SELECT user_type='student' FROM public.profiles WHERE id='c1100000-0000-4000-8000-000000000003');
END;
$$;
COMMIT;
