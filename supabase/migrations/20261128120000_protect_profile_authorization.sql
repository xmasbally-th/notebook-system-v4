-- Use the actual calling database role to authorize changes to protected fields.
CREATE OR REPLACE FUNCTION public.protect_profile_fields_trigger()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF (NEW.role, NEW.status) IS NOT DISTINCT FROM (OLD.role, OLD.status)
     OR current_user IN ('postgres', 'supabase_admin', 'service_role') THEN
    RETURN NEW;
  END IF;

  IF current_user = 'authenticated' AND EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = (SELECT auth.uid())
      AND p.role = 'admin'
      AND p.status = 'approved'
  ) THEN
    RETURN NEW;
  END IF;

  NEW.role := OLD.role;
  NEW.status := OLD.status;
  RETURN NEW;
END;
$$;
