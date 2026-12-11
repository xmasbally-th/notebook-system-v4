-- Run only against a disposable local Supabase database.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL plpgsql.check_asserts = on;

DO $$
BEGIN
  ASSERT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'protect_profile_fields_trigger'
      AND NOT p.prosecdef
  ), 'Profile protection must use the database role of the caller';
END;
$$;

INSERT INTO auth.users (id, email)
VALUES ('12000000-0000-4000-8000-000000000001', 'profile-guard-fixture@example.invalid'),
       ('12000000-0000-4000-8000-000000000002', 'profile-admin-fixture@example.invalid');

\ir fixtures/verify_fixture_borrower_types.sql
SELECT pg_temp.verify_fixture_borrower_types(ARRAY['12000000-0000-4000-8000-000000000001','12000000-0000-4000-8000-000000000002']::uuid[]);

SET LOCAL ROLE service_role;
UPDATE public.profiles SET role = 'user', status = 'pending'
WHERE id = '12000000-0000-4000-8000-000000000001';
UPDATE public.profiles SET role = 'admin', status = 'approved'
WHERE id = '12000000-0000-4000-8000-000000000002';
RESET ROLE;

SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claim.sub = '12000000-0000-4000-8000-000000000001';
SET LOCAL request.jwt.claims = '{"sub":"12000000-0000-4000-8000-000000000001","role":"authenticated"}';
UPDATE public.profiles SET first_name = 'Fixture edit', role = NULL, status = 'rejected'
WHERE id = '12000000-0000-4000-8000-000000000001';
RESET ROLE;

DO $$
BEGIN
  ASSERT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = '12000000-0000-4000-8000-000000000001'
      AND first_name = 'Fixture edit' AND role = 'user' AND status = 'pending'
  ), 'Editing ordinary profile fields must keep protected fields intact';
END;
$$;

SET LOCAL ROLE authenticated;
SET LOCAL request.jwt.claim.sub = '12000000-0000-4000-8000-000000000002';
SET LOCAL request.jwt.claims = '{"sub":"12000000-0000-4000-8000-000000000002","role":"authenticated"}';
UPDATE public.profiles SET status = 'approved'
WHERE id = '12000000-0000-4000-8000-000000000001';
RESET ROLE;

DO $$
BEGIN
  ASSERT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = '12000000-0000-4000-8000-000000000001'
      AND role = 'user' AND status = 'approved'
  ), 'Existing approved admin approval path must remain available';
END;
$$;

ROLLBACK;
\echo Profile authorization assertions passed.
