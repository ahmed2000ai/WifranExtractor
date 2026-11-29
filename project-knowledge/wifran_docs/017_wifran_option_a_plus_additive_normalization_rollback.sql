-- ============================================================================
-- Migration 017 PARTIAL Rollback: Revert Option A+ View/Column Extensions Only
-- ============================================================================
-- IMPORTANT RECOVERY POLICY NOTICE (§8):
--   This script is a PARTIAL / BEST-EFFORT schema rollback, NOT a complete
--   pre-017 database restoration. Specifically, it does NOT restore:
--     1. Obsolete pre-017 helper overloads dropped cleanly by 017
--     2. Seeded unit rows updated via ON CONFLICT in 017
--     3. Pre-017 invalid `products.approved_primary_image_id` pointers cleared
--        before attaching `fk_products_approved_primary_image_same_product`
--   For complete schema & data recovery after a committed Migration 017 or 019,
--   restore from the verified pre-migration Phase 0 database backup.
--
-- Avoids blind DROP ... CASCADE; verifies zero external view/routine
-- dependencies before recreating Migration 015 98-column view.
-- ============================================================================
BEGIN;

SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '60s';

-- Ensure Migration 018 repairs were already rolled back or zero pending repairs remain
DO $$
DECLARE
  v_pending_repairs integer := 0;
  v_ext_deps text;
BEGIN
  IF to_regclass('public.migration_applied_repairs') IS NOT NULL THEN
    SELECT COUNT(*) INTO v_pending_repairs
    FROM public.migration_applied_repairs
    WHERE reverted_at IS NULL;
    IF v_pending_repairs > 0 THEN
      RAISE EXCEPTION 'ROLLBACK_017_BLOCKED: % un-reverted Migration 018 repair(s) remain. Execute 018 rollback first.', v_pending_repairs;
    END IF;
  END IF;

  -- Check for unexpected dependent views or routines on v_consumer_offers instead of blind CASCADE
  SELECT string_agg(dep_desc, ', ')
    INTO v_ext_deps
  FROM (
    SELECT 'view:' || n.nspname || '.' || c.relname AS dep_desc
    FROM pg_depend d
    JOIN pg_rewrite rw ON rw.oid = d.objid
    JOIN pg_class c ON c.oid = rw.ev_class
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE d.refobjid = 'public.v_consumer_offers'::regclass
      AND c.relname <> 'v_consumer_offers'
    UNION ALL
    SELECT 'routine:' || n.nspname || '.' || p.proname AS dep_desc
    FROM pg_depend d
    JOIN pg_proc p ON p.oid = d.objid
    JOIN pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_type t ON t.typrelid = 'public.v_consumer_offers'::regclass
    WHERE d.refobjid = t.oid
      AND NOT (n.nspname = 'public' AND p.proname = 'get_consumer_offers_for_shopping_date')
  ) deps;

  IF v_ext_deps IS NOT NULL THEN
    RAISE EXCEPTION 'ROLLBACK_017_BLOCKED: Unexpected dependent views/routines exist on v_consumer_offers (%). Resolve before dropping view.', v_ext_deps;
  END IF;
END $$;

DROP FUNCTION IF EXISTS public.get_consumer_offers_for_shopping_date(date, text, text);
DROP VIEW IF EXISTS public.v_consumer_offers;

