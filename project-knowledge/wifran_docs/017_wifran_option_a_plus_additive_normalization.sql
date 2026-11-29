-- ============================================================================
-- Migration 017: Option A+ Revised Additive Normalization, Integrity & Security
-- ============================================================================
-- Scope: PHASE 1 (ADDITIVE ONLY — ZERO DESTRUCTIVE DROPS OF ACTIVE COLUMNS)
-- Preconditions: Migrations 001..016 applied cleanly.
-- Safe to run on populated databases; zero live execution without approval.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '60s';

-- ----------------------------------------------------------------------------
-- 1. Units, Taxonomies & Catalog Support Hardening
-- ----------------------------------------------------------------------------

-- 1.1 Seed canonical count/package unit codes missing from 001_seed_core_catalog.sql
INSERT INTO public.units (code, name_ar, name_en, symbol_ar, symbol_en, base_unit_code, conversion_to_base, is_active, sort_order)
VALUES
  ('egg', 'بيضة', 'Egg', 'بيضة', 'egg', 'piece', 1.0, true, 10),
  ('sheet', 'منديل / ورقة', 'Sheet', 'ورقة', 'sheet', 'piece', 1.0, true, 11),
  ('roll', 'رول / لفة', 'Roll', 'لفة', 'roll', 'piece', 1.0, true, 12)
ON CONFLICT (code) DO UPDATE SET
  base_unit_code = excluded.base_unit_code,
  conversion_to_base = excluded.conversion_to_base,
  is_active = excluded.is_active;

-- 1.2 Canonical unit helper function (normalizes raw synonyms to units.code)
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
    WHEN 'كجم' THEN 'kg'
    WHEN 'كيلو' THEN 'kg'
    WHEN 'كيلوجرام' THEN 'kg'
    WHEN 'g' THEN 'g'
    WHEN 'gm' THEN 'g'
    WHEN 'gram' THEN 'g'
    WHEN 'grams' THEN 'g'
    WHEN 'جم' THEN 'g'
    WHEN 'جرام' THEN 'g'
    WHEN 'l' THEN 'liter'
    WHEN 'lt' THEN 'liter'
    WHEN 'ltr' THEN 'liter'
    WHEN 'liter' THEN 'liter'
    WHEN 'litre' THEN 'liter'
    WHEN 'liters' THEN 'liter'
    WHEN 'لتر' THEN 'liter'
    WHEN 'ml' THEN 'ml'
    WHEN 'milliliter' THEN 'ml'
    WHEN 'millilitre' THEN 'ml'
    WHEN 'مل' THEN 'ml'
    WHEN 'ملل' THEN 'ml'
    WHEN 'pc' THEN 'piece'
    WHEN 'pcs' THEN 'piece'
    WHEN 'piece' THEN 'piece'
    WHEN 'pieces' THEN 'piece'
    WHEN 'each' THEN 'piece'
    WHEN 'item' THEN 'piece'
    WHEN 'حبة' THEN 'piece'
    WHEN 'قطعة' THEN 'piece'
    WHEN 'pack' THEN 'pack'
    WHEN 'packs' THEN 'pack'
    WHEN 'عبوة' THEN 'pack'
    WHEN 'باكيت' THEN 'pack'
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
    WHEN 'roll' THEN 'roll'
    WHEN 'rolls' THEN 'roll'
    ELSE LOWER(btrim(p_raw))
  END;
$$;

-- 1.2b Single Deterministic Authoritative PostgreSQL Commercial & Unit-Price Function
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
  p_factory_bonus_free_qty integer
)
RETURNS TABLE (
  unit_price numeric(12,4),
  unit_price_unit text,
  effective_price_per_retail_unit numeric(12,4),
  comparison_unit_price numeric(12,4),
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

-- 1.3 Categories: prevent self-parent loops, cyclic trees, and dangling unit types
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_categories_no_self_parent') THEN
    ALTER TABLE public.categories
      ADD CONSTRAINT chk_categories_no_self_parent
      CHECK (parent_id IS DISTINCT FROM id);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_categories_default_unit_type') THEN
    ALTER TABLE public.categories
      ADD CONSTRAINT fk_categories_default_unit_type
      FOREIGN KEY (default_unit_type) REFERENCES public.units(code) ON DELETE SET NULL
      NOT VALID;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.fn_prevent_category_cycle()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_has_cycle boolean := false;
BEGIN
  IF NEW.parent_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.parent_id = NEW.id THEN
    RAISE EXCEPTION 'Category % cannot be its own parent.', NEW.id;
  END IF;

  WITH RECURSIVE ancestors AS (
    SELECT id, parent_id, 1 AS depth
    FROM public.categories
    WHERE id = NEW.parent_id
    UNION ALL
    SELECT c.id, c.parent_id, a.depth + 1
    FROM public.categories c
    JOIN ancestors a ON a.parent_id = c.id
    WHERE a.depth < 32
  )
  SELECT EXISTS (SELECT 1 FROM ancestors WHERE id = NEW.id OR depth >= 32)
    INTO v_has_cycle;

  IF v_has_cycle THEN
    RAISE EXCEPTION 'Cyclic or excessively deep category hierarchy detected for category %.', NEW.id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_category_cycle ON public.categories;
CREATE TRIGGER trg_prevent_category_cycle
BEFORE INSERT OR UPDATE OF parent_id ON public.categories
FOR EACH ROW EXECUTE FUNCTION public.fn_prevent_category_cycle();

-- 1.4 Brands: case/diacritic normalized key + explicit alias table
ALTER TABLE public.brands
  ADD COLUMN IF NOT EXISTS normalized_key text;

CREATE UNIQUE INDEX IF NOT EXISTS uq_brands_normalized_key
  ON public.brands (normalized_key)
  WHERE normalized_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.brand_aliases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id uuid NOT NULL REFERENCES public.brands(id) ON DELETE CASCADE,
  alias_text text NOT NULL,
  normalized_alias_key text NOT NULL,
  language text,
  source text DEFAULT 'migration_backfill',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_brand_aliases_normalized_key
  ON public.brand_aliases (normalized_alias_key);

CREATE INDEX IF NOT EXISTS idx_brand_aliases_brand_id
  ON public.brand_aliases (brand_id);

-- 1.5 Product aliases: scoped normalized uniqueness per product (idempotent on re-run)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'normalize_alias_key' AND pronamespace = 'public'::regnamespace) THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'product_aliases' AND indexname = 'uq_product_aliases_product_norm'
    ) THEN
      CREATE UNIQUE INDEX uq_product_aliases_product_norm
        ON public.product_aliases (product_id, public.normalize_alias_key(alias_text))
        WHERE public.normalize_alias_key(alias_text) IS NOT NULL;
    END IF;
  END IF;
END $$;

-- 1.6 Fix audit_logs.entity_id incompatible uuid type for bigint/text PK entities
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'audit_logs'
      AND column_name = 'entity_id' AND data_type = 'uuid'
  ) THEN
    ALTER TABLE public.audit_logs ALTER COLUMN entity_id TYPE text USING entity_id::text;
  END IF;
END $$;

-- 1.7 Cities & supermarket_regions integrity
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_cities_region_id') THEN
    ALTER TABLE public.cities
      ADD CONSTRAINT fk_cities_region_id
      FOREIGN KEY (region_id) REFERENCES public.regions(id) ON DELETE RESTRICT
      NOT VALID;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.fn_sync_supermarket_region_from_city()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_city_region_id text;
BEGIN
  IF NEW.city_id IS NOT NULL THEN
    SELECT c.region_id INTO v_city_region_id FROM public.cities c WHERE c.id = NEW.city_id;
    IF v_city_region_id IS NULL THEN
      RAISE EXCEPTION 'City % has no valid parent region_id.', NEW.city_id;
    END IF;
    IF NEW.region_id IS NOT NULL AND NEW.region_id <> v_city_region_id THEN
      RAISE EXCEPTION 'supermarket_regions.region_id (%) conflicts with city % parent region_id (%).',
        NEW.region_id, NEW.city_id, v_city_region_id;
    END IF;
    NEW.region_id := v_city_region_id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_supermarket_region_from_city ON public.supermarket_regions;
