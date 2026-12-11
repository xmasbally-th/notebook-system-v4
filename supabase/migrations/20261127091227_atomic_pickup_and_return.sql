-- Pickups and returns acquire the same equipment row lock before changing a
-- reservation or loan. The existing loan trigger synchronizes equipment in
-- that transaction, and the existing booking and notification triggers still run.
CREATE OR REPLACE FUNCTION public.sync_equipment_status_on_loan()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF (TG_OP = 'INSERT' AND NEW.status = 'approved') OR
       (TG_OP = 'UPDATE' AND NEW.status = 'approved' AND OLD.status <> 'approved') THEN
        UPDATE public.equipment
        SET status = 'borrowed', updated_at = now()
        WHERE id = NEW.equipment_id;
    ELSIF TG_OP = 'UPDATE' AND OLD.status = 'approved' AND NEW.status IN ('rejected', 'cancelled', 'returned') THEN
        UPDATE public.equipment
        SET status = CASE
            WHEN NEW.status = 'returned' AND NEW.return_condition IN ('damaged', 'lost', 'missing_parts')
                THEN 'maintenance'::public.equipment_status
            ELSE 'ready'::public.equipment_status
        END, updated_at = now()
        WHERE id = NEW.equipment_id;
    END IF;
    RETURN NEW;
END;
$$;

-- These trigger names sort before the existing overlap triggers. Lock only
-- new bookings, before either table acquires a booking row lock.
CREATE OR REPLACE FUNCTION public.lock_equipment_on_booking_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    PERFORM 1 FROM public.equipment e WHERE e.id = NEW.equipment_id FOR NO KEY UPDATE;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER trg_booking_lock_equipment
BEFORE INSERT ON public.reservations
FOR EACH ROW
WHEN (NEW.status IN ('pending', 'approved', 'ready'))
EXECUTE FUNCTION public.lock_equipment_on_booking_insert();

CREATE OR REPLACE TRIGGER trg_booking_lock_equipment
BEFORE INSERT ON public."loanRequests"
FOR EACH ROW
WHEN (NEW.status IN ('pending', 'approved'))
EXECUTE FUNCTION public.lock_equipment_on_booking_insert();

