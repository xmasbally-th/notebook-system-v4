-- Synthetic rows for the overview parity test and the disposable HTTP benchmark.
-- Run inside a transaction as postgres on a clean, disposable database.
INSERT INTO public.departments (id, name) VALUES
    ('84000000-0000-4000-8000-000000000001', 'ฝ่ายวิจัย'),
    ('84000000-0000-4000-8000-000000000002', 'ฝ่ายบริการ'),
    ('84000000-0000-4000-8000-000000000003', 'ฝ่ายซ่อมบำรุง');

INSERT INTO auth.users (id, email)
SELECT ('84100000-0000-4000-8000-00000000000' || n)::uuid,
       'report-fixture-' || n || '@example.invalid'
FROM generate_series(1, 6) n;

UPDATE public.profiles
SET role = CASE right(id::text, 1) WHEN '1' THEN 'admin' WHEN '4' THEN 'staff' WHEN '5' THEN 'admin' ELSE 'user' END::public.user_role,
    status = CASE WHEN right(id::text, 1) = '5' THEN 'pending' ELSE 'approved' END::public.user_status,
    department_id = CASE right(id::text, 1)
        WHEN '2' THEN '84000000-0000-4000-8000-000000000001'
        WHEN '3' THEN '84000000-0000-4000-8000-000000000002'
        WHEN '6' THEN '84000000-0000-4000-8000-000000000003'
    END::uuid
WHERE id::text LIKE '84100000-0000-4000-8000-00000000000_';

INSERT INTO public.equipment (id, name, equipment_number, status)
SELECT ('84200000-0000-4000-8000-00000000000' || n)::uuid,
       'อุปกรณ์ทดสอบ ' || n, 'QA-REPORT-' || n, state::public.equipment_status
FROM (VALUES (1,'ready'),(2,'borrowed'),(3,'borrowed'),(4,'maintenance'),(5,'retired'),(6,'ready')) fixture(n,state);

-- Preserve deliberately chosen historical and current states without firing the
-- operational triggers during fixture loading.
SET LOCAL session_replication_role = replica;

INSERT INTO public."loanRequests" (user_id, equipment_id, status, start_date, end_date, created_at)
SELECT '84100000-0000-4000-8000-000000000002', '84200000-0000-4000-8000-000000000006',
       'returned', occurred, occurred + interval '3 hours', occurred
FROM generate_series(1, 49992) n
CROSS JOIN LATERAL (
    SELECT CASE WHEN n <= 1200 THEN '2026-12-01 00:00Z'::timestamptz
                ELSE '2026-10-01 02:00Z'::timestamptz END AS occurred
) t;

INSERT INTO public."loanRequests"
    (id, user_id, equipment_id, status, created_at, start_date, end_date, return_time)
SELECT ('84300000-0000-4000-8000-00000000000' || n)::uuid,
       ('84100000-0000-4000-8000-00000000000' || borrower)::uuid,
       ('84200000-0000-4000-8000-00000000000' || equipment)::uuid,
       state, created_at::timestamptz, due::timestamptz - interval '1 day', due::timestamptz, return_time::time
FROM (VALUES
    (1,2,2,'approved','2026-11-30 17:00:00Z',    '2026-11-30 18:00Z',NULL),
    (2,2,1,'approved','2026-12-01 09:00:00Z',    '2026-12-01 02:00Z','16:59'),
    (3,3,3,'approved','2026-11-30 16:59:59.999Z','2026-12-01 02:00Z','16:00'),
    (4,3,4,'approved','2026-12-01 00:00:00Z',    '2026-11-30 02:00Z','16:00'),
    (5,3,3,'pending', '2026-12-01 00:01:00Z',    '2026-12-02 02:00Z','16:00'),
    (6,5,1,'rejected','2026-12-01 16:59:59.999Z','2026-12-03 02:00Z','16:00'),
    (7,2,1,'returned','2026-12-01 17:00:00Z',    '2026-12-01 02:00Z','16:00'),
    (8,2,5,'approved','2026-11-30 00:00:00Z',    '2026-11-30 02:00Z','16:00')
) fixture(n, borrower, equipment, state, created_at, due, return_time);

INSERT INTO public.reservations
    (id, user_id, equipment_id, status, created_at, start_date, end_date, loan_id)
SELECT ('84400000-0000-4000-8000-00000000000' || n)::uuid,
       ('84100000-0000-4000-8000-00000000000' || borrower)::uuid,
       ('84200000-0000-4000-8000-00000000000' || equipment)::uuid, state::public.reservation_status,
       '2026-12-01 00:00Z', '2026-12-02 02:00Z', '2026-12-02 10:00Z', loan_id::uuid
FROM (VALUES
    (1,2,2,'approved',NULL),
    (2,3,3,'approved',NULL),
    (3,2,2,'completed','84300000-0000-4000-8000-000000000001'),
    (4,3,4,'pending',NULL),
    (5,2,1,'cancelled',NULL),
    (6,5,4,'rejected',NULL),
    (7,3,3,'ready',NULL)
) fixture(n, borrower, equipment, state, loan_id);

INSERT INTO public.special_loan_requests
    (id, borrower_id, borrower_name, borrower_phone, equipment_type_name, quantity, loan_date, return_date, purpose,
     status, created_at, created_by)
SELECT ('84500000-0000-4000-8000-00000000000' || n)::uuid,
       '84100000-0000-4000-8000-000000000002', 'ผู้ยืมทดสอบ ' || n, 'fixture-private-phone',
       'โน้ตบุ๊ก', quantity, '2026-12-01', '2026-12-02',
       'ทดสอบรายงาน', state, created_at::timestamptz, '84100000-0000-4000-8000-000000000001'
FROM (VALUES
    (1,1,'active',   '2026-12-01 00:00Z'),
    (2,2,'active',   '2026-12-01 06:00Z'),
    (3,3,'active',   '2026-12-01 06:00Z'),
    (4,4,'returned', '2026-12-01 07:00Z'),
    (5,5,'cancelled','2026-12-01 08:00Z'),
    (6,6,'active',   '2026-12-01 17:00Z')
) fixture(n,quantity,state,created_at);

SET LOCAL session_replication_role = origin;
