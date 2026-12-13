BEGIN;

ALTER TABLE public."loanRequests" ADD COLUMN rejected_by uuid REFERENCES auth.users(id) ON DELETE SET NULL;

-- A historical decision is attributable only when exactly one rejection audit agrees.
WITH verified AS (
    SELECT target_id, min(staff_id::text)::uuid AS actor, min(target_user_id::text)::uuid AS borrower
    FROM public.staff_activity_log
    WHERE action_type='reject_loan' AND target_type='loan'
    GROUP BY target_id HAVING count(*)=1
)
UPDATE public."loanRequests" l SET rejected_by=v.actor, approved_by=NULL
FROM verified v JOIN auth.users u ON u.id=v.actor
WHERE l.id::text=v.target_id AND l.user_id=v.borrower AND l.status='rejected'
  AND (l.approved_by IS NULL OR l.approved_by=v.actor);

-- Also normalise direct writes from the rollback build. Never infer an actor from the client payload.
CREATE FUNCTION public.record_loan_decision_actor()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
    IF NEW.status='rejected' THEN
        NEW.approved_by := NULL;
        IF TG_OP='INSERT' OR OLD.status IS DISTINCT FROM NEW.status THEN
            NEW.rejected_by := auth.uid();
        ELSIF current_user IN ('anon','authenticated') THEN
            NEW.rejected_by := OLD.rejected_by;
        END IF;
    ELSE
        NEW.rejected_by := NULL;
    END IF;
    RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.record_loan_decision_actor() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER trg_record_loan_decision_actor
    BEFORE INSERT OR UPDATE OF status, approved_by, rejected_by ON public."loanRequests"
    FOR EACH ROW EXECUTE FUNCTION public.record_loan_decision_actor();

NOTIFY pgrst, 'reload schema';
COMMIT;