-- Recreate exact 98-column baseline view from Migration 015
CREATE OR REPLACE VIEW public.v_consumer_offers
WITH (security_invoker = false)
AS
SELECT
  o.id, o.source_offer_id, o.source_revision, NULL::text AS semantic_checksum,
  'wifran.extractor.offer/2.0'::text AS contract_version, NULL::text AS compound_group_id,
  NULL::text AS supersedes_source_offer_id,
  o.supermarket_id, s.name_ar AS supermarket_name_ar, s.name_en AS supermarket_name_en,
  s.slug AS supermarket_slug, s.code AS supermarket_code, s.logo_url AS supermarket_logo_url,
  o.location_scope, o.city_id, c.name_ar AS city_name_ar, c.name_en AS city_name_en,
  c.code AS city_code, o.region_id, r.name_ar AS region_name_ar, r.name_en AS region_name_en, r.code AS region_code,
  CASE
    WHEN o.catalog_match_status = 'verified_linked'
      AND (p.id IS NULL OR (COALESCE(p.verification_status, 'verified') <> 'rejected' AND COALESCE(p.is_active, true) = true))
    THEN o.product_id
    WHEN o.catalog_match_status = 'candidate_pending_review'
      AND o.product_id IS NOT NULL AND p.id IS NOT NULL AND p.verification_status IN ('verified', 'candidate')
      AND COALESCE(p.is_active, true) = true
    THEN o.product_id
    ELSE NULL
  END AS product_id,
  CASE WHEN o.catalog_match_status = 'verified_linked' THEN 'verified_sku'::text ELSE 'unresolved'::text END AS exact_identity_status,
  COALESCE(o.category_id, p.category_id) AS category_id,
  cat.name_ar AS category_name_ar, cat.name_en AS category_name_en, cat.slug AS category_slug,
  NULL::text AS derived_subcategory_slug, NULL::text AS commodity_tag, o.item_domain,
  COALESCE(o.brand_id, p.brand_id) AS brand_id, b.name_ar AS brand_name_ar,
  COALESCE(b.name_en, CASE WHEN p.id IS NOT NULL THEN NULLIF(btrim(p.brand_name), '') ELSE NULL END) AS brand_name_en,
  CASE
    WHEN (p.id IS NOT NULL AND NULLIF(btrim(p.brand_name), '') IS NOT NULL)
      OR (b.name_en IS NOT NULL OR b.name_ar IS NOT NULL)
      OR NULLIF(btrim(o.brand_candidate_text), '') IS NOT NULL
      THEN 'supported'::text ELSE 'unknown'::text
  END AS brand_state,
  COALESCE(o.brand_candidate_text, NULLIF(btrim(p.brand_name), '')) AS brand_candidate_text,
  o.title_ar, o.title_en, o.title_ar AS normalized_title_ar, LOWER(TRIM(o.title_en)) AS normalized_title_en,
  '{}'::jsonb AS product_attributes,
  o.assortment_status, o.known_options, o.sale_unit_type, o.inner_pack_count,
  o.each_size_value, o.each_size_unit, o.total_content_value, o.total_content_unit, o.is_indivisible_sale_unit,
  o.offer_price, o.original_price AS source_reported_original_price, NULL::numeric(10,2) AS verified_non_member_price,
  'SAR'::text AS currency, o.price_basis, o.unit_price, o.unit_price_unit,
  (CASE WHEN o.original_price > o.offer_price THEN (o.original_price - o.offer_price) ELSE NULL END)::numeric(10,2) AS discount_amount,
  (CASE WHEN o.original_price > o.offer_price THEN ROUND(((o.original_price - o.offer_price) / o.original_price) * 100, 2) ELSE NULL END)::numeric(5,2) AS discount_percentage,
  (CASE WHEN o.inner_pack_count > 1 THEN ROUND(o.offer_price / o.inner_pack_count, 4) ELSE NULL END)::numeric(14,6) AS informational_inner_unit_price,
  CASE WHEN o.unit_price IS NOT NULL THEN (ROUND(o.unit_price, 2)::text || ' ر.س / ' || o.unit_price_unit) ELSE NULL END AS display_unit_price_label_ar,
  CASE WHEN o.unit_price IS NOT NULL THEN (ROUND(o.unit_price, 2)::text || ' SAR / ' || o.unit_price_unit) ELSE NULL END AS display_unit_price_label_en,
  o.promo_mechanic, NULL::text AS bonus_wording, 'not_applicable'::text AS bonus_fulfillment,
  false::boolean AS is_loyalty_required, 'none'::text AS loyalty_requirement,
  NULL::text AS quantity_limit, NULL::integer AS quantity_limit_value, NULL::text AS quantity_limit_unit, NULL::text AS quantity_limit_scope,
  COALESCE(odi.public_url, pi.public_url) AS image_url,
  COALESCE(odi.storage_object_path, pi.storage_object_path) AS storage_path,
  COALESCE(odi.public_url, pi.public_url) AS thumbnail_url,
  COALESCE(odi.storage_object_path, pi.storage_object_path) AS thumbnail_storage_path,
  COALESCE(odi.public_url, pi.public_url) AS display_image_url,
  CASE WHEN odi.public_url IS NOT NULL THEN 'illustrative'::text WHEN pi.public_url IS NOT NULL THEN 'exact_product'::text ELSE NULL END AS display_image_kind,
  CASE WHEN odi.public_url IS NOT NULL THEN 'representative_assortment'::text WHEN pi.public_url IS NOT NULL THEN 'product_package'::text ELSE 'unverified'::text END AS card_image_subject_scope,
  CASE WHEN odi.public_url IS NOT NULL OR pi.public_url IS NOT NULL THEN 'uploaded'::text ELSE 'pending'::text END AS card_image_upload_state,
  CASE WHEN odi.public_url IS NOT NULL THEN 'representative_assortment'::text WHEN pi.public_url IS NOT NULL THEN 'product_package'::text ELSE 'unverified'::text END AS thumbnail_subject_scope,
  CASE WHEN odi.public_url IS NOT NULL OR pi.public_url IS NOT NULL THEN 'uploaded'::text ELSE 'pending'::text END AS thumbnail_upload_state,
  NULL::numeric(5,2) AS page_area_share_pct, (COALESCE(o.source_page_number, 1) = 1) AS is_front_page,
  false::boolean AS is_hero_offer, NULL::numeric(6,2) AS deal_score, NULL::text AS deal_label,
  o.offer_start_date, o.offer_end_date, o.offer_start_date AS valid_from, o.offer_end_date AS valid_to,
  'published'::text AS publication_status,
  CASE
    WHEN o.offer_start_date IS NOT NULL AND (now() AT TIME ZONE 'Asia/Riyadh')::date < o.offer_start_date THEN 'upcoming'::text
    WHEN (now() AT TIME ZONE 'Asia/Riyadh')::date > o.offer_end_date THEN 'expired'::text
    ELSE 'active'::text
  END AS temporal_lifecycle_state,
  jsonb_build_object(
    'exact_product_comparison', CASE WHEN o.catalog_match_status = 'verified_linked' AND p.id IS NOT NULL AND COALESCE(p.verification_status, 'verified') = 'verified' THEN 'supported' ELSE 'blocked' END,
    'unit_price_calculation', CASE WHEN o.unit_price IS NOT NULL THEN 'supported' ELSE 'blocked' END
  ) AS scoped_assessments,
  ARRAY[]::text[] AS reason_codes,
  NULL::jsonb AS consumer_contract_v2,
  o.published_at, o.created_at, o.updated_at
