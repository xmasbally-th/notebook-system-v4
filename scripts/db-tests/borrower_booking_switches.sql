BEGIN;

UPDATE public.system_config
SET is_loan_system_active = false,
    is_reservation_active = false,
    closed_days = '[2,4]'::jsonb
WHERE id = 1;

SET LOCAL ROLE authenticated;
DO $$
DECLARE
    settings jsonb := public.get_public_system_config();
BEGIN
    ASSERT settings -> 'is_loan_system_active' = 'false'::jsonb, 'Borrower sees the persisted loan switch';
    ASSERT settings -> 'is_reservation_active' = 'false'::jsonb, 'Borrower sees the persisted reservation switch';
    ASSERT settings -> 'closed_days' = '[2,4]'::jsonb, 'Borrower sees the persisted closed weekdays';
END;
$$;

ROLLBACK;
