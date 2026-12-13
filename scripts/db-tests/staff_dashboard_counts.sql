-- Frozen date-only contract for the rollback app. C uses dashboard_activity (dashboard_bangkok.sql).
-- Run as postgres on a disposable local database. Fixture changes roll back.
\set ON_ERROR_STOP on
BEGIN;
SET plpgsql.check_asserts = on;
SET LOCAL TIME ZONE 'Asia/Bangkok';

INSERT INTO auth.users (id, email)
VALUES
    ('79000000-0000-4000-8000-000000000001', 'summary-staff@example.invalid'),
    ('79000000-0000-4000-8000-000000000002', 'summary-borrower@example.invalid'),
    ('79000000-0000-4000-8000-000000000003', 'summary-pending-staff@example.invalid'),
    ('79000000-0000-4000-8000-000000000004', 'summary-other@example.invalid');
UPDATE public.profiles SET status = 'approved'
WHERE id IN ('79000000-0000-4000-8000-000000000001', '79000000-0000-4000-8000-000000000002',
             '79000000-0000-4000-8000-000000000004');
UPDATE public.profiles SET role = 'staff'
WHERE id IN ('79000000-0000-4000-8000-000000000001', '79000000-0000-4000-8000-000000000003');

\ir fixtures/verify_fixture_borrower_types.sql
SELECT pg_temp.verify_fixture_borrower_types(ARRAY['79000000-0000-4000-8000-000000000002','79000000-0000-4000-8000-000000000004']::uuid[]);

INSERT INTO public.equipment (id, name, equipment_number)
SELECT ('79100000-0000-4000-8000-00000000000' || i)::uuid, 'Dashboard fixture', 'QA-DASHBOARD-' || i
FROM generate_series(1, 7) AS i;

INSERT INTO public."loanRequests" (user_id, equipment_id, status, start_date, end_date, updated_at)
SELECT '79000000-0000-4000-8000-000000000002', ('79100000-0000-4000-8000-00000000000' || i)::uuid,
       state, '2026-11-25 00:00:00Z', due::timestamptz, updated::timestamptz
FROM (VALUES
    (1, 'approved', '2026-11-30 23:59:59.999Z', '2026-11-30 23:59:59.999Z'),
    (2, 'approved', '2026-12-01 00:00:00Z',     '2026-12-01 00:00:00Z'),
    (3, 'approved', '2026-12-01 23:59:59.999Z', '2026-12-01 08:00:00Z'),
    (4, 'approved', '2026-12-02 00:00:00Z',     '2026-11-30 08:00:00Z'),
    (5, 'pending',  '2026-12-02 00:00:00Z',     '2026-12-01 08:00:00Z'),
    (6, 'returned', '2026-12-01 00:00:00Z',     '2026-12-01 00:00:00Z')
) AS f(i, state, due, updated);

INSERT INTO public.reservations (user_id, equipment_id, status, start_date, end_date)
VALUES ('79000000-0000-4000-8000-000000000002', '79100000-0000-4000-8000-000000000007',
        'pending', '2026-12-02 02:00Z', '2026-12-02 10:00Z');

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '79000000-0000-4000-8000-000000000001', true);

DO $$
DECLARE
    actual record;
    expected record;
BEGIN
    ASSERT NOT has_function_privilege('anon', 'public.get_staff_dashboard_counts(date)', 'EXECUTE');

    SELECT * INTO STRICT actual FROM public.get_staff_dashboard_counts('2026-12-01');
    SELECT
        (SELECT count(*) FROM public."loanRequests") AS total,
        (SELECT count(*) FROM public."loanRequests" WHERE status = 'pending') AS pending,
        (SELECT count(*) FROM public."loanRequests" WHERE status = 'approved') AS approved,
        (SELECT count(*) FROM public."loanRequests" WHERE status = 'approved' AND end_date < '2026-12-01 00:00Z') AS overdue,
        (SELECT count(*) FROM public.reservations WHERE status = 'pending') AS pending_reservations,
        (SELECT count(*) FROM public."loanRequests" WHERE status = 'approved' AND updated_at >= '2026-12-01 00:00Z') AS today_borrowed,
        (SELECT count(*) FROM public."loanRequests" WHERE status = 'returned' AND updated_at >= '2026-12-01 00:00Z') AS today_returned,
        (SELECT count(*) FROM public."loanRequests" WHERE status = 'approved'
             AND end_date BETWEEN '2026-12-01 00:00Z' AND '2026-12-01 23:59:59.999Z') AS today_due
    INTO expected;
    ASSERT row_to_json(actual)::jsonb = row_to_json(expected)::jsonb;
    ASSERT actual.total >= 6 AND actual.pending_reservations >= 1;

    PERFORM set_config('request.jwt.claim.sub', '79000000-0000-4000-8000-000000000003', true);
    BEGIN
        PERFORM public.get_staff_dashboard_counts('2026-12-01');
        RAISE EXCEPTION 'Pending staff should not receive dashboard counts';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;

    PERFORM set_config('request.jwt.claim.sub', '79000000-0000-4000-8000-000000000002', true);
    ASSERT (SELECT count(*) FROM public."loanRequests" WHERE user_id = auth.uid()) = 6;
    ASSERT (SELECT count(*) FROM public.reservations WHERE user_id = auth.uid()) = 1;
    BEGIN
        PERFORM public.get_staff_dashboard_counts('2026-12-01');
        RAISE EXCEPTION 'A borrower should not receive staff dashboard counts';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;

    PERFORM set_config('request.jwt.claim.sub', '79000000-0000-4000-8000-000000000004', true);
    ASSERT NOT EXISTS (SELECT 1 FROM public."loanRequests" WHERE user_id = '79000000-0000-4000-8000-000000000002');
    ASSERT NOT EXISTS (SELECT 1 FROM public.reservations WHERE user_id = '79000000-0000-4000-8000-000000000002');
END;
$$;

ROLLBACK;
