-- Use a disposable local database with socket access for both sessions.
\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;
CREATE EXTENSION IF NOT EXISTS dblink WITH SCHEMA extensions;
SET search_path = public, extensions;

BEGIN;
INSERT INTO auth.users(id,email) VALUES
('a5000000-0000-4000-8000-000000000001','type-review-admin@example.invalid'),
('a5000000-0000-4000-8000-000000000002','type-review-borrower@example.invalid'),
('a5000000-0000-4000-8000-000000000003','type-review-booker@example.invalid');
UPDATE public.profiles SET status='approved', role='admin', user_type='staff'
WHERE id='a5000000-0000-4000-8000-000000000001';
UPDATE public.profiles SET status='approved', pending_user_type='lecturer',
    user_type_request_id='a6000000-0000-4000-8000-000000000001', user_type_requested_at=now()
WHERE id='a5000000-0000-4000-8000-000000000002';
UPDATE public.profiles SET status='approved', pending_user_type='student',
    user_type_request_id='a6000000-0000-4000-8000-000000000002', user_type_requested_at=now()
WHERE id='a5000000-0000-4000-8000-000000000003';
INSERT INTO public.equipment(id,equipment_number,name)
VALUES ('a7000000-0000-4000-8000-000000000001','TYPE-REVIEW-RACE','Borrower type race fixture');
COMMIT;

CREATE FUNCTION pg_temp.wait_for_type_review_owner() RETURNS void LANGUAGE plpgsql AS $$
DECLARE
    deadline timestamptz := clock_timestamp() + interval '5 seconds';
BEGIN
    LOOP
        PERFORM pg_stat_clear_snapshot();
        EXIT WHEN EXISTS (
            SELECT 1 FROM pg_stat_activity waiting
            JOIN pg_stat_activity blocker ON blocker.pid=ANY(pg_blocking_pids(waiting.pid))
            WHERE waiting.application_name='type_review_second'
              AND blocker.application_name='type_review_first'
        );
        IF clock_timestamp() > deadline THEN
            RAISE EXCEPTION 'A competing type review operation did not wait';
        END IF;
        PERFORM pg_sleep(0.025);
    END LOOP;
END;
$$;

DO $$
DECLARE
    actor CONSTANT uuid := 'a5000000-0000-4000-8000-000000000001';
    borrower CONSTANT uuid := 'a5000000-0000-4000-8000-000000000002';
    booker CONSTANT uuid := 'a5000000-0000-4000-8000-000000000003';
    booker_request CONSTANT uuid := 'a6000000-0000-4000-8000-000000000002';
    review_request CONSTANT uuid := 'a6000000-0000-4000-8000-000000000001';
    equipment_id CONSTANT uuid := 'a7000000-0000-4000-8000-000000000001';
    review_sql CONSTANT text := format('SELECT user_type::text FROM public.review_borrower_type_request(%L,%L,%L,true)',
        borrower,review_request,actor);
    revoke_sql CONSTANT text := format('UPDATE public.profiles SET status=''rejected'' WHERE id=%L', actor);
    outcome text;
BEGIN
    PERFORM dblink_connect('first', 'dbname=' || current_database() || ' application_name=type_review_first');
    PERFORM dblink_connect('second', 'dbname=' || current_database() || ' application_name=type_review_second');
    PERFORM dblink_exec('first', 'SET ROLE service_role');
    PERFORM dblink_exec('second', 'SET ROLE service_role');

    PERFORM dblink_exec('first', 'BEGIN');
    PERFORM dblink_exec('first', revoke_sql);
    BEGIN
        PERFORM * FROM dblink('second', review_sql) AS result(value text);
        RAISE EXCEPTION 'Admin with a pending revocation must not begin a review';
    EXCEPTION WHEN SQLSTATE 'PT409' THEN NULL;
    END;
    PERFORM dblink_exec('first', 'COMMIT');
    BEGIN
        PERFORM * FROM dblink('second', review_sql) AS result(value text);
        RAISE EXCEPTION 'A revoked admin must not act through the service endpoint';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    PERFORM dblink_exec('first', format('UPDATE public.profiles SET status=''approved'' WHERE id=%L', actor));

    -- If the review obtains its lock first, revocation waits for the decision.
    PERFORM dblink_exec('first', 'BEGIN');
    SELECT value INTO STRICT outcome FROM dblink('first', review_sql) AS result(value text);
    ASSERT outcome='lecturer';
    PERFORM dblink_send_query('second', revoke_sql);
    PERFORM pg_temp.wait_for_type_review_owner();
    PERFORM dblink_exec('first', 'COMMIT');
    PERFORM * FROM dblink_get_result('second') AS result(result text);
    PERFORM * FROM dblink_get_result('second') AS result(result text);
    ASSERT (SELECT status='rejected' FROM public.profiles p WHERE p.id=actor);
    ASSERT (SELECT user_type='lecturer' AND user_type_approved_by=actor FROM public.profiles p WHERE p.id=borrower);

    PERFORM dblink_exec('first', format('UPDATE public.profiles SET status=''approved'' WHERE id=%L', actor));
    PERFORM dblink_exec('first', 'BEGIN');
    SELECT value INTO STRICT outcome FROM dblink('first', format(
        'SELECT user_type::text FROM public.review_borrower_type_request(%L,%L,%L,true)',booker,booker_request,actor
    )) AS result(value text);
    ASSERT outcome='student';
    PERFORM dblink_exec('second','SET ROLE authenticated');
    PERFORM dblink_exec('second',format('SET request.jwt.claim.sub = %L',booker));
    PERFORM dblink_send_query('second',format(
        'INSERT INTO public.reservations(user_id,equipment_id,start_date,end_date,status)
         VALUES (%L,%L,now()+interval ''1 day'',now()+interval ''2 days'',''pending'') RETURNING id::text',
        booker,equipment_id
    ));
    PERFORM pg_temp.wait_for_type_review_owner();
    PERFORM dblink_exec('first','COMMIT');
    SELECT value INTO STRICT outcome FROM dblink_get_result('second') AS result(value text);
    PERFORM * FROM dblink_get_result('second') AS result(value text);
    ASSERT outcome IS NOT NULL;
    ASSERT (SELECT user_type='student' FROM public.profiles p WHERE p.id=booker);

    PERFORM dblink_disconnect('first');
    PERFORM dblink_disconnect('second');
END;
$$;

BEGIN;
DELETE FROM public.staff_activity_log WHERE staff_id='a5000000-0000-4000-8000-000000000001';
DELETE FROM public.notifications WHERE user_id::text LIKE 'a5000000-0000-4000-8000-00000000000%'
    OR related_entity_id::text LIKE 'a5000000-0000-4000-8000-00000000000%';
DELETE FROM public.reservations WHERE equipment_id='a7000000-0000-4000-8000-000000000001';
DELETE FROM public.equipment WHERE id='a7000000-0000-4000-8000-000000000001';
DELETE FROM public.profiles WHERE id::text LIKE 'a5000000-0000-4000-8000-00000000000%';
DELETE FROM auth.users WHERE id::text LIKE 'a5000000-0000-4000-8000-00000000000%';
COMMIT;
\echo Type review and actor revocation ordering assertions passed.
