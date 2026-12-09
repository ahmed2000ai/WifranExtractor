-- ============================================================================
-- Migration 025: WPR-007B Coordinated Consumer Contract Security & RLS Hardening
-- ============================================================================
-- Coordination Requirement: Deploy alongside Consumer App WPR-008 update so
--   consumer reads use exclusively the curated public views (v_consumer_*).
--   DO NOT apply to live Production before WPR-008 read queries cut over from
--   raw categories / supermarkets / cities / regions tables.
--
-- Design Guarantees:
--   1. Curated consumer views use owner privileges (security_invoker='false')
--      paired with security_barrier='true' so anon/authenticated read ONLY
--      approved, published, rights-cleared consumer projections without requiring
--      direct table SELECT privileges.
--   2. Direct anon/authenticated access is revoked from all internal catalog,
--      source, media, resolution, audit, and operational tables.
--   3. Authenticated user tables (profiles, saved_offers, shopping_lists,
--      shopping_list_items, watched_items) enforce strict uid ownership.
--   4. Public telemetry / issue reporting (app_events, issue_reports) allow
--      restricted INSERT only (no anonymous reads of event telemetry).
--   5. Storage bucket policies protect private 'offer-images' & 'tmp' buckets.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ----------------------------------------------------------------------------
-- 1. Enforce security_barrier='true' & explicit security_invoker='false' on all Consumer Views
-- ----------------------------------------------------------------------------
ALTER VIEW public.v_consumer_offers SET (security_barrier = true, security_invoker = false);
ALTER VIEW public.v_consumer_offer_product_associations SET (security_barrier = true, security_invoker = false);
ALTER VIEW public.v_consumer_categories SET (security_barrier = true, security_invoker = false);
ALTER VIEW public.v_consumer_supermarkets SET (security_barrier = true, security_invoker = false);
ALTER VIEW public.v_consumer_geography SET (security_barrier = true, security_invoker = false);

REVOKE ALL ON public.v_consumer_offers FROM PUBLIC;
REVOKE ALL ON public.v_consumer_offer_product_associations FROM PUBLIC;
REVOKE ALL ON public.v_consumer_categories FROM PUBLIC;
REVOKE ALL ON public.v_consumer_supermarkets FROM PUBLIC;
REVOKE ALL ON public.v_consumer_geography FROM PUBLIC;

GRANT SELECT ON public.v_consumer_offers TO anon, authenticated, service_role;
GRANT SELECT ON public.v_consumer_offer_product_associations TO anon, authenticated, service_role;
GRANT SELECT ON public.v_consumer_categories TO anon, authenticated, service_role;
GRANT SELECT ON public.v_consumer_supermarkets TO anon, authenticated, service_role;
GRANT SELECT ON public.v_consumer_geography TO anon, authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 2. Revoke Direct Table Reads on Internal & Reference Tables from anon / authenticated
-- ----------------------------------------------------------------------------
REVOKE ALL ON TABLE
  public.products,
  public.brands,
  public.brand_aliases,
  public.product_aliases,
  public.offer_sources,
  public.offers,
  public.offer_product_associations,
  public.product_images,
  public.offer_display_images,
  public.categories,
  public.supermarkets,
  public.supermarket_regions,
  public.cities,
  public.regions,
  public.units,
  public.legacy_id_crosswalk,
  public.offer_revision_snapshots,
  public.offer_status_history,
  public.audit_logs,
  public.migration_applied_repairs,
  public.publication_operations,
  public.publication_journal_mutations,
  public.publication_duplicate_skips,
  public.publication_storage_operations,
  public.wpr_resolution_batches,
  public.wpr_resolution_imports,
  public.system_runtime_state
FROM PUBLIC, anon, authenticated;

GRANT ALL ON TABLE
  public.products,
  public.brands,
  public.brand_aliases,
  public.product_aliases,
  public.offer_sources,
  public.offers,
  public.offer_product_associations,
  public.product_images,
  public.offer_display_images,
  public.categories,
  public.supermarkets,
  public.supermarket_regions,
  public.cities,
  public.regions,
  public.units,
  public.legacy_id_crosswalk,
  public.offer_revision_snapshots,
  public.offer_status_history,
  public.audit_logs,
  public.migration_applied_repairs,
  public.publication_operations,
  public.publication_journal_mutations,
  public.publication_duplicate_skips,
  public.publication_storage_operations,
  public.wpr_resolution_batches,
  public.wpr_resolution_imports,
  public.system_runtime_state
