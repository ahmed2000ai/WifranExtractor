-- ============================================================================
-- Migration 026: Post-WPR-008 Legacy Category & Crosswalk Retirement
-- ============================================================================
-- Execute ONLY AFTER Consumer App WPR-008 deployment has switched all reads
-- away from legacy category slugs and raw legacy_id_crosswalk references.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Safety guard: fail if any product or offer references a legacy category
DO $$
DECLARE
  v_prod_cnt integer;
  v_offer_cnt integer;
BEGIN
  SELECT COUNT(*) INTO v_prod_cnt
  FROM public.products p
  JOIN public.categories c ON c.id = p.category_id
  WHERE c.taxonomy_id IS NULL;

  SELECT COUNT(*) INTO v_offer_cnt
  FROM public.offers o
  JOIN public.categories c ON c.id = o.category_id
  WHERE c.taxonomy_id IS NULL;

  IF v_prod_cnt > 0 OR v_offer_cnt > 0 THEN
    RAISE EXCEPTION 'LEGACY_CATEGORY_IN_USE: % product(s) and % offer(s) still reference legacy categories.', v_prod_cnt, v_offer_cnt;
  END IF;
END $$;

DELETE FROM public.categories
WHERE taxonomy_id IS NULL;

DROP TABLE IF EXISTS public.legacy_id_crosswalk;

DO $$ BEGIN
  IF to_regclass('public._applied_migrations') IS NOT NULL THEN
    INSERT INTO public._applied_migrations (id)
    VALUES ('026_post_wpr008_legacy_retirement.sql')
    ON CONFLICT (id) DO NOTHING;
  END IF;
END $$;

COMMIT;
