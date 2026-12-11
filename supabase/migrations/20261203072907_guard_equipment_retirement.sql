BEGIN;

CREATE FUNCTION public.equipment_has_open_bookings(
    p_equipment_id uuid, p_include_queued boolean DEFAULT true
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
    SELECT EXISTS (
        SELECT 1 FROM public."loanRequests" l
        WHERE l.equipment_id = p_equipment_id
          AND (l.status = 'approved' OR (p_include_queued AND l.status = 'pending'))
    ) OR (p_include_queued AND EXISTS (
        SELECT 1 FROM public.reservations r
        WHERE r.equipment_id = p_equipment_id AND r.status IN ('pending', 'approved', 'ready')
    )) OR EXISTS (
        SELECT 1 FROM public.special_loan_requests s
        WHERE s.status = 'active' AND s.equipment_ids @> ARRAY[p_equipment_id]
    );
$$;

CREATE FUNCTION public.retire_equipment_atomic(p_equipment_id uuid, p_actor_id uuid)
RETURNS TABLE (equipment_id uuid, applied boolean, equipment_name text, equipment_number text)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    item public.equipment%ROWTYPE;
BEGIN
    PERFORM 1 FROM public.profiles p
    WHERE p.id = p_actor_id AND p.status = 'approved' AND p.role = 'admin'
    FOR SHARE;
    IF NOT FOUND THEN
        RAISE insufficient_privilege;
    END IF;

    SELECT e.* INTO item FROM public.equipment e
    WHERE e.id = p_equipment_id FOR NO KEY UPDATE;
    IF NOT FOUND THEN
        RAISE no_data_found USING MESSAGE = 'ไม่พบข้อมูลอุปกรณ์';
    END IF;

    IF item.status = 'retired' AND item.is_active IS FALSE THEN
        RETURN QUERY SELECT item.id, false, item.name, item.equipment_number;
        RETURN;
    END IF;

    IF item.status::text IN ('borrowed', 'reserved') OR public.equipment_has_open_bookings(item.id) THEN
        RAISE SQLSTATE 'PT409' USING MESSAGE = 'อุปกรณ์นี้ยังมีรายการยืมหรือจอง กรุณาจัดการรายการค้างก่อนปลดระวาง';
    END IF;

    UPDATE public.equipment e SET status = 'retired', is_active = false, updated_at = now()
    WHERE e.id = item.id;

    INSERT INTO public.staff_activity_log (staff_id, staff_role, action_type, target_type, target_id, details)
    VALUES (p_actor_id, 'admin', 'soft_delete_data', 'equipment', item.id::text,
        jsonb_build_object('name', item.name, 'equipment_number', item.equipment_number,
                           'old_status', item.status, 'new_status', 'retired'));

    RETURN QUERY SELECT item.id, true, item.name, item.equipment_number;
END;
$$;

CREATE FUNCTION public.set_equipment_availability_atomic(
    p_equipment_id uuid, p_actor_id uuid, p_expected_status text, p_expected_is_active boolean,
    p_status text, p_is_active boolean
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    item public.equipment%ROWTYPE;
BEGIN
    PERFORM 1 FROM public.profiles p
    WHERE p.id = p_actor_id AND p.status = 'approved' AND p.role = 'admin'
    FOR SHARE;
    IF NOT FOUND THEN
        RAISE insufficient_privilege;
    END IF;

    SELECT e.* INTO item FROM public.equipment e
    WHERE e.id = p_equipment_id FOR NO KEY UPDATE;
    IF NOT FOUND THEN
        RAISE no_data_found USING MESSAGE = 'ไม่พบข้อมูลอุปกรณ์';
    END IF;

    IF p_status IS NULL OR p_is_active IS NULL
       OR p_status NOT IN ('ready', 'active', 'maintenance') THEN
        RAISE invalid_parameter_value USING MESSAGE = 'เลือกได้เฉพาะสถานะพร้อมใช้งานหรือซ่อมบำรุง';
    END IF;
    IF item.status::text IS DISTINCT FROM p_expected_status
       OR item.is_active IS DISTINCT FROM p_expected_is_active THEN
        RAISE SQLSTATE 'PT409' USING MESSAGE = 'สถานะอุปกรณ์เปลี่ยนแล้ว กรุณาโหลดหน้าใหม่';
    END IF;
    -- A completed repair can make a queued reservation usable again,
    -- provided the item remains available and nobody has it on loan.
    IF item.status IS NULL
       OR item.status::text IN ('borrowed', 'reserved')
       OR (item.status = 'retired' AND (NOT p_is_active OR p_status = 'active'))
       OR public.equipment_has_open_bookings(item.id,
           NOT (item.status = 'maintenance' AND p_status = 'ready' AND p_is_active)) THEN
        RAISE SQLSTATE 'PT409' USING MESSAGE = 'อุปกรณ์นี้ยังมีรายการยืมหรือจอง หรือปลดระวางแล้ว';
    END IF;
    IF item.status::text = p_status AND item.is_active = p_is_active THEN
        RETURN;
    END IF;

    -- Some legacy rows were saved as retired without turning off visibility.
    IF item.status = 'retired' AND item.is_active IS TRUE THEN
        UPDATE public.equipment e SET is_active = false WHERE e.id = item.id;
    END IF;

    UPDATE public.equipment e
    SET status = p_status::public.equipment_status, is_active = p_is_active, updated_at = now()
    WHERE e.id = item.id;
    INSERT INTO public.staff_activity_log (staff_id, staff_role, action_type, target_type, target_id, details)
    VALUES (p_actor_id, 'admin', 'update_equipment', 'equipment', item.id::text,
        jsonb_build_object('name', item.name, 'equipment_number', item.equipment_number,
            'old_status', item.status, 'new_status', p_status,
            'old_is_active', item.is_active, 'new_is_active', p_is_active));
END;
$$;

CREATE OR REPLACE FUNCTION public.lock_equipment_on_booking_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    item_status text;
    item_active boolean;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        -- PostgreSQL has already locked the booking row. Avoid waiting on an
        -- equipment lock held by a pickup that needs this booking row.
        BEGIN
            SELECT e.status::text, e.is_active INTO STRICT item_status, item_active
            FROM public.equipment e WHERE e.id = NEW.equipment_id FOR NO KEY UPDATE NOWAIT;
        EXCEPTION WHEN lock_not_available THEN
            RAISE SQLSTATE 'PT409' USING MESSAGE = 'มีการทำรายการกับอุปกรณ์นี้อยู่ กรุณาลองใหม่';
        END;
    ELSE
        SELECT e.status::text, e.is_active INTO STRICT item_status, item_active
        FROM public.equipment e WHERE e.id = NEW.equipment_id FOR NO KEY UPDATE;
    END IF;

    IF item_active IS FALSE OR item_status IS NULL OR item_status = 'retired' THEN
        RAISE SQLSTATE 'PT409' USING MESSAGE = 'อุปกรณ์นี้ไม่เปิดให้ยืมหรือปลดระวางแล้ว';
    END IF;
    IF TG_TABLE_NAME = 'loanRequests' AND NEW.status = 'approved'
       AND item_status NOT IN ('ready', 'reserved', 'active') THEN
        RAISE SQLSTATE 'PT409' USING MESSAGE = 'อุปกรณ์นี้ไม่พร้อมให้ยืม';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_booking_lock_equipment_update
BEFORE UPDATE OF equipment_id, status ON public.reservations
FOR EACH ROW WHEN (NEW.status IN ('pending', 'approved', 'ready')
    AND (OLD.equipment_id IS DISTINCT FROM NEW.equipment_id OR OLD.status IS DISTINCT FROM NEW.status))
EXECUTE FUNCTION public.lock_equipment_on_booking_insert();

CREATE TRIGGER trg_booking_lock_equipment_update
BEFORE UPDATE OF equipment_id, status ON public."loanRequests"
FOR EACH ROW WHEN (NEW.status IN ('pending', 'approved')
    AND (OLD.equipment_id IS DISTINCT FROM NEW.equipment_id OR OLD.status IS DISTINCT FROM NEW.status))
EXECUTE FUNCTION public.lock_equipment_on_booking_insert();

-- Reopening a retired item requires an explicit status and visibility change.
CREATE FUNCTION public.keep_equipment_retired() RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    IF (NEW.status IS DISTINCT FROM OLD.status OR NEW.is_active IS TRUE)
       AND NOT (OLD.is_active IS NOT TRUE AND NEW.is_active IS TRUE AND NEW.status::text IN ('ready', 'maintenance')) THEN
        RAISE SQLSTATE 'PT409' USING MESSAGE = 'อุปกรณ์ที่ปลดระวางแล้วไม่สามารถเปิดให้ยืมหรือเปลี่ยนสถานะได้';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_keep_equipment_retired
BEFORE UPDATE OF status, is_active ON public.equipment
FOR EACH ROW WHEN (OLD.status = 'retired')
EXECUTE FUNCTION public.keep_equipment_retired();

REVOKE EXECUTE ON FUNCTION public.equipment_has_open_bookings(uuid, boolean),
    public.retire_equipment_atomic(uuid, uuid),
    public.set_equipment_availability_atomic(uuid, uuid, text, boolean, text, boolean),
    public.keep_equipment_retired()
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.equipment_has_open_bookings(uuid, boolean),
    public.retire_equipment_atomic(uuid, uuid),
    public.set_equipment_availability_atomic(uuid, uuid, text, boolean, text, boolean)
TO service_role;
NOTIFY pgrst, 'reload schema';

COMMIT;
