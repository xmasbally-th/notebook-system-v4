-- Run on a disposable local database after the release readiness migration.
\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;
BEGIN;

INSERT INTO auth.users (id, email) VALUES
 ('d9090000-0000-4000-8000-000000000001', 'qa-closure-admin@example.test'),
 ('d9090000-0000-4000-8000-000000000002', 'qa-closure-member@example.test');
UPDATE public.profiles SET status = 'approved', role = 'admin'
WHERE id = 'd9090000-0000-4000-8000-000000000001';
UPDATE public.profiles SET status = 'approved', role = 'admin'
WHERE id = 'd9090000-0000-4000-8000-000000000002';
INSERT INTO public.equipment(id, equipment_number, name)
VALUES ('d9090000-0000-4000-8000-000000000003', 'QA-DEC09-CLOSE', 'Synthetic equipment');
INSERT INTO public."loanRequests" (id, user_id, equipment_id, status, start_date, end_date)
VALUES ('d9090000-0000-4000-8000-000000000004', 'd9090000-0000-4000-8000-000000000002',
    'd9090000-0000-4000-8000-000000000003', 'returned', now()-interval '2 days', now()-interval '1 day');

DO $$
DECLARE
    actor CONSTANT uuid := 'd9090000-0000-4000-8000-000000000001';
    subject CONSTANT uuid := 'd9090000-0000-4000-8000-000000000002';
BEGIN
    ASSERT NOT has_table_privilege('anon', 'public.notifications', 'INSERT');
    ASSERT NOT has_table_privilege('authenticated', 'public.notifications', 'INSERT');
    ASSERT NOT has_function_privilege('authenticated',
        'public.create_user_notification(uuid,text,text,text,uuid)', 'EXECUTE');
    ASSERT NOT has_table_privilege('authenticated', 'public.staff_activity_log', 'UPDATE');
    ASSERT NOT has_table_privilege('authenticated', 'public.staff_activity_log', 'DELETE');
    ASSERT NOT has_function_privilege('authenticated', 'public.close_user_account(uuid,uuid)', 'EXECUTE');

    SET LOCAL ROLE authenticated;
    PERFORM set_config('request.jwt.claim.sub', subject::text, true);
    ASSERT public.get_my_role() = 'admin';
    ASSERT (SELECT count(*) = 1 FROM public.system_config WHERE id = 1);
    RESET ROLE;

    SET LOCAL ROLE service_role;
    ASSERT public.close_user_account(subject, actor);
    ASSERT NOT public.close_user_account(subject, actor);
    RESET ROLE;

    SET LOCAL ROLE authenticated;
    ASSERT public.get_my_role() IS NULL;
    ASSERT (SELECT count(*) = 0 FROM public.system_config WHERE id = 1);
    RESET ROLE;

    ASSERT (SELECT status = 'rejected' AND account_closed_at IS NOT NULL FROM public.profiles WHERE id = subject);
    ASSERT EXISTS (SELECT 1 FROM auth.users WHERE id = subject);
    ASSERT EXISTS (SELECT 1 FROM public."loanRequests" WHERE user_id = subject AND status = 'returned');
    ASSERT (SELECT count(*) = 1 FROM public.staff_activity_log
        WHERE staff_id = actor AND target_user_id = subject AND action_type = 'close_account');
END;
$$;

ROLLBACK;
\echo Account closure, retention, audit, ACL, and suspended admin assertions passed.