TO service_role;

DO $$
BEGIN
  IF to_regclass('public._applied_migrations') IS NOT NULL THEN
    REVOKE ALL ON TABLE public._applied_migrations FROM PUBLIC, anon, authenticated;
    GRANT ALL ON TABLE public._applied_migrations TO service_role;
  END IF;
END $$;

-- Remove overly broad USING(true) public SELECT policies on internal/raw tables
DROP POLICY IF EXISTS "Allow public read access to brands" ON public.brands;
DROP POLICY IF EXISTS "Allow public read access to categories" ON public.categories;
DROP POLICY IF EXISTS "Allow public read access to cities" ON public.cities;
DROP POLICY IF EXISTS "Allow public read access to offer_sources" ON public.offer_sources;
DROP POLICY IF EXISTS "Allow public read access to product_aliases" ON public.product_aliases;
DROP POLICY IF EXISTS "Allow public read access to products" ON public.products;
DROP POLICY IF EXISTS "Allow public read access to regions" ON public.regions;
DROP POLICY IF EXISTS "Allow public read access to supermarket_regions" ON public.supermarket_regions;
DROP POLICY IF EXISTS "Allow public read access to supermarkets" ON public.supermarkets;
DROP POLICY IF EXISTS "Allow public read access to units" ON public.units;
DROP POLICY IF EXISTS "Allow public read access to approved product images" ON public.product_images;
DROP POLICY IF EXISTS "Allow public read access to approved offer display images" ON public.offer_display_images;

-- Explicit service_role full-access policies on catalog & operational tables
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'products', 'brands', 'brand_aliases', 'product_aliases',
    'offer_sources', 'offers', 'categories', 'supermarkets',
    'supermarket_regions', 'cities', 'regions', 'units',
    'legacy_id_crosswalk', 'offer_revision_snapshots', 'offer_status_history',
    'audit_logs', 'migration_applied_repairs', 'publication_operations',
    'publication_journal_mutations', 'publication_duplicate_skips',
    'publication_storage_operations', '_applied_migrations'
  ]
  LOOP
    IF to_regclass(format('public.%I', t)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_service_role_all', t);
      EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true)', t || '_service_role_all', t);
    END IF;
  END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- 3. Tighten Telemetry & Issue Reporting RLS Boundaries
-- ----------------------------------------------------------------------------
REVOKE ALL ON TABLE public.app_events FROM PUBLIC, anon, authenticated;
GRANT INSERT ON TABLE public.app_events TO anon, authenticated;
GRANT ALL ON TABLE public.app_events TO service_role;

DROP POLICY IF EXISTS "Allow public insert app events" ON public.app_events;
DROP POLICY IF EXISTS "Allow bounded insert app events" ON public.app_events;
CREATE POLICY "Allow bounded insert app events"
  ON public.app_events
  FOR INSERT
  TO anon, authenticated
  WITH CHECK (
    (auth.role() = 'anon' AND user_id IS NULL)
    OR (auth.role() = 'authenticated' AND (user_id IS NULL OR user_id = auth.uid()))
  );

REVOKE ALL ON TABLE public.issue_reports FROM PUBLIC, anon, authenticated;
GRANT INSERT ON TABLE public.issue_reports TO anon;
GRANT SELECT, INSERT ON TABLE public.issue_reports TO authenticated;
GRANT ALL ON TABLE public.issue_reports TO service_role;

DROP POLICY IF EXISTS "Allow authenticated and anon insert restricted issue reports" ON public.issue_reports;
DROP POLICY IF EXISTS "Allow bounded insert issue reports" ON public.issue_reports;
CREATE POLICY "Allow bounded insert issue reports"
  ON public.issue_reports
  FOR INSERT
  TO anon, authenticated
  WITH CHECK (
    status = 'open'
    AND resolved_by IS NULL
    AND resolved_at IS NULL
    AND admin_notes IS NULL
    AND (
      (auth.role() = 'anon' AND user_id IS NULL)
      OR (auth.role() = 'authenticated' AND (user_id IS NULL OR user_id = auth.uid()))
    )
  );

-- ----------------------------------------------------------------------------
-- 4. Authenticated Consumer Workspace Privileges (Strictly Owner-Scoped)
-- ----------------------------------------------------------------------------
REVOKE ALL ON TABLE
  public.profiles,
  public.saved_offers,
  public.shopping_lists,
  public.shopping_list_items,
  public.watched_items
