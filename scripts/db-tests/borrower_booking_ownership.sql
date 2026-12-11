-- Use a disposable local fixture. Changes are rolled back.
\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;
BEGIN;

INSERT INTO auth.users (id, email) VALUES
    ('77000000-0000-4000-8000-000000000001', 'booking-ownership-borrower@example.invalid'),
    ('77000000-0000-4000-8000-000000000002', 'booking-ownership-staff@example.invalid');
UPDATE public.profiles SET status = 'approved', role = 'user'
WHERE id = '77000000-0000-4000-8000-000000000001';
UPDATE public.profiles SET status = 'approved', role = 'staff'
WHERE id = '77000000-0000-4000-8000-000000000002';

\ir fixtures/verify_fixture_borrower_types.sql
SELECT pg_temp.verify_fixture_borrower_types(ARRAY['77000000-0000-4000-8000-000000000001','77000000-0000-4000-8000-000000000002']::uuid[]);

INSERT INTO public.equipment (id, equipment_number, name) VALUES
    ('78000000-0000-4000-8000-000000000001', 'AUTH-BOOKING-1', 'Borrower reservation fixture'),
    ('78000000-0000-4000-8000-000000000002', 'AUTH-BOOKING-2', 'Borrower loan fixture'),
    ('78000000-0000-4000-8000-000000000003', 'AUTH-BOOKING-3', 'Staff reservation fixture');

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '77000000-0000-4000-8000-000000000001', true);

DO $$
DECLARE
    borrower CONSTANT uuid := '77000000-0000-4000-8000-000000000001';
    reservation_item CONSTANT uuid := '78000000-0000-4000-8000-000000000001';
    loan_item CONSTANT uuid := '78000000-0000-4000-8000-000000000002';
    reservation_id CONSTANT uuid := '79000000-0000-4000-8000-000000000001';
    forged_status public.reservation_status;
    start_at CONSTANT timestamptz := '2099-12-01 08:30+07';
    end_at CONSTANT timestamptz := '2099-12-01 16:30+07';
BEGIN
    FOREACH forged_status IN ARRAY ARRAY['approved', 'ready', 'completed', NULL]::public.reservation_status[] LOOP
        BEGIN
            INSERT INTO public.reservations (user_id, equipment_id, start_date, end_date, status)
            VALUES (borrower, reservation_item, start_at, end_at, forged_status);
            RAISE EXCEPTION 'Borrower must not choose a staff reservation status';
        EXCEPTION WHEN insufficient_privilege THEN
            NULL;
        END;
    END LOOP;
    BEGIN
        INSERT INTO public.reservations (user_id, equipment_id, start_date, end_date, status,
            approved_at, ready_by, completed_at)
        VALUES (borrower, reservation_item, start_at, end_at, 'pending', now(), borrower, now());
        RAISE EXCEPTION 'Borrower must not populate reservation approval or completion metadata';
    EXCEPTION WHEN insufficient_privilege THEN
        NULL;
    END;
    BEGIN
        INSERT INTO public."loanRequests" (user_id, equipment_id, start_date, end_date, status,
            approved_by, returned_at, return_condition)
        VALUES (borrower, loan_item, start_at, end_at, 'pending', borrower, now(), 'good');
        RAISE EXCEPTION 'Borrower must not populate loan approval or return metadata';
    EXCEPTION WHEN insufficient_privilege THEN
        NULL;
    END;

    INSERT INTO public.reservations (id, user_id, equipment_id, start_date, end_date, status)
    VALUES (reservation_id, borrower, reservation_item, start_at, end_at, 'pending');
    INSERT INTO public."loanRequests" (user_id, equipment_id, start_date, end_date, status)
    VALUES (borrower, loan_item, start_at, end_at, 'pending');

    BEGIN
        UPDATE public.reservations SET status = 'cancelled', completed_by = borrower
        WHERE id = reservation_id;
        RAISE EXCEPTION 'Borrower cancellation must not rewrite workflow history';
    EXCEPTION WHEN insufficient_privilege THEN
        NULL;
    END;
    UPDATE public.reservations SET status = 'cancelled', updated_at = now() WHERE id = reservation_id;
    ASSERT (SELECT status = 'cancelled' AND completed_by IS NULL FROM public.reservations WHERE id = reservation_id);
END;
$$;

SELECT set_config('request.jwt.claim.sub', '77000000-0000-4000-8000-000000000002', true);
INSERT INTO public.reservations (id, user_id, equipment_id, start_date, end_date, status, approved_by, approved_at)
VALUES ('79000000-0000-4000-8000-000000000003', '77000000-0000-4000-8000-000000000002',
        '78000000-0000-4000-8000-000000000003', '2099-12-01 08:30+07', '2099-12-01 16:30+07',
        'approved', '77000000-0000-4000-8000-000000000002', now());
UPDATE public.reservations SET status = 'ready', ready_by = '77000000-0000-4000-8000-000000000002'
WHERE id = '79000000-0000-4000-8000-000000000003';

ROLLBACK;
\echo Borrower booking ownership and workflow metadata assertions passed.
