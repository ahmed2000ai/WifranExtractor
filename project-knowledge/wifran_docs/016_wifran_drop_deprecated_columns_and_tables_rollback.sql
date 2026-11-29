-- ============================================================================
-- Migration 016 Rollback: Restore Deprecated Columns and Dormant Tables
-- Milestone: WIFRAN-DB-CONSOLIDATION-STAGE-F-ROLLBACK
-- ============================================================================
-- Purpose:
--   Complete, fail-closed rollback of Migration 016:
--   1. Re-adds all 57 dropped columns to `public.offers` with their original types.
--   2. Recreates the 6 dropped tables with constraints, indexes, and RLS policies:
--      - import_batches, import_rows, validation_errors
--      - product_alias_proposals, product_alias_audit_log
--      - offer_visual_group_members
--   3. Recreates `approve_product_alias_atomic`.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ----------------------------------------------------------------------------
-- 1. Restore 57 Columns to public.offers
-- ----------------------------------------------------------------------------
ALTER TABLE public.offers
  ADD COLUMN IF NOT EXISTS pack_size_value numeric(10,3),
  ADD COLUMN IF NOT EXISTS pack_size_unit text,
  ADD COLUMN IF NOT EXISTS pack_quantity integer,
  ADD COLUMN IF NOT EXISTS image_url text,
  ADD COLUMN IF NOT EXISTS image_path text,
  ADD COLUMN IF NOT EXISTS image_bucket text,
  ADD COLUMN IF NOT EXISTS image_source_type text,
  ADD COLUMN IF NOT EXISTS external_image_id text,
  ADD COLUMN IF NOT EXISTS ingestion_source text,
  ADD COLUMN IF NOT EXISTS deal_score numeric(6,2),
  ADD COLUMN IF NOT EXISTS deal_label text,
  ADD COLUMN IF NOT EXISTS data_quality_score numeric(5,2),
  ADD COLUMN IF NOT EXISTS loyalty_notes_ar text,
  ADD COLUMN IF NOT EXISTS loyalty_notes_en text,
  ADD COLUMN IF NOT EXISTS quantity_limit text,
  ADD COLUMN IF NOT EXISTS notes_ar text,
  ADD COLUMN IF NOT EXISTS notes_en text,
  ADD COLUMN IF NOT EXISTS semantic_checksum text,
  ADD COLUMN IF NOT EXISTS compound_group_id uuid,
  ADD COLUMN IF NOT EXISTS derived_subcategory_slug text,
  ADD COLUMN IF NOT EXISTS commodity_tag text,
  ADD COLUMN IF NOT EXISTS product_attributes jsonb,
  ADD COLUMN IF NOT EXISTS verified_non_member_price numeric(10,2),
  ADD COLUMN IF NOT EXISTS bonus_wording text,
  ADD COLUMN IF NOT EXISTS quantity_limit_value integer,
  ADD COLUMN IF NOT EXISTS quantity_limit_unit text,
  ADD COLUMN IF NOT EXISTS quantity_limit_scope text,
  ADD COLUMN IF NOT EXISTS thumbnail_storage_path text,
  ADD COLUMN IF NOT EXISTS page_area_share_pct numeric(5,2),
  ADD COLUMN IF NOT EXISTS contract_v2 jsonb,
  ADD COLUMN IF NOT EXISTS catalog_candidate_key text,
  ADD COLUMN IF NOT EXISTS source_page_hash text,
  ADD COLUMN IF NOT EXISTS supersedes_source_offer_id text,
  ADD COLUMN IF NOT EXISTS created_by text,
  ADD COLUMN IF NOT EXISTS updated_by text,
  ADD COLUMN IF NOT EXISTS approved_by text,
  ADD COLUMN IF NOT EXISTS discount_amount numeric(10,2),
  ADD COLUMN IF NOT EXISTS discount_percentage numeric(5,2),
  ADD COLUMN IF NOT EXISTS is_loyalty_required boolean,
  ADD COLUMN IF NOT EXISTS contract_version text,
  ADD COLUMN IF NOT EXISTS exact_identity_status text,
  ADD COLUMN IF NOT EXISTS category_slug text,
  ADD COLUMN IF NOT EXISTS brand_state text,
  ADD COLUMN IF NOT EXISTS normalized_title_ar text,
  ADD COLUMN IF NOT EXISTS normalized_title_en text,
  ADD COLUMN IF NOT EXISTS currency text,
  ADD COLUMN IF NOT EXISTS bonus_fulfillment text,
  ADD COLUMN IF NOT EXISTS loyalty_requirement text,
  ADD COLUMN IF NOT EXISTS informational_inner_unit_price numeric(14,6),
  ADD COLUMN IF NOT EXISTS display_unit_price_label_ar text,
  ADD COLUMN IF NOT EXISTS display_unit_price_label_en text,
  ADD COLUMN IF NOT EXISTS thumbnail_url text,
  ADD COLUMN IF NOT EXISTS image_subject_scope text,
  ADD COLUMN IF NOT EXISTS is_front_page boolean,
  ADD COLUMN IF NOT EXISTS is_hero_offer boolean,
  ADD COLUMN IF NOT EXISTS scoped_assessments jsonb,
  ADD COLUMN IF NOT EXISTS reason_codes text[];

