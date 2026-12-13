-- Disposable local database. Keep existing inventory and compare with its real totals.
\set ON_ERROR_STOP on
BEGIN;
SET plpgsql.check_asserts=on;
SET LOCAL TIME ZONE 'UTC';

INSERT INTO auth.users(id,email) VALUES
('d1300000-0000-4000-8000-000000000001','dashboard-admin@example.invalid'),
('d1300000-0000-4000-8000-000000000002','dashboard-borrower@example.invalid'),
('d1300000-0000-4000-8000-000000000003','dashboard-staff@example.invalid');
UPDATE public.profiles SET status='approved' WHERE id::text LIKE 'd1300000-%';
UPDATE public.profiles SET role='admin' WHERE id='d1300000-0000-4000-8000-000000000001';
UPDATE public.profiles SET role='staff' WHERE id='d1300000-0000-4000-8000-000000000003';
\ir fixtures/verify_fixture_borrower_types.sql
SELECT pg_temp.verify_fixture_borrower_types(ARRAY['d1300000-0000-4000-8000-000000000002']::uuid[]);

SET LOCAL ROLE authenticated;
DO $$
DECLARE inv jsonb;
BEGIN
    PERFORM set_config('request.jwt.claim.sub','d1300000-0000-4000-8000-000000000001',true);
    inv := public.dashboard_inventory();
    ASSERT (inv->>'equipment')::int=(SELECT count(*) FROM public.equipment);
    IF (inv->>'equipment')::int = 0 THEN
        ASSERT inv->>'equipmentAvailable'='0' AND inv->'equipmentCategories'='[]'::jsonb;
    END IF;
END;
$$;
RESET ROLE;

INSERT INTO public.equipment(id,name,equipment_number,status,is_active)
SELECT ('d1300000-0000-4000-8000-00000000001'||i)::uuid,'Dashboard','CHECK-DASH-'||i,
    (CASE WHEN i=4 THEN 'maintenance' ELSE 'ready' END)::public.equipment_status, i<>3
FROM generate_series(1,4) i;
INSERT INTO public."loanRequests" (user_id,equipment_id,start_date,end_date,return_time,status)
VALUES ('d1300000-0000-4000-8000-000000000002','d1300000-0000-4000-8000-000000000011',
    '2020-02-02 09:00+07','2020-02-02 13:30+07','13:30','approved');

SET LOCAL ROLE authenticated;
DO $$
DECLARE
    due timestamptz := '2020-02-02 13:30+07';
    qty bigint;
    before_due jsonb;
    after_due jsonb;
    inventory jsonb;
    report record;
BEGIN
    ASSERT public.loan_due_at('2020-02-01 17:00Z', NULL) = '2020-02-02 17:00+07'::timestamptz;
    ASSERT public.loan_due_at('2020-02-02 16:59Z', '13:30') = due;
    ASSERT public.equipment_ready('ready',true) AND public.equipment_ready('active',NULL);
    ASSERT NOT public.equipment_ready('active',false) AND NOT public.equipment_ready('lost',true)
        AND NOT public.equipment_ready('reserved',true) AND NOT public.equipment_ready(NULL,true);
    ASSERT NOT has_function_privilege('anon','public.dashboard_activity(timestamptz)','execute');
    PERFORM set_config('request.jwt.claim.sub','d1300000-0000-4000-8000-000000000002',true);
    BEGIN
        PERFORM public.dashboard_activity(due);
        RAISE ASSERT_FAILURE;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    PERFORM set_config('request.jwt.claim.sub','d1300000-0000-4000-8000-000000000003',true);
    BEGIN
        PERFORM public.dashboard_inventory();
        RAISE ASSERT_FAILURE;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    before_due := public.dashboard_activity(due);
    after_due := public.dashboard_activity(due + interval '1 second');
    ASSERT before_due->'overdue'=public.dashboard_activity(due-interval '1 second')->'overdue';
    ASSERT (after_due->>'overdue')::int=(before_due->>'overdue')::int+1;
    ASSERT after_due->'overdueLoans'->0->'equipment'->>'equipment_number'='CHECK-DASH-1';
    ASSERT after_due->'overdueLoans'->0->>'days_overdue'='1';
    ASSERT (after_due->>'todayDue')::int>=1;
    ASSERT (public.dashboard_activity('2020-02-02 16:59:59Z')->>'todayDue')::int =
        (SELECT count(*) FROM public."loanRequests" WHERE status='approved'
         AND end_date >= '2020-02-01 17:00Z' AND end_date < '2020-02-02 17:00Z');
    ASSERT (public.dashboard_activity('2020-02-02 17:00Z')->>'todayDue')::int =
        (SELECT count(*) FROM public."loanRequests" WHERE status='approved'
         AND end_date >= '2020-02-02 17:00Z' AND end_date < '2020-02-03 17:00Z');
    PERFORM set_config('request.jwt.claim.sub','d1300000-0000-4000-8000-000000000001',true);
    ASSERT public.dashboard_activity(due + interval '1 second')->'overdue'=after_due->'overdue';
    inventory := public.dashboard_inventory();
    SELECT count(*) INTO qty FROM public.equipment WHERE status::text IN ('ready','active') AND is_active IS NOT FALSE;
    ASSERT (inventory->>'equipmentAvailable')::bigint=qty AND qty>=1;
    SELECT * INTO STRICT report FROM public.get_admin_report_overview('2000-01-01Z','2100-01-01Z',due+interval '1 second');
    ASSERT (report.equipment_stats->>'ready')::bigint=qty;
    ASSERT report.loan_stats->'overdue'=after_due->'overdue';
END;
$$;
ROLLBACK;
