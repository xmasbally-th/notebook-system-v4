-- Keep the existing public allowlist and include the fields used by the forms.
-- Older schemas may omit the final three settings.
CREATE OR REPLACE FUNCTION public.get_public_system_config()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'max_advance_booking_days', config.max_advance_booking_days,
    'reservation_expiry_minutes', config.reservation_expiry_minutes,
    'max_reservations_per_user', config.max_reservations_per_user,
    'evaluation_cutoff_date', config.evaluation_cutoff_date,
    'welpru_notifications_enabled', config.welpru_notifications_enabled,
    'loan_limits_by_type', config.loan_limits_by_type,
    'opening_time', config.opening_time,
    'closing_time', config.closing_time,
    'break_start_time', config.break_start_time,
    'break_end_time', config.break_end_time,
    'closed_dates', config.closed_dates,
    'document_logo_url', config.document_logo_url,
    'is_loan_system_active', COALESCE((to_jsonb(config)->>'is_loan_system_active')::boolean, true),
    'is_reservation_active', COALESCE((to_jsonb(config)->>'is_reservation_active')::boolean, true),
    'closed_days', CASE WHEN jsonb_typeof(to_jsonb(config)->'closed_days') = 'array'
                        THEN to_jsonb(config)->'closed_days'
                        ELSE '[0,6]'::jsonb END
  )
  FROM public.system_config config
  ORDER BY config.id
  LIMIT 1;
$$;

REVOKE EXECUTE ON FUNCTION public.get_public_system_config() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_system_config() TO anon, authenticated, service_role;
NOTIFY pgrst, 'reload schema';
