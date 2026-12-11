BEGIN;

-- Checkout relies on the existing booking check and equipment synchronizer.
-- Bind both so a deployment with a missing trigger has the same contract.
CREATE OR REPLACE TRIGGER trg_check_loan_overlap
BEFORE INSERT OR UPDATE OF start_date, end_date, equipment_id, status ON public."loanRequests"
FOR EACH ROW WHEN (NEW.status IN ('pending', 'approved'))
EXECUTE FUNCTION public.check_loan_overlap_trigger();

CREATE OR REPLACE TRIGGER on_loan_status_sync_equipment
AFTER INSERT OR UPDATE OF status ON public."loanRequests"
FOR EACH ROW EXECUTE FUNCTION public.sync_equipment_status_on_loan();

CREATE OR REPLACE FUNCTION public.create_counter_loan_atomic(
    p_request_id uuid,
    p_actor_id uuid,
    p_equipment_id uuid,
    p_borrower_id uuid,
    p_external_borrower_name text,
    p_external_borrower_org text,
    p_external_borrower_phone text,
    p_purpose text,
    p_due_date date,
    p_return_time time
)
RETURNS TABLE (
    applied boolean,
    loan_id uuid,
    borrower_id uuid,
    borrower_name text,
    borrower_org text,
    equipment_name text,
    equipment_number text,
    started_at timestamptz,
    due_at timestamptz
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
SET timezone = 'Asia/Bangkok'
AS $$
DECLARE
    actor_role text;
    equipment public.equipment%ROWTYPE;
    loan public."loanRequests"%ROWTYPE;
    existing_request boolean;
    resolved_borrower_id uuid := COALESCE(p_borrower_id, p_actor_id);
    external_name text := nullif(btrim(p_external_borrower_name), '');
    external_org text := nullif(btrim(p_external_borrower_org), '');
    external_phone text := nullif(btrim(p_external_borrower_phone), '');
    purpose text := nullif(btrim(p_purpose), '');
    loan_reason text;
    has_type_conflict boolean;
    handoff_time timestamptz;
    return_deadline timestamptz;
BEGIN
    SELECT p.role::text INTO actor_role
    FROM public.profiles p
    WHERE p.id = p_actor_id AND p.status = 'approved' AND p.role IN ('staff', 'admin')
    FOR SHARE;
    IF NOT FOUND THEN
        RAISE insufficient_privilege;
    END IF;

    IF p_request_id IS NULL OR p_equipment_id IS NULL OR p_due_date IS NULL OR NOT isfinite(p_due_date)
       OR p_return_time IS NULL OR p_return_time >= time '24:00:00'
       OR purpose IS NULL OR char_length(purpose) NOT BETWEEN 2 AND 1000
       OR char_length(external_name) > 200 OR char_length(external_org) > 200 OR char_length(external_phone) > 30
       OR (p_borrower_id IS NULL AND external_name IS NULL)
       OR (p_borrower_id IS NOT NULL AND (external_name IS NOT NULL OR external_org IS NOT NULL OR external_phone IS NOT NULL))
    THEN
        RAISE invalid_parameter_value USING MESSAGE = 'ข้อมูลการยืมด่วนไม่ถูกต้อง';
    END IF;

    IF p_borrower_id IS NULL THEN
        borrower_name := '[วิทยากรภายนอก] ' || external_name;
        borrower_org := COALESCE(external_org, 'หน่วยงานภายนอก');
        loan_reason := format('[วิทยากรภายนอก: %s (%s, โทร %s)] %s',
                              external_name, borrower_org, COALESCE(external_phone, '-'), purpose);
    ELSE
        SELECT COALESCE(nullif(btrim(concat_ws(' ', p.first_name, p.last_name)), ''), 'ผู้ยืมในระบบ'),
               COALESCE(d.name, '-')
        INTO borrower_name, borrower_org
        FROM public.profiles p LEFT JOIN public.departments d ON d.id = p.department_id
        WHERE p.id = p_borrower_id AND p.status = 'approved'
        FOR SHARE OF p;

        IF NOT FOUND THEN
            RAISE invalid_parameter_value USING MESSAGE = 'ผู้ยืมในระบบต้องเป็นผู้ใช้ที่ได้รับการอนุมัติแล้ว';
        END IF;
        loan_reason := purpose;
    END IF;

    return_deadline := (p_due_date + p_return_time) AT TIME ZONE 'Asia/Bangkok';

    -- Serialize retries before touching the shared equipment row.
    PERFORM pg_advisory_xact_lock(hashtextextended(p_request_id::text, 6472));
    SELECT l.* INTO loan FROM public."loanRequests" l WHERE l.id = p_request_id;
    existing_request := FOUND;
    IF existing_request AND (
        loan.approved_by IS DISTINCT FROM p_actor_id OR loan.user_id IS DISTINCT FROM resolved_borrower_id
        OR loan.equipment_id IS DISTINCT FROM p_equipment_id OR loan.end_date IS DISTINCT FROM return_deadline
        OR loan.return_time IS DISTINCT FROM p_return_time OR loan.reason IS DISTINCT FROM loan_reason
    ) THEN
        RAISE SQLSTATE 'PT409' USING MESSAGE = 'รายการนี้ถูกบันทึกด้วยข้อมูลอื่นแล้ว';
    END IF;

    -- Same order as regular pickup/return and special loans: equipment before loan mutation.
    SELECT e.* INTO STRICT equipment FROM public.equipment e
    WHERE e.id = p_equipment_id FOR NO KEY UPDATE;

    IF NOT existing_request THEN
        IF equipment.is_active IS FALSE OR equipment.status IS NULL OR equipment.status::text NOT IN ('ready', 'active')
           OR EXISTS (SELECT 1 FROM public."loanRequests" l WHERE l.equipment_id = p_equipment_id AND l.status = 'approved')
           OR EXISTS (SELECT 1 FROM public.special_loan_requests s WHERE s.status = 'active' AND s.equipment_ids @> ARRAY[p_equipment_id])
        THEN
            RAISE SQLSTATE 'PT409' USING MESSAGE = 'อุปกรณ์นี้ไม่พร้อมให้ยืม';
        END IF;

        handoff_time := clock_timestamp();
        IF return_deadline <= handoff_time THEN
            RAISE invalid_parameter_value USING MESSAGE = 'วันและเวลาที่คืนต้องอยู่หลังเวลาปัจจุบัน';
        END IF;

        -- The old action checked this optional RPC when deployed.
        IF to_regprocedure('public.check_user_type_conflict(uuid,uuid)') IS NOT NULL THEN
            EXECUTE 'SELECT public.check_user_type_conflict(check_user_id => $1, check_equipment_id => $2)'
            INTO has_type_conflict USING resolved_borrower_id, p_equipment_id;
            IF has_type_conflict THEN
                RAISE SQLSTATE 'PT409' USING MESSAGE = 'ผู้ยืมมีการจองหรือยืมอุปกรณ์ประเภทนี้อยู่แล้ว';
            END IF;
        END IF;

        BEGIN
            INSERT INTO public."loanRequests" (
                id, user_id, equipment_id, start_date, end_date, return_time, status, reason, approved_by
            ) VALUES (
                p_request_id, resolved_borrower_id, p_equipment_id, handoff_time, return_deadline,
                p_return_time, 'approved', loan_reason, p_actor_id
            ) RETURNING * INTO loan;
        EXCEPTION WHEN raise_exception THEN
            IF SQLERRM LIKE 'OVERLAP_LOAN:%' THEN
                RAISE SQLSTATE 'PT409' USING MESSAGE = 'ช่วงเวลานี้มีคิวจองหรือยืมอุปกรณ์อยู่แล้ว',
                    DETAIL = 'COUNTER_TIME_CONFLICT';
            END IF;
            RAISE;
        END;

        -- Fail closed if the synchronization trigger is disabled.
        IF NOT EXISTS (SELECT 1 FROM public.equipment e WHERE e.id = p_equipment_id AND e.status = 'borrowed') THEN
            RAISE EXCEPTION 'Counter equipment synchronization did not complete';
        END IF;

        INSERT INTO public.staff_activity_log (
            staff_id, staff_role, action_type, target_type, target_id, target_user_id, details
        ) VALUES (
            p_actor_id, actor_role, 'approve_loan', 'loan', loan.id::text, resolved_borrower_id,
            jsonb_strip_nulls(jsonb_build_object(
                'borrowerType', CASE WHEN p_borrower_id IS NULL THEN 'external' ELSE 'internal' END,
                'externalName', external_name,
                'equipment_name', equipment.name,
                'equipment_number', equipment.equipment_number,
                'equipmentNumber', equipment.equipment_number
            ))
        );
    END IF;

    applied := NOT existing_request;
    loan_id := loan.id;
    borrower_id := loan.user_id;
    equipment_name := equipment.name;
    equipment_number := equipment.equipment_number;
    started_at := loan.start_date;
    due_at := loan.end_date;
    RETURN NEXT;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.create_counter_loan_atomic(uuid,uuid,uuid,uuid,text,text,text,text,date,time)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.create_counter_loan_atomic(uuid,uuid,uuid,uuid,text,text,text,text,date,time)
TO service_role;
NOTIFY pgrst, 'reload schema';

COMMIT;
