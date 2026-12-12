BEGIN;

-- One call is one transaction. Lock in a stable order and return only changed loans.
CREATE FUNCTION public.decide_pending_loans(
    p_loan_ids uuid[], p_decision text, p_source text, p_reason text DEFAULT NULL
) RETURNS TABLE (
    loan_id uuid, start_date timestamptz, end_date timestamptz,
    equipment_name text, equipment_number text, borrower_first_name text,
    borrower_last_name text, borrower_notification_id text
)
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
    actor_id uuid := auth.uid();
    actor_role text := public.get_my_role();
    approving boolean := p_decision = 'approved';
    decision_reason text := nullif(btrim(p_reason), '');
    item record;
BEGIN
    IF actor_id IS NULL OR actor_role IS NULL OR actor_role NOT IN ('staff', 'admin') THEN
        RAISE insufficient_privilege;
    END IF;
    IF p_decision IS NULL OR p_decision NOT IN ('approved', 'rejected')
       OR p_source IS NULL OR p_source NOT IN ('admin', 'staff')
       OR (approving AND decision_reason IS NOT NULL) OR length(decision_reason) > 500
       OR (NOT approving AND p_source = 'staff' AND decision_reason IS NULL) THEN
        RAISE invalid_parameter_value;
    END IF;

    FOR item IN
        SELECT l.id, l.user_id, l.start_date, l.end_date, e.name, e.equipment_number,
               e.status AS equipment_status, p.status AS borrower_status,
               p.first_name, p.last_name, p.user_id AS notification_id
        FROM public."loanRequests" l
        LEFT JOIN public.equipment e ON e.id = l.equipment_id
        LEFT JOIN public.profiles p ON p.id = l.user_id
        WHERE l.id = ANY(p_loan_ids) AND l.status = 'pending'
        ORDER BY l.id FOR UPDATE OF l
    LOOP
        IF approving THEN
            IF item.borrower_status IS DISTINCT FROM 'approved' THEN
                RAISE SQLSTATE 'PT409' USING MESSAGE = 'กรุณาตรวจสอบว่าบัญชีผู้ยืมได้รับการอนุมัติก่อนอนุมัติคำขอยืม';
            END IF;
            IF p_source = 'admin' AND item.equipment_status IS DISTINCT FROM 'ready' THEN
                RAISE SQLSTATE 'PT409' USING MESSAGE = 'อุปกรณ์นี้ไม่พร้อมให้ยืม';
            END IF;
            IF (item.end_date AT TIME ZONE 'Asia/Bangkok')::date < (item.start_date AT TIME ZONE 'Asia/Bangkok')::date THEN
                RAISE SQLSTATE 'PT409' USING MESSAGE = 'วันที่คืนต้องไม่ก่อนวันที่ยืม';
            END IF;
        END IF;

        -- The existing booking triggers enforce type, equipment locks and time conflicts.
        UPDATE public."loanRequests" l
        SET status = p_decision, updated_at = now(),
            approved_by = CASE WHEN approving OR p_source = 'admin' THEN actor_id ELSE l.approved_by END,
            rejection_reason = decision_reason
        WHERE l.id = item.id AND l.status = 'pending';
        IF NOT FOUND THEN CONTINUE; END IF;

        INSERT INTO public.staff_activity_log (
            staff_id, staff_role, action_type, target_type, target_id, target_user_id, is_self_action, details
        ) VALUES (
            actor_id, actor_role, CASE WHEN approving THEN 'approve_loan' ELSE 'reject_loan' END,
            'loan', item.id::text, item.user_id, actor_id = item.user_id,
            jsonb_strip_nulls(jsonb_build_object('equipment_name', item.name,
                'equipment_number', item.equipment_number, 'reason', decision_reason))
        );
        RETURN QUERY SELECT item.id, item.start_date, item.end_date, item.name::text,
            item.equipment_number::text, item.first_name::text, item.last_name::text, item.notification_id::text;
    END LOOP;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.decide_pending_loans(uuid[], text, text, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.decide_pending_loans(uuid[], text, text, text) TO authenticated;

-- Keep the previous C build's single-loan endpoint without a second write path.
CREATE OR REPLACE FUNCTION public.approve_staff_loan_with_audit(p_loan_id uuid)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
    SELECT EXISTS (SELECT 1 FROM public.decide_pending_loans(ARRAY[p_loan_id], 'approved', 'staff'));
$$;

NOTIFY pgrst, 'reload schema';
COMMIT;
