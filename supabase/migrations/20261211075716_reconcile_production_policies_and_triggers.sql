BEGIN;

-- These names were audited against pg_policies in the hosted baseline.
-- Permissive rules combine with OR, even when another policy is stricter.
DROP POLICY IF EXISTS "Admin can manage backups" ON public."data_backups";
DROP POLICY IF EXISTS "Admins can manage departments" ON public."departments";
DROP POLICY IF EXISTS "Anyone can view active departments" ON public."departments";
DROP POLICY IF EXISTS "Admins can manage equipment" ON public."equipment";
DROP POLICY IF EXISTS "Admins can view all equipment" ON public."equipment";
DROP POLICY IF EXISTS "Approved users can view equipment" ON public."equipment";
DROP POLICY IF EXISTS "Public can view equipment" ON public."equipment";
DROP POLICY IF EXISTS "Staff can view all equipment" ON public."equipment";
DROP POLICY IF EXISTS "equipment_all_staff" ON public."equipment";
DROP POLICY IF EXISTS "Admins can manage equipment types" ON public."equipment_types";
DROP POLICY IF EXISTS "Anyone can view equipment types" ON public."equipment_types";
DROP POLICY IF EXISTS "Admin can delete evaluations" ON public."evaluations";
DROP POLICY IF EXISTS "Admin can view all evaluations" ON public."evaluations";
DROP POLICY IF EXISTS "Users can create evaluations" ON public."evaluations";
DROP POLICY IF EXISTS "Users can view own evaluations" ON public."evaluations";
DROP POLICY IF EXISTS "Admin can delete loan requests" ON public."loanRequests";
DROP POLICY IF EXISTS "Staff can manage all loans" ON public."loanRequests";
DROP POLICY IF EXISTS "Staff can view all loans" ON public."loanRequests";
DROP POLICY IF EXISTS "Admin can delete notifications" ON public."notifications";
DROP POLICY IF EXISTS "Staff can create notifications" ON public."notifications";
DROP POLICY IF EXISTS "notifications_insert_staff" ON public."notifications";
DROP POLICY IF EXISTS "notifications_insert_system" ON public."notifications";
DROP POLICY IF EXISTS "Admins can delete profiles" ON public."profiles";
DROP POLICY IF EXISTS "Admins can update profiles" ON public."profiles";
DROP POLICY IF EXISTS "Staff and Admins can view all profiles" ON public."profiles";
DROP POLICY IF EXISTS "Users can insert own profile" ON public."profiles";
DROP POLICY IF EXISTS "Users can update own profile" ON public."profiles";
DROP POLICY IF EXISTS "Users can view own profile" ON public."profiles";
DROP POLICY IF EXISTS "Admin can delete reservations" ON public."reservations";
DROP POLICY IF EXISTS "Staff can manage reservations" ON public."reservations";
DROP POLICY IF EXISTS "Staff can view all reservations" ON public."reservations";
DROP POLICY IF EXISTS "Users can cancel own reservations" ON public."reservations";
DROP POLICY IF EXISTS "Users can create reservations" ON public."reservations";
DROP POLICY IF EXISTS "Users can view own reservations" ON public."reservations";
DROP POLICY IF EXISTS "Admin can manage special loans" ON public."special_loan_requests";
DROP POLICY IF EXISTS "Users can view active special loans" ON public."special_loan_requests";
DROP POLICY IF EXISTS "Admin can delete activity logs" ON public."staff_activity_log";
DROP POLICY IF EXISTS "Admin can view all activity logs" ON public."staff_activity_log";
DROP POLICY IF EXISTS "Staff can insert logs" ON public."staff_activity_log";
DROP POLICY IF EXISTS "Staff can view own logs" ON public."staff_activity_log";
DROP POLICY IF EXISTS "logs_all_staff" ON public."staff_activity_log";
DROP POLICY IF EXISTS "Admins can update config" ON public."system_config";
DROP POLICY IF EXISTS "Anyone can view config" ON public."system_config";
DROP POLICY IF EXISTS "Anyone can view system config" ON public."system_config";
DROP POLICY IF EXISTS "Staff and Admins can update system config" ON public."system_config";

-- These app contracts may be missing or have older predicates on hosted databases.
DROP POLICY IF EXISTS equipment_all_admin ON public.equipment;
CREATE POLICY equipment_all_admin ON public.equipment FOR ALL TO authenticated
    USING ((SELECT public.get_my_role()) = 'admin');

DROP POLICY IF EXISTS loanrequests_insert_own ON public."loanRequests";
CREATE POLICY loanrequests_insert_own ON public."loanRequests" FOR INSERT TO authenticated
    WITH CHECK (user_id = (SELECT auth.uid()) AND status = 'pending'
        AND (SELECT public.get_my_role()) IS NOT NULL);

