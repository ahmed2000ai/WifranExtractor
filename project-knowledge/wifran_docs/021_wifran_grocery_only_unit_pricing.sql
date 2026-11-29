-- ============================================================================
-- Migration 021: WIFRAN Grocery-Only Commercial Unit Pricing & Domain Guard
-- Milestone: WIFRAN-UAT-03A (Grocery-Only Unit Pricing & Product Domain Correction)
--
-- Scope (strictly minimal forward DDL/function/trigger/view update over Schema 020):
--   1. Change public.offers.item_domain default from 'grocery' to 'unknown' so
--      unclassified/omitted domains fail closed for unit pricing.
--   2. Create 14-arg public.compute_authoritative_offer_unit_pricing(..., p_item_domain text)
--      enforcing p_item_domain = 'grocery' (case-insensitive, trimmed). Any
--      non-grocery, 'unknown', or NULL domain suppresses all commercial
--      unit-pricing outputs to NULL (comparison_denominator_basis = 'blocked').
--   3. Replace public.v_consumer_offers in place via CREATE OR REPLACE VIEW
--      (preserving all 111 columns, grants, and get_consumer_offers_for_shopping_date())
--      while passing b_1.item_domain and gating informational_inner_unit_price
--      and scoped_assessments.unit_price_calculation on item_domain = 'grocery'.
--   4. Update public.fn_validate_offer_parent_inheritance() BEFORE INSERT/UPDATE
--      trigger function to normalize NEW.item_domain (NULL/empty -> 'unknown')
--      and pass NEW.item_domain into compute_authoritative_offer_unit_pricing(...).
--   5. Drop the legacy 13-arg overload of compute_authoritative_offer_unit_pricing
--      without CASCADE so no views, RPCs, or grants are dropped or altered.
--
-- Note: Contains NO historical UPDATE statements against existing offers rows,
--       preserving publication_journal_mutations row hashes and Undo integrity.
-- ============================================================================

BEGIN;

-- 1. Fail-closed default on offers.item_domain
ALTER TABLE public.offers
  ALTER COLUMN item_domain SET DEFAULT 'unknown'::text;

-- 2. Create 14-arg domain-aware compute_authoritative_offer_unit_pricing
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
  v_each_unit text := public.normalize_measurement_unit_code(p_each_size_unit);
  v_total_unit text := public.normalize_measurement_unit_code(p_total_content_unit);
  v_assort text := LOWER(btrim(COALESCE(p_assortment_status, '')));
  v_is_loose boolean := false;
  v_multibuy integer := 1;
  v_resolved_pack integer := NULL;
  v_eff_content_units numeric := 1;
  v_eff_retail numeric(12,4) := NULL;
  v_each_dim text := NULL;
  v_each_base numeric := NULL;
  v_total_dim text := NULL;
  v_total_base numeric := NULL;
  v_expected_total numeric := NULL;
  v_bonus_total numeric := NULL;
  v_diff numeric := NULL;
  v_bonus_diff numeric := NULL;
  v_base_unit text := NULL;
  v_divisor numeric := 1;
  v_total_measure numeric := NULL;
  v_per_base numeric(12,4) := NULL;
  v_supported_units text[] := ARRAY['kg','g','liter','ml','piece','pack','diaper','wash','capsule','egg','sheet','roll'];
  v_discrete_units text[] := ARRAY['piece','pack','diaper','wash','capsule','egg','sheet','roll'];
  v_eligible_bases text[] := ARRAY['each','per_item','per_pack','per_package','buy_n','multi_buy_checkout','per_kg','per_liter','factory_packaged_bonus'];
