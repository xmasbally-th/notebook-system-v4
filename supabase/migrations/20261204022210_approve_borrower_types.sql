BEGIN;

ALTER TABLE public.profiles
    ADD COLUMN legacy_user_type public.user_type,
    ADD COLUMN pending_user_type public.user_type,
    ADD COLUMN user_type_request_id uuid,
    ADD COLUMN user_type_requested_at timestamptz,
    ADD COLUMN rejected_user_type public.user_type,
    ADD COLUMN user_type_reject_reason text,
    ADD COLUMN user_type_approved_at timestamptz,
    ADD COLUMN user_type_approved_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
    ADD CONSTRAINT profiles_borrower_type_request_complete CHECK (
        (pending_user_type IS NULL) = (user_type_request_id IS NULL)
        AND (pending_user_type IS NULL) = (user_type_requested_at IS NULL)
    );

-- An old account approval doesn't prove who reviewed the category. Preserve
-- the selection for reference and offer it as the initial request for review.
UPDATE public.profiles
SET legacy_user_type = user_type, pending_user_type = user_type,
    user_type_request_id = gen_random_uuid(), user_type_requested_at = now(), user_type = NULL
WHERE user_type IS NOT NULL;

CREATE FUNCTION public.guard_profile_borrower_type()
RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
BEGIN
    -- A trusted database owner can update review fields through the RPCs below.
    IF current_user IN ('postgres', 'supabase_admin') THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF num_nonnulls(NEW.user_type, NEW.legacy_user_type, NEW.pending_user_type,
            NEW.user_type_request_id, NEW.user_type_requested_at, NEW.rejected_user_type,
            NEW.user_type_reject_reason, NEW.user_type_approved_at, NEW.user_type_approved_by) <> 0 THEN
            RAISE insufficient_privilege;
        END IF;
    ELSIF (NEW.user_type, NEW.legacy_user_type, NEW.pending_user_type, NEW.user_type_request_id,
           NEW.user_type_requested_at, NEW.rejected_user_type, NEW.user_type_reject_reason,
           NEW.user_type_approved_at, NEW.user_type_approved_by)
       IS DISTINCT FROM
          (OLD.user_type, OLD.legacy_user_type, OLD.pending_user_type, OLD.user_type_request_id,
           OLD.user_type_requested_at, OLD.rejected_user_type, OLD.user_type_reject_reason,
           OLD.user_type_approved_at, OLD.user_type_approved_by) THEN
        RAISE insufficient_privilege;
    END IF;

    IF NEW.status = 'approved' AND NEW.user_type IS NULL THEN
        IF TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM NEW.status THEN
            RAISE SQLSTATE 'PT409' USING MESSAGE = 'ให้ผู้ดูแลอนุมัติประเภทผู้ยืมก่อนเปิดใช้บัญชี',
                DETAIL = 'BORROWER_TYPE_UNVERIFIED';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_verify_profile_borrower_type
BEFORE INSERT OR UPDATE ON public.profiles
FOR EACH ROW EXECUTE FUNCTION public.guard_profile_borrower_type();