FROM public.offers o
JOIN public.supermarkets s ON o.supermarket_id = s.id
LEFT JOIN public.products p ON p.id = o.product_id
LEFT JOIN public.categories cat ON COALESCE(o.category_id, p.category_id) = cat.id
LEFT JOIN public.cities c ON o.city_id = c.id
LEFT JOIN public.regions r ON o.region_id = r.id
LEFT JOIN public.brands b ON COALESCE(o.brand_id, p.brand_id) = b.id
LEFT JOIN public.product_images pi ON pi.product_id = o.product_id AND pi.role = 'primary' AND pi.approval_status = 'approved'
LEFT JOIN public.offer_display_images odi ON odi.offer_id = o.id AND odi.approval_status = 'approved'
WHERE o.status = 'published';

GRANT SELECT ON public.v_consumer_offers TO anon, authenticated;

-- Recreate dependent Migration 008 consumer RPC function over the restored 98-col view
CREATE OR REPLACE FUNCTION public.get_consumer_offers_for_shopping_date(
  p_shopping_date date DEFAULT (now() AT TIME ZONE 'Asia/Riyadh')::date,
  p_city_id text DEFAULT NULL,
  p_region_id text DEFAULT NULL
)
RETURNS SETOF public.v_consumer_offers
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT v.*
  FROM public.v_consumer_offers v
  WHERE v.offer_start_date <= p_shopping_date
    AND v.offer_end_date >= p_shopping_date
    AND (
      v.location_scope = 'national'
      OR (p_city_id IS NOT NULL AND v.city_id = p_city_id)
      OR (p_region_id IS NOT NULL AND v.region_id = p_region_id)
      OR (
        p_city_id IS NOT NULL AND v.region_id = (
          SELECT c.region_id FROM public.cities c WHERE c.id = p_city_id LIMIT 1
        )
      )
    )
  ORDER BY v.deal_score DESC NULLS LAST, v.offer_price ASC;
$$;

GRANT EXECUTE ON FUNCTION public.get_consumer_offers_for_shopping_date(date, text, text) TO anon, authenticated;

-- Restore baseline RLS policies & pre-017 check_wifran_schema_readiness() from Migration 014
DROP POLICY IF EXISTS "Allow admins read offer history" ON public.offer_status_history;
CREATE POLICY "Allow public read offer history" ON public.offer_status_history FOR SELECT USING (true);
CREATE POLICY "Allow public select active published offers" ON public.offers FOR SELECT USING (
  status = 'published'
  AND (offer_start_date IS NULL OR offer_start_date <= current_date)
  AND offer_end_date >= current_date
);
GRANT SELECT ON public.offers TO anon, authenticated;

DROP POLICY IF EXISTS "Allow users to manage own shopping list items" ON public.shopping_list_items;
CREATE POLICY "Allow users to manage own shopping list items"
  ON public.shopping_list_items FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM public.shopping_lists
      WHERE public.shopping_lists.id = shopping_list_id
        AND public.shopping_lists.user_id = auth.uid()
    )
  );

CREATE OR REPLACE FUNCTION public.check_wifran_schema_readiness()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
AS $$
  SELECT jsonb_build_object(
    'has_migration_009_alias_proposals', true,
    'has_migration_009_alias_audit', true,
    'has_migration_009_approve_fn', true,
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
    )
  );
$$;

