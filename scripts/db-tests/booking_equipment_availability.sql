-- Disposable PostgreSQL only. Nothing here changes an existing item.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL plpgsql.check_asserts = on;

INSERT INTO auth.users(id,email) VALUES
    ('82220000-0000-4000-8000-000000000001','availability-a@example.invalid'),
    ('82220000-0000-4000-8000-000000000002','availability-b@example.invalid');
UPDATE public.profiles SET status='approved' WHERE id IN
    ('82220000-0000-4000-8000-000000000001','82220000-0000-4000-8000-000000000002');
\ir fixtures/verify_fixture_borrower_types.sql
SELECT pg_temp.verify_fixture_borrower_types(ARRAY[
    '82220000-0000-4000-8000-000000000001','82220000-0000-4000-8000-000000000002']::uuid[]);

-- Both forms were opened while the item was ready. A rejected write must not
-- consume capacity, enqueue an event or change the equipment.
DO $$
DECLARE
    a constant uuid := '82220000-0000-4000-8000-000000000001';
    b constant uuid := '82220000-0000-4000-8000-000000000002';
    item uuid;
    scenario record;
    kind text;
    detail text;
    events bigint := (SELECT count(*) FROM public.notification_events);
BEGIN
    FOR scenario IN SELECT * FROM (VALUES
        ('borrowed',true), ('maintenance',true), ('ready',false), ('retired',true)
    ) AS v(state,enabled) LOOP
        INSERT INTO public.equipment(equipment_number,name,status)
        VALUES ('AVAIL-'||scenario.state,'Stale form fixture','ready') RETURNING id INTO item;
        UPDATE public.equipment SET status=scenario.state::public.equipment_status,
            is_active=scenario.enabled WHERE id=item;
        FOREACH kind IN ARRAY ARRAY['loanRequests','reservations'] LOOP
            BEGIN
                EXECUTE format('INSERT INTO public.%I(user_id,equipment_id,status,start_date,end_date)
                    VALUES ($1,$2,''pending'',''2099-04-06 09:00+07'',''2099-04-06 12:00+07'')',kind)
                USING a,item;
                RAISE ASSERT_FAILURE USING MESSAGE = kind||' accepted '||scenario.state;
            EXCEPTION WHEN SQLSTATE 'PT409' THEN
                GET STACKED DIAGNOSTICS detail = PG_EXCEPTION_DETAIL;
                ASSERT detail = 'BOOKING_EQUIPMENT_UNAVAILABLE';
            END;
        END LOOP;
        ASSERT NOT EXISTS (SELECT FROM public."loanRequests" WHERE equipment_id=item);
        ASSERT NOT EXISTS (SELECT FROM public.reservations WHERE equipment_id=item);
        ASSERT (SELECT status::text=scenario.state AND is_active=scenario.enabled
                FROM public.equipment WHERE id=item);
    END LOOP;
    ASSERT (SELECT count(*)=events FROM public.notification_events);

    -- An actual checkout may coexist with a later reservation. The next
    -- slot starts exactly at the return time and must still be allowed.
    INSERT INTO public.equipment(equipment_number,name,status)
    VALUES ('AVAIL-ACTUAL','Real checkout fixture','ready') RETURNING id INTO item;
    INSERT INTO public."loanRequests"(user_id,equipment_id,status,start_date,end_date,return_time)
    VALUES (a,item,'approved','2099-04-06 09:00+07','2099-04-06 12:00+07','12:00');
    ASSERT (SELECT status='borrowed' FROM public.equipment WHERE id=item);
    BEGIN
        INSERT INTO public.reservations(user_id,equipment_id,status,start_date,end_date,pickup_time,return_time)
        VALUES (b,item,'pending','2099-04-06 11:00+07','2099-04-06 15:00+07','11:00','15:00');
        RAISE ASSERT_FAILURE USING MESSAGE='overlapping slot accepted';
    EXCEPTION WHEN raise_exception THEN
        ASSERT SQLERRM LIKE 'OVERLAP_RESERVATION:%';
    END;
    INSERT INTO public.reservations(user_id,equipment_id,status,start_date,end_date,pickup_time,return_time)
    VALUES (b,item,'pending','2099-04-06 12:00+07','2099-04-06 15:00+07','12:00','15:00');
    ASSERT (SELECT count(*)=1 FROM public.reservations WHERE equipment_id=item);
END;
$$;
ROLLBACK;
