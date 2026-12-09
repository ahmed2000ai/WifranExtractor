-- ============================================================================
-- Migration 023: WPR-006A-R1 Multi-Product Offer Associations & Catalog Audit
-- ============================================================================
-- Purpose:
--   1. Create public.offer_product_associations to durably persist ALL
--      accepted resolver product associations per offer (single, assortment,
--      bundle, mixed existing + new products, secondary members, sub-item scope
--      and distinct sub-item price without duplicating parent offer prices).
--   2. Preserve full backward compatibility with public.offers and
--      public.v_consumer_offers (no changes to existing offer columns/views).
--   3. Add additive catalog snapshot metadata & non-item/excluded disposition
--      audit columns to public.wpr_resolution_batches.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- 1. Normalized multi-product offer association table
CREATE TABLE IF NOT EXISTS public.offer_product_associations (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  offer_id uuid NOT NULL REFERENCES public.offers(id) ON DELETE CASCADE,
  product_id bigint NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  member_order integer NOT NULL DEFAULT 1,
  is_primary boolean NOT NULL DEFAULT false,
  association_quality text NOT NULL CHECK (association_quality IN ('supported', 'likely')),
  resolution_scope text NOT NULL CHECK (resolution_scope IN ('single', 'assortment', 'bundle', 'unknown')),
  resolution_coverage text NOT NULL CHECK (resolution_coverage IN ('complete', 'partial')),
  exact_identity_candidate boolean NOT NULL DEFAULT false,
  approved_taxonomy_id text,
  category_id uuid REFERENCES public.categories(id),
  sub_item_ref text,
  sub_item_price numeric(12,2) CHECK (sub_item_price IS NULL OR sub_item_price > 0),
  sub_item_title_en text,
  sub_item_title_ar text,
  sub_item_size_value numeric(12,4),
  sub_item_size_unit text,
  sub_item_pack_count integer CHECK (sub_item_pack_count IS NULL OR sub_item_pack_count > 0),
  source_identity_correction text,
  resolution_note text,
  resolution_batch_id text,
  publish_operation_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_offer_product_assoc_member
  ON public.offer_product_associations (offer_id, product_id, COALESCE(sub_item_ref, ''));

CREATE INDEX IF NOT EXISTS idx_offer_product_assoc_offer_id
  ON public.offer_product_associations (offer_id);

CREATE INDEX IF NOT EXISTS idx_offer_product_assoc_product_id
  ON public.offer_product_associations (product_id);

CREATE INDEX IF NOT EXISTS idx_offer_product_assoc_publish_op
  ON public.offer_product_associations (publish_operation_id)
  WHERE publish_operation_id IS NOT NULL;

ALTER TABLE public.offer_product_associations ENABLE ROW LEVEL SECURITY;

-- Restrict base table strictly to service_role (never expose unpublished offers or internal resolution provenance to anon/authenticated)
DROP POLICY IF EXISTS offer_product_assoc_read_all ON public.offer_product_associations;
DROP POLICY IF EXISTS offer_product_assoc_service_write ON public.offer_product_associations;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'offer_product_associations'
      AND policyname = 'offer_product_assoc_service_only'
  ) THEN
    CREATE POLICY offer_product_assoc_service_only
      ON public.offer_product_associations
      FOR ALL
      TO service_role
      USING (true)
      WITH CHECK (true);
  END IF;
END $$;

REVOKE ALL ON TABLE public.offer_product_associations FROM anon, authenticated;
GRANT ALL ON TABLE public.offer_product_associations TO service_role;

-- Sanitized consumer-safe projection: omits internal resolution provenance & filters strictly through v_consumer_offers + active/non-rejected products
DO $$ BEGIN
  IF to_regclass('public.v_consumer_offers') IS NOT NULL THEN
    EXECUTE $view$
      CREATE OR REPLACE VIEW public.v_consumer_offer_product_associations
      WITH (security_invoker='false') AS
      SELECT
        opa.id,
        opa.offer_id,
        opa.product_id,
        opa.member_order,
        opa.is_primary,
        opa.association_quality,
        opa.resolution_scope,
        opa.resolution_coverage,
        opa.approved_taxonomy_id,
        opa.category_id,
        opa.sub_item_ref,
        opa.sub_item_price,
        opa.sub_item_title_en,
        opa.sub_item_title_ar,
        opa.sub_item_size_value,
        opa.sub_item_size_unit,
        opa.sub_item_pack_count,
        opa.created_at,
        opa.updated_at
      FROM public.offer_product_associations opa
      INNER JOIN public.v_consumer_offers vco ON vco.id = opa.offer_id
      INNER JOIN public.products p ON p.id = opa.product_id
      WHERE COALESCE(p.is_active, true) = true
        AND COALESCE(p.verification_status, 'verified') <> 'rejected'
    $view$;
    GRANT SELECT ON public.v_consumer_offer_product_associations TO anon, authenticated, service_role;
  END IF;
END $$;

-- 2. Extend wpr_resolution_batches with catalog snapshot counts & exclusion/non-item audit
ALTER TABLE public.wpr_resolution_batches
  ADD COLUMN IF NOT EXISTS catalog_source_mode text DEFAULT 'live_db'::text,
  ADD COLUMN IF NOT EXISTS catalog_product_count integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS catalog_brand_count integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS non_item_exclusions jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS excluded_offers jsonb DEFAULT '[]'::jsonb;

DO $$ BEGIN
  IF to_regclass('public._applied_migrations') IS NOT NULL THEN
    INSERT INTO public._applied_migrations (id)
    VALUES ('023_wifran_offer_product_associations.sql')
    ON CONFLICT (id) DO NOTHING;
  END IF;
END $$;

COMMIT;
