-- A disposable-fixture helper for scenarios that start after type review.
CREATE OR REPLACE FUNCTION pg_temp.verify_fixture_borrower_types(
    profile_ids uuid[], fixture_type public.user_type DEFAULT 'student'
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
    fixture_admin CONSTANT uuid := gen_random_uuid();
    profile_id uuid;
    request_id uuid;
BEGIN
    INSERT INTO auth.users(id, email) VALUES (fixture_admin, fixture_admin::text || '@example.invalid');
    UPDATE public.profiles SET status = 'approved', role = 'admin' WHERE id = fixture_admin;

    FOREACH profile_id IN ARRAY profile_ids LOOP
        UPDATE public.profiles p SET pending_user_type = fixture_type, user_type_request_id = gen_random_uuid(),
            user_type_requested_at = now()
        WHERE p.id = profile_id RETURNING p.user_type_request_id INTO STRICT request_id;
        PERFORM public.review_borrower_type_request(profile_id, request_id, fixture_admin, true);
    END LOOP;

    -- Keep prior tests' activity and notification counts scoped to their action.
    DELETE FROM public.staff_activity_log WHERE staff_id = fixture_admin;
    DELETE FROM public.notifications WHERE user_id = fixture_admin OR related_entity_id = fixture_admin;
    DELETE FROM public.profiles WHERE id = fixture_admin;
    DELETE FROM auth.users WHERE id = fixture_admin;
END;
$$;
