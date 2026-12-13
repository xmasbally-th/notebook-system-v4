-- Optional, run once BEFORE 20261204022210. The running application still reads its original profiles.
BEGIN;
DO $$
BEGIN
    IF EXISTS (SELECT FROM information_schema.columns WHERE table_schema='public'
        AND table_name='profiles' AND column_name='pending_user_type') THEN
        RAISE EXCEPTION 'Borrower review is already active. Use the normal review queue.';
    END IF;
END;
$$;

CREATE SCHEMA borrower_transition;
REVOKE ALL ON SCHEMA borrower_transition FROM PUBLIC, anon, authenticated, service_role;
CREATE TABLE borrower_transition.decisions (
    profile_id uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
    selected_type public.user_type NOT NULL,
    reviewer uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    reviewed_at timestamptz NOT NULL DEFAULT now(),
    request_id uuid,
    applied_at timestamptz
);
REVOKE ALL ON borrower_transition.decisions FROM PUBLIC, anon, authenticated, service_role;

-- Require an explicit, authenticated admin decision on the exact type displayed.
CREATE FUNCTION public.stage_borrower_review(p_profile uuid, p_expected public.user_type)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE actor uuid := auth.uid();
BEGIN
    IF NOT EXISTS (SELECT FROM public.profiles WHERE id=actor AND role='admin' AND status='approved') THEN
        RAISE insufficient_privilege;
    END IF;
    PERFORM 1 FROM public.profiles p WHERE p.id=p_profile AND p.status='approved'
        AND p.user_type=p_expected AND NOT (to_jsonb(p) ? 'pending_user_type') FOR UPDATE;
    IF NOT FOUND THEN RAISE SQLSTATE 'PT409' USING MESSAGE='Recheck the profile and borrower type'; END IF;
    INSERT INTO borrower_transition.decisions(profile_id, selected_type, reviewer)
    VALUES (p_profile,p_expected,actor) ON CONFLICT (profile_id) DO NOTHING;
END;
$$;
REVOKE ALL ON FUNCTION public.stage_borrower_review(uuid,public.user_type) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.stage_borrower_review(uuid,public.user_type) TO authenticated;

-- Discard stale approvals. Bind a decision only to the request created by the legacy backfill.
CREATE FUNCTION borrower_transition.track_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE snapshot jsonb := to_jsonb(NEW);
BEGIN
    IF NEW.user_type IS NOT DISTINCT FROM OLD.user_type AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
        RETURN NEW;
    END IF;
    IF NEW.status='approved' AND NEW.user_type IS NULL AND OLD.user_type::text=snapshot->>'legacy_user_type'
       AND OLD.user_type::text=snapshot->>'pending_user_type' THEN
        UPDATE borrower_transition.decisions SET request_id=(snapshot->>'user_type_request_id')::uuid
        WHERE profile_id=NEW.id AND selected_type=OLD.user_type AND request_id IS NULL;
    ELSIF NOT (snapshot ? 'pending_user_type') THEN
        DELETE FROM borrower_transition.decisions WHERE profile_id=NEW.id OR
            (reviewer=NEW.id AND NEW.status IS DISTINCT FROM 'approved');
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER track_staged_borrower_review AFTER UPDATE OF user_type,status ON public.profiles
    FOR EACH ROW EXECUTE FUNCTION borrower_transition.track_change();
NOTIFY pgrst,'reload schema';
COMMIT;
