-- ============================================================================
-- Migration 028 Rollback: Restore Post-027 Schema Baseline
-- ============================================================================
-- Reverses 028_wpr007f_final_schema_normalization.sql back to schema_era =
-- 'wpr_007d_cutover_027' cleanly without DROP CASCADE.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL wifran.migration_rollback_mode = 'true';

-- ----------------------------------------------------------------------------
-- 1. Drop 028 Consumer Views, RPC & Exception Policy Triggers
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.get_consumer_offers_for_shopping_date(date, text, text);
DROP VIEW IF EXISTS public.v_consumer_offer_product_associations;
DROP VIEW IF EXISTS public.v_consumer_offers;

DROP TRIGGER IF EXISTS trg_enforce_offer_exception_policy_offers ON public.offers;
DROP TRIGGER IF EXISTS trg_enforce_offer_exception_policy_assocs ON public.offer_product_associations;
DROP FUNCTION IF EXISTS public.fn_enforce_offer_exception_policy();

-- ----------------------------------------------------------------------------
-- 2. Restore Retired Operational Tables, Triggers & Functions
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id text,
  metadata jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.offer_status_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  offer_id uuid NOT NULL REFERENCES public.offers(id) ON DELETE CASCADE,
  old_status text,
  new_status text NOT NULL,
  changed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.offer_revision_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  offer_id uuid NOT NULL REFERENCES public.offers(id) ON DELETE CASCADE,
  source_offer_id text NOT NULL,
  source_revision integer NOT NULL,
  snapshot_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  superseded_by_revision integer,
  publish_operation_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_offer_revision_source_rev UNIQUE (source_offer_id, source_revision)
);
CREATE INDEX IF NOT EXISTS idx_offer_revision_snapshots_lookup ON public.offer_revision_snapshots (source_offer_id, source_revision);
CREATE INDEX IF NOT EXISTS idx_offer_revision_snapshots_offer_id ON public.offer_revision_snapshots (offer_id);

CREATE TABLE IF NOT EXISTS public.migration_applied_repairs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  migration_id text NOT NULL,
  repair_reason text NOT NULL,
  table_name text NOT NULL,
  record_pk text NOT NULL,
  action_type text NOT NULL CHECK (action_type = ANY (ARRAY['insert'::text, 'update'::text])),
  sequence_no integer NOT NULL DEFAULT 1,
  pre_state jsonb,
  post_state jsonb,
  applied_at timestamptz NOT NULL DEFAULT now(),
  reverted_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_migration_applied_repairs_lookup ON public.migration_applied_repairs (migration_id, reverted_at, sequence_no);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['audit_logs', 'offer_status_history', 'offer_revision_snapshots', 'migration_applied_repairs']
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', t);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true)', t || '_service_role_all', t);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.fn_record_offer_status_history()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  IF TG_OP = 'INSERT' OR (NEW.status IS DISTINCT FROM OLD.status) THEN
    INSERT INTO public.offer_status_history (offer_id, old_status, new_status, changed_by, reason)
    VALUES (
      NEW.id,
      CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.status END,
      NEW.status,
      auth.uid(),
      CASE WHEN TG_OP = 'INSERT' THEN 'offer_created' ELSE 'offer_status_changed' END
    );
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_offer_revision_history_summary(p_source_offer_id text)
RETURNS TABLE(source_offer_id text, source_revision integer, offer_price numeric, price_basis text, sale_unit_type text, inner_pack_count integer, each_size_value numeric, each_size_unit text, loyalty_requirement text, offer_start_date date, offer_end_date date, superseded_by_revision integer, created_at timestamptz)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  RETURN QUERY
  SELECT
    s.source_offer_id,
    s.source_revision,
    (s.snapshot_payload->'price_terms'->>'source_reported_offer_price')::numeric AS offer_price,
    s.snapshot_payload->'price_terms'->>'source_reported_price_basis' AS price_basis,
    s.snapshot_payload->'quantity_semantics'->>'sale_unit' AS sale_unit_type,
    (s.snapshot_payload->'quantity_semantics'->>'inner_count')::integer AS inner_pack_count,
    (s.snapshot_payload->'quantity_semantics'->'per_inner_content'->>'value')::numeric AS each_size_value,
    s.snapshot_payload->'quantity_semantics'->'per_inner_content'->>'unit' AS each_size_unit,
    s.snapshot_payload->'eligibility'->'loyalty'->>'requirement' AS loyalty_requirement,
    (s.snapshot_payload->'temporal'->>'offer_start_date')::date AS offer_start_date,
    (s.snapshot_payload->'temporal'->>'offer_end_date')::date AS offer_end_date,
    s.superseded_by_revision,
    s.created_at
  FROM public.offer_revision_snapshots s
  WHERE s.source_offer_id = p_source_offer_id
  ORDER BY s.source_revision ASC;
END;
$$;

CREATE OR REPLACE FUNCTION public.capture_indirect_publication_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_op_id_text text;
  v_op_id uuid;
  v_suppress text;
  v_seq integer;
  v_pk text;
  v_pre jsonb;
  v_post jsonb;
  v_mut_type text;
BEGIN
  v_suppress := current_setting('wifran.suppress_journal_trigger', true);
  IF v_suppress = 'true' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  v_op_id_text := current_setting('wifran.active_publish_operation_id', true);
  IF v_op_id_text IS NULL OR length(trim(v_op_id_text)) = 0 THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  BEGIN
    v_op_id := v_op_id_text::uuid;
  EXCEPTION WHEN OTHERS THEN
    RETURN COALESCE(NEW, OLD);
  END;
  IF TG_OP = 'INSERT' THEN
    v_mut_type := 'insert'; v_pre := NULL; v_post := to_jsonb(NEW); v_pk := COALESCE(v_post->>'id', '');
  ELSIF TG_OP = 'UPDATE' THEN
    v_mut_type := 'update'; v_pre := to_jsonb(OLD); v_post := to_jsonb(NEW); v_pk := COALESCE(v_post->>'id', v_pre->>'id', '');
  ELSE
    v_mut_type := 'delete'; v_pre := to_jsonb(OLD); v_post := NULL; v_pk := COALESCE(v_pre->>'id', '');
  END IF;
  IF length(v_pk) = 0 THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  SELECT COALESCE(MAX(sequence_no), 0) + 1 INTO v_seq FROM public.publication_journal_mutations WHERE publish_operation_id = v_op_id;
  INSERT INTO public.publication_journal_mutations (
    publish_operation_id, sequence_no, table_schema, table_name, record_pk, mutation_type,
    capture_source, pre_state, post_state, reused_existing, metadata
  ) VALUES (
    v_op_id, v_seq, TG_TABLE_SCHEMA, TG_TABLE_NAME, v_pk, v_mut_type,
    'db_trigger', v_pre, v_post, false, jsonb_build_object('trigger_name', TG_NAME)
  );
  RETURN COALESCE(NEW, OLD);
