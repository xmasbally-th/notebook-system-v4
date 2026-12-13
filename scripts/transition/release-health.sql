-- Operator-only, after the two release migrations. Never return names, destinations or credentials.
BEGIN READ ONLY;
SELECT role,
    count(*) FILTER (WHERE user_type IS NOT NULL AND user_type_approved_by IS NOT NULL) AS reviewed,
    count(*) FILTER (WHERE pending_user_type IS NOT NULL) AS needs_admin,
    count(*) FILTER (WHERE user_type IS NULL AND pending_user_type IS NULL) AS needs_request
FROM public.profiles WHERE status='approved' GROUP BY role ORDER BY role;

SELECT count(*) FILTER (WHERE status IN ('approved','returned') AND NOT EXISTS (
        SELECT FROM public.staff_activity_log a WHERE a.action_type='approve_loan'
          AND a.target_type='loan' AND a.target_id=l.id::text
          AND a.target_user_id=l.user_id AND a.staff_id=l.approved_by)) AS without_matching_approval,
    count(*) FILTER (WHERE status='rejected' AND (approved_by IS NOT NULL OR rejected_by IS NULL OR NOT EXISTS (
        SELECT FROM public.staff_activity_log a WHERE a.action_type='reject_loan'
          AND a.target_type='loan' AND a.target_id=l.id::text
          AND a.target_user_id=l.user_id AND a.staff_id=l.rejected_by))) AS unresolved_rejections
FROM public."loanRequests" l;

WITH jobs AS (
    SELECT d.*, e.created_at FROM public.notification_deliveries d
    JOIN public.notification_events e ON e.id=d.event_id WHERE d.completed_at IS NULL
)
SELECT count(*) FILTER (WHERE dead_at IS NULL) AS outstanding,
       count(*) FILTER (WHERE dead_at IS NULL AND available_at<=now() AND
           (lease_until IS NULL OR lease_until<=now())) AS due,
       count(*) FILTER (WHERE dead_at IS NOT NULL) AS dead,
       now()-min(created_at) FILTER (WHERE dead_at IS NULL) AS oldest_age
FROM jobs;
ROLLBACK;