CREATE TRIGGER trg_sync_supermarket_region_from_city
BEFORE INSERT OR UPDATE ON public.supermarket_regions
FOR EACH ROW EXECUTE FUNCTION public.fn_sync_supermarket_region_from_city();

-- ----------------------------------------------------------------------------
-- 2. Authoritative Products & Image Integrity (Composite FK + Lifecycle Triggers)
-- ----------------------------------------------------------------------------

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS product_form text,
  ADD COLUMN IF NOT EXISTS fat_content text,
  ADD COLUMN IF NOT EXISTS category_attributes jsonb NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_products_category_attributes_obj') THEN
    ALTER TABLE public.products
      ADD CONSTRAINT chk_products_category_attributes_obj
      CHECK (jsonb_typeof(category_attributes) = 'object');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_product_images_id_product') THEN
    ALTER TABLE public.product_images
      ADD CONSTRAINT uq_product_images_id_product UNIQUE (id, product_id);
  END IF;

  -- Clean any pre-existing invalid approved_primary_image_id pointers before adding composite FK
  UPDATE public.products p
  SET approved_primary_image_id = NULL
  WHERE p.approved_primary_image_id IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM public.product_images pi
      WHERE pi.id = p.approved_primary_image_id
        AND pi.product_id = p.id
    );

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_products_approved_primary_image_same_product') THEN
    ALTER TABLE public.products
      ADD CONSTRAINT fk_products_approved_primary_image_same_product
      FOREIGN KEY (approved_primary_image_id, id)
      REFERENCES public.product_images (id, product_id)
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$;

-- Enforce one approved display image per offer deterministically
CREATE UNIQUE INDEX IF NOT EXISTS uq_offer_display_images_one_approved_per_offer
  ON public.offer_display_images (offer_id)
  WHERE approval_status = 'approved';

-- Relax source_url & normalized_source_url NOT NULL on product_images for operator/catalog-approved uploads without third-party URL
ALTER TABLE public.product_images
  ALTER COLUMN source_url DROP NOT NULL,
  ALTER COLUMN normalized_source_url DROP NOT NULL;

CREATE OR REPLACE FUNCTION public.fn_validate_product_primary_image()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_pi record;
BEGIN
  IF NEW.approved_primary_image_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT id, product_id, approval_status
    INTO v_pi
  FROM public.product_images
  WHERE id = NEW.approved_primary_image_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'approved_primary_image_id % does not exist in product_images.', NEW.approved_primary_image_id;
  END IF;

  IF v_pi.product_id IS DISTINCT FROM NEW.id THEN
    RAISE EXCEPTION 'approved_primary_image_id % belongs to product %, not product %.',
      NEW.approved_primary_image_id, v_pi.product_id, NEW.id;
  END IF;

  IF v_pi.approval_status <> 'approved' THEN
    RAISE EXCEPTION 'approved_primary_image_id % must have approval_status = approved (got %).',
      NEW.approved_primary_image_id, v_pi.approval_status;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_product_primary_image ON public.products;
CREATE TRIGGER trg_validate_product_primary_image
BEFORE INSERT OR UPDATE OF approved_primary_image_id ON public.products
FOR EACH ROW EXECUTE FUNCTION public.fn_validate_product_primary_image();

-- Ensure deleting, reassigning, or revoking approval on product_images never leaves a stale pointer on products
CREATE OR REPLACE FUNCTION public.fn_protect_product_approved_primary_image()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_replacement_id uuid;
  v_candidate_count integer;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT COUNT(*), MIN(id::text)::uuid
      INTO v_candidate_count, v_replacement_id
    FROM public.product_images
    WHERE product_id = OLD.product_id
      AND id <> OLD.id
      AND role = 'primary'
      AND approval_status = 'approved';

    UPDATE public.products
    SET approved_primary_image_id = CASE WHEN v_candidate_count = 1 THEN v_replacement_id ELSE NULL END
    WHERE approved_primary_image_id = OLD.id;

    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND (
    NEW.approval_status IS DISTINCT FROM 'approved'
    OR NEW.product_id IS DISTINCT FROM OLD.product_id
  ) THEN
    SELECT COUNT(*), MIN(id::text)::uuid
      INTO v_candidate_count, v_replacement_id
    FROM public.product_images
    WHERE product_id = OLD.product_id
      AND id <> OLD.id
      AND role = 'primary'
      AND approval_status = 'approved';

    UPDATE public.products
    SET approved_primary_image_id = CASE WHEN v_candidate_count = 1 THEN v_replacement_id ELSE NULL END
    WHERE approved_primary_image_id = OLD.id;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_product_approved_primary_image ON public.product_images;
CREATE TRIGGER trg_protect_product_approved_primary_image
BEFORE DELETE OR UPDATE OF product_id, approval_status ON public.product_images
FOR EACH ROW EXECUTE FUNCTION public.fn_protect_product_approved_primary_image();

