-- ============================================================================
-- Migration 024: WPR-007B Clean-Slate Database Consolidation & Commercial Alignment
-- ============================================================================
-- Precondition: Production transactional tables (products, offers, brands,
--   offer_product_associations, product_images, offer_display_images,
--   offer_sources, publication_*, wpr_resolution_*) were cleanly reset by owner
--   prior to WPR-007B, while reference tables & products_id_seq remain intact.
--
-- Scope:
--   1. Create public.system_runtime_state (reset_generation / catalog_epoch_id)
--      so local stale Extractor sessions, caches, and WPR exports are reliably
--      invalidated across database resets.
--   2. Normalize Taxonomy v1.0 child labels in public.categories (strip "Root:"
--      prefixes from all 154 child rows) and deactivate the 13 legacy
--      categories pending WPR-008 consumer cutover.
--   3. Eliminate harmful/redundant trigger trg_recalculate_linked_offers_on_product_update
--      and genuinely redundant columns (products.brand_name, duplicate WPR
--      mirror columns on offers, offer_product_associations.approved_taxonomy_id).
--   4. Add authoritative columns for:
--      - Loyalty eligibility (required | not_required | unknown + program + non-member price)
--      - Multi-city / selected-branches geographic scope & scope confidence
--      - Additive heterogeneous bonus content & uniform-size variant flag
--      - Explicit unit_price_status & unit_price_suppression_reason
--   5. Enforce consumer image rights CHECK & trigger rules barring leaflet crops.
--   6. Replace normalize_measurement_unit_code & 17-arg
--      compute_authoritative_offer_unit_pricing for 100% TS/SQL commercial parity.
--   7. Replace consumer views cleanly for WPR-008 (v_consumer_categories,
--      v_consumer_supermarkets, v_consumer_geography, v_consumer_offers,
--      v_consumer_offer_product_associations) & update check_wifran_schema_readiness().
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Clean-database precondition: WPR-007B consolidation is authorized only on a reset catalog/offer baseline
DO $$
DECLARE
  v_products bigint;
  v_offers bigint;
  v_brands bigint;
  v_assocs bigint;
  v_sources bigint;
