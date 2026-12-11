BEGIN;

CREATE OR REPLACE FUNCTION public.get_my_role()
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
    SELECT role::text FROM public.profiles WHERE id = auth.uid() AND status = 'approved';
$$;

DROP POLICY IF EXISTS notifications_insert_system ON public.notifications;
DROP POLICY IF EXISTS notifications_insert_staff ON public.notifications;
REVOKE INSERT ON public.notifications FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.create_user_notification(uuid, text, text, text, uuid)
    FROM PUBLIC, anon, authenticated;

DROP POLICY IF EXISTS logs_all_staff ON public.staff_activity_log;
CREATE POLICY logs_read_staff ON public.staff_activity_log FOR SELECT TO authenticated
    USING ((SELECT public.get_my_role()) IN ('staff', 'admin'));
-- Older Staff/Admin screens still write their own operational activity.
-- Protected account decisions are written only by trusted database functions.
CREATE POLICY logs_append_own_staff ON public.staff_activity_log FOR INSERT TO authenticated
    WITH CHECK (staff_id = (SELECT auth.uid())
        AND staff_role::text = (SELECT public.get_my_role())
        AND staff_role::text IN ('staff', 'admin')
        AND action_type NOT IN ('approve_borrower_type', 'reject_borrower_type', 'close_account'));
REVOKE UPDATE, DELETE, TRUNCATE ON public.staff_activity_log FROM PUBLIC, anon, authenticated;

ALTER TABLE public.profiles ADD COLUMN account_closed_at timestamptz;

CREATE FUNCTION public.guard_closed_account() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF OLD.account_closed_at IS NOT NULL AND
        (NEW.status IS DISTINCT FROM OLD.status OR NEW.account_closed_at IS DISTINCT FROM OLD.account_closed_at) THEN
        RAISE SQLSTATE 'PT409' USING MESSAGE = 'บัญชีนี้ถูกปิดแล้ว';
    END IF;
    IF NEW.account_closed_at IS DISTINCT FROM OLD.account_closed_at AND current_user NOT IN ('postgres', 'supabase_admin') THEN
        RAISE insufficient_privilege;
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER trg_guard_closed_account BEFORE UPDATE ON public.profiles
FOR EACH ROW EXECUTE FUNCTION public.guard_closed_account();
REVOKE EXECUTE ON FUNCTION public.guard_closed_account() FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.close_user_account(p_user_id uuid, p_actor_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    closed_at timestamptz;
BEGIN
    IF p_user_id = p_actor_id THEN RAISE insufficient_privilege; END IF;
    PERFORM 1 FROM public.profiles WHERE id = p_actor_id AND role = 'admin' AND status = 'approved' FOR SHARE NOWAIT;
    IF NOT FOUND THEN RAISE insufficient_privilege; END IF;
    SELECT account_closed_at INTO closed_at FROM public.profiles WHERE id = p_user_id FOR NO KEY UPDATE NOWAIT;
    IF NOT FOUND THEN RAISE no_data_found; END IF;
    IF closed_at IS NOT NULL THEN RETURN false; END IF;

    UPDATE public.profiles SET status = 'rejected', account_closed_at = now(),
        reject_reason = 'ผู้ดูแลระบบปิดบัญชี', updated_at = now()
    WHERE id = p_user_id;
    INSERT INTO public.staff_activity_log (staff_id, staff_role, action_type, target_type, target_id, target_user_id)
    VALUES (p_actor_id, 'admin', 'close_account', 'profile', p_user_id::text, p_user_id);
    RETURN true;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.close_user_account(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.close_user_account(uuid, uuid) TO service_role;

COMMIT;