DROP POLICY IF EXISTS reservations_insert_own ON public.reservations;
CREATE POLICY reservations_insert_own ON public.reservations FOR INSERT TO authenticated
    WITH CHECK (user_id = (SELECT auth.uid()) AND status = 'pending'
        AND (SELECT public.get_my_role()) IS NOT NULL);

DROP POLICY IF EXISTS reservations_update_own ON public.reservations;
CREATE POLICY reservations_update_own ON public.reservations FOR UPDATE TO authenticated
    USING (user_id = (SELECT auth.uid()) AND status IN ('pending', 'approved'))
    WITH CHECK (user_id = (SELECT auth.uid()) AND status = 'cancelled');

-- Special loans are created through the administrator workflow.
DROP POLICY IF EXISTS special_loan_requests_insert_own ON public.special_loan_requests;

-- Keep the hosted settings table and its data. Reproduce its shape on fresh installs.
CREATE TABLE IF NOT EXISTS public.notification_type_settings (
    type text PRIMARY KEY,
    enabled boolean NOT NULL DEFAULT true,
    realtime_enabled boolean NOT NULL DEFAULT true,
    cooldown_seconds integer NOT NULL DEFAULT 0 CHECK (cooldown_seconds BETWEEN 0 AND 86400),
    recipient_roles jsonb NOT NULL DEFAULT '{"hr":true,"admin":true,"manager":true,"employee":true}',
    updated_at timestamptz NOT NULL DEFAULT now(),
    updated_by uuid REFERENCES public.profiles(id)
);
ALTER TABLE public.notification_type_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.notification_type_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT, UPDATE ON public.notification_type_settings TO authenticated;
GRANT ALL ON public.notification_type_settings TO service_role;
DROP POLICY IF EXISTS nts_select_all ON public.notification_type_settings;
CREATE POLICY nts_select_all ON public.notification_type_settings FOR SELECT TO authenticated USING (true);
DROP POLICY IF EXISTS nts_admin_write ON public.notification_type_settings;
CREATE POLICY nts_admin_write ON public.notification_type_settings FOR UPDATE TO authenticated
    USING ((SELECT public.get_my_role()) = 'admin')
    WITH CHECK ((SELECT public.get_my_role()) = 'admin');

-- The public config RPC exposes the approved fields. Raw rows contain integration settings.
REVOKE ALL ON public.system_config FROM PUBLIC, anon;
REVOKE TRUNCATE, REFERENCES, TRIGGER, MAINTAIN ON public.system_config FROM authenticated;

-- The scheduled jobs write these types directly. Preserve all older values.
ALTER TABLE public.notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check CHECK (type IN (
    'loan_approved', 'loan_rejected', 'equipment_due_soon', 'equipment_overdue',
    'reservation_confirmed', 'reservation_ready', 'reservation_approved', 'reservation_rejected',
    'equipment_maintenance', 'equipment_retired', 'equipment_ready',
    'loan_due_soon', 'loan_overdue', 'reservation_expired', 'general', 'auth', 'loan', 'reservation'
)) NOT VALID;

-- Older bootstrap installs described file exports. Keep those rows and also
-- support the per-record backups used by the administrator screens.
ALTER TABLE public.data_backups
    ADD COLUMN IF NOT EXISTS table_name text,
    ADD COLUMN IF NOT EXISTS original_id uuid,
    ADD COLUMN IF NOT EXISTS data jsonb,
    ADD COLUMN IF NOT EXISTS deleted_by uuid REFERENCES auth.users(id),
    ADD COLUMN IF NOT EXISTS deleted_at timestamptz DEFAULT now(),
    ADD COLUMN IF NOT EXISTS restore_until timestamptz;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'data_backups' AND column_name = 'filename') THEN
        ALTER TABLE public.data_backups ALTER COLUMN filename DROP NOT NULL;
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.set_restore_until()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
    IF NEW.restore_until IS NULL THEN
        NEW.restore_until := NEW.deleted_at + interval '30 days';
    END IF;
    RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER set_restore_until_trigger BEFORE INSERT ON public.data_backups
    FOR EACH ROW EXECUTE FUNCTION public.set_restore_until();

-- Bangkok pickup/return slots are authoritative. Both sides use half-open bounds.
-- Legacy midnight timestamps stand in for the booking date when no clock is stored.
CREATE OR REPLACE FUNCTION public.booking_slot_at(p_at timestamptz, p_time time, p_default time)
RETURNS timestamptz LANGUAGE sql IMMUTABLE SET search_path = ''
RETURN ((p_at AT TIME ZONE 'Asia/Bangkok')::date + COALESCE(
    p_time, NULLIF((p_at AT TIME ZONE 'Asia/Bangkok')::time, time '00:00'), p_default
)) AT TIME ZONE 'Asia/Bangkok';

