-- ============================================================================
-- Migration 028: WPR-007F Final Schema Normalization & Single-Source-of-Truth
-- ============================================================================
-- Preconditions:
--   - Target catalog/offer/operational-history tables must be EMPTY (clean pre-launch DB).
--   - Retained reference data (175 taxonomy v1.0 categories, 16 supermarkets,
--     25 cities, 5 regions, units) and permanent sequences (products_id_seq)
--     are preserved intact.
--
-- Amendments Enforced:
--   1. Classification & brand inheritance: offers.category_id/brand_id renamed
--      to exception_category_id/exception_brand_id and forbidden (MUST be NULL)
--      on single-product linked offers via DEFERRABLE INITIALLY DEFERRED trigger;
--      heterogeneous assortments never arbitrarily inherit member #1 category/brand.
--   2. Commercial snapshot independence & derived unit pricing: stored outputs
--      (unit_price, unit_price_unit, unit_price_status, unit_price_suppression_reason)
--      removed from offers and derived live in v_consumer_offers while keeping
--      advertised commercial offer inputs independent of product edits.
--   3. Lossless resolution semantics: offers.resolution_scope ('single'|'assortment'|
--      'bundle'|'unknown') & offers.resolution_coverage retained authoritatively
--      alongside offers.assortment_status; duplicated scope/coverage/category_id
--      removed from offer_product_associations while keeping source_identity_correction
--      & resolution_note directly on associations (and batch/op provenance in journal).
--   4. 3-state loyalty inheritance: offers.loyalty_requirement made NULLABLE so NULL
--      inherits offer_sources.default_loyalty_requirement while explicit 'unknown'
--      preserves uncertainty and never converts to 'not_required'.
--   5. Moderation separation: products.verification_status renamed to
--      moderation_status ('clear'|'disputed'|'rejected') default 'clear', completely
--      independent of WPR identity_type/identity_quality.
--   6. Clean dependency retirement without DROP CASCADE.
--   7. Epochs incremented so pre-028 WPR sessions re-export cleanly against 028.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ----------------------------------------------------------------------------
-- 1. Fail-Closed Clean-Database Preconditions
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_prod_cnt bigint;
  v_offer_cnt bigint;
  v_brand_cnt bigint;
  v_assoc_cnt bigint;
  v_src_cnt bigint;
  v_rev_cnt bigint;
  v_hist_cnt bigint;
  v_audit_cnt bigint;
  v_repairs_cnt bigint;
  v_active_tax_cnt integer;
  v_legacy_cat_cnt integer;
