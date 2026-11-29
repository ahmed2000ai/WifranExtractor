-- ============================================================================
-- Migration 016: Drop Deprecated Columns and Dormant Tables (Stage F)
-- Milestone: WIFRAN-DB-CONSOLIDATION-STAGE-F
-- ============================================================================
-- Purpose:
--   1. Drop 57 non-retained columns from `public.offers` (34 retired, 17 derived
--      in `v_consumer_offers`, 6 relocated to parent entities / journal mutations),
--      leaving exactly the canonical 47 columns.
--   2. Drop 6 dormant legacy tables holding 0 rows:
--      - `import_batches`, `import_rows`, `validation_errors`
--      - `product_alias_proposals`, `product_alias_audit_log`
--      - `offer_visual_group_members`
--   3. Drop obsolete function `approve_product_alias_atomic`.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ----------------------------------------------------------------------------
-- 1. Drop Deprecated & Derived Columns from public.offers
-- ----------------------------------------------------------------------------
ALTER TABLE public.offers
  DROP COLUMN IF EXISTS pack_size_value,
  DROP COLUMN IF EXISTS pack_size_unit,
  DROP COLUMN IF EXISTS pack_quantity,
  DROP COLUMN IF EXISTS image_url,
  DROP COLUMN IF EXISTS image_path,
  DROP COLUMN IF EXISTS image_bucket,
  DROP COLUMN IF EXISTS image_source_type,
  DROP COLUMN IF EXISTS external_image_id,
  DROP COLUMN IF EXISTS ingestion_source,
  DROP COLUMN IF EXISTS deal_score,
  DROP COLUMN IF EXISTS deal_label,
  DROP COLUMN IF EXISTS data_quality_score,
  DROP COLUMN IF EXISTS loyalty_notes_ar,
  DROP COLUMN IF EXISTS loyalty_notes_en,
  DROP COLUMN IF EXISTS quantity_limit,
  DROP COLUMN IF EXISTS notes_ar,
  DROP COLUMN IF EXISTS notes_en,
  DROP COLUMN IF EXISTS semantic_checksum,
  DROP COLUMN IF EXISTS compound_group_id,
  DROP COLUMN IF EXISTS derived_subcategory_slug,
  DROP COLUMN IF EXISTS commodity_tag,
  DROP COLUMN IF EXISTS product_attributes,
  DROP COLUMN IF EXISTS verified_non_member_price,
  DROP COLUMN IF EXISTS bonus_wording,
  DROP COLUMN IF EXISTS quantity_limit_value,
  DROP COLUMN IF EXISTS quantity_limit_unit,
  DROP COLUMN IF EXISTS quantity_limit_scope,
  DROP COLUMN IF EXISTS thumbnail_storage_path,
  DROP COLUMN IF EXISTS page_area_share_pct,
  DROP COLUMN IF EXISTS contract_v2,
  DROP COLUMN IF EXISTS catalog_candidate_key,
  DROP COLUMN IF EXISTS source_page_hash,
  DROP COLUMN IF EXISTS supersedes_source_offer_id,
  DROP COLUMN IF EXISTS created_by,
  DROP COLUMN IF EXISTS updated_by,
  DROP COLUMN IF EXISTS approved_by,
  DROP COLUMN IF EXISTS discount_amount,
  DROP COLUMN IF EXISTS discount_percentage,
  DROP COLUMN IF EXISTS is_loyalty_required,
  DROP COLUMN IF EXISTS contract_version,
  DROP COLUMN IF EXISTS exact_identity_status,
  DROP COLUMN IF EXISTS category_slug,
  DROP COLUMN IF EXISTS brand_state,
  DROP COLUMN IF EXISTS normalized_title_ar,
  DROP COLUMN IF EXISTS normalized_title_en,
  DROP COLUMN IF EXISTS currency,
  DROP COLUMN IF EXISTS bonus_fulfillment,
  DROP COLUMN IF EXISTS loyalty_requirement,
  DROP COLUMN IF EXISTS informational_inner_unit_price,
  DROP COLUMN IF EXISTS display_unit_price_label_ar,
  DROP COLUMN IF EXISTS display_unit_price_label_en,
  DROP COLUMN IF EXISTS thumbnail_url,
  DROP COLUMN IF EXISTS image_subject_scope,
  DROP COLUMN IF EXISTS is_front_page,
  DROP COLUMN IF EXISTS is_hero_offer,
  DROP COLUMN IF EXISTS scoped_assessments,
  DROP COLUMN IF EXISTS reason_codes;

-- ----------------------------------------------------------------------------
-- 2. Drop Dormant Legacy Tables (Zero Rows in Production & Dev)
-- ----------------------------------------------------------------------------
DROP TABLE IF EXISTS public.validation_errors CASCADE;
DROP TABLE IF EXISTS public.import_rows CASCADE;
DROP TABLE IF EXISTS public.import_batches CASCADE;
DROP TABLE IF EXISTS public.product_alias_audit_log CASCADE;
DROP TABLE IF EXISTS public.product_alias_proposals CASCADE;
DROP TABLE IF EXISTS public.offer_visual_group_members CASCADE;

-- ----------------------------------------------------------------------------
-- 3. Drop Deprecated Functions
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.approve_product_alias_atomic(bigint, text, text, text);

COMMIT;