-- ----------------------------------------------------------------------------
-- 3. Authoritative Parent Leaflet Ownership (public.offer_sources)
-- ----------------------------------------------------------------------------

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_offer_sources_dates') THEN
    ALTER TABLE public.offer_sources
      ADD CONSTRAINT chk_offer_sources_dates
      CHECK (
        offer_end_date IS NULL
        OR offer_start_date IS NULL
        OR offer_end_date >= offer_start_date
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_offer_sources_location_scope') THEN
    ALTER TABLE public.offer_sources
      ADD CONSTRAINT chk_offer_sources_location_scope
      CHECK (location_scope IN ('national', 'region', 'city'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_offer_sources_location_tuple') THEN
    ALTER TABLE public.offer_sources
      ADD CONSTRAINT chk_offer_sources_location_tuple
      CHECK (
        location_scope IS NULL
        OR (location_scope = 'national' AND city_id IS NULL AND region_id IS NULL)
        OR (location_scope = 'region' AND region_id IS NOT NULL AND city_id IS NULL)
        OR (location_scope = 'city' AND city_id IS NOT NULL)
      );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.fn_sync_offer_sources_fields()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- Authoritative canonical columns are leaflet_title, offer_start_date, offer_end_date.
  -- Detect conflicting simultaneous writes, otherwise mirror canonical -> legacy read-compat fields.
  IF TG_OP = 'INSERT' THEN
    IF NEW.leaflet_title IS NOT NULL AND NEW.title IS NOT NULL AND NEW.leaflet_title IS DISTINCT FROM NEW.title THEN
      RAISE EXCEPTION 'Conflicting leaflet_title (%) and legacy title (%) on offer_sources INSERT.', NEW.leaflet_title, NEW.title;
    END IF;
    IF NEW.offer_start_date IS NOT NULL AND NEW.valid_from IS NOT NULL AND NEW.offer_start_date IS DISTINCT FROM NEW.valid_from THEN
      RAISE EXCEPTION 'Conflicting offer_start_date (%) and legacy valid_from (%) on offer_sources INSERT.', NEW.offer_start_date, NEW.valid_from;
    END IF;
    IF NEW.offer_end_date IS NOT NULL AND NEW.valid_to IS NOT NULL AND NEW.offer_end_date IS DISTINCT FROM NEW.valid_to THEN
      RAISE EXCEPTION 'Conflicting offer_end_date (%) and legacy valid_to (%) on offer_sources INSERT.', NEW.offer_end_date, NEW.valid_to;
    END IF;
  ELSE
    -- On UPDATE, if canonical changed, overwrite legacy; if only legacy changed, promote to canonical; if both changed differently, fail.
    IF NEW.leaflet_title IS DISTINCT FROM OLD.leaflet_title AND NEW.title IS DISTINCT FROM OLD.title AND NEW.leaflet_title IS DISTINCT FROM NEW.title THEN
      RAISE EXCEPTION 'Conflicting update to leaflet_title (%) and title (%).', NEW.leaflet_title, NEW.title;
    END IF;
    IF NEW.offer_start_date IS DISTINCT FROM OLD.offer_start_date AND NEW.valid_from IS DISTINCT FROM OLD.valid_from AND NEW.offer_start_date IS DISTINCT FROM NEW.valid_from THEN
      RAISE EXCEPTION 'Conflicting update to offer_start_date (%) and valid_from (%).', NEW.offer_start_date, NEW.valid_from;
    END IF;
    IF NEW.offer_end_date IS DISTINCT FROM OLD.offer_end_date AND NEW.valid_to IS DISTINCT FROM OLD.valid_to AND NEW.offer_end_date IS DISTINCT FROM NEW.valid_to THEN
      RAISE EXCEPTION 'Conflicting update to offer_end_date (%) and valid_to (%).', NEW.offer_end_date, NEW.valid_to;
    END IF;
  END IF;

  IF NEW.leaflet_title IS NULL AND NEW.title IS NOT NULL THEN
    NEW.leaflet_title := NEW.title;
  ELSIF NEW.leaflet_title IS NOT NULL THEN
    NEW.title := NEW.leaflet_title;
  END IF;

  IF NEW.offer_start_date IS NULL AND NEW.valid_from IS NOT NULL THEN
    NEW.offer_start_date := NEW.valid_from;
  ELSIF TG_OP = 'UPDATE' AND NEW.valid_from IS DISTINCT FROM OLD.valid_from AND NEW.offer_start_date IS NOT DISTINCT FROM OLD.offer_start_date THEN
    NEW.offer_start_date := NEW.valid_from;
  ELSIF NEW.offer_start_date IS NOT NULL THEN
    NEW.valid_from := NEW.offer_start_date;
  END IF;

  IF NEW.offer_end_date IS NULL AND NEW.valid_to IS NOT NULL THEN
    NEW.offer_end_date := NEW.valid_to;
  ELSIF TG_OP = 'UPDATE' AND NEW.valid_to IS DISTINCT FROM OLD.valid_to AND NEW.offer_end_date IS NOT DISTINCT FROM OLD.offer_end_date THEN
    NEW.offer_end_date := NEW.valid_to;
  ELSIF NEW.offer_end_date IS NOT NULL THEN
    NEW.valid_to := NEW.offer_end_date;
  END IF;

  IF NEW.location_scope = 'city' AND NEW.city_id IS NOT NULL THEN
    SELECT c.region_id INTO NEW.region_id FROM public.cities c WHERE c.id = NEW.city_id;
  END IF;

  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_offer_sources_fields ON public.offer_sources;
CREATE TRIGGER trg_sync_offer_sources_fields
BEFORE INSERT OR UPDATE ON public.offer_sources
FOR EACH ROW EXECUTE FUNCTION public.fn_sync_offer_sources_fields();

-- Re-validate all child offer exceptions whenever parent offer_sources metadata changes
CREATE OR REPLACE FUNCTION public.fn_revalidate_children_on_offer_source_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_parent_start date := COALESCE(NEW.offer_start_date, NEW.valid_from);
  v_parent_end date := COALESCE(NEW.offer_end_date, NEW.valid_to);
  v_bad_offer record;
BEGIN
  FOR v_bad_offer IN
    SELECT
      o.id,
      o.override_start_date,
      o.override_end_date,
      COALESCE(o.override_start_date, v_parent_start) AS eff_start,
      COALESCE(o.override_end_date, v_parent_end) AS eff_end
    FROM public.offers o
    WHERE o.source_id = NEW.id
  LOOP
    IF v_bad_offer.override_start_date IS NOT NULL AND v_parent_start IS NOT NULL AND v_bad_offer.override_start_date < v_parent_start THEN
      RAISE EXCEPTION 'Parent offer_sources start date (%) invalidates child offer % override_start_date (%).',
        v_parent_start, v_bad_offer.id, v_bad_offer.override_start_date;
    END IF;
    IF v_bad_offer.override_end_date IS NOT NULL AND v_parent_end IS NOT NULL AND v_bad_offer.override_end_date > v_parent_end THEN
      RAISE EXCEPTION 'Parent offer_sources end date (%) invalidates child offer % override_end_date (%).',
        v_parent_end, v_bad_offer.id, v_bad_offer.override_end_date;
    END IF;
    IF v_bad_offer.eff_start IS NOT NULL AND v_bad_offer.eff_end IS NOT NULL AND v_bad_offer.eff_end < v_bad_offer.eff_start THEN
      RAISE EXCEPTION 'Parent offer_sources update produces inverted effective date window (%..%) on child offer %.',
        v_bad_offer.eff_start, v_bad_offer.eff_end, v_bad_offer.id;
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_revalidate_children_on_offer_source_update ON public.offer_sources;
CREATE TRIGGER trg_revalidate_children_on_offer_source_update
AFTER UPDATE OF supermarket_id, offer_start_date, offer_end_date, valid_from, valid_to, location_scope, city_id, region_id ON public.offer_sources
FOR EACH ROW EXECUTE FUNCTION public.fn_revalidate_children_on_offer_source_update();

CREATE INDEX IF NOT EXISTS idx_offer_sources_supermarket_dates
  ON public.offer_sources (supermarket_id, offer_start_date, offer_end_date);

-- ----------------------------------------------------------------------------
-- 4. Promotional Offer Commercial Extensions, Exceptions & Stale-Price Guard
-- ----------------------------------------------------------------------------

ALTER TABLE public.offers
  ADD COLUMN IF NOT EXISTS retailer_checkout_multibuy_qty integer,
  ADD COLUMN IF NOT EXISTS factory_bonus_paid_qty integer,
  ADD COLUMN IF NOT EXISTS factory_bonus_free_qty integer,
  ADD COLUMN IF NOT EXISTS original_price_basis text,
  ADD COLUMN IF NOT EXISTS override_start_date date,
  ADD COLUMN IF NOT EXISTS override_end_date date,
  ADD COLUMN IF NOT EXISTS override_location_scope text,
  ADD COLUMN IF NOT EXISTS override_region_id text REFERENCES public.regions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS override_city_id text REFERENCES public.cities(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_offers_checkout_multibuy_qty') THEN
    ALTER TABLE public.offers
      ADD CONSTRAINT chk_offers_checkout_multibuy_qty
      CHECK (retailer_checkout_multibuy_qty IS NULL OR retailer_checkout_multibuy_qty >= 2);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_offers_factory_bonus_pair') THEN
    ALTER TABLE public.offers
      ADD CONSTRAINT chk_offers_factory_bonus_pair
      CHECK (
        (factory_bonus_paid_qty IS NULL AND factory_bonus_free_qty IS NULL)
        OR (
          factory_bonus_paid_qty IS NOT NULL
          AND factory_bonus_free_qty IS NOT NULL
          AND factory_bonus_paid_qty > 0
          AND factory_bonus_free_qty > 0
        )
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_offers_original_price_basis') THEN
    ALTER TABLE public.offers
      ADD CONSTRAINT chk_offers_original_price_basis
      CHECK (
        original_price_basis IS NULL
        OR original_price_basis IN ('checkout_total', 'per_retail_unit', 'per_kg', 'per_liter', 'unknown')
      );
  END IF;

  -- Non-NULL buy_n requirement (NOT VALID during phase 1 until 018 repairs Lurpak/Puck)
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_offers_buy_n_requires_qty') THEN
    ALTER TABLE public.offers
      ADD CONSTRAINT chk_offers_buy_n_requires_qty
      CHECK (
        COALESCE(price_basis, '') NOT IN ('buy_n', 'buy_x_get_y_checkout')
        OR (retailer_checkout_multibuy_qty IS NOT NULL AND retailer_checkout_multibuy_qty >= 2)
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_offers_override_dates') THEN
    ALTER TABLE public.offers
      ADD CONSTRAINT chk_offers_override_dates
      CHECK (
        override_end_date IS NULL
        OR override_start_date IS NULL
        OR override_end_date >= override_start_date
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_offers_override_location_scope') THEN
    ALTER TABLE public.offers
      ADD CONSTRAINT chk_offers_override_location_scope
      CHECK (override_location_scope IS NULL OR override_location_scope IN ('national', 'region', 'city'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_offers_override_scope_tuple') THEN
    ALTER TABLE public.offers
      ADD CONSTRAINT chk_offers_override_scope_tuple
      CHECK (
        (override_location_scope IS NULL AND override_region_id IS NULL AND override_city_id IS NULL)
        OR (override_location_scope = 'national' AND override_region_id IS NULL AND override_city_id IS NULL)
        OR (override_location_scope = 'region' AND override_region_id IS NOT NULL AND override_city_id IS NULL)
        OR (override_location_scope = 'city' AND override_city_id IS NOT NULL)
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_offers_verified_linked_has_product') THEN
    ALTER TABLE public.offers
      ADD CONSTRAINT chk_offers_verified_linked_has_product
      CHECK (catalog_match_status <> 'verified_linked' OR product_id IS NOT NULL)
      NOT VALID;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_offers_last_publish_op') THEN
    ALTER TABLE public.offers
      ADD CONSTRAINT fk_offers_last_publish_op
      FOREIGN KEY (last_publish_operation_id)
      REFERENCES public.publication_operations(publish_operation_id)
      ON DELETE SET NULL;
  END IF;
END $$;

-- Authoritative DB-level unit-price & parent-inheritance validator/synchronizer
CREATE OR REPLACE FUNCTION public.fn_validate_offer_parent_inheritance()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_src record;
  v_parent_start date;
  v_parent_end date;
  v_eff_start date;
  v_eff_end date;
  v_ap record;
BEGIN
  IF NEW.override_location_scope = 'city' AND NEW.override_city_id IS NOT NULL THEN
    SELECT c.region_id INTO NEW.override_region_id FROM public.cities c WHERE c.id = NEW.override_city_id;
  END IF;

  IF NEW.source_id IS NOT NULL THEN
    SELECT id, supermarket_id, source_document_id, pdf_sha256,
           offer_start_date, offer_end_date, valid_from, valid_to,
           location_scope, region_id, city_id
      INTO v_src
    FROM public.offer_sources
    WHERE id = NEW.source_id;

    IF FOUND THEN
      IF v_src.supermarket_id IS NOT NULL AND NEW.supermarket_id IS DISTINCT FROM v_src.supermarket_id THEN
        RAISE EXCEPTION 'Offer supermarket_id (%) must match parent offer_sources.supermarket_id (%).',
          NEW.supermarket_id, v_src.supermarket_id;
      END IF;

      v_parent_start := COALESCE(v_src.offer_start_date, v_src.valid_from);
      v_parent_end := COALESCE(v_src.offer_end_date, v_src.valid_to);

      IF NEW.override_start_date IS NOT NULL AND v_parent_start IS NOT NULL AND NEW.override_start_date < v_parent_start THEN
        RAISE EXCEPTION 'Offer override_start_date (%) cannot precede parent leaflet start (%).',
          NEW.override_start_date, v_parent_start;
      END IF;

      IF NEW.override_end_date IS NOT NULL AND v_parent_end IS NOT NULL AND NEW.override_end_date > v_parent_end THEN
        RAISE EXCEPTION 'Offer override_end_date (%) cannot exceed parent leaflet end (%).',
          NEW.override_end_date, v_parent_end;
      END IF;

      v_eff_start := COALESCE(NEW.override_start_date, v_parent_start, NEW.offer_start_date);
      v_eff_end := COALESCE(NEW.override_end_date, v_parent_end, NEW.offer_end_date);
      IF v_eff_start IS NOT NULL AND v_eff_end IS NOT NULL AND v_eff_end < v_eff_start THEN
        RAISE EXCEPTION 'Effective offer interval (%..%) is invalid.', v_eff_start, v_eff_end;
      END IF;

      -- During Phase 1-3 transition, keep legacy offers columns aligned with parent/override authority when null
      IF NULLIF(btrim(NEW.source_document_id), '') IS NULL AND v_src.source_document_id IS NOT NULL THEN
        NEW.source_document_id := v_src.source_document_id;
      END IF;
      IF NULLIF(btrim(NEW.source_pdf_sha256), '') IS NULL AND v_src.pdf_sha256 IS NOT NULL THEN
        NEW.source_pdf_sha256 := v_src.pdf_sha256;
      END IF;
      IF NEW.offer_start_date IS NULL THEN
        NEW.offer_start_date := v_eff_start;
      END IF;
      IF NEW.offer_end_date IS NULL THEN
        NEW.offer_end_date := v_eff_end;
      END IF;
      IF NEW.location_scope IS NULL THEN
        NEW.location_scope := COALESCE(NEW.override_location_scope, v_src.location_scope, 'national');
      END IF;
    END IF;
  END IF;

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
      NEW.factory_bonus_free_qty
    );
    NEW.unit_price := v_ap.unit_price;
    NEW.unit_price_unit := v_ap.unit_price_unit;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_offer_parent_inheritance ON public.offers;
CREATE TRIGGER trg_validate_offer_parent_inheritance
BEFORE INSERT OR UPDATE ON public.offers
FOR EACH ROW EXECUTE FUNCTION public.fn_validate_offer_parent_inheritance();

-- Propagate catalog product packaging changes to linked active offers so derived prices never go stale
CREATE OR REPLACE FUNCTION public.fn_propagate_product_packaging_to_offers()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF COALESCE(current_setting('wifran.migration_rollback_mode', true), 'false') = 'true'
     OR COALESCE(current_setting('wifran.historical_undo_restore', true), 'false') = 'true'
  THEN
    RETURN NEW;
  END IF;

  IF NEW.each_size_value IS DISTINCT FROM OLD.each_size_value
     OR NEW.each_size_unit IS DISTINCT FROM OLD.each_size_unit
     OR NEW.inner_pack_count IS DISTINCT FROM OLD.inner_pack_count
     OR NEW.sale_unit_type IS DISTINCT FROM OLD.sale_unit_type
  THEN
    UPDATE public.offers o
    SET
      each_size_value = CASE WHEN COALESCE(o.price_basis, '') IN ('per_kg', 'per_liter') THEN o.each_size_value ELSE NEW.each_size_value END,
      each_size_unit = CASE WHEN COALESCE(o.price_basis, '') IN ('per_kg', 'per_liter') THEN o.each_size_unit ELSE public.normalize_measurement_unit_code(NEW.each_size_unit) END,
      inner_pack_count = CASE WHEN COALESCE(o.price_basis, '') IN ('per_kg', 'per_liter') THEN o.inner_pack_count ELSE NEW.inner_pack_count END,
      sale_unit_type = CASE WHEN COALESCE(o.price_basis, '') IN ('per_kg', 'per_liter') OR NEW.sale_unit_type IS NULL THEN o.sale_unit_type ELSE public.normalize_measurement_unit_code(NEW.sale_unit_type) END
    WHERE o.product_id = NEW.id
      AND o.status IN ('published', 'approved')
      AND COALESCE(o.assortment_status, '') NOT IN ('multiple_variants', 'ambiguous_alternatives', 'unsplit_assortment', 'indicated_with_conflict', 'assortment_indicated');
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_recalculate_linked_offers_on_product_update ON public.products;
CREATE TRIGGER trg_recalculate_linked_offers_on_product_update
AFTER UPDATE OF each_size_value, each_size_unit, inner_pack_count, sale_unit_type ON public.products
FOR EACH ROW EXECUTE FUNCTION public.fn_propagate_product_packaging_to_offers();

CREATE INDEX IF NOT EXISTS idx_offers_source_id ON public.offers (source_id);

-- ----------------------------------------------------------------------------
-- 5. User Tables Integrity (Positive Checks & WITH CHECK RLS)
-- ----------------------------------------------------------------------------

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_shopping_list_items_positive_qty') THEN
    ALTER TABLE public.shopping_list_items
      ADD CONSTRAINT chk_shopping_list_items_positive_qty
      CHECK (quantity > 0);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_watched_items_positive_size') THEN
    ALTER TABLE public.watched_items
      ADD CONSTRAINT chk_watched_items_positive_size
      CHECK (preferred_pack_size_value IS NULL OR preferred_pack_size_value > 0);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_watched_items_positive_target_price') THEN
    ALTER TABLE public.watched_items
      ADD CONSTRAINT chk_watched_items_positive_target_price
      CHECK (target_price IS NULL OR target_price > 0);
  END IF;
END $$;

DROP POLICY IF EXISTS "Allow users to manage own shopping list items" ON public.shopping_list_items;
CREATE POLICY "Allow users to manage own shopping list items"
  ON public.shopping_list_items
  FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM public.shopping_lists
      WHERE public.shopping_lists.id = shopping_list_id
        AND public.shopping_lists.user_id = auth.uid()
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.shopping_lists
      WHERE public.shopping_lists.id = shopping_list_id
        AND public.shopping_lists.user_id = auth.uid()
    )
  );

-- ----------------------------------------------------------------------------
-- 6. Publication Journal Compatibility & Evidence-Based Repair Audit Ledger
-- ----------------------------------------------------------------------------

ALTER TABLE public.publication_operations
  ADD COLUMN IF NOT EXISTS journal_schema_version text NOT NULL DEFAULT 'wifran.journal/1.0',
  ADD COLUMN IF NOT EXISTS migration_compatibility_metadata jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.publication_journal_mutations
  ADD COLUMN IF NOT EXISTS journal_schema_version text NOT NULL DEFAULT 'wifran.journal/1.0',
  ADD COLUMN IF NOT EXISTS migration_compatibility_metadata jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS public.migration_applied_repairs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  migration_id text NOT NULL,
  sequence_no integer NOT NULL,
  table_name text NOT NULL,
  record_pk text NOT NULL,
  action_type text NOT NULL CHECK (action_type IN ('insert', 'update')),
  pre_state jsonb,
  post_state jsonb,
  repair_reason text,
  reverted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_migration_applied_repairs_lookup
  ON public.migration_applied_repairs (migration_id, reverted_at, sequence_no);

ALTER TABLE public.migration_applied_repairs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.migration_applied_repairs FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.migration_applied_repairs TO service_role;

-- ----------------------------------------------------------------------------
-- 7. Security, Obsolete Routine Cleanup & Privilege Hardening
-- ----------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.approve_product_alias_atomic(uuid, text, text, text, boolean);
DROP FUNCTION IF EXISTS public.approve_product_alias_atomic(bigint, text, text, text);
DROP FUNCTION IF EXISTS public.build_sanitized_consumer_contract_v2(jsonb);
DROP FUNCTION IF EXISTS public.build_sanitized_consumer_contract_v2(jsonb, text);
DROP FUNCTION IF EXISTS public.build_sanitized_consumer_contract_v2(jsonb, text, text);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'enforce_issue_report_user_id' AND pronamespace = 'public'::regnamespace) THEN
    ALTER FUNCTION public.enforce_issue_report_user_id() SET search_path = public, pg_temp;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'prevent_profile_privilege_escalation' AND pronamespace = 'public'::regnamespace) THEN
    ALTER FUNCTION public.prevent_profile_privilege_escalation() SET search_path = public, pg_temp;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'update_updated_at_column' AND pronamespace = 'public'::regnamespace) THEN
    ALTER FUNCTION public.update_updated_at_column() SET search_path = public, pg_temp;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'fn_prevent_product_id_update' AND pronamespace = 'public'::regnamespace) THEN
    ALTER FUNCTION public.fn_prevent_product_id_update() SET search_path = public, pg_temp;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'is_admin' AND pronamespace = 'public'::regnamespace) THEN
    ALTER FUNCTION public.is_admin() SET search_path = public, pg_temp;
  END IF;
END $$;

ALTER TABLE public.offer_status_history ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow public read offer history" ON public.offer_status_history;
DROP POLICY IF EXISTS "Allow admins read offer history" ON public.offer_status_history;
CREATE POLICY "Allow admins read offer history"
  ON public.offer_status_history
  FOR SELECT
  USING (public.is_admin());

REVOKE ALL ON public.offer_status_history FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.offer_status_history TO service_role;

ALTER TABLE public.offer_revision_snapshots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.offer_revision_snapshots FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.offer_revision_snapshots TO service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'get_offer_revision_history_summary' AND pronamespace = 'public'::regnamespace) THEN
    REVOKE ALL ON FUNCTION public.get_offer_revision_history_summary(text) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.get_offer_revision_history_summary(text) TO service_role;
  END IF;
END $$;

-- Drop broad public base-table SELECT policy on offers (consumers read strictly via v_consumer_offers)
DROP POLICY IF EXISTS "Allow public select active published offers" ON public.offers;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON
  public.cities,
  public.regions,
  public.supermarkets,
  public.supermarket_regions,
  public.categories,
  public.brands,
  public.brand_aliases,
  public.units,
  public.products,
  public.product_aliases,
  public.product_images,
  public.offer_display_images,
  public.offer_sources,
  public.offers,
  public.legacy_id_crosswalk,
  public.audit_logs
  FROM PUBLIC, anon, authenticated;

REVOKE SELECT ON public.offers, public.audit_logs, public.publication_operations, public.publication_journal_mutations, public.publication_duplicate_skips, public.publication_storage_operations FROM PUBLIC, anon, authenticated;

GRANT SELECT ON
  public.cities,
  public.regions,
  public.supermarkets,
  public.supermarket_regions,
  public.categories,
  public.brands,
  public.brand_aliases,
  public.units,
  public.products,
  public.product_aliases,
  public.product_images,
  public.offer_display_images,
  public.offer_sources,
  public.legacy_id_crosswalk
  TO anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.profiles,
  public.saved_offers,
  public.watched_items,
  public.shopping_lists,
  public.shopping_list_items
  TO authenticated;

GRANT INSERT ON public.app_events, public.issue_reports TO anon, authenticated;
GRANT SELECT ON public.issue_reports TO authenticated;

REVOKE ALL ON FUNCTION public.normalize_measurement_unit_code(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.normalize_measurement_unit_code(text) TO anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.compute_authoritative_offer_unit_pricing(numeric, text, text, integer, numeric, text, numeric, text, boolean, text, integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.compute_authoritative_offer_unit_pricing(numeric, text, text, integer, numeric, text, numeric, text, boolean, text, integer, integer, integer) TO anon, authenticated, service_role;

DO $$
BEGIN
  ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON ROUTINES FROM anon, authenticated;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
EXCEPTION
  WHEN insufficient_privilege THEN
    RAISE NOTICE 'Skipping global ALTER DEFAULT PRIVILEGES due to non-owner role; verify manually under postgres owner.';
END $$;

-- ----------------------------------------------------------------------------
-- 8. Enhanced Consumer View (98 Preserved Columns + Option A+ Appended 99..110)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE VIEW public.v_consumer_offers
WITH (security_invoker = false)
AS
WITH base_offers AS (
  SELECT
    o.id,
    o.source_offer_id,
    o.source_revision,
    COALESCE(os.supermarket_id, o.supermarket_id) AS eff_supermarket_id,
    o.source_id,
    o.product_id,
    o.category_id,
    o.brand_id,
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
    o.unit_price,
    o.unit_price_unit,
    o.promo_mechanic,
    o.catalog_match_status,
    o.source_page_number,
    o.published_at,
    o.created_at,
    o.updated_at,
    o.retailer_checkout_multibuy_qty,
    o.factory_bonus_paid_qty,
    o.factory_bonus_free_qty,
    -- Atomic geo inheritance: offer override scope overrides parent completely (never mixes parent city + override region)
    COALESCE(o.override_location_scope, os.location_scope, o.location_scope, 'national') AS eff_location_scope,
    CASE
      WHEN o.override_location_scope = 'national' THEN NULL::text
      WHEN o.override_location_scope = 'region' THEN NULL::text
      WHEN o.override_location_scope = 'city' THEN o.override_city_id
      WHEN os.id IS NOT NULL AND os.location_scope = 'national' THEN NULL::text
      WHEN os.id IS NOT NULL AND os.location_scope = 'region' THEN NULL::text
      WHEN os.id IS NOT NULL AND os.location_scope = 'city' THEN os.city_id
      ELSE o.city_id
    END AS eff_city_id,
    CASE
      WHEN o.override_location_scope = 'national' THEN NULL::text
      WHEN o.override_location_scope = 'region' THEN o.override_region_id
      WHEN o.override_location_scope = 'city' THEN COALESCE(o.override_region_id, o_city.region_id)
      WHEN os.id IS NOT NULL AND os.location_scope = 'national' THEN NULL::text
      WHEN os.id IS NOT NULL AND os.location_scope = 'region' THEN os.region_id
      WHEN os.id IS NOT NULL AND os.location_scope = 'city' THEN COALESCE(os.region_id, os_city.region_id)
      ELSE COALESCE(o.region_id, o_city.region_id)
    END AS eff_region_id,
    -- Authoritative temporal inheritance
    COALESCE(o.override_start_date, os.offer_start_date, os.valid_from, o.offer_start_date) AS eff_start_date,
    COALESCE(o.override_end_date, os.offer_end_date, os.valid_to, o.offer_end_date) AS eff_end_date,
    public.normalize_measurement_unit_code(o.each_size_unit) AS norm_each_unit,
    public.normalize_measurement_unit_code(o.total_content_unit) AS norm_total_unit,
    public.normalize_measurement_unit_code(o.unit_price_unit) AS norm_unit_price_unit,
    public.normalize_measurement_unit_code(o.sale_unit_type) AS norm_sale_unit_type
  FROM public.offers o
  LEFT JOIN public.offer_sources os ON os.id = o.source_id
  LEFT JOIN public.cities o_city ON o_city.id = COALESCE(o.override_city_id, o.city_id)
  LEFT JOIN public.cities os_city ON os_city.id = os.city_id
  WHERE o.status = 'published'
),
joined_catalog AS (
  SELECT
    b.*,
    p.id AS raw_p_id,
    p.verification_status AS raw_p_verification_status,
    p.is_active AS raw_p_is_active,
    (
      p.id IS NOT NULL
      AND COALESCE(p.is_active, true) = true
      AND p.verification_status IN ('verified', 'candidate')
      AND (
        b.catalog_match_status = 'verified_linked'
        OR b.catalog_match_status = 'candidate_pending_review'
      )
    ) AS p_link_eligible,
    (
      b.catalog_match_status = 'verified_linked'
      AND p.id IS NOT NULL
      AND p.verification_status = 'verified'
      AND COALESCE(p.is_active, true) = true
      AND COALESCE(b.assortment_status, 'single_item') NOT IN ('multiple_variants', 'ambiguous_alternatives', 'unsplit_assortment', 'indicated_with_conflict', 'assortment_indicated')
    ) AS exact_sku_eligible,
    p.category_id AS p_category_id,
    p.brand_id AS p_brand_id,
    p.brand_name AS p_brand_name,
    p.category_attributes AS p_category_attributes,
    p.product_form AS p_product_form,
    p.fat_content AS p_fat_content,
    p.approved_primary_image_id AS p_approved_primary_image_id
  FROM base_offers b
  LEFT JOIN public.products p ON p.id = b.product_id
),
calc AS (
  SELECT
    b.*,
    ap.unit_price::numeric(12,4) AS eff_unit_price,
    ap.unit_price_unit AS eff_unit_price_unit,
    ap.effective_price_per_retail_unit::numeric(12,4) AS eff_price_per_retail_unit,
    ap.comparison_unit_price::numeric(12,4) AS comp_unit_price,
    ap.comparison_denominator_qty AS comp_denom_qty,
    ap.comparison_denominator_unit AS comp_denom_unit,
    ap.comparison_denominator_basis AS comp_denom_basis,
    (
      b.original_price IS NOT NULL
      AND b.original_price > b.offer_price
      AND (
        COALESCE(b.price_basis, '') NOT IN ('buy_n', 'buy_x_get_y_checkout')
        OR b.original_price_basis = 'checkout_total'
      )
    ) AS has_comparable_discount
  FROM joined_catalog b
  CROSS JOIN LATERAL public.compute_authoritative_offer_unit_pricing(
    b.offer_price,
    b.price_basis,
    b.norm_sale_unit_type,
    b.inner_pack_count,
    b.each_size_value,
    b.norm_each_unit,
    b.total_content_value,
    b.norm_total_unit,
    b.is_indivisible_sale_unit,
    b.assortment_status,
    b.retailer_checkout_multibuy_qty,
    b.factory_bonus_paid_qty,
    b.factory_bonus_free_qty
  ) AS ap
)
SELECT
  -- 1..7: Identifiers & Core Versioning
  o.id,
  o.source_offer_id,
  o.source_revision,
  NULL::text AS semantic_checksum,
  'wifran.extractor.offer/2.0'::text AS contract_version,
  NULL::text AS compound_group_id,
  NULL::text AS supersedes_source_offer_id,

  -- 8..13: Supermarket Details (inherited from parent offer_sources when linked)
  o.eff_supermarket_id AS supermarket_id,
  s.name_ar AS supermarket_name_ar,
  s.name_en AS supermarket_name_en,
  s.slug AS supermarket_slug,
  s.code AS supermarket_code,
  s.logo_url AS supermarket_logo_url,

  -- 14..22: Effective Geography (inherited from offer_sources unless explicitly overridden)
  o.eff_location_scope AS location_scope,
  o.eff_city_id AS city_id,
  c.name_ar AS city_name_ar,
  c.name_en AS city_name_en,
  c.code AS city_code,
  o.eff_region_id AS region_id,
  r.name_ar AS region_name_ar,
  r.name_en AS region_name_en,
  r.code AS region_code,

  -- 23..24: Master Product ID & Aligned Exact-SKU Status
  CASE
    WHEN o.p_link_eligible THEN o.product_id
    ELSE NULL
  END AS product_id,
  CASE
    WHEN o.exact_sku_eligible THEN 'verified_sku'::text
    ELSE 'unresolved'::text
  END AS exact_identity_status,

  -- 25..31: Taxonomy (ineligible/rejected products never leak canonical category attributes)
  CASE WHEN o.p_link_eligible THEN COALESCE(o.category_id, o.p_category_id) ELSE o.category_id END AS category_id,
  cat.name_ar AS category_name_ar,
  cat.name_en AS category_name_en,
  cat.slug AS category_slug,
  NULL::text AS derived_subcategory_slug,
  NULL::text AS commodity_tag,
  o.item_domain,

  -- 32..36: Brand Governance (preserve candidate evidence cleanly; block rejected/inactive canonical leakage)
  CASE WHEN o.p_link_eligible THEN COALESCE(o.brand_id, o.p_brand_id) ELSE o.brand_id END AS brand_id,
  b.name_ar AS brand_name_ar,
  COALESCE(b.name_en, CASE WHEN o.p_link_eligible THEN NULLIF(btrim(o.p_brand_name), '') ELSE NULL END) AS brand_name_en,
  CASE
    WHEN (o.p_link_eligible AND NULLIF(btrim(o.p_brand_name), '') IS NOT NULL)
      OR (o.p_link_eligible AND (b.name_en IS NOT NULL OR b.name_ar IS NOT NULL))
      OR NULLIF(btrim(o.brand_candidate_text), '') IS NOT NULL
      THEN 'supported'::text
    ELSE 'unknown'::text
  END AS brand_state,
  COALESCE(o.brand_candidate_text, CASE WHEN o.p_link_eligible THEN NULLIF(btrim(o.p_brand_name), '') ELSE NULL END) AS brand_candidate_text,

  -- 37..41: Bilingual Titles & Product Attributes
  o.title_ar,
  o.title_en,
  o.title_ar AS normalized_title_ar,
  LOWER(TRIM(o.title_en)) AS normalized_title_en,
  CASE WHEN o.p_link_eligible THEN COALESCE(o.p_category_attributes, '{}'::jsonb) ELSE '{}'::jsonb END AS product_attributes,

  -- 42..49: Assortment & Normalized Quantity Semantics
  o.assortment_status,
  o.known_options,
  COALESCE(o.norm_sale_unit_type, o.sale_unit_type) AS sale_unit_type,
  o.inner_pack_count,
  o.each_size_value,
  COALESCE(o.norm_each_unit, o.each_size_unit) AS each_size_unit,
  o.total_content_value,
  COALESCE(o.norm_total_unit, o.total_content_unit) AS total_content_unit,
  o.is_indivisible_sale_unit,

  -- 50..62: Pricing & Dynamic Comparison Denominator Policy
  o.offer_price,
  o.original_price AS source_reported_original_price,
  NULL::numeric(10,2) AS verified_non_member_price,
  'SAR'::text AS currency,
  o.price_basis,
  o.eff_unit_price AS unit_price,
  o.eff_unit_price_unit AS unit_price_unit,
  (CASE
    WHEN o.has_comparable_discount THEN (o.original_price - o.offer_price)
    ELSE NULL
  END)::numeric(10,2) AS discount_amount,
  (CASE
    WHEN o.has_comparable_discount THEN ROUND(((o.original_price - o.offer_price) / o.original_price) * 100, 2)
    ELSE NULL
  END)::numeric(5,2) AS discount_percentage,
  (CASE
    WHEN COALESCE(o.price_basis, '') = 'buy_n'
      AND o.retailer_checkout_multibuy_qty IS NOT NULL
      AND o.retailer_checkout_multibuy_qty >= 2
      THEN ROUND(o.offer_price / o.retailer_checkout_multibuy_qty, 4)
    WHEN o.inner_pack_count > 1 THEN ROUND(o.offer_price / o.inner_pack_count, 4)
    ELSE NULL
  END)::numeric(14,6) AS informational_inner_unit_price,
  CASE
    WHEN o.comp_unit_price IS NOT NULL THEN (
      ROUND(o.comp_unit_price, 2)::text || ' ر.س / ' ||
      CASE WHEN o.comp_denom_qty > 1 THEN o.comp_denom_qty::text || ' ' ELSE '' END ||
      CASE o.comp_denom_unit
        WHEN 'g' THEN 'جم' WHEN 'kg' THEN 'كجم' WHEN 'ml' THEN 'مل' WHEN 'liter' THEN 'لتر'
        WHEN 'piece' THEN 'حبة' WHEN 'egg' THEN 'بيضة' WHEN 'diaper' THEN 'حفاضة'
        WHEN 'capsule' THEN 'كبسولة' WHEN 'wash' THEN 'غسلة' WHEN 'sheet' THEN 'منديل'
        WHEN 'roll' THEN 'لفة' ELSE COALESCE(o.comp_denom_unit, '')
      END
    )
    ELSE NULL
  END AS display_unit_price_label_ar,
  CASE
    WHEN o.comp_unit_price IS NOT NULL THEN (
      ROUND(o.comp_unit_price, 2)::text || ' SAR / ' ||
      CASE WHEN o.comp_denom_qty > 1 THEN o.comp_denom_qty::text ELSE '' END ||
      CASE o.comp_denom_unit WHEN 'liter' THEN 'L' WHEN 'piece' THEN 'pc' ELSE COALESCE(o.comp_denom_unit, '') END
    )
    ELSE NULL
  END AS display_unit_price_label_en,

  -- 63..71: Promotion Mechanics & Limits
  o.promo_mechanic,
  CASE
    WHEN o.factory_bonus_paid_qty IS NOT NULL AND o.factory_bonus_free_qty IS NOT NULL
      THEN o.factory_bonus_paid_qty::text || '+' || o.factory_bonus_free_qty::text || ' Free'
    ELSE NULL::text
  END AS bonus_wording,
  CASE
    WHEN o.factory_bonus_paid_qty IS NOT NULL AND o.factory_bonus_free_qty IS NOT NULL
      THEN 'factory_packaged_bonus'::text
    ELSE 'not_applicable'::text
  END AS bonus_fulfillment,
  false::boolean AS is_loyalty_required,
  'unknown'::text AS loyalty_requirement,
  NULL::text AS quantity_limit,
  NULL::integer AS quantity_limit_value,
  NULL::text AS quantity_limit_unit,
  NULL::text AS quantity_limit_scope,

  -- 72..75: Visual Evidence & Image Precedence (ODI > approved primary PI)
  COALESCE(odi.public_url, pi_primary.public_url) AS image_url,
  COALESCE(odi.storage_object_path, pi_primary.storage_object_path) AS storage_path,
  COALESCE(odi.public_url, pi_primary.public_url) AS thumbnail_url,
  COALESCE(odi.storage_object_path, pi_primary.storage_object_path) AS thumbnail_storage_path,

  -- 76..81: Media Classification & Provenance
  COALESCE(odi.public_url, pi_primary.public_url) AS display_image_url,
  CASE
    WHEN odi.public_url IS NOT NULL THEN
      CASE
        WHEN odi.source_kind IN ('promotional_leaflet_crop', 'leaflet_crop')
          AND o.assortment_status = 'single_item'
          AND o.p_link_eligible
          THEN 'exact_product'::text
        ELSE 'illustrative'::text
      END
    WHEN pi_primary.public_url IS NOT NULL THEN 'exact_product'::text
    ELSE NULL
  END AS display_image_kind,
  CASE
    WHEN odi.public_url IS NOT NULL THEN
      CASE
        WHEN odi.source_kind IN ('promotional_leaflet_crop', 'leaflet_crop')
          AND o.assortment_status = 'single_item'
          THEN 'product_package'::text
        ELSE 'representative_assortment'::text
      END
    WHEN pi_primary.public_url IS NOT NULL THEN 'product_package'::text
    ELSE 'unverified'::text
  END AS card_image_subject_scope,
  CASE
    WHEN odi.public_url IS NOT NULL OR pi_primary.public_url IS NOT NULL THEN 'uploaded'::text
    ELSE 'pending'::text
  END AS card_image_upload_state,
  CASE
    WHEN odi.public_url IS NOT NULL THEN
      CASE
        WHEN odi.source_kind IN ('promotional_leaflet_crop', 'leaflet_crop')
          AND o.assortment_status = 'single_item'
          THEN 'product_package'::text
        ELSE 'representative_assortment'::text
      END
    WHEN pi_primary.public_url IS NOT NULL THEN 'product_package'::text
    ELSE 'unverified'::text
  END AS thumbnail_subject_scope,
  CASE
    WHEN odi.public_url IS NOT NULL OR pi_primary.public_url IS NOT NULL THEN 'uploaded'::text
    ELSE 'pending'::text
  END AS thumbnail_upload_state,

  -- 82..86: Prominence & Placement
  NULL::numeric(5,2) AS page_area_share_pct,
  (COALESCE(o.source_page_number, 1) = 1) AS is_front_page,
  false::boolean AS is_hero_offer,
  NULL::numeric(6,2) AS deal_score,
  NULL::text AS deal_label,

  -- 87..92: Effective Temporal Validity & Lifecycle
  o.eff_start_date AS offer_start_date,
  o.eff_end_date AS offer_end_date,
  o.eff_start_date AS valid_from,
  o.eff_end_date AS valid_to,
  'published'::text AS publication_status,
  CASE
    WHEN o.eff_end_date IS NULL THEN 'unknown'::text
    WHEN o.eff_start_date IS NOT NULL AND (now() AT TIME ZONE 'Asia/Riyadh')::date < o.eff_start_date THEN 'upcoming'::text
    WHEN (now() AT TIME ZONE 'Asia/Riyadh')::date > o.eff_end_date THEN 'expired'::text
    ELSE 'active'::text
  END AS temporal_lifecycle_state,

  -- 93..95: Scoped Assessments, Reason Codes & Contract v2
  jsonb_build_object(
    'exact_product_comparison',
    CASE
      WHEN o.exact_sku_eligible THEN 'supported'
      ELSE 'blocked'
    END,
    'unit_price_calculation',
    CASE
      WHEN o.comp_unit_price IS NOT NULL THEN 'supported'
      ELSE 'blocked'
    END
  ) AS scoped_assessments,
  CASE
    WHEN o.exact_sku_eligible THEN
      CASE
        WHEN odi.public_url IS NOT NULL OR pi_primary.public_url IS NOT NULL THEN ARRAY[]::text[]
        ELSE ARRAY['MEDIA_UPLOAD_PENDING']::text[]
      END
    ELSE
      CASE
        WHEN odi.public_url IS NOT NULL OR pi_primary.public_url IS NOT NULL THEN ARRAY['COMPARISON_DISABLED_NO_VERIFIED_SKU']::text[]
        ELSE ARRAY['COMPARISON_DISABLED_NO_VERIFIED_SKU', 'MEDIA_UPLOAD_PENDING']::text[]
      END
  END AS reason_codes,
  NULL::jsonb AS consumer_contract_v2,

  -- 96..98: Timestamps
  o.published_at,
  o.created_at,
  o.updated_at,

  -- 99..110: Appended Option A+ Normalized Fields (110 columns total)
  o.source_id,
  o.retailer_checkout_multibuy_qty,
  o.factory_bonus_paid_qty,
  o.factory_bonus_free_qty,
  o.eff_price_per_retail_unit AS effective_price_per_retail_unit,
  o.comp_unit_price AS comparison_unit_price,
  o.comp_denom_qty AS comparison_denominator_qty,
  o.comp_denom_unit AS comparison_denominator_unit,
  o.comp_denom_basis AS comparison_denominator_basis,
  CASE WHEN o.p_link_eligible THEN o.p_product_form ELSE NULL END AS product_form,
  CASE WHEN o.p_link_eligible THEN o.p_fat_content ELSE NULL END AS fat_content,
  CASE WHEN o.p_link_eligible THEN o.p_approved_primary_image_id ELSE NULL END AS approved_primary_image_id

FROM calc o
JOIN public.supermarkets s ON o.eff_supermarket_id = s.id
LEFT JOIN public.categories cat ON (CASE WHEN o.p_link_eligible THEN COALESCE(o.category_id, o.p_category_id) ELSE o.category_id END) = cat.id
LEFT JOIN public.cities c ON o.eff_city_id = c.id
LEFT JOIN public.regions r ON o.eff_region_id = r.id
LEFT JOIN public.brands b ON (CASE WHEN o.p_link_eligible THEN COALESCE(o.brand_id, o.p_brand_id) ELSE o.brand_id END) = b.id
LEFT JOIN LATERAL (
  SELECT pi_inner.*
  FROM public.product_images pi_inner
  WHERE pi_inner.product_id = o.product_id
    AND pi_inner.approval_status = 'approved'
    AND o.p_link_eligible = true
    AND (
      (o.p_approved_primary_image_id IS NOT NULL AND pi_inner.id = o.p_approved_primary_image_id)
      OR (o.p_approved_primary_image_id IS NULL AND pi_inner.role = 'primary')
    )
  ORDER BY (pi_inner.id = o.p_approved_primary_image_id) DESC NULLS LAST, pi_inner.created_at DESC, pi_inner.id DESC
  LIMIT 1
) pi_primary ON true
LEFT JOIN LATERAL (
  SELECT odi_inner.*
  FROM public.offer_display_images odi_inner
  WHERE odi_inner.offer_id = o.id
    AND odi_inner.approval_status = 'approved'
  ORDER BY odi_inner.reviewed_at DESC NULLS LAST, odi_inner.created_at DESC, odi_inner.id DESC
  LIMIT 1
) odi ON true;

GRANT SELECT ON public.v_consumer_offers TO anon, authenticated;

-- ----------------------------------------------------------------------------
-- 9. Honest Schema Readiness RPC (No Hardcoded Booleans for Retired Objects)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.check_wifran_schema_readiness()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'schema_era', 'option_a_plus_017_018',
    'has_migration_009_alias_proposals', EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'product_alias_proposals'
    ),
    'legacy_alias_proposals_retired', (
      NOT EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'product_alias_proposals'
      )
      AND EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'product_aliases'
      )
      AND EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'audit_logs'
      )
    ),
    'has_migration_009_alias_audit', EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'audit_logs'
    ),
    'has_migration_009_approve_fn', EXISTS (
      SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'approve_product_alias_atomic'
    ),
    'has_migration_010_pub_ops', EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'publication_operations'
    ),
    'has_migration_010_journal_mutations', EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'publication_journal_mutations'
    ),
    'has_migration_010_duplicate_skips', EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'publication_duplicate_skips'
    ),
    'has_migration_010_storage_ops', EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'publication_storage_operations'
    ),
    'has_consumer_view_v_consumer_offers', EXISTS (
      SELECT 1 FROM information_schema.views
      WHERE table_schema = 'public' AND table_name = 'v_consumer_offers'
    ),
    'has_parent_offer_sources', (
      EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'source_id'
      )
      AND EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'offer_sources' AND column_name = 'source_document_id'
      )
      AND EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'offer_sources' AND column_name = 'pdf_sha256'
      )
    ),
    'has_offers_source_document_col', EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'source_document_id'
    ),
    'has_offers_source_unique_idx', EXISTS (
      SELECT 1 FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'offers' AND indexdef ILIKE '%UNIQUE%source_offer_id%'
    ),
    'has_offer_sources_unique_doc_id', EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'uq_offer_sources_source_document_id'
        AND conrelid = 'public.offer_sources'::regclass
    ),
    'has_option_a_plus_multibuy_col', EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'retailer_checkout_multibuy_qty'
    ),
    'has_option_a_plus_override_cols', EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'override_location_scope'
    ),
    'has_option_a_plus_brand_aliases', EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'brand_aliases'
    ),
    'has_approved_primary_image_fk', EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'fk_products_approved_primary_image_same_product'
        AND conrelid = 'public.products'::regclass
    ),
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
      EXISTS (
        SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = 'compute_authoritative_offer_unit_pricing'
      )
      AND EXISTS (
        SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE c.relname = 'offers' AND t.tgname = 'trg_validate_offer_parent_inheritance'
      )
      AND EXISTS (
        SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE c.relname = 'products' AND t.tgname = 'trg_recalculate_linked_offers_on_product_update'
      )
    ),
    'has_option_a_plus_constraints', (
      EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_offers_checkout_multibuy_qty')
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_offers_factory_bonus_pair')
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_offers_override_scope_tuple')
    ),
    'has_consumer_contract_columns', (
      SELECT COUNT(*) = 10 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'v_consumer_offers'
        AND column_name = ANY(ARRAY[
          'source_id', 'retailer_checkout_multibuy_qty', 'factory_bonus_paid_qty', 'factory_bonus_free_qty',
          'effective_price_per_retail_unit', 'comparison_unit_price', 'comparison_denominator_qty',
          'comparison_denominator_unit', 'comparison_denominator_basis', 'approved_primary_image_id'
        ])
    ),
    'has_phase4_retired_legacy_duplicates', false
  );
$$;

REVOKE ALL ON FUNCTION public.check_wifran_schema_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_wifran_schema_readiness() TO service_role;

COMMIT;