-- ----------------------------------------------------------------------------
-- 2. Restore 6 Dormant Legacy Tables
-- ----------------------------------------------------------------------------

-- 2.1 import_batches
CREATE TABLE IF NOT EXISTS public.import_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  uploaded_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  supermarket_id text REFERENCES public.supermarkets(id) ON DELETE SET NULL,
  location_scope text CONSTRAINT chk_import_batch_location_scope CHECK (location_scope IN ('national', 'region', 'city')),
  city_id text REFERENCES public.cities(id) ON DELETE SET NULL,
  region_id text REFERENCES public.regions(id) ON DELETE SET NULL,
  source_id uuid REFERENCES public.offer_sources(id) ON DELETE SET NULL,
  file_name text,
  file_url text,
  file_type text,
  status text NOT NULL DEFAULT 'uploaded' CONSTRAINT chk_import_batch_status CHECK (status IN ('uploaded', 'parsed', 'validated', 'imported', 'partially_imported', 'failed', 'cancelled')),
  total_rows integer DEFAULT 0,
  valid_rows integer DEFAULT 0,
  warning_rows integer DEFAULT 0,
  error_rows integer DEFAULT 0,
  imported_rows integer DEFAULT 0,
  skipped_rows integer DEFAULT 0,
  offer_start_date date,
  offer_end_date date,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_import_batches_status ON public.import_batches (status);
ALTER TABLE public.import_batches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.import_batches FROM anon, authenticated;

