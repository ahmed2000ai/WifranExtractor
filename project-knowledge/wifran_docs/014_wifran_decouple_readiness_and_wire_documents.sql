-- ============================================================================
-- Migration 014: Decouple Schema Readiness & Rehabilitate Document Sources
-- Milestone: WIFRAN-DB-CONSOLIDATION-STAGE-C
-- ============================================================================
-- Purpose:
--   1. Rehabilitate `public.offer_sources` as the canonical Leaflet Document entity:
--      - Add `source_document_id`, `pdf_sha256`, `file_name`, `leaflet_title`,
--        `offer_start_date`, `offer_end_date`, `location_scope`, and `updated_at`.
--      - Set default `'leaflet_pdf'` for `source_type`.
--      - Add UNIQUE constraint `uq_offer_sources_source_document_id`.
--   2. Decouple `public.check_wifran_schema_readiness()` RPC:
--      - Remove hard dependencies on dormant tables `product_alias_proposals`,
--        `product_alias_audit_log`, and function `approve_product_alias_atomic`.
--      - Verify publication journal tables, consumer view, unique index, and
--        rehabilitated `offer_sources` constraint.
--   3. Maintain least-privilege permissions and security definitions.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ----------------------------------------------------------------------------
-- 1. Rehabilitate public.offer_sources Schema
-- ----------------------------------------------------------------------------

-- Add missing canonical document columns if not already present
ALTER TABLE public.offer_sources
  ADD COLUMN IF NOT EXISTS source_document_id text,
  ADD COLUMN IF NOT EXISTS pdf_sha256 text,
  ADD COLUMN IF NOT EXISTS file_name text,
  ADD COLUMN IF NOT EXISTS leaflet_title text,
  ADD COLUMN IF NOT EXISTS offer_start_date date,
  ADD COLUMN IF NOT EXISTS offer_end_date date,
  ADD COLUMN IF NOT EXISTS location_scope text DEFAULT 'national'::text,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT now();

-- Ensure source_type has a safe default for newly inserted records
ALTER TABLE public.offer_sources
  ALTER COLUMN source_type SET DEFAULT 'leaflet_pdf'::text;

-- Enforce deterministic document deduplication with UNIQUE constraint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uq_offer_sources_source_document_id'
      AND conrelid = 'public.offer_sources'::regclass
  ) THEN
    ALTER TABLE public.offer_sources
      ADD CONSTRAINT uq_offer_sources_source_document_id UNIQUE (source_document_id);
  END IF;
END $$;

-- Index source_document_id for fast lookup
CREATE INDEX IF NOT EXISTS idx_offer_sources_source_doc_id
  ON public.offer_sources (source_document_id);

-- ----------------------------------------------------------------------------
-- 2. Decouple public.check_wifran_schema_readiness() RPC
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.check_wifran_schema_readiness()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object(
    -- Decoupled alias proposals (retired in Stage C/F; return true for backward compatibility)
    'has_migration_009_alias_proposals', true,
    'has_migration_009_alias_audit', true,
    'has_migration_009_approve_fn', true,

    -- Publication operations & journaling tables (Migration 010)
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

    -- Consumer view contract
    'has_consumer_view_v_consumer_offers', EXISTS (
      SELECT 1 FROM information_schema.views
      WHERE table_schema = 'public' AND table_name = 'v_consumer_offers'
    ),

    -- Deduplication & document provenance
    'has_offers_source_document_col', EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'source_document_id'
    ),
    'has_offers_source_unique_idx', EXISTS (
      SELECT 1 FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'offers' AND indexdef ILIKE '%UNIQUE%source_offer_id%'
    ),

    -- Rehabilitated document entity check
    'has_offer_sources_unique_doc_id', EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'uq_offer_sources_source_document_id'
        AND conrelid = 'public.offer_sources'::regclass
    )
  );
$$;

-- ----------------------------------------------------------------------------
-- 3. Security Hardening on RPC
-- ----------------------------------------------------------------------------

REVOKE ALL ON FUNCTION public.check_wifran_schema_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_wifran_schema_readiness() TO service_role;

COMMIT;
