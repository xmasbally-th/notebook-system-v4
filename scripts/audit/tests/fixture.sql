-- Minimal, synthetic data for an empty disposable database, never the clone.
BEGIN;
DO $$
BEGIN
    IF current_database() <> 'history_fixture' OR to_regnamespace('auth') IS NOT NULL THEN
        RAISE EXCEPTION 'Requires a fresh history_fixture database';
    END IF;
END $$;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE TABLE public.profiles (id uuid PRIMARY KEY);
CREATE TABLE public."loanRequests" (
    id uuid PRIMARY KEY, status text, approved_by uuid, rejected_by uuid, user_id uuid, equipment_id uuid
);
CREATE TABLE public.reservations (
    id uuid PRIMARY KEY, loan_id uuid, user_id uuid, equipment_id uuid, status text, completed_by uuid
);
CREATE TABLE public.staff_activity_log (
    target_type text, target_id text, action_type text, target_user_id uuid, staff_id uuid, staff_role text, details jsonb
);
CREATE FUNCTION pg_temp.key(n int) RETURNS uuid LANGUAGE sql STRICT AS $$ SELECT md5(n::text)::uuid $$;

INSERT INTO auth.users SELECT pg_temp.key(n) FROM generate_series(1,5) AS n;
INSERT INTO public.profiles SELECT pg_temp.key(n) FROM unnest(ARRAY[1,2,3,6]) AS n;
INSERT INTO public."loanRequests"
SELECT pg_temp.key(n), status, pg_temp.key(approved), pg_temp.key(rejected), pg_temp.key(borrower), pg_temp.key(8)
FROM (VALUES
    (11, 'returned', 2, NULL, 1), (12, 'returned', NULL, NULL, 1),
    (13, 'returned', 2, NULL, 1), (14, 'returned', 2, NULL, 1),
    (15, 'returned', NULL, NULL, 1), (16, 'returned', NULL, NULL, 1),
    (17, 'returned', 2, NULL, 1), (18, 'returned', NULL, NULL, 1),
    (19, 'returned', NULL, NULL, 4), (20, 'returned', NULL, NULL, 1),
    (21, 'rejected', NULL, 3, 1), (22, 'rejected', 3, NULL, 1),
    (23, 'rejected', NULL, NULL, 1), (24, 'pending', NULL, NULL, 1),
    (25, 'approved', 3, NULL, 1), (26, 'returned', 2, NULL, 1)
) AS loans(n,status,approved,rejected,borrower);
INSERT INTO public.staff_activity_log
SELECT 'loan', pg_temp.key(n)::text, action, pg_temp.key(borrower), pg_temp.key(staff), 'staff', '{}'
FROM (VALUES
    (11, 'approve_loan', 1, 2), (11, 'mark_returned', 1, 3),
    (12, 'approve_loan', 1, 2), (12, 'mark_returned', 1, 3), (12, 'mark_returned', 1, 3),
    (13, 'approve_loan', 1, 3),
    (14, 'approve_loan', 1, 2), (14, 'approve_loan', 1, 2),
    (15, 'approve_loan', 4, 2), (16, 'mark_returned', 1, 3),
    (19, 'mark_returned', 1, 3), (20, 'reject_loan', 1, 3),
    (21, 'reject_loan', 1, 3), (22, 'reject_loan', 1, 3),
    (25, 'approve_loan', 1, 3), (26, 'approve_loan', 1, 2), (26, 'reject_loan', 1, 3)
) AS audit(n,action,borrower,staff);
INSERT INTO public.reservations
SELECT pg_temp.key(n+100), pg_temp.key(n), user_id, equipment_id, 'completed', pg_temp.key(2)
FROM (VALUES (18), (19)) AS ids(n) JOIN public."loanRequests" ON id = pg_temp.key(n);
INSERT INTO public.staff_activity_log
SELECT 'reservation', id::text, 'convert_to_loan', user_id, completed_by, 'staff',
       jsonb_build_object('loan_id', pg_temp.key(18))
FROM public.reservations;
COMMIT;
