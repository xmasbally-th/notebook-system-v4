BEGIN;

CREATE FUNCTION public.approve_staff_loan_with_audit(p_loan_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    actor_id uuid := auth.uid();
    actor_role text := public.get_my_role();
    borrower_id uuid;
    item_id uuid;
    item_name text;
    item_number text;
BEGIN
    IF actor_id IS NULL OR actor_role IS NULL OR actor_role NOT IN ('staff', 'admin') THEN
        RAISE insufficient_privilege;
    END IF;

    UPDATE public."loanRequests" l
    SET status = 'approved', approved_by = actor_id, updated_at = now()
    WHERE l.id = p_loan_id
      AND l.status = 'pending'
      AND EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = l.user_id AND p.status = 'approved')
    RETURNING l.user_id, l.equipment_id INTO borrower_id, item_id;

    IF NOT FOUND THEN
        RETURN false;
    END IF;

    SELECT e.name, e.equipment_number INTO item_name, item_number
    FROM public.equipment e WHERE e.id = item_id;

    INSERT INTO public.staff_activity_log (
        staff_id, staff_role, action_type, target_type, target_id, target_user_id, is_self_action, details
    ) VALUES (
        actor_id, actor_role, 'approve_loan', 'loan', p_loan_id::text, borrower_id, actor_id = borrower_id,
        jsonb_build_object('equipment_name', item_name, 'equipment_number', item_number)
    );
    RETURN true;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.approve_staff_loan_with_audit(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.approve_staff_loan_with_audit(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
