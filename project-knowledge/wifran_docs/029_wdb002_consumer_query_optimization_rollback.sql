-- Complete Rollback for Migration 029: Restores exact Migration 028 views, functions, indexes, grants & readiness
BEGIN;

-- 1. Drop Migration 029 RPCs and helper functions
DROP FUNCTION IF EXISTS public.get_consumer_category_counts(date, text, text, text, text);
DROP FUNCTION IF EXISTS public.search_consumer_offers(date, text, text, text, text, boolean, text, bigint, bigint[], boolean, text, text, integer, integer);
DROP FUNCTION IF EXISTS public.get_offer_display_image_target(uuid);
DROP FUNCTION IF EXISTS public.normalize_consumer_search_text(text);

-- 2. Restore exact Migration 028 v_consumer_offers (remove LATERAL approved_primary_image_id short-circuit)
DO $$
DECLARE
  v_def text;
  v_restored text;
BEGIN
  SELECT pg_get_viewdef('public.v_consumer_offers'::regclass, true) INTO v_def;
  IF v_def IS NULL THEN
    RAISE EXCEPTION 'WDB002_ROLLBACK_029_ABORTED: public.v_consumer_offers not found.';
  END IF;
  v_restored := regexp_replace(
    v_def,
    '\(o\.p_approved_primary_image_id IS NOT NULL\)\s+AND\s+\(pi\.product_id',
    '(pi.product_id',
    'g'
  );
  IF v_restored = v_def AND position('(o.p_approved_primary_image_id IS NOT NULL) AND (pi.product_id' in v_def) > 0 THEN
    RAISE EXCEPTION 'WDB002_ROLLBACK_029_ABORTED: Failed to restore v_consumer_offers product_images LATERAL guard.';
  END IF;
  IF v_restored <> v_def THEN
    EXECUTE 'CREATE OR REPLACE VIEW public.v_consumer_offers AS ' || v_restored;
  END IF;
END $$;

-- 3. Restore exact Migration 028 v_consumer_offer_product_associations (including created_at, updated_at & vco join)
DROP VIEW IF EXISTS public.v_consumer_offer_product_associations;
CREATE VIEW public.v_consumer_offer_product_associations AS
SELECT
  opa.id,
  opa.offer_id,
  opa.product_id,
  opa.member_order,
  opa.is_primary,
  opa.association_quality,
  vco.resolution_scope,
  vco.resolution_coverage,
  opa.exact_identity_candidate,
  p.category_id,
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
    WHEN vco.comparison_tier = 'confirmed_exact'::text
      AND vco.resolution_scope = 'single'::text
      AND vco.resolution_coverage = 'complete'::text
      AND opa.association_quality = 'supported'::text
      AND opa.exact_identity_candidate = true
      AND p.identity_quality = 'supported'::text
      AND COALESCE(p.is_active, true) = true
      AND COALESCE(p.moderation_status, 'clear'::text) = 'clear'::text
    THEN 'confirmed_exact'::text
    WHEN vco.comparison_tier = ANY (ARRAY['confirmed_exact'::text, 'likely_same_product'::text])
      AND vco.resolution_scope = 'single'::text
      AND COALESCE(p.is_active, true) = true
      AND COALESCE(p.moderation_status, 'clear'::text) = 'clear'::text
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
JOIN public.v_consumer_offers vco ON vco.id = opa.offer_id
JOIN public.products p ON p.id = opa.product_id
LEFT JOIN public.brands b ON b.id = p.brand_id
LEFT JOIN public.categories cat ON cat.id = p.category_id
WHERE COALESCE(p.is_active, true) = true
  AND COALESCE(p.moderation_status, 'clear'::text) <> 'rejected'::text;

GRANT SELECT ON public.v_consumer_offer_product_associations TO anon, authenticated, service_role;

-- 4. Restore Migration 028 check_wifran_schema_readiness()
DO $$
DECLARE
  v_def text;
  v_restored text;
BEGIN
  SELECT pg_get_functiondef('public.check_wifran_schema_readiness()'::regprocedure) INTO v_def;
  IF v_def IS NULL THEN
    RAISE EXCEPTION 'WDB002_ROLLBACK_029_ABORTED: public.check_wifran_schema_readiness() not found.';
  END IF;
  v_restored := replace(
    v_def,
    'AND EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = ''public'' AND p.proname = ''search_consumer_offers'')',
    'AND EXISTS (SELECT 1 FROM pg_views WHERE schemaname = ''public'' AND viewname = ''v_consumer_offer_product_associations'' AND definition LIKE ''%vco.comparison_tier%'')'
  );
  IF v_restored = v_def AND position('vco.comparison_tier' in v_def) = 0 THEN
    RAISE EXCEPTION 'WDB002_ROLLBACK_029_ABORTED: Failed to restore check_wifran_schema_readiness().';
  END IF;
  IF v_restored <> v_def THEN
    EXECUTE v_restored;
  END IF;
END $$;

-- 5. Drop Migration 029 indexes and recreate the 4 removed Migration 028 indexes
DROP INDEX IF EXISTS public.idx_offer_product_assoc_offer_primary;
DROP INDEX IF EXISTS public.idx_offers_published_source_price;
DROP INDEX IF EXISTS public.idx_offer_sources_dates_scope;

CREATE INDEX IF NOT EXISTS idx_offers_offer_source_id ON public.offers USING btree (source_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_offer_display_images_active ON public.offer_display_images USING btree (offer_id) WHERE (approval_status = 'approved'::text);
CREATE INDEX IF NOT EXISTS idx_offer_sources_source_doc_id ON public.offer_sources USING btree (source_document_id);
CREATE INDEX IF NOT EXISTS idx_products_canonical_key ON public.products USING btree (canonical_product_key);

-- 6. Remove 029 from _applied_migrations if present
DO $$
BEGIN
  IF to_regclass('public._applied_migrations') IS NOT NULL THEN
    DELETE FROM public._applied_migrations WHERE id = '029_wdb002_consumer_query_optimization.sql';
  END IF;
END $$;

COMMIT;
