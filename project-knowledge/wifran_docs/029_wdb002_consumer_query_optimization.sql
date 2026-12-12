-- Migration 029: WDB-002 Consumer Query Architecture & Performance Optimization
-- Target: Production Supabase (swratbmclahjyekouned) — DO NOT execute without owner authorization.
-- Non-destructive to tables/columns (table/column removals reserved for WDB-003).
-- Preserves schema_era = 'wpr_007f_normalized_028' for Extractor WPR/WOR epoch compatibility.

BEGIN;

-- ============================================================================
-- 1. Remove Verified Duplicate / Redundant Indexes (WDB-001 §E / WDB-002 §8)
-- ============================================================================
DROP INDEX IF EXISTS public.idx_offers_offer_source_id;       -- duplicate of idx_offers_source_id (source_id)
DROP INDEX IF EXISTS public.uq_offer_display_images_active; -- duplicate partial unique index of uq_offer_display_images_one_approved_per_offer
DROP INDEX IF EXISTS public.idx_offer_sources_source_doc_id;  -- covered by UNIQUE uq_offer_sources_source_document_id
DROP INDEX IF EXISTS public.idx_products_canonical_key;       -- covered by UNIQUE uq_products_canonical_product_key

-- ============================================================================
-- 2. Add Targeted Indexes for Pushdown Consumer Queries
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_offer_sources_dates_scope
  ON public.offer_sources USING btree (offer_start_date, offer_end_date, location_scope);

CREATE INDEX IF NOT EXISTS idx_offers_published_source_price
  ON public.offers USING btree (source_id, offer_price, id)
  WHERE (status = 'published'::text);

CREATE INDEX IF NOT EXISTS idx_offer_product_assoc_offer_primary
  ON public.offer_product_associations USING btree (offer_id, member_order)
  INCLUDE (product_id, association_quality, exact_identity_candidate, is_primary);

