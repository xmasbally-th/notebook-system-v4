-- Run on the named source or restored fixture described in docs/restore-drill.md.
\set ON_ERROR_STOP on
SET plpgsql.check_asserts = on;
BEGIN READ ONLY;

DO $$
DECLARE
    fixture_equipment_id CONSTANT uuid := 'dd510000-0000-4000-8000-000000000001';
    fixture_reservation_id CONSTANT uuid := 'dd520000-0000-4000-8000-000000000001';
    fixture_special_id CONSTANT uuid := 'dd530000-0000-4000-8000-000000000001';
    borrower_email CONSTANT text := 'restore-borrower@example.test';
    admin_email CONSTANT text := 'restore-admin@example.test';
    fixture_borrower_id uuid;
    fixture_admin_id uuid;
    linked_loan_id uuid;
BEGIN
    SELECT id INTO STRICT fixture_borrower_id FROM auth.users WHERE email = borrower_email;
    SELECT id INTO STRICT fixture_admin_id FROM auth.users WHERE email = admin_email;
    ASSERT (
        SELECT count(*) = 3
        FROM auth.users u
        JOIN auth.identities i ON i.user_id = u.id AND i.provider = 'email'
        JOIN public.profiles p ON p.id = u.id AND p.status = 'approved'
        WHERE u.email IN (borrower_email, admin_email, 'restore-staff@example.test')
          AND length(u.encrypted_password) > 0
          AND i.identity_data ->> 'email' = u.email
          AND p.role::text = CASE u.email WHEN admin_email THEN 'admin'
                                    WHEN 'restore-staff@example.test' THEN 'staff' ELSE 'user' END
    ), 'Three password identities and their approved profile roles must be restored';

    ASSERT (
        SELECT e.equipment_number = 'RESTORE-IMAGE-1' AND e.status = 'borrowed'
          AND jsonb_array_length(e.images) = 1
          AND e.images ->> 0 LIKE '%/storage/v1/object/public/equipment-images/equipment/restore-drill.png'
        FROM public.equipment e WHERE e.id = fixture_equipment_id
    ), 'Expected equipment state and image reference';

    SELECT r.loan_id INTO STRICT linked_loan_id FROM public.reservations r
    WHERE r.id = fixture_reservation_id AND r.user_id = fixture_borrower_id AND r.equipment_id = fixture_equipment_id
      AND r.status = 'completed';
    ASSERT linked_loan_id IS NOT NULL AND (
        SELECT l.user_id = fixture_borrower_id AND l.equipment_id = fixture_equipment_id AND l.status = 'approved'
        FROM public."loanRequests" l WHERE l.id = linked_loan_id
    ), 'Completed reservation must link to the same borrower and approved loan for the equipment';
    ASSERT (SELECT count(*) = 1 FROM public."loanRequests" l WHERE l.equipment_id = fixture_equipment_id),
           'Expected exactly one ordinary loan for the restored equipment';

    ASSERT (
        SELECT s.status = 'returned' AND s.borrower_id = fixture_borrower_id AND s.created_by = fixture_admin_id
          AND s.returned_by = fixture_admin_id AND s.quantity = 1
        FROM public.special_loan_requests s WHERE s.id = fixture_special_id
    ), 'Returned special-loan history and actor/borrower references must survive';

    ASSERT (
        SELECT count(*) = 1
        FROM public.notification_events n JOIN public.notification_deliveries d ON d.event_id = n.id
        WHERE n.target_id = fixture_reservation_id AND n.event_key = 'reservation_converted' AND n.source = 'staff'
          AND d.channel = 'discord' AND d.attempts = 0 AND d.completed_at IS NULL AND d.dead_at IS NULL
    ), 'Restored notification must retain its parent event and pending delivery state';
    ASSERT (
        SELECT count(*) = 1
        FROM storage.objects o JOIN storage.buckets b ON b.id = o.bucket_id
        WHERE b.id = 'equipment-images' AND b.public AND o.name = 'equipment/restore-drill.png'
    ), 'The recreated storage object must exist in the intended public bucket';
END;
$$;

ROLLBACK;
SELECT 'PASS restore fixture identities, equipment, booking links, special history, outbox, and Storage metadata' AS verification;
