CREATE OR REPLACE FUNCTION public.get_staff_dashboard_counts(p_utc_day date)
RETURNS TABLE (
    total bigint,
    pending bigint,
    approved bigint,
    overdue bigint,
    pending_reservations bigint,
    today_borrowed bigint,
    today_returned bigint,
    today_due bigint
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    day_start timestamptz := p_utc_day::timestamp AT TIME ZONE 'UTC';
    day_end timestamptz := (p_utc_day + 1)::timestamp AT TIME ZONE 'UTC' - interval '1 millisecond';
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM public.profiles p
        WHERE p.id = (SELECT auth.uid())
          AND p.role IN ('staff', 'admin')
          AND p.status = 'approved'
    ) THEN
        RAISE insufficient_privilege USING MESSAGE = 'Staff or administrator access required';
    END IF;

    RETURN QUERY
    SELECT
        count(*),
        count(*) FILTER (WHERE l.status = 'pending'),
        count(*) FILTER (WHERE l.status = 'approved'),
        count(*) FILTER (WHERE l.status = 'approved' AND l.end_date < day_start),
        (SELECT count(*) FROM public.reservations r WHERE r.status = 'pending'),
        count(*) FILTER (WHERE l.status = 'approved' AND l.updated_at >= day_start),
        count(*) FILTER (WHERE l.status = 'returned' AND l.updated_at >= day_start),
        count(*) FILTER (WHERE l.status = 'approved' AND l.end_date BETWEEN day_start AND day_end)
    FROM public."loanRequests" l;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_staff_dashboard_counts(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_staff_dashboard_counts(date) TO authenticated;

NOTIFY pgrst, 'reload schema';
