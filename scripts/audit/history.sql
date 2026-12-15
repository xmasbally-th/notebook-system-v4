-- Run only on an offline clone after 20261213041000. All output is aggregate.
BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY;
SET LOCAL row_security = off; -- Fail if RLS would silently hide part of the history.

WITH loans AS (
    SELECT id, user_id, equipment_id, status,
           CASE WHEN status = 'rejected' THEN rejected_by ELSE approved_by END AS actor,
           CASE WHEN status = 'rejected' THEN approved_by ELSE rejected_by END AS unexpected_actor,
           CASE WHEN status = 'rejected' THEN 'reject_loan' ELSE 'approve_loan' END AS expected_action
    FROM public."loanRequests" WHERE status IN ('returned', 'approved', 'rejected')
), events AS (
    SELECT l.id, a.action_type, a.action_type = l.expected_action AS expected,
           a.target_user_id = l.user_id AS same_borrower, a.staff_id = l.actor AS same_actor,
           u.id IS NOT NULL AND a.staff_role IN ('staff', 'admin') AS known_staff
    FROM loans l
    JOIN public.staff_activity_log a ON a.target_type = 'loan' AND a.target_id = l.id::text
    LEFT JOIN auth.users u ON u.id = a.staff_id
    WHERE a.action_type IN ('approve_loan', 'reject_loan', 'mark_returned')
), evidence AS (
    SELECT l.id,
           count(*) FILTER (WHERE e.action_type <> 'mark_returned') AS decisions,
           count(*) FILTER (WHERE e.expected AND e.same_borrower AND e.same_actor) AS matches,
           count(*) FILTER (WHERE e.expected AND e.same_borrower AND e.known_staff) AS candidates,
           count(*) FILTER (WHERE e.action_type = 'mark_returned') AS returns,
           count(*) FILTER (WHERE e.action_type = 'mark_returned' AND e.same_borrower AND e.known_staff) AS valid_returns
    FROM loans l LEFT JOIN events e ON e.id = l.id GROUP BY l.id
), pickups AS (
    -- A pickup has its own audit on the reservation. It is never an approve_loan.
    SELECT r.loan_id,
           count(*) = 1 AND bool_and(
               r.status = 'completed' AND r.user_id = l.user_id AND r.equipment_id = l.equipment_id
               AND a.target_user_id = l.user_id AND a.staff_id = r.completed_by
               AND u.id IS NOT NULL AND a.staff_role IN ('staff', 'admin')
               AND a.details->>'loan_id' = l.id::text
           ) AS confirmed
    FROM public.reservations r JOIN loans l ON l.id = r.loan_id
    LEFT JOIN public.staff_activity_log a ON a.target_type = 'reservation'
        AND a.target_id = r.id::text AND a.action_type = 'convert_to_loan'
    LEFT JOIN auth.users u ON u.id = a.staff_id
    GROUP BY r.loan_id
), classified AS (
    SELECT l.status::text AS scope,
           -- This reproduces the release-health gap even when the stricter checks flag duplicates.
           e.matches = 0 OR (l.status = 'rejected' AND l.unexpected_actor IS NOT NULL) AS release_gap,
           CASE
               WHEN l.unexpected_actor IS NOT NULL THEN 'conflicting_actor_fields'
               WHEN e.decisions > 1 THEN 'multiple_decisions'
               WHEN e.decisions = 1 AND e.candidates <> 1 THEN 'inconsistent_audit'
               WHEN e.decisions = 1 AND l.actor IS NULL THEN 'single_audit_only'
               WHEN e.matches = 1 THEN 'matched_actor_and_audit'
               WHEN e.decisions = 1 THEN 'actor_mismatch'
               WHEN l.actor IS NOT NULL THEN 'actor_without_audit'
               WHEN l.status <> 'rejected' AND p.confirmed THEN 'confirmed_pickup_only'
               WHEN p.loan_id IS NOT NULL THEN 'unverified_pickup_link'
               ELSE 'no_actor_or_audit'
           END AS evidence,
           CASE WHEN e.returns = 0 THEN 'missing_return'
                WHEN e.returns = 1 AND e.valid_returns = 1 THEN 'single_return_audit'
                ELSE 'ambiguous_return' END AS return_evidence
    FROM loans l JOIN evidence e USING (id) LEFT JOIN pickups p ON p.loan_id = l.id
), findings AS (
    SELECT scope, release_gap, evidence FROM classified
    UNION ALL
    -- A return audit cannot establish who approved the loan. Do not add this scope to decision totals.
    SELECT 'return_audit', release_gap, return_evidence FROM classified WHERE scope = 'returned'
    UNION ALL
    SELECT 'accounts', NULL,
           CASE WHEN u.id IS NULL THEN 'profile_without_auth'
                WHEN p.id IS NOT NULL THEN 'paired'
                WHEN EXISTS (SELECT FROM public."loanRequests" l WHERE l.user_id = u.id)
                  OR EXISTS (SELECT FROM public.reservations r WHERE r.user_id = u.id)
                  THEN 'auth_only_with_bookings'
                ELSE 'auth_only_without_bookings' END
    FROM auth.users u FULL JOIN public.profiles p USING (id)
)
SELECT scope, release_gap, evidence, count(*) AS records,
       sum(count(*)) OVER (PARTITION BY scope, release_gap) AS subtotal
FROM findings GROUP BY scope, release_gap, evidence
ORDER BY scope COLLATE "C", release_gap, evidence COLLATE "C";
ROLLBACK;