BEGIN
  SELECT COUNT(*) INTO v_prod_cnt FROM public.products;
  SELECT COUNT(*) INTO v_offer_cnt FROM public.offers;
  SELECT COUNT(*) INTO v_brand_cnt FROM public.brands;
  SELECT COUNT(*) INTO v_assoc_cnt FROM public.offer_product_associations;
  SELECT COUNT(*) INTO v_src_cnt FROM public.offer_sources;

  IF v_prod_cnt > 0 OR v_offer_cnt > 0 OR v_brand_cnt > 0 OR v_assoc_cnt > 0 OR v_src_cnt > 0 THEN
    RAISE EXCEPTION
      'MIGRATION_028_PRECONDITION_FAILED: Clean-database normalization requires empty catalog/offer tables (products=%, offers=%, brands=%, associations=%, sources=%).',
      v_prod_cnt, v_offer_cnt, v_brand_cnt, v_assoc_cnt, v_src_cnt;
  END IF;

  IF to_regclass('public.offer_revision_snapshots') IS NOT NULL THEN
    EXECUTE 'SELECT COUNT(*) FROM public.offer_revision_snapshots' INTO v_rev_cnt;
    IF v_rev_cnt > 0 THEN
      RAISE EXCEPTION 'MIGRATION_028_PRECONDITION_FAILED: offer_revision_snapshots has % rows.', v_rev_cnt;
    END IF;
  END IF;
  IF to_regclass('public.offer_status_history') IS NOT NULL THEN
    EXECUTE 'SELECT COUNT(*) FROM public.offer_status_history' INTO v_hist_cnt;
    IF v_hist_cnt > 0 THEN
      RAISE EXCEPTION 'MIGRATION_028_PRECONDITION_FAILED: offer_status_history has % rows.', v_hist_cnt;
    END IF;
  END IF;
  IF to_regclass('public.audit_logs') IS NOT NULL THEN
    EXECUTE 'SELECT COUNT(*) FROM public.audit_logs' INTO v_audit_cnt;
    IF v_audit_cnt > 0 THEN
      RAISE EXCEPTION 'MIGRATION_028_PRECONDITION_FAILED: audit_logs has % rows.', v_audit_cnt;
    END IF;
  END IF;
  IF to_regclass('public.migration_applied_repairs') IS NOT NULL THEN
    EXECUTE 'SELECT COUNT(*) FROM public.migration_applied_repairs' INTO v_repairs_cnt;
    IF v_repairs_cnt > 0 THEN
      RAISE EXCEPTION 'MIGRATION_028_PRECONDITION_FAILED: migration_applied_repairs has % rows.', v_repairs_cnt;
    END IF;
  END IF;

  SELECT
    COUNT(*) FILTER (WHERE is_active = true AND taxonomy_id IS NOT NULL),
    COUNT(*) FILTER (WHERE taxonomy_id IS NULL)
    INTO v_active_tax_cnt, v_legacy_cat_cnt
  FROM public.categories;

  IF v_active_tax_cnt <> 175 OR v_legacy_cat_cnt <> 0 THEN
    RAISE EXCEPTION
      'MIGRATION_028_TAXONOMY_PRECONDITION_FAILED: Expected 175 active Taxonomy v1.0 categories and 0 legacy categories (got active=%, legacy=%).',
      v_active_tax_cnt, v_legacy_cat_cnt;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 2. Explicitly Drop Dependent Views & RPC Before Schema Edits (No CASCADE)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.get_consumer_offers_for_shopping_date(date, text, text);
DROP VIEW IF EXISTS public.v_consumer_offer_product_associations;
DROP VIEW IF EXISTS public.v_consumer_offers;

-- ----------------------------------------------------------------------------
-- 3. Retire Obsolete Operational Tables, Triggers & Functions (No CASCADE)
-- ----------------------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_wifran_journal_offer_revision_snapshots ON public.offer_revision_snapshots;
DROP TRIGGER IF EXISTS trg_wifran_journal_offer_status_history ON public.offer_status_history;
DROP TRIGGER IF EXISTS trg_record_offer_status_history ON public.offers;

DROP FUNCTION IF EXISTS public.capture_indirect_publication_mutation();
DROP FUNCTION IF EXISTS public.fn_record_offer_status_history();
DROP FUNCTION IF EXISTS public.get_offer_revision_history_summary(text);

DROP TABLE IF EXISTS public.offer_revision_snapshots;
DROP TABLE IF EXISTS public.offer_status_history;
DROP TABLE IF EXISTS public.audit_logs;
DROP TABLE IF EXISTS public.migration_applied_repairs;

-- ----------------------------------------------------------------------------
-- 4. Normalize public.products (35 -> 29 Columns)
-- ----------------------------------------------------------------------------
DROP INDEX IF EXISTS public.idx_products_verification_status;
ALTER TABLE public.products DROP CONSTRAINT IF EXISTS chk_products_verification_status;
ALTER TABLE public.products DROP CONSTRAINT IF EXISTS chk_products_packaging_type;

ALTER TABLE public.products RENAME COLUMN verification_status TO moderation_status;
ALTER TABLE public.products ALTER COLUMN moderation_status SET DEFAULT 'clear';
ALTER TABLE public.products ADD CONSTRAINT chk_products_moderation_status
  CHECK (moderation_status = ANY (ARRAY['clear'::text, 'disputed'::text, 'rejected'::text]));