-- ============================================================================
-- 3. Immutable Bilingual Search Normalization Helper
-- ============================================================================
CREATE OR REPLACE FUNCTION public.normalize_consumer_search_text(p_text text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT trim(
    regexp_replace(
      translate(
        regexp_replace(
          lower(coalesce(p_text, '')),
          '[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED\u0640]',
          '',
          'g'
        ),
        'أإآةى٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹',
        'اااهي01234567890123456789'
      ),
      '\s+',
      ' ',
      'g'
    )
  );
$$;

-- ============================================================================
-- 4. Short-Circuit Dead product_images LATERAL Scan in v_consumer_offers
-- ============================================================================
-- Preserves v_consumer_offers for single-offer detail and Extractor/audit compatibility,
-- while eliminating 1.57M wasted index scans on empty product_images when approved_primary_image_id IS NULL.
DO $$
DECLARE
  v_def text;
  v_new_def text;
BEGIN
  SELECT pg_get_viewdef('public.v_consumer_offers'::regclass, true) INTO v_def;
  IF v_def IS NOT NULL AND position('o.p_approved_primary_image_id IS NOT NULL AND' in v_def) = 0 THEN
    IF v_def IS NULL THEN
      RAISE EXCEPTION 'WDB002_MIGRATION_029_ABORTED: public.v_consumer_offers not found.';
    END IF;
    -- Replace the unconditional product_images LATERAL predicate so PG skips index scan when NULL
    v_new_def := replace(
      v_def,
      'WHERE ((pi.product_id = o.eff_product_id) AND (o.eff_resolution_scope = ''single''::text)',
      'WHERE ((o.p_approved_primary_image_id IS NOT NULL) AND (pi.product_id = o.eff_product_id) AND (o.eff_resolution_scope = ''single''::text)'
    );
    IF v_new_def = v_def AND position('o.p_approved_primary_image_id IS NOT NULL AND' in v_def) = 0 THEN
      RAISE EXCEPTION 'WDB002_MIGRATION_029_ABORTED: Failed to patch product_images LATERAL guard in v_consumer_offers.';
    END IF;
    IF v_new_def <> v_def THEN
      EXECUTE 'CREATE OR REPLACE VIEW public.v_consumer_offers AS ' || v_new_def;
    END IF;
  END IF;
END $$;

-- ============================================================================
-- 5. Rewrite v_consumer_offer_product_associations (Eliminate v_consumer_offers Join)
-- ============================================================================
DROP VIEW IF EXISTS public.v_consumer_offer_product_associations;
CREATE VIEW public.v_consumer_offer_product_associations AS
SELECT
  opa.id,
  opa.offer_id,
  opa.product_id,
  opa.member_order,
  opa.is_primary,
  opa.association_quality,
  COALESCE(NULLIF(o.resolution_scope, ''::text),
    CASE
      WHEN o.assortment_status = ANY (ARRAY['single_sku'::text, 'single_item'::text]) THEN 'single'::text
      WHEN o.assortment_status = ANY (ARRAY['multiple_variants'::text, 'assortment_indicated'::text, 'unsplit_assortment'::text, 'ambiguous_alternatives'::text, 'indicated_with_conflict'::text]) THEN 'assortment'::text
      ELSE 'unknown'::text
    END
  ) AS resolution_scope,
  COALESCE(NULLIF(o.resolution_coverage, ''::text), 'partial'::text) AS resolution_coverage,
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
    WHEN o.status = 'published'::text
      AND COALESCE(NULLIF(o.resolution_scope, ''::text),
            CASE WHEN o.assortment_status = ANY (ARRAY['single_sku'::text, 'single_item'::text]) THEN 'single'::text ELSE 'unknown'::text END
          ) = 'single'::text
      AND COALESCE(NULLIF(o.resolution_coverage, ''::text), 'partial'::text) = 'complete'::text
      AND opa.association_quality = 'supported'::text
      AND opa.exact_identity_candidate = true
      AND p.identity_quality = 'supported'::text
      AND COALESCE(p.is_active, true) = true
      AND COALESCE(p.moderation_status, 'clear'::text) = 'clear'::text
      AND NOT EXISTS (
        SELECT 1 FROM public.offer_product_associations opa2
        WHERE opa2.offer_id = o.id AND opa2.id <> opa.id
      )
    THEN 'confirmed_exact'::text
    WHEN o.status = 'published'::text
      AND COALESCE(NULLIF(o.resolution_scope, ''::text),
            CASE WHEN o.assortment_status = ANY (ARRAY['single_sku'::text, 'single_item'::text]) THEN 'single'::text ELSE 'unknown'::text END
          ) = 'single'::text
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
  opa.sub_item_pack_count
FROM public.offer_product_associations opa
JOIN public.offers o ON o.id = opa.offer_id
JOIN public.products p ON p.id = opa.product_id
LEFT JOIN public.brands b ON b.id = p.brand_id
LEFT JOIN public.categories cat ON cat.id = p.category_id
WHERE o.status = 'published'::text
  AND COALESCE(p.is_active, true) = true
  AND COALESCE(p.moderation_status, 'clear'::text) <> 'rejected'::text;

GRANT SELECT ON public.v_consumer_offer_product_associations TO anon, authenticated, service_role;

-- ============================================================================
-- 6. Lightweight Image Target Lookup RPC for /api/offer-image/[offerId]
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_offer_display_image_target(p_offer_id uuid)
RETURNS TABLE(
  offer_id uuid,
  publication_status text,
  offer_start_date date,
  offer_end_date date,
  display_image_url text,
  storage_bucket text,
  storage_object_path text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT
    o.id AS offer_id,
    o.status AS publication_status,
    COALESCE(o.override_start_date, os.offer_start_date) AS offer_start_date,
    COALESCE(o.override_end_date, os.offer_end_date) AS offer_end_date,
    odi.public_url AS display_image_url,
    odi.storage_bucket,
    odi.storage_object_path
  FROM public.offers o
  JOIN public.offer_sources os ON os.id = o.source_id
  LEFT JOIN public.offer_display_images odi
    ON odi.offer_id = o.id
   AND odi.approval_status = 'approved'::text
   AND odi.storage_bucket = 'offer-display-images'::text
   AND odi.rights_basis = ANY (ARRAY[
     'operator_manual_verified'::text,
     'operator_replaced_image'::text,
     'licensed_stock'::text,
     'generated_illustration'::text,
     'generic_library'::text,
     'operator_verified_display_image'::text,
     'retailer_cleared'::text,
     'csv_enrichment_verified'::text
   ])
  WHERE o.id = p_offer_id
    AND o.status = 'published'::text
    AND COALESCE(o.override_start_date, os.offer_start_date) <= ((now() AT TIME ZONE 'Asia/Riyadh'::text))::date
    AND COALESCE(o.override_end_date, os.offer_end_date) >= ((now() AT TIME ZONE 'Asia/Riyadh'::text))::date
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.get_offer_display_image_target(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_offer_display_image_target(uuid) TO anon, authenticated, service_role;

-- ============================================================================
-- 7. Pushdown-Capable Slim Consumer Search & Browsing RPC
-- ============================================================================
CREATE OR REPLACE FUNCTION public.search_consumer_offers(
  p_shopping_date date DEFAULT ((now() AT TIME ZONE 'Asia/Riyadh'::text))::date,
  p_city_id text DEFAULT NULL::text,
  p_region_id text DEFAULT NULL::text,
  p_supermarket_slug text DEFAULT NULL::text,
  p_category_slug text DEFAULT NULL::text,
  p_category_is_root boolean DEFAULT false,
  p_search text DEFAULT NULL::text,
  p_product_id bigint DEFAULT NULL::bigint,
  p_product_ids bigint[] DEFAULT NULL::bigint[],
  p_match_any_associated boolean DEFAULT false,
  p_lifecycle_mode text DEFAULT 'active_in_riyadh'::text,
  p_order_by text DEFAULT 'default'::text,
  p_limit integer DEFAULT 48,
  p_offset integer DEFAULT 0
)
RETURNS TABLE(
  id uuid,
  source_offer_id text,
  source_revision integer,
  is_front_page boolean,
  supermarket_id text,
  supermarket_name_ar text,
  supermarket_name_en text,
  supermarket_slug text,
  supermarket_code text,
  supermarket_logo_url text,
  location_scope text,
  location_scope_confidence text,
  city_id text,
  city_name_ar text,
  city_name_en text,
  city_code text,
  region_id text,
  region_name_ar text,
  region_name_en text,
  region_code text,
  applicable_city_ids text[],
  applicable_branch_labels text[],
  location_restriction_text text,
  product_id bigint,
  primary_product_id bigint,
  associated_product_ids bigint[],
  association_count integer,
  resolution_scope text,
  resolution_coverage text,
  comparison_tier text,
  exact_identity_status text,
  product_identity_type text,
  product_identity_quality text,
  category_id uuid,
  taxonomy_id text,
  category_name_ar text,
  category_name_en text,
  category_slug text,
  category_root_id uuid,
  category_root_taxonomy_id text,
  category_root_slug text,
  category_root_name_ar text,
  category_root_name_en text,
  item_domain text,
  brand_id uuid,
  brand_name_ar text,
  brand_name_en text,
  title_ar text,
  title_en text,
  assortment_status text,
  is_uniform_size_across_variants boolean,
  sale_unit_type text,
  inner_pack_count integer,
  each_size_value numeric,
  each_size_unit text,
  total_content_value numeric,
  total_content_unit text,
  is_indivisible_sale_unit boolean,
  offer_price numeric,
  source_reported_original_price numeric,
  original_price_basis text,
  verified_non_member_price numeric,
  currency text,
  price_basis text,
  unit_price numeric,
  unit_price_unit text,
  unit_price_status text,
  unit_price_suppression_reason text,
  retailer_checkout_multibuy_qty integer,
  factory_bonus_paid_qty integer,
  factory_bonus_free_qty integer,
  factory_bonus_extra_value numeric,
  factory_bonus_extra_unit text,
  effective_price_per_retail_unit numeric,
  comparison_unit_price numeric,
  comparison_denominator_qty integer,
  comparison_denominator_unit text,
  comparison_denominator_basis text,
  promo_mechanic text,
  is_loyalty_required boolean,
  loyalty_requirement text,
  loyalty_program_name text,
  display_image_url text,
  display_image_kind text,
  card_image_subject_scope text,
  offer_start_date date,
  offer_end_date date,
  valid_from date,
  valid_to date,
  publication_status text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  WITH params AS (
    SELECT
      p_shopping_date AS shopping_date,
      NULLIF(btrim(p_city_id), '') AS city_id,
      NULLIF(btrim(p_region_id), '') AS region_id,
      NULLIF(btrim(p_supermarket_slug), '') AS supermarket_slug,
      NULLIF(btrim(p_category_slug), '') AS category_slug,
      COALESCE(p_category_is_root, false) AS category_is_root,
      NULLIF(public.normalize_consumer_search_text(p_search), '') AS norm_search,
      COALESCE(p_lifecycle_mode, 'active_in_riyadh') AS lifecycle_mode,
      COALESCE(p_order_by, 'default') AS order_by,
      LEAST(GREATEST(COALESCE(p_limit, 48), 1), 100) AS page_limit,
      GREATEST(COALESCE(p_offset, 0), 0) AS page_offset
  ),
  city_region AS (
    SELECT c.region_id
    FROM public.cities c, params prm
    WHERE prm.city_id IS NOT NULL AND c.id = prm.city_id
    LIMIT 1
  ),
  search_tokens AS (
    SELECT ARRAY(
      SELECT tok FROM unnest(regexp_split_to_array((SELECT norm_search FROM params), '\s+')) AS tok
      WHERE tok <> ''
    ) AS tokens
  ),
  eligible AS (
    SELECT
      o.id,
      o.source_offer_id,
      o.source_revision,
      (COALESCE(o.source_page_number, 1) = 1) AS is_front_page,
      os.supermarket_id,
      s.name_ar AS supermarket_name_ar,
      s.name_en AS supermarket_name_en,
      s.slug AS supermarket_slug,
      s.code AS supermarket_code,
      s.logo_url AS supermarket_logo_url,
      COALESCE(NULLIF(replace(COALESCE(o.override_location_scope, os.location_scope, 'national'), 'regional', 'region'), ''), 'national') AS eff_location_scope,
      CASE WHEN o.override_location_scope IS NOT NULL THEN 'explicit' ELSE os.location_scope_confidence END AS eff_location_scope_confidence,
      CASE
        WHEN o.override_location_scope IS NOT NULL THEN CASE WHEN o.override_location_scope = 'city' THEN o.override_city_id ELSE NULL END
        WHEN os.location_scope = 'city' THEN os.city_id
        ELSE NULL
      END AS eff_city_id,
      CASE
        WHEN o.override_location_scope IS NOT NULL THEN
          CASE
            WHEN o.override_location_scope IN ('region', 'regional') THEN o.override_region_id
            WHEN o.override_location_scope = 'city' THEN COALESCE(o.override_region_id, (SELECT c2.region_id FROM public.cities c2 WHERE c2.id = o.override_city_id LIMIT 1))
            ELSE NULL
          END
        WHEN os.location_scope IN ('region', 'regional') THEN os.region_id
        WHEN os.location_scope = 'city' THEN COALESCE(os.region_id, (SELECT c3.region_id FROM public.cities c3 WHERE c3.id = os.city_id LIMIT 1))
        ELSE NULL
      END AS eff_region_id,
      CASE
        WHEN o.override_location_scope IS NOT NULL THEN
          CASE WHEN o.override_location_scope IN ('multi_city', 'selected_branches') THEN COALESCE(o.override_applicable_city_ids, '{}'::text[]) ELSE '{}'::text[] END
        ELSE COALESCE(os.applicable_city_ids, '{}'::text[])
      END AS eff_applicable_city_ids,
      CASE
        WHEN o.override_location_scope IS NOT NULL THEN
          CASE WHEN o.override_location_scope = 'selected_branches' THEN COALESCE(o.override_applicable_branch_labels, '{}'::text[]) ELSE '{}'::text[] END
        ELSE COALESCE(os.applicable_branch_labels, '{}'::text[])
      END AS eff_applicable_branch_labels,
      CASE WHEN o.override_location_scope IS NOT NULL THEN o.override_location_restriction_text ELSE os.location_restriction_text END AS eff_location_restriction_text,
      COALESCE(o.override_start_date, os.offer_start_date) AS eff_start_date,
      COALESCE(o.override_end_date, os.offer_end_date) AS eff_end_date,
      o.item_domain,
      o.title_ar,
      o.title_en,
      o.assortment_status,
      o.is_uniform_size_across_variants,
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
      o.verified_non_member_price,
      o.price_basis,
      o.retailer_checkout_multibuy_qty,
      o.factory_bonus_paid_qty,
      o.factory_bonus_free_qty,
      o.factory_bonus_extra_value,
      o.factory_bonus_extra_unit,
      o.promo_mechanic,
      COALESCE(o.loyalty_requirement, os.default_loyalty_requirement, 'unknown') AS eff_loyalty_requirement,
      COALESCE(o.loyalty_program_name, os.default_loyalty_program_name) AS eff_loyalty_program_name,
      o.resolution_scope AS raw_resolution_scope,
      o.resolution_coverage AS raw_resolution_coverage,
      o.exception_category_id,
      o.exception_brand_id,
      opa_pri.product_id AS primary_assoc_product_id,
      opa_pri.association_quality AS primary_assoc_quality,
      COALESCE(opa_pri.exact_identity_candidate, false) AS primary_exact_candidate,
      p.id AS p_id,
      p.identity_type AS p_identity_type,
      p.identity_quality AS p_identity_quality,
      p.moderation_status AS p_moderation_status,
      p.is_active AS p_is_active,
      cat.id AS cat_id,
      cat.taxonomy_id AS cat_taxonomy_id,
      cat.name_ar AS cat_name_ar,
      cat.name_en AS cat_name_en,
      cat.slug AS cat_slug,
      cat_root.id AS cat_root_id,
      cat_root.taxonomy_id AS cat_root_taxonomy_id,
      cat_root.slug AS cat_root_slug,
      cat_root.name_ar AS cat_root_name_ar,
      cat_root.name_en AS cat_root_name_en,
      b.id AS b_id,
      b.name_ar AS b_name_ar,
      b.name_en AS b_name_en
    FROM public.offers o
    JOIN public.offer_sources os ON os.id = o.source_id
    JOIN public.supermarkets s ON s.id = os.supermarket_id
    CROSS JOIN params prm
    LEFT JOIN public.offer_product_associations opa_pri
      ON opa_pri.offer_id = o.id AND opa_pri.is_primary = true
    LEFT JOIN public.products p ON p.id = opa_pri.product_id
    LEFT JOIN public.categories cat ON cat.id = (
      CASE
        WHEN COALESCE(NULLIF(o.resolution_scope, ''), CASE WHEN o.assortment_status IN ('single_sku', 'single_item') THEN 'single' ELSE 'unknown' END) = 'single'
             AND opa_pri.product_id IS NOT NULL
          THEN p.category_id
        ELSE o.exception_category_id
      END
    ) AND COALESCE(cat.is_active, true) = true AND cat.taxonomy_id IS NOT NULL
    LEFT JOIN public.categories cat_root ON cat_root.id = cat.parent_id
    LEFT JOIN public.brands b ON b.id = (
      CASE
        WHEN COALESCE(NULLIF(o.resolution_scope, ''), CASE WHEN o.assortment_status IN ('single_sku', 'single_item') THEN 'single' ELSE 'unknown' END) = 'single'
             AND opa_pri.product_id IS NOT NULL
          THEN p.brand_id
        ELSE o.exception_brand_id
      END
    )
    WHERE o.status = 'published'::text
      AND (
        prm.lifecycle_mode = 'all'
        OR (
          prm.lifecycle_mode = 'active_in_riyadh'
          AND COALESCE(o.override_start_date, os.offer_start_date) <= prm.shopping_date
          AND COALESCE(o.override_end_date, os.offer_end_date) >= prm.shopping_date
        )
        OR (
          prm.lifecycle_mode = 'expired_in_riyadh'
          AND COALESCE(o.override_end_date, os.offer_end_date) < prm.shopping_date
        )
      )
      AND (
        (prm.city_id IS NULL AND prm.region_id IS NULL)
        OR COALESCE(NULLIF(replace(COALESCE(o.override_location_scope, os.location_scope, 'national'), 'regional', 'region'), ''), 'national') = 'national'
        OR (prm.city_id IS NOT NULL AND COALESCE(o.override_location_scope, os.location_scope) = 'city' AND (CASE WHEN o.override_location_scope IS NOT NULL THEN o.override_city_id ELSE os.city_id END) = prm.city_id)
        OR (prm.city_id IS NOT NULL AND COALESCE(o.override_location_scope, os.location_scope) IN ('multi_city', 'selected_branches') AND prm.city_id = ANY(CASE WHEN o.override_location_scope IS NOT NULL THEN COALESCE(o.override_applicable_city_ids, '{}'::text[]) ELSE COALESCE(os.applicable_city_ids, '{}'::text[]) END))
        OR (prm.city_id IS NOT NULL AND COALESCE(NULLIF(replace(COALESCE(o.override_location_scope, os.location_scope), 'regional', 'region'), ''), 'national') = 'region' AND (CASE WHEN o.override_location_scope IS NOT NULL THEN o.override_region_id ELSE os.region_id END) = (SELECT cr.region_id FROM city_region cr))
        OR (prm.city_id IS NULL AND prm.region_id IS NOT NULL AND COALESCE(NULLIF(replace(COALESCE(o.override_location_scope, os.location_scope), 'regional', 'region'), ''), 'national') = 'region' AND (CASE WHEN o.override_location_scope IS NOT NULL THEN o.override_region_id ELSE os.region_id END) = prm.region_id)
        OR (prm.city_id IS NULL AND prm.region_id IS NOT NULL AND COALESCE(o.override_location_scope, os.location_scope) IN ('multi_city', 'selected_branches') AND EXISTS (SELECT 1 FROM public.cities mc WHERE mc.id = ANY(CASE WHEN o.override_location_scope IS NOT NULL THEN COALESCE(o.override_applicable_city_ids, '{}'::text[]) ELSE COALESCE(os.applicable_city_ids, '{}'::text[]) END) AND mc.region_id = prm.region_id))
      )
      AND (prm.supermarket_slug IS NULL OR s.slug = prm.supermarket_slug)
      AND (
        prm.category_slug IS NULL
        OR (prm.category_is_root AND (cat.slug = prm.category_slug OR cat_root.slug = prm.category_slug))
        OR (NOT prm.category_is_root AND cat.slug = prm.category_slug)
      )
      AND (
        p_product_id IS NULL
        OR (COALESCE(p_match_any_associated, false) AND (opa_pri.product_id = p_product_id OR EXISTS (SELECT 1 FROM public.offer_product_associations opa_f WHERE opa_f.offer_id = o.id AND opa_f.product_id = p_product_id)))
        OR (NOT COALESCE(p_match_any_associated, false) AND opa_pri.product_id = p_product_id)
      )
      AND (p_product_ids IS NULL OR opa_pri.product_id = ANY(p_product_ids))
      AND (
        prm.norm_search IS NULL
        OR NOT EXISTS (
          SELECT 1
          FROM unnest((SELECT tokens FROM search_tokens)) AS tok
          WHERE public.normalize_consumer_search_text(
            concat_ws(' ', o.title_en, o.title_ar, p.name_en, p.name_ar, b.name_en, b.name_ar, cat.name_en, cat.name_ar)
          ) NOT LIKE '%' || replace(replace(replace(tok, '\', '\\'), '%', '\%'), '_', '\_') || '%' ESCAPE '\'
            AND NOT EXISTS (
              SELECT 1
              FROM public.offer_product_associations opa_s
              JOIN public.products p_s ON p_s.id = opa_s.product_id
              LEFT JOIN public.brands b_s ON b_s.id = p_s.brand_id
              WHERE opa_s.offer_id = o.id
                AND COALESCE(p_s.is_active, true) = true
                AND public.normalize_consumer_search_text(
                  concat_ws(' ', p_s.name_en, p_s.name_ar, b_s.name_en, b_s.name_ar)
                ) LIKE '%' || replace(replace(replace(tok, '\', '\\'), '%', '\%'), '_', '\_') || '%' ESCAPE '\'
            )
        )
      )
  ),
  -- When sorting by unit_price_asc or discount_desc, compute unit pricing before LIMIT; otherwise sort & LIMIT first!
  sorted_for_unit AS (
    SELECT
      e.*,
      up_sort.unit_price AS sort_unit_price,
      CASE
        WHEN e.original_price_basis = 'per_retail_unit' AND COALESCE(e.retailer_checkout_multibuy_qty, 0) >= 2
          THEN e.offer_price / e.retailer_checkout_multibuy_qty::numeric
        WHEN e.original_price_basis IN ('per_kg', 'per_liter')
          THEN up_sort.unit_price
        ELSE e.offer_price
      END AS comp_promo_for_discount
    FROM eligible e
    LEFT JOIN LATERAL public.compute_authoritative_offer_unit_pricing(
      e.offer_price, e.price_basis, e.sale_unit_type, e.inner_pack_count,
      e.each_size_value, e.each_size_unit, e.total_content_value, e.total_content_unit,
      e.is_indivisible_sale_unit, e.assortment_status, e.retailer_checkout_multibuy_qty,
      e.factory_bonus_paid_qty, e.factory_bonus_free_qty, e.factory_bonus_extra_value,
      e.factory_bonus_extra_unit, e.is_uniform_size_across_variants, e.item_domain
    ) up_sort ON ((SELECT order_by FROM params) IN ('unit_price_asc', 'discount_desc'))
  ),
  paged AS (
    SELECT
      s.*,
      ROW_NUMBER() OVER (
        ORDER BY
          CASE WHEN prm.order_by = 'offer_price_asc' OR prm.order_by = 'default' THEN s.offer_price END ASC NULLS LAST,
          CASE WHEN prm.order_by = 'offer_price_desc' THEN s.offer_price END DESC NULLS LAST,
          CASE WHEN prm.order_by = 'unit_price_asc' THEN s.sort_unit_price END ASC NULLS LAST,
          CASE WHEN prm.order_by = 'discount_desc'
                    AND s.original_price IS NOT NULL
                    AND s.comp_promo_for_discount IS NOT NULL
                    AND s.original_price > s.comp_promo_for_discount
                    AND s.original_price > 0
               THEN (s.original_price - s.comp_promo_for_discount) / s.original_price END DESC NULLS LAST,
          s.offer_price ASC,
          s.id ASC
      ) AS sort_rank
    FROM sorted_for_unit s, params prm
    ORDER BY
      CASE WHEN prm.order_by = 'offer_price_asc' OR prm.order_by = 'default' THEN s.offer_price END ASC NULLS LAST,
      CASE WHEN prm.order_by = 'offer_price_desc' THEN s.offer_price END DESC NULLS LAST,
      CASE WHEN prm.order_by = 'unit_price_asc' THEN s.sort_unit_price END ASC NULLS LAST,
      CASE WHEN prm.order_by = 'discount_desc'
                AND s.original_price IS NOT NULL
                AND s.comp_promo_for_discount IS NOT NULL
                AND s.original_price > s.comp_promo_for_discount
                AND s.original_price > 0
           THEN (s.original_price - s.comp_promo_for_discount) / s.original_price END DESC NULLS LAST,
      s.offer_price ASC,
      s.id ASC
    LIMIT (SELECT page_limit + 1 FROM params)
    OFFSET (SELECT page_offset FROM params)
  )
  SELECT
    pg.id,
    pg.source_offer_id,
    pg.source_revision,
    pg.is_front_page,
    pg.supermarket_id,
    pg.supermarket_name_ar,
    pg.supermarket_name_en,
    pg.supermarket_slug,
    pg.supermarket_code,
    pg.supermarket_logo_url,
    pg.eff_location_scope AS location_scope,
    pg.eff_location_scope_confidence AS location_scope_confidence,
    pg.eff_city_id AS city_id,
    c.name_ar AS city_name_ar,
    c.name_en AS city_name_en,
    c.code AS city_code,
    pg.eff_region_id AS region_id,
    r.name_ar AS region_name_ar,
    r.name_en AS region_name_en,
    r.code AS region_code,
    pg.eff_applicable_city_ids AS applicable_city_ids,
    pg.eff_applicable_branch_labels AS applicable_branch_labels,
    pg.eff_location_restriction_text AS location_restriction_text,
    pg.primary_assoc_product_id AS product_id,
    pg.primary_assoc_product_id AS primary_product_id,
    COALESCE(aa_pg.associated_product_ids, '{}'::bigint[]) AS associated_product_ids,
    COALESCE(aa_pg.association_count, 0) AS association_count,
    COALESCE(NULLIF(pg.raw_resolution_scope, ''), CASE WHEN pg.assortment_status IN ('single_sku', 'single_item') THEN 'single' ELSE 'unknown' END) AS resolution_scope,
    COALESCE(NULLIF(pg.raw_resolution_coverage, ''), 'partial') AS resolution_coverage,
    CASE
      WHEN COALESCE(NULLIF(pg.raw_resolution_scope, ''), '') = 'single'
           AND COALESCE(NULLIF(pg.raw_resolution_coverage, ''), '') = 'complete'
           AND COALESCE(aa_pg.association_count, 0) = 1
           AND pg.primary_assoc_quality = 'supported'
           AND pg.primary_exact_candidate = true
           AND pg.p_id IS NOT NULL
           AND pg.p_identity_quality = 'supported'
           AND COALESCE(pg.p_is_active, true) = true
           AND COALESCE(pg.p_moderation_status, 'clear') = 'clear'
      THEN 'confirmed_exact'
      WHEN COALESCE(NULLIF(pg.raw_resolution_scope, ''), '') = 'single'
           AND COALESCE(aa_pg.association_count, 0) = 1
           AND pg.p_id IS NOT NULL
           AND COALESCE(pg.p_is_active, true) = true
           AND COALESCE(pg.p_moderation_status, 'clear') = 'clear'
      THEN 'likely_same_product'
      ELSE 'comparable_alternatives'
    END AS comparison_tier,
    CASE
      WHEN COALESCE(NULLIF(pg.raw_resolution_scope, ''), '') = 'single'
           AND COALESCE(NULLIF(pg.raw_resolution_coverage, ''), '') = 'complete'
           AND COALESCE(aa_pg.association_count, 0) = 1
           AND pg.primary_assoc_quality = 'supported'
           AND pg.primary_exact_candidate = true
           AND pg.p_id IS NOT NULL
           AND pg.p_identity_quality = 'supported'
           AND COALESCE(pg.p_is_active, true) = true
           AND COALESCE(pg.p_moderation_status, 'clear') = 'clear'
      THEN 'confirmed_exact'
      WHEN COALESCE(NULLIF(pg.raw_resolution_scope, ''), '') = 'single'
           AND COALESCE(aa_pg.association_count, 0) = 1
           AND pg.p_id IS NOT NULL
           AND COALESCE(pg.p_is_active, true) = true
           AND COALESCE(pg.p_moderation_status, 'clear') = 'clear'
      THEN 'likely'
      ELSE 'unresolved'
    END AS exact_identity_status,
    pg.p_identity_type AS product_identity_type,
    pg.p_identity_quality AS product_identity_quality,
    pg.cat_id AS category_id,
    pg.cat_taxonomy_id AS taxonomy_id,
    pg.cat_name_ar AS category_name_ar,
    pg.cat_name_en AS category_name_en,
    pg.cat_slug AS category_slug,
    pg.cat_root_id AS category_root_id,
    pg.cat_root_taxonomy_id AS category_root_taxonomy_id,
    pg.cat_root_slug AS category_root_slug,
    pg.cat_root_name_ar AS category_root_name_ar,
    pg.cat_root_name_en AS category_root_name_en,
    pg.item_domain,
    pg.b_id AS brand_id,
    pg.b_name_ar AS brand_name_ar,
    pg.b_name_en AS brand_name_en,
    pg.title_ar,
    pg.title_en,
    pg.assortment_status,
    pg.is_uniform_size_across_variants,
    pg.sale_unit_type,
    pg.inner_pack_count,
    pg.each_size_value,
    pg.each_size_unit,
    pg.total_content_value,
    pg.total_content_unit,
    pg.is_indivisible_sale_unit,
    pg.offer_price,
    pg.original_price AS source_reported_original_price,
    pg.original_price_basis,
    pg.verified_non_member_price,
    'SAR'::text AS currency,
    pg.price_basis,
    up.unit_price,
    up.unit_price_unit,
    CASE
      WHEN pg.item_domain <> 'grocery' THEN 'suppressed_non_grocery'
      WHEN up.is_price_suppressed THEN 'suppressed'
      WHEN up.unit_price IS NOT NULL THEN 'computed'
      ELSE 'unavailable'
    END AS unit_price_status,
    up.suppression_reason AS unit_price_suppression_reason,
    pg.retailer_checkout_multibuy_qty,
    pg.factory_bonus_paid_qty,
    pg.factory_bonus_free_qty,
    pg.factory_bonus_extra_value,
    pg.factory_bonus_extra_unit,
    up.effective_price_per_retail_unit,
    up.comparison_unit_price,
    up.comparison_denominator_qty,
    up.comparison_denominator_unit,
    up.comparison_denominator_basis,
    pg.promo_mechanic,
    (pg.eff_loyalty_requirement = 'required') AS is_loyalty_required,
    pg.eff_loyalty_requirement AS loyalty_requirement,
    pg.eff_loyalty_program_name AS loyalty_program_name,
    odi.public_url AS display_image_url,
    odi.source_kind AS display_image_kind,
    CASE WHEN odi.public_url IS NOT NULL THEN 'representative_assortment' ELSE 'unverified' END AS card_image_subject_scope,
    pg.eff_start_date AS offer_start_date,
    pg.eff_end_date AS offer_end_date,
    pg.eff_start_date AS valid_from,
    pg.eff_end_date AS valid_to,
    'published'::text AS publication_status
  FROM paged pg
  LEFT JOIN LATERAL (
    SELECT
      COUNT(*)::int AS association_count,
      array_agg(opa.product_id ORDER BY opa.member_order, opa.id) AS associated_product_ids
    FROM public.offer_product_associations opa
    WHERE opa.offer_id = pg.id
  ) aa_pg ON true
  LEFT JOIN public.cities c ON c.id = pg.eff_city_id
  LEFT JOIN public.regions r ON r.id = pg.eff_region_id
  LEFT JOIN LATERAL public.compute_authoritative_offer_unit_pricing(
    pg.offer_price, pg.price_basis, pg.sale_unit_type, pg.inner_pack_count,
    pg.each_size_value, pg.each_size_unit, pg.total_content_value, pg.total_content_unit,
    pg.is_indivisible_sale_unit, pg.assortment_status, pg.retailer_checkout_multibuy_qty,
    pg.factory_bonus_paid_qty, pg.factory_bonus_free_qty, pg.factory_bonus_extra_value,
    pg.factory_bonus_extra_unit, pg.is_uniform_size_across_variants, pg.item_domain
  ) up ON true
  LEFT JOIN public.offer_display_images odi
    ON odi.offer_id = pg.id
   AND odi.approval_status = 'approved'::text
   AND odi.storage_bucket = 'offer-display-images'::text
   AND odi.rights_basis = ANY (ARRAY[
     'operator_manual_verified'::text,
     'operator_replaced_image'::text,
     'licensed_stock'::text,
     'generated_illustration'::text,
     'generic_library'::text,
     'operator_verified_display_image'::text,
     'retailer_cleared'::text,
     'csv_enrichment_verified'::text
   ])
  ORDER BY pg.sort_rank ASC;
$$;

REVOKE ALL ON FUNCTION public.search_consumer_offers(date, text, text, text, text, boolean, text, bigint, bigint[], boolean, text, text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.search_consumer_offers(date, text, text, text, text, boolean, text, bigint, bigint[], boolean, text, text, integer, integer) TO anon, authenticated, service_role;

-- ============================================================================
-- 8. Fast Category Counts RPC (Replaces Parallel Full-Catalog Scan)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_consumer_category_counts(
  p_shopping_date date DEFAULT ((now() AT TIME ZONE 'Asia/Riyadh'::text))::date,
  p_city_id text DEFAULT NULL::text,
  p_region_id text DEFAULT NULL::text,
  p_supermarket_slug text DEFAULT NULL::text,
  p_search text DEFAULT NULL::text
)
RETURNS TABLE(
  category_slug text,
  category_root_slug text,
  offer_count bigint
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  WITH params AS (
    SELECT
      p_shopping_date AS shopping_date,
      NULLIF(btrim(p_city_id), '') AS city_id,
      NULLIF(btrim(p_region_id), '') AS region_id,
      NULLIF(btrim(p_supermarket_slug), '') AS supermarket_slug,
      NULLIF(public.normalize_consumer_search_text(p_search), '') AS norm_search
  ),
  city_region AS (
    SELECT c.region_id
    FROM public.cities c, params prm
    WHERE prm.city_id IS NOT NULL AND c.id = prm.city_id
    LIMIT 1
  ),
  search_tokens AS (
    SELECT ARRAY(
      SELECT tok FROM unnest(regexp_split_to_array((SELECT norm_search FROM params), '\s+')) AS tok
      WHERE tok <> ''
    ) AS tokens
  )
  SELECT
    cat.slug AS category_slug,
    cat_root.slug AS category_root_slug,
    COUNT(*)::bigint AS offer_count
  FROM public.offers o
  JOIN public.offer_sources os ON os.id = o.source_id
  JOIN public.supermarkets s ON s.id = os.supermarket_id
  CROSS JOIN params prm
  LEFT JOIN public.offer_product_associations opa_pri
    ON opa_pri.offer_id = o.id AND opa_pri.is_primary = true
  LEFT JOIN public.products p ON p.id = opa_pri.product_id
  LEFT JOIN public.brands b ON b.id = (
    CASE
      WHEN COALESCE(NULLIF(o.resolution_scope, ''), CASE WHEN o.assortment_status IN ('single_sku', 'single_item') THEN 'single' ELSE 'unknown' END) = 'single'
           AND opa_pri.product_id IS NOT NULL
        THEN p.brand_id
      ELSE o.exception_brand_id
    END
  )
  JOIN public.categories cat ON cat.id = (
    CASE
      WHEN COALESCE(NULLIF(o.resolution_scope, ''), CASE WHEN o.assortment_status IN ('single_sku', 'single_item') THEN 'single' ELSE 'unknown' END) = 'single'
           AND opa_pri.product_id IS NOT NULL
        THEN p.category_id
      ELSE o.exception_category_id
    END
  ) AND COALESCE(cat.is_active, true) = true AND cat.taxonomy_id IS NOT NULL
  LEFT JOIN public.categories cat_root ON cat_root.id = cat.parent_id
  WHERE o.status = 'published'::text
    AND COALESCE(o.override_start_date, os.offer_start_date) <= prm.shopping_date
    AND COALESCE(o.override_end_date, os.offer_end_date) >= prm.shopping_date
    AND (
      (prm.city_id IS NULL AND prm.region_id IS NULL)
      OR COALESCE(NULLIF(replace(COALESCE(o.override_location_scope, os.location_scope, 'national'), 'regional', 'region'), ''), 'national') = 'national'
      OR (prm.city_id IS NOT NULL AND COALESCE(o.override_location_scope, os.location_scope) = 'city' AND (CASE WHEN o.override_location_scope IS NOT NULL THEN o.override_city_id ELSE os.city_id END) = prm.city_id)
      OR (prm.city_id IS NOT NULL AND COALESCE(o.override_location_scope, os.location_scope) IN ('multi_city', 'selected_branches') AND prm.city_id = ANY(CASE WHEN o.override_location_scope IS NOT NULL THEN COALESCE(o.override_applicable_city_ids, '{}'::text[]) ELSE COALESCE(os.applicable_city_ids, '{}'::text[]) END))
      OR (prm.city_id IS NOT NULL AND COALESCE(NULLIF(replace(COALESCE(o.override_location_scope, os.location_scope), 'regional', 'region'), ''), 'national') = 'region' AND (CASE WHEN o.override_location_scope IS NOT NULL THEN o.override_region_id ELSE os.region_id END) = (SELECT cr.region_id FROM city_region cr))
      OR (prm.city_id IS NULL AND prm.region_id IS NOT NULL AND COALESCE(NULLIF(replace(COALESCE(o.override_location_scope, os.location_scope), 'regional', 'region'), ''), 'national') = 'region' AND (CASE WHEN o.override_location_scope IS NOT NULL THEN o.override_region_id ELSE os.region_id END) = prm.region_id)
      OR (prm.city_id IS NULL AND prm.region_id IS NOT NULL AND COALESCE(o.override_location_scope, os.location_scope) IN ('multi_city', 'selected_branches') AND EXISTS (SELECT 1 FROM public.cities mc WHERE mc.id = ANY(CASE WHEN o.override_location_scope IS NOT NULL THEN COALESCE(o.override_applicable_city_ids, '{}'::text[]) ELSE COALESCE(os.applicable_city_ids, '{}'::text[]) END) AND mc.region_id = prm.region_id))
    )
    AND (prm.supermarket_slug IS NULL OR s.slug = prm.supermarket_slug)
    AND (
      prm.norm_search IS NULL
      OR NOT EXISTS (
        SELECT 1
        FROM unnest((SELECT tokens FROM search_tokens)) AS tok
        WHERE public.normalize_consumer_search_text(
          concat_ws(' ', o.title_en, o.title_ar, p.name_en, p.name_ar, b.name_en, b.name_ar, cat.name_en, cat.name_ar)
        ) NOT LIKE '%' || replace(replace(replace(tok, '\', '\\'), '%', '\%'), '_', '\_') || '%' ESCAPE '\'
          AND NOT EXISTS (
            SELECT 1
            FROM public.offer_product_associations opa_s
            JOIN public.products p_s ON p_s.id = opa_s.product_id
            LEFT JOIN public.brands b_s ON b_s.id = p_s.brand_id
            WHERE opa_s.offer_id = o.id
              AND COALESCE(p_s.is_active, true) = true
              AND public.normalize_consumer_search_text(
                concat_ws(' ', p_s.name_en, p_s.name_ar, b_s.name_en, b_s.name_ar)
              ) LIKE '%' || replace(replace(replace(tok, '\', '\\'), '%', '\%'), '_', '\_') || '%' ESCAPE '\'
          )
      )
    )
  GROUP BY cat.slug, cat_root.slug;
$$;

REVOKE ALL ON FUNCTION public.get_consumer_category_counts(date, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_consumer_category_counts(date, text, text, text, text) TO anon, authenticated, service_role;

-- ============================================================================
-- 9. Update check_wifran_schema_readiness() for 029 Optimized Views & RPCs
-- ============================================================================
-- Preserves schema_era = 'wpr_007f_normalized_028' so Extractor WPR/WOR epoch guards remain compatible.
DO $$
DECLARE
  v_def text;
  v_new_def text;
BEGIN
  SELECT pg_get_functiondef('public.check_wifran_schema_readiness()'::regprocedure) INTO v_def;
  IF v_def IS NULL THEN
    RAISE EXCEPTION 'WDB002_MIGRATION_029_ABORTED: public.check_wifran_schema_readiness() not found.';
  END IF;
  v_new_def := replace(
    v_def,
    'AND EXISTS (SELECT 1 FROM pg_views WHERE schemaname = ''public'' AND viewname = ''v_consumer_offer_product_associations'' AND definition LIKE ''%vco.comparison_tier%'')',
    'AND EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = ''public'' AND p.proname = ''search_consumer_offers'')'
  );
  IF v_new_def = v_def AND position('search_consumer_offers' in v_def) = 0 THEN
    RAISE EXCEPTION 'WDB002_MIGRATION_029_ABORTED: Failed to update check_wifran_schema_readiness() for search_consumer_offers.';
  END IF;
  IF v_new_def <> v_def THEN
    EXECUTE v_new_def;
  END IF;
END $$;

DO $$
BEGIN
  IF to_regclass('public._applied_migrations') IS NOT NULL THEN
    INSERT INTO public._applied_migrations (id, applied_at)
    VALUES ('029_wdb002_consumer_query_optimization.sql', now())
    ON CONFLICT (id) DO NOTHING;
  END IF;
END $$;

COMMIT;
