BEGIN;

-- Pin how pg_policies renders auth.role() even if auth is on the caller's path.
SET LOCAL search_path = pg_catalog;

-- Storage serves existing public URLs without a SELECT policy. Listing,
-- uploading, replacing and deleting objects follow the equipment admin role.
-- Abort on a reused policy name rather than dropping access for another bucket.
DO $$
DECLARE
    legacy record;
BEGIN
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'storage.objects'::regclass) THEN
        RAISE EXCEPTION 'Storage object RLS must be enabled';
    END IF;

    FOR legacy IN
        SELECT policyname, qual, with_check FROM pg_policies
        WHERE schemaname = 'storage' AND tablename = 'objects'
          AND policyname IN (
              'Public read access for equipment images', 'Allow public read',
              'Allow uploads to equipment images', 'Allow authenticated upload',
              'Allow update equipment images', 'Allow delete from equipment images'
          )
    LOOP
        IF EXISTS (
            SELECT FROM unnest(ARRAY[legacy.qual, legacy.with_check]) AS p(expr)
            WHERE expr NOT IN (
                $policy$(bucket_id = 'equipment-images'::text)$policy$,
                $policy$((bucket_id = 'equipment-images'::text) AND (auth.role() = 'authenticated'::text))$policy$
            )
        ) OR coalesce(legacy.qual, legacy.with_check) IS NULL THEN
            RAISE EXCEPTION 'Review changed Storage policy % before continuing', legacy.policyname;
        END IF;
        EXECUTE format('DROP POLICY %I ON storage.objects', legacy.policyname);
    END LOOP;
END;
$$;

CREATE POLICY equipment_images_approved_admin ON storage.objects
    FOR ALL TO authenticated
    USING (bucket_id = 'equipment-images' AND (SELECT public.get_my_role()) = 'admin')
    WITH CHECK (bucket_id = 'equipment-images' AND (SELECT public.get_my_role()) = 'admin');

COMMIT;
