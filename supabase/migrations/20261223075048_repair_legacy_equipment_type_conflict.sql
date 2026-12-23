-- Some installations have the earlier lookup referenced by the counter RPC.
-- Keep it optional and run it under the caller's existing table policies.
SET LOCAL lock_timeout = '4s';
DO $migration$
BEGIN
    IF to_regprocedure('public.check_user_type_conflict(uuid,uuid)') IS NULL THEN
        RETURN;
    END IF;

    CREATE OR REPLACE FUNCTION public.check_user_type_conflict(
        check_user_id uuid, check_equipment_id uuid
    ) RETURNS boolean
    LANGUAGE plpgsql STABLE SECURITY INVOKER
    SET search_path = ''
    AS $lookup$
    BEGIN
        RETURN EXISTS (
            SELECT 1
            FROM public.equipment target
            JOIN public.equipment item ON item.equipment_type_id = target.equipment_type_id
            WHERE target.id = check_equipment_id
              AND (
                  EXISTS (
                      SELECT 1 FROM public.reservations r
                      WHERE r.user_id = check_user_id AND r.equipment_id = item.id
                        AND r.status IN ('pending', 'approved', 'ready')
                  )
                  OR EXISTS (
                      SELECT 1 FROM public."loanRequests" l
                      WHERE l.user_id = check_user_id AND l.equipment_id = item.id
                        AND l.status IN ('pending', 'approved')
                  )
              )
        );
    END;
    $lookup$;
    REVOKE EXECUTE ON FUNCTION public.check_user_type_conflict(uuid, uuid) FROM PUBLIC, anon;
    GRANT EXECUTE ON FUNCTION public.check_user_type_conflict(uuid, uuid) TO authenticated, service_role;
END;
$migration$;
