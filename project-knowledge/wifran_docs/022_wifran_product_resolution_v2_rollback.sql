-- ============================================================================
-- Rollback 022: Safely revert additive Migration 022 changes
-- ============================================================================

BEGIN;

DROP TABLE IF EXISTS public.wpr_resolution_imports;
DROP TABLE IF EXISTS public.wpr_resolution_batches;

ALTER TABLE public.offers
  DROP CONSTRAINT IF EXISTS chk_offers_resolution_coverage,
  DROP CONSTRAINT IF EXISTS chk_offers_resolution_scope,
  DROP CONSTRAINT IF EXISTS chk_offers_association_quality,
  DROP COLUMN IF EXISTS approved_taxonomy_id,
  DROP COLUMN IF EXISTS source_identity_correction,
  DROP COLUMN IF EXISTS resolution_operation_id,
  DROP COLUMN IF EXISTS resolution_batch_id,
  DROP COLUMN IF EXISTS exact_identity_candidate,
  DROP COLUMN IF EXISTS resolution_coverage,
  DROP COLUMN IF EXISTS resolution_scope,
  DROP COLUMN IF EXISTS association_quality;

ALTER TABLE public.products
  DROP CONSTRAINT IF EXISTS chk_products_packaging_type,
  DROP CONSTRAINT IF EXISTS chk_products_identity_quality,
  DROP CONSTRAINT IF EXISTS chk_products_identity_type,
  DROP COLUMN IF EXISTS resolution_batch_id,
  DROP COLUMN IF EXISTS resolution_source,
  DROP COLUMN IF EXISTS packaging_type,
  DROP COLUMN IF EXISTS package_form,
  DROP COLUMN IF EXISTS model_number,
  DROP COLUMN IF EXISTS identity_quality,
  DROP COLUMN IF EXISTS identity_type;

-- Remove seeded taxonomy v1.0 rows ONLY if unreferenced by offers/products
DELETE FROM public.categories c
WHERE c.taxonomy_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.offers o WHERE o.category_id = c.id)
  AND NOT EXISTS (SELECT 1 FROM public.products p WHERE p.category_id = c.id);

DROP INDEX IF EXISTS uq_categories_taxonomy_id;
ALTER TABLE public.categories
  DROP COLUMN IF EXISTS taxonomy_version,
  DROP COLUMN IF EXISTS taxonomy_id;

DO $$ BEGIN
  IF to_regclass('public._applied_migrations') IS NOT NULL THEN
    DELETE FROM public._applied_migrations
    WHERE id IN ('022_wifran_product_resolution_v2.sql', '022_wifran_product_resolution_v2');
  END IF;
END $$;

COMMIT;
