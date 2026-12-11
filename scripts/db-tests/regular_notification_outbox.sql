\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;
BEGIN;

DO $$
BEGIN
  ASSERT to_regclass('public.notification_events') IS NOT NULL, 'A committed pickup must have a durable notification event';
  ASSERT to_regclass('public.notification_deliveries') IS NOT NULL, 'Channel jobs must be isolated for retries';
  ASSERT NOT has_table_privilege('anon', 'public.notification_deliveries', 'SELECT');
  ASSERT NOT has_table_privilege('authenticated', 'public.notification_events', 'SELECT');
  ASSERT NOT has_schema_privilege('authenticated', 'notification_internal', 'USAGE');
  ASSERT NOT EXISTS (SELECT 1 FROM public.notification_deliveries WHERE completed_at IS NULL AND dead_at IS NULL),
    'Run this fixture only with an empty local delivery queue';
  ASSERT NOT has_function_privilege('authenticated', 'public.claim_notification_deliveries(integer)', 'EXECUTE');
END;
$$;

INSERT INTO auth.users (id, email) VALUES
  ('12000000-0000-4000-8000-000000000001', 'outbox-staff@example.invalid'),
  ('12000000-0000-4000-8000-000000000002', 'outbox-borrower@example.invalid');
UPDATE public.profiles SET role = 'staff', status = 'approved'
WHERE id = '12000000-0000-4000-8000-000000000001';
UPDATE public.profiles SET status = 'approved', user_id = 'outbox-fixture-recipient'
WHERE id = '12000000-0000-4000-8000-000000000002';

\ir fixtures/verify_fixture_borrower_types.sql
SELECT pg_temp.verify_fixture_borrower_types(ARRAY['12000000-0000-4000-8000-000000000002']::uuid[]);

INSERT INTO public.equipment (id, equipment_number, name) VALUES
  ('22000000-0000-4000-8000-000000000001', 'OUTBOX-1', 'Outbox test equipment'),
  ('22000000-0000-4000-8000-000000000002', 'OUTBOX-2', 'Legacy test equipment');
INSERT INTO public.reservations (id, user_id, equipment_id, status, start_date, end_date, return_time)
VALUES ('32000000-0000-4000-8000-000000000001', '12000000-0000-4000-8000-000000000002',
  '22000000-0000-4000-8000-000000000001', 'ready', now()+interval '2 days', now()+interval '3 days', '17:00');

INSERT INTO public.reservations (id, user_id, equipment_id, status, start_date, end_date, return_time)
VALUES ('32000000-0000-4000-8000-000000000002', '12000000-0000-4000-8000-000000000002',
  '22000000-0000-4000-8000-000000000002', 'ready', now()+interval '2 days', now()+interval '3 days', '17:00');

ALTER TABLE public.system_config ADD COLUMN IF NOT EXISTS admin_welpru_ids jsonb;
UPDATE public.system_config SET welpru_notifications_enabled = true,
  admin_welpru_ids = '["outbox-admin-one","outbox-admin-one","outbox-admin-two"]',
  notification_settings = '{"reservation_converted":{"discord":true,"welpru":true,"admin_welpru":true},"loan_returned":{"discord":false,"welpru":false}}'
WHERE id = 1;

-- A delivery write failure must roll back pickup, audit and in-app changes too.
ALTER TABLE public.notification_deliveries ADD CONSTRAINT outbox_test_reject
CHECK (recipient <> 'outbox-fixture-recipient');
DO $$
BEGIN
  BEGIN
    PERFORM public.pickup_reservation_atomic('32000000-0000-4000-8000-000000000001', '12000000-0000-4000-8000-000000000001', 'staff');
    RAISE EXCEPTION 'The forced outbox failure should propagate';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
  ASSERT (SELECT status = 'ready' AND loan_id IS NULL FROM public.reservations WHERE id = '32000000-0000-4000-8000-000000000001');
  ASSERT NOT EXISTS (SELECT 1 FROM public.notification_events WHERE target_id = '32000000-0000-4000-8000-000000000001');
  ASSERT NOT EXISTS (SELECT 1 FROM public.staff_activity_log WHERE target_id = '32000000-0000-4000-8000-000000000001');
END;
$$;
ALTER TABLE public.notification_deliveries DROP CONSTRAINT outbox_test_reject;

SET LOCAL ROLE service_role;
DO $$
DECLARE
  staff CONSTANT uuid := '12000000-0000-4000-8000-000000000001';
  equipment CONSTANT uuid := '22000000-0000-4000-8000-000000000001';
  reservation CONSTANT uuid := '32000000-0000-4000-8000-000000000001';
  pickup record;
  retry record;
  event uuid;
  failed record;
  delivered record;
  released record;