END;
$$;

CREATE TRIGGER trg_record_offer_status_history
  AFTER INSERT OR UPDATE OF status ON public.offers
  FOR EACH ROW EXECUTE FUNCTION public.fn_record_offer_status_history();
CREATE TRIGGER trg_wifran_journal_offer_revision_snapshots
  AFTER INSERT OR DELETE OR UPDATE ON public.offer_revision_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.capture_indirect_publication_mutation();
CREATE TRIGGER trg_wifran_journal_offer_status_history
  AFTER INSERT OR DELETE OR UPDATE ON public.offer_status_history
  FOR EACH ROW EXECUTE FUNCTION public.capture_indirect_publication_mutation();

-- ----------------------------------------------------------------------------
-- 3. Restore Pre-028 Columns on offer_sources, offer_product_associations, products & offers
-- ----------------------------------------------------------------------------
ALTER TABLE public.offer_sources
  ADD COLUMN IF NOT EXISTS file_url text,
  ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL;

ALTER TABLE public.offer_product_associations
  ADD COLUMN IF NOT EXISTS resolution_scope text NOT NULL DEFAULT 'single',
  ADD COLUMN IF NOT EXISTS resolution_coverage text NOT NULL DEFAULT 'complete',
  ADD COLUMN IF NOT EXISTS category_id uuid REFERENCES public.categories(id),
  ADD COLUMN IF NOT EXISTS resolution_batch_id text,
  ADD COLUMN IF NOT EXISTS publish_operation_id uuid;
CREATE INDEX IF NOT EXISTS idx_offer_product_assoc_publish_op
  ON public.offer_product_associations (publish_operation_id) WHERE publish_operation_id IS NOT NULL;
ALTER TABLE public.offer_product_associations
  ADD CONSTRAINT offer_product_associations_resolution_scope_check
    CHECK (resolution_scope = ANY (ARRAY['single'::text, 'assortment'::text, 'bundle'::text, 'unknown'::text])),
  ADD CONSTRAINT offer_product_associations_resolution_coverage_check
    CHECK (resolution_coverage = ANY (ARRAY['complete'::text, 'partial'::text]));

DROP INDEX IF EXISTS public.idx_products_moderation_status;
ALTER TABLE public.products DROP CONSTRAINT IF EXISTS chk_products_moderation_status;
UPDATE public.products
SET moderation_status = CASE WHEN moderation_status = 'rejected' THEN 'rejected' ELSE 'candidate' END;
ALTER TABLE public.products RENAME COLUMN moderation_status TO verification_status;
ALTER TABLE public.products ALTER COLUMN verification_status SET DEFAULT 'candidate';
ALTER TABLE public.products ADD CONSTRAINT chk_products_verification_status
  CHECK (verification_status = ANY (ARRAY['candidate'::text, 'verified'::text, 'rejected'::text]));
CREATE INDEX IF NOT EXISTS idx_products_verification_status ON public.products (verification_status);

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS item_name_complete text,
  ADD COLUMN IF NOT EXISTS is_normalized boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS packaging_type text,
  ADD COLUMN IF NOT EXISTS verification_basis text NOT NULL DEFAULT 'unverified_auto_extraction',
  ADD COLUMN IF NOT EXISTS verified_by text,
  ADD COLUMN IF NOT EXISTS verified_at timestamptz;
ALTER TABLE public.products ADD CONSTRAINT chk_products_packaging_type
  CHECK (packaging_type IS NULL OR (packaging_type = ANY (ARRAY['individual'::text, 'manufacturer_multipack'::text, 'manufacturer_bonus'::text, 'unknown'::text, 'not_applicable'::text])));

DROP INDEX IF EXISTS public.idx_offers_exception_category_id;
DROP INDEX IF EXISTS public.idx_offers_exception_brand_id;
ALTER TABLE public.offers DROP CONSTRAINT IF EXISTS offers_exception_category_id_fkey;
ALTER TABLE public.offers DROP CONSTRAINT IF EXISTS offers_exception_brand_id_fkey;
ALTER TABLE public.offers DROP CONSTRAINT IF EXISTS chk_offers_loyalty_requirement;

ALTER TABLE public.offers RENAME COLUMN exception_category_id TO category_id;
ALTER TABLE public.offers RENAME COLUMN exception_brand_id TO brand_id;
ALTER TABLE public.offers ADD CONSTRAINT offers_category_id_fkey
  FOREIGN KEY (category_id) REFERENCES public.categories(id) ON DELETE SET NULL;
