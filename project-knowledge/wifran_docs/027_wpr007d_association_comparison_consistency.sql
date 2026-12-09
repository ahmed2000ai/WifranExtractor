-- ============================================================================
-- Migration 027: WPR-007D Association Comparison Eligibility Consistency
-- ============================================================================
-- Ensures member-level comparison_tier in v_consumer_offer_product_associations
-- NEVER overrides a more restrictive offer-level comparison_tier from
-- v_consumer_offers (e.g., assortment/multi-member offers remain
-- 'comparable_alternatives', and likely/provisional single-SKU offers never
-- escalate to 'confirmed_exact').
-- Preserves 025 security_barrier/security_invoker options and grants.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE OR REPLACE VIEW public.v_consumer_offer_product_associations AS
SELECT
  opa.id,
  opa.offer_id,
  opa.product_id,
  opa.member_order,
  opa.is_primary,
  opa.association_quality,
  opa.resolution_scope,
  opa.resolution_coverage,
  opa.exact_identity_candidate,
  opa.category_id,
  cat.taxonomy_id,
  cat.name_en AS category_name_en,
  cat.name_ar AS category_name_ar,
  p.name_en AS product_name_en,
  p.name_ar AS product_name_ar,
  p.brand_id,
  b.name_en AS brand_name_en,
  b.name_ar AS brand_name_ar,
  p.identity_type,
  p.identity_quality,
  p.each_size_value AS product_each_size_value,
  p.each_size_unit AS product_each_size_unit,
  p.inner_pack_count AS product_inner_pack_count,
  p.sale_unit_type AS product_sale_unit_type,
  p.variant_or_flavor,
  p.model_number,
  CASE
    WHEN vco.comparison_tier = 'confirmed_exact'
         AND opa.resolution_scope = 'single'
         AND opa.resolution_coverage = 'complete'
         AND opa.association_quality = 'supported'
         AND opa.exact_identity_candidate = true
         AND p.identity_quality = 'supported'
         AND COALESCE(p.is_active, true) = true
         AND COALESCE(p.verification_status, 'candidate') NOT IN ('rejected', 'disputed', 'ambiguous')
    THEN 'confirmed_exact'::text
    WHEN vco.comparison_tier IN ('confirmed_exact', 'likely_same_product')
         AND opa.resolution_scope = 'single'
         AND COALESCE(p.is_active, true) = true
         AND COALESCE(p.verification_status, 'candidate') NOT IN ('rejected', 'disputed', 'ambiguous')
    THEN 'likely_same_product'::text
    ELSE 'comparable_alternatives'::text
  END AS comparison_tier,
  opa.sub_item_ref,
  opa.sub_item_price,
  opa.sub_item_title_en,
  opa.sub_item_title_ar,
  opa.sub_item_size_value,
  opa.sub_item_size_unit,
  opa.sub_item_pack_count,
  opa.created_at,
  opa.updated_at
FROM public.offer_product_associations opa
INNER JOIN public.v_consumer_offers vco ON vco.id = opa.offer_id
INNER JOIN public.products p ON p.id = opa.product_id
LEFT JOIN public.brands b ON b.id = p.brand_id
LEFT JOIN public.categories cat ON cat.id = COALESCE(opa.category_id, p.category_id)
WHERE COALESCE(p.is_active, true) = true
  AND COALESCE(p.verification_status, 'candidate') <> 'rejected';

ALTER VIEW public.v_consumer_offer_product_associations SET (security_barrier = true, security_invoker = false);
REVOKE ALL ON public.v_consumer_offer_product_associations FROM PUBLIC;
GRANT SELECT ON public.v_consumer_offer_product_associations TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.check_wifran_schema_readiness()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT jsonb_build_object(
    'schema_era', 'wpr_007d_cutover_027',
    'has_system_runtime_state', EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'system_runtime_state'),
    'reset_generation', (SELECT s.reset_generation FROM public.system_runtime_state s WHERE s.id = true LIMIT 1),
    'legacy_alias_proposals_retired', (
      NOT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'product_alias_proposals')
      AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'product_aliases')
    ),
    'legacy_crosswalk_retired', NOT EXISTS (
      SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'legacy_id_crosswalk'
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
    'legacy_categories_deleted', NOT EXISTS (SELECT 1 FROM public.categories WHERE taxonomy_id IS NULL),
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
      AND has_table_privilege('anon', 'public.v_consumer_offer_product_associations', 'SELECT')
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
    'has_consistent_association_comparison_tier', (
      EXISTS (
        SELECT 1 FROM pg_views
        WHERE schemaname = 'public'
          AND viewname = 'v_consumer_offer_product_associations'
          AND definition LIKE '%vco.comparison_tier%'
      )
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
SET schema_era = 'wpr_007d_cutover_027',
    updated_at = now()
WHERE id = true;

DO $$ BEGIN
  IF to_regclass('public._applied_migrations') IS NOT NULL THEN
    INSERT INTO public._applied_migrations (id)
    VALUES ('027_wpr007d_association_comparison_consistency.sql')
    ON CONFLICT (id) DO NOTHING;
  END IF;
END $$;

COMMIT;