-- Drop triggers/functions added by 017
DROP TRIGGER IF EXISTS trg_recalculate_linked_offers_on_product_update ON public.products;
DROP FUNCTION IF EXISTS public.fn_propagate_product_packaging_to_offers();
DROP TRIGGER IF EXISTS trg_revalidate_children_on_offer_source_update ON public.offer_sources;
DROP FUNCTION IF EXISTS public.fn_revalidate_children_on_offer_source_update();
DROP TRIGGER IF EXISTS trg_validate_offer_parent_inheritance ON public.offers;
DROP FUNCTION IF EXISTS public.fn_validate_offer_parent_inheritance();
DROP TRIGGER IF EXISTS trg_sync_offer_sources_fields ON public.offer_sources;
DROP FUNCTION IF EXISTS public.fn_sync_offer_sources_fields();
DROP TRIGGER IF EXISTS trg_protect_product_approved_primary_image ON public.product_images;
DROP FUNCTION IF EXISTS public.fn_protect_product_approved_primary_image();
DROP TRIGGER IF EXISTS trg_validate_product_primary_image ON public.products;
DROP FUNCTION IF EXISTS public.fn_validate_product_primary_image();
DROP TRIGGER IF EXISTS trg_sync_supermarket_region_from_city ON public.supermarket_regions;
DROP FUNCTION IF EXISTS public.fn_sync_supermarket_region_from_city();
DROP TRIGGER IF EXISTS trg_prevent_category_cycle ON public.categories;
DROP FUNCTION IF EXISTS public.fn_prevent_category_cycle();

DROP TABLE IF EXISTS public.migration_applied_repairs;

ALTER TABLE public.publication_journal_mutations
  DROP COLUMN IF EXISTS journal_schema_version,
  DROP COLUMN IF EXISTS migration_compatibility_metadata;

ALTER TABLE public.publication_operations
  DROP COLUMN IF EXISTS journal_schema_version,
  DROP COLUMN IF EXISTS migration_compatibility_metadata;

ALTER TABLE public.offers
  DROP CONSTRAINT IF EXISTS fk_offers_last_publish_op,
  DROP CONSTRAINT IF EXISTS chk_offers_verified_linked_has_product,
  DROP CONSTRAINT IF EXISTS chk_offers_override_scope_tuple,
  DROP CONSTRAINT IF EXISTS chk_offers_override_location_scope,
  DROP CONSTRAINT IF EXISTS chk_offers_override_dates,
  DROP CONSTRAINT IF EXISTS chk_offers_buy_n_requires_qty,
  DROP CONSTRAINT IF EXISTS chk_offers_original_price_basis,
  DROP CONSTRAINT IF EXISTS chk_offers_factory_bonus_pair,
  DROP CONSTRAINT IF EXISTS chk_offers_checkout_multibuy_qty,
  DROP COLUMN IF EXISTS override_city_id,
  DROP COLUMN IF EXISTS override_region_id,
  DROP COLUMN IF EXISTS override_location_scope,
  DROP COLUMN IF EXISTS override_end_date,
  DROP COLUMN IF EXISTS override_start_date,
  DROP COLUMN IF EXISTS original_price_basis,
  DROP COLUMN IF EXISTS factory_bonus_free_qty,
  DROP COLUMN IF EXISTS factory_bonus_paid_qty,
  DROP COLUMN IF EXISTS retailer_checkout_multibuy_qty;

ALTER TABLE public.offer_sources
  DROP CONSTRAINT IF EXISTS chk_offer_sources_location_tuple,
  DROP CONSTRAINT IF EXISTS chk_offer_sources_location_scope,
  DROP CONSTRAINT IF EXISTS chk_offer_sources_dates;

DROP INDEX IF EXISTS public.uq_offer_display_images_one_approved_per_offer;

ALTER TABLE public.products
  DROP CONSTRAINT IF EXISTS fk_products_approved_primary_image_same_product,
  DROP CONSTRAINT IF EXISTS chk_products_category_attributes_obj,
  DROP COLUMN IF EXISTS category_attributes,
  DROP COLUMN IF EXISTS fat_content,
  DROP COLUMN IF EXISTS product_form;

ALTER TABLE public.product_images
  DROP CONSTRAINT IF EXISTS uq_product_images_id_product;

DROP TABLE IF EXISTS public.brand_aliases;
ALTER TABLE public.brands DROP COLUMN IF EXISTS normalized_key;

ALTER TABLE public.categories
  DROP CONSTRAINT IF EXISTS fk_categories_default_unit_type,
  DROP CONSTRAINT IF EXISTS chk_categories_no_self_parent;

DROP FUNCTION IF EXISTS public.compute_authoritative_offer_unit_pricing(numeric, text, text, integer, numeric, text, numeric, text, boolean, text, integer, integer, integer);
DROP FUNCTION IF EXISTS public.normalize_measurement_unit_code(text);

COMMIT;
