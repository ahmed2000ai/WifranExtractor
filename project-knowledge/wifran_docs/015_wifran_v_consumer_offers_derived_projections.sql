-- ============================================================================
-- Migration 015: Consumer View Dynamic Projections (Stage D)
-- Milestone: WIFRAN-DB-CONSOLIDATION-STAGE-D
-- ============================================================================
-- Purpose:
--   1. Redefine `public.v_consumer_offers` to compute derived attributes dynamically:
--      - `discount_amount` & `discount_percentage`
--      - `exact_identity_status` & `brand_state`
--      - `currency` (fixed SAR in MVP)
--      - `is_front_page` & `is_hero_offer`
--      - `is_loyalty_required` & `loyalty_requirement`
--      - `bonus_fulfillment`
--      - `contract_version`
--      - Formatted unit-price labels (`display_unit_price_label_ar/en`)
--      - `informational_inner_unit_price`
--      - Dynamic `scoped_assessments` & `reason_codes`
--   2. Insulate the view from physical table column dropping in Stage F:
--      All expressions reference ONLY the 47 retained canonical columns of `offers`
--      or joined tables (`supermarkets`, `products`, `categories`, `cities`, `regions`, `brands`).
--   3. Strictly preserve all 98 columns, names, types, ordering, security_invoker = false,
--      and grants to `anon` and `authenticated`.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE OR REPLACE VIEW public.v_consumer_offers
WITH (security_invoker = false)
AS
SELECT
  -- 1..7: Identifiers & Core Versioning
  o.id,
  o.source_offer_id,
  o.source_revision,
  NULL::text AS semantic_checksum,
  'wifran.extractor.offer/2.0'::text AS contract_version,
  NULL::text AS compound_group_id,
  NULL::text AS supersedes_source_offer_id,

  -- 8..13: Supermarket Details
  o.supermarket_id,
  s.name_ar AS supermarket_name_ar,
  s.name_en AS supermarket_name_en,
  s.slug AS supermarket_slug,
  s.code AS supermarket_code,
  s.logo_url AS supermarket_logo_url,

  -- 14..22: Geography
  o.location_scope,
  o.city_id,
  c.name_ar AS city_name_ar,
  c.name_en AS city_name_en,
  c.code AS city_code,
  o.region_id,
  r.name_ar AS region_name_ar,
  r.name_en AS region_name_en,
  r.code AS region_code,

  -- 23: Master Product ID (Preserving Migration 011 Candidate Visibility)
  CASE
    WHEN o.catalog_match_status = 'verified_linked'
      AND (
        p.id IS NULL
        OR (
          COALESCE(p.verification_status, 'verified') <> 'rejected'
          AND COALESCE(p.is_active, true) = true
        )
      )
    THEN o.product_id
    WHEN o.catalog_match_status = 'candidate_pending_review'
      AND o.product_id IS NOT NULL
      AND p.id IS NOT NULL
      AND p.verification_status IN ('verified', 'candidate')
      AND COALESCE(p.is_active, true) = true
    THEN o.product_id
    ELSE NULL
  END AS product_id,

  -- 24: Exact Identity Status (Derived dynamically)
  CASE
    WHEN o.catalog_match_status = 'verified_linked' THEN 'verified_sku'::text
    ELSE 'unresolved'::text
  END AS exact_identity_status,

  -- 25..30: Category Taxonomy
  COALESCE(o.category_id, p.category_id) AS category_id,
  cat.name_ar AS category_name_ar,
  cat.name_en AS category_name_en,
  cat.slug AS category_slug,
  NULL::text AS derived_subcategory_slug,
  NULL::text AS commodity_tag,
  o.item_domain,

  -- 32..36: Brand Identity & Candidate Fallbacks
  COALESCE(o.brand_id, p.brand_id) AS brand_id,
  b.name_ar AS brand_name_ar,
  COALESCE(
    b.name_en,
    CASE
      WHEN (
        o.catalog_match_status = 'verified_linked'
        AND p.id IS NOT NULL
        AND COALESCE(p.verification_status, 'verified') <> 'rejected'
        AND COALESCE(p.is_active, true) = true
      )
      OR (
        o.catalog_match_status = 'candidate_pending_review'
        AND o.product_id IS NOT NULL
        AND p.id IS NOT NULL
        AND p.verification_status IN ('verified', 'candidate')
        AND COALESCE(p.is_active, true) = true
      )
      THEN NULLIF(btrim(p.brand_name), '')
      ELSE NULL
    END
  ) AS brand_name_en,
  CASE
    WHEN (p.id IS NOT NULL AND NULLIF(btrim(p.brand_name), '') IS NOT NULL)
      OR (b.name_en IS NOT NULL OR b.name_ar IS NOT NULL)
      OR NULLIF(btrim(o.brand_candidate_text), '') IS NOT NULL
      THEN 'supported'::text
    ELSE 'unknown'::text
  END AS brand_state,
  COALESCE(
    o.brand_candidate_text,
    CASE
      WHEN (
        o.catalog_match_status = 'verified_linked'
        AND p.id IS NOT NULL
        AND COALESCE(p.verification_status, 'verified') <> 'rejected'
        AND COALESCE(p.is_active, true) = true
      )
      OR (
        o.catalog_match_status = 'candidate_pending_review'
        AND o.product_id IS NOT NULL
        AND p.id IS NOT NULL
        AND p.verification_status IN ('verified', 'candidate')
        AND COALESCE(p.is_active, true) = true
      )
      THEN NULLIF(btrim(p.brand_name), '')
      ELSE NULL
    END
  ) AS brand_candidate_text,

  -- 37..41: Headlines & Attributes
  o.title_ar,
  o.title_en,
  o.title_ar AS normalized_title_ar,
  LOWER(TRIM(o.title_en)) AS normalized_title_en,
  '{}'::jsonb AS product_attributes,

  -- 42..50: Assortment & Physical Quantities
  o.assortment_status,
  o.known_options,
  o.sale_unit_type,
  o.inner_pack_count,
  o.each_size_value,
  o.each_size_unit,
  o.total_content_value,
  o.total_content_unit,
  o.is_indivisible_sale_unit,

  -- 51..57: Pricing & Unit Math
  o.offer_price,
  o.original_price AS source_reported_original_price,
  NULL::numeric(10,2) AS verified_non_member_price,
  'SAR'::text AS currency,
  o.price_basis,
  o.unit_price,
  o.unit_price_unit,

  -- 58..62: Derived Discount & Unit Labels
  (CASE
    WHEN o.original_price > o.offer_price THEN (o.original_price - o.offer_price)
    ELSE NULL
  END)::numeric(10,2) AS discount_amount,
  (CASE
    WHEN o.original_price > o.offer_price THEN ROUND(((o.original_price - o.offer_price) / o.original_price) * 100, 2)
    ELSE NULL
  END)::numeric(5,2) AS discount_percentage,
  (CASE
    WHEN o.inner_pack_count > 1 THEN ROUND(o.offer_price / o.inner_pack_count, 4)
    ELSE NULL
  END)::numeric(14,6) AS informational_inner_unit_price,
  CASE
    WHEN o.unit_price IS NOT NULL THEN (ROUND(o.unit_price, 2)::text || ' ر.س / ' || o.unit_price_unit)
    ELSE NULL
  END AS display_unit_price_label_ar,
  CASE
    WHEN o.unit_price IS NOT NULL THEN (ROUND(o.unit_price, 2)::text || ' SAR / ' || o.unit_price_unit)
    ELSE NULL
  END AS display_unit_price_label_en,

  -- 63..71: Promotion Mechanics & Limits
  o.promo_mechanic,
  NULL::text AS bonus_wording,
  'not_applicable'::text AS bonus_fulfillment,
  false::boolean AS is_loyalty_required,
  'none'::text AS loyalty_requirement,
  NULL::text AS quantity_limit,
  NULL::integer AS quantity_limit_value,
  NULL::text AS quantity_limit_unit,
  NULL::text AS quantity_limit_scope,

  -- 72..75: Visual Evidence & Image Precedence (Migration 012 ODI precedence)
  COALESCE(odi.public_url, pi.public_url) AS image_url,
  COALESCE(odi.storage_object_path, pi.storage_object_path) AS storage_path,
  COALESCE(odi.public_url, pi.public_url) AS thumbnail_url,
  COALESCE(odi.storage_object_path, pi.storage_object_path) AS thumbnail_storage_path,

  -- 76..81: Display Image Provenance & Subject Scopes
  COALESCE(odi.public_url, pi.public_url) AS display_image_url,
  CASE
    WHEN odi.public_url IS NOT NULL THEN
      CASE
        WHEN odi.source_kind IN ('promotional_leaflet_crop', 'leaflet_crop') AND o.assortment_status = 'single_item' AND o.product_id IS NOT NULL THEN 'exact_product'::text
        ELSE 'illustrative'::text
      END
    WHEN pi.public_url IS NOT NULL THEN 'exact_product'::text
    ELSE NULL
  END AS display_image_kind,
  CASE
    WHEN odi.public_url IS NOT NULL THEN
      CASE
        WHEN odi.source_kind IN ('promotional_leaflet_crop', 'leaflet_crop') AND o.assortment_status = 'single_item' THEN 'product_package'::text
        ELSE 'representative_assortment'::text
      END
    WHEN pi.public_url IS NOT NULL THEN 'product_package'::text
    ELSE 'unverified'::text
  END AS card_image_subject_scope,
  CASE
    WHEN odi.public_url IS NOT NULL OR pi.public_url IS NOT NULL THEN 'uploaded'::text
    ELSE 'pending'::text
  END AS card_image_upload_state,
  CASE
    WHEN odi.public_url IS NOT NULL THEN
      CASE
        WHEN odi.source_kind IN ('promotional_leaflet_crop', 'leaflet_crop') AND o.assortment_status = 'single_item' THEN 'product_package'::text
        ELSE 'representative_assortment'::text
      END
    WHEN pi.public_url IS NOT NULL THEN 'product_package'::text
    ELSE 'unverified'::text
  END AS thumbnail_subject_scope,
  CASE
    WHEN odi.public_url IS NOT NULL OR pi.public_url IS NOT NULL THEN 'uploaded'::text
    ELSE 'pending'::text
  END AS thumbnail_upload_state,

  -- 82..86: Prominence & Placement
  NULL::numeric(5,2) AS page_area_share_pct,
  (COALESCE(o.source_page_number, 1) = 1) AS is_front_page,
  false::boolean AS is_hero_offer,
  NULL::numeric(6,2) AS deal_score,
  NULL::text AS deal_label,

  -- 87..92: Temporal Validity & Lifecycle
  o.offer_start_date,
  o.offer_end_date,
  o.offer_start_date AS valid_from,
  o.offer_end_date AS valid_to,
  'published'::text AS publication_status,
  CASE
    WHEN o.offer_start_date IS NOT NULL AND (now() AT TIME ZONE 'Asia/Riyadh')::date < o.offer_start_date THEN 'upcoming'::text
    WHEN (now() AT TIME ZONE 'Asia/Riyadh')::date > o.offer_end_date THEN 'expired'::text
    ELSE 'active'::text
  END AS temporal_lifecycle_state,

  -- 93..95: Scoped Assessments, Reason Codes & Contract v2 (Dynamic & Safe)
  jsonb_build_object(
    'exact_product_comparison',
    CASE
      WHEN o.catalog_match_status = 'verified_linked'
        AND p.id IS NOT NULL
        AND COALESCE(p.verification_status, 'verified') = 'verified'
        THEN 'supported'
      ELSE 'blocked'
    END,
    'unit_price_calculation',
    CASE
      WHEN o.unit_price IS NOT NULL THEN 'supported'
      ELSE 'blocked'
    END
  ) AS scoped_assessments,
  CASE
    WHEN o.catalog_match_status = 'verified_linked'
      AND p.id IS NOT NULL
      AND COALESCE(p.verification_status, 'verified') = 'verified'
      THEN
        CASE
          WHEN odi.public_url IS NOT NULL OR pi.public_url IS NOT NULL THEN ARRAY[]::text[]
          ELSE ARRAY['MEDIA_UPLOAD_PENDING']::text[]
        END
    ELSE
      CASE
        WHEN odi.public_url IS NOT NULL OR pi.public_url IS NOT NULL THEN ARRAY['COMPARISON_DISABLED_NO_VERIFIED_SKU']::text[]
        ELSE ARRAY['COMPARISON_DISABLED_NO_VERIFIED_SKU', 'MEDIA_UPLOAD_PENDING']::text[]
      END
  END AS reason_codes,
  NULL::jsonb AS consumer_contract_v2,

  -- 96..98: Timestamps
  o.published_at,
  o.created_at,
  o.updated_at

