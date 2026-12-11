-- Match the settings UI and the public booking policy defaults on clean installs.
ALTER TABLE public.system_config
    ADD COLUMN IF NOT EXISTS is_loan_system_active boolean NOT NULL DEFAULT true,
    ADD COLUMN IF NOT EXISTS is_reservation_active boolean NOT NULL DEFAULT true,
    ADD COLUMN IF NOT EXISTS closed_days jsonb DEFAULT '[0,6]'::jsonb;

NOTIFY pgrst, 'reload schema';