BEGIN
  SELECT * INTO STRICT pickup FROM public.pickup_reservation_atomic(reservation, staff, 'staff');
  SELECT * INTO STRICT retry FROM public.pickup_reservation_atomic(reservation, staff, 'staff');
  ASSERT pickup.applied AND NOT retry.applied AND pickup.loan_id = retry.loan_id;
  SELECT id INTO STRICT event FROM public.notification_events WHERE target_id = reservation;
  ASSERT (SELECT count(*) = 4 FROM public.notification_deliveries WHERE event_id = event),
    'Discord, borrower and two distinct admins get separate jobs';
  ASSERT (SELECT count(*) = 1 FROM public.staff_activity_log WHERE target_id = reservation::text AND action_type = 'convert_to_loan');

  SELECT * INTO STRICT failed FROM public.claim_notification_deliveries(1);
  SELECT * INTO STRICT delivered FROM public.claim_notification_deliveries(1);
  ASSERT failed.id <> delivered.id AND failed.attempts = 1;
  ASSERT NOT public.finish_notification_delivery(failed.id, gen_random_uuid(), true), 'Only the current lease may acknowledge';
  ASSERT public.finish_notification_delivery(failed.id, failed.lease_token, false);
  ASSERT public.finish_notification_delivery(delivered.id, delivered.lease_token, true);
  ASSERT (SELECT available_at > clock_timestamp() AND completed_at IS NULL FROM public.notification_deliveries WHERE id = failed.id),
    'Only the failed channel backs off';
  UPDATE public.notification_deliveries SET available_at = clock_timestamp() - interval '1 second' WHERE id = failed.id;
  SELECT * INTO STRICT released FROM public.claim_notification_deliveries(1);
  ASSERT released.id = failed.id AND released.attempts = 2 AND released.lease_token <> failed.lease_token;
  ASSERT NOT public.finish_notification_delivery(failed.id, failed.lease_token, true);
  UPDATE public.notification_deliveries SET lease_until = clock_timestamp() - interval '1 second' WHERE id = released.id;
  SELECT * INTO STRICT released FROM public.claim_notification_deliveries(1);
  ASSERT released.id = failed.id AND released.attempts = 3, 'Expired worker lease is reclaimable';
  UPDATE public.notification_deliveries SET attempts = 6 WHERE id = released.id;
  ASSERT public.finish_notification_delivery(released.id, released.lease_token, false);
  ASSERT (SELECT dead_at IS NOT NULL FROM public.notification_deliveries WHERE id = failed.id), 'Retries eventually stop';
  ASSERT (SELECT completed_at IS NOT NULL AND attempts = 1 FROM public.notification_deliveries WHERE id = delivered.id);

  SELECT * INTO STRICT retry FROM public.return_loan_atomic(pickup.loan_id, equipment, 'good', NULL, staff, 'admin');
  ASSERT retry.applied;
  SELECT * INTO STRICT retry FROM public.return_loan_atomic(pickup.loan_id, equipment, 'damaged', NULL, staff, 'staff');
  ASSERT NOT retry.applied AND retry.return_condition = 'good';
  SELECT id INTO STRICT event FROM public.notification_events WHERE target_id = pickup.loan_id AND source = 'admin';
  ASSERT NOT EXISTS (SELECT 1 FROM public.notification_deliveries WHERE event_id = event),
    'An event survives even when external preferences disable all delivery';
  ASSERT (SELECT count(*) = 1 FROM public.staff_activity_log WHERE target_id = pickup.loan_id::text AND action_type = 'mark_returned');
  -- During a rolling deployment, old app code still owns its own side effects.
  SELECT * INTO STRICT pickup FROM public.pickup_reservation_atomic('32000000-0000-4000-8000-000000000002', staff);
  SELECT * INTO STRICT retry FROM public.return_loan_atomic(
    pickup.loan_id, '22000000-0000-4000-8000-000000000002', 'good', NULL, staff
  );
  ASSERT pickup.applied AND retry.applied, 'Legacy calls retain their transition behavior';
  ASSERT NOT EXISTS (
     SELECT 1 FROM public.notification_events WHERE target_id IN ('32000000-0000-4000-8000-000000000002', pickup.loan_id)
  ), 'Legacy calls must not also enqueue events';
  ASSERT NOT EXISTS (
     SELECT 1 FROM public.staff_activity_log WHERE target_id IN ('32000000-0000-4000-8000-000000000002', pickup.loan_id::text)
  ), 'Legacy calls must not also log activity';
END;
$$;
RESET ROLE;
ROLLBACK;
\echo Notification outbox assertions passed.
