BEGIN;

-- A legacy reservation hold can only be released when it no longer protects a booking.
CREATE OR REPLACE FUNCTION public.release_reservation_equipment(p_equipment_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
    -- Some callers are reservation row triggers. Never wait for an equipment
    -- lock while pickup holds the equipment and waits for that reservation row.
    BEGIN
        PERFORM 1 FROM public.equipment e
        WHERE e.id = p_equipment_id AND e.status::text = 'reserved'
        FOR NO KEY UPDATE NOWAIT;
    EXCEPTION WHEN lock_not_available THEN
        RAISE SQLSTATE 'PT409' USING MESSAGE = 'มีการทำรายการกับอุปกรณ์นี้อยู่ กรุณาลองใหม่';
    END;
    IF NOT FOUND THEN
        RETURN;
    END IF;

    UPDATE public.equipment e SET status = 'ready', updated_at = now()
    WHERE e.id = p_equipment_id AND NOT EXISTS (
        SELECT 1 FROM public.reservations r
        WHERE r.equipment_id = e.id AND r.status IN ('approved', 'ready')
    ) AND NOT EXISTS (
        SELECT 1 FROM public."loanRequests" l
        WHERE l.equipment_id = e.id AND l.status = 'approved'
    ) AND NOT EXISTS (
        SELECT 1 FROM public.special_loan_requests s
        WHERE s.status = 'active' AND s.equipment_ids @> ARRAY[e.id]
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_equipment_status_on_reservation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF NEW.status IN ('approved', 'ready')
       AND (TG_OP = 'INSERT' OR OLD.status IS NULL OR OLD.status NOT IN ('approved', 'ready')) THEN
        -- Some installed schemas use 'ready' for reservable equipment and have no 'reserved' enum label.
        IF EXISTS (
            SELECT 1 FROM pg_catalog.pg_enum
            WHERE enumtypid = 'public.equipment_status'::regtype AND enumlabel = 'reserved'
        ) THEN
            UPDATE public.equipment e SET status = 'reserved', updated_at = now()
            WHERE e.id = NEW.equipment_id AND e.is_active IS NOT FALSE
            AND e.status::text IN ('ready', 'active');
        END IF;
    ELSIF TG_OP = 'UPDATE' AND OLD.status IN ('approved', 'ready')
          AND NEW.status IN ('rejected', 'cancelled', 'expired') THEN
        PERFORM public.release_reservation_equipment(NEW.equipment_id);
    END IF;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER on_reservation_status_sync_equipment
AFTER INSERT OR UPDATE OF status ON public.reservations
FOR EACH ROW EXECUTE FUNCTION public.sync_equipment_status_on_reservation();

CREATE OR REPLACE FUNCTION public.admin_change_reservation_atomic(
    p_reservation_id uuid,
    p_actor_id uuid,
    p_expected_status text,
    p_expected_updated_at timestamptz,
    p_operation text,
    p_changes jsonb DEFAULT '{}'::jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
SET timezone = 'UTC'
AS $$
DECLARE
    target_equipment_id uuid;
    reservation public.reservations%ROWTYPE;
    revised_start timestamptz;
    revised_end timestamptz;
    revised_status public.reservation_status;
    action text;
    audit_details jsonb;
    revised_at timestamptz;
BEGIN
    PERFORM 1 FROM public.profiles p
    WHERE p.id = p_actor_id AND p.status = 'approved' AND p.role = 'admin'
    FOR SHARE;
    IF NOT FOUND THEN
        RAISE insufficient_privilege;
    END IF;

    IF p_operation IS NULL OR p_operation NOT IN ('edit', 'cancel', 'delete')
       OR jsonb_typeof(p_changes) IS DISTINCT FROM 'object' THEN
        RAISE invalid_parameter_value USING MESSAGE = 'ข้อมูลไม่ถูกต้อง';
    END IF;

    SELECT r.equipment_id INTO target_equipment_id FROM public.reservations r WHERE r.id = p_reservation_id;
    IF FOUND THEN
        PERFORM 1 FROM public.equipment e WHERE e.id = target_equipment_id FOR NO KEY UPDATE;
        SELECT r.* INTO reservation FROM public.reservations r
        WHERE r.id = p_reservation_id AND r.equipment_id = target_equipment_id FOR UPDATE;
    END IF;
    IF reservation.id IS NULL
       OR reservation.status::text IS DISTINCT FROM p_expected_status
       OR reservation.updated_at IS DISTINCT FROM p_expected_updated_at THEN
        RAISE SQLSTATE 'PT412' USING MESSAGE = 'ข้อมูลการจองเปลี่ยนแล้ว กรุณาโหลดข้อมูลใหม่';
    END IF;

    IF reservation.loan_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM public."loanRequests" l
        WHERE l.id = reservation.loan_id AND l.status IN ('pending', 'approved')
    ) THEN
        RAISE SQLSTATE 'PT409' USING MESSAGE = 'รายการจองนี้เชื่อมกับการยืมที่กำลังดำเนินอยู่ กรุณาคืนอุปกรณ์ก่อน';
    END IF;

    revised_at := greatest(clock_timestamp(), reservation.updated_at + interval '1 microsecond');
    IF p_operation = 'edit' THEN
        revised_start := coalesce((p_changes->>'startDate')::timestamptz, reservation.start_date);
        revised_end := coalesce((p_changes->>'endDate')::timestamptz, reservation.end_date);
        revised_status := coalesce((p_changes->>'status')::public.reservation_status, reservation.status);
        IF reservation.loan_id IS NOT NULL AND revised_status IS DISTINCT FROM reservation.status
           AND revised_status IN ('pending', 'approved', 'ready') THEN
            RAISE SQLSTATE 'PT409' USING MESSAGE = 'รายการจองที่เคยส่งมอบแล้วไม่สามารถเปิดเป็นคิวอีกครั้งได้';
        END IF;
        IF revised_end < revised_start THEN
            RAISE invalid_parameter_value USING MESSAGE = 'วันที่คืนต้องไม่ก่อนวันที่รับ';
        END IF;

        -- The overlap trigger covers open rows. Date edits on historical rows
        -- also checked other bookings before this action moved into the database.
        IF (revised_status IS NULL OR revised_status NOT IN ('pending', 'approved', 'ready'))
           AND p_changes ?| ARRAY['startDate', 'endDate']
           AND public.check_combined_reservation_conflict(
               target_equipment_id, revised_start, revised_end, reservation.id, NULL
           ) THEN
            RAISE SQLSTATE 'PT409' USING MESSAGE = 'ช่วงเวลาใหม่ที่เลือกทับซ้อนกับการจองหรือการยืมอื่น';
        END IF;

        UPDATE public.reservations r
        SET start_date = revised_start, end_date = revised_end, status = revised_status, updated_at = revised_at,
            pickup_time = CASE WHEN p_changes ? 'pickupTime' THEN (p_changes->>'pickupTime')::time ELSE r.pickup_time END,
            return_time = CASE WHEN p_changes ? 'returnTime' THEN (p_changes->>'returnTime')::time ELSE r.return_time END,
            rejection_reason = CASE WHEN p_changes ? 'rejectionReason' THEN nullif(p_changes->>'rejectionReason', '')
                                    ELSE r.rejection_reason END
        WHERE r.id = reservation.id;

        action := 'edit_reservation';
        SELECT jsonb_build_object('updated_fields', jsonb_build_array('reservationId') ||
            coalesce(jsonb_agg(field ORDER BY field), '[]'::jsonb))
        INTO audit_details FROM jsonb_object_keys(p_changes) AS fields(field);
    ELSIF p_operation = 'cancel' THEN
        UPDATE public.reservations r SET status = 'cancelled', updated_at = revised_at
        WHERE r.id = reservation.id;
        action := 'cancel_reservation';
        audit_details := jsonb_build_object('reason', coalesce(nullif(p_changes->>'reason', ''), 'ยกเลิกโดย Admin'));
    ELSE
        DELETE FROM public.reservations r WHERE r.id = reservation.id;
        action := 'soft_delete_data';
        audit_details := jsonb_build_object('action', 'hard_delete_reservation', 'deleted_id', reservation.id);
    END IF;

    IF p_operation IN ('cancel', 'delete')
       OR (reservation.status IN ('approved', 'ready') AND revised_status IN ('pending', 'completed')) THEN
        PERFORM public.release_reservation_equipment(target_equipment_id);
    END IF;

    INSERT INTO public.staff_activity_log
        (staff_id, staff_role, action_type, target_type, target_id, target_user_id, details)
    VALUES (p_actor_id, 'admin', action, 'reservation', reservation.id::text, reservation.user_id, audit_details);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.release_reservation_equipment(uuid),
    public.sync_equipment_status_on_reservation(),
    public.admin_change_reservation_atomic(uuid, uuid, text, timestamptz, text, jsonb)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.release_reservation_equipment(uuid),
    public.admin_change_reservation_atomic(uuid, uuid, text, timestamptz, text, jsonb)
TO service_role;
NOTIFY pgrst, 'reload schema';

COMMIT;