CREATE FUNCTION public.submit_borrower_type_request(p_user_type public.user_type)
RETURNS TABLE (
    user_type public.user_type, pending_user_type public.user_type, user_type_request_id uuid,
    user_type_requested_at timestamptz, rejected_user_type public.user_type,
    user_type_reject_reason text, status public.user_status
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    profile public.profiles%ROWTYPE;
    caller_id uuid := (SELECT auth.uid());
BEGIN
    IF caller_id IS NULL THEN
        RAISE insufficient_privilege;
    END IF;
    IF p_user_type IS NULL THEN
        RAISE invalid_parameter_value USING MESSAGE = 'กรุณาเลือกประเภทผู้ยืม';
    END IF;

    SELECT p.* INTO profile FROM public.profiles p WHERE p.id = caller_id FOR NO KEY UPDATE;
    IF NOT FOUND THEN
        RAISE no_data_found USING MESSAGE = 'ไม่พบโปรไฟล์ผู้ใช้';
    END IF;
    IF profile.user_type = p_user_type THEN
        UPDATE public.profiles p SET
            pending_user_type = NULL, user_type_request_id = NULL, user_type_requested_at = NULL,
            rejected_user_type = NULL, user_type_reject_reason = NULL,
            status = CASE WHEN p.status = 'rejected' THEN 'pending'::public.user_status ELSE p.status END,
            reject_reason = CASE WHEN p.status = 'rejected' THEN NULL ELSE p.reject_reason END,
            updated_at = now()
        WHERE p.id = caller_id RETURNING p.* INTO profile;
    ELSIF profile.pending_user_type IS DISTINCT FROM p_user_type OR profile.status = 'rejected' THEN
        UPDATE public.profiles p SET
            pending_user_type = p_user_type, user_type_request_id = gen_random_uuid(),
            user_type_requested_at = now(), rejected_user_type = NULL, user_type_reject_reason = NULL,
            status = CASE WHEN p.status = 'rejected' THEN 'pending'::public.user_status ELSE p.status END,
            reject_reason = CASE WHEN p.status = 'rejected' THEN NULL ELSE p.reject_reason END,
            updated_at = now()
        WHERE p.id = caller_id RETURNING p.* INTO profile;
    END IF;

    RETURN QUERY SELECT profile.user_type, profile.pending_user_type, profile.user_type_request_id,
        profile.user_type_requested_at, profile.rejected_user_type, profile.user_type_reject_reason, profile.status;
END;
$$;

CREATE FUNCTION public.review_borrower_type_request(
    p_profile_id uuid, p_request_id uuid, p_actor_id uuid, p_approve boolean,
    p_approve_account boolean DEFAULT false, p_expected_status text DEFAULT NULL,
    p_reject_reason text DEFAULT NULL
)
RETURNS TABLE (
    profile_id uuid, user_type public.user_type, pending_user_type public.user_type,
    user_type_request_id uuid, user_type_requested_at timestamptz, rejected_user_type public.user_type,
    user_type_reject_reason text, status public.user_status,
    email text, title text, first_name text, last_name text, user_id text
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    profile public.profiles%ROWTYPE;
    reviewed_type public.user_type;
    rejection text := nullif(btrim(p_reject_reason), '');
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.profiles p WHERE p.id = p_actor_id AND p.role = 'admin' AND p.status = 'approved'
    ) THEN
        RAISE insufficient_privilege;
    END IF;
    IF p_profile_id IS NULL OR p_request_id IS NULL OR p_approve IS NULL OR p_approve_account IS NULL
       OR length(rejection) > 500
       OR (p_approve_account AND (NOT p_approve OR p_profile_id = p_actor_id
          OR p_expected_status IS NULL OR p_expected_status NOT IN ('pending', 'rejected'))) THEN
        RAISE invalid_parameter_value USING MESSAGE = 'ข้อมูลการตรวจคำขอไม่ถูกต้อง';
    END IF;

    -- Match the borrower quota lock so a new booking reads one reviewed type.
    PERFORM pg_advisory_xact_lock(hashtextextended(p_profile_id::text, 6473));
    BEGIN
        SELECT p.* INTO profile FROM public.profiles p WHERE p.id = p_profile_id FOR NO KEY UPDATE NOWAIT;
    EXCEPTION WHEN lock_not_available THEN
        RAISE SQLSTATE 'PT409' USING MESSAGE = 'โปรไฟล์กำลังถูกแก้ไข กรุณาลองใหม่',
            DETAIL = 'BORROWER_TYPE_REQUEST_BUSY';
    END;
    IF NOT FOUND THEN
        RAISE no_data_found USING MESSAGE = 'ไม่พบโปรไฟล์ผู้ใช้';
    END IF;
    BEGIN
        -- Keep the actor approved through the decision. NOWAIT avoids a cycle
        -- when two admins are reviewing each other's requests.
        PERFORM 1 FROM public.profiles p
        WHERE p.id = p_actor_id AND p.role = 'admin' AND p.status = 'approved' FOR SHARE NOWAIT;
    EXCEPTION WHEN lock_not_available THEN
        RAISE SQLSTATE 'PT409' USING MESSAGE = 'สิทธิ์ผู้ดูแลกำลังถูกแก้ไข กรุณาลองใหม่',
            DETAIL = 'BORROWER_TYPE_REQUEST_BUSY';
    END;
    IF NOT FOUND THEN
        RAISE insufficient_privilege;
    END IF;
    IF profile.user_type_request_id IS DISTINCT FROM p_request_id OR profile.pending_user_type IS NULL
       OR (p_expected_status IS NOT NULL AND profile.status::text IS DISTINCT FROM p_expected_status) THEN
        RAISE SQLSTATE 'PT409' USING MESSAGE = 'คำขอประเภทผู้ยืมหรือสถานะบัญชีเปลี่ยนแล้ว กรุณาโหลดข้อมูลใหม่',
            DETAIL = 'BORROWER_TYPE_REQUEST_CHANGED';
    END IF;

    reviewed_type := profile.pending_user_type;
    UPDATE public.profiles p SET
        user_type = CASE WHEN p_approve THEN reviewed_type ELSE p.user_type END,
        user_type_approved_at = CASE WHEN p_approve THEN now() ELSE p.user_type_approved_at END,
        user_type_approved_by = CASE WHEN p_approve THEN p_actor_id ELSE p.user_type_approved_by END,
        pending_user_type = NULL, user_type_request_id = NULL, user_type_requested_at = NULL,
        rejected_user_type = CASE WHEN p_approve THEN NULL ELSE reviewed_type END,
        user_type_reject_reason = CASE WHEN p_approve THEN NULL ELSE rejection END,
        status = CASE WHEN p_approve_account THEN 'approved'::public.user_status ELSE p.status END,
        reject_reason = CASE WHEN p_approve_account THEN NULL ELSE p.reject_reason END,
        updated_at = now()
    WHERE p.id = p_profile_id RETURNING p.* INTO profile;

    INSERT INTO public.staff_activity_log (staff_id, staff_role, action_type, target_type, target_id, target_user_id, details)
    VALUES (p_actor_id, 'admin',
        CASE WHEN p_approve THEN 'approve_borrower_type' ELSE 'reject_borrower_type' END,
        'profile', p_profile_id::text, p_profile_id,
        jsonb_strip_nulls(jsonb_build_object('request_id', p_request_id, 'requested_type', reviewed_type,
            'effective_type', profile.user_type, 'approved_account', p_approve_account, 'reason', rejection)));

    RETURN QUERY SELECT profile.id, profile.user_type, profile.pending_user_type, profile.user_type_request_id,
        profile.user_type_requested_at, profile.rejected_user_type, profile.user_type_reject_reason,
        profile.status, profile.email, profile.title, profile.first_name, profile.last_name, profile.user_id;
END;
$$;

ALTER TABLE public."loanRequests" ADD COLUMN is_external_borrower boolean NOT NULL DEFAULT false;

CREATE FUNCTION public.enforce_verified_borrower_type()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    caller_role text := current_setting('role');
    trusted_caller boolean := caller_role IN ('service_role', 'postgres', 'supabase_admin')
        OR (caller_role = 'none' AND session_user IN ('postgres', 'supabase_admin'));
    borrower_id uuid;
    effective_type public.user_type;
    requested_type public.user_type;
    new_commitment boolean := true;
BEGIN
    IF TG_TABLE_NAME = 'special_loan_requests' THEN
        borrower_id := NEW.borrower_id;
        IF NEW.status IS DISTINCT FROM 'active' THEN RETURN NEW; END IF;
        IF TG_OP = 'UPDATE' THEN
            new_commitment := OLD.status IS DISTINCT FROM 'active'
                OR OLD.borrower_id IS DISTINCT FROM NEW.borrower_id
                OR OLD.equipment_ids IS DISTINCT FROM NEW.equipment_ids;
        END IF;
    ELSE
        borrower_id := NEW.user_id;
        IF TG_TABLE_NAME = 'loanRequests' THEN
            IF TG_OP = 'UPDATE' AND NEW.is_external_borrower IS DISTINCT FROM OLD.is_external_borrower THEN
                RAISE insufficient_privilege;
            END IF;
            IF TG_OP = 'UPDATE' AND NEW.status::text NOT IN ('pending', 'approved') THEN
                -- Returning a guest's equipment must remain possible even if
                -- the original counter operator has since left or lost access.
                RETURN NEW;
            END IF;
            IF NEW.is_external_borrower THEN
                IF NOT trusted_caller OR NEW.user_id IS DISTINCT FROM NEW.approved_by OR NOT EXISTS (
                    SELECT 1 FROM public.profiles p
                    WHERE p.id = NEW.approved_by AND p.status = 'approved' AND p.role IN ('staff', 'admin')
                ) THEN
                    RAISE insufficient_privilege;
                END IF;
                RETURN NEW;
            END IF;
        END IF;
        IF (NEW.status::text IN ('pending', 'approved')
            OR (TG_TABLE_NAME = 'reservations' AND NEW.status::text = 'ready')) IS NOT TRUE THEN
            RETURN NEW;
        END IF;
        IF TG_OP = 'UPDATE' THEN
            new_commitment := (OLD.status::text IN ('pending', 'approved')
                OR (TG_TABLE_NAME = 'reservations' AND OLD.status::text = 'ready')) IS NOT TRUE
                OR OLD.user_id IS DISTINCT FROM NEW.user_id OR OLD.equipment_id IS DISTINCT FROM NEW.equipment_id;
        END IF;
    END IF;

    IF borrower_id IS NULL THEN RETURN NEW; END IF;
    IF NOT trusted_caller AND (
        caller_role <> 'authenticated' OR NOT EXISTS (
            SELECT 1 FROM public.profiles p
            WHERE p.id = (SELECT auth.uid()) AND p.status = 'approved'
              AND (p.id = borrower_id OR p.role IN ('staff', 'admin'))
        )
    ) THEN
        RAISE insufficient_privilege;
    END IF;
    -- A routine transition within the same open booking doesn't acquire a
    -- new commitment. An existing verified type never becomes unverified
    -- through a review, so its eligibility check can be a normal read.
    IF new_commitment THEN
        IF TG_OP = 'UPDATE' THEN
            IF NOT pg_try_advisory_xact_lock(hashtextextended(borrower_id::text, 6473)) THEN
                RAISE SQLSTATE 'PT409' USING MESSAGE = 'กำลังดำเนินการรายการของผู้ยืมรายนี้ กรุณาลองใหม่',
                    DETAIL = 'BORROWER_TYPE_REQUEST_BUSY';
            END IF;
        ELSE
            PERFORM pg_advisory_xact_lock(hashtextextended(borrower_id::text, 6473));
        END IF;
    END IF;

    SELECT p.user_type, p.pending_user_type INTO effective_type, requested_type
    FROM public.profiles p WHERE p.id = borrower_id;
    IF effective_type IS NULL THEN
        IF requested_type IS NOT NULL THEN
            RAISE SQLSTATE 'PT409' USING MESSAGE = 'ประเภทผู้ยืมกำลังรอผู้ดูแลอนุมัติ',
                DETAIL = 'BORROWER_TYPE_PENDING';
        END IF;
        RAISE SQLSTATE 'PT409' USING MESSAGE = 'ให้ผู้ดูแลอนุมัติประเภทผู้ยืมก่อนทำรายการ',
            DETAIL = 'BORROWER_TYPE_UNVERIFIED';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_booking_require_verified_type
BEFORE INSERT OR UPDATE OF user_id, equipment_id, status, is_external_borrower ON public."loanRequests"
FOR EACH ROW EXECUTE FUNCTION public.enforce_verified_borrower_type();

CREATE TRIGGER trg_booking_require_verified_type
BEFORE INSERT OR UPDATE OF user_id, equipment_id, status ON public.reservations
FOR EACH ROW EXECUTE FUNCTION public.enforce_verified_borrower_type();

CREATE TRIGGER trg_booking_require_verified_type
BEFORE INSERT OR UPDATE OF borrower_id, equipment_ids, status ON public.special_loan_requests
FOR EACH ROW EXECUTE FUNCTION public.enforce_verified_borrower_type();

REVOKE EXECUTE ON FUNCTION public.guard_profile_borrower_type(),
    public.submit_borrower_type_request(public.user_type),
    public.review_borrower_type_request(uuid,uuid,uuid,boolean,boolean,text,text),
    public.enforce_verified_borrower_type()
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.submit_borrower_type_request(public.user_type) TO authenticated;
GRANT EXECUTE ON FUNCTION public.review_borrower_type_request(uuid,uuid,uuid,boolean,boolean,text,text) TO service_role;


-- Persist the counter's guest classification alongside the loan.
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
                id, user_id, equipment_id, start_date, end_date, return_time, status, reason,
                approved_by, is_external_borrower
            ) VALUES (
                p_request_id, resolved_borrower_id, p_equipment_id, handoff_time, return_deadline,
                p_return_time, 'approved', loan_reason, p_actor_id, p_borrower_id IS NULL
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

NOTIFY pgrst, 'reload schema';

COMMIT;