REVOKE EXECUTE ON FUNCTION public.lock_equipment_on_booking_insert() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.pickup_reservation_atomic(p_reservation_id uuid, p_actor_id uuid)
RETURNS TABLE (
    applied boolean,
    loan_id uuid,
    borrower_id uuid,
    start_date timestamptz,
    end_date timestamptz,
    equipment_name text,
    equipment_number text,
    borrower_first_name text,
    borrower_last_name text,
    borrower_notification_id text,
    department_name text
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    reservation public.reservations%ROWTYPE;
    equipment public.equipment%ROWTYPE;
    target_equipment_id uuid;
    new_loan_id uuid;
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.profiles p
        WHERE p.id = p_actor_id AND p.status = 'approved' AND p.role IN ('staff', 'admin')
    ) THEN
        RAISE insufficient_privilege;
    END IF;

    SELECT r.equipment_id INTO target_equipment_id FROM public.reservations r WHERE r.id = p_reservation_id;
    IF NOT FOUND THEN
        RAISE no_data_found;
    END IF;

    SELECT e.* INTO STRICT equipment FROM public.equipment e WHERE e.id = target_equipment_id FOR NO KEY UPDATE;
    SELECT r.* INTO STRICT reservation FROM public.reservations r
    WHERE r.id = p_reservation_id AND r.equipment_id = target_equipment_id FOR UPDATE;

    IF reservation.status = 'completed' AND reservation.loan_id IS NOT NULL THEN
        applied := false;
        loan_id := reservation.loan_id;
        RETURN NEXT;
        RETURN;
    END IF;
    IF reservation.status IS NULL OR reservation.status NOT IN ('approved', 'ready') OR reservation.loan_id IS NOT NULL THEN
        RAISE SQLSTATE 'PT409' USING MESSAGE = 'ไม่สามารถแปลงการจองได้จากสถานะปัจจุบัน';
    END IF;
    IF equipment.status IS NULL OR equipment.status::text NOT IN ('ready', 'reserved', 'active') OR EXISTS (
        SELECT 1 FROM public."loanRequests" l
        WHERE l.equipment_id = target_equipment_id AND l.status = 'approved'
    ) THEN
        RAISE SQLSTATE 'PT409' USING MESSAGE = 'อุปกรณ์ไม่พร้อมให้ยืม';
    END IF;

    -- The overlap trigger would otherwise count the source reservation.
    -- A failed loan insert rolls this update back with the rest of the RPC.
    UPDATE public.reservations r
    SET status = 'completed', completed_at = now(), completed_by = p_actor_id, updated_at = now()
    WHERE r.id = p_reservation_id AND r.status IN ('approved', 'ready') AND r.loan_id IS NULL;
    IF NOT FOUND THEN
        RAISE SQLSTATE 'PT409' USING MESSAGE = 'ไม่สามารถแปลงการจองได้จากสถานะปัจจุบัน';
    END IF;

    INSERT INTO public."loanRequests" (user_id, equipment_id, start_date, end_date, status, return_time)
    VALUES (reservation.user_id, reservation.equipment_id, reservation.start_date, reservation.end_date,
            'approved', reservation.return_time)
    RETURNING id INTO new_loan_id;

    UPDATE public.reservations r SET loan_id = new_loan_id WHERE r.id = p_reservation_id;

    SELECT p.first_name, p.last_name, p.user_id, d.name
    INTO borrower_first_name, borrower_last_name, borrower_notification_id, department_name
    FROM public.profiles p LEFT JOIN public.departments d ON d.id = p.department_id
    WHERE p.id = reservation.user_id;

    applied := true;
    loan_id := new_loan_id;
    borrower_id := reservation.user_id;
    start_date := reservation.start_date;
    end_date := reservation.end_date;
    equipment_name := equipment.name;
    equipment_number := equipment.equipment_number;
    RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION public.return_loan_atomic(
    p_loan_id uuid,
    p_equipment_id uuid,
    p_condition text,
    p_notes text,
    p_actor_id uuid
)
RETURNS TABLE (
    applied boolean,
    return_condition text,
    borrower_id uuid,
    equipment_name text,
    equipment_number text,
    borrower_first_name text,
    borrower_last_name text,
    borrower_notification_id text
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    loan public."loanRequests"%ROWTYPE;
    equipment public.equipment%ROWTYPE;
    target_equipment_id uuid;
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.profiles p
        WHERE p.id = p_actor_id AND p.status = 'approved' AND p.role IN ('staff', 'admin')
    ) THEN
        RAISE insufficient_privilege;
    END IF;
    IF p_condition IS NULL OR p_condition NOT IN ('good', 'damaged', 'lost', 'missing_parts') THEN
        RAISE invalid_parameter_value;
    END IF;

    SELECT l.equipment_id INTO STRICT target_equipment_id
    FROM public."loanRequests" l WHERE l.id = p_loan_id AND l.equipment_id = p_equipment_id;

    SELECT e.* INTO STRICT equipment FROM public.equipment e WHERE e.id = target_equipment_id FOR NO KEY UPDATE;
    SELECT l.* INTO STRICT loan FROM public."loanRequests" l
    WHERE l.id = p_loan_id AND l.equipment_id = target_equipment_id FOR UPDATE;

    IF loan.status = 'returned' THEN
        applied := false;
        return_condition := loan.return_condition;
        RETURN NEXT;
        RETURN;
    END IF;

    UPDATE public."loanRequests" l
    SET status = 'returned', returned_at = now(), return_condition = p_condition,
        return_notes = p_notes, updated_at = now()
    WHERE l.id = p_loan_id AND l.status = 'approved';
    IF NOT FOUND THEN
        RAISE SQLSTATE 'PT409' USING MESSAGE = 'รายการนี้ไม่อยู่ในสถานะที่รับคืนได้';
    END IF;

    SELECT p.first_name, p.last_name, p.user_id
    INTO borrower_first_name, borrower_last_name, borrower_notification_id
    FROM public.profiles p WHERE p.id = loan.user_id;

    applied := true;
    return_condition := p_condition;
    borrower_id := loan.user_id;
    equipment_name := equipment.name;
    equipment_number := equipment.equipment_number;
    RETURN NEXT;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.pickup_reservation_atomic(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.return_loan_atomic(uuid, uuid, text, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pickup_reservation_atomic(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.return_loan_atomic(uuid, uuid, text, text, uuid) TO service_role;
NOTIFY pgrst, 'reload schema';
