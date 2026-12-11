-- Booking inserts already lock the equipment row. Take the borrower lock next so
-- requests for different equipment and staff handoffs share a serialization point.
CREATE FUNCTION public.enforce_borrower_booking_capacity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    caller_role text := current_setting('role');
    -- SECURITY DEFINER changes current_user, while PostgREST's chosen role stays set.
    trusted_caller boolean := caller_role IN ('service_role', 'postgres', 'supabase_admin')
        OR (caller_role = 'none' AND session_user IN ('postgres', 'supabase_admin'));
    caller_id uuid;
    caller_profile_role text;
    loan_rules jsonb;
    reservation_limit integer;
    loan_rule jsonb;
    type_rules jsonb;
    loan_limit_setting jsonb;
    type_limit_setting jsonb;
    loan_limit numeric;
    type_limit numeric;
    borrower_type text;
    equipment_type uuid;
    active_count bigint;
    active_type_count bigint;
BEGIN
    -- RLS WITH CHECK runs after BEFORE triggers. Verify the caller before
    -- reading capacity or allowing a borrower to set staff workflow fields.
    IF NOT trusted_caller THEN
        SELECT p.id, p.role::text INTO caller_id, caller_profile_role
        FROM public.profiles p WHERE p.id = (SELECT auth.uid()) AND p.status = 'approved';
        IF caller_role <> 'authenticated' OR caller_id IS NULL THEN
            RAISE insufficient_privilege;
        END IF;

        IF COALESCE(caller_profile_role, 'user') NOT IN ('staff', 'admin') THEN
            IF NEW.user_id IS DISTINCT FROM caller_id THEN
                RAISE insufficient_privilege;
            END IF;

            IF TG_OP = 'UPDATE' THEN
                -- The borrower's cancellation action changes only status and updated_at.
                IF TG_TABLE_NAME <> 'reservations' OR OLD.user_id IS DISTINCT FROM caller_id
                   OR NEW.status::text IS DISTINCT FROM 'cancelled'
                   OR (to_jsonb(NEW) - ARRAY['status', 'updated_at'])
                      IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'updated_at']) THEN
                    RAISE insufficient_privilege;
                END IF;
                RETURN NEW;
            END IF;

            IF NEW.status::text IS DISTINCT FROM 'pending' OR NEW.approved_by IS NOT NULL THEN
                RAISE insufficient_privilege;
            END IF;
            IF TG_TABLE_NAME = 'reservations' THEN
                IF NEW.loan_id IS NOT NULL OR NEW.approved_at IS NOT NULL
                   OR NEW.ready_at IS NOT NULL OR NEW.ready_by IS NOT NULL
                   OR NEW.completed_at IS NOT NULL OR NEW.completed_by IS NOT NULL
                   OR NEW.rejection_reason IS NOT NULL THEN
                    RAISE insufficient_privilege;
                END IF;
            ELSE
                IF NEW.returned_at IS NOT NULL OR NEW.return_condition IS NOT NULL
                   OR NEW.return_notes IS NOT NULL OR NEW.rejection_reason IS NOT NULL
                   OR NEW.last_reminder_at IS NOT NULL THEN
                    RAISE insufficient_privilege;
                END IF;
            END IF;
        END IF;
    END IF;

    IF NEW.user_id IS NULL OR (NEW.status::text IN ('pending', 'approved')
        OR (TG_TABLE_NAME = 'reservations' AND NEW.status::text = 'ready')) IS NOT TRUE THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.user_id IS NOT DISTINCT FROM NEW.user_id
       AND (TG_TABLE_NAME = 'reservations' OR OLD.equipment_id IS NOT DISTINCT FROM NEW.equipment_id)
       AND OLD.status::text IN ('pending', 'approved', 'ready') THEN
        RETURN NEW;
    END IF;

    IF TG_OP = 'UPDATE' THEN
        -- UPDATE already owns its booking row. Do not hold that row while
        -- waiting for a borrower lock already held by a competing workflow.
        IF NOT pg_try_advisory_xact_lock(hashtextextended(NEW.user_id::text, 6473)) THEN
            RAISE SQLSTATE 'PT409' USING MESSAGE = 'กำลังดำเนินการรายการของผู้ยืมรายนี้ กรุณาลองใหม่',
                DETAIL = 'BOOKING_CAPACITY_BUSY';
        END IF;
    ELSE
        PERFORM pg_advisory_xact_lock(hashtextextended(NEW.user_id::text, 6473));
    END IF;

    -- Staff-mediated creations and updates serialize with self-service
    -- requests, and still complete even when the borrower has reached a cap.
    IF trusted_caller OR TG_OP = 'UPDATE' THEN
        RETURN NEW;
    END IF;

    SELECT c.loan_limits_by_type, COALESCE(c.max_reservations_per_user, 3)
    INTO loan_rules, reservation_limit
    FROM public.system_config c WHERE c.id = 1;

    IF NOT FOUND OR (TG_TABLE_NAME = 'reservations' AND reservation_limit < 0) THEN
        RAISE SQLSTATE 'PT503' USING MESSAGE = 'Booking capacity configuration is unavailable',
            DETAIL = 'BOOKING_CAPACITY_CONFIG';
    END IF;

    IF TG_TABLE_NAME = 'reservations' THEN
        SELECT count(*) INTO active_count
        FROM public.reservations r
        WHERE r.user_id = NEW.user_id AND r.status IN ('pending', 'approved', 'ready');

        IF active_count >= reservation_limit THEN
            RAISE SQLSTATE 'PT409' USING
                MESSAGE = format('คุณมีรายการจองถึงขีดจำกัดแล้ว (สูงสุด %s รายการ)', reservation_limit),
                DETAIL = 'BOOKING_CAPACITY_RESERVATION';
        END IF;
        RETURN NEW;
    END IF;

    SELECT COALESCE(p.user_type::text, 'student'), e.equipment_type_id
    INTO borrower_type, equipment_type
    FROM public.profiles p CROSS JOIN public.equipment e
    WHERE p.id = NEW.user_id AND e.id = NEW.equipment_id;

    loan_rule := loan_rules -> borrower_type;
    type_rules := loan_rule -> 'type_limits';
    loan_limit_setting := CASE
        WHEN jsonb_typeof(loan_rule) = 'number' THEN loan_rule
        ELSE loan_rule -> 'max_items'
    END;
    type_limit_setting := type_rules -> equipment_type::text;
    loan_limit := CASE
        WHEN loan_limit_setting IS NULL OR loan_limit_setting = 'null'::jsonb THEN 1
        WHEN jsonb_typeof(loan_limit_setting) = 'number' THEN (loan_limit_setting #>> '{}')::numeric
    END;
    type_limit := CASE
        WHEN type_limit_setting IS NULL THEN 0
        WHEN jsonb_typeof(type_limit_setting) = 'number' THEN (type_limit_setting #>> '{}')::numeric
    END;

    IF (loan_rules IS NOT NULL AND jsonb_typeof(loan_rules) NOT IN ('object', 'null'))
       OR (loan_rule IS NOT NULL AND jsonb_typeof(loan_rule) NOT IN ('object', 'number', 'null'))
       OR (type_rules IS NOT NULL AND jsonb_typeof(type_rules) NOT IN ('object', 'null'))
       OR loan_limit IS NULL OR loan_limit NOT BETWEEN 0 AND 9007199254740991 OR loan_limit <> trunc(loan_limit)
       OR type_limit IS NULL OR type_limit NOT BETWEEN 0 AND 9007199254740991 OR type_limit <> trunc(type_limit) THEN
        RAISE SQLSTATE 'PT503' USING MESSAGE = 'Booking capacity configuration is unavailable',
            DETAIL = 'BOOKING_CAPACITY_CONFIG';
    END IF;

    SELECT count(*), count(*) FILTER (WHERE item.equipment_type_id = equipment_type)
    INTO active_count, active_type_count
    FROM public."loanRequests" l
    LEFT JOIN public.equipment item ON type_limit > 0 AND item.id = l.equipment_id
    WHERE l.user_id = NEW.user_id AND l.status IN ('pending', 'approved');

    IF active_count >= loan_limit THEN
        RAISE SQLSTATE 'PT409' USING
            MESSAGE = format('คุณมีรายการยืมถึงขีดจำกัดแล้ว (สูงสุด %s รายการ)', trim_scale(loan_limit)),
            DETAIL = 'BOOKING_CAPACITY_LOAN_TOTAL';
    END IF;
    IF type_limit > 0 AND active_type_count >= type_limit THEN
        RAISE SQLSTATE 'PT409' USING
            MESSAGE = format('คุณยืมอุปกรณ์ประเภทนี้ครบจำนวนที่กำหนดแล้ว (สูงสุด %s รายการ)', trim_scale(type_limit)),
            DETAIL = 'BOOKING_CAPACITY_LOAN_TYPE';
    END IF;

    RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.enforce_borrower_booking_capacity()
FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER trg_borrower_capacity
BEFORE INSERT ON public."loanRequests"
FOR EACH ROW EXECUTE FUNCTION public.enforce_borrower_booking_capacity();

CREATE TRIGGER trg_borrower_capacity
BEFORE INSERT ON public.reservations
FOR EACH ROW EXECUTE FUNCTION public.enforce_borrower_booking_capacity();

CREATE TRIGGER trg_borrower_capacity_update
BEFORE UPDATE OF user_id, equipment_id, status ON public."loanRequests"
FOR EACH ROW WHEN (
    NEW.status IN ('pending', 'approved')
    AND (OLD.status IS NULL OR OLD.status NOT IN ('pending', 'approved')
        OR NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.equipment_id IS DISTINCT FROM OLD.equipment_id)
)
EXECUTE FUNCTION public.enforce_borrower_booking_capacity();

CREATE TRIGGER trg_borrower_capacity_update
BEFORE UPDATE ON public.reservations
FOR EACH ROW EXECUTE FUNCTION public.enforce_borrower_booking_capacity();