CREATE OR REPLACE FUNCTION public.check_combined_reservation_conflict(
    target_equipment_id uuid,
    new_start_date timestamptz,
    new_end_date timestamptz,
    exclude_reservation_id uuid DEFAULT NULL,
    exclude_loan_id uuid DEFAULT NULL
) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.reservations r
        WHERE r.equipment_id = target_equipment_id
          AND r.status IN ('pending', 'approved', 'ready')
          AND r.id IS DISTINCT FROM exclude_reservation_id
          AND public.booking_slot_at(r.start_date, r.pickup_time, time '08:00') < new_end_date
          AND public.booking_slot_at(r.end_date, r.return_time, time '17:00') > new_start_date
    ) OR EXISTS (
        SELECT 1 FROM public."loanRequests" l
        WHERE l.equipment_id = target_equipment_id
          AND l.status IN ('pending', 'approved')
          AND l.id IS DISTINCT FROM exclude_loan_id
          AND l.start_date < new_end_date
          AND public.booking_slot_at(l.end_date, l.return_time, time '17:00') > new_start_date
    ) OR EXISTS (
        SELECT 1 FROM public.special_loan_requests s
        WHERE target_equipment_id = ANY(s.equipment_ids)
          AND s.status = 'active'
          AND (s.loan_date + time '08:00') AT TIME ZONE 'Asia/Bangkok' < new_end_date
          AND (s.return_date + time '17:00') AT TIME ZONE 'Asia/Bangkok' > new_start_date
    );
$$;

CREATE OR REPLACE FUNCTION public.check_reservation_overlap_trigger()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    slot_start timestamptz := public.booking_slot_at(NEW.start_date, NEW.pickup_time, time '08:00');
    slot_end timestamptz := public.booking_slot_at(NEW.end_date, NEW.return_time, time '17:00');
BEGIN
    -- INSERT already takes the equipment lock. UPDATE has locked the booking
    -- row first, so fail quickly if a pickup holds the equipment row.
    IF TG_OP = 'UPDATE' THEN
        PERFORM 1 FROM public.equipment WHERE id = NEW.equipment_id FOR NO KEY UPDATE NOWAIT;
    END IF;
    IF slot_end <= slot_start THEN
        RAISE EXCEPTION 'INVALID_BOOKING_WINDOW: เวลาคืนต้องหลังเวลารับ';
    END IF;
    IF public.check_combined_reservation_conflict(NEW.equipment_id, slot_start, slot_end, NEW.id, NULL) THEN
        RAISE EXCEPTION 'OVERLAP_RESERVATION: ช่วงเวลาที่เลือกซ้อนทับกับการจองหรือยืมอื่น';
    END IF;
    RETURN NEW;
EXCEPTION WHEN lock_not_available THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'มีการทำรายการกับอุปกรณ์นี้อยู่ กรุณาลองใหม่';
END;
$$;

CREATE OR REPLACE FUNCTION public.check_loan_overlap_trigger()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    slot_end timestamptz := public.booking_slot_at(NEW.end_date, NEW.return_time, time '17:00');
BEGIN
    IF TG_OP = 'UPDATE' THEN
        PERFORM 1 FROM public.equipment WHERE id = NEW.equipment_id FOR NO KEY UPDATE NOWAIT;
    END IF;
    IF public.check_combined_reservation_conflict(NEW.equipment_id, NEW.start_date, slot_end, NULL, NEW.id) THEN
        RAISE EXCEPTION 'OVERLAP_LOAN: ช่วงเวลาที่เลือกซ้อนทับกับการจองหรือยืมอื่น';
    END IF;
    RETURN NEW;
EXCEPTION WHEN lock_not_available THEN
    RAISE SQLSTATE 'PT409' USING MESSAGE = 'มีการทำรายการกับอุปกรณ์นี้อยู่ กรุณาลองใหม่';
END;
$$;

DROP TRIGGER IF EXISTS check_reservation_overlap ON public.reservations;
CREATE OR REPLACE TRIGGER trg_check_reservation_overlap
    BEFORE INSERT OR UPDATE OF start_date, end_date, pickup_time, return_time, equipment_id, status ON public.reservations
    FOR EACH ROW WHEN (NEW.status IN ('pending', 'approved', 'ready'))
    EXECUTE FUNCTION public.check_reservation_overlap_trigger();
CREATE OR REPLACE TRIGGER trg_check_loan_overlap
    BEFORE INSERT OR UPDATE OF start_date, end_date, return_time, equipment_id, status ON public."loanRequests"
    FOR EACH ROW WHEN (NEW.status IN ('pending', 'approved'))
    EXECUTE FUNCTION public.check_loan_overlap_trigger();

