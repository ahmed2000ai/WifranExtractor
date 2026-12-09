-- ============================================================================
-- Rollback Migration 023: WPR-006A-R1 Multi-Product Offer Associations
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DROP VIEW IF EXISTS public.v_consumer_offer_product_associations;

ALTER TABLE IF EXISTS public.wpr_resolution_batches
  DROP COLUMN IF EXISTS excluded_offers,
  DROP COLUMN IF EXISTS non_item_exclusions,
  DROP COLUMN IF EXISTS catalog_brand_count,
  DROP COLUMN IF EXISTS catalog_product_count,
  DROP COLUMN IF EXISTS catalog_source_mode;

DROP TABLE IF EXISTS public.offer_product_associations CASCADE;

DO $$ BEGIN
  IF to_regclass('public._applied_migrations') IS NOT NULL THEN
    DELETE FROM public._applied_migrations
    WHERE id IN ('023_wifran_offer_product_associations.sql', '023_wifran_offer_product_associations');
  END IF;
END $$;

COMMIT;