FROM PUBLIC, anon;

GRANT SELECT, UPDATE ON TABLE public.profiles TO authenticated;
GRANT SELECT, INSERT, DELETE ON TABLE public.saved_offers TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.shopping_lists TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.shopping_list_items TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.watched_items TO authenticated;

GRANT ALL ON TABLE
  public.profiles,
  public.saved_offers,
  public.shopping_lists,
  public.shopping_list_items,
  public.watched_items
TO service_role;

-- ----------------------------------------------------------------------------
-- 5. Storage Bucket Privacy Verification & Policy Hardening (Supabase Runtime Only)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    UPDATE storage.buckets SET public = false WHERE id IN ('offer-images', 'tmp') AND public IS DISTINCT FROM false;
    UPDATE storage.buckets SET public = true WHERE id IN ('product-images', 'offer-display-images') AND public IS DISTINCT FROM true;
  END IF;

  IF to_regclass('storage.objects') IS NOT NULL THEN
    BEGIN
      DROP POLICY IF EXISTS "Allow public read cleared product and display images" ON storage.objects;
      CREATE POLICY "Allow public read cleared product and display images"
        ON storage.objects
        FOR SELECT
        TO anon, authenticated
        USING (bucket_id IN ('product-images', 'offer-display-images'));

      DROP POLICY IF EXISTS "Deny public read private evidence buckets" ON storage.objects;
      DROP POLICY IF EXISTS "Service role full access storage objects" ON storage.objects;
      CREATE POLICY "Service role full access storage objects"
        ON storage.objects
        FOR ALL
        TO service_role
        USING (true)
        WITH CHECK (true);
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE NOTICE 'Skipping storage.objects policy DDL under non-owner role; verify bucket privacy and Storage API ACLs directly.';
    END;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 6. Extend check_wifran_schema_readiness with Security Checks
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.check_wifran_schema_readiness()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT jsonb_build_object(
    'schema_era', 'wpr_007b_hardened_025',
    'has_system_runtime_state', EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'system_runtime_state'),
    'reset_generation', (SELECT s.reset_generation FROM public.system_runtime_state s WHERE s.id = true LIMIT 1),
    'legacy_alias_proposals_retired', (
      NOT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'product_alias_proposals')
      AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'product_aliases')
    ),
    'has_migration_010_pub_ops', EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'publication_operations'),
    'has_migration_010_journal_mutations', EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'publication_journal_mutations'),
    'has_migration_010_duplicate_skips', EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'publication_duplicate_skips'),
    'has_migration_010_storage_ops', EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'publication_storage_operations'),
    'has_offer_product_associations', EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'offer_product_associations'),
    'has_consumer_view_v_consumer_offers', EXISTS (SELECT 1 FROM information_schema.views WHERE table_schema = 'public' AND table_name = 'v_consumer_offers'),
    'has_consumer_view_v_consumer_categories', EXISTS (SELECT 1 FROM information_schema.views WHERE table_schema = 'public' AND table_name = 'v_consumer_categories'),
    'has_consumer_view_v_consumer_offer_product_associations', EXISTS (SELECT 1 FROM information_schema.views WHERE table_schema = 'public' AND table_name = 'v_consumer_offer_product_associations'),
    'taxonomy_clean_labels', NOT EXISTS (SELECT 1 FROM public.categories WHERE taxonomy_id IS NOT NULL AND parent_id IS NOT NULL AND (name_en LIKE '%:%' OR name_ar LIKE '%:%')),
    'legacy_categories_deactivated', NOT EXISTS (SELECT 1 FROM public.categories WHERE taxonomy_id IS NULL AND is_active = true),
    'has_parent_offer_sources', (
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'source_id' AND is_nullable = 'NO')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offer_sources' AND column_name = 'source_document_id')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offer_sources' AND column_name = 'pdf_sha256')
    ),
    'has_offers_source_unique_idx', EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'offers' AND indexdef ILIKE '%UNIQUE%source_offer_id%'),
    'has_offer_sources_unique_doc_id', EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_offer_sources_source_document_id' AND conrelid = 'public.offer_sources'::regclass),
    'has_loyalty_and_geo_columns', (
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'loyalty_requirement')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offer_sources' AND column_name = 'applicable_city_ids')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'unit_price_status')
    ),
    'anon_revoked_from_internal_tables', (
      NOT has_table_privilege('anon', 'public.products', 'SELECT')
      AND NOT has_table_privilege('anon', 'public.offers', 'SELECT')
      AND NOT has_table_privilege('anon', 'public.offer_sources', 'SELECT')
      AND NOT has_table_privilege('anon', 'public.offer_product_associations', 'SELECT')
      AND NOT has_table_privilege('anon', 'public.system_runtime_state', 'SELECT')
      AND has_table_privilege('anon', 'public.v_consumer_offers', 'SELECT')
      AND has_table_privilege('anon', 'public.v_consumer_categories', 'SELECT')
    ),
    'has_option_a_plus_multibuy_col', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'retailer_checkout_multibuy_qty'),
    'has_option_a_plus_override_cols', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'override_location_scope'),
    'has_option_a_plus_brand_aliases', EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'brand_aliases'),
    'has_approved_primary_image_fk', EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_products_approved_primary_image_same_product' AND conrelid = 'public.products'::regclass),
    'has_current_quantity_fields', (
      SELECT COUNT(*) = 11 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'offers'
        AND column_name = ANY(ARRAY[
          'retailer_checkout_multibuy_qty', 'factory_bonus_paid_qty', 'factory_bonus_free_qty',
          'inner_pack_count', 'each_size_value', 'each_size_unit', 'sale_unit_type',
          'price_basis', 'is_indivisible_sale_unit', 'unit_price', 'unit_price_unit'
        ])
    ),
    'has_authoritative_pricing_fn_and_trigger', (
      EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'compute_authoritative_offer_unit_pricing')
      AND EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relname = 'offers' AND t.tgname = 'trg_validate_offer_parent_inheritance')
    ),
    'retired_product_packaging_trigger', NOT EXISTS (
      SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE c.relname = 'products' AND t.tgname = 'trg_recalculate_linked_offers_on_product_update'
    ),
    'has_option_a_plus_constraints', (
      EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_offers_checkout_multibuy_qty')
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_offers_factory_bonus_pair')
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_offers_override_scope_tuple')
    ),
    'has_consumer_contract_columns', (
      SELECT COUNT(*) = 11 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'v_consumer_offers'
        AND column_name = ANY(ARRAY[
          'source_id', 'retailer_checkout_multibuy_qty', 'factory_bonus_paid_qty', 'factory_bonus_free_qty',
          'effective_price_per_retail_unit', 'comparison_unit_price', 'comparison_denominator_qty',
          'comparison_denominator_unit', 'comparison_denominator_basis', 'approved_primary_image_id',
          'original_price_basis'
        ])
    ),
    'has_phase4_retired_legacy_duplicates', (
      NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'offers'
          AND column_name = ANY(ARRAY[
            'supermarket_id', 'city_id', 'region_id', 'location_scope',
            'offer_start_date', 'offer_end_date', 'source_document_id', 'source_pdf_sha256',
            'approved_taxonomy_id', 'association_quality', 'exact_identity_candidate',
            'source_identity_correction', 'resolution_operation_id'
          ])
      )
      AND NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'products' AND column_name IN ('default_image_url', 'brand_name')
      )
    ),
    'has_clean_taxonomy_labels', NOT EXISTS (
      SELECT 1 FROM public.categories WHERE is_active = true AND name_en LIKE '%Root:%'
    ),
    'legacy_brand_name_retired', NOT EXISTS (
      SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'products' AND column_name = 'brand_name'
    ),
    'has_single_primary_assoc_index', EXISTS (
      SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'offer_product_associations' AND indexname = 'uq_offer_product_assoc_single_primary'
    ),
    'has_positive_image_rights_policy', (
      EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_product_images_cleared_rights_basis')
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_offer_display_images_cleared_rights_basis')
    ),
    'legacy_product_default_columns_retired', (
      NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'products'
          AND column_name = ANY(ARRAY['default_pack_size_value', 'default_pack_size_unit', 'default_unit_type'])
      )
    )
  );
$$;

UPDATE public.system_runtime_state
SET schema_era = 'wpr_007b_hardened_025',
    updated_at = now()
WHERE id = true;

DO $$ BEGIN
  IF to_regclass('public._applied_migrations') IS NOT NULL THEN
    INSERT INTO public._applied_migrations (id)
    VALUES ('025_wpr007b_security_and_rls_hardening.sql')
    ON CONFLICT (id) DO NOTHING;
  END IF;
END $$;

COMMIT;