CREATE INDEX IF NOT EXISTS idx_products_moderation_status ON public.products (moderation_status);

ALTER TABLE public.products
  DROP COLUMN IF EXISTS item_name_complete,
  DROP COLUMN IF EXISTS is_normalized,
  DROP COLUMN IF EXISTS packaging_type,
  DROP COLUMN IF EXISTS verification_basis,
  DROP COLUMN IF EXISTS verified_by,
  DROP COLUMN IF EXISTS verified_at;

-- ----------------------------------------------------------------------------
-- 5. Normalize public.offer_product_associations (23 -> 18 Columns)
-- ----------------------------------------------------------------------------
-- Retain source_identity_correction and resolution_note per association member;
-- remove fields duplicating offers/products/journal (resolution_scope,
-- resolution_coverage, category_id, resolution_batch_id, publish_operation_id).
DROP INDEX IF EXISTS public.idx_offer_product_assoc_publish_op;
ALTER TABLE public.offer_product_associations DROP CONSTRAINT IF EXISTS offer_product_associations_category_id_fkey;
ALTER TABLE public.offer_product_associations DROP CONSTRAINT IF EXISTS offer_product_associations_resolution_scope_check;
ALTER TABLE public.offer_product_associations DROP CONSTRAINT IF EXISTS offer_product_associations_resolution_coverage_check;

ALTER TABLE public.offer_product_associations
  DROP COLUMN IF EXISTS resolution_scope,
  DROP COLUMN IF EXISTS resolution_coverage,
  DROP COLUMN IF EXISTS category_id,
  DROP COLUMN IF EXISTS resolution_batch_id,
  DROP COLUMN IF EXISTS publish_operation_id;

-- ----------------------------------------------------------------------------
-- 6. Normalize public.offer_sources (24 -> 22 Columns)
-- ----------------------------------------------------------------------------
ALTER TABLE public.offer_sources DROP CONSTRAINT IF EXISTS offer_sources_created_by_fkey;
ALTER TABLE public.offer_sources
  DROP COLUMN IF EXISTS file_url,
  DROP COLUMN IF EXISTS created_by;

-- ----------------------------------------------------------------------------
-- 7. Normalize public.offers (62 -> 51 Columns) & Parent Trigger
-- ----------------------------------------------------------------------------
-- Simplify BEFORE trigger first so it never writes dropped unit_price* columns
-- and preserves NULL loyalty_requirement (missing override) vs explicit 'unknown'.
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
  -- Preserve NULL (no offer-level statement -> inherit parent offer_sources) vs 'unknown' (explicit uncertainty)
  NEW.loyalty_requirement := NULLIF(LOWER(btrim(NEW.loyalty_requirement)), '');

  IF NEW.each_size_unit IS NOT NULL THEN
    NEW.each_size_unit := public.normalize_measurement_unit_code(NEW.each_size_unit);
  END IF;
  IF NEW.total_content_unit IS NOT NULL THEN
    NEW.total_content_unit := public.normalize_measurement_unit_code(NEW.total_content_unit);
  END IF;
  IF NEW.sale_unit_type IS NOT NULL THEN
    NEW.sale_unit_type := public.normalize_measurement_unit_code(NEW.sale_unit_type);
  END IF;
  IF NEW.factory_bonus_extra_unit IS NOT NULL THEN
    NEW.factory_bonus_extra_unit := public.normalize_measurement_unit_code(NEW.factory_bonus_extra_unit);
  END IF;

  RETURN NEW;
END;
$$;

DROP INDEX IF EXISTS public.idx_offers_product_id;
DROP INDEX IF EXISTS public.idx_offers_source_product_active;
DROP INDEX IF EXISTS public.idx_offers_catalog_match_status;
DROP INDEX IF EXISTS public.idx_offers_unit_price;
DROP INDEX IF EXISTS public.idx_offers_category_id;
DROP INDEX IF EXISTS public.idx_offers_brand_id;

