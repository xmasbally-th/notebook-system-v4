-- Run as postgres against a disposable local database. All changes roll back.
\set ON_ERROR_STOP on
BEGIN;
SET plpgsql.check_asserts = on;
SET LOCAL TIME ZONE 'UTC';
\ir fixtures/admin_report_overview.sql

DO $$
DECLARE
    routine oid := to_regprocedure('public.get_admin_report_overview(timestamptz,timestamptz,timestamptz)');
BEGIN
    ASSERT routine IS NOT NULL, 'Admin overview requires one read-only aggregate RPC';
    ASSERT NOT has_function_privilege('anon', routine, 'EXECUTE');
    ASSERT NOT has_function_privilege('service_role', routine, 'EXECUTE');
    ASSERT has_function_privilege('authenticated', routine, 'EXECUTE');
    ASSERT (SELECT NOT prosecdef AND provolatile = 's' FROM pg_proc WHERE oid = routine);
END;
$$;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '84100000-0000-4000-8000-000000000001', true);

DO $$
DECLARE
    from_at timestamptz := '2026-11-30 17:00Z';
    to_at timestamptz := '2026-12-01 16:59:59.999Z';
    now_at timestamptz := '2026-12-01 10:00Z';
    summary record;
    blocked_id text;
BEGIN
    SELECT * INTO STRICT summary FROM public.get_admin_report_overview(from_at, to_at, now_at);
    ASSERT summary.loan_stats = '{"total":1205,"pending":1,"approved":3,"returned":1200,"rejected":1,"overdue":3}'::jsonb,
        format('unexpected 1,205-row Thai day loan summary: %s', summary.loan_stats);
    ASSERT summary.today_loans = 1205;
    ASSERT summary.reservation_stats = '{"total":7,"pending":1,"approved":2,"completed":1,"cancelled":1,"rejected":1}'::jsonb;
    ASSERT summary.equipment_stats = '{"total":6,"ready":2,"borrowed":2,"maintenance":1}'::jsonb;

    ASSERT (SELECT array_agg(row->>'equipment_number' ORDER BY ordinal)
        FROM jsonb_array_elements(summary.popular_equipment) WITH ORDINALITY p(row, ordinal))
        = ARRAY['QA-REPORT-6','QA-REPORT-2','QA-REPORT-1','QA-REPORT-4','QA-REPORT-3'];
    ASSERT summary.popular_equipment->1 @> '{"loan_count":1,"reservation_count":1,"total_usage":2}'::jsonb,
        'A completed reservation converted to a loan must not be double counted';

    ASSERT summary.department_stats = '[
        {"department":"ฝ่ายวิจัย","loans":1202,"reservations":3,"total":1205},
        {"department":"ฝ่ายบริการ","loans":2,"reservations":3,"total":5},
        {"department":"ไม่ระบุ","loans":0,"reservations":0,"total":0},
        {"department":"ฝ่ายซ่อมบำรุง","loans":0,"reservations":0,"total":0}
    ]'::jsonb;
    ASSERT summary.special_loan_summary = '{
        "total":5,"active":3,"returned":1,"cancelled":1,"totalEquipment":15,
        "latestActive":{"id":"84500000-0000-4000-8000-000000000002",
            "borrower_name":"ผู้ยืมทดสอบ 2","equipment_type_name":"โน้ตบุ๊ก","quantity":2,"purpose":"ทดสอบรายงาน"}
    }'::jsonb;

    SELECT * INTO STRICT summary FROM public.get_admin_report_overview(from_at, to_at, now_at + interval '1 second');
    ASSERT summary.loan_stats->>'overdue' = '4', 'Default 17:00 Bangkok deadline is strict';
    SELECT * INTO STRICT summary FROM public.get_admin_report_overview(from_at, to_at, from_at);
    ASSERT summary.today_loans = 1205, 'Bangkok day starts at 17:00Z';
    SELECT * INTO STRICT summary FROM public.get_admin_report_overview(from_at, to_at, from_at - interval '1 millisecond');
    ASSERT summary.today_loans = 0, 'Today must also intersect the selected creation range';

    SELECT * INTO STRICT summary FROM public.get_admin_report_overview('2026-10-01Z', '2026-12-02Z', now_at);
    ASSERT summary.loan_stats->>'total' = '50000';
    ASSERT summary.today_loans = 1205;

    SELECT * INTO STRICT summary FROM public.get_admin_report_overview('2000-01-01Z', '2000-01-02Z', now_at);
    ASSERT summary.loan_stats = '{"total":0,"pending":0,"approved":0,"returned":0,"rejected":0,"overdue":0}'::jsonb;
    ASSERT summary.today_loans = 0;
    ASSERT summary.reservation_stats->>'total' = '0';
    ASSERT summary.equipment_stats->>'total' = '6', 'Equipment counts use the full inventory';
    ASSERT summary.popular_equipment = '[]'::jsonb;
    ASSERT summary.special_loan_summary = '{"active":0,"cancelled":0,"latestActive":null,"returned":0,"total":0,"totalEquipment":0}'::jsonb;

    FOREACH blocked_id IN ARRAY ARRAY[
        '84100000-0000-4000-8000-000000000002', -- approved borrower
        '84100000-0000-4000-8000-000000000004', -- approved staff
        '84100000-0000-4000-8000-000000000005'  -- pending admin
    ] LOOP
        PERFORM set_config('request.jwt.claim.sub', blocked_id, true);
        BEGIN
            PERFORM public.get_admin_report_overview(from_at, to_at, now_at);
            RAISE EXCEPTION 'Non-admin or pending actor received an overview';
        EXCEPTION WHEN insufficient_privilege THEN NULL;
        END;
    END LOOP;
END;
$$;

ROLLBACK;
