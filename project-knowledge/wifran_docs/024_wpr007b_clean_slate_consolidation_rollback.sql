-- ============================================================================
-- Rollback for Migration 024 (WPR-007B Clean-Slate Database Consolidation)
-- Requires Migration 024 to be reversed BEFORE 025 if 025 was applied.
-- Assumes clean-slate / pre-launch rollback before production consumer cutover.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DROP VIEW IF EXISTS public.v_consumer_categories;
DROP VIEW IF EXISTS public.v_consumer_supermarkets;
DROP VIEW IF EXISTS public.v_consumer_geography;
DROP VIEW IF EXISTS public.v_consumer_offer_product_associations;
DROP FUNCTION IF EXISTS public.get_consumer_offers_for_shopping_date(date, text, text);
DROP VIEW IF EXISTS public.v_consumer_offers;

DROP TRIGGER IF EXISTS trg_record_offer_status_history ON public.offers;
DROP FUNCTION IF EXISTS public.fn_record_offer_status_history();

DROP INDEX IF EXISTS public.uq_offer_product_assoc_single_primary;

ALTER TABLE public.offer_product_associations
  ADD COLUMN IF NOT EXISTS approved_taxonomy_id text;

ALTER TABLE public.product_images
  DROP CONSTRAINT IF EXISTS chk_product_images_cleared_rights_basis;

ALTER TABLE public.offer_display_images
  DROP CONSTRAINT IF EXISTS chk_offer_display_images_cleared_rights_basis;

ALTER TABLE public.offers
  DROP CONSTRAINT IF EXISTS chk_offers_loyalty_requirement,
  DROP CONSTRAINT IF EXISTS chk_offers_verified_non_member_price_pos,
  DROP CONSTRAINT IF EXISTS chk_offers_factory_bonus_extra_pos,
  DROP CONSTRAINT IF EXISTS chk_offers_unit_price_status,
  DROP CONSTRAINT IF EXISTS chk_offers_override_location_scope,
  DROP CONSTRAINT IF EXISTS chk_offers_override_scope_tuple,
  DROP CONSTRAINT IF EXISTS chk_offers_catalog_match_status;

ALTER TABLE public.offers
  DROP COLUMN IF EXISTS loyalty_requirement,
  DROP COLUMN IF EXISTS loyalty_program_name,
  DROP COLUMN IF EXISTS verified_non_member_price,
  DROP COLUMN IF EXISTS override_applicable_city_ids,
  DROP COLUMN IF EXISTS override_applicable_branch_labels,
  DROP COLUMN IF EXISTS override_location_restriction_text,
  DROP COLUMN IF EXISTS factory_bonus_extra_value,
  DROP COLUMN IF EXISTS factory_bonus_extra_unit,
  DROP COLUMN IF EXISTS is_uniform_size_across_variants,
  DROP COLUMN IF EXISTS unit_price_status,
  DROP COLUMN IF EXISTS unit_price_suppression_reason;

ALTER TABLE public.offers
  ADD COLUMN IF NOT EXISTS association_quality text,
  ADD COLUMN IF NOT EXISTS exact_identity_candidate boolean DEFAULT false NOT NULL,
  ADD COLUMN IF NOT EXISTS resolution_operation_id uuid,
  ADD COLUMN IF NOT EXISTS source_identity_correction text,
  ADD COLUMN IF NOT EXISTS approved_taxonomy_id text;

ALTER TABLE public.offers
  ADD CONSTRAINT chk_offers_catalog_match_status
    CHECK (catalog_match_status = ANY (ARRAY['unresolved'::text, 'candidate_pending_review'::text, 'verified_linked'::text, 'excluded_ambiguous'::text, 'conflict_needs_review'::text])),
  ADD CONSTRAINT chk_offers_override_location_scope
    CHECK (override_location_scope IS NULL OR override_location_scope = ANY (ARRAY['national'::text, 'region'::text, 'city'::text])),
  ADD CONSTRAINT chk_offers_override_scope_tuple
    CHECK (
      (override_location_scope IS NULL AND override_region_id IS NULL AND override_city_id IS NULL)
      OR (override_location_scope = 'national' AND override_region_id IS NULL AND override_city_id IS NULL)
      OR (override_location_scope = 'region' AND override_region_id IS NOT NULL AND override_city_id IS NULL)
      OR (override_location_scope = 'city' AND override_city_id IS NOT NULL)
    );

ALTER TABLE public.offer_sources
  DROP CONSTRAINT IF EXISTS chk_offer_sources_default_loyalty_req,
  DROP CONSTRAINT IF EXISTS chk_offer_sources_location_scope_confidence,
  DROP CONSTRAINT IF EXISTS chk_offer_sources_location_scope,
  DROP CONSTRAINT IF EXISTS chk_offer_sources_location_tuple;

ALTER TABLE public.offer_sources
  DROP COLUMN IF EXISTS default_loyalty_requirement,
  DROP COLUMN IF EXISTS default_loyalty_program_name,
  DROP COLUMN IF EXISTS location_scope_confidence,
  DROP COLUMN IF EXISTS applicable_city_ids,
  DROP COLUMN IF EXISTS applicable_branch_labels,
  DROP COLUMN IF EXISTS location_restriction_text;

ALTER TABLE public.offer_sources
  ADD CONSTRAINT chk_offer_sources_location_scope
    CHECK (location_scope = ANY (ARRAY['national'::text, 'region'::text, 'city'::text])),
  ADD CONSTRAINT chk_offer_sources_location_tuple
    CHECK (
      location_scope IS NULL
      OR (location_scope = 'national' AND city_id IS NULL AND region_id IS NULL)
      OR (location_scope = 'region' AND region_id IS NOT NULL AND city_id IS NULL)
      OR (location_scope = 'city' AND city_id IS NOT NULL)
    );

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS brand_name text;

ALTER TABLE public.units
  DROP CONSTRAINT IF EXISTS chk_units_unit_kind,
  DROP COLUMN IF EXISTS unit_kind,
  DROP COLUMN IF EXISTS is_pricing_denominator;

UPDATE public.categories
SET is_active = true, updated_at = now()
WHERE taxonomy_id IS NULL;

DROP TABLE IF EXISTS public.system_runtime_state;

DO $$
BEGIN
  IF to_regclass('public._applied_migrations') IS NOT NULL THEN
    DELETE FROM public._applied_migrations
    WHERE id = '024_wpr007b_clean_slate_consolidation.sql';
  END IF;
END $$;

COMMIT;
