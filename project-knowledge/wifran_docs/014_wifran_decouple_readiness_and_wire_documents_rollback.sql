-- ============================================================================
-- Rollback Migration 014: Restore Migration 010 check_wifran_schema_readiness
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Restore original check_wifran_schema_readiness() from Migration 010
CREATE OR REPLACE FUNCTION public.check_wifran_schema_readiness()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'has_migration_009_alias_proposals', EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'product_alias_proposals'
    ),
    'has_migration_009_alias_audit', EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'product_alias_audit_log'
    ),
    'has_migration_009_approve_fn', EXISTS (
      SELECT 1 FROM information_schema.routines
      WHERE routine_schema = 'public' AND routine_name = 'approve_product_alias_atomic'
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
    'has_offers_source_document_col', EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'source_document_id'
    ),
    'has_offers_source_unique_idx', EXISTS (
      SELECT 1 FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'offers' AND indexdef ILIKE '%UNIQUE%source_offer_id%'
    )
  );
$$;

REVOKE ALL ON FUNCTION public.check_wifran_schema_readiness() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_wifran_schema_readiness() TO service_role;

-- Note: offer_sources columns and constraints are additive and safe to retain.

COMMIT;