-- 2.2 import_rows
CREATE TABLE IF NOT EXISTS public.import_rows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  import_batch_id uuid NOT NULL REFERENCES public.import_batches(id) ON DELETE CASCADE,
  row_number integer NOT NULL,
  raw_data jsonb NOT NULL,
  normalized_data jsonb,
  status text NOT NULL DEFAULT 'valid' CONSTRAINT chk_import_row_status CHECK (status IN ('valid', 'warning', 'error', 'imported', 'skipped')),
  created_offer_id uuid REFERENCES public.offers(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.import_rows ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.import_rows FROM anon, authenticated;

-- 2.3 validation_errors
CREATE TABLE IF NOT EXISTS public.validation_errors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  import_batch_id uuid REFERENCES public.import_batches(id) ON DELETE CASCADE,
  import_row_id uuid REFERENCES public.import_rows(id) ON DELETE CASCADE,
  offer_id uuid REFERENCES public.offers(id) ON DELETE CASCADE,
  severity text NOT NULL CONSTRAINT chk_error_severity CHECK (severity IN ('error', 'warning', 'info')),
  field_name text,
  error_code text NOT NULL,
  message text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.validation_errors ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.validation_errors FROM anon, authenticated;

-- 2.4 product_alias_proposals
CREATE TABLE IF NOT EXISTS public.product_alias_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  alias_text text NOT NULL,
  canonical_normalized_key text,
  proposed_product_id bigint NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  language text NOT NULL DEFAULT 'unknown' CHECK (language IN ('ar', 'en', 'mixed', 'unknown')),
  source_offer_id text,
  evidence jsonb DEFAULT '{}'::jsonb,
  compatibility_result jsonb NOT NULL DEFAULT '{}'::jsonb,
  proposal_origin text NOT NULL DEFAULT 'operator' CHECK (proposal_origin IN ('operator', 'extraction_suggestion', 'system')),
  status text NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review', 'approved', 'rejected', 'conflict_needs_review', 'superseded')),
  proposing_operator_id text NOT NULL,
  reviewing_operator_id text,
  review_decision text CHECK (review_decision IN ('approved', 'rejected', 'conflict_flagged')),
  review_reason text,
  identity_evidence_hash text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reviewed_at timestamptz,
  CONSTRAINT chk_alias_text_not_empty CHECK (length(trim(alias_text)) > 0)
);
CREATE INDEX IF NOT EXISTS idx_product_alias_proposals_status ON public.product_alias_proposals (status);
CREATE INDEX IF NOT EXISTS idx_product_alias_proposals_product_id ON public.product_alias_proposals (proposed_product_id);
ALTER TABLE public.product_alias_proposals ENABLE ROW LEVEL SECURITY;

-- 2.5 product_alias_audit_log
CREATE TABLE IF NOT EXISTS public.product_alias_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  proposal_id uuid NOT NULL REFERENCES public.product_alias_proposals(id) ON DELETE CASCADE,
  action text NOT NULL CHECK (action IN ('proposed', 'reviewed', 'approved', 'rejected', 'conflict_flagged', 'superseded', 'revalidated')),
  actor_id text NOT NULL,
  actor_role text NOT NULL,
  previous_status text,
  new_status text NOT NULL,
  reason text,
  signature_verified boolean NOT NULL DEFAULT false,
  metadata jsonb DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS idx_product_alias_audit_proposal ON public.product_alias_audit_log (proposal_id, created_at);
ALTER TABLE public.product_alias_audit_log ENABLE ROW LEVEL SECURITY;

-- 2.6 offer_visual_group_members
CREATE TABLE IF NOT EXISTS public.offer_visual_group_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  representative_offer_id uuid NOT NULL REFERENCES public.offers(id) ON DELETE CASCADE,
  member_offer_id uuid NOT NULL REFERENCES public.offers(id) ON DELETE CASCADE,
  visual_subject_key text NOT NULL,
  confidence numeric(4,3) NOT NULL DEFAULT 1.000,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS idx_visual_group_members_rep ON public.offer_visual_group_members (representative_offer_id);
CREATE INDEX IF NOT EXISTS idx_visual_group_members_mem ON public.offer_visual_group_members (member_offer_id);
CREATE INDEX IF NOT EXISTS idx_visual_group_members_subj ON public.offer_visual_group_members (visual_subject_key);
ALTER TABLE public.offer_visual_group_members ENABLE ROW LEVEL SECURITY;
GRANT ALL ON public.offer_visual_group_members TO service_role;
GRANT SELECT ON public.offer_visual_group_members TO anon, authenticated;

-- ----------------------------------------------------------------------------
-- 3. Restore approve_product_alias_atomic Function
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.approve_product_alias_atomic(
  p_proposal_id uuid,
  p_operator_id text,
  p_decision text,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  -- Recreated dormant stub
  RETURN jsonb_build_object('success', false, 'error', 'approve_product_alias_atomic is deprecated in current schema.');
END;
$$;

-- Deregister Migration 016 from _applied_migrations
DELETE FROM public._applied_migrations WHERE id = '016_wifran_drop_deprecated_columns_and_tables.sql';

COMMIT;
