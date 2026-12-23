-- Run only on a disposable database with the legacy function installed.
\set ON_ERROR_STOP on
SELECT to_regprocedure('public.check_user_type_conflict(uuid,uuid)') IS NOT NULL AS has_legacy_lookup \gset
\if :has_legacy_lookup
BEGIN;
SET LOCAL plpgsql.check_asserts = on;
INSERT INTO auth.users (id,email) VALUES
('2ecaff01-0000-4000-8000-000000000001','compat-owner@example.invalid'),
('2ecaff01-0000-4000-8000-000000000002','compat-other@example.invalid');
UPDATE public.profiles SET status='approved' WHERE id IN
('2ecaff01-0000-4000-8000-000000000001','2ecaff01-0000-4000-8000-000000000002');
\ir fixtures/verify_fixture_borrower_types.sql
SELECT pg_temp.verify_fixture_borrower_types(ARRAY[
'2ecaff01-0000-4000-8000-000000000001','2ecaff01-0000-4000-8000-000000000002']::uuid[]);
INSERT INTO public.equipment_types(id,name) VALUES
('2ecaff02-0000-4000-8000-000000000001','Compat type A'),('2ecaff02-0000-4000-8000-000000000002','Compat type B');
INSERT INTO public.equipment(id,name,equipment_number,equipment_type_id,status) VALUES
('2ecaff03-0000-4000-8000-000000000001','Compat','COMPAT-1','2ecaff02-0000-4000-8000-000000000001','ready'),
('2ecaff03-0000-4000-8000-000000000002','Compat','COMPAT-2','2ecaff02-0000-4000-8000-000000000001','ready'),
('2ecaff03-0000-4000-8000-000000000003','Compat','COMPAT-3','2ecaff02-0000-4000-8000-000000000002','ready');
INSERT INTO public.reservations(user_id,equipment_id,status,start_date,end_date,pickup_time,return_time)
VALUES('2ecaff01-0000-4000-8000-000000000001','2ecaff03-0000-4000-8000-000000000001','pending','2099-04-06 12:00+07','2099-04-06 15:00+07','12:00','15:00');
CREATE FUNCTION pg_temp.check_types(expected boolean) RETURNS void LANGUAGE plpgsql SET search_path='' AS $test$
DECLARE borrower constant uuid := '2ecaff01-0000-4000-8000-000000000001';
BEGIN
    ASSERT public.check_user_type_conflict(borrower,'2ecaff03-0000-4000-8000-000000000002')=expected;
    ASSERT NOT public.check_user_type_conflict(borrower,'2ecaff03-0000-4000-8000-000000000003');
END;
$test$;
DO $$ BEGIN
    ASSERT NOT has_function_privilege('anon','public.check_user_type_conflict(uuid,uuid)','EXECUTE');
END; $$;
SET LOCAL ROLE service_role;
SELECT pg_temp.check_types(true);
RESET ROLE;
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claim.sub='2ecaff01-0000-4000-8000-000000000001';
SELECT pg_temp.check_types(true);
SET LOCAL request.jwt.claim.sub='2ecaff01-0000-4000-8000-000000000002';
SELECT pg_temp.check_types(false);
RESET ROLE;
UPDATE public.reservations SET status='cancelled' WHERE equipment_id='2ecaff03-0000-4000-8000-000000000001';
SELECT pg_temp.check_types(false);
INSERT INTO public."loanRequests"(user_id,equipment_id,status,start_date,end_date)
VALUES('2ecaff01-0000-4000-8000-000000000001','2ecaff03-0000-4000-8000-000000000001','pending','2099-04-06 12:00+07','2099-04-06 15:00+07');
SET LOCAL ROLE service_role;
SELECT pg_temp.check_types(true);
RESET ROLE;
SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claim.sub='2ecaff01-0000-4000-8000-000000000001';
SELECT pg_temp.check_types(true);
SET LOCAL request.jwt.claim.sub='2ecaff01-0000-4000-8000-000000000002';
SELECT pg_temp.check_types(false);
RESET ROLE;
ROLLBACK;
\else
\echo No optional legacy lookup installed. Run this test on a disposable restored legacy database.
\endif
