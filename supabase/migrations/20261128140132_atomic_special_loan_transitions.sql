-- The admin server actions are the write entry points. Both RPCs verify
-- that the server-authenticated actor still has an approved admin profile.
CREATE OR REPLACE FUNCTION public.create_special_loan_atomic(
    p_request_id uuid,
    p_actor_id uuid,
    p_borrower_id uuid,
    p_external_borrower_name text,
    p_external_borrower_org text,
    p_external_borrower_phone text,
    p_equipment_type_id uuid,
    p_quantity integer,
    p_equipment_ids uuid[],
    p_loan_date date,
    p_return_date date,
    p_purpose text,
    p_notes text
)
RETURNS TABLE (
    applied boolean,
    loan_id uuid,
    borrower_id uuid,
    borrower_name text,
    equipment_type_name text,
    quantity integer,
    equipment_numbers text[],
    loan_date date,
    return_date date,
    purpose text
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
SET timezone = 'Asia/Bangkok'
AS $$
DECLARE
    requested_ids uuid[];
    resolved_numbers text[];
    resolved_borrower_name text;
    resolved_phone text;
    resolved_type_name text;
    external_name text := nullif(btrim(p_external_borrower_name), '');
    external_org text := nullif(btrim(p_external_borrower_org), '');
    external_phone text := nullif(btrim(p_external_borrower_phone), '');
    loan_purpose text := nullif(btrim(p_purpose), '');
    loan_notes text := nullif(btrim(p_notes), '');
    locked_count integer;
    loan public.special_loan_requests%ROWTYPE;
    window_start timestamptz;
    window_end timestamptz;
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.profiles p
        WHERE p.id = p_actor_id AND p.role = 'admin' AND p.status = 'approved'
    ) THEN
        RAISE insufficient_privilege;
    END IF;

    SELECT COALESCE(array_agg(item_id ORDER BY item_id), ARRAY[]::uuid[])
    INTO requested_ids
    FROM (SELECT DISTINCT item_id
          FROM unnest(p_equipment_ids) AS items(item_id)
          WHERE item_id IS NOT NULL) ids;

    IF p_request_id IS NULL OR p_equipment_type_id IS NULL
       OR p_quantity IS NULL OR p_quantity NOT BETWEEN 1 AND 9999
       OR COALESCE(array_ndims(p_equipment_ids), 0) > 1
       OR cardinality(requested_ids) <> COALESCE(cardinality(p_equipment_ids), 0)
       OR (cardinality(requested_ids) > 0 AND cardinality(requested_ids) <> p_quantity)
       OR p_loan_date IS NULL OR p_return_date IS NULL
       OR NOT isfinite(p_loan_date) OR NOT isfinite(p_return_date) OR p_return_date < p_loan_date
       OR loan_purpose IS NULL OR char_length(loan_purpose) > 1000 OR char_length(loan_notes) > 2000
       OR char_length(external_name) > 200 OR char_length(external_org) > 200 OR char_length(external_phone) > 20
       OR (p_borrower_id IS NULL AND (external_name IS NULL OR external_org IS NULL))
       OR (p_borrower_id IS NOT NULL AND (external_name IS NOT NULL OR external_org IS NOT NULL OR external_phone IS NOT NULL))
    THEN
        RAISE invalid_parameter_value USING MESSAGE = 'ข้อมูลยืมพิเศษไม่ถูกต้อง';
    END IF;

    -- A request without individually tracked equipment also needs a stable
    -- idempotency lock. This is separate from the shared equipment row locks.
    PERFORM pg_advisory_xact_lock(hashtextextended(p_request_id::text, 6471));
    SELECT s.* INTO loan FROM public.special_loan_requests s WHERE s.id = p_request_id;
    IF FOUND THEN
        IF ROW(loan.created_by, loan.borrower_id, loan.external_borrower_name, loan.external_borrower_org,
               CASE WHEN loan.borrower_id IS NULL THEN loan.borrower_phone END, loan.equipment_type_id,
               loan.quantity, loan.equipment_ids, loan.loan_date, loan.return_date, loan.purpose, loan.notes)
           IS DISTINCT FROM
           ROW(p_actor_id, p_borrower_id, external_name, external_org, external_phone, p_equipment_type_id,
               p_quantity, requested_ids, p_loan_date, p_return_date, loan_purpose, loan_notes)
        THEN
            RAISE SQLSTATE 'PT409' USING MESSAGE = 'รายการนี้ถูกบันทึกด้วยข้อมูลอื่นแล้ว';
        END IF;
        RETURN QUERY SELECT false, loan.id, loan.borrower_id, loan.borrower_name, loan.equipment_type_name,
                            loan.quantity, loan.equipment_numbers, loan.loan_date, loan.return_date, loan.purpose;
        RETURN;
    END IF;

    IF p_borrower_id IS NULL THEN
        resolved_borrower_name := external_name;
        resolved_phone := external_phone;
    ELSE
        SELECT COALESCE(nullif(btrim(concat_ws(' ', p.first_name, p.last_name)), ''), 'ไม่ระบุ'),
               p.phone_number
        INTO resolved_borrower_name, resolved_phone
        FROM public.profiles p WHERE p.id = p_borrower_id AND p.status = 'approved';
        IF NOT FOUND THEN
            RAISE invalid_parameter_value USING MESSAGE = 'ผู้ยืมภายในต้องเป็นผู้ใช้ที่ได้รับการอนุมัติแล้ว';
        END IF;
    END IF;

    SELECT t.name INTO resolved_type_name FROM public.equipment_types t WHERE t.id = p_equipment_type_id;
    IF NOT FOUND THEN
        RAISE invalid_parameter_value USING MESSAGE = 'ไม่พบประเภทอุปกรณ์';
    END IF;

    IF cardinality(requested_ids) > 0 THEN
        PERFORM e.id FROM public.equipment e WHERE e.id = ANY(requested_ids) ORDER BY e.id FOR NO KEY UPDATE;
        GET DIAGNOSTICS locked_count = ROW_COUNT;
        IF locked_count <> cardinality(requested_ids) OR EXISTS (
            SELECT 1 FROM public.equipment e
            WHERE e.id = ANY(requested_ids) AND e.equipment_type_id IS DISTINCT FROM p_equipment_type_id
        ) THEN
            RAISE invalid_parameter_value USING MESSAGE = 'ไม่พบอุปกรณ์ในประเภทที่เลือก';
        END IF;

        window_start := p_loan_date::timestamp AT TIME ZONE 'Asia/Bangkok';
        window_end := (p_return_date + interval '1 day' - interval '1 microsecond') AT TIME ZONE 'Asia/Bangkok';
        IF EXISTS (
            SELECT 1 FROM unnest(requested_ids) AS items(item_id)
            WHERE public.check_combined_reservation_conflict(item_id, window_start, window_end, NULL, NULL)
        ) THEN
            RAISE SQLSTATE 'PT409' USING MESSAGE = 'มีอุปกรณ์บางรายการถูกจองหรือยืมในช่วงวันที่เลือก';
        END IF;
        IF EXISTS (
            SELECT 1 FROM public.equipment e
            WHERE e.id = ANY(requested_ids)
              AND (e.is_active IS FALSE OR e.status IS NULL OR e.status::text NOT IN ('ready', 'reserved', 'active'))
        ) THEN
            RAISE SQLSTATE 'PT409' USING MESSAGE = 'อุปกรณ์บางรายการไม่พร้อมให้ยืม';
        END IF;

        SELECT array_agg(e.equipment_number ORDER BY e.id) INTO resolved_numbers
        FROM public.equipment e WHERE e.id = ANY(requested_ids);
    ELSE
        resolved_numbers := ARRAY[]::text[];
    END IF;

    INSERT INTO public.special_loan_requests (
        id, borrower_id, borrower_name, borrower_phone, external_borrower_name, external_borrower_org,
        equipment_type_id, equipment_type_name, quantity, equipment_ids, equipment_numbers,
        loan_date, return_date, purpose, notes, status, created_by
    ) VALUES (
        p_request_id, p_borrower_id, resolved_borrower_name, resolved_phone, external_name, external_org,
        p_equipment_type_id, resolved_type_name, p_quantity, requested_ids, resolved_numbers,
        p_loan_date, p_return_date, loan_purpose, loan_notes, 'active', p_actor_id
    ) RETURNING * INTO loan;

    RETURN QUERY SELECT true, loan.id, loan.borrower_id, loan.borrower_name, loan.equipment_type_name,
                        loan.quantity, loan.equipment_numbers, loan.loan_date, loan.return_date, loan.purpose;