ALTER TABLE public.offers ADD CONSTRAINT offers_brand_id_fkey
  FOREIGN KEY (brand_id) REFERENCES public.brands(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_offers_category_id ON public.offers (category_id);
CREATE INDEX IF NOT EXISTS idx_offers_brand_id ON public.offers (brand_id);

UPDATE public.offers SET loyalty_requirement = 'unknown' WHERE loyalty_requirement IS NULL;
ALTER TABLE public.offers ALTER COLUMN loyalty_requirement SET DEFAULT 'unknown';
ALTER TABLE public.offers ALTER COLUMN loyalty_requirement SET NOT NULL;
ALTER TABLE public.offers ADD CONSTRAINT chk_offers_loyalty_requirement
  CHECK (loyalty_requirement = ANY (ARRAY['required'::text, 'not_required'::text, 'unknown'::text]));

ALTER TABLE public.offers
  ADD COLUMN IF NOT EXISTS product_id bigint REFERENCES public.products(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS catalog_match_status text NOT NULL DEFAULT 'unresolved',
  ADD COLUMN IF NOT EXISTS catalog_verification_basis text,
  ADD COLUMN IF NOT EXISTS catalog_verified_by text,
  ADD COLUMN IF NOT EXISTS catalog_verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS brand_candidate_text text,
  ADD COLUMN IF NOT EXISTS source_reference text,
  ADD COLUMN IF NOT EXISTS unit_price numeric(12,4),
  ADD COLUMN IF NOT EXISTS unit_price_unit text,
  ADD COLUMN IF NOT EXISTS unit_price_status text NOT NULL DEFAULT 'computed',
  ADD COLUMN IF NOT EXISTS unit_price_suppression_reason text;

ALTER TABLE public.offers ADD CONSTRAINT chk_offers_catalog_match_status
  CHECK (catalog_match_status = ANY (ARRAY['unresolved'::text, 'candidate_pending_review'::text, 'verified_linked'::text, 'assortment_linked'::text, 'non_item'::text, 'excluded_ambiguous'::text, 'conflict_needs_review'::text]));
ALTER TABLE public.offers ADD CONSTRAINT chk_offers_verified_linked_has_product
  CHECK (catalog_match_status <> 'verified_linked'::text OR product_id IS NOT NULL);
ALTER TABLE public.offers ADD CONSTRAINT chk_offers_unit_price_status
  CHECK (unit_price_status = ANY (ARRAY['computed'::text, 'suppressed'::text]));

CREATE INDEX IF NOT EXISTS idx_offers_product_id ON public.offers (product_id);
CREATE INDEX IF NOT EXISTS idx_offers_source_product_active ON public.offers (source_id, product_id) WHERE status = ANY (ARRAY['published'::text, 'approved'::text]);
CREATE INDEX IF NOT EXISTS idx_offers_catalog_match_status ON public.offers (catalog_match_status);
CREATE INDEX IF NOT EXISTS idx_offers_unit_price ON public.offers (unit_price);

-- Restore BEFORE trigger with unit_price writeback
CREATE OR REPLACE FUNCTION public.fn_validate_offer_parent_inheritance()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_src record;
  v_eff_start date;
  v_eff_end date;
  v_ap record;
BEGIN
  IF NEW.override_location_scope = 'regional' THEN
    NEW.override_location_scope := 'region';
  END IF;
  IF NEW.override_location_scope = 'city' AND NEW.override_city_id IS NOT NULL THEN
    SELECT c.region_id INTO NEW.override_region_id FROM public.cities c WHERE c.id = NEW.override_city_id;
  END IF;
  SELECT id, supermarket_id, offer_start_date, offer_end_date INTO v_src FROM public.offer_sources WHERE id = NEW.source_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Parent offer_sources row % not found.', NEW.source_id;
  END IF;
  IF NEW.override_start_date IS NOT NULL AND v_src.offer_start_date IS NOT NULL AND NEW.override_start_date < v_src.offer_start_date THEN
    RAISE EXCEPTION 'Offer override_start_date (%) cannot precede parent leaflet start (%).', NEW.override_start_date, v_src.offer_start_date;
  END IF;
  IF NEW.override_end_date IS NOT NULL AND v_src.offer_end_date IS NOT NULL AND NEW.override_end_date > v_src.offer_end_date THEN
    RAISE EXCEPTION 'Offer override_end_date (%) cannot exceed parent leaflet end (%).', NEW.override_end_date, v_src.offer_end_date;
  END IF;
  v_eff_start := COALESCE(NEW.override_start_date, v_src.offer_start_date);
  v_eff_end := COALESCE(NEW.override_end_date, v_src.offer_end_date);
  IF v_eff_start IS NOT NULL AND v_eff_end IS NOT NULL AND v_eff_end < v_eff_start THEN
    RAISE EXCEPTION 'Effective offer interval (%..%) is invalid.', v_eff_start, v_eff_end;
  END IF;
  NEW.item_domain := COALESCE(NULLIF(LOWER(btrim(NEW.item_domain)), ''), 'unknown');
  NEW.loyalty_requirement := COALESCE(NULLIF(LOWER(btrim(NEW.loyalty_requirement)), ''), 'unknown');
  IF NEW.each_size_unit IS NOT NULL THEN NEW.each_size_unit := public.normalize_measurement_unit_code(NEW.each_size_unit); END IF;
  IF NEW.total_content_unit IS NOT NULL THEN NEW.total_content_unit := public.normalize_measurement_unit_code(NEW.total_content_unit); END IF;
  IF NEW.unit_price_unit IS NOT NULL THEN NEW.unit_price_unit := public.normalize_measurement_unit_code(NEW.unit_price_unit); END IF;
  IF NEW.sale_unit_type IS NOT NULL THEN NEW.sale_unit_type := public.normalize_measurement_unit_code(NEW.sale_unit_type); END IF;
  IF NEW.factory_bonus_extra_unit IS NOT NULL THEN NEW.factory_bonus_extra_unit := public.normalize_measurement_unit_code(NEW.factory_bonus_extra_unit); END IF;
  IF COALESCE(current_setting('wifran.migration_rollback_mode', true), 'false') <> 'true'
     AND COALESCE(current_setting('wifran.historical_undo_restore', true), 'false') <> 'true'
  THEN
    SELECT * INTO v_ap
    FROM public.compute_authoritative_offer_unit_pricing(
      NEW.offer_price, NEW.price_basis, NEW.sale_unit_type, NEW.inner_pack_count,
      NEW.each_size_value, NEW.each_size_unit, NEW.total_content_value, NEW.total_content_unit,
      NEW.is_indivisible_sale_unit, NEW.assortment_status, NEW.retailer_checkout_multibuy_qty,
      NEW.factory_bonus_paid_qty, NEW.factory_bonus_free_qty, NEW.factory_bonus_extra_value,
      NEW.factory_bonus_extra_unit, NEW.is_uniform_size_across_variants, NEW.item_domain
    );
    NEW.unit_price := v_ap.unit_price;
    NEW.unit_price_unit := v_ap.unit_price_unit;
    NEW.unit_price_status := CASE WHEN v_ap.is_price_suppressed THEN 'suppressed' ELSE 'computed' END;
    NEW.unit_price_suppression_reason := v_ap.suppression_reason;
  END IF;
  RETURN NEW;
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. Restore 027 Consumer Views, RPC & Readiness Function
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.v_consumer_offers AS
WITH base_offers AS (
  SELECT
    o.id,
    o.source_offer_id,
    o.source_revision,
    os.supermarket_id AS eff_supermarket_id,
    o.source_id,
    o.product_id AS raw_product_id,
    o.category_id AS raw_offer_category_id,
    o.brand_id AS raw_offer_brand_id,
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
    o.promo_mechanic,
    o.catalog_match_status,
    o.resolution_scope,
    o.resolution_coverage,
    o.source_page_number,
    o.published_at,
    o.created_at,
    o.updated_at,
    o.retailer_checkout_multibuy_qty,
    o.factory_bonus_paid_qty,
    o.factory_bonus_free_qty,
    o.factory_bonus_extra_value,
    o.factory_bonus_extra_unit,
    o.is_uniform_size_across_variants,
    CASE
      WHEN COALESCE(NULLIF(o.loyalty_requirement, 'unknown'), '') <> '' THEN o.loyalty_requirement
      ELSE COALESCE(os.default_loyalty_requirement, 'unknown')
    END AS eff_loyalty_requirement,
    COALESCE(o.loyalty_program_name, os.default_loyalty_program_name) AS eff_loyalty_program_name,
    o.verified_non_member_price,
    COALESCE(NULLIF(REPLACE(COALESCE(o.override_location_scope, os.location_scope, 'national'), 'regional', 'region'), ''), 'national') AS eff_location_scope,
    CASE WHEN o.override_location_scope IS NOT NULL THEN 'explicit'::text ELSE os.location_scope_confidence END AS eff_location_scope_confidence,
    CASE
      WHEN o.override_location_scope IS NOT NULL THEN
        CASE WHEN o.override_location_scope = 'city' THEN o.override_city_id ELSE NULL::text END
      WHEN os.location_scope = 'city' THEN os.city_id
      ELSE NULL::text
    END AS eff_city_id,
    CASE
      WHEN o.override_location_scope IS NOT NULL THEN
        CASE
          WHEN o.override_location_scope IN ('region', 'regional') THEN o.override_region_id
          WHEN o.override_location_scope = 'city' THEN COALESCE(o.override_region_id, o_city.region_id)
          ELSE NULL::text
        END
      WHEN os.location_scope IN ('region', 'regional') THEN os.region_id
      WHEN os.location_scope = 'city' THEN COALESCE(os.region_id, os_city.region_id)
      ELSE NULL::text
    END AS eff_region_id,
    CASE
      WHEN o.override_location_scope IS NOT NULL THEN
        CASE
          WHEN o.override_location_scope IN ('multi_city', 'selected_branches') THEN COALESCE(o.override_applicable_city_ids, '{}'::text[])
          ELSE '{}'::text[]
        END
      ELSE COALESCE(os.applicable_city_ids, '{}'::text[])
    END AS eff_applicable_city_ids,
    CASE
      WHEN o.override_location_scope IS NOT NULL THEN
        CASE
          WHEN o.override_location_scope = 'selected_branches' THEN COALESCE(o.override_applicable_branch_labels, '{}'::text[])
          ELSE '{}'::text[]
        END
      ELSE COALESCE(os.applicable_branch_labels, '{}'::text[])
    END AS eff_applicable_branch_labels,
    CASE
      WHEN o.override_location_scope IS NOT NULL THEN o.override_location_restriction_text
      ELSE os.location_restriction_text
    END AS eff_location_restriction_text,
    COALESCE(o.override_start_date, os.offer_start_date) AS eff_start_date,
    COALESCE(o.override_end_date, os.offer_end_date) AS eff_end_date,
    public.normalize_measurement_unit_code(o.each_size_unit) AS norm_each_unit,
    public.normalize_measurement_unit_code(o.total_content_unit) AS norm_total_unit,
    public.normalize_measurement_unit_code(o.sale_unit_type) AS norm_sale_unit_type,
    public.normalize_measurement_unit_code(o.factory_bonus_extra_unit) AS norm_extra_unit
  FROM public.offers o
  INNER JOIN public.offer_sources os ON os.id = o.source_id
  LEFT JOIN public.cities o_city ON o_city.id = o.override_city_id
  LEFT JOIN public.cities os_city ON os_city.id = os.city_id
  WHERE o.status = 'published'
),
assoc_agg AS (
  SELECT
    opa.offer_id,
    COUNT(*)::integer AS association_count,
    ARRAY_AGG(opa.product_id ORDER BY opa.is_primary DESC, opa.member_order ASC, opa.product_id ASC) AS associated_product_ids,
    MAX(opa.product_id) FILTER (WHERE opa.is_primary = true) AS primary_assoc_product_id,
    MAX(opa.category_id::text) FILTER (WHERE opa.is_primary = true)::uuid AS primary_assoc_category_id,
    MAX(opa.association_quality) FILTER (WHERE opa.is_primary = true) AS primary_assoc_quality,
    BOOL_OR(opa.exact_identity_candidate) FILTER (WHERE opa.is_primary = true) AS primary_exact_candidate,
    MAX(opa.resolution_scope) AS assoc_scope,
    MAX(opa.resolution_coverage) AS assoc_coverage
  FROM public.offer_product_associations opa
  GROUP BY opa.offer_id
),
joined_catalog AS (
  SELECT
    b.*,
    aa.association_count,
    aa.associated_product_ids,
    aa.primary_assoc_product_id,
    COALESCE(aa.primary_assoc_product_id, b.raw_product_id) AS eff_product_id,
    aa.primary_assoc_quality,
    COALESCE(aa.primary_exact_candidate, false) AS primary_exact_candidate,
    COALESCE(aa.assoc_scope, b.resolution_scope) AS eff_resolution_scope,
    COALESCE(aa.assoc_coverage, b.resolution_coverage) AS eff_resolution_coverage,
    COALESCE(b.raw_offer_category_id, aa.primary_assoc_category_id, p.category_id) AS eff_category_id,
    p.id AS p_id,
    COALESCE(p.is_active, true) AS p_is_active,
    p.identity_type AS p_identity_type,
    p.identity_quality AS p_identity_quality,
    p.verification_status AS p_verification_status,
    p.brand_id AS p_brand_id,
    p.category_attributes AS p_category_attributes,
    p.product_form AS p_product_form,
    p.fat_content AS p_fat_content,
    p.approved_primary_image_id AS p_approved_primary_image_id
  FROM base_offers b
  LEFT JOIN assoc_agg aa ON aa.offer_id = b.id
  LEFT JOIN public.products p ON p.id = COALESCE(aa.primary_assoc_product_id, b.raw_product_id)
),
calc AS (
  SELECT
    jc.*,
    CASE
      WHEN jc.eff_product_id IS NOT NULL
           AND jc.p_is_active = true
           AND COALESCE(jc.p_verification_status, 'candidate') NOT IN ('rejected', 'disputed', 'ambiguous')
           AND jc.association_count = 1
           AND jc.primary_assoc_product_id IS NOT NULL
           AND jc.eff_resolution_scope = 'single'
           AND jc.eff_resolution_coverage = 'complete'
           AND jc.assortment_status IN ('single_sku', 'single_item')
           AND jc.primary_assoc_quality = 'supported'
           AND jc.primary_exact_candidate = true
           AND jc.p_identity_quality = 'supported'
      THEN 'confirmed_exact'::text
      WHEN jc.primary_assoc_product_id IS NOT NULL
           AND jc.p_is_active = true
           AND COALESCE(jc.p_verification_status, 'candidate') NOT IN ('rejected', 'disputed', 'ambiguous')
           AND jc.assortment_status IN ('single_sku', 'single_item')
           AND jc.eff_resolution_scope = 'single'
      THEN 'likely_same_product'::text
      ELSE 'comparable_alternatives'::text
    END AS comparison_tier,
    ap.unit_price::numeric(12,4) AS eff_unit_price,
    ap.unit_price_unit AS eff_unit_price_unit,
    ap.effective_price_per_retail_unit::numeric(12,4) AS eff_price_per_retail_unit,
    ap.comparison_unit_price::numeric(12,4) AS comp_unit_price,
    ap.comparison_denominator_qty AS comp_denom_qty,
    ap.comparison_denominator_unit AS comp_denom_unit,
    ap.comparison_denominator_basis AS comp_denom_basis,
    ap.is_price_suppressed AS eff_unit_price_suppressed,
    ap.suppression_reason AS eff_unit_price_suppression_reason,
    (
      jc.original_price IS NOT NULL
      AND jc.original_price > jc.offer_price
      AND CASE
        WHEN COALESCE(jc.price_basis, '') IN ('buy_n', 'buy_x_get_y_checkout')
             OR COALESCE(jc.retailer_checkout_multibuy_qty, 0) >= 2
          THEN jc.original_price_basis = 'checkout_total'
        ELSE COALESCE(jc.original_price_basis, '') NOT IN ('unknown', 'incompatible', 'single_retail_unit_for_multipack')
      END
    ) AS has_comparable_discount
  FROM joined_catalog jc
  CROSS JOIN LATERAL public.compute_authoritative_offer_unit_pricing(
    jc.offer_price, jc.price_basis, jc.norm_sale_unit_type, jc.inner_pack_count,
    jc.each_size_value, jc.norm_each_unit, jc.total_content_value, jc.norm_total_unit,
    jc.is_indivisible_sale_unit, jc.assortment_status, jc.retailer_checkout_multibuy_qty,
    jc.factory_bonus_paid_qty, jc.factory_bonus_free_qty, jc.factory_bonus_extra_value,
    jc.norm_extra_unit, jc.is_uniform_size_across_variants, jc.item_domain
  ) ap
)
SELECT
  o.id,
  o.source_offer_id,
  o.source_revision,
  'wifran.consumer.offer/3.0'::text AS contract_version,
  o.eff_supermarket_id AS supermarket_id,
  s.name_ar AS supermarket_name_ar,
  s.name_en AS supermarket_name_en,
  s.slug AS supermarket_slug,
  s.code AS supermarket_code,
  s.logo_url AS supermarket_logo_url,
  o.eff_location_scope AS location_scope,
  o.eff_location_scope_confidence AS location_scope_confidence,
  o.eff_city_id AS city_id,
  c.name_ar AS city_name_ar,
  c.name_en AS city_name_en,
  c.code AS city_code,
  o.eff_region_id AS region_id,
  r.name_ar AS region_name_ar,
  r.name_en AS region_name_en,
  r.code AS region_code,
  o.eff_applicable_city_ids AS applicable_city_ids,
  o.eff_applicable_branch_labels AS applicable_branch_labels,
  o.eff_location_restriction_text AS location_restriction_text,
  CASE
    WHEN COALESCE(o.eff_resolution_scope, 'single') = 'single' AND COALESCE(o.association_count, 1) = 1 THEN o.eff_product_id
    ELSE NULL::bigint
  END AS product_id,
  o.eff_product_id AS primary_product_id,
  COALESCE(o.associated_product_ids, '{}'::bigint[]) AS associated_product_ids,
  COALESCE(o.association_count, 0) AS association_count,
  o.eff_resolution_scope AS resolution_scope,
  o.eff_resolution_coverage AS resolution_coverage,
  o.comparison_tier,
  CASE o.comparison_tier
    WHEN 'confirmed_exact' THEN 'verified_sku'::text
    WHEN 'likely_same_product' THEN 'likely_sku'::text
    ELSE 'unresolved'::text
  END AS exact_identity_status,
  o.p_identity_type AS product_identity_type,
  o.p_identity_quality AS product_identity_quality,
  o.eff_category_id AS category_id,
  cat.taxonomy_id,
  cat.name_ar AS category_name_ar,
  cat.name_en AS category_name_en,
  cat.slug AS category_slug,
  cat_root.id AS category_root_id,
  cat_root.taxonomy_id AS category_root_taxonomy_id,
  cat_root.slug AS category_root_slug,
  cat_root.name_ar AS category_root_name_ar,
  cat_root.name_en AS category_root_name_en,
  o.item_domain,
  COALESCE(o.raw_offer_brand_id, o.p_brand_id) AS brand_id,
  b.name_ar AS brand_name_ar,
  b.name_en AS brand_name_en,
  CASE
    WHEN b.id IS NOT NULL OR NULLIF(btrim(COALESCE(o.brand_candidate_text, '')), '') IS NOT NULL THEN 'supported'::text
    ELSE 'unknown'::text
  END AS brand_state,
  COALESCE(b.name_en, o.brand_candidate_text) AS brand_candidate_text,
  o.title_ar,
  o.title_en,
  o.title_ar AS normalized_title_ar,
  lower(btrim(COALESCE(o.title_en, ''))) AS normalized_title_en,
  CASE WHEN o.eff_product_id IS NOT NULL THEN COALESCE(o.p_category_attributes, '{}'::jsonb) ELSE '{}'::jsonb END AS product_attributes,
  o.assortment_status,
  o.is_uniform_size_across_variants,
  o.known_options,
  COALESCE(o.norm_sale_unit_type, o.sale_unit_type) AS sale_unit_type,
  o.inner_pack_count,
  o.each_size_value,
  COALESCE(o.norm_each_unit, o.each_size_unit) AS each_size_unit,
  o.total_content_value,
  COALESCE(o.norm_total_unit, o.total_content_unit) AS total_content_unit,
  o.is_indivisible_sale_unit,
  o.offer_price,
  o.original_price AS source_reported_original_price,
  o.verified_non_member_price,
  'SAR'::text AS currency,
  o.price_basis,
  o.eff_unit_price AS unit_price,
  o.eff_unit_price_unit AS unit_price_unit,
  CASE
    WHEN o.item_domain <> 'grocery' THEN 'not_applicable'::text
    WHEN o.eff_unit_price_suppressed THEN 'suppressed'::text
    ELSE 'computed'::text
  END AS unit_price_status,
  o.eff_unit_price_suppression_reason AS unit_price_suppression_reason,
  CASE WHEN o.has_comparable_discount THEN (o.original_price - o.offer_price)::numeric(10,2) ELSE NULL::numeric(10,2) END AS discount_amount,
  CASE WHEN o.has_comparable_discount THEN ROUND(((o.original_price - o.offer_price) / o.original_price) * 100.0, 2)::numeric(5,2) ELSE NULL::numeric(5,2) END AS discount_percentage,
  CASE
    WHEN o.item_domain <> 'grocery' OR o.eff_unit_price_suppressed THEN NULL::numeric(14,6)
    WHEN COALESCE(o.price_basis, '') IN ('buy_n', 'multi_buy_checkout') AND COALESCE(o.retailer_checkout_multibuy_qty, 0) >= 2
      THEN ROUND(o.offer_price / o.retailer_checkout_multibuy_qty::numeric, 4)::numeric(14,6)
    WHEN o.inner_pack_count > 1 THEN ROUND(o.offer_price / o.inner_pack_count::numeric, 4)::numeric(14,6)
    ELSE NULL::numeric(14,6)
  END AS informational_inner_unit_price,
  CASE
    WHEN o.comp_unit_price IS NOT NULL THEN (
      ROUND(o.comp_unit_price, 2)::text || ' ر.س / ' ||
      CASE WHEN o.comp_denom_qty > 1 THEN o.comp_denom_qty::text || ' ' ELSE '' END ||
      CASE o.comp_denom_unit
        WHEN 'g' THEN 'جم' WHEN 'kg' THEN 'كجم' WHEN 'ml' THEN 'مل' WHEN 'liter' THEN 'لتر'
        WHEN 'piece' THEN 'حبة' WHEN 'diaper' THEN 'حفاضة' WHEN 'capsule' THEN 'كبسولة'
        WHEN 'wash' THEN 'غسلة' WHEN 'sheet' THEN 'منديل' WHEN 'roll' THEN 'لفة'
        ELSE COALESCE(o.comp_denom_unit, '')
      END
    )
    ELSE NULL::text
  END AS display_unit_price_label_ar,
  CASE
    WHEN o.comp_unit_price IS NOT NULL THEN (
      ROUND(o.comp_unit_price, 2)::text || ' SAR / ' ||
      CASE WHEN o.comp_denom_qty > 1 THEN o.comp_denom_qty::text ELSE '' END ||
      CASE o.comp_denom_unit WHEN 'liter' THEN 'L' WHEN 'piece' THEN 'pc' ELSE COALESCE(o.comp_denom_unit, '') END
    )
    ELSE NULL::text
  END AS display_unit_price_label_en,
  o.promo_mechanic,
  CASE
    WHEN o.factory_bonus_paid_qty IS NOT NULL AND o.factory_bonus_free_qty IS NOT NULL AND o.factory_bonus_extra_value IS NOT NULL
      THEN o.factory_bonus_paid_qty::text || '+' || o.factory_bonus_extra_value::text || COALESCE(o.norm_extra_unit, '') || ' Free'
    WHEN o.factory_bonus_paid_qty IS NOT NULL AND o.factory_bonus_free_qty IS NOT NULL
      THEN o.factory_bonus_paid_qty::text || '+' || o.factory_bonus_free_qty::text || ' Free'
    ELSE NULL::text
  END AS bonus_wording,
  CASE
    WHEN o.factory_bonus_paid_qty IS NOT NULL AND o.factory_bonus_free_qty IS NOT NULL THEN 'factory_packaged_bonus'::text
    ELSE 'not_applicable'::text
  END AS bonus_fulfillment,
  (o.eff_loyalty_requirement = 'required') AS is_loyalty_required,
  o.eff_loyalty_requirement AS loyalty_requirement,
  o.eff_loyalty_program_name AS loyalty_program_name,
  COALESCE(pi_primary.public_url, odi.public_url) AS display_image_url,
  CASE WHEN pi_primary.public_url IS NOT NULL THEN 'exact_product'::text WHEN odi.public_url IS NOT NULL THEN 'illustrative'::text ELSE 'none'::text END AS display_image_kind,
  CASE WHEN pi_primary.public_url IS NOT NULL THEN 'product_package'::text WHEN odi.public_url IS NOT NULL THEN 'representative_assortment'::text ELSE 'unverified'::text END AS card_image_subject_scope,
  (COALESCE(o.source_page_number, 1) = 1) AS is_front_page,
  o.eff_start_date AS offer_start_date,
  o.eff_end_date AS offer_end_date,
  o.eff_start_date AS valid_from,
  o.eff_end_date AS valid_to,
  'published'::text AS publication_status,
  CASE
    WHEN o.eff_end_date IS NULL THEN 'unknown'::text
    WHEN o.eff_start_date IS NOT NULL AND ((now() AT TIME ZONE 'Asia/Riyadh')::date < o.eff_start_date) THEN 'upcoming'::text
    WHEN ((now() AT TIME ZONE 'Asia/Riyadh')::date > o.eff_end_date) THEN 'expired'::text
    ELSE 'active'::text
  END AS temporal_lifecycle_state,
  jsonb_build_object(
    'exact_product_comparison', CASE o.comparison_tier WHEN 'confirmed_exact' THEN 'supported' WHEN 'likely_same_product' THEN 'conditional' ELSE 'blocked' END,
    'unit_price_calculation', CASE WHEN o.item_domain = 'grocery' AND o.comp_unit_price IS NOT NULL THEN 'supported' ELSE 'blocked' END
  ) AS scoped_assessments,
  ARRAY_REMOVE(ARRAY[
    CASE WHEN o.comparison_tier = 'comparable_alternatives' THEN 'NO_PRODUCT_ASSOCIATION'
         WHEN o.comparison_tier = 'likely_same_product' THEN 'LIKELY_PRODUCT_MATCH_VERIFY_ATTRIBUTES' ELSE NULL END,
    o.eff_unit_price_suppression_reason,
    CASE WHEN COALESCE(pi_primary.public_url, odi.public_url) IS NULL THEN 'MEDIA_UPLOAD_PENDING' ELSE NULL END
  ], NULL) AS reason_codes,
  o.published_at, o.created_at, o.updated_at, o.source_id,
  o.retailer_checkout_multibuy_qty, o.factory_bonus_paid_qty, o.factory_bonus_free_qty,
  o.factory_bonus_extra_value, o.factory_bonus_extra_unit,
  o.eff_price_per_retail_unit AS effective_price_per_retail_unit,
  o.comp_unit_price AS comparison_unit_price,
  o.comp_denom_qty AS comparison_denominator_qty,
  o.comp_denom_unit AS comparison_denominator_unit,
  o.comp_denom_basis AS comparison_denominator_basis,
  CASE WHEN o.eff_product_id IS NOT NULL THEN o.p_product_form ELSE NULL::text END AS product_form,
  CASE WHEN o.eff_product_id IS NOT NULL THEN o.p_fat_content ELSE NULL::text END AS fat_content,
  CASE WHEN pi_primary.id IS NOT NULL THEN pi_primary.id ELSE NULL::uuid END AS approved_primary_image_id,
  o.original_price_basis
FROM calc o
INNER JOIN public.supermarkets s ON s.id = o.eff_supermarket_id
LEFT JOIN public.categories cat ON cat.id = o.eff_category_id AND COALESCE(cat.is_active, true) = true AND cat.taxonomy_id IS NOT NULL
LEFT JOIN public.categories cat_root ON cat_root.id = cat.parent_id
LEFT JOIN public.cities c ON c.id = o.eff_city_id
LEFT JOIN public.regions r ON r.id = o.eff_region_id
LEFT JOIN public.brands b ON b.id = COALESCE(o.raw_offer_brand_id, o.p_brand_id)
LEFT JOIN LATERAL (
  SELECT pi.id, pi.public_url FROM public.product_images pi
  WHERE pi.product_id = o.eff_product_id AND o.eff_resolution_scope = 'single' AND o.association_count = 1
    AND pi.approval_status = 'approved' AND pi.storage_bucket = 'product-images'
    AND pi.rights_basis = ANY(ARRAY['operator_manual_verified','operator_replaced_image','existing_verified_catalog_image','staged_product_image_reuse','manufacturer_official','brand_official','licensed_stock','retailer_cleared','csv_enrichment_verified']::text[])
    AND ((o.p_approved_primary_image_id IS NOT NULL AND pi.id = o.p_approved_primary_image_id) OR (o.p_approved_primary_image_id IS NULL AND pi.role = 'primary'))
  ORDER BY (pi.id = o.p_approved_primary_image_id) DESC NULLS LAST, pi.created_at DESC, pi.id DESC LIMIT 1
) pi_primary ON true
LEFT JOIN LATERAL (
  SELECT odi.public_url FROM public.offer_display_images odi
  WHERE odi.offer_id = o.id AND odi.approval_status = 'approved' AND odi.storage_bucket = 'offer-display-images'
    AND odi.rights_basis = ANY(ARRAY['operator_manual_verified','operator_replaced_image','licensed_stock','generated_illustration','generic_library','operator_verified_display_image','retailer_cleared','csv_enrichment_verified']::text[])
  ORDER BY odi.reviewed_at DESC NULLS LAST, odi.created_at DESC, odi.id DESC LIMIT 1
) odi ON true;

ALTER VIEW public.v_consumer_offers SET (security_barrier = true, security_invoker = false);
REVOKE ALL ON public.v_consumer_offers FROM PUBLIC;
GRANT SELECT ON public.v_consumer_offers TO anon, authenticated, service_role;

CREATE OR REPLACE VIEW public.v_consumer_offer_product_associations AS
SELECT
  opa.id, opa.offer_id, opa.product_id, opa.member_order, opa.is_primary, opa.association_quality,
  opa.resolution_scope, opa.resolution_coverage, opa.exact_identity_candidate, opa.category_id,
  cat.taxonomy_id, cat.name_en AS category_name_en, cat.name_ar AS category_name_ar,
  p.name_en AS product_name_en, p.name_ar AS product_name_ar, p.brand_id,
  b.name_en AS brand_name_en, b.name_ar AS brand_name_ar, p.identity_type, p.identity_quality,
  p.each_size_value AS product_each_size_value, p.each_size_unit AS product_each_size_unit,
  p.inner_pack_count AS product_inner_pack_count, p.sale_unit_type AS product_sale_unit_type,
  p.variant_or_flavor, p.model_number,
  CASE
    WHEN vco.comparison_tier = 'confirmed_exact' AND opa.resolution_scope = 'single' AND opa.resolution_coverage = 'complete'
         AND opa.association_quality = 'supported' AND opa.exact_identity_candidate = true AND p.identity_quality = 'supported'
         AND COALESCE(p.is_active, true) = true AND COALESCE(p.verification_status, 'candidate') NOT IN ('rejected', 'disputed', 'ambiguous')
    THEN 'confirmed_exact'::text
    WHEN vco.comparison_tier IN ('confirmed_exact', 'likely_same_product') AND opa.resolution_scope = 'single'
         AND COALESCE(p.is_active, true) = true AND COALESCE(p.verification_status, 'candidate') NOT IN ('rejected', 'disputed', 'ambiguous')
    THEN 'likely_same_product'::text
    ELSE 'comparable_alternatives'::text
  END AS comparison_tier,
  opa.sub_item_ref, opa.sub_item_price, opa.sub_item_title_en, opa.sub_item_title_ar,
  opa.sub_item_size_value, opa.sub_item_size_unit, opa.sub_item_pack_count, opa.created_at, opa.updated_at
FROM public.offer_product_associations opa
INNER JOIN public.v_consumer_offers vco ON vco.id = opa.offer_id
INNER JOIN public.products p ON p.id = opa.product_id
LEFT JOIN public.brands b ON b.id = p.brand_id
LEFT JOIN public.categories cat ON cat.id = COALESCE(opa.category_id, p.category_id)
WHERE COALESCE(p.is_active, true) = true
  AND COALESCE(p.verification_status, 'candidate') <> 'rejected';

ALTER VIEW public.v_consumer_offer_product_associations SET (security_barrier = true, security_invoker = false);
REVOKE ALL ON public.v_consumer_offer_product_associations FROM PUBLIC;
GRANT SELECT ON public.v_consumer_offer_product_associations TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_consumer_offers_for_shopping_date(
  p_shopping_date date DEFAULT ((now() AT TIME ZONE 'Asia/Riyadh')::date),
  p_city_id text DEFAULT NULL::text,
  p_region_id text DEFAULT NULL::text
)
RETURNS SETOF public.v_consumer_offers
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT v.*
  FROM public.v_consumer_offers v
  WHERE v.offer_start_date <= p_shopping_date
    AND v.offer_end_date >= p_shopping_date
    AND (
      (p_city_id IS NULL AND p_region_id IS NULL)
      OR v.location_scope = 'national'
      OR (p_city_id IS NOT NULL AND v.location_scope = 'city' AND v.city_id = p_city_id)
      OR (p_city_id IS NOT NULL AND v.location_scope = 'multi_city' AND p_city_id = ANY(v.applicable_city_ids))
      OR (p_city_id IS NOT NULL AND v.location_scope = 'selected_branches' AND p_city_id = ANY(v.applicable_city_ids))
      OR (
        p_city_id IS NOT NULL AND v.location_scope = 'region' AND v.region_id = (
          SELECT c.region_id FROM public.cities c WHERE c.id = p_city_id LIMIT 1
        )
      )
      OR (p_city_id IS NULL AND p_region_id IS NOT NULL AND v.location_scope = 'region' AND v.region_id = p_region_id)
      OR (
        p_city_id IS NULL AND p_region_id IS NOT NULL AND v.location_scope IN ('multi_city', 'selected_branches')
        AND EXISTS (SELECT 1 FROM public.cities mc WHERE mc.id = ANY(v.applicable_city_ids) AND mc.region_id = p_region_id)
      )
    )
  ORDER BY v.offer_price ASC, v.id ASC;
$$;

REVOKE ALL ON FUNCTION public.get_consumer_offers_for_shopping_date(date, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_consumer_offers_for_shopping_date(date, text, text) TO anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.check_wifran_schema_readiness()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT jsonb_build_object(
    'schema_era', 'wpr_007d_cutover_027',
    'has_system_runtime_state', EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'system_runtime_state'),
    'reset_generation', (SELECT s.reset_generation FROM public.system_runtime_state s WHERE s.id = true LIMIT 1),
    'legacy_alias_proposals_retired', (
      NOT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'product_alias_proposals')
      AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'product_aliases')
    ),
    'legacy_crosswalk_retired', NOT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'legacy_id_crosswalk'),
    'has_migration_010_pub_ops', EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'publication_operations'),
    'has_migration_010_journal_mutations', EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'publication_journal_mutations'),
    'has_migration_010_duplicate_skips', EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'publication_duplicate_skips'),
    'has_migration_010_storage_ops', EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'publication_storage_operations'),
    'has_offer_product_associations', EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'offer_product_associations'),
    'has_consumer_view_v_consumer_offers', EXISTS (SELECT 1 FROM information_schema.views WHERE table_schema = 'public' AND table_name = 'v_consumer_offers'),
    'has_consumer_view_v_consumer_categories', EXISTS (SELECT 1 FROM information_schema.views WHERE table_schema = 'public' AND table_name = 'v_consumer_categories'),
    'has_consumer_view_v_consumer_offer_product_associations', EXISTS (SELECT 1 FROM information_schema.views WHERE table_schema = 'public' AND table_name = 'v_consumer_offer_product_associations'),
    'taxonomy_clean_labels', NOT EXISTS (SELECT 1 FROM public.categories WHERE taxonomy_id IS NOT NULL AND parent_id IS NOT NULL AND (name_en LIKE '%:%' OR name_ar LIKE '%:%')),
    'legacy_categories_deactivated', NOT EXISTS (SELECT 1 FROM public.categories WHERE taxonomy_id IS NULL AND is_active = true),
    'legacy_categories_deleted', NOT EXISTS (SELECT 1 FROM public.categories WHERE taxonomy_id IS NULL),
    'has_parent_offer_sources', (
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'source_id' AND is_nullable = 'NO')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offer_sources' AND column_name = 'source_document_id')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offer_sources' AND column_name = 'pdf_sha256')
    ),
    'has_offers_source_unique_idx', EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'offers' AND indexdef ILIKE '%UNIQUE%source_offer_id%'),
    'has_offer_sources_unique_doc_id', EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_offer_sources_source_document_id' AND conrelid = 'public.offer_sources'::regclass),
    'has_loyalty_and_geo_columns', (
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'loyalty_requirement')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offer_sources' AND column_name = 'applicable_city_ids')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'unit_price_status')
    ),
    'anon_revoked_from_internal_tables', (
      NOT has_table_privilege('anon', 'public.products', 'SELECT')
      AND NOT has_table_privilege('anon', 'public.offers', 'SELECT')
      AND NOT has_table_privilege('anon', 'public.offer_sources', 'SELECT')
      AND NOT has_table_privilege('anon', 'public.offer_product_associations', 'SELECT')
      AND NOT has_table_privilege('anon', 'public.system_runtime_state', 'SELECT')
      AND has_table_privilege('anon', 'public.v_consumer_offers', 'SELECT')
      AND has_table_privilege('anon', 'public.v_consumer_categories', 'SELECT')
      AND has_table_privilege('anon', 'public.v_consumer_offer_product_associations', 'SELECT')
    ),
    'has_option_a_plus_multibuy_col', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'retailer_checkout_multibuy_qty'),
    'has_option_a_plus_override_cols', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offers' AND column_name = 'override_location_scope'),
    'has_option_a_plus_brand_aliases', EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'brand_aliases'),
    'has_approved_primary_image_fk', EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_products_approved_primary_image_same_product' AND conrelid = 'public.products'::regclass),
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
      EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'compute_authoritative_offer_unit_pricing')
      AND EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relname = 'offers' AND t.tgname = 'trg_validate_offer_parent_inheritance')
    ),
    'retired_product_packaging_trigger', NOT EXISTS (
      SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE c.relname = 'products' AND t.tgname = 'trg_recalculate_linked_offers_on_product_update'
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
        WHERE table_schema = 'public' AND table_name = 'offers'
          AND column_name = ANY(ARRAY[
            'supermarket_id', 'city_id', 'region_id', 'location_scope',
            'offer_start_date', 'offer_end_date', 'source_document_id', 'source_pdf_sha256',
            'approved_taxonomy_id', 'association_quality', 'exact_identity_candidate',
            'source_identity_correction', 'resolution_operation_id'
          ])
      )
      AND NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'products' AND column_name IN ('default_image_url', 'brand_name')
      )
    ),
    'has_clean_taxonomy_labels', NOT EXISTS (SELECT 1 FROM public.categories WHERE is_active = true AND name_en LIKE '%Root:%'),
    'legacy_brand_name_retired', NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'products' AND column_name = 'brand_name'),
    'has_single_primary_assoc_index', EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'offer_product_associations' AND indexname = 'uq_offer_product_assoc_single_primary'),
    'has_positive_image_rights_policy', (
      EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_product_images_cleared_rights_basis')
      AND EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_offer_display_images_cleared_rights_basis')
    ),
    'has_consistent_association_comparison_tier', EXISTS (
      SELECT 1 FROM pg_views WHERE schemaname = 'public' AND viewname = 'v_consumer_offer_product_associations' AND definition LIKE '%vco.comparison_tier%'
    ),
    'legacy_product_default_columns_retired', (
      NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'products'
          AND column_name = ANY(ARRAY['default_pack_size_value', 'default_pack_size_unit', 'default_unit_type'])
      )
    )
  );
$$;

UPDATE public.system_runtime_state
SET reset_generation = GREATEST(1, reset_generation - 1),
    catalog_epoch_id = gen_random_uuid(),
    schema_era = 'wpr_007d_cutover_027',
    reset_reason = 'wpr007f_migration_028_rollback',
    updated_at = now()
WHERE id = true;

DO $$ BEGIN
  IF to_regclass('public._applied_migrations') IS NOT NULL THEN
    DELETE FROM public._applied_migrations WHERE id = '028_wpr007f_final_schema_normalization.sql';
  END IF;
END $$;

COMMIT;