ALTER TABLE public.offers DROP CONSTRAINT IF EXISTS chk_offers_verified_linked_has_product;
ALTER TABLE public.offers DROP CONSTRAINT IF EXISTS chk_offers_catalog_match_status;
ALTER TABLE public.offers DROP CONSTRAINT IF EXISTS chk_offers_unit_price_status;
ALTER TABLE public.offers DROP CONSTRAINT IF EXISTS offers_product_id_fkey;
ALTER TABLE public.offers DROP CONSTRAINT IF EXISTS offers_category_id_fkey;
ALTER TABLE public.offers DROP CONSTRAINT IF EXISTS offers_brand_id_fkey;
ALTER TABLE public.offers DROP CONSTRAINT IF EXISTS chk_offers_loyalty_requirement;

ALTER TABLE public.offers RENAME COLUMN category_id TO exception_category_id;
ALTER TABLE public.offers RENAME COLUMN brand_id TO exception_brand_id;

ALTER TABLE public.offers ADD CONSTRAINT offers_exception_category_id_fkey
  FOREIGN KEY (exception_category_id) REFERENCES public.categories(id) ON DELETE SET NULL;
ALTER TABLE public.offers ADD CONSTRAINT offers_exception_brand_id_fkey
  FOREIGN KEY (exception_brand_id) REFERENCES public.brands(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_offers_exception_category_id
  ON public.offers (exception_category_id) WHERE exception_category_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_offers_exception_brand_id
  ON public.offers (exception_brand_id) WHERE exception_brand_id IS NOT NULL;

ALTER TABLE public.offers ALTER COLUMN loyalty_requirement DROP NOT NULL;
ALTER TABLE public.offers ALTER COLUMN loyalty_requirement DROP DEFAULT;
ALTER TABLE public.offers ADD CONSTRAINT chk_offers_loyalty_requirement
  CHECK (loyalty_requirement IS NULL OR loyalty_requirement = ANY (ARRAY['required'::text, 'not_required'::text, 'unknown'::text]));

ALTER TABLE public.offers
  DROP COLUMN IF EXISTS product_id,
  DROP COLUMN IF EXISTS catalog_match_status,
  DROP COLUMN IF EXISTS catalog_verification_basis,
  DROP COLUMN IF EXISTS catalog_verified_by,
  DROP COLUMN IF EXISTS catalog_verified_at,
  DROP COLUMN IF EXISTS brand_candidate_text,
  DROP COLUMN IF EXISTS source_reference,
  DROP COLUMN IF EXISTS unit_price,
  DROP COLUMN IF EXISTS unit_price_unit,
  DROP COLUMN IF EXISTS unit_price_status,
  DROP COLUMN IF EXISTS unit_price_suppression_reason;

-- ----------------------------------------------------------------------------
-- 8. DB-Enforced Single-Product Offer Exception Policy (Deferred Trigger)
-- ----------------------------------------------------------------------------
-- Ordinary single-product linked offers derive category & brand exclusively
-- from their associated product; exception_category_id & exception_brand_id
-- are permitted only on unresolved, non-catalog, assortment, or bundle offers.
CREATE OR REPLACE FUNCTION public.fn_enforce_offer_exception_policy()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_offer_id uuid;
  v_offer record;
  v_assoc_count integer := 0;
  v_eff_scope text;
BEGIN
  IF TG_TABLE_NAME = 'offer_product_associations' THEN
    IF TG_OP = 'DELETE' THEN
      v_offer_id := OLD.offer_id;
    ELSE
      v_offer_id := COALESCE(NEW.offer_id, OLD.offer_id);
    END IF;
  ELSE
    v_offer_id := NEW.id;
  END IF;

  IF v_offer_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT id, resolution_scope, assortment_status, exception_category_id, exception_brand_id
    INTO v_offer
  FROM public.offers
  WHERE id = v_offer_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT COUNT(*)::integer
    INTO v_assoc_count
  FROM public.offer_product_associations
  WHERE offer_id = v_offer_id;

  v_eff_scope := COALESCE(
    NULLIF(v_offer.resolution_scope, ''),
    CASE
      WHEN v_offer.assortment_status IN ('single_sku', 'single_item') AND v_assoc_count = 1 THEN 'single'
      ELSE 'unknown'
    END
  );

  IF v_assoc_count > 0
     AND v_eff_scope = 'single'
     AND (v_offer.exception_category_id IS NOT NULL OR v_offer.exception_brand_id IS NOT NULL)
  THEN
    RAISE EXCEPTION
      'OFFER_EXCEPTION_POLICY_VIOLATION: Single-product linked offer % must inherit category and brand exclusively from its associated product (exception_category_id and exception_brand_id must be NULL).',
      v_offer_id;
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_offer_exception_policy_offers ON public.offers;
CREATE CONSTRAINT TRIGGER trg_enforce_offer_exception_policy_offers
  AFTER INSERT OR UPDATE OF resolution_scope, assortment_status, exception_category_id, exception_brand_id
  ON public.offers
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_enforce_offer_exception_policy();

DROP TRIGGER IF EXISTS trg_enforce_offer_exception_policy_assocs ON public.offer_product_associations;
CREATE CONSTRAINT TRIGGER trg_enforce_offer_exception_policy_assocs
  AFTER INSERT OR UPDATE OR DELETE
  ON public.offer_product_associations
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_enforce_offer_exception_policy();

-- ----------------------------------------------------------------------------
-- 9. Recreate Consumer Views & RPC (100% Consumer Contract v3.0 Parity)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.v_consumer_offers AS
WITH base_offers AS (
  SELECT
    o.id,
    o.source_offer_id,
    o.source_revision,
    os.supermarket_id AS eff_supermarket_id,
    o.source_id,
    o.exception_category_id AS raw_exception_category_id,
    o.exception_brand_id AS raw_exception_brand_id,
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
    -- NULL offer.loyalty_requirement inherits leaflet default; explicit 'unknown' preserves uncertainty
    COALESCE(o.loyalty_requirement, os.default_loyalty_requirement, 'unknown') AS eff_loyalty_requirement,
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
    MAX(opa.association_quality) FILTER (WHERE opa.is_primary = true) AS primary_assoc_quality,
    BOOL_OR(opa.exact_identity_candidate) FILTER (WHERE opa.is_primary = true) AS primary_exact_candidate,
    COUNT(DISTINCT p_m.category_id) FILTER (WHERE p_m.category_id IS NOT NULL)::integer AS distinct_member_category_count,
    COUNT(*) FILTER (WHERE p_m.category_id IS NULL)::integer AS missing_member_category_count,
    MAX(p_m.category_id::text) FILTER (WHERE p_m.category_id IS NOT NULL)::uuid AS uniform_member_category_id,
    COUNT(DISTINCT p_m.brand_id) FILTER (WHERE p_m.brand_id IS NOT NULL)::integer AS distinct_member_brand_count,
    COUNT(*) FILTER (WHERE p_m.brand_id IS NULL)::integer AS missing_member_brand_count,
    MAX(p_m.brand_id::text) FILTER (WHERE p_m.brand_id IS NOT NULL)::uuid AS uniform_member_brand_id
  FROM public.offer_product_associations opa
  INNER JOIN public.products p_m ON p_m.id = opa.product_id
  GROUP BY opa.offer_id
),
joined_catalog AS (
  SELECT
    b.*,
    COALESCE(aa.association_count, 0) AS association_count,
    aa.associated_product_ids,
    aa.primary_assoc_product_id,
    aa.primary_assoc_product_id AS eff_product_id,
    aa.primary_assoc_quality,
    COALESCE(aa.primary_exact_candidate, false) AS primary_exact_candidate,
    COALESCE(
      NULLIF(b.resolution_scope, ''),
      CASE
        WHEN b.assortment_status IN ('single_sku', 'single_item') AND COALESCE(aa.association_count, 0) <= 1 THEN 'single'::text
        WHEN b.assortment_status IN ('multiple_variants', 'assortment_indicated', 'unsplit_assortment', 'ambiguous_alternatives', 'indicated_with_conflict') THEN 'assortment'::text
        ELSE 'unknown'::text
      END
    ) AS eff_resolution_scope,
    COALESCE(NULLIF(b.resolution_coverage, ''), 'partial'::text) AS eff_resolution_coverage,
    CASE
      WHEN COALESCE(NULLIF(b.resolution_scope, ''), CASE WHEN b.assortment_status IN ('single_sku', 'single_item') THEN 'single' ELSE 'unknown' END) = 'single'
           AND COALESCE(aa.association_count, 0) >= 1
      THEN p.category_id
      ELSE COALESCE(
        b.raw_exception_category_id,
        CASE
          WHEN COALESCE(b.resolution_coverage, '') = 'complete'
               AND COALESCE(aa.distinct_member_category_count, 0) = 1
               AND COALESCE(aa.missing_member_category_count, 0) = 0
          THEN aa.uniform_member_category_id
          ELSE NULL::uuid
        END
      )
    END AS eff_category_id,
    CASE
      WHEN COALESCE(NULLIF(b.resolution_scope, ''), CASE WHEN b.assortment_status IN ('single_sku', 'single_item') THEN 'single' ELSE 'unknown' END) = 'single'
           AND COALESCE(aa.association_count, 0) >= 1
      THEN p.brand_id
      ELSE COALESCE(
        b.raw_exception_brand_id,
        CASE
          WHEN COALESCE(b.resolution_coverage, '') = 'complete'
               AND COALESCE(aa.distinct_member_brand_count, 0) = 1
               AND COALESCE(aa.missing_member_brand_count, 0) = 0
          THEN aa.uniform_member_brand_id
          ELSE NULL::uuid
        END
      )
    END AS eff_brand_id,
    p.id AS p_id,
    COALESCE(p.is_active, true) AS p_is_active,
    p.identity_type AS p_identity_type,
    p.identity_quality AS p_identity_quality,
    p.moderation_status AS p_moderation_status,
    p.brand_id AS p_brand_id,
    p.category_attributes AS p_category_attributes,
    p.product_form AS p_product_form,
    p.fat_content AS p_fat_content,
    p.approved_primary_image_id AS p_approved_primary_image_id
  FROM base_offers b
  LEFT JOIN assoc_agg aa ON aa.offer_id = b.id
  LEFT JOIN public.products p ON p.id = aa.primary_assoc_product_id
),
calc AS (
  SELECT
    jc.*,
    CASE
      WHEN jc.eff_product_id IS NOT NULL
           AND jc.p_is_active = true
           AND COALESCE(jc.p_moderation_status, 'clear') = 'clear'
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
           AND COALESCE(jc.p_moderation_status, 'clear') = 'clear'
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
    WHEN o.eff_resolution_scope = 'single' AND o.association_count = 1 THEN o.eff_product_id
    ELSE NULL::bigint
  END AS product_id,
  o.eff_product_id AS primary_product_id,
  COALESCE(o.associated_product_ids, '{}'::bigint[]) AS associated_product_ids,
  o.association_count,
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
  o.eff_brand_id AS brand_id,
  b.name_ar AS brand_name_ar,
  b.name_en AS brand_name_en,
  CASE
    WHEN b.id IS NOT NULL THEN 'supported'::text
    ELSE 'unknown'::text
  END AS brand_state,
  b.name_en AS brand_candidate_text,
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
LEFT JOIN public.brands b ON b.id = o.eff_brand_id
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

ALTER VIEW public.v_consumer_offers SET (security_barrier = true, security_invoker = false);
REVOKE ALL ON public.v_consumer_offers FROM PUBLIC;
GRANT SELECT ON public.v_consumer_offers TO anon, authenticated, service_role;

CREATE OR REPLACE VIEW public.v_consumer_offer_product_associations AS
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
    WHEN vco.comparison_tier = 'confirmed_exact'
         AND vco.resolution_scope = 'single'
         AND vco.resolution_coverage = 'complete'
         AND opa.association_quality = 'supported'
         AND opa.exact_identity_candidate = true
         AND p.identity_quality = 'supported'
         AND COALESCE(p.is_active, true) = true
         AND COALESCE(p.moderation_status, 'clear') = 'clear'
    THEN 'confirmed_exact'::text
    WHEN vco.comparison_tier IN ('confirmed_exact', 'likely_same_product')
         AND vco.resolution_scope = 'single'
         AND COALESCE(p.is_active, true) = true
         AND COALESCE(p.moderation_status, 'clear') = 'clear'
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
LEFT JOIN public.categories cat ON cat.id = p.category_id
WHERE COALESCE(p.is_active, true) = true
  AND COALESCE(p.moderation_status, 'clear') <> 'rejected';

ALTER VIEW public.v_consumer_offer_product_associations SET (security_barrier = true, security_invoker = false);
REVOKE ALL ON public.v_consumer_offer_product_associations FROM PUBLIC;
GRANT SELECT ON public.v_consumer_offer_product_associations TO anon, authenticated, service_role;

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

REVOKE ALL ON FUNCTION public.get_consumer_offers_for_shopping_date(date, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_consumer_offers_for_shopping_date(date, text, text) TO anon, authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 10. Clean Target-Architecture Schema Readiness RPC
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.check_wifran_schema_readiness()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT jsonb_build_object(
    'schema_era', 'wpr_007f_normalized_028',
    'has_system_runtime_state', EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'system_runtime_state'
    ),
    'reset_generation', (
      SELECT s.reset_generation FROM public.system_runtime_state s WHERE s.id = true LIMIT 1
    ),
    'has_publication_journal_tables', (
      EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'publication_operations')
      AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'publication_journal_mutations')
      AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'publication_duplicate_skips')
      AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'publication_storage_operations')
    ),
    'has_clean_taxonomy_v1', (
      (SELECT COUNT(*) FROM public.categories WHERE is_active = true AND taxonomy_id IS NOT NULL) = 175
      AND NOT EXISTS (SELECT 1 FROM public.categories WHERE taxonomy_id IS NULL)
      AND NOT EXISTS (SELECT 1 FROM public.categories WHERE taxonomy_id IS NOT NULL AND parent_id IS NOT NULL AND (name_en LIKE '%:%' OR name_ar LIKE '%:%'))
    ),
    'has_parent_offer_sources', (
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'source_id' AND is_nullable = 'NO')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offer_sources' AND column_name = 'source_document_id')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offer_sources' AND column_name = 'pdf_sha256')
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_offer_sources_source_document_id' AND conrelid = 'public.offer_sources'::regclass)
    ),
    'has_offers_source_unique_idx', EXISTS (
      SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'offers' AND indexdef ILIKE '%UNIQUE%source_offer_id%'
    ),
    'has_single_source_of_truth_catalog', (
      EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'offer_product_associations')
      AND EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'offer_product_associations' AND indexname = 'uq_offer_product_assoc_single_primary')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'products' AND column_name = 'moderation_status')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'exception_category_id' AND is_nullable = 'YES')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'exception_brand_id' AND is_nullable = 'YES')
      AND EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relname = 'offers' AND t.tgname = 'trg_enforce_offer_exception_policy_offers')
      AND EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relname = 'offer_product_associations' AND t.tgname = 'trg_enforce_offer_exception_policy_assocs')
    ),
    'has_nullable_loyalty_inheritance', EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'loyalty_requirement' AND is_nullable = 'YES'
    ),
    'has_derived_authoritative_pricing', (
      EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'compute_authoritative_offer_unit_pricing')
      AND EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relname = 'offers' AND t.tgname = 'trg_validate_offer_parent_inheritance')
      AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offers' AND column_name IN ('unit_price', 'unit_price_unit', 'unit_price_status', 'unit_price_suppression_reason'))
    ),
    'has_positive_image_rights_policy', (
      EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_product_images_cleared_rights_basis')
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_offer_display_images_cleared_rights_basis')
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_products_approved_primary_image_same_product' AND conrelid = 'public.products'::regclass)
    ),
    'has_consumer_views_and_rpc', (
      EXISTS (SELECT 1 FROM information_schema.views WHERE table_schema = 'public' AND table_name = 'v_consumer_offers')
      AND EXISTS (SELECT 1 FROM information_schema.views WHERE table_schema = 'public' AND table_name = 'v_consumer_categories')
      AND EXISTS (SELECT 1 FROM information_schema.views WHERE table_schema = 'public' AND table_name = 'v_consumer_supermarkets')
      AND EXISTS (SELECT 1 FROM information_schema.views WHERE table_schema = 'public' AND table_name = 'v_consumer_geography')
      AND EXISTS (SELECT 1 FROM information_schema.views WHERE table_schema = 'public' AND table_name = 'v_consumer_offer_product_associations')
      AND EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'get_consumer_offers_for_shopping_date')
      AND EXISTS (SELECT 1 FROM pg_views WHERE schemaname = 'public' AND viewname = 'v_consumer_offer_product_associations' AND definition LIKE '%vco.comparison_tier%')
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
    'legacy_tables_and_columns_retired', (
      NOT EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name = ANY(ARRAY[
            'offer_revision_snapshots', 'offer_status_history', 'audit_logs',
            'migration_applied_repairs', 'product_alias_proposals', 'legacy_id_crosswalk'
          ])
      )
      AND NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'offers'
          AND column_name = ANY(ARRAY[
            'product_id', 'category_id', 'brand_id', 'catalog_match_status',
            'catalog_verification_basis', 'catalog_verified_by', 'catalog_verified_at',
            'brand_candidate_text', 'source_reference', 'unit_price', 'unit_price_unit',
            'unit_price_status', 'unit_price_suppression_reason'
          ])
      )
      AND NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'products'
          AND column_name = ANY(ARRAY[
            'verification_status', 'verification_basis', 'verified_by', 'verified_at',
            'item_name_complete', 'is_normalized', 'packaging_type', 'brand_name'
          ])
      )
      AND NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'offer_product_associations'
          AND column_name = ANY(ARRAY[
            'resolution_scope', 'resolution_coverage', 'category_id',
            'resolution_batch_id', 'publish_operation_id'
          ])
      )
      AND NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'offer_sources'
          AND column_name IN ('file_url', 'created_by')
      )
    )
  );
$$;

-- ----------------------------------------------------------------------------
-- 11. Rotate Catalog Epoch & Record Migration 028
-- ----------------------------------------------------------------------------
UPDATE public.system_runtime_state
SET reset_generation = reset_generation + 1,
    catalog_epoch_id = gen_random_uuid(),
    schema_era = 'wpr_007f_normalized_028',
    reset_reason = 'wpr007f_migration_028_schema_normalization',
    updated_at = now()
WHERE id = true;

DO $$ BEGIN
  IF to_regclass('public._applied_migrations') IS NOT NULL THEN
    INSERT INTO public._applied_migrations (id)
    VALUES ('028_wpr007f_final_schema_normalization.sql')
    ON CONFLICT (id) DO NOTHING;
  END IF;
END $$;

COMMIT;
