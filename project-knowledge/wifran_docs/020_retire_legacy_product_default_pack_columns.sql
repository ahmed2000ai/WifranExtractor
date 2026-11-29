-- ============================================================================
-- Migration 020: Final Pre-Launch Schema Freeze — Retire Obsolete Product
--                Default Pack Columns & Complete original_price_basis View Gating
-- Authoritative Target (when authorized): DEV (gykrbpykjhpyrdrinkuk) ONLY.
-- Do NOT modify applied Migrations 001–019.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Drop obsolete default pack/unit columns on public.products (Option A+ final)
--    Superseded by structured product identity columns:
--    each_size_value, each_size_unit, inner_pack_count, sale_unit_type.
-- ----------------------------------------------------------------------------
ALTER TABLE public.products
  DROP COLUMN IF EXISTS default_pack_size_value,
  DROP COLUMN IF EXISTS default_pack_size_unit,
  DROP COLUMN IF EXISTS default_unit_type;

-- ----------------------------------------------------------------------------
-- 2. Update public.v_consumer_offers:
--    - Preserves columns 1..110 identically
--    - Appends column 111: o.original_price_basis
--    - Tightens has_comparable_discount gating so:
--      * Any checkout multibuy (buy_n, buy_x_get_y_checkout, or retailer_checkout_multibuy_qty >= 2)
--        requires original_price_basis = 'checkout_total'
--      * Any offer with original_price_basis IN ('unknown', 'incompatible', 'single_retail_unit_for_multipack')
--        suppresses discount_amount and discount_percentage (NULL) while retaining source_reported_original_price.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.v_consumer_offers
WITH (security_invoker = false)
AS
WITH base_offers AS (
  SELECT
    o.id,
    o.source_offer_id,
    o.source_revision,
    os.supermarket_id AS eff_supermarket_id,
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
    COALESCE(o.override_location_scope, os.location_scope, 'national') AS eff_location_scope,
    CASE
      WHEN o.override_location_scope = 'national' THEN NULL::text
      WHEN o.override_location_scope = 'region' THEN NULL::text
      WHEN o.override_location_scope = 'city' THEN o.override_city_id
      WHEN os.location_scope = 'national' THEN NULL::text
      WHEN os.location_scope = 'region' THEN NULL::text
      WHEN os.location_scope = 'city' THEN os.city_id
      ELSE NULL::text
    END AS eff_city_id,
    CASE
      WHEN o.override_location_scope = 'national' THEN NULL::text
      WHEN o.override_location_scope = 'region' THEN o.override_region_id
      WHEN o.override_location_scope = 'city' THEN COALESCE(o.override_region_id, o_city.region_id)
      WHEN os.location_scope = 'national' THEN NULL::text
      WHEN os.location_scope = 'region' THEN os.region_id
      WHEN os.location_scope = 'city' THEN COALESCE(os.region_id, os_city.region_id)
      ELSE NULL::text
    END AS eff_region_id,
    COALESCE(o.override_start_date, os.offer_start_date) AS eff_start_date,
    COALESCE(o.override_end_date, os.offer_end_date) AS eff_end_date,
    public.normalize_measurement_unit_code(o.each_size_unit) AS norm_each_unit,
    public.normalize_measurement_unit_code(o.total_content_unit) AS norm_total_unit,
    public.normalize_measurement_unit_code(o.unit_price_unit) AS norm_unit_price_unit,
    public.normalize_measurement_unit_code(o.sale_unit_type) AS norm_sale_unit_type
  FROM public.offers o
  JOIN public.offer_sources os ON os.id = o.source_id
  LEFT JOIN public.cities o_city ON o_city.id = o.override_city_id
  LEFT JOIN public.cities os_city ON os_city.id = os.city_id
  WHERE o.status = 'published'
),
joined_catalog AS (
  SELECT
    b.*,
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
        CASE
          WHEN COALESCE(b.price_basis, '') IN ('buy_n', 'buy_x_get_y_checkout')
            OR (b.retailer_checkout_multibuy_qty IS NOT NULL AND b.retailer_checkout_multibuy_qty >= 2)
            THEN b.original_price_basis = 'checkout_total'
          ELSE COALESCE(b.original_price_basis, '') NOT IN ('unknown', 'incompatible', 'single_retail_unit_for_multipack')
        END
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
  o.id, o.source_offer_id, o.source_revision, NULL::text AS semantic_checksum,
  'wifran.extractor.offer/2.0'::text AS contract_version, NULL::text AS compound_group_id,
  NULL::text AS supersedes_source_offer_id,
  o.eff_supermarket_id AS supermarket_id, s.name_ar AS supermarket_name_ar, s.name_en AS supermarket_name_en,
  s.slug AS supermarket_slug, s.code AS supermarket_code, s.logo_url AS supermarket_logo_url,
  o.eff_location_scope AS location_scope, o.eff_city_id AS city_id,
  c.name_ar AS city_name_ar, c.name_en AS city_name_en, c.code AS city_code,
  o.eff_region_id AS region_id, r.name_ar AS region_name_ar, r.name_en AS region_name_en, r.code AS region_code,
  CASE WHEN o.p_link_eligible THEN o.product_id ELSE NULL END AS product_id,
  CASE WHEN o.exact_sku_eligible THEN 'verified_sku'::text ELSE 'unresolved'::text END AS exact_identity_status,
  CASE WHEN o.p_link_eligible THEN COALESCE(o.category_id, o.p_category_id) ELSE o.category_id END AS category_id,
  cat.name_ar AS category_name_ar, cat.name_en AS category_name_en, cat.slug AS category_slug,
  NULL::text AS derived_subcategory_slug, NULL::text AS commodity_tag, o.item_domain,
  CASE WHEN o.p_link_eligible THEN COALESCE(o.brand_id, o.p_brand_id) ELSE o.brand_id END AS brand_id,
  b.name_ar AS brand_name_ar,
  COALESCE(b.name_en, CASE WHEN o.p_link_eligible THEN NULLIF(btrim(o.p_brand_name), '') ELSE NULL END) AS brand_name_en,
  CASE
    WHEN (o.p_link_eligible AND NULLIF(btrim(o.p_brand_name), '') IS NOT NULL)
      OR (o.p_link_eligible AND (b.name_en IS NOT NULL OR b.name_ar IS NOT NULL))
      OR NULLIF(btrim(o.brand_candidate_text), '') IS NOT NULL
      THEN 'supported'::text ELSE 'unknown'::text
  END AS brand_state,
  COALESCE(o.brand_candidate_text, CASE WHEN o.p_link_eligible THEN NULLIF(btrim(o.p_brand_name), '') ELSE NULL END) AS brand_candidate_text,
  o.title_ar, o.title_en, o.title_ar AS normalized_title_ar, LOWER(TRIM(o.title_en)) AS normalized_title_en,
  CASE WHEN o.p_link_eligible THEN COALESCE(o.p_category_attributes, '{}'::jsonb) ELSE '{}'::jsonb END AS product_attributes,
  o.assortment_status, o.known_options,
  COALESCE(o.norm_sale_unit_type, o.sale_unit_type) AS sale_unit_type, o.inner_pack_count,
  o.each_size_value, COALESCE(o.norm_each_unit, o.each_size_unit) AS each_size_unit,
  o.total_content_value, COALESCE(o.norm_total_unit, o.total_content_unit) AS total_content_unit,
  o.is_indivisible_sale_unit,
  o.offer_price, o.original_price AS source_reported_original_price, NULL::numeric(10,2) AS verified_non_member_price,
  'SAR'::text AS currency, o.price_basis, o.eff_unit_price AS unit_price,
  o.eff_unit_price_unit AS unit_price_unit,
  (CASE WHEN o.has_comparable_discount THEN (o.original_price - o.offer_price) ELSE NULL END)::numeric(10,2) AS discount_amount,
  (CASE WHEN o.has_comparable_discount THEN ROUND(((o.original_price - o.offer_price) / o.original_price) * 100, 2) ELSE NULL END)::numeric(5,2) AS discount_percentage,
  (CASE
    WHEN COALESCE(o.price_basis, '') = 'buy_n'
      AND o.retailer_checkout_multibuy_qty IS NOT NULL AND o.retailer_checkout_multibuy_qty >= 2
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
    ) ELSE NULL
  END AS display_unit_price_label_ar,
  CASE
    WHEN o.comp_unit_price IS NOT NULL THEN (
      ROUND(o.comp_unit_price, 2)::text || ' SAR / ' ||
      CASE WHEN o.comp_denom_qty > 1 THEN o.comp_denom_qty::text ELSE '' END ||
      CASE o.comp_denom_unit WHEN 'liter' THEN 'L' WHEN 'piece' THEN 'pc' ELSE COALESCE(o.comp_denom_unit, '') END
    ) ELSE NULL
  END AS display_unit_price_label_en,
  o.promo_mechanic,
  CASE WHEN o.factory_bonus_paid_qty IS NOT NULL AND o.factory_bonus_free_qty IS NOT NULL
    THEN o.factory_bonus_paid_qty::text || '+' || o.factory_bonus_free_qty::text || ' Free' ELSE NULL::text END AS bonus_wording,
  CASE WHEN o.factory_bonus_paid_qty IS NOT NULL AND o.factory_bonus_free_qty IS NOT NULL
    THEN 'factory_packaged_bonus'::text ELSE 'not_applicable'::text END AS bonus_fulfillment,
  false::boolean AS is_loyalty_required, 'unknown'::text AS loyalty_requirement,
  NULL::text AS quantity_limit, NULL::integer AS quantity_limit_value, NULL::text AS quantity_limit_unit, NULL::text AS quantity_limit_scope,
  COALESCE(odi.public_url, pi_primary.public_url) AS image_url,
  COALESCE(odi.storage_object_path, pi_primary.storage_object_path) AS storage_path,
  COALESCE(odi.public_url, pi_primary.public_url) AS thumbnail_url,
  COALESCE(odi.storage_object_path, pi_primary.storage_object_path) AS thumbnail_storage_path,
  COALESCE(odi.public_url, pi_primary.public_url) AS display_image_url,
  CASE WHEN odi.public_url IS NOT NULL THEN CASE WHEN odi.source_kind IN ('promotional_leaflet_crop', 'leaflet_crop') AND o.assortment_status = 'single_item' AND o.p_link_eligible THEN 'exact_product'::text ELSE 'illustrative'::text END WHEN pi_primary.public_url IS NOT NULL THEN 'exact_product'::text ELSE NULL END AS display_image_kind,
  CASE WHEN odi.public_url IS NOT NULL THEN CASE WHEN odi.source_kind IN ('promotional_leaflet_crop', 'leaflet_crop') AND o.assortment_status = 'single_item' THEN 'product_package'::text ELSE 'representative_assortment'::text END WHEN pi_primary.public_url IS NOT NULL THEN 'product_package'::text ELSE 'unverified'::text END AS card_image_subject_scope,
  CASE WHEN odi.public_url IS NOT NULL OR pi_primary.public_url IS NOT NULL THEN 'uploaded'::text ELSE 'pending'::text END AS card_image_upload_state,
  CASE WHEN odi.public_url IS NOT NULL THEN CASE WHEN odi.source_kind IN ('promotional_leaflet_crop', 'leaflet_crop') AND o.assortment_status = 'single_item' THEN 'product_package'::text ELSE 'representative_assortment'::text END WHEN pi_primary.public_url IS NOT NULL THEN 'product_package'::text ELSE 'unverified'::text END AS thumbnail_subject_scope,
  CASE WHEN odi.public_url IS NOT NULL OR pi_primary.public_url IS NOT NULL THEN 'uploaded'::text ELSE 'pending'::text END AS thumbnail_upload_state,
  NULL::numeric(5,2) AS page_area_share_pct, (COALESCE(o.source_page_number, 1) = 1) AS is_front_page,
  false::boolean AS is_hero_offer, NULL::numeric(6,2) AS deal_score, NULL::text AS deal_label,
  o.eff_start_date AS offer_start_date, o.eff_end_date AS offer_end_date,
  o.eff_start_date AS valid_from, o.eff_end_date AS valid_to,
  'published'::text AS publication_status,
  CASE
    WHEN o.eff_end_date IS NULL THEN 'unknown'::text
    WHEN o.eff_start_date IS NOT NULL AND (now() AT TIME ZONE 'Asia/Riyadh')::date < o.eff_start_date THEN 'upcoming'::text
    WHEN (now() AT TIME ZONE 'Asia/Riyadh')::date > o.eff_end_date THEN 'expired'::text
    ELSE 'active'::text
  END AS temporal_lifecycle_state,
  jsonb_build_object(
    'exact_product_comparison', CASE WHEN o.exact_sku_eligible THEN 'supported' ELSE 'blocked' END,
    'unit_price_calculation', CASE WHEN o.comp_unit_price IS NOT NULL THEN 'supported' ELSE 'blocked' END
  ) AS scoped_assessments,
  CASE
    WHEN o.exact_sku_eligible THEN
      CASE WHEN odi.public_url IS NOT NULL OR pi_primary.public_url IS NOT NULL THEN ARRAY[]::text[] ELSE ARRAY['MEDIA_UPLOAD_PENDING']::text[] END
    ELSE
      CASE WHEN odi.public_url IS NOT NULL OR pi_primary.public_url IS NOT NULL THEN ARRAY['COMPARISON_DISABLED_NO_VERIFIED_SKU']::text[] ELSE ARRAY['COMPARISON_DISABLED_NO_VERIFIED_SKU', 'MEDIA_UPLOAD_PENDING']::text[] END
  END AS reason_codes,
  NULL::jsonb AS consumer_contract_v2,
  o.published_at, o.created_at, o.updated_at,
  o.source_id, o.retailer_checkout_multibuy_qty, o.factory_bonus_paid_qty, o.factory_bonus_free_qty,
  o.eff_price_per_retail_unit AS effective_price_per_retail_unit,
  o.comp_unit_price AS comparison_unit_price, o.comp_denom_qty AS comparison_denominator_qty,
  o.comp_denom_unit AS comparison_denominator_unit, o.comp_denom_basis AS comparison_denominator_basis,
  CASE WHEN o.p_link_eligible THEN o.p_product_form ELSE NULL END AS product_form,
  CASE WHEN o.p_link_eligible THEN o.p_fat_content ELSE NULL END AS fat_content,
  CASE WHEN o.p_link_eligible THEN o.p_approved_primary_image_id ELSE NULL END AS approved_primary_image_id,
  o.original_price_basis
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
-- 3. Update Schema Readiness RPC to reflect Migration 020 frozen baseline
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.check_wifran_schema_readiness()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'schema_era', 'option_a_plus_final_020',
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
        WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'source_id' AND is_nullable = 'NO'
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
        WHERE table_schema = 'public'
          AND table_name = 'offers'
          AND column_name = ANY(ARRAY[
            'supermarket_id',
            'city_id',
            'region_id',
            'location_scope',
            'offer_start_date',
            'offer_end_date',
            'source_document_id',
            'source_pdf_sha256'
          ])
      )
      AND NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'products' AND column_name = 'default_image_url'
      )
    ),
    'legacy_product_default_columns_retired', (
      NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'products'
          AND column_name = ANY(ARRAY[
            'default_pack_size_value',
            'default_pack_size_unit',
            'default_unit_type'
          ])
      )
    )
  );
$$;

REVOKE ALL ON FUNCTION public.check_wifran_schema_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_wifran_schema_readiness() TO service_role;

COMMIT;
