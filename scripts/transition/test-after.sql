-- Disposable release fixture only. Run after applying the recorded reviews twice.
BEGIN;
DO $$
DECLARE
    borrower constant uuid := 'c1100000-0000-4000-8000-000000000003';
    actor constant uuid := 'c1100000-0000-4000-8000-000000000001';
    staff constant uuid := 'c1100000-0000-4000-8000-000000000002';
    result record;
BEGIN
    ASSERT (SELECT count(*)=5 AND bool_and(email LIKE 'release-%@example.test') FROM auth.users);
    ASSERT to_regprocedure('public.stage_borrower_review(uuid,public.user_type)') IS NULL;
    ASSERT (SELECT user_type='student' AND user_type_approved_by=actor AND pending_user_type IS NULL
            FROM public.profiles WHERE id=borrower);
    ASSERT (SELECT count(*)=1 FROM public.staff_activity_log WHERE action_type='approve_borrower_type'
            AND staff_id=actor AND target_user_id=borrower);
    ASSERT (SELECT count(*)=3 FROM public.profiles WHERE user_type IS NULL AND pending_user_type IS NOT NULL);
    ASSERT (SELECT user_type IS NULL AND pending_user_type IS NULL FROM public.profiles
            WHERE id='c1100000-0000-4000-8000-000000000004');
    PERFORM public.return_loan_atomic('c1500000-0000-4000-8000-000000000001',
        'c1300000-0000-4000-8000-000000000004','good',NULL,staff);
    SELECT * INTO STRICT result FROM public.pickup_reservation_atomic('c1400000-0000-4000-8000-000000000003',staff,'staff');
    ASSERT result.applied;
END;
$$;
ROLLBACK;
SELECT 'PASS one explicit approval, stale and missing types blocked, existing return and pickup';
