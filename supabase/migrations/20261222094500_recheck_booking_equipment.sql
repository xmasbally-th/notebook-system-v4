BEGIN;

-- One check for both builds. The existing BEFORE triggers already run on
-- new bookings, equipment changes and transitions to an open status.
CREATE OR REPLACE FUNCTION public.lock_equipment_on_booking_insert()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    item_status text;
    item_active boolean;
BEGIN
    -- Wait for an in-flight equipment edit, then check the committed row.
    -- UPDATE already holds a booking lock, so never wait behind a pickup.
    IF TG_OP = 'UPDATE' THEN
        SELECT e.status::text, e.is_active INTO item_status, item_active
        FROM public.equipment e WHERE e.id = NEW.equipment_id FOR NO KEY UPDATE NOWAIT;
    ELSE
        SELECT e.status::text, e.is_active INTO item_status, item_active
        FROM public.equipment e WHERE e.id = NEW.equipment_id FOR NO KEY UPDATE;
    END IF;

    IF public.equipment_ready(item_status, item_active) THEN
        RETURN NEW;
    END IF;

    IF item_active IS NOT FALSE THEN
        -- Pickup converts an existing reservation to an approved loan.
        IF item_status = 'reserved' AND TG_TABLE_NAME = 'loanRequests' AND NEW.status = 'approved' THEN
            RETURN NEW;
        END IF;

        -- A real hold can coexist with another time slot. The overlap
        -- trigger checks the interval next. A status alone is not a hold.
        IF TG_TABLE_NAME = 'reservations' THEN
            IF item_status = 'borrowed' AND public.equipment_has_open_bookings(NEW.equipment_id, false) THEN
                RETURN NEW;
            END IF;
            IF item_status = 'reserved' AND EXISTS (
                SELECT FROM public.reservations r WHERE r.equipment_id = NEW.equipment_id
                AND r.status IN ('approved', 'ready')
            ) THEN
                RETURN NEW;
            END IF;
        END IF;
    END IF;

    RAISE SQLSTATE 'PT409' USING DETAIL = 'BOOKING_EQUIPMENT_UNAVAILABLE',
        MESSAGE = 'อุปกรณ์นี้ไม่พร้อมให้ยืมหรือจองแล้ว กรุณาเลือกอุปกรณ์อื่น';
EXCEPTION WHEN lock_not_available THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'มีการทำรายการกับอุปกรณ์นี้อยู่ กรุณาลองใหม่';
END;
$$;

COMMIT;