BEGIN
  -- Permanent Grocery-Only Commercial Unit Pricing Policy:
  -- Non-grocery and unknown domains MUST suppress all commercial unit-pricing fields.
  IF v_domain <> 'grocery' THEN
    RETURN QUERY SELECT
      NULL::numeric(12,4),
      NULL::text,
      NULL::numeric(12,4),
      NULL::numeric(12,4),
      NULL::integer,
      NULL::text,
      'blocked'::text,
      true,
      'NON_GROCERY_OR_UNKNOWN_DOMAIN'::text;
    RETURN;
  END IF;

  IF p_offer_price IS NULL OR p_offer_price <= 0 THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'NON_POSITIVE_PRICE'::text;
    RETURN;
  END IF;

  IF v_assort IN ('multiple_variants', 'ambiguous_alternatives', 'unsplit_assortment', 'indicated_with_conflict', 'assortment_indicated') THEN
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

  IF (v_sale IS NOT NULL AND NOT (v_sale = ANY(v_supported_units)))
     OR (v_each_unit IS NOT NULL AND NOT (v_each_unit = ANY(v_supported_units)))
     OR (v_total_unit IS NOT NULL AND NOT (v_total_unit = ANY(v_supported_units)))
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

  IF v_is_loose THEN
    IF (p_inner_pack_count IS NOT NULL AND p_inner_pack_count > 1)
       OR v_multibuy > 1
       OR p_factory_bonus_paid_qty IS NOT NULL
       OR p_factory_bonus_free_qty IS NOT NULL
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
      v_per_base,
      v_base_unit,
      NULL::numeric(12,4),
      v_per_base,
      1,
      v_base_unit,
      CASE WHEN v_base_unit = 'liter' THEN 'loose_volume_liter'::text ELSE 'loose_weight_kg'::text END,
      false,
      NULL::text;
    RETURN;
  END IF;

  IF (v_sale = 'pack' OR v_basis = 'per_pack') AND p_inner_pack_count IS NULL THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'MISSING_PACK_COUNT_ON_PACK'::text;
    RETURN;
  END IF;

  IF p_inner_pack_count IS NOT NULL THEN
    v_resolved_pack := p_inner_pack_count;
  ELSIF v_sale = 'piece'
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

  -- Check total_content consistency when present alongside each_size
  IF p_each_size_value IS NOT NULL AND v_each_unit IS NOT NULL AND p_total_content_value IS NOT NULL AND v_total_unit IS NOT NULL THEN
    IF v_each_unit IN ('kg', 'g') THEN v_each_dim := 'mass'; v_each_base := CASE v_each_unit WHEN 'kg' THEN p_each_size_value * 1000.0 ELSE p_each_size_value END;
    ELSIF v_each_unit IN ('liter', 'ml') THEN v_each_dim := 'volume'; v_each_base := CASE v_each_unit WHEN 'liter' THEN p_each_size_value * 1000.0 ELSE p_each_size_value END;
    END IF;
    IF v_total_unit IN ('kg', 'g') THEN v_total_dim := 'mass'; v_total_base := CASE v_total_unit WHEN 'kg' THEN p_total_content_value * 1000.0 ELSE p_total_content_value END;
    ELSIF v_total_unit IN ('liter', 'ml') THEN v_total_dim := 'volume'; v_total_base := CASE v_total_unit WHEN 'liter' THEN p_total_content_value * 1000.0 ELSE p_total_content_value END;
    END IF;

    IF v_each_dim IS NOT NULL AND v_total_dim IS NOT NULL THEN
      IF v_each_dim <> v_total_dim THEN
        RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'CONFLICTING_MEASUREMENT_DIMENSIONS'::text;
        RETURN;
      END IF;
      v_expected_total := v_each_base * v_resolved_pack;
      v_bonus_total := CASE WHEN p_factory_bonus_paid_qty IS NOT NULL THEN v_each_base * (p_factory_bonus_paid_qty + p_factory_bonus_free_qty) ELSE v_expected_total END;
      v_diff := ABS(v_total_base - v_expected_total) / GREATEST(v_total_base, v_expected_total);
      v_bonus_diff := ABS(v_total_base - v_bonus_total) / GREATEST(v_total_base, v_bonus_total);
      IF v_diff > 0.05 AND v_bonus_diff > 0.05 THEN
        RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'CONFLICTING_PACK_VS_TOTAL_MEASUREMENTS'::text;
        RETURN;
      END IF;
    ELSIF v_each_unit <> v_total_unit THEN
      RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'CONFLICTING_COUNT_UNITS'::text;
      RETURN;
    ELSE
      v_expected_total := p_each_size_value * v_resolved_pack;
      v_bonus_total := CASE WHEN p_factory_bonus_paid_qty IS NOT NULL THEN p_each_size_value * (p_factory_bonus_paid_qty + p_factory_bonus_free_qty) ELSE v_expected_total END;
      v_diff := ABS(p_total_content_value - v_expected_total) / GREATEST(p_total_content_value, v_expected_total);
      v_bonus_diff := ABS(p_total_content_value - v_bonus_total) / GREATEST(p_total_content_value, v_bonus_total);
      IF v_diff > 0.05 AND v_bonus_diff > 0.05 THEN
        RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'CONFLICTING_PACK_VS_TOTAL_COUNTS'::text;
        RETURN;
      END IF;
    END IF;
  END IF;

  v_eff_retail := ROUND(p_offer_price / v_multibuy::numeric, 4);
  v_eff_content_units := v_resolved_pack::numeric;
  IF p_factory_bonus_paid_qty IS NOT NULL AND p_factory_bonus_free_qty IS NOT NULL THEN
    IF p_inner_pack_count IS NULL OR p_inner_pack_count = p_factory_bonus_paid_qty THEN
      v_eff_content_units := (p_factory_bonus_paid_qty + p_factory_bonus_free_qty)::numeric;
    END IF;
  END IF;

  IF p_each_size_value IS NOT NULL AND p_each_size_value > 0 AND v_each_unit IN ('kg', 'g') THEN
    v_total_measure := (CASE v_each_unit WHEN 'kg' THEN p_each_size_value ELSE p_each_size_value / 1000.0 END) * v_eff_content_units * v_multibuy::numeric;
    IF v_total_measure > 0 THEN
      v_per_base := ROUND(p_offer_price / v_total_measure, 4);
      RETURN QUERY SELECT v_per_base, 'kg'::text, v_eff_retail, ROUND(v_per_base / 10.0, 4)::numeric(12,4), 100, 'g'::text, 'packaged_weight_100g'::text, false, NULL::text;
      RETURN;
    END IF;
  ELSIF p_each_size_value IS NOT NULL AND p_each_size_value > 0 AND v_each_unit IN ('liter', 'ml') THEN
    v_total_measure := (CASE v_each_unit WHEN 'liter' THEN p_each_size_value ELSE p_each_size_value / 1000.0 END) * v_eff_content_units * v_multibuy::numeric;
    IF v_total_measure > 0 THEN
      v_per_base := ROUND(p_offer_price / v_total_measure, 4);
      RETURN QUERY SELECT v_per_base, 'liter'::text, v_eff_retail, ROUND(v_per_base / 10.0, 4)::numeric(12,4), 100, 'ml'::text, 'packaged_volume_100ml'::text, false, NULL::text;
      RETURN;
    END IF;
  ELSIF p_each_size_value IS NOT NULL AND p_each_size_value > 0 AND (v_each_unit = ANY(v_discrete_units)) AND p_each_size_value = TRUNC(p_each_size_value) THEN
    v_total_measure := p_each_size_value * v_eff_content_units * v_multibuy::numeric;
    IF v_total_measure > 1 OR v_each_unit <> 'piece' THEN
      v_per_base := ROUND(p_offer_price / v_total_measure, 4);
      RETURN QUERY SELECT v_per_base, v_each_unit, v_eff_retail, v_per_base, 1, v_each_unit, 'discrete_count_unit'::text, false, NULL::text;
      RETURN;
    END IF;
  END IF;

  RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, v_eff_retail, NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'MISSING_ESSENTIAL_MEASUREMENT'::text;