-- Trusted staff RPCs bypass RLS. A previously verified borrower may since have
-- lost account approval, so enforce account status when a booking is created.
CREATE OR REPLACE FUNCTION public.check_booking_account_approval()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    borrower_id uuid;
BEGIN
    IF TG_TABLE_NAME = 'special_loan_requests' THEN
        borrower_id := NEW.borrower_id;
        IF borrower_id IS NULL THEN RETURN NEW; END IF;
    ELSE
        borrower_id := NEW.user_id;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = borrower_id AND p.status = 'approved') THEN
        RAISE EXCEPTION 'USER_NOT_APPROVED: เฉพาะผู้ใช้ที่ได้รับการอนุมัติแล้วเท่านั้นจึงจะสามารถทำรายการได้';
    END IF;
    RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER trg_check_user_approved_loan
    BEFORE INSERT ON public."loanRequests" FOR EACH ROW EXECUTE FUNCTION public.check_booking_account_approval();
CREATE OR REPLACE TRIGGER trg_check_user_approved_res
    BEFORE INSERT ON public.reservations FOR EACH ROW EXECUTE FUNCTION public.check_booking_account_approval();
CREATE OR REPLACE TRIGGER trg_check_user_approved_special
    BEFORE INSERT ON public.special_loan_requests FOR EACH ROW EXECUTE FUNCTION public.check_booking_account_approval();
REVOKE EXECUTE ON FUNCTION public.check_booking_account_approval() FROM PUBLIC, anon, authenticated;

-- Hosted releases used a different trigger name for the same notification callback.
-- Keep that callback and ensure there is only one delivery when status changes.
CREATE OR REPLACE FUNCTION public.notify_reservation_status_change()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
    CASE NEW.status
        WHEN 'approved' THEN
            PERFORM public.create_user_notification(NEW.user_id, 'reservation_approved',
                'การจองได้รับการอนุมัติ', 'กรุณามารับอุปกรณ์ตามวันเวลาที่จอง', NEW.id);
        WHEN 'rejected' THEN
            PERFORM public.create_user_notification(NEW.user_id, 'reservation_rejected',
                'การจองถูกปฏิเสธ', COALESCE('เหตุผล: ' || NEW.rejection_reason,
                'กรุณาติดต่อเจ้าหน้าที่'), NEW.id);
        WHEN 'ready' THEN
            PERFORM public.create_user_notification(NEW.user_id, 'reservation_ready',
                'อุปกรณ์พร้อมรับแล้ว', 'กรุณามารับอุปกรณ์ตามเวลาที่ระบบแจ้ง', NEW.id);
        ELSE NULL;
    END CASE;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS on_reservation_status_change ON public.reservations;
CREATE OR REPLACE TRIGGER trg_notify_reservation_status_change
    AFTER UPDATE OF status ON public.reservations
    FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
    EXECUTE FUNCTION public.notify_reservation_status_change();

-- An older hosted callback resolves its own unqualified tables. C's atomic
-- writes use an empty search path, including when an item is sent to repair.
DO $$
BEGIN
    IF to_regprocedure('public.notify_equipment_status_change()') IS NOT NULL THEN
        ALTER FUNCTION public.notify_equipment_status_change() SET search_path = pg_catalog, public, pg_temp;
    END IF;
END;
$$;

-- Supply C's in-app staff messages on databases that skipped the bootstrap triggers.
CREATE OR REPLACE FUNCTION public.notify_staff_on_new_booking()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
    booking_type text := CASE WHEN TG_TABLE_NAME = 'reservations' THEN 'reservation' ELSE 'loan' END;
    booking_title text := CASE WHEN TG_TABLE_NAME = 'reservations' THEN 'มีคำขอจองอุปกรณ์ใหม่' ELSE 'มีคำขอยืมอุปกรณ์ใหม่' END;
BEGIN
    INSERT INTO public.notifications (user_id, type, title, message, related_entity_id)
    SELECT p.id, booking_type, booking_title, 'โปรดตรวจสอบรายการในระบบ', NEW.id
    FROM public.profiles p WHERE p.status = 'approved' AND p.role IN ('admin', 'staff');
    RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER trg_notify_staff_on_new_loan
    AFTER INSERT ON public."loanRequests" FOR EACH ROW EXECUTE FUNCTION public.notify_staff_on_new_booking();
CREATE OR REPLACE TRIGGER trg_notify_staff_on_new_reservation
    AFTER INSERT ON public.reservations FOR EACH ROW EXECUTE FUNCTION public.notify_staff_on_new_booking();
REVOKE EXECUTE ON FUNCTION public.notify_staff_on_new_booking() FROM PUBLIC, anon, authenticated;

NOTIFY pgrst, 'reload schema';
COMMIT;
