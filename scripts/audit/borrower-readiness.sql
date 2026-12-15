-- Aggregate only. Run on the same offline clone as history.sql.
BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY;
SET LOCAL row_security = off;

WITH checklist AS (
    SELECT role,
           CASE WHEN user_type IS NOT NULL THEN 'approved_type'
                WHEN pending_user_type IS NOT NULL AND user_type_request_id IS NOT NULL THEN 'needs_review'
                ELSE 'needs_request' END AS next_step,
           NULLIF(btrim(user_id), '') IS NULL AS missing_id,
           NULLIF(btrim(first_name), '') IS NULL OR NULLIF(btrim(last_name), '') IS NULL
             OR NULLIF(btrim(phone_number), '') IS NULL OR NULLIF(btrim(title), '') IS NULL
             OR department_id IS NULL AS missing_other
    FROM public.profiles
    WHERE status = 'approved'
)
SELECT role, next_step, count(*) AS accounts,
       count(*) FILTER (WHERE missing_id) AS missing_id,
       count(*) FILTER (WHERE missing_other) AS missing_other,
       count(*) FILTER (WHERE NOT (missing_id OR missing_other)) AS complete_contact
FROM checklist GROUP BY role, next_step ORDER BY role, next_step;
ROLLBACK;
