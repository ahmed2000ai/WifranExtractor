-- ============================================================================
-- Rollback for Migration 027 (WPR-007D Association Comparison Consistency)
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
    WHEN opa.resolution_scope = 'single'
         AND opa.resolution_coverage = 'complete'
         AND opa.association_quality = 'supported'
         AND opa.exact_identity_candidate = true
         AND p.identity_quality = 'supported'
         AND COALESCE(p.is_active, true) = true
         AND COALESCE(p.verification_status, 'candidate') NOT IN ('rejected', 'disputed', 'ambiguous')
    THEN 'confirmed_exact'::text
    ELSE 'likely_same_product'::text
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

UPDATE public.system_runtime_state
SET schema_era = 'wpr_007b_hardened_025',
    updated_at = now()
WHERE id = true;

DO $$
BEGIN
  IF to_regclass('public._applied_migrations') IS NOT NULL THEN
    DELETE FROM public._applied_migrations
    WHERE id = '027_wpr007d_association_comparison_consistency.sql';
  END IF;
END $$;

COMMIT;