BEGIN
  SELECT COUNT(*) INTO v_products FROM public.products;
  SELECT COUNT(*) INTO v_offers FROM public.offers;
  SELECT COUNT(*) INTO v_brands FROM public.brands;
  SELECT COUNT(*) INTO v_assocs FROM public.offer_product_associations;
  SELECT COUNT(*) INTO v_sources FROM public.offer_sources;
  IF v_products > 0 OR v_offers > 0 OR v_brands > 0 OR v_assocs > 0 OR v_sources > 0 THEN
    RAISE EXCEPTION 'WPR-007B clean-slate migration 024 requires an empty catalog/offer baseline (products=%, offers=%, brands=%, offer_product_associations=%, offer_sources=%). Execute clean-slate reset before applying 024.',
      v_products, v_offers, v_brands, v_assocs, v_sources;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 1. Operational Reset-Generation State (Stale Session Invalidation)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.system_runtime_state (
  id boolean PRIMARY KEY DEFAULT true CHECK (id = true),
  reset_generation integer NOT NULL DEFAULT 1 CHECK (reset_generation >= 1),
  catalog_epoch_id uuid NOT NULL DEFAULT gen_random_uuid(),
  schema_era text NOT NULL DEFAULT 'wpr_007b_consolidated_024',
  last_reset_at timestamptz NOT NULL DEFAULT now(),
  reset_reason text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.system_runtime_state (id, reset_generation, schema_era, last_reset_at, reset_reason)
VALUES (
  true,
  2,
  'wpr_007b_consolidated_024',
  now(),
  'WPR-007B clean-slate Production data reset and database consolidation baseline'
)
ON CONFLICT (id) DO UPDATE SET
  reset_generation = GREATEST(public.system_runtime_state.reset_generation, 2),
  schema_era = 'wpr_007b_consolidated_024',
  updated_at = now();

ALTER TABLE public.system_runtime_state ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS system_runtime_state_service_only ON public.system_runtime_state;
CREATE POLICY system_runtime_state_service_only
  ON public.system_runtime_state
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON TABLE public.system_runtime_state FROM anon, authenticated;
GRANT ALL ON TABLE public.system_runtime_state TO service_role;

-- ----------------------------------------------------------------------------
-- 2. Authoritative Product Taxonomy v1.0 Label Cleanup & Legacy Deactivation
-- ----------------------------------------------------------------------------
-- Clean embedded "Root:" department prefixes from all 154 Taxonomy v1.0 leaf rows
-- while preserving parent_id hierarchy, taxonomy_id, and deterministic UUIDs.
UPDATE public.categories
SET
  name_en = btrim(regexp_replace(name_en, '^[^:]+:\s*', '')),
  name_ar = btrim(regexp_replace(name_ar, '^[^:]+:\s*', '')),
  updated_at = now()
WHERE taxonomy_id IS NOT NULL
  AND parent_id IS NOT NULL
  AND (name_en LIKE '%:%' OR name_ar LIKE '%:%');

-- Deactivate the 13 legacy non-Taxonomy rows immediately (dropped in post-WPR-008 cleanup 026)
UPDATE public.categories
SET
  is_active = false,
  updated_at = now()
WHERE taxonomy_id IS NULL
  AND is_active IS DISTINCT FROM false;

-- ----------------------------------------------------------------------------
-- 3. Drop Views/RPC Temporarily While Dropping Duplicate Columns cleanly
-- ----------------------------------------------------------------------------
DROP VIEW IF EXISTS public.v_consumer_offer_product_associations;
DROP FUNCTION IF EXISTS public.get_consumer_offers_for_shopping_date(date, text, text);
DROP VIEW IF EXISTS public.v_consumer_offers;

-- ----------------------------------------------------------------------------
-- 4. Units Table Metadata & Packaging/Measurement Normalization
-- ----------------------------------------------------------------------------
ALTER TABLE public.units
  ADD COLUMN IF NOT EXISTS unit_kind text NOT NULL DEFAULT 'count',
  ADD COLUMN IF NOT EXISTS is_pricing_denominator boolean NOT NULL DEFAULT true;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_units_unit_kind') THEN
    ALTER TABLE public.units
      ADD CONSTRAINT chk_units_unit_kind
      CHECK (unit_kind IN ('mass', 'volume', 'count', 'container'));
  END IF;
END $$;

UPDATE public.units SET unit_kind = 'mass', is_pricing_denominator = true WHERE code IN ('kg', 'g');
UPDATE public.units SET unit_kind = 'volume', is_pricing_denominator = true WHERE code IN ('liter', 'ml');
UPDATE public.units SET unit_kind = 'count', is_pricing_denominator = true WHERE code IN ('piece', 'egg', 'roll', 'sheet', 'wash', 'capsule', 'diaper');
UPDATE public.units SET unit_kind = 'container', is_pricing_denominator = false WHERE code = 'pack';

CREATE OR REPLACE FUNCTION public.normalize_measurement_unit_code(p_raw text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE LOWER(btrim(COALESCE(p_raw, '')))
    WHEN '' THEN NULL
    WHEN 'kg' THEN 'kg'
    WHEN 'kilogram' THEN 'kg'
    WHEN 'kilograms' THEN 'kg'
    WHEN 'kilo' THEN 'kg'
    WHEN 'كجم' THEN 'kg'
    WHEN 'كيلو' THEN 'kg'
    WHEN 'كيلوجرام' THEN 'kg'
    WHEN 'كيلوغرام' THEN 'kg'
    WHEN 'g' THEN 'g'
    WHEN 'gm' THEN 'g'
    WHEN 'gms' THEN 'g'
    WHEN 'grm' THEN 'g'
    WHEN 'gram' THEN 'g'
    WHEN 'grams' THEN 'g'
    WHEN 'غ' THEN 'g'
    WHEN 'غم' THEN 'g'
    WHEN 'جم' THEN 'g'
    WHEN 'جرام' THEN 'g'
    WHEN 'غرام' THEN 'g'
    WHEN 'l' THEN 'liter'
    WHEN 'lt' THEN 'liter'
    WHEN 'ltr' THEN 'liter'
    WHEN 'liter' THEN 'liter'
    WHEN 'litre' THEN 'liter'
    WHEN 'liters' THEN 'liter'
    WHEN 'litres' THEN 'liter'
    WHEN 'لتر' THEN 'liter'
    WHEN 'ليتر' THEN 'liter'
    WHEN 'ml' THEN 'ml'
    WHEN 'mls' THEN 'ml'
    WHEN 'milliliter' THEN 'ml'
    WHEN 'millilitre' THEN 'ml'
    WHEN 'milliliters' THEN 'ml'
    WHEN 'millilitres' THEN 'ml'
    WHEN 'مل' THEN 'ml'
    WHEN 'ملل' THEN 'ml'
    WHEN 'مليلتر' THEN 'ml'
    WHEN 'pc' THEN 'piece'
    WHEN 'pcs' THEN 'piece'
    WHEN 'piece' THEN 'piece'
    WHEN 'pieces' THEN 'piece'
    WHEN 'each' THEN 'piece'
    WHEN 'item' THEN 'piece'
    WHEN 'حبة' THEN 'piece'
    WHEN 'حبات' THEN 'piece'
    WHEN 'قطعة' THEN 'piece'
    WHEN 'قطع' THEN 'piece'
    WHEN 'pack' THEN 'pack'
    WHEN 'packs' THEN 'pack'
    WHEN 'pk' THEN 'pack'
    WHEN 'عبوة' THEN 'pack'
    WHEN 'باكيت' THEN 'pack'
    WHEN 'box' THEN 'box'
    WHEN 'boxes' THEN 'box'
    WHEN 'carton' THEN 'box'
    WHEN 'cartons' THEN 'box'
    WHEN 'كرتون' THEN 'box'
    WHEN 'علبة' THEN 'box'
    WHEN 'tray' THEN 'tray'
    WHEN 'trays' THEN 'tray'
    WHEN 'طبق' THEN 'tray'
    WHEN 'diaper' THEN 'diaper'
    WHEN 'diapers' THEN 'diaper'
    WHEN 'حفاضة' THEN 'diaper'
    WHEN 'wash' THEN 'wash'
    WHEN 'washes' THEN 'wash'
    WHEN 'غسلة' THEN 'wash'
    WHEN 'capsule' THEN 'capsule'
    WHEN 'capsules' THEN 'capsule'
    WHEN 'كبسولة' THEN 'capsule'
    WHEN 'egg' THEN 'egg'
    WHEN 'eggs' THEN 'egg'
    WHEN 'بيضة' THEN 'egg'
    WHEN 'sheet' THEN 'sheet'
    WHEN 'sheets' THEN 'sheet'
    WHEN 'ورقة' THEN 'sheet'
    WHEN 'منديل' THEN 'sheet'
    WHEN 'roll' THEN 'roll'
    WHEN 'rolls' THEN 'roll'
    WHEN 'رول' THEN 'roll'
    WHEN 'لفة' THEN 'roll'
    WHEN 'bottle' THEN 'piece'
    WHEN 'bottles' THEN 'piece'
    WHEN 'can' THEN 'piece'
    WHEN 'cans' THEN 'piece'
    WHEN 'jar' THEN 'piece'
    WHEN 'jars' THEN 'piece'
    ELSE LOWER(btrim(p_raw))
  END;
$$;

-- ----------------------------------------------------------------------------
-- 5. Products & Trigger Consolidation (Keep Identity Separate from Offer Promo Quantities)
-- ----------------------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_recalculate_linked_offers_on_product_update ON public.products;
DROP FUNCTION IF EXISTS public.fn_propagate_product_packaging_to_offers();

-- Remove genuinely redundant products.brand_name (authoritative brand lives in public.brands via brand_id)
ALTER TABLE public.products
  DROP COLUMN IF EXISTS brand_name;

-- ----------------------------------------------------------------------------
-- 6. Offer Sources: Loyalty Defaults & Geographic Multi-Location Support
-- ----------------------------------------------------------------------------
ALTER TABLE public.offer_sources
  ADD COLUMN IF NOT EXISTS default_loyalty_requirement text NOT NULL DEFAULT 'unknown'::text,
  ADD COLUMN IF NOT EXISTS default_loyalty_program_name text,
  ADD COLUMN IF NOT EXISTS location_scope_confidence text NOT NULL DEFAULT 'assumed'::text,
  ADD COLUMN IF NOT EXISTS applicable_city_ids text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS applicable_branch_labels text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS location_restriction_text text;

ALTER TABLE public.offer_sources
  DROP CONSTRAINT IF EXISTS chk_offer_sources_default_loyalty_req,
  DROP CONSTRAINT IF EXISTS chk_offer_sources_location_scope_confidence,
  DROP CONSTRAINT IF EXISTS chk_offer_sources_location_scope,
  DROP CONSTRAINT IF EXISTS chk_offer_sources_location_tuple;

ALTER TABLE public.offer_sources
  ADD CONSTRAINT chk_offer_sources_default_loyalty_req
    CHECK (default_loyalty_requirement IN ('required', 'not_required', 'unknown')),
  ADD CONSTRAINT chk_offer_sources_location_scope_confidence
    CHECK (location_scope_confidence IN ('explicit', 'assumed')),
  ADD CONSTRAINT chk_offer_sources_location_scope
    CHECK (location_scope IN ('national', 'region', 'city', 'multi_city', 'selected_branches')),
  ADD CONSTRAINT chk_offer_sources_location_tuple
    CHECK (
      location_scope IS NULL
      OR (location_scope = 'national' AND city_id IS NULL AND region_id IS NULL AND cardinality(applicable_city_ids) = 0 AND cardinality(applicable_branch_labels) = 0)
      OR (location_scope = 'region' AND region_id IS NOT NULL AND city_id IS NULL)
      OR (location_scope = 'city' AND city_id IS NOT NULL)
      OR (location_scope = 'multi_city' AND cardinality(applicable_city_ids) >= 2)
      OR (location_scope = 'selected_branches' AND (cardinality(applicable_branch_labels) >= 1 OR NULLIF(btrim(COALESCE(location_restriction_text, '')), '') IS NOT NULL))
    );

-- ----------------------------------------------------------------------------
-- 7. Offers: Drop Redundant WPR Mirrors, Add Loyalty/Geo/Additive-Bonus/Pricing Status
-- ----------------------------------------------------------------------------
ALTER TABLE public.offers
  DROP COLUMN IF EXISTS approved_taxonomy_id,
  DROP COLUMN IF EXISTS association_quality,
  DROP COLUMN IF EXISTS exact_identity_candidate,
  DROP COLUMN IF EXISTS source_identity_correction,
  DROP COLUMN IF EXISTS resolution_operation_id;

ALTER TABLE public.offers
  ADD COLUMN IF NOT EXISTS loyalty_requirement text NOT NULL DEFAULT 'unknown'::text,
  ADD COLUMN IF NOT EXISTS loyalty_program_name text,
  ADD COLUMN IF NOT EXISTS verified_non_member_price numeric(10,2),
  ADD COLUMN IF NOT EXISTS override_applicable_city_ids text[],
  ADD COLUMN IF NOT EXISTS override_applicable_branch_labels text[],
  ADD COLUMN IF NOT EXISTS override_location_restriction_text text,
  ADD COLUMN IF NOT EXISTS factory_bonus_extra_value numeric(12,4),
  ADD COLUMN IF NOT EXISTS factory_bonus_extra_unit text,
  ADD COLUMN IF NOT EXISTS is_uniform_size_across_variants boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS unit_price_status text NOT NULL DEFAULT 'suppressed'::text,
  ADD COLUMN IF NOT EXISTS unit_price_suppression_reason text;

ALTER TABLE public.offers
  DROP CONSTRAINT IF EXISTS chk_offers_loyalty_requirement,
  DROP CONSTRAINT IF EXISTS chk_offers_verified_non_member_price_pos,
  DROP CONSTRAINT IF EXISTS chk_offers_factory_bonus_extra_pos,
  DROP CONSTRAINT IF EXISTS chk_offers_unit_price_status,
  DROP CONSTRAINT IF EXISTS chk_offers_catalog_match_status,
  DROP CONSTRAINT IF EXISTS chk_offers_override_location_scope,
  DROP CONSTRAINT IF EXISTS chk_offers_override_scope_tuple;

ALTER TABLE public.offers
  ADD CONSTRAINT chk_offers_loyalty_requirement
    CHECK (loyalty_requirement IN ('required', 'not_required', 'unknown')),
  ADD CONSTRAINT chk_offers_verified_non_member_price_pos
    CHECK (verified_non_member_price IS NULL OR verified_non_member_price > 0),
  ADD CONSTRAINT chk_offers_factory_bonus_extra_pos
    CHECK (factory_bonus_extra_value IS NULL OR factory_bonus_extra_value > 0),
  ADD CONSTRAINT chk_offers_unit_price_status
    CHECK (unit_price_status IN ('computed', 'suppressed')),
  ADD CONSTRAINT chk_offers_catalog_match_status
    CHECK (catalog_match_status IN (
      'unresolved',
      'candidate_pending_review',
      'verified_linked',
      'assortment_linked',
      'non_item',
      'excluded_ambiguous',
      'conflict_needs_review'
    )),
  ADD CONSTRAINT chk_offers_override_location_scope
    CHECK (override_location_scope IS NULL OR override_location_scope IN ('national', 'region', 'city', 'multi_city', 'selected_branches')),
  ADD CONSTRAINT chk_offers_override_scope_tuple
    CHECK (
      (override_location_scope IS NULL AND override_region_id IS NULL AND override_city_id IS NULL AND override_applicable_city_ids IS NULL AND override_applicable_branch_labels IS NULL AND override_location_restriction_text IS NULL)
      OR (override_location_scope = 'national' AND override_region_id IS NULL AND override_city_id IS NULL AND COALESCE(cardinality(override_applicable_city_ids), 0) = 0 AND COALESCE(cardinality(override_applicable_branch_labels), 0) = 0)
      OR (override_location_scope = 'region' AND override_region_id IS NOT NULL AND override_city_id IS NULL AND COALESCE(cardinality(override_applicable_city_ids), 0) = 0 AND COALESCE(cardinality(override_applicable_branch_labels), 0) = 0)
      OR (override_location_scope = 'city' AND override_city_id IS NOT NULL AND COALESCE(cardinality(override_applicable_city_ids), 0) = 0 AND COALESCE(cardinality(override_applicable_branch_labels), 0) = 0)
      OR (override_location_scope = 'multi_city' AND override_region_id IS NULL AND override_city_id IS NULL AND COALESCE(cardinality(override_applicable_city_ids), 0) >= 2 AND COALESCE(cardinality(override_applicable_branch_labels), 0) = 0)
      OR (override_location_scope = 'selected_branches' AND override_region_id IS NULL AND override_city_id IS NULL AND (COALESCE(cardinality(override_applicable_branch_labels), 0) >= 1 OR NULLIF(btrim(COALESCE(override_location_restriction_text, '')), '') IS NOT NULL))
    );

-- Normalize assortment_status legacy alias 'single_item' -> 'single_sku' if defaulted
ALTER TABLE public.offers
  ALTER COLUMN assortment_status SET DEFAULT 'unknown_composition'::text;

-- Wire status audit trigger so offer_status_history records status transitions
CREATE OR REPLACE FUNCTION public.fn_record_offer_status_history()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  IF TG_OP = 'INSERT' OR (NEW.status IS DISTINCT FROM OLD.status) THEN
    INSERT INTO public.offer_status_history (offer_id, old_status, new_status, changed_by, reason)
    VALUES (
      NEW.id,
      CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.status END,
      NEW.status,
      auth.uid(),
      CASE WHEN TG_OP = 'INSERT' THEN 'offer_created' ELSE 'offer_status_changed' END
    );
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_record_offer_status_history ON public.offers;
CREATE TRIGGER trg_record_offer_status_history
  AFTER INSERT OR UPDATE OF status ON public.offers
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_record_offer_status_history();

-- ----------------------------------------------------------------------------
-- 8. Authoritative Offer-to-Product Relationship Table (offer_product_associations)
-- ----------------------------------------------------------------------------
ALTER TABLE public.offer_product_associations
  DROP COLUMN IF EXISTS approved_taxonomy_id;

CREATE UNIQUE INDEX IF NOT EXISTS uq_offer_product_assoc_single_primary
  ON public.offer_product_associations (offer_id)
  WHERE is_primary = true;

-- ----------------------------------------------------------------------------
-- 9. Consumer Image Rights Policy Enforcement (No Leaflet Crops Allowed)
-- ----------------------------------------------------------------------------
ALTER TABLE public.product_images
  DROP CONSTRAINT IF EXISTS chk_product_images_cleared_rights_basis;

ALTER TABLE public.product_images
  ADD CONSTRAINT chk_product_images_cleared_rights_basis
    CHECK (
      approval_status <> 'approved'
      OR (
        storage_bucket = 'product-images'
        AND rights_basis = ANY(ARRAY[
          'operator_manual_verified',
          'operator_replaced_image',
          'existing_verified_catalog_image',
          'staged_product_image_reuse',
          'manufacturer_official',
          'brand_official',
          'licensed_stock',
          'retailer_cleared',
          'csv_enrichment_verified'
        ]::text[])
      )
    );

ALTER TABLE public.offer_display_images
  DROP CONSTRAINT IF EXISTS chk_offer_display_images_cleared_rights_basis;

ALTER TABLE public.offer_display_images
  ADD CONSTRAINT chk_offer_display_images_cleared_rights_basis
    CHECK (
      approval_status <> 'approved'
      OR (
        storage_bucket = 'offer-display-images'
        AND rights_basis = ANY(ARRAY[
          'operator_manual_verified',
          'operator_replaced_image',
          'licensed_stock',
          'generated_illustration',
          'generic_library',
          'operator_verified_display_image',
          'retailer_cleared',
          'csv_enrichment_verified'
        ]::text[])
      )
    );

CREATE OR REPLACE FUNCTION public.fn_validate_product_primary_image()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_img record;
BEGIN
  IF NEW.approved_primary_image_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT id, product_id, approval_status, rights_basis, storage_bucket
    INTO v_img
  FROM public.product_images
  WHERE id = NEW.approved_primary_image_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'approved_primary_image_id (%) does not exist in public.product_images.', NEW.approved_primary_image_id;
  END IF;

  IF v_img.product_id <> NEW.id THEN
    RAISE EXCEPTION 'approved_primary_image_id (%) belongs to product %, not product %.', NEW.approved_primary_image_id, v_img.product_id, NEW.id;
  END IF;

  IF v_img.approval_status <> 'approved' THEN
    RAISE EXCEPTION 'approved_primary_image_id (%) must have approval_status = ''approved'', got ''%''.', NEW.approved_primary_image_id, v_img.approval_status;
  END IF;

  IF NOT (COALESCE(v_img.rights_basis, '') = ANY(ARRAY[
    'operator_manual_verified',
    'operator_replaced_image',
    'existing_verified_catalog_image',
    'staged_product_image_reuse',
    'manufacturer_official',
    'brand_official',
    'licensed_stock',
    'retailer_cleared',
    'csv_enrichment_verified'
  ]::text[])) OR v_img.storage_bucket <> 'product-images' THEN
    RAISE EXCEPTION 'CONSUMER_IMAGE_POLICY_VIOLATION: Non-eligible or uncleared image cannot serve as products.approved_primary_image_id (rights_basis=%).', v_img.rights_basis;
  END IF;

  RETURN NEW;
END;
$$;

-- ----------------------------------------------------------------------------
-- 10. Authoritative 17-Arg Commercial Unit Pricing Function & Offer Trigger
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.compute_authoritative_offer_unit_pricing(
  numeric, text, text, integer, numeric, text, numeric, text, boolean, text, integer, integer, integer, text
);

CREATE OR REPLACE FUNCTION public.compute_authoritative_offer_unit_pricing(
  p_offer_price numeric,
  p_price_basis text,
  p_sale_unit_type text,
  p_inner_pack_count integer,
  p_each_size_value numeric,
  p_each_size_unit text,
  p_total_content_value numeric,
  p_total_content_unit text,
  p_is_indivisible_sale_unit boolean,
  p_assortment_status text,
  p_retailer_checkout_multibuy_qty integer,
  p_factory_bonus_paid_qty integer,
  p_factory_bonus_free_qty integer,
  p_factory_bonus_extra_value numeric,
  p_factory_bonus_extra_unit text,
  p_is_uniform_size_across_variants boolean,
  p_item_domain text
)
RETURNS TABLE(
  unit_price numeric,
  unit_price_unit text,
  effective_price_per_retail_unit numeric,
  comparison_unit_price numeric,
  comparison_denominator_qty integer,
  comparison_denominator_unit text,
  comparison_denominator_basis text,
  is_price_suppressed boolean,
  suppression_reason text
)
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_domain text := LOWER(btrim(COALESCE(p_item_domain, 'unknown')));
  v_basis text := LOWER(btrim(COALESCE(p_price_basis, '')));
  v_sale text := public.normalize_measurement_unit_code(p_sale_unit_type);
  v_each_unit_raw text := public.normalize_measurement_unit_code(p_each_size_unit);
  v_total_unit_raw text := public.normalize_measurement_unit_code(p_total_content_unit);
  v_extra_unit_raw text := public.normalize_measurement_unit_code(p_factory_bonus_extra_unit);
  v_each_unit text := CASE WHEN v_each_unit_raw = 'egg' THEN 'piece' ELSE v_each_unit_raw END;
  v_total_unit text := CASE WHEN v_total_unit_raw = 'egg' THEN 'piece' ELSE v_total_unit_raw END;
  v_extra_unit text := CASE WHEN v_extra_unit_raw = 'egg' THEN 'piece' ELSE v_extra_unit_raw END;
  v_assort text := LOWER(btrim(COALESCE(p_assortment_status, '')));
  v_uniform_assort boolean := COALESCE(p_is_uniform_size_across_variants, false);
  v_is_loose boolean := false;
  v_multibuy integer := 1;
  v_resolved_pack integer := NULL;
  v_eff_content_units numeric := 1;
  v_eff_retail numeric(12,4) := NULL;
  v_each_dim text := NULL;
  v_each_base numeric := NULL;
  v_total_dim text := NULL;
  v_total_base numeric := NULL;
  v_extra_dim text := NULL;
  v_extra_base numeric := 0;
  v_expected_total numeric := NULL;
  v_bonus_total numeric := NULL;
  v_diff numeric := NULL;
  v_bonus_diff numeric := NULL;
  v_base_unit text := NULL;
  v_divisor numeric := 1;
  v_total_measure numeric := NULL;
  v_per_base numeric(12,4) := NULL;
  v_is_single_pack_dup boolean := false;
  v_supported_sale_units text[] := ARRAY['kg','g','liter','ml','piece','pack','box','tray','diaper','wash','capsule','egg','sheet','roll'];
  v_supported_measure_units text[] := ARRAY['kg','g','liter','ml','piece','pack','box','diaper','wash','capsule','sheet','roll'];
  v_discrete_units text[] := ARRAY['piece','pack','box','diaper','wash','capsule','sheet','roll'];
  v_eligible_bases text[] := ARRAY['each','per_item','per_pack','per_package','buy_n','multi_buy_checkout','per_kg','per_liter','factory_packaged_bonus'];
BEGIN
  -- 1. Permanent Grocery-Only Commercial Unit Pricing Policy
  IF v_domain <> 'grocery' THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'NON_GROCERY_OR_UNKNOWN_DOMAIN'::text;
    RETURN;
  END IF;

  IF p_offer_price IS NULL OR p_offer_price <= 0 THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'NON_POSITIVE_PRICE'::text;
    RETURN;
  END IF;

  -- 2. Assortment guard: allow normalized unit price only if uniform size across variants is explicitly established
  IF v_assort IN ('ambiguous_alternatives', 'unsplit_assortment', 'indicated_with_conflict')
     OR (v_assort IN ('multiple_variants', 'assortment_indicated') AND NOT v_uniform_assort)
  THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'UNRESOLVED_ASSORTMENT'::text;
    RETURN;
  END IF;

  IF v_basis = '' OR v_basis = 'unknown' THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'UNKNOWN_PRICE_BASIS'::text;
    RETURN;
  END IF;

  IF v_basis = 'buy_x_get_y_checkout' THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'AMBIGUOUS_BXGY_CHECKOUT'::text;
    RETURN;
  END IF;

  IF NOT (v_basis = ANY(v_eligible_bases)) THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'UNSUPPORTED_PRICE_BASIS'::text;
    RETURN;
  END IF;

  IF (p_factory_bonus_paid_qty IS NOT NULL AND (p_factory_bonus_free_qty IS NULL OR p_factory_bonus_paid_qty <= 0 OR p_factory_bonus_free_qty <= 0))
     OR (p_factory_bonus_free_qty IS NOT NULL AND p_factory_bonus_paid_qty IS NULL)
  THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'INVALID_FACTORY_BONUS'::text;
    RETURN;
  END IF;

  IF p_factory_bonus_extra_value IS NOT NULL AND (p_factory_bonus_extra_value <= 0 OR v_extra_unit IS NULL) THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'INVALID_ADDITIVE_BONUS_SPEC'::text;
    RETURN;
  END IF;

  IF p_retailer_checkout_multibuy_qty IS NOT NULL AND p_retailer_checkout_multibuy_qty < 2 THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'INVALID_CHECKOUT_MULTIBUY_QTY'::text;
    RETURN;
  END IF;

  IF v_basis IN ('buy_n', 'multi_buy_checkout') AND (p_retailer_checkout_multibuy_qty IS NULL OR p_retailer_checkout_multibuy_qty < 2) THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'MISSING_CHECKOUT_MULTIBUY_QTY'::text;
    RETURN;
  END IF;

  IF v_sale = 'unknown' THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'UNKNOWN_SALE_UNIT'::text;
    RETURN;
  END IF;

  IF (v_sale IS NOT NULL AND NOT (v_sale = ANY(v_supported_sale_units)))
     OR (v_each_unit IS NOT NULL AND NOT (v_each_unit = ANY(v_supported_measure_units)))
     OR (v_total_unit IS NOT NULL AND NOT (v_total_unit = ANY(v_supported_measure_units)))
     OR (v_extra_unit IS NOT NULL AND NOT (v_extra_unit = ANY(v_supported_measure_units)))
  THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'UNSUPPORTED_UNIT'::text;
    RETURN;
  END IF;

  IF p_inner_pack_count IS NOT NULL AND p_inner_pack_count <= 0 THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'NON_POSITIVE_PACK_COUNT'::text;
    RETURN;
  END IF;

  IF p_each_size_value IS NOT NULL AND p_each_size_value <= 0 THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'NON_POSITIVE_SIZE_VALUE'::text;
    RETURN;
  END IF;

  IF p_total_content_value IS NOT NULL AND p_total_content_value <= 0 THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'NON_POSITIVE_TOTAL_VALUE'::text;
    RETURN;
  END IF;

  IF p_is_indivisible_sale_unit IS TRUE AND (v_basis IN ('per_kg', 'per_liter') OR v_sale IN ('kg', 'liter')) THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'CONFLICTING_INDIVISIBLE_AND_LOOSE_BASIS'::text;
    RETURN;
  END IF;

  v_is_loose := (v_sale IN ('kg', 'liter') OR v_basis IN ('per_kg', 'per_liter') OR (p_is_indivisible_sale_unit IS FALSE AND v_each_unit IN ('kg', 'liter')));
  v_multibuy := CASE WHEN COALESCE(p_retailer_checkout_multibuy_qty, 0) >= 2 THEN p_retailer_checkout_multibuy_qty ELSE 1 END;

  -- 3. Loose weight/volume commodity path
  IF v_is_loose THEN
    IF (p_inner_pack_count IS NOT NULL AND p_inner_pack_count > 1)
       OR v_multibuy > 1
       OR p_factory_bonus_paid_qty IS NOT NULL
       OR p_factory_bonus_free_qty IS NOT NULL
       OR p_factory_bonus_extra_value IS NOT NULL
    THEN
      RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'CONFLICTING_LOOSE_COMMODITY_QUANTITIES'::text;
      RETURN;
    END IF;

    v_base_unit := CASE
      WHEN v_basis = 'per_liter' OR v_sale = 'liter' OR (v_basis <> 'per_kg' AND v_each_unit = 'liter') THEN 'liter'
      ELSE 'kg'
    END;

    IF (v_basis = 'per_kg' AND (v_sale IN ('liter', 'pack') OR v_each_unit IN ('liter', 'ml') OR v_total_unit IN ('liter', 'ml')))
       OR (v_basis = 'per_liter' AND (v_sale IN ('kg', 'pack') OR v_each_unit IN ('kg', 'g') OR v_total_unit IN ('kg', 'g')))
    THEN
      RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'CONFLICTING_LOOSE_DIMENSION'::text;
      RETURN;
    END IF;

    v_divisor := 1;
    IF v_basis NOT IN ('per_kg', 'per_liter') THEN
      IF p_each_size_value IS NOT NULL AND p_each_size_value > 0 AND v_each_unit IS NOT NULL THEN
        IF v_base_unit = 'kg' AND v_each_unit IN ('kg', 'g') THEN
          v_divisor := CASE WHEN v_each_unit = 'g' THEN p_each_size_value / 1000.0 ELSE p_each_size_value END;
        ELSIF v_base_unit = 'liter' AND v_each_unit IN ('liter', 'ml') THEN
          v_divisor := CASE WHEN v_each_unit = 'ml' THEN p_each_size_value / 1000.0 ELSE p_each_size_value END;
        ELSE
          RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'CONFLICTING_LOOSE_UNIT'::text;
          RETURN;
        END IF;
      ELSIF v_sale NOT IN ('kg', 'liter') THEN
        RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'MISSING_LOOSE_MEASUREMENT'::text;
        RETURN;
      END IF;
    END IF;

    v_per_base := ROUND(p_offer_price / v_divisor, 4);
    RETURN QUERY SELECT
      v_per_base, v_base_unit, NULL::numeric(12,4), v_per_base, 1, v_base_unit,
      CASE WHEN v_base_unit = 'liter' THEN 'loose_volume_liter'::text ELSE 'loose_weight_kg'::text END,
      false, NULL::text;
    RETURN;
  END IF;

  -- 4. Packaged / indivisible / container path ('piece', 'pack', 'box', 'tray')
  IF (v_sale = 'pack' OR v_basis = 'per_pack') AND p_inner_pack_count IS NULL THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'MISSING_PACK_COUNT_ON_PACK'::text;
    RETURN;
  END IF;

  IF p_inner_pack_count IS NOT NULL THEN
    v_resolved_pack := p_inner_pack_count;
  ELSIF v_sale IN ('piece', 'box', 'tray')
    AND p_is_indivisible_sale_unit IS NOT FALSE
    AND v_basis IN ('each', 'per_item', 'per_package', 'buy_n', 'multi_buy_checkout', 'factory_packaged_bonus')
    AND p_each_size_value IS NOT NULL AND p_each_size_value > 0
    AND v_each_unit IS NOT NULL
  THEN
    v_resolved_pack := 1;
  ELSE
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'UNKNOWN_PACK_COUNT'::text;
    RETURN;
  END IF;

  -- Prevent double multiplication on discrete count units (e.g. each=30 & pack=30 -> never /900!)
  IF p_each_size_value IS NOT NULL
     AND p_each_size_value > 1
     AND (v_each_unit = ANY(v_discrete_units))
     AND v_resolved_pack > 1
     AND p_each_size_value = v_resolved_pack
  THEN
    IF p_total_content_value IS NOT NULL AND v_total_unit = v_each_unit AND ABS(p_total_content_value - p_each_size_value) <= 0.01 THEN
      v_is_single_pack_dup := true;
    ELSE
      RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'AMBIGUOUS_DUPLICATE_DISCRETE_COUNT'::text;
      RETURN;
    END IF;
  END IF;

  -- 5. Resolve heterogeneous additive bonus base measurement (e.g. +500ml on 2x1.5L)
  IF p_factory_bonus_extra_value IS NOT NULL AND v_extra_unit IS NOT NULL THEN
    IF v_extra_unit IN ('kg', 'g') THEN v_extra_dim := 'mass'; v_extra_base := CASE v_extra_unit WHEN 'kg' THEN p_factory_bonus_extra_value * 1000.0 ELSE p_factory_bonus_extra_value END;
    ELSIF v_extra_unit IN ('liter', 'ml') THEN v_extra_dim := 'volume'; v_extra_base := CASE v_extra_unit WHEN 'liter' THEN p_factory_bonus_extra_value * 1000.0 ELSE p_factory_bonus_extra_value END;
    ELSE v_extra_dim := v_extra_unit; v_extra_base := p_factory_bonus_extra_value;
    END IF;
  END IF;

  -- 6. Total content consistency guard
  IF p_each_size_value IS NOT NULL AND v_each_unit IS NOT NULL AND p_total_content_value IS NOT NULL AND v_total_unit IS NOT NULL THEN
    IF v_each_unit IN ('kg', 'g') THEN v_each_dim := 'mass'; v_each_base := CASE v_each_unit WHEN 'kg' THEN p_each_size_value * 1000.0 ELSE p_each_size_value END;
    ELSIF v_each_unit IN ('liter', 'ml') THEN v_each_dim := 'volume'; v_each_base := CASE v_each_unit WHEN 'liter' THEN p_each_size_value * 1000.0 ELSE p_each_size_value END;
    END IF;
    IF v_total_unit IN ('kg', 'g') THEN v_total_dim := 'mass'; v_total_base := CASE v_total_unit WHEN 'kg' THEN p_total_content_value * 1000.0 ELSE p_total_content_value END;
    ELSIF v_total_unit IN ('liter', 'ml') THEN v_total_dim := 'volume'; v_total_base := CASE v_total_unit WHEN 'liter' THEN p_total_content_value * 1000.0 ELSE p_total_content_value END;
    END IF;

    IF v_each_dim IS NOT NULL AND v_total_dim IS NOT NULL THEN
      IF v_each_dim <> v_total_dim OR (v_extra_dim IS NOT NULL AND v_extra_dim <> v_each_dim) THEN
        RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'CONFLICTING_MEASUREMENT_DIMENSIONS'::text;
        RETURN;
      END IF;
      v_expected_total := v_each_base * v_resolved_pack;
      IF v_extra_base > 0 THEN
        v_bonus_total := (v_each_base * COALESCE(p_factory_bonus_paid_qty, v_resolved_pack)) + v_extra_base;
      ELSIF p_factory_bonus_paid_qty IS NOT NULL THEN
        v_bonus_total := v_each_base * (p_factory_bonus_paid_qty + p_factory_bonus_free_qty);
      ELSE
        v_bonus_total := v_expected_total;
      END IF;
      v_diff := ABS(v_total_base - v_expected_total) / GREATEST(v_total_base, v_expected_total);
      v_bonus_diff := ABS(v_total_base - v_bonus_total) / GREATEST(v_total_base, v_bonus_total);
      IF v_diff > 0.05 AND v_bonus_diff > 0.05 THEN
        RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'CONFLICTING_PACK_VS_TOTAL_MEASUREMENTS'::text;
        RETURN;
      END IF;
    ELSIF v_each_unit <> v_total_unit THEN
      RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'CONFLICTING_COUNT_UNITS'::text;
      RETURN;
    ELSIF NOT v_is_single_pack_dup THEN
      v_expected_total := p_each_size_value * v_resolved_pack;
      IF v_extra_base > 0 AND v_extra_unit = v_each_unit THEN
        v_bonus_total := (p_each_size_value * COALESCE(p_factory_bonus_paid_qty, v_resolved_pack)) + v_extra_base;
      ELSIF p_factory_bonus_paid_qty IS NOT NULL THEN
        v_bonus_total := p_each_size_value * (p_factory_bonus_paid_qty + p_factory_bonus_free_qty);
      ELSE
        v_bonus_total := v_expected_total;
      END IF;
      v_diff := ABS(p_total_content_value - v_expected_total) / GREATEST(p_total_content_value, v_expected_total);
      v_bonus_diff := ABS(p_total_content_value - v_bonus_total) / GREATEST(p_total_content_value, v_bonus_total);
      IF v_diff > 0.05 AND v_bonus_diff > 0.05 THEN
        RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'CONFLICTING_PACK_VS_TOTAL_COUNTS'::text;
        RETURN;
      END IF;
    END IF;
  END IF;

  -- 7. Compute denominator & unit price cleanly without double-multiplication
  v_eff_retail := ROUND(p_offer_price / v_multibuy::numeric, 4);
  v_eff_content_units := CASE WHEN v_is_single_pack_dup THEN 1::numeric ELSE v_resolved_pack::numeric END;
  IF v_extra_base = 0 AND p_factory_bonus_paid_qty IS NOT NULL AND p_factory_bonus_free_qty IS NOT NULL THEN
    IF p_inner_pack_count IS NULL OR p_inner_pack_count = p_factory_bonus_paid_qty THEN
      v_eff_content_units := (p_factory_bonus_paid_qty + p_factory_bonus_free_qty)::numeric;
    END IF;
  END IF;

  IF p_each_size_value IS NOT NULL AND p_each_size_value > 0 AND v_each_unit IN ('kg', 'g') THEN
    v_total_measure := (
      ((CASE v_each_unit WHEN 'kg' THEN p_each_size_value ELSE p_each_size_value / 1000.0 END) * v_eff_content_units)
      + (CASE WHEN v_extra_dim = 'mass' THEN v_extra_base / 1000.0 ELSE 0 END)
    ) * v_multibuy::numeric;
    IF v_total_measure > 0 THEN
      v_per_base := ROUND(p_offer_price / v_total_measure, 4);
      RETURN QUERY SELECT v_per_base, 'kg'::text, v_eff_retail, ROUND(v_per_base / 10.0, 4)::numeric(12,4), 100, 'g'::text, 'packaged_weight_100g'::text, false, NULL::text;
      RETURN;
    END IF;
  ELSIF p_each_size_value IS NOT NULL AND p_each_size_value > 0 AND v_each_unit IN ('liter', 'ml') THEN
    v_total_measure := (
      ((CASE v_each_unit WHEN 'liter' THEN p_each_size_value ELSE p_each_size_value / 1000.0 END) * v_eff_content_units)
      + (CASE WHEN v_extra_dim = 'volume' THEN v_extra_base / 1000.0 ELSE 0 END)
    ) * v_multibuy::numeric;
    IF v_total_measure > 0 THEN
      v_per_base := ROUND(p_offer_price / v_total_measure, 4);
      RETURN QUERY SELECT v_per_base, 'liter'::text, v_eff_retail, ROUND(v_per_base / 10.0, 4)::numeric(12,4), 100, 'ml'::text, 'packaged_volume_100ml'::text, false, NULL::text;
      RETURN;
    END IF;
  ELSIF p_each_size_value IS NOT NULL AND p_each_size_value > 0 AND (v_each_unit = ANY(v_discrete_units)) AND p_each_size_value = TRUNC(p_each_size_value) THEN
    v_total_measure := ((p_each_size_value * v_eff_content_units) + (CASE WHEN v_extra_unit = v_each_unit THEN v_extra_base ELSE 0 END)) * v_multibuy::numeric;
    IF v_total_measure > 1 OR v_each_unit <> 'piece' THEN
      v_per_base := ROUND(p_offer_price / v_total_measure, 4);
      RETURN QUERY SELECT v_per_base, v_each_unit, v_eff_retail, v_per_base, 1, v_each_unit, 'discrete_count_unit'::text, false, NULL::text;
      RETURN;
    END IF;
  END IF;

  RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, v_eff_retail, NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'MISSING_ESSENTIAL_MEASUREMENT'::text;
END;
$$;

-- Update offer BEFORE INSERT/UPDATE validation & unit pricing trigger
CREATE OR REPLACE FUNCTION public.fn_validate_offer_parent_inheritance()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_src record;
  v_eff_start date;
  v_eff_end date;
  v_ap record;
BEGIN
  IF NEW.override_location_scope = 'regional' THEN
    NEW.override_location_scope := 'region';
  END IF;

  IF NEW.override_location_scope = 'city' AND NEW.override_city_id IS NOT NULL THEN
    SELECT c.region_id INTO NEW.override_region_id FROM public.cities c WHERE c.id = NEW.override_city_id;
  END IF;

  SELECT id, supermarket_id, offer_start_date, offer_end_date
    INTO v_src
  FROM public.offer_sources
  WHERE id = NEW.source_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Parent offer_sources row % not found.', NEW.source_id;
  END IF;

  IF NEW.override_start_date IS NOT NULL AND v_src.offer_start_date IS NOT NULL AND NEW.override_start_date < v_src.offer_start_date THEN
    RAISE EXCEPTION 'Offer override_start_date (%) cannot precede parent leaflet start (%).',
      NEW.override_start_date, v_src.offer_start_date;
  END IF;

  IF NEW.override_end_date IS NOT NULL AND v_src.offer_end_date IS NOT NULL AND NEW.override_end_date > v_src.offer_end_date THEN
    RAISE EXCEPTION 'Offer override_end_date (%) cannot exceed parent leaflet end (%).',
      NEW.override_end_date, v_src.offer_end_date;
  END IF;

  v_eff_start := COALESCE(NEW.override_start_date, v_src.offer_start_date);
  v_eff_end := COALESCE(NEW.override_end_date, v_src.offer_end_date);
  IF v_eff_start IS NOT NULL AND v_eff_end IS NOT NULL AND v_eff_end < v_eff_start THEN
    RAISE EXCEPTION 'Effective offer interval (%..%) is invalid.', v_eff_start, v_eff_end;
  END IF;

  NEW.item_domain := COALESCE(NULLIF(LOWER(btrim(NEW.item_domain)), ''), 'unknown');
  NEW.loyalty_requirement := COALESCE(NULLIF(LOWER(btrim(NEW.loyalty_requirement)), ''), 'unknown');

  IF NEW.each_size_unit IS NOT NULL THEN
    NEW.each_size_unit := public.normalize_measurement_unit_code(NEW.each_size_unit);
  END IF;
  IF NEW.total_content_unit IS NOT NULL THEN
    NEW.total_content_unit := public.normalize_measurement_unit_code(NEW.total_content_unit);
  END IF;
  IF NEW.unit_price_unit IS NOT NULL THEN
    NEW.unit_price_unit := public.normalize_measurement_unit_code(NEW.unit_price_unit);
  END IF;
  IF NEW.sale_unit_type IS NOT NULL THEN
    NEW.sale_unit_type := public.normalize_measurement_unit_code(NEW.sale_unit_type);
  END IF;
  IF NEW.factory_bonus_extra_unit IS NOT NULL THEN
    NEW.factory_bonus_extra_unit := public.normalize_measurement_unit_code(NEW.factory_bonus_extra_unit);
  END IF;

  IF COALESCE(current_setting('wifran.migration_rollback_mode', true), 'false') <> 'true'
     AND COALESCE(current_setting('wifran.historical_undo_restore', true), 'false') <> 'true'
  THEN
    SELECT * INTO v_ap
    FROM public.compute_authoritative_offer_unit_pricing(
      NEW.offer_price,
      NEW.price_basis,
      NEW.sale_unit_type,
      NEW.inner_pack_count,
      NEW.each_size_value,
      NEW.each_size_unit,
      NEW.total_content_value,
      NEW.total_content_unit,
      NEW.is_indivisible_sale_unit,
      NEW.assortment_status,
      NEW.retailer_checkout_multibuy_qty,
      NEW.factory_bonus_paid_qty,
      NEW.factory_bonus_free_qty,
      NEW.factory_bonus_extra_value,
      NEW.factory_bonus_extra_unit,
      NEW.is_uniform_size_across_variants,
      NEW.item_domain
    );
    NEW.unit_price := v_ap.unit_price;
    NEW.unit_price_unit := v_ap.unit_price_unit;
    NEW.unit_price_status := CASE WHEN v_ap.is_price_suppressed THEN 'suppressed' ELSE 'computed' END;
    NEW.unit_price_suppression_reason := v_ap.suppression_reason;
  END IF;

  RETURN NEW;
END;
$$;

-- Normalize 'regional' -> 'region' on offer_sources BEFORE geo check runs
CREATE OR REPLACE FUNCTION public.fn_sync_offer_sources_geo()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  IF NEW.location_scope = 'regional' THEN
    NEW.location_scope := 'region';
  END IF;
  IF NEW.location_scope = 'city' AND NEW.city_id IS NOT NULL THEN
    SELECT c.region_id INTO NEW.region_id FROM public.cities c WHERE c.id = NEW.city_id;
  END IF;
  NEW.default_loyalty_requirement := COALESCE(NULLIF(LOWER(btrim(NEW.default_loyalty_requirement)), ''), 'unknown');
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;

-- ----------------------------------------------------------------------------
-- 11. Consumer Views (WPR-008 Contract)
-- ----------------------------------------------------------------------------
-- 11a. Authoritative Taxonomy v1.0 consumer view
CREATE OR REPLACE VIEW public.v_consumer_categories AS
SELECT
  c.id,
  c.parent_id,
  c.taxonomy_id,
  c.taxonomy_version,
  c.slug,
  c.name_ar,
  c.name_en,
  p.id AS root_id,
  p.taxonomy_id AS root_taxonomy_id,
  p.slug AS root_slug,
  p.name_ar AS root_name_ar,
  p.name_en AS root_name_en,
  CASE WHEN c.parent_id IS NULL THEN 1 ELSE 2 END AS level,
  c.sort_order,
  c.requires_unit_price,
  c.default_unit_type
FROM public.categories c
LEFT JOIN public.categories p ON p.id = c.parent_id
WHERE COALESCE(c.is_active, true) = true
  AND c.taxonomy_id IS NOT NULL;

GRANT SELECT ON public.v_consumer_categories TO anon, authenticated, service_role;

-- 11b. Consumer supermarkets view
CREATE OR REPLACE VIEW public.v_consumer_supermarkets AS
SELECT
  s.id,
  s.name_ar,
  s.name_en,
  s.slug,
  s.code,
  s.logo_url,
  s.website_url,
  s.sort_order,
  COALESCE(
    ARRAY(SELECT DISTINCT sr.region_id FROM public.supermarket_regions sr WHERE sr.supermarket_id = s.id AND sr.is_active = true AND sr.region_id IS NOT NULL ORDER BY 1),
    '{}'::text[]
  ) AS region_ids,
  COALESCE(
    ARRAY(SELECT DISTINCT sr.city_id FROM public.supermarket_regions sr WHERE sr.supermarket_id = s.id AND sr.is_active = true AND sr.city_id IS NOT NULL ORDER BY 1),
    '{}'::text[]
  ) AS city_ids
FROM public.supermarkets s
WHERE COALESCE(s.is_active, true) = true;

GRANT SELECT ON public.v_consumer_supermarkets TO anon, authenticated, service_role;

-- 11c. Consumer geography view
CREATE OR REPLACE VIEW public.v_consumer_geography AS
SELECT
  c.id AS city_id,
  c.name_ar AS city_name_ar,
  c.name_en AS city_name_en,
  c.slug AS city_slug,
  c.code AS city_code,
  c.sort_order AS city_sort_order,
  r.id AS region_id,
  r.name_ar AS region_name_ar,
  r.name_en AS region_name_en,
  r.slug AS region_slug,
  r.code AS region_code
FROM public.cities c
INNER JOIN public.regions r ON r.id = c.region_id
WHERE COALESCE(c.is_active, true) = true
  AND COALESCE(r.is_active, true) = true;

GRANT SELECT ON public.v_consumer_geography TO anon, authenticated, service_role;

-- 11d. Primary Consumer Offers View (replaces legacy stubs & verification gate)
CREATE OR REPLACE VIEW public.v_consumer_offers AS
WITH base_offers AS (
  SELECT
    o.id,
    o.source_offer_id,
    o.source_revision,
    os.supermarket_id AS eff_supermarket_id,
    o.source_id,
    o.product_id AS raw_product_id,
    o.category_id AS raw_offer_category_id,
    o.brand_id AS raw_offer_brand_id,
    o.brand_candidate_text,
    o.item_domain,
    o.title_ar,
    o.title_en,
    o.assortment_status,
    o.known_options,
    o.sale_unit_type,
    o.inner_pack_count,
    o.each_size_value,
    o.each_size_unit,
    o.total_content_value,
    o.total_content_unit,
    o.is_indivisible_sale_unit,
    o.offer_price,
    o.original_price,
    o.original_price_basis,
    o.price_basis,
    o.promo_mechanic,
    o.catalog_match_status,
    o.resolution_scope,
    o.resolution_coverage,
    o.source_page_number,
    o.published_at,
    o.created_at,
    o.updated_at,
    o.retailer_checkout_multibuy_qty,
    o.factory_bonus_paid_qty,
    o.factory_bonus_free_qty,
    o.factory_bonus_extra_value,
    o.factory_bonus_extra_unit,
    o.is_uniform_size_across_variants,
    CASE
      WHEN COALESCE(NULLIF(o.loyalty_requirement, 'unknown'), '') <> '' THEN o.loyalty_requirement
      ELSE COALESCE(os.default_loyalty_requirement, 'unknown')
    END AS eff_loyalty_requirement,
    COALESCE(o.loyalty_program_name, os.default_loyalty_program_name) AS eff_loyalty_program_name,
    o.verified_non_member_price,
    COALESCE(NULLIF(REPLACE(COALESCE(o.override_location_scope, os.location_scope, 'national'), 'regional', 'region'), ''), 'national') AS eff_location_scope,
    CASE WHEN o.override_location_scope IS NOT NULL THEN 'explicit'::text ELSE os.location_scope_confidence END AS eff_location_scope_confidence,
    CASE
      WHEN o.override_location_scope IS NOT NULL THEN
        CASE WHEN o.override_location_scope = 'city' THEN o.override_city_id ELSE NULL::text END
      WHEN os.location_scope = 'city' THEN os.city_id
      ELSE NULL::text
    END AS eff_city_id,
    CASE
      WHEN o.override_location_scope IS NOT NULL THEN
        CASE
          WHEN o.override_location_scope IN ('region', 'regional') THEN o.override_region_id
          WHEN o.override_location_scope = 'city' THEN COALESCE(o.override_region_id, o_city.region_id)
          ELSE NULL::text
        END
      WHEN os.location_scope IN ('region', 'regional') THEN os.region_id
      WHEN os.location_scope = 'city' THEN COALESCE(os.region_id, os_city.region_id)
      ELSE NULL::text
    END AS eff_region_id,
    CASE
      WHEN o.override_location_scope IS NOT NULL THEN
        CASE
          WHEN o.override_location_scope IN ('multi_city', 'selected_branches') THEN COALESCE(o.override_applicable_city_ids, '{}'::text[])
          ELSE '{}'::text[]
        END
      ELSE COALESCE(os.applicable_city_ids, '{}'::text[])
    END AS eff_applicable_city_ids,
    CASE
      WHEN o.override_location_scope IS NOT NULL THEN
        CASE
          WHEN o.override_location_scope = 'selected_branches' THEN COALESCE(o.override_applicable_branch_labels, '{}'::text[])
          ELSE '{}'::text[]
        END
      ELSE COALESCE(os.applicable_branch_labels, '{}'::text[])
    END AS eff_applicable_branch_labels,
    CASE
      WHEN o.override_location_scope IS NOT NULL THEN o.override_location_restriction_text
      ELSE os.location_restriction_text
    END AS eff_location_restriction_text,
    COALESCE(o.override_start_date, os.offer_start_date) AS eff_start_date,
    COALESCE(o.override_end_date, os.offer_end_date) AS eff_end_date,
    public.normalize_measurement_unit_code(o.each_size_unit) AS norm_each_unit,
    public.normalize_measurement_unit_code(o.total_content_unit) AS norm_total_unit,
    public.normalize_measurement_unit_code(o.sale_unit_type) AS norm_sale_unit_type,
    public.normalize_measurement_unit_code(o.factory_bonus_extra_unit) AS norm_extra_unit
  FROM public.offers o
  INNER JOIN public.offer_sources os ON os.id = o.source_id
  LEFT JOIN public.cities o_city ON o_city.id = o.override_city_id
  LEFT JOIN public.cities os_city ON os_city.id = os.city_id
  WHERE o.status = 'published'
),
assoc_agg AS (
  SELECT
    opa.offer_id,
    COUNT(*)::integer AS association_count,
    ARRAY_AGG(opa.product_id ORDER BY opa.is_primary DESC, opa.member_order ASC, opa.product_id ASC) AS associated_product_ids,
    MAX(opa.product_id) FILTER (WHERE opa.is_primary = true) AS primary_assoc_product_id,
    MAX(opa.category_id::text) FILTER (WHERE opa.is_primary = true)::uuid AS primary_assoc_category_id,
    MAX(opa.association_quality) FILTER (WHERE opa.is_primary = true) AS primary_assoc_quality,
    BOOL_OR(opa.exact_identity_candidate) FILTER (WHERE opa.is_primary = true) AS primary_exact_candidate,
    MAX(opa.resolution_scope) AS assoc_scope,
    MAX(opa.resolution_coverage) AS assoc_coverage
  FROM public.offer_product_associations opa
  GROUP BY opa.offer_id
),
joined_catalog AS (
  SELECT
    b.*,
    aa.association_count,
    aa.associated_product_ids,
    aa.primary_assoc_product_id,
    COALESCE(aa.primary_assoc_product_id, b.raw_product_id) AS eff_product_id,
    aa.primary_assoc_quality,
    COALESCE(aa.primary_exact_candidate, false) AS primary_exact_candidate,
    COALESCE(aa.assoc_scope, b.resolution_scope) AS eff_resolution_scope,
    COALESCE(aa.assoc_coverage, b.resolution_coverage) AS eff_resolution_coverage,
    COALESCE(b.raw_offer_category_id, aa.primary_assoc_category_id, p.category_id) AS eff_category_id,
    p.id AS p_id,
    COALESCE(p.is_active, true) AS p_is_active,
    p.identity_type AS p_identity_type,
    p.identity_quality AS p_identity_quality,
    p.verification_status AS p_verification_status,
    p.brand_id AS p_brand_id,
    p.category_attributes AS p_category_attributes,
    p.product_form AS p_product_form,
    p.fat_content AS p_fat_content,
    p.approved_primary_image_id AS p_approved_primary_image_id
  FROM base_offers b
  LEFT JOIN assoc_agg aa ON aa.offer_id = b.id
  LEFT JOIN public.products p ON p.id = COALESCE(aa.primary_assoc_product_id, b.raw_product_id)
),
calc AS (
  SELECT
    jc.*,
    CASE
      WHEN jc.eff_product_id IS NOT NULL
           AND jc.p_is_active = true
           AND COALESCE(jc.p_verification_status, 'candidate') NOT IN ('rejected', 'disputed', 'ambiguous')
           AND jc.association_count = 1
           AND jc.primary_assoc_product_id IS NOT NULL
           AND jc.eff_resolution_scope = 'single'
           AND jc.eff_resolution_coverage = 'complete'
           AND jc.assortment_status IN ('single_sku', 'single_item')
           AND jc.primary_assoc_quality = 'supported'
           AND jc.primary_exact_candidate = true
           AND jc.p_identity_quality = 'supported'
      THEN 'confirmed_exact'::text
      WHEN jc.primary_assoc_product_id IS NOT NULL
           AND jc.p_is_active = true
           AND COALESCE(jc.p_verification_status, 'candidate') NOT IN ('rejected', 'disputed', 'ambiguous')
           AND jc.assortment_status IN ('single_sku', 'single_item')
           AND jc.eff_resolution_scope = 'single'
      THEN 'likely_same_product'::text
      ELSE 'comparable_alternatives'::text
    END AS comparison_tier,
    ap.unit_price::numeric(12,4) AS eff_unit_price,
    ap.unit_price_unit AS eff_unit_price_unit,
    ap.effective_price_per_retail_unit::numeric(12,4) AS eff_price_per_retail_unit,
    ap.comparison_unit_price::numeric(12,4) AS comp_unit_price,
    ap.comparison_denominator_qty AS comp_denom_qty,
    ap.comparison_denominator_unit AS comp_denom_unit,
    ap.comparison_denominator_basis AS comp_denom_basis,
    ap.is_price_suppressed AS eff_unit_price_suppressed,
    ap.suppression_reason AS eff_unit_price_suppression_reason,
    (
      jc.original_price IS NOT NULL
      AND jc.original_price > jc.offer_price
      AND CASE
        WHEN COALESCE(jc.price_basis, '') IN ('buy_n', 'buy_x_get_y_checkout')
             OR COALESCE(jc.retailer_checkout_multibuy_qty, 0) >= 2
          THEN jc.original_price_basis = 'checkout_total'
        ELSE COALESCE(jc.original_price_basis, '') NOT IN ('unknown', 'incompatible', 'single_retail_unit_for_multipack')
      END
    ) AS has_comparable_discount
  FROM joined_catalog jc
  CROSS JOIN LATERAL public.compute_authoritative_offer_unit_pricing(
    jc.offer_price,
    jc.price_basis,
    jc.norm_sale_unit_type,
    jc.inner_pack_count,
    jc.each_size_value,
    jc.norm_each_unit,
    jc.total_content_value,
    jc.norm_total_unit,
    jc.is_indivisible_sale_unit,
    jc.assortment_status,
    jc.retailer_checkout_multibuy_qty,
    jc.factory_bonus_paid_qty,
    jc.factory_bonus_free_qty,
    jc.factory_bonus_extra_value,
    jc.norm_extra_unit,
    jc.is_uniform_size_across_variants,
    jc.item_domain
  ) ap
)
SELECT
  o.id,
  o.source_offer_id,
  o.source_revision,
  'wifran.consumer.offer/3.0'::text AS contract_version,
  o.eff_supermarket_id AS supermarket_id,
  s.name_ar AS supermarket_name_ar,
  s.name_en AS supermarket_name_en,
  s.slug AS supermarket_slug,
  s.code AS supermarket_code,
  s.logo_url AS supermarket_logo_url,
  o.eff_location_scope AS location_scope,
  o.eff_location_scope_confidence AS location_scope_confidence,
  o.eff_city_id AS city_id,
  c.name_ar AS city_name_ar,
  c.name_en AS city_name_en,
  c.code AS city_code,
  o.eff_region_id AS region_id,
  r.name_ar AS region_name_ar,
  r.name_en AS region_name_en,
  r.code AS region_code,
  o.eff_applicable_city_ids AS applicable_city_ids,
  o.eff_applicable_branch_labels AS applicable_branch_labels,
  o.eff_location_restriction_text AS location_restriction_text,
  CASE
    WHEN COALESCE(o.eff_resolution_scope, 'single') = 'single' AND COALESCE(o.association_count, 1) = 1 THEN o.eff_product_id
    ELSE NULL::bigint
  END AS product_id,
  o.eff_product_id AS primary_product_id,
  COALESCE(o.associated_product_ids, '{}'::bigint[]) AS associated_product_ids,
  COALESCE(o.association_count, 0) AS association_count,
  o.eff_resolution_scope AS resolution_scope,
  o.eff_resolution_coverage AS resolution_coverage,
  o.comparison_tier,
  CASE o.comparison_tier
    WHEN 'confirmed_exact' THEN 'verified_sku'::text
    WHEN 'likely_same_product' THEN 'likely_sku'::text
    ELSE 'unresolved'::text
  END AS exact_identity_status,
  o.p_identity_type AS product_identity_type,
  o.p_identity_quality AS product_identity_quality,
  o.eff_category_id AS category_id,
  cat.taxonomy_id,
  cat.name_ar AS category_name_ar,
  cat.name_en AS category_name_en,
  cat.slug AS category_slug,
  cat_root.id AS category_root_id,
  cat_root.taxonomy_id AS category_root_taxonomy_id,
  cat_root.slug AS category_root_slug,
  cat_root.name_ar AS category_root_name_ar,
  cat_root.name_en AS category_root_name_en,
  o.item_domain,
  COALESCE(o.raw_offer_brand_id, o.p_brand_id) AS brand_id,
  b.name_ar AS brand_name_ar,
  b.name_en AS brand_name_en,
  CASE
    WHEN b.id IS NOT NULL OR NULLIF(btrim(COALESCE(o.brand_candidate_text, '')), '') IS NOT NULL THEN 'supported'::text
    ELSE 'unknown'::text
  END AS brand_state,
  COALESCE(b.name_en, o.brand_candidate_text) AS brand_candidate_text,
  o.title_ar,
  o.title_en,
  o.title_ar AS normalized_title_ar,
  lower(btrim(COALESCE(o.title_en, ''))) AS normalized_title_en,
  CASE
    WHEN o.eff_product_id IS NOT NULL THEN COALESCE(o.p_category_attributes, '{}'::jsonb)
    ELSE '{}'::jsonb
  END AS product_attributes,
  o.assortment_status,
  o.is_uniform_size_across_variants,
  o.known_options,
  COALESCE(o.norm_sale_unit_type, o.sale_unit_type) AS sale_unit_type,
  o.inner_pack_count,
  o.each_size_value,
  COALESCE(o.norm_each_unit, o.each_size_unit) AS each_size_unit,
  o.total_content_value,
  COALESCE(o.norm_total_unit, o.total_content_unit) AS total_content_unit,
  o.is_indivisible_sale_unit,
  o.offer_price,
  o.original_price AS source_reported_original_price,
  o.verified_non_member_price,
  'SAR'::text AS currency,
  o.price_basis,
  o.eff_unit_price AS unit_price,
  o.eff_unit_price_unit AS unit_price_unit,
  CASE
    WHEN o.item_domain <> 'grocery' THEN 'not_applicable'::text
    WHEN o.eff_unit_price_suppressed THEN 'suppressed'::text
    ELSE 'computed'::text
  END AS unit_price_status,
  o.eff_unit_price_suppression_reason AS unit_price_suppression_reason,
  CASE WHEN o.has_comparable_discount THEN (o.original_price - o.offer_price)::numeric(10,2) ELSE NULL::numeric(10,2) END AS discount_amount,
  CASE WHEN o.has_comparable_discount THEN ROUND(((o.original_price - o.offer_price) / o.original_price) * 100.0, 2)::numeric(5,2) ELSE NULL::numeric(5,2) END AS discount_percentage,
  CASE
    WHEN o.item_domain <> 'grocery' OR o.eff_unit_price_suppressed THEN NULL::numeric(14,6)
    WHEN COALESCE(o.price_basis, '') IN ('buy_n', 'multi_buy_checkout') AND COALESCE(o.retailer_checkout_multibuy_qty, 0) >= 2
      THEN ROUND(o.offer_price / o.retailer_checkout_multibuy_qty::numeric, 4)::numeric(14,6)
    WHEN o.inner_pack_count > 1 THEN ROUND(o.offer_price / o.inner_pack_count::numeric, 4)::numeric(14,6)
    ELSE NULL::numeric(14,6)
  END AS informational_inner_unit_price,
  CASE
    WHEN o.comp_unit_price IS NOT NULL THEN (
      ROUND(o.comp_unit_price, 2)::text || ' ر.س / ' ||
      CASE WHEN o.comp_denom_qty > 1 THEN o.comp_denom_qty::text || ' ' ELSE '' END ||
      CASE o.comp_denom_unit
        WHEN 'g' THEN 'جم'
        WHEN 'kg' THEN 'كجم'
        WHEN 'ml' THEN 'مل'
        WHEN 'liter' THEN 'لتر'
        WHEN 'piece' THEN 'حبة'
        WHEN 'diaper' THEN 'حفاضة'
        WHEN 'capsule' THEN 'كبسولة'
        WHEN 'wash' THEN 'غسلة'
        WHEN 'sheet' THEN 'منديل'
        WHEN 'roll' THEN 'لفة'
        ELSE COALESCE(o.comp_denom_unit, '')
      END
    )
    ELSE NULL::text
  END AS display_unit_price_label_ar,
  CASE
    WHEN o.comp_unit_price IS NOT NULL THEN (
      ROUND(o.comp_unit_price, 2)::text || ' SAR / ' ||
      CASE WHEN o.comp_denom_qty > 1 THEN o.comp_denom_qty::text ELSE '' END ||
      CASE o.comp_denom_unit
        WHEN 'liter' THEN 'L'
        WHEN 'piece' THEN 'pc'
        ELSE COALESCE(o.comp_denom_unit, '')
      END
    )
    ELSE NULL::text
  END AS display_unit_price_label_en,
  o.promo_mechanic,
  CASE
    WHEN o.factory_bonus_paid_qty IS NOT NULL AND o.factory_bonus_free_qty IS NOT NULL AND o.factory_bonus_extra_value IS NOT NULL
      THEN o.factory_bonus_paid_qty::text || '+' || o.factory_bonus_extra_value::text || COALESCE(o.norm_extra_unit, '') || ' Free'
    WHEN o.factory_bonus_paid_qty IS NOT NULL AND o.factory_bonus_free_qty IS NOT NULL
      THEN o.factory_bonus_paid_qty::text || '+' || o.factory_bonus_free_qty::text || ' Free'
    ELSE NULL::text
  END AS bonus_wording,
  CASE
    WHEN o.factory_bonus_paid_qty IS NOT NULL AND o.factory_bonus_free_qty IS NOT NULL THEN 'factory_packaged_bonus'::text
    ELSE 'not_applicable'::text
  END AS bonus_fulfillment,
  (o.eff_loyalty_requirement = 'required') AS is_loyalty_required,
  o.eff_loyalty_requirement AS loyalty_requirement,
  o.eff_loyalty_program_name AS loyalty_program_name,
  COALESCE(pi_primary.public_url, odi.public_url) AS display_image_url,
  CASE
    WHEN pi_primary.public_url IS NOT NULL THEN 'exact_product'::text
    WHEN odi.public_url IS NOT NULL THEN 'illustrative'::text
    ELSE 'none'::text
  END AS display_image_kind,
  CASE
    WHEN pi_primary.public_url IS NOT NULL THEN 'product_package'::text
    WHEN odi.public_url IS NOT NULL THEN 'representative_assortment'::text
    ELSE 'unverified'::text
  END AS card_image_subject_scope,
  (COALESCE(o.source_page_number, 1) = 1) AS is_front_page,
  o.eff_start_date AS offer_start_date,
  o.eff_end_date AS offer_end_date,
  o.eff_start_date AS valid_from,
  o.eff_end_date AS valid_to,
  'published'::text AS publication_status,
  CASE
    WHEN o.eff_end_date IS NULL THEN 'unknown'::text
    WHEN o.eff_start_date IS NOT NULL AND ((now() AT TIME ZONE 'Asia/Riyadh')::date < o.eff_start_date) THEN 'upcoming'::text
    WHEN ((now() AT TIME ZONE 'Asia/Riyadh')::date > o.eff_end_date) THEN 'expired'::text
    ELSE 'active'::text
  END AS temporal_lifecycle_state,
  jsonb_build_object(
    'exact_product_comparison',
      CASE o.comparison_tier
        WHEN 'confirmed_exact' THEN 'supported'
        WHEN 'likely_same_product' THEN 'conditional'
        ELSE 'blocked'
      END,
    'unit_price_calculation',
      CASE
        WHEN o.item_domain = 'grocery' AND o.comp_unit_price IS NOT NULL THEN 'supported'
        ELSE 'blocked'
      END
  ) AS scoped_assessments,
  ARRAY_REMOVE(ARRAY[
    CASE WHEN o.comparison_tier = 'comparable_alternatives' THEN 'NO_PRODUCT_ASSOCIATION'
         WHEN o.comparison_tier = 'likely_same_product' THEN 'LIKELY_PRODUCT_MATCH_VERIFY_ATTRIBUTES'
         ELSE NULL END,
    o.eff_unit_price_suppression_reason,
    CASE WHEN COALESCE(pi_primary.public_url, odi.public_url) IS NULL THEN 'MEDIA_UPLOAD_PENDING' ELSE NULL END
  ], NULL) AS reason_codes,
  o.published_at,
  o.created_at,
  o.updated_at,
  o.source_id,
  o.retailer_checkout_multibuy_qty,
  o.factory_bonus_paid_qty,
  o.factory_bonus_free_qty,
  o.factory_bonus_extra_value,
  o.factory_bonus_extra_unit,
  o.eff_price_per_retail_unit AS effective_price_per_retail_unit,
  o.comp_unit_price AS comparison_unit_price,
  o.comp_denom_qty AS comparison_denominator_qty,
  o.comp_denom_unit AS comparison_denominator_unit,
  o.comp_denom_basis AS comparison_denominator_basis,
  CASE WHEN o.eff_product_id IS NOT NULL THEN o.p_product_form ELSE NULL::text END AS product_form,
  CASE WHEN o.eff_product_id IS NOT NULL THEN o.p_fat_content ELSE NULL::text END AS fat_content,
  CASE WHEN pi_primary.id IS NOT NULL THEN pi_primary.id ELSE NULL::uuid END AS approved_primary_image_id,
  o.original_price_basis
FROM calc o
INNER JOIN public.supermarkets s ON s.id = o.eff_supermarket_id
LEFT JOIN public.categories cat ON cat.id = o.eff_category_id AND COALESCE(cat.is_active, true) = true AND cat.taxonomy_id IS NOT NULL
LEFT JOIN public.categories cat_root ON cat_root.id = cat.parent_id
LEFT JOIN public.cities c ON c.id = o.eff_city_id
LEFT JOIN public.regions r ON r.id = o.eff_region_id
LEFT JOIN public.brands b ON b.id = COALESCE(o.raw_offer_brand_id, o.p_brand_id)
LEFT JOIN LATERAL (
  SELECT pi.id, pi.public_url
  FROM public.product_images pi
  WHERE pi.product_id = o.eff_product_id
    AND o.eff_resolution_scope = 'single'
    AND o.association_count = 1
    AND pi.approval_status = 'approved'
    AND pi.storage_bucket = 'product-images'
    AND pi.rights_basis = ANY(ARRAY[
      'operator_manual_verified',
      'operator_replaced_image',
      'existing_verified_catalog_image',
      'staged_product_image_reuse',
      'manufacturer_official',
      'brand_official',
      'licensed_stock',
      'retailer_cleared',
      'csv_enrichment_verified'
    ]::text[])
    AND (
      (o.p_approved_primary_image_id IS NOT NULL AND pi.id = o.p_approved_primary_image_id)
      OR (o.p_approved_primary_image_id IS NULL AND pi.role = 'primary')
    )
  ORDER BY (pi.id = o.p_approved_primary_image_id) DESC NULLS LAST, pi.created_at DESC, pi.id DESC
  LIMIT 1
) pi_primary ON true
LEFT JOIN LATERAL (
  SELECT odi.public_url
  FROM public.offer_display_images odi
  WHERE odi.offer_id = o.id
    AND odi.approval_status = 'approved'
    AND odi.storage_bucket = 'offer-display-images'
    AND odi.rights_basis = ANY(ARRAY[
      'operator_manual_verified',
      'operator_replaced_image',
      'licensed_stock',
      'generated_illustration',
      'generic_library',
      'operator_verified_display_image',
      'retailer_cleared',
      'csv_enrichment_verified'
    ]::text[])
  ORDER BY odi.reviewed_at DESC NULLS LAST, odi.created_at DESC, odi.id DESC
  LIMIT 1
) odi ON true;

GRANT SELECT ON public.v_consumer_offers TO anon, authenticated, service_role;

-- 11e. Consumer-safe multi-product association view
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

GRANT SELECT ON public.v_consumer_offer_product_associations TO anon, authenticated, service_role;

-- 11f. Recreate consumer shopping-date RPC supporting multi_city & Riyadh date evaluation
CREATE OR REPLACE FUNCTION public.get_consumer_offers_for_shopping_date(
  p_shopping_date date DEFAULT ((now() AT TIME ZONE 'Asia/Riyadh')::date),
  p_city_id text DEFAULT NULL::text,
  p_region_id text DEFAULT NULL::text
)
RETURNS SETOF public.v_consumer_offers
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT v.*
  FROM public.v_consumer_offers v
  WHERE v.offer_start_date <= p_shopping_date
    AND v.offer_end_date >= p_shopping_date
    AND (
      (p_city_id IS NULL AND p_region_id IS NULL)
      OR v.location_scope = 'national'
      OR (p_city_id IS NOT NULL AND v.location_scope = 'city' AND v.city_id = p_city_id)
      OR (p_city_id IS NOT NULL AND v.location_scope = 'multi_city' AND p_city_id = ANY(v.applicable_city_ids))
      OR (p_city_id IS NOT NULL AND v.location_scope = 'selected_branches' AND p_city_id = ANY(v.applicable_city_ids))
      OR (
        p_city_id IS NOT NULL AND v.location_scope = 'region' AND v.region_id = (
          SELECT c.region_id FROM public.cities c WHERE c.id = p_city_id LIMIT 1
        )
      )
      OR (p_city_id IS NULL AND p_region_id IS NOT NULL AND v.location_scope = 'region' AND v.region_id = p_region_id)
      OR (
        p_city_id IS NULL
        AND p_region_id IS NOT NULL
        AND v.location_scope IN ('multi_city', 'selected_branches')
        AND EXISTS (
          SELECT 1 FROM public.cities mc
          WHERE mc.id = ANY(v.applicable_city_ids)
            AND mc.region_id = p_region_id
        )
      )
    )
  ORDER BY v.offer_price ASC, v.id ASC;
$$;

GRANT EXECUTE ON FUNCTION public.get_consumer_offers_for_shopping_date(date, text, text) TO anon, authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 12. Update Schema Readiness RPC for WPR-007B Consolidated Schema
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.check_wifran_schema_readiness()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT jsonb_build_object(
    'schema_era', 'wpr_007b_consolidated_024',
    'has_system_runtime_state', EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'system_runtime_state'
    ),
    'reset_generation', (
      SELECT s.reset_generation FROM public.system_runtime_state s WHERE s.id = true LIMIT 1
    ),
    'legacy_alias_proposals_retired', (
      NOT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'product_alias_proposals')
      AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'product_aliases')
      AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'audit_logs')
    ),
    'has_migration_010_pub_ops', EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'publication_operations'),
    'has_migration_010_journal_mutations', EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'publication_journal_mutations'),
    'has_migration_010_duplicate_skips', EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'publication_duplicate_skips'),
    'has_migration_010_storage_ops', EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'publication_storage_operations'),
    'has_offer_product_associations', EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'offer_product_associations'),
    'has_consumer_view_v_consumer_offers', EXISTS (SELECT 1 FROM information_schema.views WHERE table_schema = 'public' AND table_name = 'v_consumer_offers'),
    'has_consumer_view_v_consumer_categories', EXISTS (SELECT 1 FROM information_schema.views WHERE table_schema = 'public' AND table_name = 'v_consumer_categories'),
    'has_consumer_view_v_consumer_offer_product_associations', EXISTS (SELECT 1 FROM information_schema.views WHERE table_schema = 'public' AND table_name = 'v_consumer_offer_product_associations'),
    'taxonomy_clean_labels', NOT EXISTS (
      SELECT 1 FROM public.categories WHERE taxonomy_id IS NOT NULL AND parent_id IS NOT NULL AND (name_en LIKE '%:%' OR name_ar LIKE '%:%')
    ),
    'legacy_categories_deactivated', NOT EXISTS (
      SELECT 1 FROM public.categories WHERE taxonomy_id IS NULL AND is_active = true
    ),
    'has_parent_offer_sources', (
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'source_id' AND is_nullable = 'NO')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offer_sources' AND column_name = 'source_document_id')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offer_sources' AND column_name = 'pdf_sha256')
    ),
    'has_offers_source_unique_idx', EXISTS (
      SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'offers' AND indexdef ILIKE '%UNIQUE%source_offer_id%'
    ),
    'has_offer_sources_unique_doc_id', EXISTS (
      SELECT 1 FROM pg_constraint WHERE conname = 'uq_offer_sources_source_document_id' AND conrelid = 'public.offer_sources'::regclass
    ),
    'has_loyalty_and_geo_columns', (
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'loyalty_requirement')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offer_sources' AND column_name = 'applicable_city_ids')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'unit_price_status')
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

DO $$ BEGIN
  IF to_regclass('public._applied_migrations') IS NOT NULL THEN
    INSERT INTO public._applied_migrations (id)
    VALUES ('024_wpr007b_clean_slate_consolidation.sql')
    ON CONFLICT (id) DO NOTHING;
  END IF;
END $$;

COMMIT;