END;
$$;

CREATE OR REPLACE FUNCTION public.transition_special_loan_atomic(
    p_loan_id uuid,
    p_actor_id uuid,
    p_status text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    target_ids uuid[];
    current_status text;
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.profiles p
        WHERE p.id = p_actor_id AND p.role = 'admin' AND p.status = 'approved'
    ) THEN
        RAISE insufficient_privilege;
    END IF;
    IF p_status IS NULL OR p_status NOT IN ('returned', 'cancelled') THEN
        RAISE invalid_parameter_value;
    END IF;

    SELECT s.equipment_ids INTO STRICT target_ids FROM public.special_loan_requests s WHERE s.id = p_loan_id;
    PERFORM e.id FROM public.equipment e WHERE e.id = ANY(target_ids) ORDER BY e.id FOR NO KEY UPDATE;
    SELECT s.status INTO STRICT current_status FROM public.special_loan_requests s
    WHERE s.id = p_loan_id AND s.equipment_ids IS NOT DISTINCT FROM target_ids FOR UPDATE;

    IF current_status = p_status THEN
        RETURN false;
    END IF;

    UPDATE public.special_loan_requests s
    SET status = p_status,
        returned_at = CASE WHEN p_status = 'returned' THEN now() ELSE s.returned_at END,
        returned_by = CASE WHEN p_status = 'returned' THEN p_actor_id ELSE s.returned_by END,
        updated_at = now()
    WHERE s.id = p_loan_id AND s.status = 'active';
    IF NOT FOUND THEN
        RAISE SQLSTATE 'PT409' USING MESSAGE = 'รายการนี้ไม่อยู่ในสถานะที่ดำเนินการได้';
    END IF;

    RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.sync_equipment_status_on_special_loan()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
    IF (TG_OP = 'INSERT' AND NEW.status = 'active') OR
       (TG_OP = 'UPDATE' AND NEW.status = 'active' AND OLD.status IS DISTINCT FROM 'active') THEN
        UPDATE public.equipment SET status = 'borrowed', updated_at = now() WHERE id = ANY(NEW.equipment_ids);
    ELSIF TG_OP = 'UPDATE' AND OLD.status = 'active' AND NEW.status IN ('returned', 'cancelled') THEN
        UPDATE public.equipment e
        SET status = (CASE
            WHEN EXISTS (
                SELECT 1 FROM public.special_loan_requests s
                WHERE s.status = 'active' AND s.equipment_ids @> ARRAY[e.id]
            ) OR EXISTS (
                SELECT 1 FROM public."loanRequests" l
                WHERE l.status = 'approved' AND l.equipment_id = e.id
            ) THEN 'borrowed'
            WHEN 'reserved' = ANY(enum_range(NULL::public.equipment_status)::text[]) AND EXISTS (
                SELECT 1 FROM public.reservations r
                WHERE r.status IN ('approved', 'ready') AND r.equipment_id = e.id
            ) THEN 'reserved'
            ELSE 'ready'
        END)::public.equipment_status, updated_at = now()
        WHERE e.id = ANY(NEW.equipment_ids) AND e.status::text IN ('ready', 'reserved', 'borrowed', 'active');
    END IF;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER trg_sync_equipment_on_special_loan
