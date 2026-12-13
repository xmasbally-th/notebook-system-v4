-- Run with writes paused AFTER 20261204022210 and before admitting borrowers.
-- Restore only reviews recorded on the legacy instance. No match means no approval.
BEGIN;
DROP TRIGGER IF EXISTS track_staged_borrower_review ON public.profiles;
DROP FUNCTION IF EXISTS public.stage_borrower_review(uuid, public.user_type);
DO $$
DECLARE decision record;
BEGIN
    FOR decision IN
        SELECT d.* FROM borrower_transition.decisions d
        JOIN public.profiles p ON p.id=d.profile_id AND p.status='approved' AND p.user_type IS NULL
            AND p.pending_user_type=d.selected_type AND p.legacy_user_type=d.selected_type
            AND p.user_type_request_id=d.request_id
        JOIN public.profiles a ON a.id=d.reviewer AND a.status='approved' AND a.role='admin'
        WHERE d.applied_at IS NULL ORDER BY d.profile_id FOR UPDATE OF d
    LOOP
        PERFORM public.review_borrower_type_request(decision.profile_id,decision.request_id,decision.reviewer,
            true,false,'approved');
        UPDATE borrower_transition.decisions SET applied_at=now() WHERE profile_id=decision.profile_id;
    END LOOP;
END;
$$;
SELECT count(*) FILTER (WHERE user_type IS NOT NULL) AS reviewed,
    count(*) FILTER (WHERE user_type IS NULL AND pending_user_type IS NOT NULL) AS needs_admin,
    count(*) FILTER (WHERE user_type IS NULL AND pending_user_type IS NULL) AS needs_request
FROM public.profiles WHERE status='approved';
NOTIFY pgrst,'reload schema';
COMMIT;
