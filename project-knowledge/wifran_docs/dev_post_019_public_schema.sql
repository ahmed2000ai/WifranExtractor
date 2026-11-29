--
-- PostgreSQL database dump
--

\restrict M3RwBHTCJpr2eXoOHtdMd6ZXzh3ofv7eJcjtVM701VG4zkuWDzu4gxre19hROCM

-- Dumped from database version 17.11
-- Dumped by pg_dump version 18.3

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: public; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA public;


--
-- Name: SCHEMA public; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON SCHEMA public IS 'standard public schema';


--
-- Name: approve_product_alias_atomic(uuid, text, text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.approve_product_alias_atomic(p_proposal_id uuid, p_operator_id text, p_decision text, p_reason text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
BEGIN
  -- Recreated dormant stub
  RETURN jsonb_build_object('success', false, 'error', 'approve_product_alias_atomic is deprecated in current schema.');
END;
$$;


--
-- Name: capture_indirect_publication_mutation(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.capture_indirect_publication_mutation() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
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
    v_mut_type := 'insert';
    v_pre := NULL;
    v_post := to_jsonb(NEW);
    v_pk := COALESCE(v_post->>'id', '');
  ELSIF TG_OP = 'UPDATE' THEN
    v_mut_type := 'update';
    v_pre := to_jsonb(OLD);
    v_post := to_jsonb(NEW);
    v_pk := COALESCE(v_post->>'id', v_pre->>'id', '');
  ELSE
    v_mut_type := 'delete';
    v_pre := to_jsonb(OLD);
    v_post := NULL;
    v_pk := COALESCE(v_pre->>'id', '');
  END IF;

  IF length(v_pk) = 0 THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  SELECT COALESCE(MAX(sequence_no), 0) + 1
  INTO v_seq
  FROM public.publication_journal_mutations
  WHERE publish_operation_id = v_op_id;

  INSERT INTO public.publication_journal_mutations (
    publish_operation_id,
    sequence_no,
    table_schema,
    table_name,
    record_pk,
    mutation_type,
    capture_source,
    pre_state,
    post_state,
    reused_existing,
    metadata
  ) VALUES (
    v_op_id,
    v_seq,
    TG_TABLE_SCHEMA,
    TG_TABLE_NAME,
    v_pk,
    v_mut_type,
    'db_trigger',
    v_pre,
    v_post,
    false,
    jsonb_build_object('trigger_name', TG_NAME)
  );

  RETURN COALESCE(NEW, OLD);
END;
$$;


--
-- Name: check_wifran_schema_readiness(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.check_wifran_schema_readiness() RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
  SELECT jsonb_build_object(
    'schema_era', 'option_a_plus_retired_019',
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
      SELECT COUNT(*) = 10 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'v_consumer_offers'
        AND column_name = ANY(ARRAY[
          'source_id', 'retailer_checkout_multibuy_qty', 'factory_bonus_paid_qty', 'factory_bonus_free_qty',
          'effective_price_per_retail_unit', 'comparison_unit_price', 'comparison_denominator_qty',
          'comparison_denominator_unit', 'comparison_denominator_basis', 'approved_primary_image_id'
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
    )
  );
$$;


--
-- Name: compute_authoritative_offer_unit_pricing(numeric, text, text, integer, numeric, text, numeric, text, boolean, text, integer, integer, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.compute_authoritative_offer_unit_pricing(p_offer_price numeric, p_price_basis text, p_sale_unit_type text, p_inner_pack_count integer, p_each_size_value numeric, p_each_size_unit text, p_total_content_value numeric, p_total_content_unit text, p_is_indivisible_sale_unit boolean, p_assortment_status text, p_retailer_checkout_multibuy_qty integer, p_factory_bonus_paid_qty integer, p_factory_bonus_free_qty integer) RETURNS TABLE(unit_price numeric, unit_price_unit text, effective_price_per_retail_unit numeric, comparison_unit_price numeric, comparison_denominator_qty integer, comparison_denominator_unit text, comparison_denominator_basis text, is_price_suppressed boolean, suppression_reason text)
    LANGUAGE plpgsql IMMUTABLE
    AS $$
DECLARE
  v_basis text := LOWER(btrim(COALESCE(p_price_basis, '')));
  v_sale text := public.normalize_measurement_unit_code(p_sale_unit_type);
  v_each_unit text := public.normalize_measurement_unit_code(p_each_size_unit);
  v_total_unit text := public.normalize_measurement_unit_code(p_total_content_unit);
  v_assort text := LOWER(btrim(COALESCE(p_assortment_status, '')));
  v_is_loose boolean := false;
  v_multibuy integer := 1;
  v_resolved_pack integer := NULL;
  v_eff_content_units numeric := 1;
  v_eff_retail numeric(12,4) := NULL;
  v_each_dim text := NULL;
  v_each_base numeric := NULL;
  v_total_dim text := NULL;
  v_total_base numeric := NULL;
  v_expected_total numeric := NULL;
  v_bonus_total numeric := NULL;
  v_diff numeric := NULL;
  v_bonus_diff numeric := NULL;
  v_base_unit text := NULL;
  v_divisor numeric := 1;
  v_total_measure numeric := NULL;
  v_per_base numeric(12,4) := NULL;
  v_supported_units text[] := ARRAY['kg','g','liter','ml','piece','pack','diaper','wash','capsule','egg','sheet','roll'];
  v_discrete_units text[] := ARRAY['piece','pack','diaper','wash','capsule','egg','sheet','roll'];
  v_eligible_bases text[] := ARRAY['each','per_item','per_pack','per_package','buy_n','multi_buy_checkout','per_kg','per_liter','factory_packaged_bonus'];
BEGIN
  IF p_offer_price IS NULL OR p_offer_price <= 0 THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'NON_POSITIVE_PRICE'::text;
    RETURN;
  END IF;

  IF v_assort IN ('multiple_variants', 'ambiguous_alternatives', 'unsplit_assortment', 'indicated_with_conflict', 'assortment_indicated') THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'UNRESOLVED_ASSORTMENT'::text;
    RETURN;
  END IF;

  IF v_basis = '' OR v_basis = 'unknown' THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'UNKNOWN_PRICE_BASIS'::text;
    RETURN;
  END IF;

  IF v_basis = 'buy_x_get_y_checkout' THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'AMBIGUOUS_BXGY_CHECKOUT'::text;
    RETURN;
  END IF;

  IF NOT (v_basis = ANY(v_eligible_bases)) THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'UNSUPPORTED_PRICE_BASIS'::text;
    RETURN;
  END IF;

  IF (p_factory_bonus_paid_qty IS NOT NULL AND (p_factory_bonus_free_qty IS NULL OR p_factory_bonus_paid_qty <= 0 OR p_factory_bonus_free_qty <= 0))
     OR (p_factory_bonus_free_qty IS NOT NULL AND p_factory_bonus_paid_qty IS NULL)
  THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'INVALID_FACTORY_BONUS'::text;
    RETURN;
  END IF;

  IF p_retailer_checkout_multibuy_qty IS NOT NULL AND p_retailer_checkout_multibuy_qty < 2 THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'INVALID_CHECKOUT_MULTIBUY_QTY'::text;
    RETURN;
  END IF;

  IF v_basis IN ('buy_n', 'multi_buy_checkout') AND (p_retailer_checkout_multibuy_qty IS NULL OR p_retailer_checkout_multibuy_qty < 2) THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'MISSING_CHECKOUT_MULTIBUY_QTY'::text;
    RETURN;
  END IF;

  IF v_sale = 'unknown' THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'UNKNOWN_SALE_UNIT'::text;
    RETURN;
  END IF;

  IF (v_sale IS NOT NULL AND NOT (v_sale = ANY(v_supported_units)))
     OR (v_each_unit IS NOT NULL AND NOT (v_each_unit = ANY(v_supported_units)))
     OR (v_total_unit IS NOT NULL AND NOT (v_total_unit = ANY(v_supported_units)))
  THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'UNSUPPORTED_UNIT'::text;
    RETURN;
  END IF;

  IF p_inner_pack_count IS NOT NULL AND p_inner_pack_count <= 0 THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'NON_POSITIVE_PACK_COUNT'::text;
    RETURN;
  END IF;

  IF p_each_size_value IS NOT NULL AND p_each_size_value <= 0 THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'NON_POSITIVE_SIZE_VALUE'::text;
    RETURN;
  END IF;

  IF p_total_content_value IS NOT NULL AND p_total_content_value <= 0 THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'NON_POSITIVE_TOTAL_VALUE'::text;
    RETURN;
  END IF;

  IF p_is_indivisible_sale_unit IS TRUE AND (v_basis IN ('per_kg', 'per_liter') OR v_sale IN ('kg', 'liter')) THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'CONFLICTING_INDIVISIBLE_AND_LOOSE_BASIS'::text;
    RETURN;
  END IF;

  v_is_loose := (v_sale IN ('kg', 'liter') OR v_basis IN ('per_kg', 'per_liter') OR (p_is_indivisible_sale_unit IS FALSE AND v_each_unit IN ('kg', 'liter')));
  v_multibuy := CASE WHEN COALESCE(p_retailer_checkout_multibuy_qty, 0) >= 2 THEN p_retailer_checkout_multibuy_qty ELSE 1 END;

  IF v_is_loose THEN
    IF (p_inner_pack_count IS NOT NULL AND p_inner_pack_count > 1)
       OR v_multibuy > 1
       OR p_factory_bonus_paid_qty IS NOT NULL
       OR p_factory_bonus_free_qty IS NOT NULL
    THEN
      RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'CONFLICTING_LOOSE_COMMODITY_QUANTITIES'::text;
      RETURN;
    END IF;

    v_base_unit := CASE
      WHEN v_basis = 'per_liter' OR v_sale = 'liter' OR (v_basis <> 'per_kg' AND v_each_unit = 'liter') THEN 'liter'
      ELSE 'kg'
    END;

    IF (v_basis = 'per_kg' AND (v_sale IN ('liter', 'pack') OR v_each_unit IN ('liter', 'ml') OR v_total_unit IN ('liter', 'ml')))
       OR (v_basis = 'per_liter' AND (v_sale IN ('kg', 'pack') OR v_each_unit IN ('kg', 'g') OR v_total_unit IN ('kg', 'g')))
    THEN
      RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'CONFLICTING_LOOSE_DIMENSION'::text;
      RETURN;
    END IF;

    v_divisor := 1;
    IF v_basis NOT IN ('per_kg', 'per_liter') THEN
      IF p_each_size_value IS NOT NULL AND p_each_size_value > 0 AND v_each_unit IS NOT NULL THEN
        IF v_base_unit = 'kg' AND v_each_unit IN ('kg', 'g') THEN
          v_divisor := CASE WHEN v_each_unit = 'g' THEN p_each_size_value / 1000.0 ELSE p_each_size_value END;
        ELSIF v_base_unit = 'liter' AND v_each_unit IN ('liter', 'ml') THEN
          v_divisor := CASE WHEN v_each_unit = 'ml' THEN p_each_size_value / 1000.0 ELSE p_each_size_value END;
        ELSE
          RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'CONFLICTING_LOOSE_UNIT'::text;
          RETURN;
        END IF;
      ELSIF v_sale NOT IN ('kg', 'liter') THEN
        RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'MISSING_LOOSE_MEASUREMENT'::text;
        RETURN;
      END IF;
    END IF;

    v_per_base := ROUND(p_offer_price / v_divisor, 4);
    RETURN QUERY SELECT
      v_per_base,
      v_base_unit,
      NULL::numeric(12,4),
      v_per_base,
      1,
      v_base_unit,
      CASE WHEN v_base_unit = 'liter' THEN 'loose_volume_liter'::text ELSE 'loose_weight_kg'::text END,
      false,
      NULL::text;
    RETURN;
  END IF;

  IF (v_sale = 'pack' OR v_basis = 'per_pack') AND p_inner_pack_count IS NULL THEN
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'MISSING_PACK_COUNT_ON_PACK'::text;
    RETURN;
  END IF;

  IF p_inner_pack_count IS NOT NULL THEN
    v_resolved_pack := p_inner_pack_count;
  ELSIF v_sale = 'piece'
    AND p_is_indivisible_sale_unit IS NOT FALSE
    AND v_basis IN ('each', 'per_item', 'per_package', 'buy_n', 'multi_buy_checkout', 'factory_packaged_bonus')
    AND p_each_size_value IS NOT NULL AND p_each_size_value > 0
    AND v_each_unit IS NOT NULL
  THEN
    v_resolved_pack := 1;
  ELSE
    RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'UNKNOWN_PACK_COUNT'::text;
    RETURN;
  END IF;

  -- Check total_content consistency when present alongside each_size
  IF p_each_size_value IS NOT NULL AND v_each_unit IS NOT NULL AND p_total_content_value IS NOT NULL AND v_total_unit IS NOT NULL THEN
    IF v_each_unit IN ('kg', 'g') THEN v_each_dim := 'mass'; v_each_base := CASE v_each_unit WHEN 'kg' THEN p_each_size_value * 1000.0 ELSE p_each_size_value END;
    ELSIF v_each_unit IN ('liter', 'ml') THEN v_each_dim := 'volume'; v_each_base := CASE v_each_unit WHEN 'liter' THEN p_each_size_value * 1000.0 ELSE p_each_size_value END;
    END IF;
    IF v_total_unit IN ('kg', 'g') THEN v_total_dim := 'mass'; v_total_base := CASE v_total_unit WHEN 'kg' THEN p_total_content_value * 1000.0 ELSE p_total_content_value END;
    ELSIF v_total_unit IN ('liter', 'ml') THEN v_total_dim := 'volume'; v_total_base := CASE v_total_unit WHEN 'liter' THEN p_total_content_value * 1000.0 ELSE p_total_content_value END;
    END IF;

    IF v_each_dim IS NOT NULL AND v_total_dim IS NOT NULL THEN
      IF v_each_dim <> v_total_dim THEN
        RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'CONFLICTING_MEASUREMENT_DIMENSIONS'::text;
        RETURN;
      END IF;
      v_expected_total := v_each_base * v_resolved_pack;
      v_bonus_total := CASE WHEN p_factory_bonus_paid_qty IS NOT NULL THEN v_each_base * (p_factory_bonus_paid_qty + p_factory_bonus_free_qty) ELSE v_expected_total END;
      v_diff := ABS(v_total_base - v_expected_total) / GREATEST(v_total_base, v_expected_total);
      v_bonus_diff := ABS(v_total_base - v_bonus_total) / GREATEST(v_total_base, v_bonus_total);
      IF v_diff > 0.05 AND v_bonus_diff > 0.05 THEN
        RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'CONFLICTING_PACK_VS_TOTAL_MEASUREMENTS'::text;
        RETURN;
      END IF;
    ELSIF v_each_unit <> v_total_unit THEN
      RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'CONFLICTING_COUNT_UNITS'::text;
      RETURN;
    ELSE
      v_expected_total := p_each_size_value * v_resolved_pack;
      v_bonus_total := CASE WHEN p_factory_bonus_paid_qty IS NOT NULL THEN p_each_size_value * (p_factory_bonus_paid_qty + p_factory_bonus_free_qty) ELSE v_expected_total END;
      v_diff := ABS(p_total_content_value - v_expected_total) / GREATEST(p_total_content_value, v_expected_total);
      v_bonus_diff := ABS(p_total_content_value - v_bonus_total) / GREATEST(p_total_content_value, v_bonus_total);
      IF v_diff > 0.05 AND v_bonus_diff > 0.05 THEN
        RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, NULL::numeric(12,4), NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'CONFLICTING_PACK_VS_TOTAL_COUNTS'::text;
        RETURN;
      END IF;
    END IF;
  END IF;

  v_eff_retail := ROUND(p_offer_price / v_multibuy::numeric, 4);
  v_eff_content_units := v_resolved_pack::numeric;
  IF p_factory_bonus_paid_qty IS NOT NULL AND p_factory_bonus_free_qty IS NOT NULL THEN
    IF p_inner_pack_count IS NULL OR p_inner_pack_count = p_factory_bonus_paid_qty THEN
      v_eff_content_units := (p_factory_bonus_paid_qty + p_factory_bonus_free_qty)::numeric;
    END IF;
  END IF;

  IF p_each_size_value IS NOT NULL AND p_each_size_value > 0 AND v_each_unit IN ('kg', 'g') THEN
    v_total_measure := (CASE v_each_unit WHEN 'kg' THEN p_each_size_value ELSE p_each_size_value / 1000.0 END) * v_eff_content_units * v_multibuy::numeric;
    IF v_total_measure > 0 THEN
      v_per_base := ROUND(p_offer_price / v_total_measure, 4);
      RETURN QUERY SELECT v_per_base, 'kg'::text, v_eff_retail, ROUND(v_per_base / 10.0, 4)::numeric(12,4), 100, 'g'::text, 'packaged_weight_100g'::text, false, NULL::text;
      RETURN;
    END IF;
  ELSIF p_each_size_value IS NOT NULL AND p_each_size_value > 0 AND v_each_unit IN ('liter', 'ml') THEN
    v_total_measure := (CASE v_each_unit WHEN 'liter' THEN p_each_size_value ELSE p_each_size_value / 1000.0 END) * v_eff_content_units * v_multibuy::numeric;
    IF v_total_measure > 0 THEN
      v_per_base := ROUND(p_offer_price / v_total_measure, 4);
      RETURN QUERY SELECT v_per_base, 'liter'::text, v_eff_retail, ROUND(v_per_base / 10.0, 4)::numeric(12,4), 100, 'ml'::text, 'packaged_volume_100ml'::text, false, NULL::text;
      RETURN;
    END IF;
  ELSIF p_each_size_value IS NOT NULL AND p_each_size_value > 0 AND (v_each_unit = ANY(v_discrete_units)) AND p_each_size_value = TRUNC(p_each_size_value) THEN
    v_total_measure := p_each_size_value * v_eff_content_units * v_multibuy::numeric;
    IF v_total_measure > 1 OR v_each_unit <> 'piece' THEN
      v_per_base := ROUND(p_offer_price / v_total_measure, 4);
      RETURN QUERY SELECT v_per_base, v_each_unit, v_eff_retail, v_per_base, 1, v_each_unit, 'discrete_count_unit'::text, false, NULL::text;
      RETURN;
    END IF;
  END IF;

  RETURN QUERY SELECT NULL::numeric(12,4), NULL::text, v_eff_retail, NULL::numeric(12,4), NULL::integer, NULL::text, 'blocked'::text, true, 'MISSING_ESSENTIAL_MEASUREMENT'::text;
END;
$$;


--
-- Name: enforce_issue_report_user_id(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.enforce_issue_report_user_id() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
BEGIN
  IF auth.uid() IS NOT NULL THEN
    NEW.user_id := auth.uid();
  ELSE
    NEW.user_id := NULL;
  END IF;
  RETURN NEW;
END;
$$;


--
-- Name: fn_prevent_category_cycle(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.fn_prevent_category_cycle() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
DECLARE
  v_has_cycle boolean := false;
BEGIN
  IF NEW.parent_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.parent_id = NEW.id THEN
    RAISE EXCEPTION 'Category % cannot be its own parent.', NEW.id;
  END IF;

  WITH RECURSIVE ancestors AS (
    SELECT id, parent_id, 1 AS depth
    FROM public.categories
    WHERE id = NEW.parent_id
    UNION ALL
    SELECT c.id, c.parent_id, a.depth + 1
    FROM public.categories c
    JOIN ancestors a ON a.parent_id = c.id
    WHERE a.depth < 32
  )
  SELECT EXISTS (SELECT 1 FROM ancestors WHERE id = NEW.id OR depth >= 32)
    INTO v_has_cycle;

  IF v_has_cycle THEN
    RAISE EXCEPTION 'Cyclic or excessively deep category hierarchy detected for category %.', NEW.id;
  END IF;
  RETURN NEW;
END;
$$;


--
-- Name: fn_prevent_product_id_update(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.fn_prevent_product_id_update() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'products.id is immutable and cannot be updated (current: %, attempted: %)', OLD.id, NEW.id;
  END IF;
  RETURN NEW;
END;
$$;


--
-- Name: fn_propagate_product_packaging_to_offers(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.fn_propagate_product_packaging_to_offers() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
BEGIN
  IF COALESCE(current_setting('wifran.migration_rollback_mode', true), 'false') = 'true'
     OR COALESCE(current_setting('wifran.historical_undo_restore', true), 'false') = 'true'
  THEN
    RETURN NEW;
  END IF;

  IF NEW.each_size_value IS DISTINCT FROM OLD.each_size_value
     OR NEW.each_size_unit IS DISTINCT FROM OLD.each_size_unit
     OR NEW.inner_pack_count IS DISTINCT FROM OLD.inner_pack_count
     OR NEW.sale_unit_type IS DISTINCT FROM OLD.sale_unit_type
  THEN
    UPDATE public.offers o
    SET
      each_size_value = CASE WHEN COALESCE(o.price_basis, '') IN ('per_kg', 'per_liter') THEN o.each_size_value ELSE NEW.each_size_value END,
      each_size_unit = CASE WHEN COALESCE(o.price_basis, '') IN ('per_kg', 'per_liter') THEN o.each_size_unit ELSE public.normalize_measurement_unit_code(NEW.each_size_unit) END,
      inner_pack_count = CASE WHEN COALESCE(o.price_basis, '') IN ('per_kg', 'per_liter') THEN o.inner_pack_count ELSE NEW.inner_pack_count END,
      sale_unit_type = CASE WHEN COALESCE(o.price_basis, '') IN ('per_kg', 'per_liter') OR NEW.sale_unit_type IS NULL THEN o.sale_unit_type ELSE public.normalize_measurement_unit_code(NEW.sale_unit_type) END
    WHERE o.product_id = NEW.id
      AND o.status IN ('published', 'approved')
      AND COALESCE(o.assortment_status, '') NOT IN ('multiple_variants', 'ambiguous_alternatives', 'unsplit_assortment', 'indicated_with_conflict', 'assortment_indicated');
  END IF;
  RETURN NEW;
END;
$$;


--
-- Name: fn_protect_product_approved_primary_image(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.fn_protect_product_approved_primary_image() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
DECLARE
  v_replacement_id uuid;
  v_candidate_count integer;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT COUNT(*), MIN(id::text)::uuid
      INTO v_candidate_count, v_replacement_id
    FROM public.product_images
    WHERE product_id = OLD.product_id
      AND id <> OLD.id
      AND role = 'primary'
      AND approval_status = 'approved';

    UPDATE public.products
    SET approved_primary_image_id = CASE WHEN v_candidate_count = 1 THEN v_replacement_id ELSE NULL END
    WHERE approved_primary_image_id = OLD.id;

    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND (
    NEW.approval_status IS DISTINCT FROM 'approved'
    OR NEW.product_id IS DISTINCT FROM OLD.product_id
  ) THEN
    SELECT COUNT(*), MIN(id::text)::uuid
      INTO v_candidate_count, v_replacement_id
    FROM public.product_images
    WHERE product_id = OLD.product_id
      AND id <> OLD.id
      AND role = 'primary'
      AND approval_status = 'approved';

    UPDATE public.products
    SET approved_primary_image_id = CASE WHEN v_candidate_count = 1 THEN v_replacement_id ELSE NULL END
    WHERE approved_primary_image_id = OLD.id;
  END IF;

  RETURN NEW;
END;
$$;


--
-- Name: fn_revalidate_children_on_offer_source_update(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.fn_revalidate_children_on_offer_source_update() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
DECLARE
  v_bad_offer record;
BEGIN
  FOR v_bad_offer IN
    SELECT
      o.id,
      o.override_start_date,
      o.override_end_date,
      COALESCE(o.override_start_date, NEW.offer_start_date) AS eff_start,
      COALESCE(o.override_end_date, NEW.offer_end_date) AS eff_end
    FROM public.offers o
    WHERE o.source_id = NEW.id
  LOOP
    IF v_bad_offer.override_start_date IS NOT NULL AND NEW.offer_start_date IS NOT NULL AND v_bad_offer.override_start_date < NEW.offer_start_date THEN
      RAISE EXCEPTION 'Parent offer_sources start date (%) invalidates child offer % override_start_date (%).',
        NEW.offer_start_date, v_bad_offer.id, v_bad_offer.override_start_date;
    END IF;
    IF v_bad_offer.override_end_date IS NOT NULL AND NEW.offer_end_date IS NOT NULL AND v_bad_offer.override_end_date > NEW.offer_end_date THEN
      RAISE EXCEPTION 'Parent offer_sources end date (%) invalidates child offer % override_end_date (%).',
        NEW.offer_end_date, v_bad_offer.id, v_bad_offer.override_end_date;
    END IF;
    IF v_bad_offer.eff_start IS NOT NULL AND v_bad_offer.eff_end IS NOT NULL AND v_bad_offer.eff_end < v_bad_offer.eff_start THEN
      RAISE EXCEPTION 'Parent offer_sources update produces inverted effective date window (%..%) on child offer %.',
        v_bad_offer.eff_start, v_bad_offer.eff_end, v_bad_offer.id;
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$;


--
-- Name: fn_sync_offer_sources_geo(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.fn_sync_offer_sources_geo() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
BEGIN
  IF NEW.location_scope = 'city' AND NEW.city_id IS NOT NULL THEN
    SELECT c.region_id INTO NEW.region_id FROM public.cities c WHERE c.id = NEW.city_id;
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;


--
-- Name: fn_sync_supermarket_region_from_city(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.fn_sync_supermarket_region_from_city() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
DECLARE
  v_city_region_id text;
BEGIN
  IF NEW.city_id IS NOT NULL THEN
    SELECT c.region_id INTO v_city_region_id FROM public.cities c WHERE c.id = NEW.city_id;
    IF v_city_region_id IS NULL THEN
      RAISE EXCEPTION 'City % has no valid parent region_id.', NEW.city_id;
    END IF;
    IF NEW.region_id IS NOT NULL AND NEW.region_id <> v_city_region_id THEN
      RAISE EXCEPTION 'supermarket_regions.region_id (%) conflicts with city % parent region_id (%).',
        NEW.region_id, NEW.city_id, v_city_region_id;
    END IF;
    NEW.region_id := v_city_region_id;
  END IF;
  RETURN NEW;
END;
$$;


--
-- Name: fn_validate_offer_parent_inheritance(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.fn_validate_offer_parent_inheritance() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
DECLARE
  v_src record;
  v_eff_start date;
  v_eff_end date;
  v_ap record;
BEGIN
  IF NEW.override_location_scope = 'city' AND NEW.override_city_id IS NOT NULL THEN
    SELECT c.region_id INTO NEW.override_region_id FROM public.cities c WHERE c.id = NEW.override_city_id;
  END IF;

  SELECT id, supermarket_id, offer_start_date, offer_end_date
    INTO v_src
  FROM public.offer_sources
  WHERE id = NEW.source_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Parent offer_sources row % not found.', NEW.source_id;
  END IF;

  IF NEW.override_start_date IS NOT NULL AND v_src.offer_start_date IS NOT NULL AND NEW.override_start_date < v_src.offer_start_date THEN
    RAISE EXCEPTION 'Offer override_start_date (%) cannot precede parent leaflet start (%).',
      NEW.override_start_date, v_src.offer_start_date;
  END IF;

  IF NEW.override_end_date IS NOT NULL AND v_src.offer_end_date IS NOT NULL AND NEW.override_end_date > v_src.offer_end_date THEN
    RAISE EXCEPTION 'Offer override_end_date (%) cannot exceed parent leaflet end (%).',
      NEW.override_end_date, v_src.offer_end_date;
  END IF;

  v_eff_start := COALESCE(NEW.override_start_date, v_src.offer_start_date);
  v_eff_end := COALESCE(NEW.override_end_date, v_src.offer_end_date);
  IF v_eff_start IS NOT NULL AND v_eff_end IS NOT NULL AND v_eff_end < v_eff_start THEN
    RAISE EXCEPTION 'Effective offer interval (%..%) is invalid.', v_eff_start, v_eff_end;
  END IF;

  IF NEW.each_size_unit IS NOT NULL THEN
    NEW.each_size_unit := public.normalize_measurement_unit_code(NEW.each_size_unit);
  END IF;
  IF NEW.total_content_unit IS NOT NULL THEN
    NEW.total_content_unit := public.normalize_measurement_unit_code(NEW.total_content_unit);
  END IF;
  IF NEW.unit_price_unit IS NOT NULL THEN
    NEW.unit_price_unit := public.normalize_measurement_unit_code(NEW.unit_price_unit);
  END IF;
  IF NEW.sale_unit_type IS NOT NULL THEN
    NEW.sale_unit_type := public.normalize_measurement_unit_code(NEW.sale_unit_type);
  END IF;

  -- Unconditional Derived Price Authority (unless explicit migration/historical rollback restore GUC is active)
  IF COALESCE(current_setting('wifran.migration_rollback_mode', true), 'false') <> 'true'
     AND COALESCE(current_setting('wifran.historical_undo_restore', true), 'false') <> 'true'
  THEN
    SELECT * INTO v_ap
    FROM public.compute_authoritative_offer_unit_pricing(
      NEW.offer_price,
      NEW.price_basis,
      NEW.sale_unit_type,
      NEW.inner_pack_count,
      NEW.each_size_value,
      NEW.each_size_unit,
      NEW.total_content_value,
      NEW.total_content_unit,
      NEW.is_indivisible_sale_unit,
      NEW.assortment_status,
      NEW.retailer_checkout_multibuy_qty,
      NEW.factory_bonus_paid_qty,
      NEW.factory_bonus_free_qty
    );
    NEW.unit_price := v_ap.unit_price;
    NEW.unit_price_unit := v_ap.unit_price_unit;
  END IF;

  RETURN NEW;
END;
$$;


--
-- Name: fn_validate_product_primary_image(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.fn_validate_product_primary_image() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
DECLARE
  v_pi record;
BEGIN
  IF NEW.approved_primary_image_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT id, product_id, approval_status
    INTO v_pi
  FROM public.product_images
  WHERE id = NEW.approved_primary_image_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'approved_primary_image_id % does not exist in product_images.', NEW.approved_primary_image_id;
  END IF;

  IF v_pi.product_id IS DISTINCT FROM NEW.id THEN
    RAISE EXCEPTION 'approved_primary_image_id % belongs to product %, not product %.',
      NEW.approved_primary_image_id, v_pi.product_id, NEW.id;
  END IF;

  IF v_pi.approval_status <> 'approved' THEN
    RAISE EXCEPTION 'approved_primary_image_id % must have approval_status = approved (got %).',
      NEW.approved_primary_image_id, v_pi.approval_status;
  END IF;

  RETURN NEW;
END;
$$;


--
-- Name: normalize_measurement_unit_code(text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.normalize_measurement_unit_code(p_raw text) RETURNS text
    LANGUAGE sql IMMUTABLE
    AS $$
  SELECT CASE LOWER(btrim(COALESCE(p_raw, '')))
    WHEN '' THEN NULL
    WHEN 'kg' THEN 'kg'
    WHEN 'kilogram' THEN 'kg'
    WHEN 'kilograms' THEN 'kg'
    WHEN 'كجم' THEN 'kg'
    WHEN 'كيلو' THEN 'kg'
    WHEN 'كيلوجرام' THEN 'kg'
    WHEN 'g' THEN 'g'
    WHEN 'gm' THEN 'g'
    WHEN 'gram' THEN 'g'
    WHEN 'grams' THEN 'g'
    WHEN 'جم' THEN 'g'
    WHEN 'جرام' THEN 'g'
    WHEN 'l' THEN 'liter'
    WHEN 'lt' THEN 'liter'
    WHEN 'ltr' THEN 'liter'
    WHEN 'liter' THEN 'liter'
    WHEN 'litre' THEN 'liter'
    WHEN 'liters' THEN 'liter'
    WHEN 'لتر' THEN 'liter'
    WHEN 'ml' THEN 'ml'
    WHEN 'milliliter' THEN 'ml'
    WHEN 'millilitre' THEN 'ml'
    WHEN 'مل' THEN 'ml'
    WHEN 'ملل' THEN 'ml'
    WHEN 'pc' THEN 'piece'
    WHEN 'pcs' THEN 'piece'
    WHEN 'piece' THEN 'piece'
    WHEN 'pieces' THEN 'piece'
    WHEN 'each' THEN 'piece'
    WHEN 'item' THEN 'piece'
    WHEN 'حبة' THEN 'piece'
    WHEN 'قطعة' THEN 'piece'
    WHEN 'pack' THEN 'pack'
    WHEN 'packs' THEN 'pack'
    WHEN 'عبوة' THEN 'pack'
    WHEN 'باكيت' THEN 'pack'
    WHEN 'diaper' THEN 'diaper'
    WHEN 'diapers' THEN 'diaper'
    WHEN 'حفاضة' THEN 'diaper'
    WHEN 'wash' THEN 'wash'
    WHEN 'washes' THEN 'wash'
    WHEN 'غسلة' THEN 'wash'
    WHEN 'capsule' THEN 'capsule'
    WHEN 'capsules' THEN 'capsule'
    WHEN 'كبسولة' THEN 'capsule'
    WHEN 'egg' THEN 'egg'
    WHEN 'eggs' THEN 'egg'
    WHEN 'بيضة' THEN 'egg'
    WHEN 'sheet' THEN 'sheet'
    WHEN 'sheets' THEN 'sheet'
    WHEN 'roll' THEN 'roll'
    WHEN 'rolls' THEN 'roll'
    ELSE LOWER(btrim(p_raw))
  END;
$$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: brands; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.brands (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name_ar text,
    name_en text,
    slug text,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    normalized_key text,
    CONSTRAINT chk_brand_name CHECK (((name_ar IS NOT NULL) OR (name_en IS NOT NULL)))
);


--
-- Name: categories; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.categories (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    parent_id uuid,
    name_ar text NOT NULL,
    name_en text NOT NULL,
    slug text NOT NULL,
    description_ar text,
    description_en text,
    icon_name text,
    is_active boolean DEFAULT true NOT NULL,
    sort_order integer DEFAULT 0,
    requires_unit_price boolean DEFAULT false NOT NULL,
    default_unit_type text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT chk_categories_no_self_parent CHECK ((parent_id IS DISTINCT FROM id))
);


--
-- Name: cities; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.cities (
    id text NOT NULL,
    name_ar text NOT NULL,
    name_en text NOT NULL,
    slug text NOT NULL,
    country_code text DEFAULT 'SA'::text NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    sort_order integer DEFAULT 0,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    code text,
    region_id text
);


--
-- Name: offer_display_images; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.offer_display_images (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    offer_id uuid NOT NULL,
    storage_bucket text DEFAULT 'offer-display-images'::text NOT NULL,
    storage_object_path text NOT NULL,
    public_url text NOT NULL,
    mime_type text NOT NULL,
    byte_size integer NOT NULL,
    content_sha256 text NOT NULL,
    source_kind text DEFAULT 'generated_illustration'::text NOT NULL,
    source_url text,
    normalized_source_url text,
    visual_subject_key text NOT NULL,
    approval_status text DEFAULT 'approved'::text NOT NULL,
    rights_basis text DEFAULT 'operator_manual_verified'::text NOT NULL,
    reviewed_by text DEFAULT 'operator'::text NOT NULL,
    reviewed_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT offer_display_images_approval_status_check CHECK ((approval_status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text, 'withdrawn'::text]))),
    CONSTRAINT offer_display_images_source_kind_check CHECK ((source_kind = ANY (ARRAY['promotional_leaflet_crop'::text, 'leaflet_crop'::text, 'generated_illustration'::text, 'generic_library'::text, 'licensed_stock'::text])))
);


--
-- Name: offer_sources; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.offer_sources (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    source_type text DEFAULT 'leaflet_pdf'::text NOT NULL,
    supermarket_id text NOT NULL,
    city_id text,
    region_id text,
    source_url text,
    file_url text,
    notes text,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    source_document_id text,
    pdf_sha256 text,
    file_name text,
    leaflet_title text,
    offer_start_date date,
    offer_end_date date,
    location_scope text DEFAULT 'national'::text,
    updated_at timestamp with time zone DEFAULT now(),
    CONSTRAINT chk_offer_sources_dates CHECK (((offer_end_date IS NULL) OR (offer_start_date IS NULL) OR (offer_end_date >= offer_start_date))),
    CONSTRAINT chk_offer_sources_location_scope CHECK ((location_scope = ANY (ARRAY['national'::text, 'region'::text, 'city'::text]))),
    CONSTRAINT chk_offer_sources_location_tuple CHECK (((location_scope IS NULL) OR ((location_scope = 'national'::text) AND (city_id IS NULL) AND (region_id IS NULL)) OR ((location_scope = 'region'::text) AND (region_id IS NOT NULL) AND (city_id IS NULL)) OR ((location_scope = 'city'::text) AND (city_id IS NOT NULL))))
);


--
-- Name: offers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.offers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    product_id bigint,
    category_id uuid,
    brand_id uuid,
    title_ar text,
    title_en text,
    offer_price numeric(10,2) NOT NULL,
    original_price numeric(10,2),
    unit_price numeric(12,4),
    unit_price_unit text,
    status text DEFAULT 'draft'::text NOT NULL,
    source_id uuid NOT NULL,
    source_page_number integer,
    source_item_number text,
    source_reference text,
    published_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    source_offer_id text,
    source_revision integer DEFAULT 1 NOT NULL,
    item_domain text DEFAULT 'grocery'::text NOT NULL,
    brand_candidate_text text,
    assortment_status text DEFAULT 'unknown_composition'::text NOT NULL,
    known_options jsonb DEFAULT '[]'::jsonb NOT NULL,
    sale_unit_type text DEFAULT 'pack'::text NOT NULL,
    inner_pack_count integer,
    each_size_value numeric(12,4),
    each_size_unit text,
    total_content_value numeric(12,4),
    total_content_unit text,
    is_indivisible_sale_unit boolean DEFAULT true NOT NULL,
    price_basis text DEFAULT 'each'::text NOT NULL,
    promo_mechanic text DEFAULT 'standard_price'::text NOT NULL,
    catalog_match_status text DEFAULT 'unresolved'::text NOT NULL,
    catalog_verification_basis text,
    catalog_verified_by text,
    catalog_verified_at timestamp with time zone,
    source_offer_anchor text,
    last_publish_operation_id uuid,
    retailer_checkout_multibuy_qty integer,
    factory_bonus_paid_qty integer,
    factory_bonus_free_qty integer,
    original_price_basis text,
    override_start_date date,
    override_end_date date,
    override_location_scope text,
    override_region_id text,
    override_city_id text,
    CONSTRAINT chk_offer_price_positive CHECK ((offer_price > (0)::numeric)),
    CONSTRAINT chk_offer_status CHECK ((status = ANY (ARRAY['draft'::text, 'needs_review'::text, 'approved'::text, 'published'::text, 'expired'::text, 'rejected'::text]))),
    CONSTRAINT chk_offer_title CHECK (((title_ar IS NOT NULL) OR (title_en IS NOT NULL))),
    CONSTRAINT chk_offers_buy_n_requires_qty CHECK (((COALESCE(price_basis, ''::text) <> ALL (ARRAY['buy_n'::text, 'buy_x_get_y_checkout'::text])) OR ((retailer_checkout_multibuy_qty IS NOT NULL) AND (retailer_checkout_multibuy_qty >= 2)))),
    CONSTRAINT chk_offers_catalog_match_status CHECK ((catalog_match_status = ANY (ARRAY['unresolved'::text, 'candidate_pending_review'::text, 'verified_linked'::text, 'excluded_ambiguous'::text, 'conflict_needs_review'::text]))),
    CONSTRAINT chk_offers_checkout_multibuy_qty CHECK (((retailer_checkout_multibuy_qty IS NULL) OR (retailer_checkout_multibuy_qty >= 2))),
    CONSTRAINT chk_offers_factory_bonus_pair CHECK ((((factory_bonus_paid_qty IS NULL) AND (factory_bonus_free_qty IS NULL)) OR ((factory_bonus_paid_qty IS NOT NULL) AND (factory_bonus_free_qty IS NOT NULL) AND (factory_bonus_paid_qty > 0) AND (factory_bonus_free_qty > 0)))),
    CONSTRAINT chk_offers_inner_pack_count CHECK (((inner_pack_count IS NULL) OR (inner_pack_count > 0))),
    CONSTRAINT chk_offers_original_price_basis CHECK (((original_price_basis IS NULL) OR (original_price_basis = ANY (ARRAY['checkout_total'::text, 'per_retail_unit'::text, 'per_kg'::text, 'per_liter'::text, 'unknown'::text])))),
    CONSTRAINT chk_offers_override_dates CHECK (((override_end_date IS NULL) OR (override_start_date IS NULL) OR (override_end_date >= override_start_date))),
    CONSTRAINT chk_offers_override_location_scope CHECK (((override_location_scope IS NULL) OR (override_location_scope = ANY (ARRAY['national'::text, 'region'::text, 'city'::text])))),
    CONSTRAINT chk_offers_override_scope_tuple CHECK ((((override_location_scope IS NULL) AND (override_region_id IS NULL) AND (override_city_id IS NULL)) OR ((override_location_scope = 'national'::text) AND (override_region_id IS NULL) AND (override_city_id IS NULL)) OR ((override_location_scope = 'region'::text) AND (override_region_id IS NOT NULL) AND (override_city_id IS NULL)) OR ((override_location_scope = 'city'::text) AND (override_city_id IS NOT NULL)))),
    CONSTRAINT chk_offers_verified_linked_has_product CHECK (((catalog_match_status <> 'verified_linked'::text) OR (product_id IS NOT NULL))),
    CONSTRAINT chk_original_price_ge CHECK (((original_price IS NULL) OR (original_price >= offer_price)))
);


--
-- Name: product_images; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.product_images (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    product_id bigint NOT NULL,
    role text DEFAULT 'primary'::text NOT NULL,
    storage_bucket text DEFAULT 'product-images'::text NOT NULL,
    storage_object_path text NOT NULL,
    public_url text NOT NULL,
    mime_type text NOT NULL,
    byte_size integer NOT NULL,
    content_sha256 text NOT NULL,
    source_url text,
    normalized_source_url text,
    approval_status text DEFAULT 'approved'::text NOT NULL,
    rights_basis text DEFAULT 'operator_manual_verified'::text NOT NULL,
    reviewed_by text DEFAULT 'operator'::text NOT NULL,
    reviewed_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT product_images_approval_status_check CHECK ((approval_status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text, 'withdrawn'::text]))),
    CONSTRAINT product_images_role_check CHECK ((role = ANY (ARRAY['primary'::text, 'alternate'::text])))
);


--
-- Name: products; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.products (
    category_id uuid,
    brand_id uuid,
    name_ar text,
    name_en text,
    slug text,
    description_ar text,
    description_en text,
    default_pack_size_value numeric,
    default_pack_size_unit text,
    default_unit_type text,
    is_normalized boolean DEFAULT false NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    id bigint NOT NULL,
    canonical_product_key text,
    item_name_complete text,
    brand_name text,
    variant_or_flavor text,
    each_size_value numeric,
    each_size_unit text,
    inner_pack_count integer,
    sale_unit_type text,
    gtin text,
    verification_status text DEFAULT 'candidate'::text NOT NULL,
    verification_basis text DEFAULT 'auto_extraction_provisional'::text NOT NULL,
    verified_by text,
    verified_at timestamp with time zone,
    approved_primary_image_id uuid,
    product_form text,
    fat_content text,
    category_attributes jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT chk_product_name CHECK (((name_ar IS NOT NULL) OR (name_en IS NOT NULL))),
    CONSTRAINT chk_products_category_attributes_obj CHECK ((jsonb_typeof(category_attributes) = 'object'::text)),
    CONSTRAINT chk_products_positive_inner_count CHECK (((inner_pack_count IS NULL) OR (inner_pack_count > 0))),
    CONSTRAINT chk_products_positive_size CHECK (((each_size_value IS NULL) OR (each_size_value > (0)::numeric))),
    CONSTRAINT chk_products_verification_status CHECK ((verification_status = ANY (ARRAY['candidate'::text, 'verified'::text, 'rejected'::text])))
);


--
-- Name: regions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.regions (
    id text NOT NULL,
    name_ar text NOT NULL,
    name_en text NOT NULL,
    slug text NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    code text
);


--
-- Name: supermarkets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.supermarkets (
    id text NOT NULL,
    name_ar text NOT NULL,
    name_en text NOT NULL,
    slug text NOT NULL,
    logo_url text,
    website_url text,
    is_active boolean DEFAULT true NOT NULL,
    sort_order integer DEFAULT 0,
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    code text
);


--
-- Name: v_consumer_offers; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.v_consumer_offers WITH (security_invoker='false') AS
 WITH base_offers AS (
         SELECT o_1.id,
            o_1.source_offer_id,
            o_1.source_revision,
            os.supermarket_id AS eff_supermarket_id,
            o_1.source_id,
            o_1.product_id,
            o_1.category_id,
            o_1.brand_id,
            o_1.brand_candidate_text,
            o_1.item_domain,
            o_1.title_ar,
            o_1.title_en,
            o_1.assortment_status,
            o_1.known_options,
            o_1.sale_unit_type,
            o_1.inner_pack_count,
            o_1.each_size_value,
            o_1.each_size_unit,
            o_1.total_content_value,
            o_1.total_content_unit,
            o_1.is_indivisible_sale_unit,
            o_1.offer_price,
            o_1.original_price,
            o_1.original_price_basis,
            o_1.price_basis,
            o_1.unit_price,
            o_1.unit_price_unit,
            o_1.promo_mechanic,
            o_1.catalog_match_status,
            o_1.source_page_number,
            o_1.published_at,
            o_1.created_at,
            o_1.updated_at,
            o_1.retailer_checkout_multibuy_qty,
            o_1.factory_bonus_paid_qty,
            o_1.factory_bonus_free_qty,
            COALESCE(o_1.override_location_scope, os.location_scope, 'national'::text) AS eff_location_scope,
                CASE
                    WHEN (o_1.override_location_scope = 'national'::text) THEN NULL::text
                    WHEN (o_1.override_location_scope = 'region'::text) THEN NULL::text
                    WHEN (o_1.override_location_scope = 'city'::text) THEN o_1.override_city_id
                    WHEN (os.location_scope = 'national'::text) THEN NULL::text
                    WHEN (os.location_scope = 'region'::text) THEN NULL::text
                    WHEN (os.location_scope = 'city'::text) THEN os.city_id
                    ELSE NULL::text
                END AS eff_city_id,
                CASE
                    WHEN (o_1.override_location_scope = 'national'::text) THEN NULL::text
                    WHEN (o_1.override_location_scope = 'region'::text) THEN o_1.override_region_id
                    WHEN (o_1.override_location_scope = 'city'::text) THEN COALESCE(o_1.override_region_id, o_city.region_id)
                    WHEN (os.location_scope = 'national'::text) THEN NULL::text
                    WHEN (os.location_scope = 'region'::text) THEN os.region_id
                    WHEN (os.location_scope = 'city'::text) THEN COALESCE(os.region_id, os_city.region_id)
                    ELSE NULL::text
                END AS eff_region_id,
            COALESCE(o_1.override_start_date, os.offer_start_date) AS eff_start_date,
            COALESCE(o_1.override_end_date, os.offer_end_date) AS eff_end_date,
            public.normalize_measurement_unit_code(o_1.each_size_unit) AS norm_each_unit,
            public.normalize_measurement_unit_code(o_1.total_content_unit) AS norm_total_unit,
            public.normalize_measurement_unit_code(o_1.unit_price_unit) AS norm_unit_price_unit,
            public.normalize_measurement_unit_code(o_1.sale_unit_type) AS norm_sale_unit_type
           FROM (((public.offers o_1
             JOIN public.offer_sources os ON ((os.id = o_1.source_id)))
             LEFT JOIN public.cities o_city ON ((o_city.id = o_1.override_city_id)))
             LEFT JOIN public.cities os_city ON ((os_city.id = os.city_id)))
          WHERE (o_1.status = 'published'::text)
        ), joined_catalog AS (
         SELECT b_1.id,
            b_1.source_offer_id,
            b_1.source_revision,
            b_1.eff_supermarket_id,
            b_1.source_id,
            b_1.product_id,
            b_1.category_id,
            b_1.brand_id,
            b_1.brand_candidate_text,
            b_1.item_domain,
            b_1.title_ar,
            b_1.title_en,
            b_1.assortment_status,
            b_1.known_options,
            b_1.sale_unit_type,
            b_1.inner_pack_count,
            b_1.each_size_value,
            b_1.each_size_unit,
            b_1.total_content_value,
            b_1.total_content_unit,
            b_1.is_indivisible_sale_unit,
            b_1.offer_price,
            b_1.original_price,
            b_1.original_price_basis,
            b_1.price_basis,
            b_1.unit_price,
            b_1.unit_price_unit,
            b_1.promo_mechanic,
            b_1.catalog_match_status,
            b_1.source_page_number,
            b_1.published_at,
            b_1.created_at,
            b_1.updated_at,
            b_1.retailer_checkout_multibuy_qty,
            b_1.factory_bonus_paid_qty,
            b_1.factory_bonus_free_qty,
            b_1.eff_location_scope,
            b_1.eff_city_id,
            b_1.eff_region_id,
            b_1.eff_start_date,
            b_1.eff_end_date,
            b_1.norm_each_unit,
            b_1.norm_total_unit,
            b_1.norm_unit_price_unit,
            b_1.norm_sale_unit_type,
            ((p.id IS NOT NULL) AND (COALESCE(p.is_active, true) = true) AND (p.verification_status = ANY (ARRAY['verified'::text, 'candidate'::text])) AND ((b_1.catalog_match_status = 'verified_linked'::text) OR (b_1.catalog_match_status = 'candidate_pending_review'::text))) AS p_link_eligible,
            ((b_1.catalog_match_status = 'verified_linked'::text) AND (p.id IS NOT NULL) AND (p.verification_status = 'verified'::text) AND (COALESCE(p.is_active, true) = true) AND (COALESCE(b_1.assortment_status, 'single_item'::text) <> ALL (ARRAY['multiple_variants'::text, 'ambiguous_alternatives'::text, 'unsplit_assortment'::text, 'indicated_with_conflict'::text, 'assortment_indicated'::text]))) AS exact_sku_eligible,
            p.category_id AS p_category_id,
            p.brand_id AS p_brand_id,
            p.brand_name AS p_brand_name,
            p.category_attributes AS p_category_attributes,
            p.product_form AS p_product_form,
            p.fat_content AS p_fat_content,
            p.approved_primary_image_id AS p_approved_primary_image_id
           FROM (base_offers b_1
             LEFT JOIN public.products p ON ((p.id = b_1.product_id)))
        ), calc AS (
         SELECT b_1.id,
            b_1.source_offer_id,
            b_1.source_revision,
            b_1.eff_supermarket_id,
            b_1.source_id,
            b_1.product_id,
            b_1.category_id,
            b_1.brand_id,
            b_1.brand_candidate_text,
            b_1.item_domain,
            b_1.title_ar,
            b_1.title_en,
            b_1.assortment_status,
            b_1.known_options,
            b_1.sale_unit_type,
            b_1.inner_pack_count,
            b_1.each_size_value,
            b_1.each_size_unit,
            b_1.total_content_value,
            b_1.total_content_unit,
            b_1.is_indivisible_sale_unit,
            b_1.offer_price,
            b_1.original_price,
            b_1.original_price_basis,
            b_1.price_basis,
            b_1.unit_price,
            b_1.unit_price_unit,
            b_1.promo_mechanic,
            b_1.catalog_match_status,
            b_1.source_page_number,
            b_1.published_at,
            b_1.created_at,
            b_1.updated_at,
            b_1.retailer_checkout_multibuy_qty,
            b_1.factory_bonus_paid_qty,
            b_1.factory_bonus_free_qty,
            b_1.eff_location_scope,
            b_1.eff_city_id,
            b_1.eff_region_id,
            b_1.eff_start_date,
            b_1.eff_end_date,
            b_1.norm_each_unit,
            b_1.norm_total_unit,
            b_1.norm_unit_price_unit,
            b_1.norm_sale_unit_type,
            b_1.p_link_eligible,
            b_1.exact_sku_eligible,
            b_1.p_category_id,
            b_1.p_brand_id,
            b_1.p_brand_name,
            b_1.p_category_attributes,
            b_1.p_product_form,
            b_1.p_fat_content,
            b_1.p_approved_primary_image_id,
            (ap.unit_price)::numeric(12,4) AS eff_unit_price,
            ap.unit_price_unit AS eff_unit_price_unit,
            (ap.effective_price_per_retail_unit)::numeric(12,4) AS eff_price_per_retail_unit,
            (ap.comparison_unit_price)::numeric(12,4) AS comp_unit_price,
            ap.comparison_denominator_qty AS comp_denom_qty,
            ap.comparison_denominator_unit AS comp_denom_unit,
            ap.comparison_denominator_basis AS comp_denom_basis,
            ((b_1.original_price IS NOT NULL) AND (b_1.original_price > b_1.offer_price) AND ((COALESCE(b_1.price_basis, ''::text) <> ALL (ARRAY['buy_n'::text, 'buy_x_get_y_checkout'::text])) OR (b_1.original_price_basis = 'checkout_total'::text))) AS has_comparable_discount
           FROM (joined_catalog b_1
             CROSS JOIN LATERAL public.compute_authoritative_offer_unit_pricing(b_1.offer_price, b_1.price_basis, b_1.norm_sale_unit_type, b_1.inner_pack_count, b_1.each_size_value, b_1.norm_each_unit, b_1.total_content_value, b_1.norm_total_unit, b_1.is_indivisible_sale_unit, b_1.assortment_status, b_1.retailer_checkout_multibuy_qty, b_1.factory_bonus_paid_qty, b_1.factory_bonus_free_qty) ap(unit_price, unit_price_unit, effective_price_per_retail_unit, comparison_unit_price, comparison_denominator_qty, comparison_denominator_unit, comparison_denominator_basis, is_price_suppressed, suppression_reason))
        )
 SELECT o.id,
    o.source_offer_id,
    o.source_revision,
    NULL::text AS semantic_checksum,
    'wifran.extractor.offer/2.0'::text AS contract_version,
    NULL::text AS compound_group_id,
    NULL::text AS supersedes_source_offer_id,
    o.eff_supermarket_id AS supermarket_id,
    s.name_ar AS supermarket_name_ar,
    s.name_en AS supermarket_name_en,
    s.slug AS supermarket_slug,
    s.code AS supermarket_code,
    s.logo_url AS supermarket_logo_url,
    o.eff_location_scope AS location_scope,
    o.eff_city_id AS city_id,
    c.name_ar AS city_name_ar,
    c.name_en AS city_name_en,
    c.code AS city_code,
    o.eff_region_id AS region_id,
    r.name_ar AS region_name_ar,
    r.name_en AS region_name_en,
    r.code AS region_code,
        CASE
            WHEN o.p_link_eligible THEN o.product_id
            ELSE NULL::bigint
        END AS product_id,
        CASE
            WHEN o.exact_sku_eligible THEN 'verified_sku'::text
            ELSE 'unresolved'::text
        END AS exact_identity_status,
        CASE
            WHEN o.p_link_eligible THEN COALESCE(o.category_id, o.p_category_id)
            ELSE o.category_id
        END AS category_id,
    cat.name_ar AS category_name_ar,
    cat.name_en AS category_name_en,
    cat.slug AS category_slug,
    NULL::text AS derived_subcategory_slug,
    NULL::text AS commodity_tag,
    o.item_domain,
        CASE
            WHEN o.p_link_eligible THEN COALESCE(o.brand_id, o.p_brand_id)
            ELSE o.brand_id
        END AS brand_id,
    b.name_ar AS brand_name_ar,
    COALESCE(b.name_en,
        CASE
            WHEN o.p_link_eligible THEN NULLIF(btrim(o.p_brand_name), ''::text)
            ELSE NULL::text
        END) AS brand_name_en,
        CASE
            WHEN ((o.p_link_eligible AND (NULLIF(btrim(o.p_brand_name), ''::text) IS NOT NULL)) OR (o.p_link_eligible AND ((b.name_en IS NOT NULL) OR (b.name_ar IS NOT NULL))) OR (NULLIF(btrim(o.brand_candidate_text), ''::text) IS NOT NULL)) THEN 'supported'::text
            ELSE 'unknown'::text
        END AS brand_state,
    COALESCE(o.brand_candidate_text,
        CASE
            WHEN o.p_link_eligible THEN NULLIF(btrim(o.p_brand_name), ''::text)
            ELSE NULL::text
        END) AS brand_candidate_text,
    o.title_ar,
    o.title_en,
    o.title_ar AS normalized_title_ar,
    lower(TRIM(BOTH FROM o.title_en)) AS normalized_title_en,
        CASE
            WHEN o.p_link_eligible THEN COALESCE(o.p_category_attributes, '{}'::jsonb)
            ELSE '{}'::jsonb
        END AS product_attributes,
    o.assortment_status,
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
    NULL::numeric(10,2) AS verified_non_member_price,
    'SAR'::text AS currency,
    o.price_basis,
    o.eff_unit_price AS unit_price,
    o.eff_unit_price_unit AS unit_price_unit,
    (
        CASE
            WHEN o.has_comparable_discount THEN (o.original_price - o.offer_price)
            ELSE NULL::numeric
        END)::numeric(10,2) AS discount_amount,
    (
        CASE
            WHEN o.has_comparable_discount THEN round((((o.original_price - o.offer_price) / o.original_price) * (100)::numeric), 2)
            ELSE NULL::numeric
        END)::numeric(5,2) AS discount_percentage,
    (
        CASE
            WHEN ((COALESCE(o.price_basis, ''::text) = 'buy_n'::text) AND (o.retailer_checkout_multibuy_qty IS NOT NULL) AND (o.retailer_checkout_multibuy_qty >= 2)) THEN round((o.offer_price / (o.retailer_checkout_multibuy_qty)::numeric), 4)
            WHEN (o.inner_pack_count > 1) THEN round((o.offer_price / (o.inner_pack_count)::numeric), 4)
            ELSE NULL::numeric
        END)::numeric(14,6) AS informational_inner_unit_price,
        CASE
            WHEN (o.comp_unit_price IS NOT NULL) THEN ((((round(o.comp_unit_price, 2))::text || ' ر.س / '::text) ||
            CASE
                WHEN (o.comp_denom_qty > 1) THEN ((o.comp_denom_qty)::text || ' '::text)
                ELSE ''::text
            END) ||
            CASE o.comp_denom_unit
                WHEN 'g'::text THEN 'جم'::text
                WHEN 'kg'::text THEN 'كجم'::text
                WHEN 'ml'::text THEN 'مل'::text
                WHEN 'liter'::text THEN 'لتر'::text
                WHEN 'piece'::text THEN 'حبة'::text
                WHEN 'egg'::text THEN 'بيضة'::text
                WHEN 'diaper'::text THEN 'حفاضة'::text
                WHEN 'capsule'::text THEN 'كبسولة'::text
                WHEN 'wash'::text THEN 'غسلة'::text
                WHEN 'sheet'::text THEN 'منديل'::text
                WHEN 'roll'::text THEN 'لفة'::text
                ELSE COALESCE(o.comp_denom_unit, ''::text)
            END)
            ELSE NULL::text
        END AS display_unit_price_label_ar,
        CASE
            WHEN (o.comp_unit_price IS NOT NULL) THEN ((((round(o.comp_unit_price, 2))::text || ' SAR / '::text) ||
            CASE
                WHEN (o.comp_denom_qty > 1) THEN (o.comp_denom_qty)::text
                ELSE ''::text
            END) ||
            CASE o.comp_denom_unit
                WHEN 'liter'::text THEN 'L'::text
                WHEN 'piece'::text THEN 'pc'::text
                ELSE COALESCE(o.comp_denom_unit, ''::text)
            END)
            ELSE NULL::text
        END AS display_unit_price_label_en,
    o.promo_mechanic,
        CASE
            WHEN ((o.factory_bonus_paid_qty IS NOT NULL) AND (o.factory_bonus_free_qty IS NOT NULL)) THEN ((((o.factory_bonus_paid_qty)::text || '+'::text) || (o.factory_bonus_free_qty)::text) || ' Free'::text)
            ELSE NULL::text
        END AS bonus_wording,
        CASE
            WHEN ((o.factory_bonus_paid_qty IS NOT NULL) AND (o.factory_bonus_free_qty IS NOT NULL)) THEN 'factory_packaged_bonus'::text
            ELSE 'not_applicable'::text
        END AS bonus_fulfillment,
    false AS is_loyalty_required,
    'unknown'::text AS loyalty_requirement,
    NULL::text AS quantity_limit,
    NULL::integer AS quantity_limit_value,
    NULL::text AS quantity_limit_unit,
    NULL::text AS quantity_limit_scope,
    COALESCE(odi.public_url, pi_primary.public_url) AS image_url,
    COALESCE(odi.storage_object_path, pi_primary.storage_object_path) AS storage_path,
    COALESCE(odi.public_url, pi_primary.public_url) AS thumbnail_url,
    COALESCE(odi.storage_object_path, pi_primary.storage_object_path) AS thumbnail_storage_path,
    COALESCE(odi.public_url, pi_primary.public_url) AS display_image_url,
        CASE
            WHEN (odi.public_url IS NOT NULL) THEN
            CASE
                WHEN ((odi.source_kind = ANY (ARRAY['promotional_leaflet_crop'::text, 'leaflet_crop'::text])) AND (o.assortment_status = 'single_item'::text) AND o.p_link_eligible) THEN 'exact_product'::text
                ELSE 'illustrative'::text
            END
            WHEN (pi_primary.public_url IS NOT NULL) THEN 'exact_product'::text
            ELSE NULL::text
        END AS display_image_kind,
        CASE
            WHEN (odi.public_url IS NOT NULL) THEN
            CASE
                WHEN ((odi.source_kind = ANY (ARRAY['promotional_leaflet_crop'::text, 'leaflet_crop'::text])) AND (o.assortment_status = 'single_item'::text)) THEN 'product_package'::text
                ELSE 'representative_assortment'::text
            END
            WHEN (pi_primary.public_url IS NOT NULL) THEN 'product_package'::text
            ELSE 'unverified'::text
        END AS card_image_subject_scope,
        CASE
            WHEN ((odi.public_url IS NOT NULL) OR (pi_primary.public_url IS NOT NULL)) THEN 'uploaded'::text
            ELSE 'pending'::text
        END AS card_image_upload_state,
        CASE
            WHEN (odi.public_url IS NOT NULL) THEN
            CASE
                WHEN ((odi.source_kind = ANY (ARRAY['promotional_leaflet_crop'::text, 'leaflet_crop'::text])) AND (o.assortment_status = 'single_item'::text)) THEN 'product_package'::text
                ELSE 'representative_assortment'::text
            END
            WHEN (pi_primary.public_url IS NOT NULL) THEN 'product_package'::text
            ELSE 'unverified'::text
        END AS thumbnail_subject_scope,
        CASE
            WHEN ((odi.public_url IS NOT NULL) OR (pi_primary.public_url IS NOT NULL)) THEN 'uploaded'::text
            ELSE 'pending'::text
        END AS thumbnail_upload_state,
    NULL::numeric(5,2) AS page_area_share_pct,
    (COALESCE(o.source_page_number, 1) = 1) AS is_front_page,
    false AS is_hero_offer,
    NULL::numeric(6,2) AS deal_score,
    NULL::text AS deal_label,
    o.eff_start_date AS offer_start_date,
    o.eff_end_date AS offer_end_date,
    o.eff_start_date AS valid_from,
    o.eff_end_date AS valid_to,
    'published'::text AS publication_status,
        CASE
            WHEN (o.eff_end_date IS NULL) THEN 'unknown'::text
            WHEN ((o.eff_start_date IS NOT NULL) AND (((now() AT TIME ZONE 'Asia/Riyadh'::text))::date < o.eff_start_date)) THEN 'upcoming'::text
            WHEN (((now() AT TIME ZONE 'Asia/Riyadh'::text))::date > o.eff_end_date) THEN 'expired'::text
            ELSE 'active'::text
        END AS temporal_lifecycle_state,
    jsonb_build_object('exact_product_comparison',
        CASE
            WHEN o.exact_sku_eligible THEN 'supported'::text
            ELSE 'blocked'::text
        END, 'unit_price_calculation',
        CASE
            WHEN (o.comp_unit_price IS NOT NULL) THEN 'supported'::text
            ELSE 'blocked'::text
        END) AS scoped_assessments,
        CASE
            WHEN o.exact_sku_eligible THEN
            CASE
                WHEN ((odi.public_url IS NOT NULL) OR (pi_primary.public_url IS NOT NULL)) THEN ARRAY[]::text[]
                ELSE ARRAY['MEDIA_UPLOAD_PENDING'::text]
            END
            ELSE
            CASE
                WHEN ((odi.public_url IS NOT NULL) OR (pi_primary.public_url IS NOT NULL)) THEN ARRAY['COMPARISON_DISABLED_NO_VERIFIED_SKU'::text]
                ELSE ARRAY['COMPARISON_DISABLED_NO_VERIFIED_SKU'::text, 'MEDIA_UPLOAD_PENDING'::text]
            END
        END AS reason_codes,
    NULL::jsonb AS consumer_contract_v2,
    o.published_at,
    o.created_at,
    o.updated_at,
    o.source_id,
    o.retailer_checkout_multibuy_qty,
    o.factory_bonus_paid_qty,
    o.factory_bonus_free_qty,
    o.eff_price_per_retail_unit AS effective_price_per_retail_unit,
    o.comp_unit_price AS comparison_unit_price,
    o.comp_denom_qty AS comparison_denominator_qty,
    o.comp_denom_unit AS comparison_denominator_unit,
    o.comp_denom_basis AS comparison_denominator_basis,
        CASE
            WHEN o.p_link_eligible THEN o.p_product_form
            ELSE NULL::text
        END AS product_form,
        CASE
            WHEN o.p_link_eligible THEN o.p_fat_content
            ELSE NULL::text
        END AS fat_content,
        CASE
            WHEN o.p_link_eligible THEN o.p_approved_primary_image_id
            ELSE NULL::uuid
        END AS approved_primary_image_id
   FROM (((((((calc o
     JOIN public.supermarkets s ON ((o.eff_supermarket_id = s.id)))
     LEFT JOIN public.categories cat ON ((
        CASE
            WHEN o.p_link_eligible THEN COALESCE(o.category_id, o.p_category_id)
            ELSE o.category_id
        END = cat.id)))
     LEFT JOIN public.cities c ON ((o.eff_city_id = c.id)))
     LEFT JOIN public.regions r ON ((o.eff_region_id = r.id)))
     LEFT JOIN public.brands b ON ((
        CASE
            WHEN o.p_link_eligible THEN COALESCE(o.brand_id, o.p_brand_id)
            ELSE o.brand_id
        END = b.id)))
     LEFT JOIN LATERAL ( SELECT pi_inner.id,
            pi_inner.product_id,
            pi_inner.role,
            pi_inner.storage_bucket,
            pi_inner.storage_object_path,
            pi_inner.public_url,
            pi_inner.mime_type,
            pi_inner.byte_size,
            pi_inner.content_sha256,
            pi_inner.source_url,
            pi_inner.normalized_source_url,
            pi_inner.approval_status,
            pi_inner.rights_basis,
            pi_inner.reviewed_by,
            pi_inner.reviewed_at,
            pi_inner.created_at,
            pi_inner.updated_at
           FROM public.product_images pi_inner
          WHERE ((pi_inner.product_id = o.product_id) AND (pi_inner.approval_status = 'approved'::text) AND (o.p_link_eligible = true) AND (((o.p_approved_primary_image_id IS NOT NULL) AND (pi_inner.id = o.p_approved_primary_image_id)) OR ((o.p_approved_primary_image_id IS NULL) AND (pi_inner.role = 'primary'::text))))
          ORDER BY (pi_inner.id = o.p_approved_primary_image_id) DESC NULLS LAST, pi_inner.created_at DESC, pi_inner.id DESC
         LIMIT 1) pi_primary ON (true))
     LEFT JOIN LATERAL ( SELECT odi_inner.id,
            odi_inner.offer_id,
            odi_inner.storage_bucket,
            odi_inner.storage_object_path,
            odi_inner.public_url,
            odi_inner.mime_type,
            odi_inner.byte_size,
            odi_inner.content_sha256,
            odi_inner.source_kind,
            odi_inner.source_url,
            odi_inner.normalized_source_url,
            odi_inner.visual_subject_key,
            odi_inner.approval_status,
            odi_inner.rights_basis,
            odi_inner.reviewed_by,
            odi_inner.reviewed_at,
            odi_inner.created_at,
            odi_inner.updated_at
           FROM public.offer_display_images odi_inner
          WHERE ((odi_inner.offer_id = o.id) AND (odi_inner.approval_status = 'approved'::text))
          ORDER BY odi_inner.reviewed_at DESC NULLS LAST, odi_inner.created_at DESC, odi_inner.id DESC
         LIMIT 1) odi ON (true));


--
-- Name: get_consumer_offers_for_shopping_date(date, text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_consumer_offers_for_shopping_date(p_shopping_date date DEFAULT ((now() AT TIME ZONE 'Asia/Riyadh'::text))::date, p_city_id text DEFAULT NULL::text, p_region_id text DEFAULT NULL::text) RETURNS SETOF public.v_consumer_offers
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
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


--
-- Name: get_offer_revision_history_summary(text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_offer_revision_history_summary(p_source_offer_id text) RETURNS TABLE(source_offer_id text, source_revision integer, offer_price numeric, price_basis text, sale_unit_type text, inner_pack_count integer, each_size_value numeric, each_size_unit text, loyalty_requirement text, offer_start_date date, offer_end_date date, superseded_by_revision integer, created_at timestamp with time zone)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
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


--
-- Name: is_admin(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.is_admin() RETURNS boolean
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
  select exists (
    select 1
    from public.profiles
    where id = auth.uid()
      and role in ('admin', 'super_admin')
      and is_active = true
  );
$$;


--
-- Name: normalize_alias_key(text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.normalize_alias_key(p_text text) RETURNS text
    LANGUAGE plpgsql IMMUTABLE
    AS $$
DECLARE
  v_res text;
BEGIN
  IF p_text IS NULL THEN
    RETURN NULL;
  END IF;

  v_res := trim(lower(p_text));
  -- Strip tatweel / kashida (U+0640)
  v_res := regexp_replace(v_res, 'ـ', '', 'g');
  -- Strip Arabic diacritics / tashkeel (fatha, damma, kasra, sukun, shadda, tanween: U+064B-U+065F, U+0670)
  v_res := regexp_replace(v_res, '[\u064B-\u065F\u0670]', '', 'g');
  -- Normalize Alef with hamza / madda to plain Alef
  v_res := regexp_replace(v_res, '[أإآ]', 'ا', 'g');
  -- Normalize Alef Maksura to Yeh
  v_res := regexp_replace(v_res, 'ى', 'ي', 'g');
  -- Normalize Teh Marbuta to Heh
  v_res := regexp_replace(v_res, 'ة', 'ه', 'g');
  -- Collapse multiple whitespace characters into single space
  v_res := regexp_replace(v_res, '\s+', ' ', 'g');
  v_res := trim(v_res);

  IF length(v_res) = 0 THEN
    RETURN NULL;
  END IF;

  RETURN v_res;
END;
$$;


--
-- Name: prevent_profile_privilege_escalation(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.prevent_profile_privilege_escalation() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
BEGIN
  IF (OLD.role IS DISTINCT FROM NEW.role OR OLD.is_active IS DISTINCT FROM NEW.is_active) THEN
    -- Only service_role or validated super_admin can change role / activation
    IF current_user <> 'service_role' AND NOT public.is_admin() THEN
      RAISE EXCEPTION 'Privilege escalation blocked: non-admin users cannot alter profile role or is_active.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;


--
-- Name: rls_auto_enable(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.rls_auto_enable() RETURNS event_trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  cmd record;
  tbl name;
BEGIN
  FOR cmd IN
    SELECT *
    FROM pg_event_trigger_ddl_commands()
    WHERE command_tag IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
      AND object_type IN ('table','partitioned table')
  LOOP
     IF cmd.schema_name IS NOT NULL AND cmd.schema_name IN ('public') AND cmd.schema_name NOT IN ('pg_catalog','information_schema') AND cmd.schema_name NOT LIKE 'pg_toast%' AND cmd.schema_name NOT LIKE 'pg_temp%' THEN
      BEGIN
        SELECT c.relname INTO tbl FROM pg_catalog.pg_class c WHERE c.oid = cmd.objid;
        EXECUTE format('alter table if exists %I.%I enable row level security', cmd.schema_name, tbl);
        RAISE LOG 'rls_auto_enable: enabled RLS on %', cmd.object_identity;
      EXCEPTION
        WHEN OTHERS THEN
          RAISE LOG 'rls_auto_enable: failed to enable RLS on %', cmd.object_identity;
      END;
     ELSE
        RAISE LOG 'rls_auto_enable: skip % (either system schema or not in enforced list: %.)', cmd.object_identity, cmd.schema_name;
     END IF;
  END LOOP;
END;
$$;


--
-- Name: update_updated_at_column(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_updated_at_column() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public', 'pg_temp'
    AS $$
begin
  new.updated_at = now();
  return new;
end;
$$;


--
-- Name: _applied_migrations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public._applied_migrations (
    id text NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: app_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.app_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid,
    anonymous_id text,
    event_name text NOT NULL,
    properties jsonb,
    page_url text,
    locale text,
    city_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: audit_logs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.audit_logs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    actor_id uuid,
    action text NOT NULL,
    entity_type text NOT NULL,
    entity_id text,
    metadata jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: brand_aliases; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.brand_aliases (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    brand_id uuid NOT NULL,
    alias_text text NOT NULL,
    normalized_alias_key text NOT NULL,
    language text,
    source text DEFAULT 'migration_backfill'::text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: issue_reports; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.issue_reports (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    offer_id uuid NOT NULL,
    user_id uuid,
    issue_type text NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    comment text,
    reporter_email text,
    admin_notes text,
    resolved_by uuid,
    resolved_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT chk_issue_status CHECK ((status = ANY (ARRAY['open'::text, 'in_review'::text, 'resolved'::text, 'dismissed'::text, 'needs_follow_up'::text]))),
    CONSTRAINT chk_issue_type CHECK ((issue_type = ANY (ARRAY['wrong_price'::text, 'expired_offer'::text, 'wrong_product'::text, 'wrong_image'::text, 'wrong_supermarket'::text, 'wrong_pack_size'::text, 'duplicate_offer'::text, 'offer_unavailable'::text, 'other'::text])))
);


--
-- Name: legacy_id_crosswalk; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.legacy_id_crosswalk (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    entity_type text NOT NULL,
    legacy_id text NOT NULL,
    canonical_id text NOT NULL,
    canonical_region_id text,
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: migration_applied_repairs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.migration_applied_repairs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    migration_id text NOT NULL,
    sequence_no integer NOT NULL,
    table_name text NOT NULL,
    record_pk text NOT NULL,
    action_type text NOT NULL,
    pre_state jsonb,
    post_state jsonb,
    repair_reason text,
    reverted_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT migration_applied_repairs_action_type_check CHECK ((action_type = ANY (ARRAY['insert'::text, 'update'::text])))
);


--
-- Name: offer_revision_snapshots; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.offer_revision_snapshots (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    offer_id uuid NOT NULL,
    source_offer_id text NOT NULL,
    source_revision integer NOT NULL,
    semantic_checksum text NOT NULL,
    snapshot_payload jsonb NOT NULL,
    superseded_by_revision integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: offer_status_history; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.offer_status_history (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    offer_id uuid NOT NULL,
    old_status text,
    new_status text NOT NULL,
    changed_by uuid,
    reason text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: product_aliases; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.product_aliases (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    product_id bigint NOT NULL,
    alias_text text NOT NULL,
    language text,
    source text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: products_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.products ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.products_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: profiles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.profiles (
    id uuid NOT NULL,
    email text,
    display_name text,
    role text DEFAULT 'user'::text NOT NULL,
    preferred_language text DEFAULT 'ar'::text NOT NULL,
    preferred_city_id text,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT chk_preferred_language CHECK ((preferred_language = ANY (ARRAY['ar'::text, 'en'::text]))),
    CONSTRAINT chk_user_role CHECK ((role = ANY (ARRAY['user'::text, 'admin'::text, 'super_admin'::text])))
);


--
-- Name: publication_duplicate_skips; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.publication_duplicate_skips (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    publish_operation_id uuid NOT NULL,
    batch_offer_key text NOT NULL,
    source_offer_id text,
    existing_offer_id uuid,
    classification text NOT NULL,
    reason text NOT NULL,
    details jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT publication_duplicate_skips_classification_check CHECK ((classification = ANY (ARRAY['already_published'::text, 'duplicate_conflict'::text, 'skipped_policy'::text])))
);


--
-- Name: publication_journal_mutations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.publication_journal_mutations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    publish_operation_id uuid NOT NULL,
    sequence_no integer NOT NULL,
    table_schema text DEFAULT 'public'::text NOT NULL,
    table_name text NOT NULL,
    record_pk text NOT NULL,
    mutation_type text NOT NULL,
    capture_source text DEFAULT 'application_tx'::text NOT NULL,
    pre_state jsonb,
    post_state jsonb,
    post_state_hash text,
    reused_existing boolean DEFAULT false NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    journal_schema_version text DEFAULT 'wifran.journal/1.0'::text NOT NULL,
    migration_compatibility_metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT publication_journal_mutations_capture_source_check CHECK ((capture_source = ANY (ARRAY['application_tx'::text, 'db_trigger'::text]))),
    CONSTRAINT publication_journal_mutations_mutation_type_check CHECK ((mutation_type = ANY (ARRAY['insert'::text, 'update'::text, 'delete'::text])))
);


--
-- Name: publication_operations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.publication_operations (
    publish_operation_id uuid NOT NULL,
    idempotency_key text NOT NULL,
    payload_fingerprint text NOT NULL,
    target_project_ref text NOT NULL,
    environment_context text NOT NULL,
    batch_id text NOT NULL,
    source_document_ids jsonb DEFAULT '[]'::jsonb NOT NULL,
    operator_id text NOT NULL,
    status text NOT NULL,
    requested_offers_count integer DEFAULT 0 NOT NULL,
    inserted_offers_count integer DEFAULT 0 NOT NULL,
    updated_offers_count integer DEFAULT 0 NOT NULL,
    unchanged_noop_count integer DEFAULT 0 NOT NULL,
    skipped_duplicates_count integer DEFAULT 0 NOT NULL,
    conflicts_count integer DEFAULT 0 NOT NULL,
    created_products_count integer DEFAULT 0 NOT NULL,
    reused_products_count integer DEFAULT 0 NOT NULL,
    storage_objects_uploaded integer DEFAULT 0 NOT NULL,
    storage_objects_reused integer DEFAULT 0 NOT NULL,
    storage_summary jsonb DEFAULT '{}'::jsonb NOT NULL,
    preflight_summary jsonb DEFAULT '{}'::jsonb NOT NULL,
    undo_eligible boolean DEFAULT false NOT NULL,
    undo_target_operation_id uuid,
    undone_by_operation_id uuid,
    undo_requested_by text,
    undo_reason text,
    undo_blocked_reason text,
    error_diagnostics jsonb,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    undone_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    journal_schema_version text DEFAULT 'wifran.journal/1.0'::text NOT NULL,
    migration_compatibility_metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT publication_operations_environment_context_check CHECK ((environment_context = ANY (ARRAY['PRODUCTION_UI'::text, 'DEVELOPMENT_TEST'::text, 'ISOLATED_TEST'::text]))),
    CONSTRAINT publication_operations_status_check CHECK ((status = ANY (ARRAY['in_progress'::text, 'completed'::text, 'noop'::text, 'failed'::text, 'undo_in_progress'::text, 'undo_blocked'::text, 'undo_cleanup_pending'::text, 'undone'::text, 'undo_failed'::text])))
);


--
-- Name: publication_storage_operations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.publication_storage_operations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    publish_operation_id uuid NOT NULL,
    bucket text NOT NULL,
    object_path text NOT NULL,
    content_sha256 text,
    ownership_mode text NOT NULL,
    storage_state text NOT NULL,
    linked_offer_id uuid,
    linked_product_id bigint,
    cleanup_error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT publication_storage_operations_ownership_mode_check CHECK ((ownership_mode = ANY (ARRAY['exclusive_created'::text, 'reused_existing'::text]))),
    CONSTRAINT publication_storage_operations_storage_state_check CHECK ((storage_state = ANY (ARRAY['staged'::text, 'committed'::text, 'cleanup_pending'::text, 'cleaned_up'::text, 'cleanup_skipped_referenced'::text, 'cleanup_failed'::text])))
);


--
-- Name: saved_offers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.saved_offers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    offer_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: shopping_list_items; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.shopping_list_items (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    shopping_list_id uuid NOT NULL,
    offer_id uuid,
    product_id bigint,
    custom_name text,
    quantity numeric DEFAULT 1 NOT NULL,
    is_checked boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT chk_list_item_target CHECK (((offer_id IS NOT NULL) OR (product_id IS NOT NULL) OR (custom_name IS NOT NULL))),
    CONSTRAINT chk_shopping_list_items_positive_qty CHECK ((quantity > (0)::numeric))
);


--
-- Name: shopping_lists; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.shopping_lists (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid,
    name text DEFAULT 'My Shopping List'::text NOT NULL,
    city_id text,
    is_default boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: supermarket_regions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.supermarket_regions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    supermarket_id text NOT NULL,
    city_id text,
    region_id text,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT chk_city_or_region CHECK (((city_id IS NOT NULL) OR (region_id IS NOT NULL)))
);


--
-- Name: units; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.units (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    code text NOT NULL,
    name_ar text NOT NULL,
    name_en text NOT NULL,
    symbol_ar text,
    symbol_en text,
    base_unit_code text,
    conversion_to_base numeric,
    is_active boolean DEFAULT true NOT NULL,
    sort_order integer DEFAULT 0
);


--
-- Name: watched_items; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.watched_items (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    product_id bigint,
    category_id uuid,
    brand_id uuid,
    watch_text text,
    preferred_pack_size_value numeric,
    preferred_pack_size_unit text,
    target_price numeric(10,2),
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT chk_watched_item_target CHECK (((product_id IS NOT NULL) OR (category_id IS NOT NULL) OR (brand_id IS NOT NULL) OR (watch_text IS NOT NULL))),
    CONSTRAINT chk_watched_items_positive_size CHECK (((preferred_pack_size_value IS NULL) OR (preferred_pack_size_value > (0)::numeric))),
    CONSTRAINT chk_watched_items_positive_target_price CHECK (((target_price IS NULL) OR (target_price > (0)::numeric)))
);


--
-- Name: _applied_migrations _applied_migrations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public._applied_migrations
    ADD CONSTRAINT _applied_migrations_pkey PRIMARY KEY (id);


--
-- Name: app_events app_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.app_events
    ADD CONSTRAINT app_events_pkey PRIMARY KEY (id);


--
-- Name: audit_logs audit_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_pkey PRIMARY KEY (id);


--
-- Name: brand_aliases brand_aliases_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.brand_aliases
    ADD CONSTRAINT brand_aliases_pkey PRIMARY KEY (id);


--
-- Name: brands brands_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.brands
    ADD CONSTRAINT brands_pkey PRIMARY KEY (id);


--
-- Name: brands brands_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.brands
    ADD CONSTRAINT brands_slug_key UNIQUE (slug);


--
-- Name: categories categories_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.categories
    ADD CONSTRAINT categories_pkey PRIMARY KEY (id);


--
-- Name: categories categories_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.categories
    ADD CONSTRAINT categories_slug_key UNIQUE (slug);


--
-- Name: cities cities_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.cities
    ADD CONSTRAINT cities_pkey PRIMARY KEY (id);


--
-- Name: cities cities_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.cities
    ADD CONSTRAINT cities_slug_key UNIQUE (slug);


--
-- Name: issue_reports issue_reports_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.issue_reports
    ADD CONSTRAINT issue_reports_pkey PRIMARY KEY (id);


--
-- Name: legacy_id_crosswalk legacy_id_crosswalk_legacy_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.legacy_id_crosswalk
    ADD CONSTRAINT legacy_id_crosswalk_legacy_id_key UNIQUE (legacy_id);


--
-- Name: legacy_id_crosswalk legacy_id_crosswalk_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.legacy_id_crosswalk
    ADD CONSTRAINT legacy_id_crosswalk_pkey PRIMARY KEY (id);


--
-- Name: migration_applied_repairs migration_applied_repairs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.migration_applied_repairs
    ADD CONSTRAINT migration_applied_repairs_pkey PRIMARY KEY (id);


--
-- Name: offer_display_images offer_display_images_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offer_display_images
    ADD CONSTRAINT offer_display_images_pkey PRIMARY KEY (id);


--
-- Name: offer_revision_snapshots offer_revision_snapshots_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offer_revision_snapshots
    ADD CONSTRAINT offer_revision_snapshots_pkey PRIMARY KEY (id);


--
-- Name: offer_sources offer_sources_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offer_sources
    ADD CONSTRAINT offer_sources_pkey PRIMARY KEY (id);


--
-- Name: offer_status_history offer_status_history_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offer_status_history
    ADD CONSTRAINT offer_status_history_pkey PRIMARY KEY (id);


--
-- Name: offers offers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offers
    ADD CONSTRAINT offers_pkey PRIMARY KEY (id);


--
-- Name: product_aliases product_aliases_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.product_aliases
    ADD CONSTRAINT product_aliases_pkey PRIMARY KEY (id);


--
-- Name: product_images product_images_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.product_images
    ADD CONSTRAINT product_images_pkey PRIMARY KEY (id);


--
-- Name: products products_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.products
    ADD CONSTRAINT products_pkey PRIMARY KEY (id);


--
-- Name: products products_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.products
    ADD CONSTRAINT products_slug_key UNIQUE (slug);


--
-- Name: profiles profiles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_pkey PRIMARY KEY (id);


--
-- Name: publication_duplicate_skips publication_duplicate_skips_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.publication_duplicate_skips
    ADD CONSTRAINT publication_duplicate_skips_pkey PRIMARY KEY (id);


--
-- Name: publication_journal_mutations publication_journal_mutations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.publication_journal_mutations
    ADD CONSTRAINT publication_journal_mutations_pkey PRIMARY KEY (id);


--
-- Name: publication_journal_mutations publication_journal_mutations_publish_operation_id_sequence_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.publication_journal_mutations
    ADD CONSTRAINT publication_journal_mutations_publish_operation_id_sequence_key UNIQUE (publish_operation_id, sequence_no);


--
-- Name: publication_operations publication_operations_idempotency_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.publication_operations
    ADD CONSTRAINT publication_operations_idempotency_key_key UNIQUE (idempotency_key);


--
-- Name: publication_operations publication_operations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.publication_operations
    ADD CONSTRAINT publication_operations_pkey PRIMARY KEY (publish_operation_id);


--
-- Name: publication_storage_operations publication_storage_operation_publish_operation_id_bucket_o_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.publication_storage_operations
    ADD CONSTRAINT publication_storage_operation_publish_operation_id_bucket_o_key UNIQUE (publish_operation_id, bucket, object_path);


--
-- Name: publication_storage_operations publication_storage_operations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.publication_storage_operations
    ADD CONSTRAINT publication_storage_operations_pkey PRIMARY KEY (id);


--
-- Name: regions regions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.regions
    ADD CONSTRAINT regions_pkey PRIMARY KEY (id);


--
-- Name: regions regions_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.regions
    ADD CONSTRAINT regions_slug_key UNIQUE (slug);


--
-- Name: saved_offers saved_offers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.saved_offers
    ADD CONSTRAINT saved_offers_pkey PRIMARY KEY (id);


--
-- Name: shopping_list_items shopping_list_items_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.shopping_list_items
    ADD CONSTRAINT shopping_list_items_pkey PRIMARY KEY (id);


--
-- Name: shopping_lists shopping_lists_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.shopping_lists
    ADD CONSTRAINT shopping_lists_pkey PRIMARY KEY (id);


--
-- Name: supermarket_regions supermarket_regions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.supermarket_regions
    ADD CONSTRAINT supermarket_regions_pkey PRIMARY KEY (id);


--
-- Name: supermarkets supermarkets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.supermarkets
    ADD CONSTRAINT supermarkets_pkey PRIMARY KEY (id);


--
-- Name: supermarkets supermarkets_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.supermarkets
    ADD CONSTRAINT supermarkets_slug_key UNIQUE (slug);


--
-- Name: saved_offers unique_user_saved_offer; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.saved_offers
    ADD CONSTRAINT unique_user_saved_offer UNIQUE (user_id, offer_id);


--
-- Name: units units_code_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.units
    ADD CONSTRAINT units_code_key UNIQUE (code);


--
-- Name: units units_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.units
    ADD CONSTRAINT units_pkey PRIMARY KEY (id);


--
-- Name: offer_revision_snapshots uq_offer_revision_source_rev; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offer_revision_snapshots
    ADD CONSTRAINT uq_offer_revision_source_rev UNIQUE (source_offer_id, source_revision);


--
-- Name: offer_sources uq_offer_sources_source_document_id; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offer_sources
    ADD CONSTRAINT uq_offer_sources_source_document_id UNIQUE (source_document_id);


--
-- Name: product_images uq_product_images_id_product; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.product_images
    ADD CONSTRAINT uq_product_images_id_product UNIQUE (id, product_id);


--
-- Name: products uq_products_canonical_product_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.products
    ADD CONSTRAINT uq_products_canonical_product_key UNIQUE (canonical_product_key);


--
-- Name: watched_items watched_items_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.watched_items
    ADD CONSTRAINT watched_items_pkey PRIMARY KEY (id);


--
-- Name: idx_brand_aliases_brand_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_brand_aliases_brand_id ON public.brand_aliases USING btree (brand_id);


--
-- Name: idx_brands_name_ar_trgm; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_brands_name_ar_trgm ON public.brands USING gin (name_ar public.gin_trgm_ops);


--
-- Name: idx_brands_name_en_trgm; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_brands_name_en_trgm ON public.brands USING gin (name_en public.gin_trgm_ops);


--
-- Name: idx_cities_code; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_cities_code ON public.cities USING btree (code);


--
-- Name: idx_cities_region_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_cities_region_id ON public.cities USING btree (region_id);


--
-- Name: idx_issue_reports_offer_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_issue_reports_offer_id ON public.issue_reports USING btree (offer_id);


--
-- Name: idx_issue_reports_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_issue_reports_status ON public.issue_reports USING btree (status);


--
-- Name: idx_migration_applied_repairs_lookup; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_migration_applied_repairs_lookup ON public.migration_applied_repairs USING btree (migration_id, reverted_at, sequence_no);


--
-- Name: idx_offer_display_images_offer_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_offer_display_images_offer_id ON public.offer_display_images USING btree (offer_id);


--
-- Name: idx_offer_display_images_sha256; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_offer_display_images_sha256 ON public.offer_display_images USING btree (content_sha256);


--
-- Name: idx_offer_display_images_subject; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_offer_display_images_subject ON public.offer_display_images USING btree (visual_subject_key);


--
-- Name: idx_offer_revision_snapshots_lookup; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_offer_revision_snapshots_lookup ON public.offer_revision_snapshots USING btree (source_offer_id, source_revision);


--
-- Name: idx_offer_revision_snapshots_offer_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_offer_revision_snapshots_offer_id ON public.offer_revision_snapshots USING btree (offer_id);


--
-- Name: idx_offer_sources_source_doc_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_offer_sources_source_doc_id ON public.offer_sources USING btree (source_document_id);


--
-- Name: idx_offer_sources_supermarket_dates; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_offer_sources_supermarket_dates ON public.offer_sources USING btree (supermarket_id, offer_start_date, offer_end_date);


--
-- Name: idx_offers_assortment_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_offers_assortment_status ON public.offers USING btree (assortment_status);


--
-- Name: idx_offers_brand_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_offers_brand_id ON public.offers USING btree (brand_id);


--
-- Name: idx_offers_catalog_match_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_offers_catalog_match_status ON public.offers USING btree (catalog_match_status);


--
-- Name: idx_offers_category_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_offers_category_id ON public.offers USING btree (category_id);


--
-- Name: idx_offers_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_offers_created_at ON public.offers USING btree (created_at);


--
-- Name: idx_offers_offer_source_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_offers_offer_source_id ON public.offers USING btree (source_id);


--
-- Name: idx_offers_override_scope; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_offers_override_scope ON public.offers USING btree (override_location_scope, override_city_id, override_region_id) WHERE (override_location_scope IS NOT NULL);


--
-- Name: idx_offers_product_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_offers_product_id ON public.offers USING btree (product_id);


--
-- Name: idx_offers_source_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_offers_source_id ON public.offers USING btree (source_id);


--
-- Name: idx_offers_source_offer_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_offers_source_offer_id ON public.offers USING btree (source_offer_id) WHERE (source_offer_id IS NOT NULL);


--
-- Name: idx_offers_source_product_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_offers_source_product_active ON public.offers USING btree (source_id, product_id) WHERE (status = ANY (ARRAY['published'::text, 'approved'::text]));


--
-- Name: idx_offers_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_offers_status ON public.offers USING btree (status);


--
-- Name: idx_offers_title_ar_trgm; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_offers_title_ar_trgm ON public.offers USING gin (title_ar public.gin_trgm_ops);


--
-- Name: idx_offers_title_en_trgm; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_offers_title_en_trgm ON public.offers USING gin (title_en public.gin_trgm_ops);


--
-- Name: idx_offers_unit_price; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_offers_unit_price ON public.offers USING btree (unit_price);


--
-- Name: idx_product_aliases_alias_trgm; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_product_aliases_alias_trgm ON public.product_aliases USING gin (alias_text public.gin_trgm_ops);


--
-- Name: idx_product_aliases_normalized_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_product_aliases_normalized_key ON public.product_aliases USING btree (public.normalize_alias_key(alias_text));


--
-- Name: idx_product_images_norm_url; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_product_images_norm_url ON public.product_images USING btree (normalized_source_url);


--
-- Name: idx_product_images_product_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_product_images_product_id ON public.product_images USING btree (product_id);


--
-- Name: idx_product_images_sha256; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_product_images_sha256 ON public.product_images USING btree (content_sha256);


--
-- Name: idx_products_canonical_key; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_products_canonical_key ON public.products USING btree (canonical_product_key);


--
-- Name: idx_products_name_ar_trgm; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_products_name_ar_trgm ON public.products USING gin (name_ar public.gin_trgm_ops);


--
-- Name: idx_products_name_en_trgm; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_products_name_en_trgm ON public.products USING gin (name_en public.gin_trgm_ops);


--
-- Name: idx_products_verification_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_products_verification_status ON public.products USING btree (verification_status);


--
-- Name: idx_pub_duplicate_skips_op; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pub_duplicate_skips_op ON public.publication_duplicate_skips USING btree (publish_operation_id);


--
-- Name: idx_pub_journal_mutations_op_seq; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pub_journal_mutations_op_seq ON public.publication_journal_mutations USING btree (publish_operation_id, sequence_no DESC);


--
-- Name: idx_pub_journal_mutations_table_pk; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pub_journal_mutations_table_pk ON public.publication_journal_mutations USING btree (table_name, record_pk);


--
-- Name: idx_pub_storage_ops_object_state; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_pub_storage_ops_object_state ON public.publication_storage_operations USING btree (bucket, object_path, storage_state);


--
-- Name: idx_publication_operations_batch_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_publication_operations_batch_id ON public.publication_operations USING btree (batch_id, started_at DESC);


--
-- Name: idx_publication_operations_status_completed; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_publication_operations_status_completed ON public.publication_operations USING btree (status, undo_eligible, completed_at DESC);


--
-- Name: idx_regions_code; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_regions_code ON public.regions USING btree (code);


--
-- Name: idx_saved_offers_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_saved_offers_user_id ON public.saved_offers USING btree (user_id);


--
-- Name: idx_shopping_list_items_list_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_shopping_list_items_list_id ON public.shopping_list_items USING btree (shopping_list_id);


--
-- Name: idx_shopping_list_items_unique_offer; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_shopping_list_items_unique_offer ON public.shopping_list_items USING btree (shopping_list_id, offer_id) WHERE (offer_id IS NOT NULL);


--
-- Name: idx_shopping_lists_user_default; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_shopping_lists_user_default ON public.shopping_lists USING btree (user_id) WHERE (is_default = true);


--
-- Name: idx_shopping_lists_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_shopping_lists_user_id ON public.shopping_lists USING btree (user_id);


--
-- Name: idx_supermarkets_code; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_supermarkets_code ON public.supermarkets USING btree (code);


--
-- Name: idx_watched_items_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_watched_items_user_id ON public.watched_items USING btree (user_id);


--
-- Name: unique_supermarket_city_region; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX unique_supermarket_city_region ON public.supermarket_regions USING btree (supermarket_id, COALESCE(city_id, 'NONE'::text), COALESCE(region_id, 'NONE'::text));


--
-- Name: uq_brand_aliases_normalized_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_brand_aliases_normalized_key ON public.brand_aliases USING btree (normalized_alias_key);


--
-- Name: uq_brands_normalized_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_brands_normalized_key ON public.brands USING btree (normalized_key) WHERE (normalized_key IS NOT NULL);


--
-- Name: uq_offer_display_images_active; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_offer_display_images_active ON public.offer_display_images USING btree (offer_id) WHERE (approval_status = 'approved'::text);


--
-- Name: uq_offer_display_images_one_approved_per_offer; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_offer_display_images_one_approved_per_offer ON public.offer_display_images USING btree (offer_id) WHERE (approval_status = 'approved'::text);


--
-- Name: uq_product_aliases_product_norm; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_product_aliases_product_norm ON public.product_aliases USING btree (product_id, public.normalize_alias_key(alias_text)) WHERE (public.normalize_alias_key(alias_text) IS NOT NULL);


--
-- Name: uq_product_images_active_primary; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_product_images_active_primary ON public.product_images USING btree (product_id) WHERE ((role = 'primary'::text) AND (approval_status = 'approved'::text));


--
-- Name: issue_reports trg_enforce_issue_report_user_id; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_enforce_issue_report_user_id BEFORE INSERT ON public.issue_reports FOR EACH ROW EXECUTE FUNCTION public.enforce_issue_report_user_id();


--
-- Name: offer_sources trg_offer_sources_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_offer_sources_updated_at BEFORE UPDATE ON public.offer_sources FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: categories trg_prevent_category_cycle; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_prevent_category_cycle BEFORE INSERT OR UPDATE OF parent_id ON public.categories FOR EACH ROW EXECUTE FUNCTION public.fn_prevent_category_cycle();


--
-- Name: products trg_prevent_product_id_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_prevent_product_id_update BEFORE UPDATE OF id ON public.products FOR EACH ROW EXECUTE FUNCTION public.fn_prevent_product_id_update();


--
-- Name: profiles trg_prevent_profile_privilege_escalation; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_prevent_profile_privilege_escalation BEFORE UPDATE ON public.profiles FOR EACH ROW EXECUTE FUNCTION public.prevent_profile_privilege_escalation();


--
-- Name: product_images trg_protect_product_approved_primary_image; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_protect_product_approved_primary_image BEFORE DELETE OR UPDATE OF product_id, approval_status ON public.product_images FOR EACH ROW EXECUTE FUNCTION public.fn_protect_product_approved_primary_image();


--
-- Name: products trg_recalculate_linked_offers_on_product_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_recalculate_linked_offers_on_product_update AFTER UPDATE OF each_size_value, each_size_unit, inner_pack_count, sale_unit_type ON public.products FOR EACH ROW EXECUTE FUNCTION public.fn_propagate_product_packaging_to_offers();


--
-- Name: offer_sources trg_revalidate_children_on_offer_source_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_revalidate_children_on_offer_source_update AFTER UPDATE OF supermarket_id, offer_start_date, offer_end_date, location_scope, city_id, region_id ON public.offer_sources FOR EACH ROW EXECUTE FUNCTION public.fn_revalidate_children_on_offer_source_update();


--
-- Name: offer_sources trg_sync_offer_sources_fields; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_sync_offer_sources_fields BEFORE INSERT OR UPDATE ON public.offer_sources FOR EACH ROW EXECUTE FUNCTION public.fn_sync_offer_sources_geo();


--
-- Name: supermarket_regions trg_sync_supermarket_region_from_city; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_sync_supermarket_region_from_city BEFORE INSERT OR UPDATE ON public.supermarket_regions FOR EACH ROW EXECUTE FUNCTION public.fn_sync_supermarket_region_from_city();


--
-- Name: offers trg_validate_offer_parent_inheritance; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_validate_offer_parent_inheritance BEFORE INSERT OR UPDATE ON public.offers FOR EACH ROW EXECUTE FUNCTION public.fn_validate_offer_parent_inheritance();


--
-- Name: products trg_validate_product_primary_image; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_validate_product_primary_image BEFORE INSERT OR UPDATE OF approved_primary_image_id ON public.products FOR EACH ROW EXECUTE FUNCTION public.fn_validate_product_primary_image();


--
-- Name: offer_revision_snapshots trg_wifran_journal_offer_revision_snapshots; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_wifran_journal_offer_revision_snapshots AFTER INSERT OR DELETE OR UPDATE ON public.offer_revision_snapshots FOR EACH ROW EXECUTE FUNCTION public.capture_indirect_publication_mutation();


--
-- Name: offer_status_history trg_wifran_journal_offer_status_history; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_wifran_journal_offer_status_history AFTER INSERT OR DELETE OR UPDATE ON public.offer_status_history FOR EACH ROW EXECUTE FUNCTION public.capture_indirect_publication_mutation();


--
-- Name: brands update_brands_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_brands_updated_at BEFORE UPDATE ON public.brands FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: categories update_categories_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_categories_updated_at BEFORE UPDATE ON public.categories FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: cities update_cities_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_cities_updated_at BEFORE UPDATE ON public.cities FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: issue_reports update_issue_reports_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_issue_reports_updated_at BEFORE UPDATE ON public.issue_reports FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: offers update_offers_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_offers_updated_at BEFORE UPDATE ON public.offers FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: products update_products_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_products_updated_at BEFORE UPDATE ON public.products FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: profiles update_profiles_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_profiles_updated_at BEFORE UPDATE ON public.profiles FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: regions update_regions_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_regions_updated_at BEFORE UPDATE ON public.regions FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: shopping_list_items update_shopping_list_items_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_shopping_list_items_updated_at BEFORE UPDATE ON public.shopping_list_items FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: shopping_lists update_shopping_lists_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_shopping_lists_updated_at BEFORE UPDATE ON public.shopping_lists FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: supermarkets update_supermarkets_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_supermarkets_updated_at BEFORE UPDATE ON public.supermarkets FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: watched_items update_watched_items_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_watched_items_updated_at BEFORE UPDATE ON public.watched_items FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: app_events app_events_city_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.app_events
    ADD CONSTRAINT app_events_city_id_fkey FOREIGN KEY (city_id) REFERENCES public.cities(id) ON DELETE SET NULL;


--
-- Name: app_events app_events_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.app_events
    ADD CONSTRAINT app_events_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE SET NULL;


--
-- Name: audit_logs audit_logs_actor_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES public.profiles(id) ON DELETE SET NULL;


--
-- Name: brand_aliases brand_aliases_brand_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.brand_aliases
    ADD CONSTRAINT brand_aliases_brand_id_fkey FOREIGN KEY (brand_id) REFERENCES public.brands(id) ON DELETE CASCADE;


--
-- Name: categories categories_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.categories
    ADD CONSTRAINT categories_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.categories(id) ON DELETE SET NULL;


--
-- Name: categories fk_categories_default_unit_type; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.categories
    ADD CONSTRAINT fk_categories_default_unit_type FOREIGN KEY (default_unit_type) REFERENCES public.units(code) ON DELETE SET NULL;


--
-- Name: cities fk_cities_region_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.cities
    ADD CONSTRAINT fk_cities_region_id FOREIGN KEY (region_id) REFERENCES public.regions(id) ON DELETE SET NULL;


--
-- Name: offers fk_offers_last_publish_op; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offers
    ADD CONSTRAINT fk_offers_last_publish_op FOREIGN KEY (last_publish_operation_id) REFERENCES public.publication_operations(publish_operation_id) ON DELETE SET NULL;


--
-- Name: products fk_products_approved_primary_image; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.products
    ADD CONSTRAINT fk_products_approved_primary_image FOREIGN KEY (approved_primary_image_id) REFERENCES public.product_images(id) ON DELETE SET NULL;


--
-- Name: products fk_products_approved_primary_image_same_product; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.products
    ADD CONSTRAINT fk_products_approved_primary_image_same_product FOREIGN KEY (approved_primary_image_id, id) REFERENCES public.product_images(id, product_id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: issue_reports issue_reports_offer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.issue_reports
    ADD CONSTRAINT issue_reports_offer_id_fkey FOREIGN KEY (offer_id) REFERENCES public.offers(id) ON DELETE CASCADE;


--
-- Name: issue_reports issue_reports_resolved_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.issue_reports
    ADD CONSTRAINT issue_reports_resolved_by_fkey FOREIGN KEY (resolved_by) REFERENCES public.profiles(id) ON DELETE SET NULL;


--
-- Name: issue_reports issue_reports_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.issue_reports
    ADD CONSTRAINT issue_reports_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE SET NULL;


--
-- Name: offer_display_images offer_display_images_offer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offer_display_images
    ADD CONSTRAINT offer_display_images_offer_id_fkey FOREIGN KEY (offer_id) REFERENCES public.offers(id) ON DELETE CASCADE;


--
-- Name: offer_revision_snapshots offer_revision_snapshots_offer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offer_revision_snapshots
    ADD CONSTRAINT offer_revision_snapshots_offer_id_fkey FOREIGN KEY (offer_id) REFERENCES public.offers(id) ON DELETE CASCADE;


--
-- Name: offer_sources offer_sources_city_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offer_sources
    ADD CONSTRAINT offer_sources_city_id_fkey FOREIGN KEY (city_id) REFERENCES public.cities(id) ON DELETE SET NULL;


--
-- Name: offer_sources offer_sources_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offer_sources
    ADD CONSTRAINT offer_sources_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.profiles(id) ON DELETE SET NULL;


--
-- Name: offer_sources offer_sources_region_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offer_sources
    ADD CONSTRAINT offer_sources_region_id_fkey FOREIGN KEY (region_id) REFERENCES public.regions(id) ON DELETE SET NULL;


--
-- Name: offer_sources offer_sources_supermarket_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offer_sources
    ADD CONSTRAINT offer_sources_supermarket_id_fkey FOREIGN KEY (supermarket_id) REFERENCES public.supermarkets(id) ON DELETE SET NULL;


--
-- Name: offer_status_history offer_status_history_changed_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offer_status_history
    ADD CONSTRAINT offer_status_history_changed_by_fkey FOREIGN KEY (changed_by) REFERENCES public.profiles(id) ON DELETE SET NULL;


--
-- Name: offer_status_history offer_status_history_offer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offer_status_history
    ADD CONSTRAINT offer_status_history_offer_id_fkey FOREIGN KEY (offer_id) REFERENCES public.offers(id) ON DELETE CASCADE;


--
-- Name: offers offers_brand_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offers
    ADD CONSTRAINT offers_brand_id_fkey FOREIGN KEY (brand_id) REFERENCES public.brands(id) ON DELETE SET NULL;


--
-- Name: offers offers_category_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offers
    ADD CONSTRAINT offers_category_id_fkey FOREIGN KEY (category_id) REFERENCES public.categories(id) ON DELETE SET NULL;


--
-- Name: offers offers_override_city_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offers
    ADD CONSTRAINT offers_override_city_id_fkey FOREIGN KEY (override_city_id) REFERENCES public.cities(id) ON DELETE SET NULL;


--
-- Name: offers offers_override_region_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offers
    ADD CONSTRAINT offers_override_region_id_fkey FOREIGN KEY (override_region_id) REFERENCES public.regions(id) ON DELETE SET NULL;


--
-- Name: offers offers_product_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offers
    ADD CONSTRAINT offers_product_id_fkey FOREIGN KEY (product_id) REFERENCES public.products(id) ON DELETE SET NULL;


--
-- Name: offers offers_source_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offers
    ADD CONSTRAINT offers_source_id_fkey FOREIGN KEY (source_id) REFERENCES public.offer_sources(id) ON DELETE SET NULL;


--
-- Name: product_aliases product_aliases_product_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.product_aliases
    ADD CONSTRAINT product_aliases_product_id_fkey FOREIGN KEY (product_id) REFERENCES public.products(id) ON DELETE CASCADE;


--
-- Name: product_images product_images_product_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.product_images
    ADD CONSTRAINT product_images_product_id_fkey FOREIGN KEY (product_id) REFERENCES public.products(id) ON DELETE CASCADE;


--
-- Name: products products_brand_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.products
    ADD CONSTRAINT products_brand_id_fkey FOREIGN KEY (brand_id) REFERENCES public.brands(id) ON DELETE SET NULL;


--
-- Name: products products_category_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.products
    ADD CONSTRAINT products_category_id_fkey FOREIGN KEY (category_id) REFERENCES public.categories(id) ON DELETE SET NULL;


--
-- Name: profiles profiles_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_id_fkey FOREIGN KEY (id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: profiles profiles_preferred_city_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_preferred_city_id_fkey FOREIGN KEY (preferred_city_id) REFERENCES public.cities(id) ON DELETE SET NULL;


--
-- Name: publication_duplicate_skips publication_duplicate_skips_publish_operation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.publication_duplicate_skips
    ADD CONSTRAINT publication_duplicate_skips_publish_operation_id_fkey FOREIGN KEY (publish_operation_id) REFERENCES public.publication_operations(publish_operation_id) ON DELETE CASCADE;


--
-- Name: publication_journal_mutations publication_journal_mutations_publish_operation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.publication_journal_mutations
    ADD CONSTRAINT publication_journal_mutations_publish_operation_id_fkey FOREIGN KEY (publish_operation_id) REFERENCES public.publication_operations(publish_operation_id) ON DELETE CASCADE;


--
-- Name: publication_storage_operations publication_storage_operations_publish_operation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.publication_storage_operations
    ADD CONSTRAINT publication_storage_operations_publish_operation_id_fkey FOREIGN KEY (publish_operation_id) REFERENCES public.publication_operations(publish_operation_id) ON DELETE CASCADE;


--
-- Name: saved_offers saved_offers_offer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.saved_offers
    ADD CONSTRAINT saved_offers_offer_id_fkey FOREIGN KEY (offer_id) REFERENCES public.offers(id) ON DELETE CASCADE;


--
-- Name: saved_offers saved_offers_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.saved_offers
    ADD CONSTRAINT saved_offers_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: shopping_list_items shopping_list_items_offer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.shopping_list_items
    ADD CONSTRAINT shopping_list_items_offer_id_fkey FOREIGN KEY (offer_id) REFERENCES public.offers(id) ON DELETE SET NULL;


--
-- Name: shopping_list_items shopping_list_items_product_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.shopping_list_items
    ADD CONSTRAINT shopping_list_items_product_id_fkey FOREIGN KEY (product_id) REFERENCES public.products(id) ON DELETE CASCADE;


--
-- Name: shopping_list_items shopping_list_items_shopping_list_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.shopping_list_items
    ADD CONSTRAINT shopping_list_items_shopping_list_id_fkey FOREIGN KEY (shopping_list_id) REFERENCES public.shopping_lists(id) ON DELETE CASCADE;


--
-- Name: shopping_lists shopping_lists_city_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.shopping_lists
    ADD CONSTRAINT shopping_lists_city_id_fkey FOREIGN KEY (city_id) REFERENCES public.cities(id) ON DELETE SET NULL;


--
-- Name: shopping_lists shopping_lists_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.shopping_lists
    ADD CONSTRAINT shopping_lists_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: supermarket_regions supermarket_regions_city_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.supermarket_regions
    ADD CONSTRAINT supermarket_regions_city_id_fkey FOREIGN KEY (city_id) REFERENCES public.cities(id) ON DELETE CASCADE;


--
-- Name: supermarket_regions supermarket_regions_region_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.supermarket_regions
    ADD CONSTRAINT supermarket_regions_region_id_fkey FOREIGN KEY (region_id) REFERENCES public.regions(id) ON DELETE CASCADE;


--
-- Name: supermarket_regions supermarket_regions_supermarket_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.supermarket_regions
    ADD CONSTRAINT supermarket_regions_supermarket_id_fkey FOREIGN KEY (supermarket_id) REFERENCES public.supermarkets(id) ON DELETE CASCADE;


--
-- Name: watched_items watched_items_brand_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.watched_items
    ADD CONSTRAINT watched_items_brand_id_fkey FOREIGN KEY (brand_id) REFERENCES public.brands(id) ON DELETE SET NULL;


--
-- Name: watched_items watched_items_category_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.watched_items
    ADD CONSTRAINT watched_items_category_id_fkey FOREIGN KEY (category_id) REFERENCES public.categories(id) ON DELETE SET NULL;


--
-- Name: watched_items watched_items_product_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.watched_items
    ADD CONSTRAINT watched_items_product_id_fkey FOREIGN KEY (product_id) REFERENCES public.products(id) ON DELETE CASCADE;


--
-- Name: watched_items watched_items_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.watched_items
    ADD CONSTRAINT watched_items_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: offer_revision_snapshots Admin and service read snapshots; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Admin and service read snapshots" ON public.offer_revision_snapshots FOR SELECT TO authenticated, service_role USING (public.is_admin());


--
-- Name: audit_logs Allow admins access to audit logs; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow admins access to audit logs" ON public.audit_logs USING (public.is_admin());


--
-- Name: issue_reports Allow admins full access to issue reports; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow admins full access to issue reports" ON public.issue_reports USING (public.is_admin());


--
-- Name: offers Allow admins manage offers; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow admins manage offers" ON public.offers USING (public.is_admin());


--
-- Name: offer_status_history Allow admins read offer history; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow admins read offer history" ON public.offer_status_history FOR SELECT USING (public.is_admin());


--
-- Name: app_events Allow admins select app events; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow admins select app events" ON public.app_events FOR SELECT USING (public.is_admin());


--
-- Name: saved_offers Allow admins select saved offers; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow admins select saved offers" ON public.saved_offers FOR SELECT USING (public.is_admin());


--
-- Name: shopping_lists Allow admins select shopping lists; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow admins select shopping lists" ON public.shopping_lists FOR SELECT USING (public.is_admin());


--
-- Name: watched_items Allow admins select watched items; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow admins select watched items" ON public.watched_items FOR SELECT USING (public.is_admin());


--
-- Name: profiles Allow admins to insert/delete profiles; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow admins to insert/delete profiles" ON public.profiles USING (public.is_admin());


--
-- Name: brands Allow admins to manage brands; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow admins to manage brands" ON public.brands USING (public.is_admin());


--
-- Name: categories Allow admins to manage categories; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow admins to manage categories" ON public.categories USING (public.is_admin());


--
-- Name: cities Allow admins to manage cities; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow admins to manage cities" ON public.cities USING (public.is_admin());


--
-- Name: offer_status_history Allow admins to manage offer history; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow admins to manage offer history" ON public.offer_status_history USING (public.is_admin());


--
-- Name: offer_sources Allow admins to manage offer_sources; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow admins to manage offer_sources" ON public.offer_sources USING (public.is_admin());


--
-- Name: product_aliases Allow admins to manage product_aliases; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow admins to manage product_aliases" ON public.product_aliases USING (public.is_admin());


--
-- Name: products Allow admins to manage products; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow admins to manage products" ON public.products USING (public.is_admin());


--
-- Name: regions Allow admins to manage regions; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow admins to manage regions" ON public.regions USING (public.is_admin());


--
-- Name: supermarket_regions Allow admins to manage supermarket_regions; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow admins to manage supermarket_regions" ON public.supermarket_regions USING (public.is_admin());


--
-- Name: supermarkets Allow admins to manage supermarkets; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow admins to manage supermarkets" ON public.supermarkets USING (public.is_admin());


--
-- Name: units Allow admins to manage units; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow admins to manage units" ON public.units USING (public.is_admin());


--
-- Name: issue_reports Allow authenticated and anon insert restricted issue reports; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated and anon insert restricted issue reports" ON public.issue_reports FOR INSERT TO authenticated, anon WITH CHECK (((status = 'open'::text) AND (admin_notes IS NULL) AND (resolved_by IS NULL) AND (resolved_at IS NULL) AND (((auth.uid() IS NULL) AND (user_id IS NULL)) OR ((auth.uid() IS NOT NULL) AND ((user_id IS NULL) OR (user_id = auth.uid()))))));


--
-- Name: app_events Allow public insert app events; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow public insert app events" ON public.app_events FOR INSERT WITH CHECK (true);


--
-- Name: offer_display_images Allow public read access to approved offer display images; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow public read access to approved offer display images" ON public.offer_display_images FOR SELECT USING ((approval_status = 'approved'::text));


--
-- Name: product_images Allow public read access to approved product images; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow public read access to approved product images" ON public.product_images FOR SELECT USING ((approval_status = 'approved'::text));


--
-- Name: brands Allow public read access to brands; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow public read access to brands" ON public.brands FOR SELECT USING (true);


--
-- Name: categories Allow public read access to categories; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow public read access to categories" ON public.categories FOR SELECT USING (true);


--
-- Name: cities Allow public read access to cities; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow public read access to cities" ON public.cities FOR SELECT USING (true);


--
-- Name: offer_sources Allow public read access to offer_sources; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow public read access to offer_sources" ON public.offer_sources FOR SELECT USING (true);


--
-- Name: product_aliases Allow public read access to product_aliases; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow public read access to product_aliases" ON public.product_aliases FOR SELECT USING (true);


--
-- Name: products Allow public read access to products; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow public read access to products" ON public.products FOR SELECT USING (true);


--
-- Name: regions Allow public read access to regions; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow public read access to regions" ON public.regions FOR SELECT USING (true);


--
-- Name: supermarket_regions Allow public read access to supermarket_regions; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow public read access to supermarket_regions" ON public.supermarket_regions FOR SELECT USING (true);


--
-- Name: supermarkets Allow public read access to supermarkets; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow public read access to supermarkets" ON public.supermarkets FOR SELECT USING (true);


--
-- Name: units Allow public read access to units; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow public read access to units" ON public.units FOR SELECT USING (true);


--
-- Name: offer_display_images Allow service_role full access to offer_display_images; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow service_role full access to offer_display_images" ON public.offer_display_images TO service_role USING (true) WITH CHECK (true);


--
-- Name: product_images Allow service_role full access to product_images; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow service_role full access to product_images" ON public.product_images TO service_role USING (true) WITH CHECK (true);


--
-- Name: profiles Allow users to edit own profile; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow users to edit own profile" ON public.profiles FOR UPDATE USING ((id = auth.uid()));


--
-- Name: saved_offers Allow users to manage own saved offers; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow users to manage own saved offers" ON public.saved_offers USING ((user_id = auth.uid())) WITH CHECK ((user_id = auth.uid()));


--
-- Name: shopping_list_items Allow users to manage own shopping list items; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow users to manage own shopping list items" ON public.shopping_list_items USING ((EXISTS ( SELECT 1
   FROM public.shopping_lists
  WHERE ((shopping_lists.id = shopping_list_items.shopping_list_id) AND (shopping_lists.user_id = auth.uid()))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.shopping_lists
  WHERE ((shopping_lists.id = shopping_list_items.shopping_list_id) AND (shopping_lists.user_id = auth.uid())))));


--
-- Name: shopping_lists Allow users to manage own shopping lists; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow users to manage own shopping lists" ON public.shopping_lists USING ((user_id = auth.uid())) WITH CHECK ((user_id = auth.uid()));


--
-- Name: watched_items Allow users to manage own watched items; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow users to manage own watched items" ON public.watched_items USING ((user_id = auth.uid())) WITH CHECK ((user_id = auth.uid()));


--
-- Name: issue_reports Allow users to view own issue reports; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow users to view own issue reports" ON public.issue_reports FOR SELECT USING ((user_id = auth.uid()));


--
-- Name: profiles Allow users to view own profile; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow users to view own profile" ON public.profiles FOR SELECT USING (((id = auth.uid()) OR public.is_admin()));


--
-- Name: _applied_migrations; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public._applied_migrations ENABLE ROW LEVEL SECURITY;

--
-- Name: app_events; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.app_events ENABLE ROW LEVEL SECURITY;

--
-- Name: audit_logs; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;

--
-- Name: brand_aliases; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.brand_aliases ENABLE ROW LEVEL SECURITY;

--
-- Name: brands; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.brands ENABLE ROW LEVEL SECURITY;

--
-- Name: categories; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;

--
-- Name: cities; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.cities ENABLE ROW LEVEL SECURITY;

--
-- Name: issue_reports; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.issue_reports ENABLE ROW LEVEL SECURITY;

--
-- Name: legacy_id_crosswalk; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.legacy_id_crosswalk ENABLE ROW LEVEL SECURITY;

--
-- Name: migration_applied_repairs; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.migration_applied_repairs ENABLE ROW LEVEL SECURITY;

--
-- Name: offer_display_images; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.offer_display_images ENABLE ROW LEVEL SECURITY;

--
-- Name: offer_revision_snapshots; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.offer_revision_snapshots ENABLE ROW LEVEL SECURITY;

--
-- Name: offer_sources; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.offer_sources ENABLE ROW LEVEL SECURITY;

--
-- Name: offer_status_history; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.offer_status_history ENABLE ROW LEVEL SECURITY;

--
-- Name: offers; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.offers ENABLE ROW LEVEL SECURITY;

--
-- Name: product_aliases; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.product_aliases ENABLE ROW LEVEL SECURITY;

--
-- Name: product_images; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.product_images ENABLE ROW LEVEL SECURITY;

--
-- Name: products; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;

--
-- Name: profiles; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

--
-- Name: publication_duplicate_skips; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.publication_duplicate_skips ENABLE ROW LEVEL SECURITY;

--
-- Name: publication_journal_mutations; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.publication_journal_mutations ENABLE ROW LEVEL SECURITY;

--
-- Name: publication_operations; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.publication_operations ENABLE ROW LEVEL SECURITY;

--
-- Name: publication_storage_operations; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.publication_storage_operations ENABLE ROW LEVEL SECURITY;

--
-- Name: regions; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.regions ENABLE ROW LEVEL SECURITY;

--
-- Name: saved_offers; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.saved_offers ENABLE ROW LEVEL SECURITY;

--
-- Name: shopping_list_items; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.shopping_list_items ENABLE ROW LEVEL SECURITY;

--
-- Name: shopping_lists; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.shopping_lists ENABLE ROW LEVEL SECURITY;

--
-- Name: supermarket_regions; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.supermarket_regions ENABLE ROW LEVEL SECURITY;

--
-- Name: supermarkets; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.supermarkets ENABLE ROW LEVEL SECURITY;

--
-- Name: units; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.units ENABLE ROW LEVEL SECURITY;

--
-- Name: watched_items; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.watched_items ENABLE ROW LEVEL SECURITY;

--
-- Name: SCHEMA public; Type: ACL; Schema: -; Owner: -
--

GRANT USAGE ON SCHEMA public TO postgres;
GRANT USAGE ON SCHEMA public TO anon;
GRANT USAGE ON SCHEMA public TO authenticated;
GRANT USAGE ON SCHEMA public TO service_role;


--
-- Name: FUNCTION approve_product_alias_atomic(p_proposal_id uuid, p_operator_id text, p_decision text, p_reason text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.approve_product_alias_atomic(p_proposal_id uuid, p_operator_id text, p_decision text, p_reason text) TO service_role;


--
-- Name: FUNCTION capture_indirect_publication_mutation(); Type: ACL; Schema: public; Owner: -
--

REVOKE ALL ON FUNCTION public.capture_indirect_publication_mutation() FROM PUBLIC;
GRANT ALL ON FUNCTION public.capture_indirect_publication_mutation() TO service_role;


--
-- Name: FUNCTION check_wifran_schema_readiness(); Type: ACL; Schema: public; Owner: -
--

REVOKE ALL ON FUNCTION public.check_wifran_schema_readiness() FROM PUBLIC;
GRANT ALL ON FUNCTION public.check_wifran_schema_readiness() TO service_role;


--
-- Name: FUNCTION compute_authoritative_offer_unit_pricing(p_offer_price numeric, p_price_basis text, p_sale_unit_type text, p_inner_pack_count integer, p_each_size_value numeric, p_each_size_unit text, p_total_content_value numeric, p_total_content_unit text, p_is_indivisible_sale_unit boolean, p_assortment_status text, p_retailer_checkout_multibuy_qty integer, p_factory_bonus_paid_qty integer, p_factory_bonus_free_qty integer); Type: ACL; Schema: public; Owner: -
--

REVOKE ALL ON FUNCTION public.compute_authoritative_offer_unit_pricing(p_offer_price numeric, p_price_basis text, p_sale_unit_type text, p_inner_pack_count integer, p_each_size_value numeric, p_each_size_unit text, p_total_content_value numeric, p_total_content_unit text, p_is_indivisible_sale_unit boolean, p_assortment_status text, p_retailer_checkout_multibuy_qty integer, p_factory_bonus_paid_qty integer, p_factory_bonus_free_qty integer) FROM PUBLIC;
GRANT ALL ON FUNCTION public.compute_authoritative_offer_unit_pricing(p_offer_price numeric, p_price_basis text, p_sale_unit_type text, p_inner_pack_count integer, p_each_size_value numeric, p_each_size_unit text, p_total_content_value numeric, p_total_content_unit text, p_is_indivisible_sale_unit boolean, p_assortment_status text, p_retailer_checkout_multibuy_qty integer, p_factory_bonus_paid_qty integer, p_factory_bonus_free_qty integer) TO service_role;
GRANT ALL ON FUNCTION public.compute_authoritative_offer_unit_pricing(p_offer_price numeric, p_price_basis text, p_sale_unit_type text, p_inner_pack_count integer, p_each_size_value numeric, p_each_size_unit text, p_total_content_value numeric, p_total_content_unit text, p_is_indivisible_sale_unit boolean, p_assortment_status text, p_retailer_checkout_multibuy_qty integer, p_factory_bonus_paid_qty integer, p_factory_bonus_free_qty integer) TO anon;
GRANT ALL ON FUNCTION public.compute_authoritative_offer_unit_pricing(p_offer_price numeric, p_price_basis text, p_sale_unit_type text, p_inner_pack_count integer, p_each_size_value numeric, p_each_size_unit text, p_total_content_value numeric, p_total_content_unit text, p_is_indivisible_sale_unit boolean, p_assortment_status text, p_retailer_checkout_multibuy_qty integer, p_factory_bonus_paid_qty integer, p_factory_bonus_free_qty integer) TO authenticated;


--
-- Name: FUNCTION enforce_issue_report_user_id(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.enforce_issue_report_user_id() TO anon;
GRANT ALL ON FUNCTION public.enforce_issue_report_user_id() TO authenticated;
GRANT ALL ON FUNCTION public.enforce_issue_report_user_id() TO service_role;


--
-- Name: FUNCTION fn_prevent_category_cycle(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.fn_prevent_category_cycle() TO service_role;


--
-- Name: FUNCTION fn_prevent_product_id_update(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.fn_prevent_product_id_update() TO service_role;


--
-- Name: FUNCTION fn_propagate_product_packaging_to_offers(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.fn_propagate_product_packaging_to_offers() TO service_role;


--
-- Name: FUNCTION fn_protect_product_approved_primary_image(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.fn_protect_product_approved_primary_image() TO service_role;


--
-- Name: FUNCTION fn_revalidate_children_on_offer_source_update(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.fn_revalidate_children_on_offer_source_update() TO service_role;


--
-- Name: FUNCTION fn_sync_offer_sources_geo(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.fn_sync_offer_sources_geo() TO service_role;


--
-- Name: FUNCTION fn_sync_supermarket_region_from_city(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.fn_sync_supermarket_region_from_city() TO service_role;


--
-- Name: FUNCTION fn_validate_offer_parent_inheritance(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.fn_validate_offer_parent_inheritance() TO service_role;


--
-- Name: FUNCTION fn_validate_product_primary_image(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.fn_validate_product_primary_image() TO service_role;


--
-- Name: FUNCTION normalize_measurement_unit_code(p_raw text); Type: ACL; Schema: public; Owner: -
--

REVOKE ALL ON FUNCTION public.normalize_measurement_unit_code(p_raw text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.normalize_measurement_unit_code(p_raw text) TO service_role;
GRANT ALL ON FUNCTION public.normalize_measurement_unit_code(p_raw text) TO anon;
GRANT ALL ON FUNCTION public.normalize_measurement_unit_code(p_raw text) TO authenticated;


--
-- Name: TABLE brands; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,MAINTAIN ON TABLE public.brands TO anon;
GRANT SELECT,MAINTAIN ON TABLE public.brands TO authenticated;
GRANT ALL ON TABLE public.brands TO service_role;


--
-- Name: TABLE categories; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,MAINTAIN ON TABLE public.categories TO anon;
GRANT SELECT,MAINTAIN ON TABLE public.categories TO authenticated;
GRANT ALL ON TABLE public.categories TO service_role;


--
-- Name: TABLE cities; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,MAINTAIN ON TABLE public.cities TO anon;
GRANT SELECT,MAINTAIN ON TABLE public.cities TO authenticated;
GRANT ALL ON TABLE public.cities TO service_role;


--
-- Name: TABLE offer_display_images; Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON TABLE public.offer_display_images TO service_role;
GRANT SELECT ON TABLE public.offer_display_images TO anon;
GRANT SELECT ON TABLE public.offer_display_images TO authenticated;


--
-- Name: TABLE offer_sources; Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON TABLE public.offer_sources TO service_role;
GRANT SELECT ON TABLE public.offer_sources TO anon;
GRANT SELECT ON TABLE public.offer_sources TO authenticated;


--
-- Name: TABLE offers; Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON TABLE public.offers TO service_role;


--
-- Name: TABLE product_images; Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON TABLE public.product_images TO service_role;
GRANT SELECT ON TABLE public.product_images TO anon;
GRANT SELECT ON TABLE public.product_images TO authenticated;


--
-- Name: TABLE products; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,MAINTAIN ON TABLE public.products TO anon;
GRANT SELECT,MAINTAIN ON TABLE public.products TO authenticated;
GRANT ALL ON TABLE public.products TO service_role;


--
-- Name: TABLE regions; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,MAINTAIN ON TABLE public.regions TO anon;
GRANT SELECT,MAINTAIN ON TABLE public.regions TO authenticated;
GRANT ALL ON TABLE public.regions TO service_role;


--
-- Name: TABLE supermarkets; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,MAINTAIN ON TABLE public.supermarkets TO anon;
GRANT SELECT,MAINTAIN ON TABLE public.supermarkets TO authenticated;
GRANT ALL ON TABLE public.supermarkets TO service_role;


--
-- Name: TABLE v_consumer_offers; Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON TABLE public.v_consumer_offers TO service_role;
GRANT SELECT ON TABLE public.v_consumer_offers TO anon;
GRANT SELECT ON TABLE public.v_consumer_offers TO authenticated;


--
-- Name: FUNCTION get_consumer_offers_for_shopping_date(p_shopping_date date, p_city_id text, p_region_id text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.get_consumer_offers_for_shopping_date(p_shopping_date date, p_city_id text, p_region_id text) TO service_role;
GRANT ALL ON FUNCTION public.get_consumer_offers_for_shopping_date(p_shopping_date date, p_city_id text, p_region_id text) TO anon;
GRANT ALL ON FUNCTION public.get_consumer_offers_for_shopping_date(p_shopping_date date, p_city_id text, p_region_id text) TO authenticated;


--
-- Name: FUNCTION get_offer_revision_history_summary(p_source_offer_id text); Type: ACL; Schema: public; Owner: -
--

REVOKE ALL ON FUNCTION public.get_offer_revision_history_summary(p_source_offer_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.get_offer_revision_history_summary(p_source_offer_id text) TO service_role;


--
-- Name: FUNCTION is_admin(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.is_admin() TO anon;
GRANT ALL ON FUNCTION public.is_admin() TO authenticated;
GRANT ALL ON FUNCTION public.is_admin() TO service_role;


--
-- Name: FUNCTION normalize_alias_key(p_text text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.normalize_alias_key(p_text text) TO service_role;
GRANT ALL ON FUNCTION public.normalize_alias_key(p_text text) TO anon;
GRANT ALL ON FUNCTION public.normalize_alias_key(p_text text) TO authenticated;


--
-- Name: FUNCTION prevent_profile_privilege_escalation(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.prevent_profile_privilege_escalation() TO anon;
GRANT ALL ON FUNCTION public.prevent_profile_privilege_escalation() TO authenticated;
GRANT ALL ON FUNCTION public.prevent_profile_privilege_escalation() TO service_role;


--
-- Name: FUNCTION rls_auto_enable(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.rls_auto_enable() TO anon;
GRANT ALL ON FUNCTION public.rls_auto_enable() TO authenticated;
GRANT ALL ON FUNCTION public.rls_auto_enable() TO service_role;


--
-- Name: FUNCTION update_updated_at_column(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.update_updated_at_column() TO anon;
GRANT ALL ON FUNCTION public.update_updated_at_column() TO authenticated;
GRANT ALL ON FUNCTION public.update_updated_at_column() TO service_role;


--
-- Name: TABLE _applied_migrations; Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON TABLE public._applied_migrations TO service_role;


--
-- Name: TABLE app_events; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,REFERENCES,TRIGGER,MAINTAIN ON TABLE public.app_events TO anon;
GRANT SELECT,INSERT,REFERENCES,TRIGGER,MAINTAIN ON TABLE public.app_events TO authenticated;
GRANT ALL ON TABLE public.app_events TO service_role;


--
-- Name: TABLE audit_logs; Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON TABLE public.audit_logs TO service_role;


--
-- Name: TABLE brand_aliases; Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON TABLE public.brand_aliases TO service_role;
GRANT SELECT ON TABLE public.brand_aliases TO anon;
GRANT SELECT ON TABLE public.brand_aliases TO authenticated;


--
-- Name: TABLE issue_reports; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,REFERENCES,TRIGGER,MAINTAIN ON TABLE public.issue_reports TO anon;
GRANT SELECT,INSERT,REFERENCES,TRIGGER,MAINTAIN ON TABLE public.issue_reports TO authenticated;
GRANT ALL ON TABLE public.issue_reports TO service_role;


--
-- Name: COLUMN issue_reports.offer_id; Type: ACL; Schema: public; Owner: -
--

GRANT INSERT(offer_id) ON TABLE public.issue_reports TO anon;
GRANT INSERT(offer_id) ON TABLE public.issue_reports TO authenticated;


--
-- Name: COLUMN issue_reports.user_id; Type: ACL; Schema: public; Owner: -
--

GRANT INSERT(user_id) ON TABLE public.issue_reports TO anon;
GRANT INSERT(user_id) ON TABLE public.issue_reports TO authenticated;


--
-- Name: COLUMN issue_reports.issue_type; Type: ACL; Schema: public; Owner: -
--

GRANT INSERT(issue_type) ON TABLE public.issue_reports TO anon;
GRANT INSERT(issue_type) ON TABLE public.issue_reports TO authenticated;


--
-- Name: COLUMN issue_reports.comment; Type: ACL; Schema: public; Owner: -
--

GRANT INSERT(comment) ON TABLE public.issue_reports TO anon;
GRANT INSERT(comment) ON TABLE public.issue_reports TO authenticated;


--
-- Name: COLUMN issue_reports.reporter_email; Type: ACL; Schema: public; Owner: -
--

GRANT INSERT(reporter_email) ON TABLE public.issue_reports TO anon;
GRANT INSERT(reporter_email) ON TABLE public.issue_reports TO authenticated;


--
-- Name: TABLE legacy_id_crosswalk; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,MAINTAIN ON TABLE public.legacy_id_crosswalk TO anon;
GRANT SELECT,MAINTAIN ON TABLE public.legacy_id_crosswalk TO authenticated;
GRANT ALL ON TABLE public.legacy_id_crosswalk TO service_role;


--
-- Name: TABLE migration_applied_repairs; Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON TABLE public.migration_applied_repairs TO service_role;


--
-- Name: TABLE offer_revision_snapshots; Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON TABLE public.offer_revision_snapshots TO service_role;


--
-- Name: TABLE offer_status_history; Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON TABLE public.offer_status_history TO service_role;


--
-- Name: TABLE product_aliases; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,MAINTAIN ON TABLE public.product_aliases TO anon;
GRANT SELECT,MAINTAIN ON TABLE public.product_aliases TO authenticated;
GRANT ALL ON TABLE public.product_aliases TO service_role;


--
-- Name: SEQUENCE products_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON SEQUENCE public.products_id_seq TO service_role;


--
-- Name: TABLE profiles; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,REFERENCES,TRIGGER,MAINTAIN ON TABLE public.profiles TO anon;
GRANT SELECT,INSERT,REFERENCES,DELETE,TRIGGER,MAINTAIN,UPDATE ON TABLE public.profiles TO authenticated;
GRANT ALL ON TABLE public.profiles TO service_role;


--
-- Name: COLUMN profiles.display_name; Type: ACL; Schema: public; Owner: -
--

GRANT UPDATE(display_name) ON TABLE public.profiles TO authenticated;


--
-- Name: COLUMN profiles.preferred_language; Type: ACL; Schema: public; Owner: -
--

GRANT UPDATE(preferred_language) ON TABLE public.profiles TO authenticated;


--
-- Name: COLUMN profiles.preferred_city_id; Type: ACL; Schema: public; Owner: -
--

GRANT UPDATE(preferred_city_id) ON TABLE public.profiles TO authenticated;


--
-- Name: COLUMN profiles.updated_at; Type: ACL; Schema: public; Owner: -
--

GRANT UPDATE(updated_at) ON TABLE public.profiles TO authenticated;


--
-- Name: TABLE publication_duplicate_skips; Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON TABLE public.publication_duplicate_skips TO service_role;


--
-- Name: TABLE publication_journal_mutations; Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON TABLE public.publication_journal_mutations TO service_role;


--
-- Name: TABLE publication_operations; Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON TABLE public.publication_operations TO service_role;


--
-- Name: TABLE publication_storage_operations; Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON TABLE public.publication_storage_operations TO service_role;


--
-- Name: TABLE saved_offers; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,REFERENCES,TRIGGER,MAINTAIN ON TABLE public.saved_offers TO anon;
GRANT SELECT,INSERT,REFERENCES,DELETE,TRIGGER,MAINTAIN,UPDATE ON TABLE public.saved_offers TO authenticated;
GRANT ALL ON TABLE public.saved_offers TO service_role;


--
-- Name: TABLE shopping_list_items; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,REFERENCES,TRIGGER,MAINTAIN ON TABLE public.shopping_list_items TO anon;
GRANT SELECT,INSERT,REFERENCES,DELETE,TRIGGER,MAINTAIN,UPDATE ON TABLE public.shopping_list_items TO authenticated;
GRANT ALL ON TABLE public.shopping_list_items TO service_role;


--
-- Name: TABLE shopping_lists; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,REFERENCES,TRIGGER,MAINTAIN ON TABLE public.shopping_lists TO anon;
GRANT SELECT,INSERT,REFERENCES,DELETE,TRIGGER,MAINTAIN,UPDATE ON TABLE public.shopping_lists TO authenticated;
GRANT ALL ON TABLE public.shopping_lists TO service_role;


--
-- Name: TABLE supermarket_regions; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,MAINTAIN ON TABLE public.supermarket_regions TO anon;
GRANT SELECT,MAINTAIN ON TABLE public.supermarket_regions TO authenticated;
GRANT ALL ON TABLE public.supermarket_regions TO service_role;


--
-- Name: TABLE units; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,MAINTAIN ON TABLE public.units TO anon;
GRANT SELECT,MAINTAIN ON TABLE public.units TO authenticated;
GRANT ALL ON TABLE public.units TO service_role;


--
-- Name: TABLE watched_items; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,REFERENCES,TRIGGER,MAINTAIN ON TABLE public.watched_items TO anon;
GRANT SELECT,INSERT,REFERENCES,DELETE,TRIGGER,MAINTAIN,UPDATE ON TABLE public.watched_items TO authenticated;
GRANT ALL ON TABLE public.watched_items TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR SEQUENCES; Type: DEFAULT ACL; Schema: public; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO postgres;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR SEQUENCES; Type: DEFAULT ACL; Schema: public; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON SEQUENCES TO postgres;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON SEQUENCES TO anon;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON SEQUENCES TO authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON SEQUENCES TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: public; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON FUNCTIONS TO postgres;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON FUNCTIONS TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: public; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON FUNCTIONS TO postgres;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON FUNCTIONS TO authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON FUNCTIONS TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: public; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES TO postgres;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES TO service_role;


--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: public; Owner: -
--

ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON TABLES TO postgres;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON TABLES TO anon;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON TABLES TO authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON TABLES TO service_role;


--
-- PostgreSQL database dump complete
--

\unrestrict M3RwBHTCJpr2eXoOHtdMd6ZXzh3ofv7eJcjtVM701VG4zkuWDzu4gxre19hROCM