FROM public.offers o
JOIN public.supermarkets s ON o.supermarket_id = s.id
LEFT JOIN public.products p ON p.id = o.product_id
LEFT JOIN public.categories cat ON COALESCE(o.category_id, p.category_id) = cat.id
LEFT JOIN public.cities c ON o.city_id = c.id
LEFT JOIN public.regions r ON o.region_id = r.id
LEFT JOIN public.brands b ON COALESCE(o.brand_id, p.brand_id) = b.id
LEFT JOIN public.product_images pi ON pi.product_id = o.product_id
  AND pi.role = 'primary'
  AND pi.approval_status = 'approved'
  AND (
    (
      o.catalog_match_status = 'verified_linked'
      AND (
        p.id IS NULL
        OR (
          COALESCE(p.verification_status, 'verified') <> 'rejected'
          AND COALESCE(p.is_active, true) = true
        )
      )
    )
    OR (
      o.catalog_match_status = 'candidate_pending_review'
      AND o.product_id IS NOT NULL
      AND p.id IS NOT NULL
      AND p.verification_status IN ('verified', 'candidate')
      AND COALESCE(p.is_active, true) = true
    )
  )
LEFT JOIN public.offer_display_images odi ON odi.offer_id = o.id
  AND odi.approval_status = 'approved'
WHERE o.status = 'published';

-- Preserve client access grants
GRANT SELECT ON public.v_consumer_offers TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_consumer_offers_for_shopping_date(date, text, text) TO anon, authenticated;

COMMIT;
