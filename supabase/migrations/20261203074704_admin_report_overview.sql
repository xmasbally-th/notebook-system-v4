CREATE FUNCTION public.get_admin_report_overview(p_from timestamptz, p_to timestamptz, p_now timestamptz)
RETURNS TABLE (
    loan_stats jsonb,
    reservation_stats jsonb,
    equipment_stats jsonb,
    today_loans bigint,
    popular_equipment jsonb,
    department_stats jsonb,
    special_loan_summary jsonb
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    thai_today date := (p_now AT TIME ZONE 'Asia/Bangkok')::date;
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM public.profiles p
        WHERE p.id = (SELECT auth.uid()) AND p.role = 'admin' AND p.status = 'approved'
    ) THEN
        RAISE insufficient_privilege USING MESSAGE = 'Approved administrator access required';
    END IF;

    IF p_from IS NULL OR p_to IS NULL OR p_now IS NULL THEN
        RAISE invalid_parameter_value USING MESSAGE = 'Report dates are required';
    END IF;

    RETURN QUERY
    WITH loans AS MATERIALIZED (
        SELECT l.id, l.status, l.created_at, l.user_id, l.equipment_id
        FROM public."loanRequests" l
        WHERE l.created_at BETWEEN p_from AND p_to
    ), reservations AS MATERIALIZED (
        SELECT r.id, r.status, r.user_id, r.equipment_id
        FROM public.reservations r
        WHERE r.created_at BETWEEN p_from AND p_to
    ), overdue AS (
        SELECT count(*) AS total
        FROM public."loanRequests" l
        CROSS JOIN LATERAL (
            SELECT ((l.end_date AT TIME ZONE 'Asia/Bangkok')::date
                + coalesce(l.return_time, time '17:00')) AT TIME ZONE 'Asia/Bangkok' AS at
        ) deadline
        WHERE l.status = 'approved' AND deadline.at < p_now
          AND (deadline.at BETWEEN p_from AND p_to OR l.created_at BETWEEN p_from AND p_to)
    ), loan_totals AS (
        SELECT jsonb_build_object(
            'total', count(*),
            'pending', count(*) FILTER (WHERE l.status = 'pending'),
            'approved', count(*) FILTER (WHERE l.status = 'approved'),
            'returned', count(*) FILTER (WHERE l.status = 'returned'),
            'rejected', count(*) FILTER (WHERE l.status = 'rejected'),
            'overdue', (SELECT o.total FROM overdue o)
        ) AS stats,
        count(*) FILTER (
            WHERE l.created_at >= thai_today::timestamp AT TIME ZONE 'Asia/Bangkok'
              AND l.created_at < (thai_today + 1)::timestamp AT TIME ZONE 'Asia/Bangkok'
        ) AS today
        FROM loans l
    ), reservation_totals AS (
        SELECT jsonb_build_object(
            'total', count(*),
            'pending', count(*) FILTER (WHERE r.status = 'pending'),
            'approved', count(*) FILTER (WHERE r.status = 'approved'),
            'completed', count(*) FILTER (WHERE r.status = 'completed'),
            'cancelled', count(*) FILTER (WHERE r.status = 'cancelled'),
            'rejected', count(*) FILTER (WHERE r.status = 'rejected')
        ) AS stats
        FROM reservations r
    ), equipment_totals AS (
        SELECT jsonb_build_object(
            'total', count(*),
            'ready', count(*) FILTER (WHERE e.status::text IN ('ready', 'active')),
            'borrowed', count(*) FILTER (WHERE e.status = 'borrowed'),
            'maintenance', count(*) FILTER (WHERE e.status = 'maintenance')
        ) AS stats
        FROM public.equipment e
    ), loan_equipment AS (
        SELECT l.equipment_id, count(*) AS loan_count,
            count(*) FILTER (WHERE l.status = 'returned') AS returned_count,
            min(l.id::text COLLATE "C") AS first_loan
        FROM loans l
        WHERE l.status IN ('approved', 'returned') AND l.equipment_id IS NOT NULL
        GROUP BY l.equipment_id
    ), reservation_equipment AS (
        SELECT r.equipment_id, count(*) AS reservation_count, min(r.id::text COLLATE "C") AS first_reservation
        FROM reservations r
        WHERE r.status = 'approved' AND r.equipment_id IS NOT NULL
        GROUP BY r.equipment_id
    ), equipment_rank AS (
        SELECT coalesce(l.equipment_id, r.equipment_id) AS id,
            coalesce(nullif(e.name, ''), 'Unknown') AS name,
            coalesce(nullif(e.equipment_number, ''), '-') AS equipment_number,
            coalesce(l.loan_count, 0) AS loan_count,
            coalesce(l.returned_count, 0) AS returned_count,
            coalesce(r.reservation_count, 0) AS reservation_count,
            coalesce(l.loan_count, 0) + coalesce(r.reservation_count, 0) AS total_usage,
            l.first_loan, r.first_reservation
        FROM loan_equipment l
        FULL JOIN reservation_equipment r USING (equipment_id)
        LEFT JOIN public.equipment e ON e.id = coalesce(l.equipment_id, r.equipment_id)
        -- Legacy ties follow the first loan row by ID, then the first reservation row.
        ORDER BY total_usage DESC, l.first_loan NULLS LAST, r.first_reservation
        LIMIT 5
    ), loan_users AS (
        SELECT l.user_id, count(*) AS total FROM loans l GROUP BY l.user_id
    ), reservation_users AS (
        SELECT r.user_id, count(*) AS total FROM reservations r GROUP BY r.user_id
    ), department_rank AS (
        SELECT coalesce(nullif(d.name, ''), 'ไม่ระบุ') AS department,
            coalesce(sum(l.total), 0) AS loans,
            coalesce(sum(r.total), 0) AS reservations,
            coalesce(sum(l.total), 0) + coalesce(sum(r.total), 0) AS total,
            min(p.id::text COLLATE "C") AS first_profile
        FROM public.profiles p
        LEFT JOIN public.departments d ON d.id = p.department_id
        LEFT JOIN loan_users l ON l.user_id = p.id
        LEFT JOIN reservation_users r ON r.user_id = p.id
        WHERE p.status = 'approved'
        GROUP BY 1
        ORDER BY total DESC, first_profile
        LIMIT 5
    ), special_totals AS (
        SELECT jsonb_build_object(
            'total', count(*),
            'active', count(*) FILTER (WHERE s.status = 'active'),
            'returned', count(*) FILTER (WHERE s.status = 'returned'),
            'cancelled', count(*) FILTER (WHERE s.status = 'cancelled'),
            'totalEquipment', coalesce(sum(s.quantity), 0),
            'latestActive', (
                SELECT jsonb_build_object('id', a.id, 'borrower_name', a.borrower_name,
                    'equipment_type_name', a.equipment_type_name, 'quantity', a.quantity, 'purpose', a.purpose)
                FROM public.special_loan_requests a
                WHERE a.status = 'active' AND a.created_at BETWEEN p_from AND p_to
                ORDER BY a.created_at DESC, a.id
                LIMIT 1
            )
        ) AS stats
        FROM public.special_loan_requests s
        WHERE s.created_at BETWEEN p_from AND p_to
    )
    SELECT l.stats, r.stats, e.stats, l.today,
        coalesce((SELECT jsonb_agg(to_jsonb(rank) - 'first_loan' - 'first_reservation'
            ORDER BY rank.total_usage DESC, rank.first_loan NULLS LAST, rank.first_reservation)
            FROM equipment_rank rank), '[]'::jsonb),
        coalesce((SELECT jsonb_agg(to_jsonb(rank) - 'first_profile' ORDER BY rank.total DESC, rank.first_profile)
            FROM department_rank rank), '[]'::jsonb),
        s.stats
    FROM loan_totals l CROSS JOIN reservation_totals r
    CROSS JOIN equipment_totals e CROSS JOIN special_totals s;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_admin_report_overview(timestamptz, timestamptz, timestamptz)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_admin_report_overview(timestamptz, timestamptz, timestamptz)
    TO authenticated;

NOTIFY pgrst, 'reload schema';