END;
$$;

-- 3. Update offer trigger function to normalize NEW.item_domain and pass it cleanly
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

  -- Unconditional Derived Price Authority (unless explicit migration/historical rollback restore GUC is active)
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
      NEW.item_domain
    );
    NEW.unit_price := v_ap.unit_price;
    NEW.unit_price_unit := v_ap.unit_price_unit;
  END IF;

  RETURN NEW;
END;
$$;

-- 4. Replace consumer view v_consumer_offers in place (preserves all 111 columns, grants, and get_consumer_offers_for_shopping_date)
CREATE OR REPLACE VIEW public.v_consumer_offers AS
 WITH base_offers AS (
         SELECT o_1.id,
            o_1.source_offer_id,
            o_1.source_revision,
            os.supermarket_id AS eff_supermarket_id,
            o_1.source_id,
            o_1.product_id,
            o_1.category_id,
            o_1.brand_id,
            o_1.brand_candidate_text,
            o_1.item_domain,
            o_1.title_ar,
            o_1.title_en,
            o_1.assortment_status,
            o_1.known_options,
            o_1.sale_unit_type,
            o_1.inner_pack_count,
            o_1.each_size_value,
            o_1.each_size_unit,
            o_1.total_content_value,
            o_1.total_content_unit,
            o_1.is_indivisible_sale_unit,
            o_1.offer_price,
            o_1.original_price,
            o_1.original_price_basis,
            o_1.price_basis,
            o_1.unit_price,
            o_1.unit_price_unit,
            o_1.promo_mechanic,
            o_1.catalog_match_status,
            o_1.source_page_number,
            o_1.published_at,
            o_1.created_at,
            o_1.updated_at,
            o_1.retailer_checkout_multibuy_qty,
            o_1.factory_bonus_paid_qty,
            o_1.factory_bonus_free_qty,
            COALESCE(o_1.override_location_scope, os.location_scope, 'national'::text) AS eff_location_scope,
                CASE
                    WHEN (o_1.override_location_scope = 'national'::text) THEN NULL::text
                    WHEN (o_1.override_location_scope = 'region'::text) THEN NULL::text
                    WHEN (o_1.override_location_scope = 'city'::text) THEN o_1.override_city_id
                    WHEN (os.location_scope = 'national'::text) THEN NULL::text
                    WHEN (os.location_scope = 'region'::text) THEN NULL::text
                    WHEN (os.location_scope = 'city'::text) THEN os.city_id
                    ELSE NULL::text
                END AS eff_city_id,
                CASE
                    WHEN (o_1.override_location_scope = 'national'::text) THEN NULL::text
                    WHEN (o_1.override_location_scope = 'region'::text) THEN o_1.override_region_id
                    WHEN (o_1.override_location_scope = 'city'::text) THEN COALESCE(o_1.override_region_id, o_city.region_id)
                    WHEN (os.location_scope = 'national'::text) THEN NULL::text
                    WHEN (os.location_scope = 'region'::text) THEN os.region_id
                    WHEN (os.location_scope = 'city'::text) THEN COALESCE(os.region_id, os_city.region_id)
                    ELSE NULL::text
                END AS eff_region_id,
            COALESCE(o_1.override_start_date, os.offer_start_date) AS eff_start_date,
            COALESCE(o_1.override_end_date, os.offer_end_date) AS eff_end_date,
            public.normalize_measurement_unit_code(o_1.each_size_unit) AS norm_each_unit,
            public.normalize_measurement_unit_code(o_1.total_content_unit) AS norm_total_unit,
            public.normalize_measurement_unit_code(o_1.unit_price_unit) AS norm_unit_price_unit,
            public.normalize_measurement_unit_code(o_1.sale_unit_type) AS norm_sale_unit_type
           FROM (((public.offers o_1
             JOIN public.offer_sources os ON ((os.id = o_1.source_id)))
             LEFT JOIN public.cities o_city ON ((o_city.id = o_1.override_city_id)))
             LEFT JOIN public.cities os_city ON ((os_city.id = os.city_id)))
          WHERE (o_1.status = 'published'::text)
        ), joined_catalog AS (
         SELECT b_1.id,
            b_1.source_offer_id,
            b_1.source_revision,
            b_1.eff_supermarket_id,
            b_1.source_id,
            b_1.product_id,
            b_1.category_id,
            b_1.brand_id,
            b_1.brand_candidate_text,
            b_1.item_domain,
            b_1.title_ar,
            b_1.title_en,
            b_1.assortment_status,
            b_1.known_options,
            b_1.sale_unit_type,
            b_1.inner_pack_count,
            b_1.each_size_value,
            b_1.each_size_unit,
            b_1.total_content_value,
            b_1.total_content_unit,
            b_1.is_indivisible_sale_unit,
            b_1.offer_price,
            b_1.original_price,
            b_1.original_price_basis,
            b_1.price_basis,
            b_1.unit_price,
            b_1.unit_price_unit,
            b_1.promo_mechanic,
            b_1.catalog_match_status,
            b_1.source_page_number,
            b_1.published_at,
            b_1.created_at,
            b_1.updated_at,
            b_1.retailer_checkout_multibuy_qty,
            b_1.factory_bonus_paid_qty,
            b_1.factory_bonus_free_qty,
            b_1.eff_location_scope,
            b_1.eff_city_id,
            b_1.eff_region_id,
            b_1.eff_start_date,
            b_1.eff_end_date,
            b_1.norm_each_unit,
            b_1.norm_total_unit,
            b_1.norm_unit_price_unit,
            b_1.norm_sale_unit_type,
            ((p.id IS NOT NULL) AND (COALESCE(p.is_active, true) = true) AND (p.verification_status = ANY (ARRAY['verified'::text, 'candidate'::text])) AND ((b_1.catalog_match_status = 'verified_linked'::text) OR (b_1.catalog_match_status = 'candidate_pending_review'::text))) AS p_link_eligible,
            ((b_1.catalog_match_status = 'verified_linked'::text) AND (p.id IS NOT NULL) AND (p.verification_status = 'verified'::text) AND (COALESCE(p.is_active, true) = true) AND (COALESCE(b_1.assortment_status, 'single_item'::text) <> ALL (ARRAY['multiple_variants'::text, 'ambiguous_alternatives'::text, 'unsplit_assortment'::text, 'indicated_with_conflict'::text, 'assortment_indicated'::text]))) AS exact_sku_eligible,
            p.category_id AS p_category_id,
            p.brand_id AS p_brand_id,
            p.brand_name AS p_brand_name,
            p.category_attributes AS p_category_attributes,
            p.product_form AS p_product_form,
            p.fat_content AS p_fat_content,
            p.approved_primary_image_id AS p_approved_primary_image_id
           FROM (base_offers b_1
             LEFT JOIN public.products p ON ((p.id = b_1.product_id)))
        ), calc AS (
         SELECT b_1.id,
            b_1.source_offer_id,
            b_1.source_revision,
            b_1.eff_supermarket_id,
            b_1.source_id,
            b_1.product_id,
            b_1.category_id,
            b_1.brand_id,
            b_1.brand_candidate_text,
            b_1.item_domain,
            b_1.title_ar,
            b_1.title_en,
            b_1.assortment_status,
            b_1.known_options,
            b_1.sale_unit_type,
            b_1.inner_pack_count,
            b_1.each_size_value,
            b_1.each_size_unit,
            b_1.total_content_value,
            b_1.total_content_unit,
            b_1.is_indivisible_sale_unit,
            b_1.offer_price,
            b_1.original_price,
            b_1.original_price_basis,
            b_1.price_basis,
            b_1.unit_price,
            b_1.unit_price_unit,
            b_1.promo_mechanic,
            b_1.catalog_match_status,
            b_1.source_page_number,
            b_1.published_at,
            b_1.created_at,
            b_1.updated_at,
            b_1.retailer_checkout_multibuy_qty,
            b_1.factory_bonus_paid_qty,
            b_1.factory_bonus_free_qty,
            b_1.eff_location_scope,
            b_1.eff_city_id,
            b_1.eff_region_id,
            b_1.eff_start_date,
            b_1.eff_end_date,
            b_1.norm_each_unit,
            b_1.norm_total_unit,
            b_1.norm_unit_price_unit,
            b_1.norm_sale_unit_type,
            b_1.p_link_eligible,
            b_1.exact_sku_eligible,
            b_1.p_category_id,
            b_1.p_brand_id,
            b_1.p_brand_name,
            b_1.p_category_attributes,
            b_1.p_product_form,
            b_1.p_fat_content,
            b_1.p_approved_primary_image_id,
            (ap.unit_price)::numeric(12,4) AS eff_unit_price,
            ap.unit_price_unit AS eff_unit_price_unit,
            (ap.effective_price_per_retail_unit)::numeric(12,4) AS eff_price_per_retail_unit,
            (ap.comparison_unit_price)::numeric(12,4) AS comp_unit_price,
            ap.comparison_denominator_qty AS comp_denom_qty,
            ap.comparison_denominator_unit AS comp_denom_unit,
            ap.comparison_denominator_basis AS comp_denom_basis,
            ((b_1.original_price IS NOT NULL) AND (b_1.original_price > b_1.offer_price) AND
                CASE
                    WHEN ((COALESCE(b_1.price_basis, ''::text) = ANY (ARRAY['buy_n'::text, 'buy_x_get_y_checkout'::text])) OR ((b_1.retailer_checkout_multibuy_qty IS NOT NULL) AND (b_1.retailer_checkout_multibuy_qty >= 2))) THEN (b_1.original_price_basis = 'checkout_total'::text)
                    ELSE (COALESCE(b_1.original_price_basis, ''::text) <> ALL (ARRAY['unknown'::text, 'incompatible'::text, 'single_retail_unit_for_multipack'::text]))
                END) AS has_comparable_discount
           FROM (joined_catalog b_1
             CROSS JOIN LATERAL public.compute_authoritative_offer_unit_pricing(
               b_1.offer_price,
               b_1.price_basis,
               b_1.norm_sale_unit_type,
               b_1.inner_pack_count,
               b_1.each_size_value,
               b_1.norm_each_unit,
               b_1.total_content_value,
               b_1.norm_total_unit,
               b_1.is_indivisible_sale_unit,
               b_1.assortment_status,
               b_1.retailer_checkout_multibuy_qty,
               b_1.factory_bonus_paid_qty,
               b_1.factory_bonus_free_qty,
               b_1.item_domain
             ) ap(unit_price, unit_price_unit, effective_price_per_retail_unit, comparison_unit_price, comparison_denominator_qty, comparison_denominator_unit, comparison_denominator_basis, is_price_suppressed, suppression_reason))
        )
 SELECT o.id,
    o.source_offer_id,
    o.source_revision,
    NULL::text AS semantic_checksum,
    'wifran.extractor.offer/2.0'::text AS contract_version,
    NULL::text AS compound_group_id,
    NULL::text AS supersedes_source_offer_id,
    o.eff_supermarket_id AS supermarket_id,
    s.name_ar AS supermarket_name_ar,
    s.name_en AS supermarket_name_en,
    s.slug AS supermarket_slug,
    s.code AS supermarket_code,
    s.logo_url AS supermarket_logo_url,
    o.eff_location_scope AS location_scope,
    o.eff_city_id AS city_id,
    c.name_ar AS city_name_ar,
    c.name_en AS city_name_en,
    c.code AS city_code,
    o.eff_region_id AS region_id,
    r.name_ar AS region_name_ar,
    r.name_en AS region_name_en,
    r.code AS region_code,
        CASE
            WHEN o.p_link_eligible THEN o.product_id
            ELSE NULL::bigint
        END AS product_id,
        CASE
            WHEN o.exact_sku_eligible THEN 'verified_sku'::text
            ELSE 'unresolved'::text
        END AS exact_identity_status,
        CASE
            WHEN o.p_link_eligible THEN COALESCE(o.category_id, o.p_category_id)
            ELSE o.category_id
        END AS category_id,
    cat.name_ar AS category_name_ar,
    cat.name_en AS category_name_en,
    cat.slug AS category_slug,
    NULL::text AS derived_subcategory_slug,
    NULL::text AS commodity_tag,
    o.item_domain,
        CASE
            WHEN o.p_link_eligible THEN COALESCE(o.brand_id, o.p_brand_id)
            ELSE o.brand_id
        END AS brand_id,
    b.name_ar AS brand_name_ar,
    COALESCE(b.name_en,
        CASE
            WHEN o.p_link_eligible THEN NULLIF(btrim(o.p_brand_name), ''::text)
            ELSE NULL::text
        END) AS brand_name_en,
        CASE
            WHEN ((o.p_link_eligible AND (NULLIF(btrim(o.p_brand_name), ''::text) IS NOT NULL)) OR (o.p_link_eligible AND ((b.name_en IS NOT NULL) OR (b.name_ar IS NOT NULL))) OR (NULLIF(btrim(o.brand_candidate_text), ''::text) IS NOT NULL)) THEN 'supported'::text
            ELSE 'unknown'::text
        END AS brand_state,
    COALESCE(o.brand_candidate_text,
        CASE
            WHEN o.p_link_eligible THEN NULLIF(btrim(o.p_brand_name), ''::text)
            ELSE NULL::text
        END) AS brand_candidate_text,
    o.title_ar,
    o.title_en,
    o.title_ar AS normalized_title_ar,
    lower(TRIM(BOTH FROM o.title_en)) AS normalized_title_en,
        CASE
            WHEN o.p_link_eligible THEN COALESCE(o.p_category_attributes, '{}'::jsonb)
            ELSE '{}'::jsonb
        END AS product_attributes,
    o.assortment_status,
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
    NULL::numeric(10,2) AS verified_non_member_price,
    'SAR'::text AS currency,
    o.price_basis,
    o.eff_unit_price AS unit_price,
    o.eff_unit_price_unit AS unit_price_unit,
    (
        CASE
            WHEN o.has_comparable_discount THEN (o.original_price - o.offer_price)
            ELSE NULL::numeric
        END)::numeric(10,2) AS discount_amount,
    (
        CASE
            WHEN o.has_comparable_discount THEN round((((o.original_price - o.offer_price) / o.original_price) * (100)::numeric), 2)
            ELSE NULL::numeric
        END)::numeric(5,2) AS discount_percentage,
    (
        CASE
            WHEN (LOWER(btrim(COALESCE(o.item_domain, ''::text))) <> 'grocery'::text) THEN NULL::numeric
            WHEN ((COALESCE(o.price_basis, ''::text) = 'buy_n'::text) AND (o.retailer_checkout_multibuy_qty IS NOT NULL) AND (o.retailer_checkout_multibuy_qty >= 2)) THEN round((o.offer_price / (o.retailer_checkout_multibuy_qty)::numeric), 4)
            WHEN (o.inner_pack_count > 1) THEN round((o.offer_price / (o.inner_pack_count)::numeric), 4)
            ELSE NULL::numeric
        END)::numeric(14,6) AS informational_inner_unit_price,
        CASE
            WHEN (o.comp_unit_price IS NOT NULL) THEN ((((round(o.comp_unit_price, 2))::text || ' ر.س / '::text) ||
            CASE
                WHEN (o.comp_denom_qty > 1) THEN ((o.comp_denom_qty)::text || ' '::text)
                ELSE ''::text
            END) ||
            CASE o.comp_denom_unit
                WHEN 'g'::text THEN 'جم'::text
                WHEN 'kg'::text THEN 'كجم'::text
                WHEN 'ml'::text THEN 'مل'::text
                WHEN 'liter'::text THEN 'لتر'::text
                WHEN 'piece'::text THEN 'حبة'::text
                WHEN 'egg'::text THEN 'بيضة'::text
                WHEN 'diaper'::text THEN 'حفاضة'::text
                WHEN 'capsule'::text THEN 'كبسولة'::text
                WHEN 'wash'::text THEN 'غسلة'::text
                WHEN 'sheet'::text THEN 'منديل'::text
                WHEN 'roll'::text THEN 'لفة'::text
                ELSE COALESCE(o.comp_denom_unit, ''::text)
            END)
            ELSE NULL::text
        END AS display_unit_price_label_ar,
        CASE
            WHEN (o.comp_unit_price IS NOT NULL) THEN ((((round(o.comp_unit_price, 2))::text || ' SAR / '::text) ||
            CASE
                WHEN (o.comp_denom_qty > 1) THEN (o.comp_denom_qty)::text
                ELSE ''::text
            END) ||
            CASE o.comp_denom_unit
                WHEN 'liter'::text THEN 'L'::text
                WHEN 'piece'::text THEN 'pc'::text
                ELSE COALESCE(o.comp_denom_unit, ''::text)
            END)
            ELSE NULL::text
        END AS display_unit_price_label_en,
    o.promo_mechanic,
        CASE
            WHEN ((o.factory_bonus_paid_qty IS NOT NULL) AND (o.factory_bonus_free_qty IS NOT NULL)) THEN ((((o.factory_bonus_paid_qty)::text || '+'::text) || (o.factory_bonus_free_qty)::text) || ' Free'::text)
            ELSE NULL::text
        END AS bonus_wording,
        CASE
            WHEN ((o.factory_bonus_paid_qty IS NOT NULL) AND (o.factory_bonus_free_qty IS NOT NULL)) THEN 'factory_packaged_bonus'::text
            ELSE 'not_applicable'::text
        END AS bonus_fulfillment,
    false AS is_loyalty_required,
    'unknown'::text AS loyalty_requirement,
    NULL::text AS quantity_limit,
    NULL::integer AS quantity_limit_value,
    NULL::text AS quantity_limit_unit,
    NULL::text AS quantity_limit_scope,
    COALESCE(odi.public_url, pi_primary.public_url) AS image_url,
    COALESCE(odi.storage_object_path, pi_primary.storage_object_path) AS storage_path,
    COALESCE(odi.public_url, pi_primary.public_url) AS thumbnail_url,
    COALESCE(odi.storage_object_path, pi_primary.storage_object_path) AS thumbnail_storage_path,
    COALESCE(odi.public_url, pi_primary.public_url) AS display_image_url,
        CASE
            WHEN (odi.public_url IS NOT NULL) THEN
            CASE
                WHEN ((odi.source_kind = ANY (ARRAY['promotional_leaflet_crop'::text, 'leaflet_crop'::text])) AND (o.assortment_status = 'single_item'::text) AND o.p_link_eligible) THEN 'exact_product'::text
                ELSE 'illustrative'::text
            END
            WHEN (pi_primary.public_url IS NOT NULL) THEN 'exact_product'::text
            ELSE NULL::text
        END AS display_image_kind,
        CASE
            WHEN (odi.public_url IS NOT NULL) THEN
            CASE
                WHEN ((odi.source_kind = ANY (ARRAY['promotional_leaflet_crop'::text, 'leaflet_crop'::text])) AND (o.assortment_status = 'single_item'::text)) THEN 'product_package'::text
                ELSE 'representative_assortment'::text
            END
            WHEN (pi_primary.public_url IS NOT NULL) THEN 'product_package'::text
            ELSE 'unverified'::text
        END AS card_image_subject_scope,
        CASE
            WHEN ((odi.public_url IS NOT NULL) OR (pi_primary.public_url IS NOT NULL)) THEN 'uploaded'::text
            ELSE 'pending'::text
        END AS card_image_upload_state,
        CASE
            WHEN (odi.public_url IS NOT NULL) THEN
            CASE
                WHEN ((odi.source_kind = ANY (ARRAY['promotional_leaflet_crop'::text, 'leaflet_crop'::text])) AND (o.assortment_status = 'single_item'::text)) THEN 'product_package'::text
                ELSE 'representative_assortment'::text
            END
            WHEN (pi_primary.public_url IS NOT NULL) THEN 'product_package'::text
            ELSE 'unverified'::text
        END AS thumbnail_subject_scope,
        CASE
            WHEN ((odi.public_url IS NOT NULL) OR (pi_primary.public_url IS NOT NULL)) THEN 'uploaded'::text
            ELSE 'pending'::text
        END AS thumbnail_upload_state,
    NULL::numeric(5,2) AS page_area_share_pct,
    (COALESCE(o.source_page_number, 1) = 1) AS is_front_page,
    false AS is_hero_offer,
    NULL::numeric(6,2) AS deal_score,
    NULL::text AS deal_label,
    o.eff_start_date AS offer_start_date,
    o.eff_end_date AS offer_end_date,
    o.eff_start_date AS valid_from,
    o.eff_end_date AS valid_to,
    'published'::text AS publication_status,
        CASE
            WHEN (o.eff_end_date IS NULL) THEN 'unknown'::text
            WHEN ((o.eff_start_date IS NOT NULL) AND (((now() AT TIME ZONE 'Asia/Riyadh'::text))::date < o.eff_start_date)) THEN 'upcoming'::text
            WHEN (((now() AT TIME ZONE 'Asia/Riyadh'::text))::date > o.eff_end_date) THEN 'expired'::text
            ELSE 'active'::text
        END AS temporal_lifecycle_state,
    jsonb_build_object('exact_product_comparison',
        CASE
            WHEN o.exact_sku_eligible THEN 'supported'::text
            ELSE 'blocked'::text
        END, 'unit_price_calculation',
        CASE
            WHEN (LOWER(btrim(COALESCE(o.item_domain, ''::text))) = 'grocery'::text AND o.comp_unit_price IS NOT NULL) THEN 'supported'::text
            ELSE 'blocked'::text
        END) AS scoped_assessments,
        CASE
            WHEN o.exact_sku_eligible THEN
            CASE
                WHEN ((odi.public_url IS NOT NULL) OR (pi_primary.public_url IS NOT NULL)) THEN ARRAY[]::text[]
                ELSE ARRAY['MEDIA_UPLOAD_PENDING'::text]
            END
            ELSE
            CASE
                WHEN ((odi.public_url IS NOT NULL) OR (pi_primary.public_url IS NOT NULL)) THEN ARRAY['COMPARISON_DISABLED_NO_VERIFIED_SKU'::text]
                ELSE ARRAY['COMPARISON_DISABLED_NO_VERIFIED_SKU'::text, 'MEDIA_UPLOAD_PENDING'::text]
            END
        END AS reason_codes,
    NULL::jsonb AS consumer_contract_v2,
    o.published_at,
    o.created_at,
    o.updated_at,
    o.source_id,
    o.retailer_checkout_multibuy_qty,
    o.factory_bonus_paid_qty,
    o.factory_bonus_free_qty,
    o.eff_price_per_retail_unit AS effective_price_per_retail_unit,
    o.comp_unit_price AS comparison_unit_price,
    o.comp_denom_qty AS comparison_denominator_qty,
    o.comp_denom_unit AS comparison_denominator_unit,
    o.comp_denom_basis AS comparison_denominator_basis,
        CASE
            WHEN o.p_link_eligible THEN o.p_product_form
            ELSE NULL::text
        END AS product_form,
        CASE
            WHEN o.p_link_eligible THEN o.p_fat_content
            ELSE NULL::text
        END AS fat_content,
        CASE
            WHEN o.p_link_eligible THEN o.p_approved_primary_image_id
            ELSE NULL::uuid
        END AS approved_primary_image_id,
    o.original_price_basis
   FROM (((((((calc o
     JOIN public.supermarkets s ON ((o.eff_supermarket_id = s.id)))
     LEFT JOIN public.categories cat ON ((
        CASE
            WHEN o.p_link_eligible THEN COALESCE(o.category_id, o.p_category_id)
            ELSE o.category_id
        END = cat.id)))
     LEFT JOIN public.cities c ON ((o.eff_city_id = c.id)))
     LEFT JOIN public.regions r ON ((o.eff_region_id = r.id)))
     LEFT JOIN public.brands b ON ((
        CASE
            WHEN o.p_link_eligible THEN COALESCE(o.brand_id, o.p_brand_id)
            ELSE o.brand_id
        END = b.id)))
     LEFT JOIN LATERAL ( SELECT pi_inner.id,
            pi_inner.product_id,
            pi_inner.role,
            pi_inner.storage_bucket,
            pi_inner.storage_object_path,
            pi_inner.public_url,
            pi_inner.mime_type,
            pi_inner.byte_size,
            pi_inner.content_sha256,
            pi_inner.source_url,
            pi_inner.normalized_source_url,
            pi_inner.approval_status,
            pi_inner.rights_basis,
            pi_inner.reviewed_by,
            pi_inner.reviewed_at,
            pi_inner.created_at,
            pi_inner.updated_at
           FROM public.product_images pi_inner
          WHERE ((pi_inner.product_id = o.product_id) AND (pi_inner.approval_status = 'approved'::text) AND (o.p_link_eligible = true) AND (((o.p_approved_primary_image_id IS NOT NULL) AND (pi_inner.id = o.p_approved_primary_image_id)) OR ((o.p_approved_primary_image_id IS NULL) AND (pi_inner.role = 'primary'::text))))
          ORDER BY (pi_inner.id = o.p_approved_primary_image_id) DESC NULLS LAST, pi_inner.created_at DESC, pi_inner.id DESC
         LIMIT 1) pi_primary ON (true))
     LEFT JOIN LATERAL ( SELECT odi_inner.id,
            odi_inner.offer_id,
            odi_inner.storage_bucket,
            odi_inner.storage_object_path,
            odi_inner.public_url,
            odi_inner.mime_type,
            odi_inner.byte_size,
            odi_inner.content_sha256,
            odi_inner.source_kind,
            odi_inner.source_url,
            odi_inner.normalized_source_url,
            odi_inner.visual_subject_key,
            odi_inner.approval_status,
            odi_inner.rights_basis,
            odi_inner.reviewed_by,
            odi_inner.reviewed_at,
            odi_inner.created_at,
            odi_inner.updated_at
           FROM public.offer_display_images odi_inner
          WHERE ((odi_inner.offer_id = o.id) AND (odi_inner.approval_status = 'approved'::text))
          ORDER BY odi_inner.reviewed_at DESC NULLS LAST, odi_inner.created_at DESC, odi_inner.id DESC
         LIMIT 1) odi ON (true));

-- Preserve explicit view grants (no-op if already granted)
GRANT SELECT ON public.v_consumer_offers TO anon, authenticated, service_role;

-- 5. Drop legacy 13-arg overload now that v_consumer_offers and fn_validate_offer_parent_inheritance use the 14-arg signature
DROP FUNCTION IF EXISTS public.compute_authoritative_offer_unit_pricing(
  numeric, text, text, integer, numeric, text, numeric, text, boolean, text, integer, integer, integer
);

COMMIT;