AFTER INSERT OR UPDATE OF status ON public.special_loan_requests
FOR EACH ROW EXECUTE FUNCTION public.sync_equipment_status_on_special_loan();

REVOKE EXECUTE ON FUNCTION public.create_special_loan_atomic(uuid, uuid, uuid, text, text, text, uuid, integer, uuid[], date, date, text, text)
FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.transition_special_loan_atomic(uuid, uuid, text)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_special_loan_atomic(uuid, uuid, uuid, text, text, text, uuid, integer, uuid[], date, date, text, text)
TO service_role;
GRANT EXECUTE ON FUNCTION public.transition_special_loan_atomic(uuid, uuid, text)
TO service_role;

DO $$
BEGIN
    IF to_regprocedure('public.complete_special_loan(uuid, uuid)') IS NOT NULL THEN
        REVOKE EXECUTE ON FUNCTION public.complete_special_loan(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
    END IF;
    IF to_regprocedure('public.cancel_special_loan(uuid)') IS NOT NULL THEN
        REVOKE EXECUTE ON FUNCTION public.cancel_special_loan(uuid) FROM PUBLIC, anon, authenticated, service_role;
    END IF;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.sync_equipment_status_on_special_loan() FROM PUBLIC, anon, authenticated, service_role;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.special_loan_requests FROM PUBLIC, anon, authenticated;
NOTIFY pgrst, 'reload schema';
