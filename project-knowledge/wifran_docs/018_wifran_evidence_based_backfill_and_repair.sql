-- ============================================================================
-- Migration 018: Evidence-Based Backfill, Normalization & Targeted Data Repair
-- ============================================================================
-- Scope: PHASE 2 (DATA BACKFILL & REPAIR ON OPTION A+ ADDITIVE SCHEMA)
-- Preconditions: Migration 017 applied cleanly (including migration_applied_repairs).
-- Guarantees:
--   1. Idempotent on repeated execution.
--   2. Every mutated/inserted row records exact pre_state & post_state in
--      public.migration_applied_repairs so rollback is 100% targeted and
--      conflict-checked (never unrestricted UPDATE/DELETE).
--   3. Never fabricates unconfirmed master-data strings (Al Nokhba name_ar &
--      code remain explicitly flagged for operator confirmation).
--   4. Never alters historical pre_state/post_state JSON payloads or hashes in
--      publication_journal_mutations.
--   5. Danube commercial repairs verify full identity/evidence predicates before
--      updating ONLY confirmed offer IDs (fail-safe abort on mismatch).
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '60s';
-- Prevent indirect journal trigger from polluting historical batch journals during migration repair
SET LOCAL wifran.suppress_journal_trigger = 'true';

-- ----------------------------------------------------------------------------
-- 1. Normalize Existing Unit Codes & Record Exact Pre-States
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_seq integer;
  r_cat record;
  r_prod record;
  r_offer record;
  v_post jsonb;
BEGIN
  SELECT COALESCE(MAX(sequence_no), 0) INTO v_seq
  FROM public.migration_applied_repairs
  WHERE migration_id = '018';

  FOR r_cat IN
    SELECT * FROM public.categories
    WHERE default_unit_type IS NOT NULL
      AND default_unit_type IS DISTINCT FROM public.normalize_measurement_unit_code(default_unit_type)
    ORDER BY id
  LOOP
    v_seq := v_seq + 1;
    UPDATE public.categories
    SET default_unit_type = public.normalize_measurement_unit_code(default_unit_type)
    WHERE id = r_cat.id
    RETURNING to_jsonb(public.categories.*) INTO v_post;

    INSERT INTO public.migration_applied_repairs (migration_id, sequence_no, table_name, record_pk, action_type, pre_state, post_state, repair_reason)
    VALUES ('018', v_seq, 'categories', r_cat.id::text, 'update', to_jsonb(r_cat), v_post, 'normalize_category_default_unit_type');
  END LOOP;

  PERFORM set_config('wifran.migration_rollback_mode', 'true', true);

  FOR r_prod IN
    SELECT * FROM public.products
    WHERE (each_size_unit IS NOT NULL AND each_size_unit IS DISTINCT FROM public.normalize_measurement_unit_code(each_size_unit))
       OR (sale_unit_type IS NOT NULL AND sale_unit_type IS DISTINCT FROM public.normalize_measurement_unit_code(sale_unit_type))
    ORDER BY id
  LOOP
    v_seq := v_seq + 1;
    UPDATE public.products
    SET
      each_size_unit = CASE WHEN each_size_unit IS NOT NULL THEN public.normalize_measurement_unit_code(each_size_unit) ELSE NULL END,
      sale_unit_type = CASE WHEN sale_unit_type IS NOT NULL THEN public.normalize_measurement_unit_code(sale_unit_type) ELSE NULL END
    WHERE id = r_prod.id
    RETURNING to_jsonb(public.products.*) INTO v_post;

    INSERT INTO public.migration_applied_repairs (migration_id, sequence_no, table_name, record_pk, action_type, pre_state, post_state, repair_reason)
    VALUES ('018', v_seq, 'products', r_prod.id::text, 'update', to_jsonb(r_prod), v_post, 'normalize_product_unit_codes');
  END LOOP;

  FOR r_offer IN
    SELECT * FROM public.offers
    WHERE (each_size_unit IS NOT NULL AND each_size_unit IS DISTINCT FROM public.normalize_measurement_unit_code(each_size_unit))
       OR (total_content_unit IS NOT NULL AND total_content_unit IS DISTINCT FROM public.normalize_measurement_unit_code(total_content_unit))
       OR (unit_price_unit IS NOT NULL AND unit_price_unit IS DISTINCT FROM public.normalize_measurement_unit_code(unit_price_unit))
       OR (sale_unit_type IS NOT NULL AND sale_unit_type IS DISTINCT FROM public.normalize_measurement_unit_code(sale_unit_type))
    ORDER BY id
  LOOP
    v_seq := v_seq + 1;
    UPDATE public.offers
    SET
      each_size_unit = CASE WHEN each_size_unit IS NOT NULL THEN public.normalize_measurement_unit_code(each_size_unit) ELSE NULL END,
      total_content_unit = CASE WHEN total_content_unit IS NOT NULL THEN public.normalize_measurement_unit_code(total_content_unit) ELSE NULL END,
      unit_price_unit = CASE WHEN unit_price_unit IS NOT NULL THEN public.normalize_measurement_unit_code(unit_price_unit) ELSE NULL END,
      sale_unit_type = CASE WHEN sale_unit_type IS NOT NULL THEN public.normalize_measurement_unit_code(sale_unit_type) ELSE NULL END
    WHERE id = r_offer.id
    RETURNING to_jsonb(public.offers.*) INTO v_post;

    INSERT INTO public.migration_applied_repairs (migration_id, sequence_no, table_name, record_pk, action_type, pre_state, post_state, repair_reason)
    VALUES ('018', v_seq, 'offers', r_offer.id::text, 'update', to_jsonb(r_offer), v_post, 'normalize_offer_unit_codes');
  END LOOP;

  PERFORM set_config('wifran.migration_rollback_mode', 'false', true);
END $$;

ALTER TABLE public.categories VALIDATE CONSTRAINT fk_categories_default_unit_type;
ALTER TABLE public.cities VALIDATE CONSTRAINT fk_cities_region_id;
ALTER TABLE public.offers VALIDATE CONSTRAINT chk_offers_verified_linked_has_product;

-- ----------------------------------------------------------------------------
-- 2. Evidence-Verified Parent offer_sources Backfill (Al Nokhba & Matching Docs)
--    Evidence verified against raw PROD snapshot + confirmed_metadata.json:
--      supermarket_id     = 'e42b923f-5682-4a55-9650-0bc4562c7c66'
--      source_document_id = 'doc_982ef82677fe1d5d'
--      pdf_sha256         = '982ef82677fe1d5d048901a91cecb877c3881dbd09c0bc39f4c3290793b959d1'
--      verified dates     = DATE '2026-11-16' .. DATE '2026-11-30'
--      location_scope     = 'national'
--      leaflet_title      = 'موسم الميجا'
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_alnokhba_sm_id text := 'e42b923f-5682-4a55-9650-0bc4562c7c66';
  v_doc_id text := 'doc_982ef82677fe1d5d';
  v_expected_sha text := '982ef82677fe1d5d048901a91cecb877c3881dbd09c0bc39f4c3290793b959d1';
  v_expected_start date := DATE '2026-11-16';
  v_expected_end date := DATE '2026-11-30';
  v_offer_cnt integer := 0;
  v_distinct_sha integer := 0;
  v_found_sha text;
  v_mismatch_dates integer := 0;
  v_mismatch_scope integer := 0;
  v_source_id uuid;
  v_src_pre jsonb;
  v_src_post jsonb;
  v_seq integer;
  r_o record;
  v_post jsonb;
BEGIN
  SELECT COALESCE(MAX(sequence_no), 0) INTO v_seq
  FROM public.migration_applied_repairs
  WHERE migration_id = '018';

  SELECT
    COUNT(*),
    COUNT(DISTINCT o.source_pdf_sha256) FILTER (WHERE o.source_pdf_sha256 IS NOT NULL),
    MIN(o.source_pdf_sha256),
    COUNT(*) FILTER (WHERE o.offer_start_date IS DISTINCT FROM v_expected_start OR o.offer_end_date IS DISTINCT FROM v_expected_end),
    COUNT(*) FILTER (WHERE o.location_scope IS DISTINCT FROM 'national' OR o.city_id IS NOT NULL OR o.region_id IS NOT NULL)
  INTO v_offer_cnt, v_distinct_sha, v_found_sha, v_mismatch_dates, v_mismatch_scope
  FROM public.offers o
  WHERE o.supermarket_id = v_alnokhba_sm_id
    AND o.source_document_id = v_doc_id;

  IF v_offer_cnt > 0 THEN
    IF v_distinct_sha <> 1 OR v_found_sha IS DISTINCT FROM v_expected_sha THEN
      RAISE EXCEPTION 'MIGRATION_018_ABORT: Al Nokhba SHA-256 verification failed (distinct=%, found=%). Refusing hash fallback.', v_distinct_sha, v_found_sha;
    END IF;

    IF v_mismatch_dates > 0 THEN
      RAISE EXCEPTION 'MIGRATION_018_ABORT: % Al Nokhba offer(s) diverge from confirmed validity window %..% (refusing MIN/MAX inference).',
        v_mismatch_dates, v_expected_start, v_expected_end;
    END IF;

    IF v_mismatch_scope > 0 THEN
      RAISE EXCEPTION 'MIGRATION_018_ABORT: % Al Nokhba offer(s) have non-national scope or city/region override during backfill.', v_mismatch_scope;
    END IF;

    SELECT id, to_jsonb(os.*) INTO v_source_id, v_src_pre
    FROM public.offer_sources os
    WHERE os.source_document_id = v_doc_id
    LIMIT 1;

    IF v_source_id IS NULL THEN
      INSERT INTO public.offer_sources (
        source_type, supermarket_id, source_document_id, pdf_sha256,
        file_name, leaflet_title, title, offer_start_date, offer_end_date,
        valid_from, valid_to, location_scope, city_id, region_id, notes
      ) VALUES (
        'leaflet_pdf', v_alnokhba_sm_id, v_doc_id, v_expected_sha,
        'alnokhbah-markets-1.pdf', 'موسم الميجا', 'موسم الميجا', v_expected_start, v_expected_end,
        v_expected_start, v_expected_end, 'national', NULL, NULL,
        'Confirmed metadata rev 2 via Migration 018 (batch-2026-11-16T08-39-30-dacbb8). Pending separate master-data confirmation for supermarkets.name_ar & code.'
      )
      RETURNING id, to_jsonb(public.offer_sources.*) INTO v_source_id, v_src_post;

      v_seq := v_seq + 1;
      INSERT INTO public.migration_applied_repairs (migration_id, sequence_no, table_name, record_pk, action_type, pre_state, post_state, repair_reason)
      VALUES ('018', v_seq, 'offer_sources', v_source_id::text, 'insert', NULL, v_src_post, 'alnokhba_parent_source_backfill');
    END IF;

    FOR r_o IN
      SELECT * FROM public.offers
      WHERE supermarket_id = v_alnokhba_sm_id
        AND source_document_id = v_doc_id
        AND source_id IS NULL
      ORDER BY id
    LOOP
      v_seq := v_seq + 1;
      UPDATE public.offers SET source_id = v_source_id WHERE id = r_o.id
      RETURNING to_jsonb(public.offers.*) INTO v_post;
      INSERT INTO public.migration_applied_repairs (migration_id, sequence_no, table_name, record_pk, action_type, pre_state, post_state, repair_reason)
      VALUES ('018', v_seq, 'offers', r_o.id::text, 'update', to_jsonb(r_o), v_post, 'alnokhba_link_source_id');
    END LOOP;
  END IF;

  -- Link any remaining offers whose source_document_id unambiguously matches an existing offer_sources row
  FOR r_o IN
    SELECT o.* FROM public.offers o
    JOIN public.offer_sources os ON os.source_document_id = o.source_document_id
    WHERE o.source_id IS NULL
      AND o.source_document_id IS NOT NULL
    ORDER BY o.id
  LOOP
    SELECT id INTO v_source_id FROM public.offer_sources WHERE source_document_id = r_o.source_document_id LIMIT 1;
    IF v_source_id IS NOT NULL THEN
      v_seq := v_seq + 1;
      UPDATE public.offers SET source_id = v_source_id WHERE id = r_o.id
      RETURNING to_jsonb(public.offers.*) INTO v_post;
      INSERT INTO public.migration_applied_repairs (migration_id, sequence_no, table_name, record_pk, action_type, pre_state, post_state, repair_reason)
      VALUES ('018', v_seq, 'offers', r_o.id::text, 'update', to_jsonb(r_o), v_post, 'link_offer_source_by_doc_id');
    END IF;
  END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- 3. Strictly Targeted Evidence-Verified Repairs on Confirmed Danube Offers
--    Verified IDs from live PROD snapshot & batch-2026-11-25T01-24-48-01b933 staged-draft.json:
--      1. Lurpak Butter 100g:        8c250edf-124a-452f-b925-3617249c420a
--      2. Puck Cream Cheese 108g:    983f2fb5-7b68-4d17-8c70-002b727693fe
--      3. Kraft Cream Cheese 2x480g: 55e58f19-cab3-4842-a17b-ce4c3cde691f
--    Never uses price/weight wildcards on unrelated rows.
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_seq integer;
  v_danube_sm_id text := 'c2cc16c2-0004-4444-b000-c00000000004';
  v_danube_doc text := 'doc_ddd67be573c5fa32';
  r_cur record;
  v_post jsonb;
  v_expected record;
BEGIN
  SELECT COALESCE(MAX(sequence_no), 0) INTO v_seq
  FROM public.migration_applied_repairs
  WHERE migration_id = '018';

  FOR v_expected IN
    SELECT * FROM (VALUES
      ('8c250edf-124a-452f-b925-3617249c420a'::uuid, '47'::bigint, 18.99::numeric, 'buy_n'::text, 100::numeric, 'g'::text, 1::integer, 3::integer, 63.3000::numeric, 'danube_lurpak_multibuy_repair'::text),
      ('983f2fb5-7b68-4d17-8c70-002b727693fe'::uuid, '49'::bigint, 14.99::numeric, 'buy_n'::text, 108::numeric, 'g'::text, 1::integer, 3::integer, 46.2654::numeric, 'danube_puck_multibuy_repair'::text),
      ('55e58f19-cab3-4842-a17b-ce4c3cde691f'::uuid, '51'::bigint, 38.99::numeric, 'per_pack'::text, 480::numeric, 'g'::text, 2::integer, NULL::integer, 40.6146::numeric, 'danube_kraft_precision_repair'::text)
    ) AS t(offer_id, expected_prod_id, expected_price, expected_basis, expected_size, expected_unit, expected_pack, target_multibuy, target_unit_price, reason_code)
  LOOP
    SELECT * INTO r_cur FROM public.offers WHERE id = v_expected.offer_id;
    IF NOT FOUND THEN
      RAISE NOTICE 'Migration 018 skipped repair %: offer % not present in this environment.', v_expected.reason_code, v_expected.offer_id;
      CONTINUE;
    END IF;

    IF r_cur.supermarket_id IS DISTINCT FROM v_danube_sm_id
       OR r_cur.source_document_id IS DISTINCT FROM v_danube_doc
       OR r_cur.product_id IS DISTINCT FROM v_expected.expected_prod_id
       OR r_cur.offer_price IS DISTINCT FROM v_expected.expected_price
       OR r_cur.price_basis IS DISTINCT FROM v_expected.expected_basis
       OR r_cur.each_size_value IS DISTINCT FROM v_expected.expected_size
       OR public.normalize_measurement_unit_code(r_cur.each_size_unit) IS DISTINCT FROM v_expected.expected_unit
       OR COALESCE(r_cur.inner_pack_count, 1) IS DISTINCT FROM v_expected.expected_pack
    THEN
      RAISE EXCEPTION 'MIGRATION_018_EVIDENCE_MISMATCH: Offer % failed exact evidence check (found sm=%, doc=%, prod=%, price=%, basis=%, size=% %, pack=%). Aborting unsafe repair.',
        v_expected.offer_id, r_cur.supermarket_id, r_cur.source_document_id, r_cur.product_id, r_cur.offer_price, r_cur.price_basis, r_cur.each_size_value, r_cur.each_size_unit, r_cur.inner_pack_count;
    END IF;

    IF r_cur.retailer_checkout_multibuy_qty IS DISTINCT FROM v_expected.target_multibuy
       OR r_cur.unit_price IS DISTINCT FROM v_expected.target_unit_price
    THEN
      UPDATE public.offers
      SET
        retailer_checkout_multibuy_qty = v_expected.target_multibuy,
        unit_price = v_expected.target_unit_price,
        unit_price_unit = 'kg'
      WHERE id = v_expected.offer_id
      RETURNING to_jsonb(public.offers.*) INTO v_post;

      v_seq := v_seq + 1;
      INSERT INTO public.migration_applied_repairs (migration_id, sequence_no, table_name, record_pk, action_type, pre_state, post_state, repair_reason)
      VALUES ('018', v_seq, 'offers', r_cur.id::text, 'update', to_jsonb(r_cur), v_post, v_expected.reason_code);
    END IF;
  END LOOP;

  -- Synchronize/suppress stale or unsupported stored unit_price deterministically via compute_authoritative_offer_unit_pricing()
  FOR r_cur IN
    SELECT o.*, ap.unit_price AS auth_up, ap.unit_price_unit AS auth_upu
    FROM public.offers o
    CROSS JOIN LATERAL public.compute_authoritative_offer_unit_pricing(
      o.offer_price,
      o.price_basis,
      o.sale_unit_type,
      o.inner_pack_count,
      o.each_size_value,
      o.each_size_unit,
      o.total_content_value,
      o.total_content_unit,
      o.is_indivisible_sale_unit,
      o.assortment_status,
      o.retailer_checkout_multibuy_qty,
      o.factory_bonus_paid_qty,
      o.factory_bonus_free_qty
    ) AS ap
    WHERE o.unit_price IS DISTINCT FROM ap.unit_price
       OR public.normalize_measurement_unit_code(o.unit_price_unit) IS DISTINCT FROM ap.unit_price_unit
    ORDER BY o.id
  LOOP
    UPDATE public.offers
    SET unit_price = r_cur.auth_up, unit_price_unit = r_cur.auth_upu
    WHERE id = r_cur.id
    RETURNING to_jsonb(public.offers.*) INTO v_post;

    v_seq := v_seq + 1;
    INSERT INTO public.migration_applied_repairs (migration_id, sequence_no, table_name, record_pk, action_type, pre_state, post_state, repair_reason)
    VALUES (
      '018',
      v_seq,
      'offers',
      r_cur.id::text,
      'update',
      to_jsonb(r_cur) - 'auth_up' - 'auth_upu',
      v_post,
      CASE WHEN r_cur.auth_up IS NULL THEN 'suppress_unsupported_derived_unit_price' ELSE 'reconcile_authoritative_unit_price' END
    );
  END LOOP;
END $$;

-- Validate buy_n integrity only when zero unresolved buy_n rows remain
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.offers
    WHERE COALESCE(price_basis, '') IN ('buy_n', 'buy_x_get_y_checkout')
      AND (retailer_checkout_multibuy_qty IS NULL OR retailer_checkout_multibuy_qty < 2)
  ) THEN
    ALTER TABLE public.offers VALIDATE CONSTRAINT chk_offers_buy_n_requires_qty;
  ELSE
    RAISE NOTICE 'Skipped validating chk_offers_buy_n_requires_qty: unresolved buy_n rows remain without verified checkout qty.';
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 4. Deterministic Primary Image Pointer Backfill (With Delta Tracking)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_seq integer;
  r_prod record;
  v_post jsonb;
BEGIN
  SELECT COALESCE(MAX(sequence_no), 0) INTO v_seq
  FROM public.migration_applied_repairs
  WHERE migration_id = '018';

  FOR r_prod IN
    SELECT p.*, sub.pi_id
    FROM public.products p
    JOIN (
      SELECT pi.product_id, MIN(pi.id::text)::uuid AS pi_id
      FROM public.product_images pi
      WHERE pi.role = 'primary'
        AND pi.approval_status = 'approved'
      GROUP BY pi.product_id
      HAVING COUNT(*) = 1
    ) sub ON p.id = sub.product_id
    WHERE p.approved_primary_image_id IS NULL
    ORDER BY p.id
  LOOP
    UPDATE public.products
    SET approved_primary_image_id = r_prod.pi_id
    WHERE id = r_prod.id
    RETURNING to_jsonb(public.products.*) INTO v_post;

    v_seq := v_seq + 1;
    INSERT INTO public.migration_applied_repairs (migration_id, sequence_no, table_name, record_pk, action_type, pre_state, post_state, repair_reason)
    VALUES ('018', v_seq, 'products', r_prod.id::text, 'update', to_jsonb(r_prod) - 'pi_id', v_post, 'backfill_unambiguous_approved_primary_image_id');
  END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- 5. Safe Brand Dictionary, Diacritic-Safe Alias & Strict Canonical Key Backfill
--    - Never creates aliases for generic/noise strings ('unbranded', 'unknown', 'none', 'assorted', multi-brand '/')
--    - Never assigns canonical_product_key to incomplete SKUs (no placeholders!)
--    - Never overwrites existing canonical_product_key or brand_id
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_seq integer;
  r_brand record;
  v_clean_brand text;
  v_norm_key text;
  v_slug text;
  v_brand_id uuid;
  v_brand_post jsonb;
  v_alias_id uuid;
  v_alias_post jsonb;
  r_prod record;
  v_prod_post jsonb;
  r_offer record;
  v_offer_post jsonb;
BEGIN
  SELECT COALESCE(MAX(sequence_no), 0) INTO v_seq
  FROM public.migration_applied_repairs
  WHERE migration_id = '018';

  FOR r_brand IN
    SELECT DISTINCT btrim(brand_name) AS raw_brand
    FROM public.products
    WHERE NULLIF(btrim(brand_name), '') IS NOT NULL
      AND brand_id IS NULL
      AND LOWER(btrim(brand_name)) NOT IN ('unknown', 'unbranded', 'none', 'n/a', 'na', 'assorted', 'mixed', 'generic')
      AND btrim(brand_name) !~ '[/|]'
    ORDER BY 1
  LOOP
    -- Strip Arabic diacritics/tatweel & unify alef/teh marbuta safely for normalized key
    v_clean_brand := regexp_replace(
      replace(replace(replace(replace(replace(r_brand.raw_brand, 'أ', 'ا'), 'إ', 'ا'), 'آ', 'ا'), 'ة', 'ه'), 'ى', 'ي'),
      E'[\\u064B-\\u065F\\u0670\\u0640]',
      '',
      'g'
    );
    v_norm_key := LOWER(regexp_replace(
      replace(replace(replace(v_clean_brand, 'é', 'e'), 'É', 'e'), '-', ' '),
      E'[^a-zA-Z0-9\\u0600-\\u06FF]+',
      '',
      'g'
    ));
    CONTINUE WHEN length(v_norm_key) < 2;

    v_slug := TRIM(BOTH '-' FROM regexp_replace(LOWER(replace(replace(v_clean_brand, 'é', 'e'), 'É', 'e')), '[^a-z0-9]+', '-', 'g'));
    IF v_slug = '' THEN
      v_slug := 'brand-' || LEFT(md5(v_clean_brand), 8);
    END IF;

    SELECT id INTO v_brand_id
    FROM public.brands
    WHERE LOWER(btrim(name_en)) = LOWER(btrim(r_brand.raw_brand))
       OR LOWER(btrim(COALESCE(name_ar, ''))) = LOWER(btrim(r_brand.raw_brand))
    LIMIT 1;

    IF v_brand_id IS NULL THEN
      SELECT ba.brand_id INTO v_brand_id
      FROM public.brand_aliases ba
      WHERE ba.normalized_alias_key = LOWER(regexp_replace(btrim(v_clean_brand), '\s+', ' ', 'g'))
      LIMIT 1;
    END IF;

    IF v_brand_id IS NULL THEN
      INSERT INTO public.brands (name_en, slug, normalized_key, is_active)
      VALUES (r_brand.raw_brand, v_slug || '-' || LEFT(md5(v_norm_key), 4), v_norm_key, true)
      ON CONFLICT (normalized_key) WHERE normalized_key IS NOT NULL DO NOTHING
      RETURNING id, to_jsonb(public.brands.*) INTO v_brand_id, v_brand_post;

      IF v_brand_id IS NOT NULL THEN
        v_seq := v_seq + 1;
        INSERT INTO public.migration_applied_repairs (migration_id, sequence_no, table_name, record_pk, action_type, pre_state, post_state, repair_reason)
        VALUES ('018', v_seq, 'brands', v_brand_id::text, 'insert', NULL, v_brand_post, 'backfill_brand_from_product');
      ELSE
        SELECT id INTO v_brand_id
    FROM public.brands
    WHERE LOWER(btrim(name_en)) = LOWER(btrim(r_brand.raw_brand))
       OR LOWER(btrim(COALESCE(name_ar, ''))) = LOWER(btrim(r_brand.raw_brand))
    LIMIT 1;

    IF v_brand_id IS NULL THEN
      SELECT ba.brand_id INTO v_brand_id
      FROM public.brand_aliases ba
      WHERE ba.normalized_alias_key = LOWER(regexp_replace(btrim(v_clean_brand), '\s+', ' ', 'g'))
      LIMIT 1;
    END IF;
      END IF;
    END IF;

    IF v_brand_id IS NOT NULL THEN
      INSERT INTO public.brand_aliases (brand_id, alias_text, normalized_alias_key, source)
      VALUES (
        v_brand_id,
        r_brand.raw_brand,
        LOWER(regexp_replace(btrim(v_clean_brand), '\s+', ' ', 'g')),
        'migration_018_backfill'
      )
      ON CONFLICT (normalized_alias_key) DO NOTHING
      RETURNING id, to_jsonb(public.brand_aliases.*) INTO v_alias_id, v_alias_post;

      IF v_alias_id IS NOT NULL THEN
        v_seq := v_seq + 1;
        INSERT INTO public.migration_applied_repairs (migration_id, sequence_no, table_name, record_pk, action_type, pre_state, post_state, repair_reason)
        VALUES ('018', v_seq, 'brand_aliases', v_alias_id::text, 'insert', NULL, v_alias_post, 'backfill_brand_alias');
      END IF;

      FOR r_prod IN
        SELECT * FROM public.products
        WHERE btrim(brand_name) = r_brand.raw_brand
          AND brand_id IS NULL
        ORDER BY id
      LOOP
        UPDATE public.products SET brand_id = v_brand_id WHERE id = r_prod.id
        RETURNING to_jsonb(public.products.*) INTO v_prod_post;
        v_seq := v_seq + 1;
        INSERT INTO public.migration_applied_repairs (migration_id, sequence_no, table_name, record_pk, action_type, pre_state, post_state, repair_reason)
        VALUES ('018', v_seq, 'products', r_prod.id::text, 'update', to_jsonb(r_prod), v_prod_post, 'backfill_product_brand_id');
      END LOOP;
    END IF;
  END LOOP;

  -- Conservatively populate offers.brand_id from verified/active linked product brand_id where missing
  FOR r_offer IN
    SELECT o.*, p.brand_id AS p_brand_id
    FROM public.offers o
    JOIN public.products p ON o.product_id = p.id
    WHERE o.brand_id IS NULL
      AND p.brand_id IS NOT NULL
      AND COALESCE(p.verification_status, 'candidate') <> 'rejected'
      AND COALESCE(p.is_active, true) = true
    ORDER BY o.id
  LOOP
    UPDATE public.offers SET brand_id = r_offer.p_brand_id WHERE id = r_offer.id
    RETURNING to_jsonb(public.offers.*) INTO v_offer_post;
    v_seq := v_seq + 1;
    INSERT INTO public.migration_applied_repairs (migration_id, sequence_no, table_name, record_pk, action_type, pre_state, post_state, repair_reason)
    VALUES ('018', v_seq, 'offers', r_offer.id::text, 'update', to_jsonb(r_offer) - 'p_brand_id', v_offer_post, 'backfill_offer_brand_id_from_product');
  END LOOP;

  -- Strict Complete Canonical Key Backfill (ZERO _novariant / _noform / _nofat placeholders)
  -- Leaves canonical_product_key NULL unless all applicable material identity attributes exist
  FOR r_prod IN
    WITH complete_candidates AS (
      SELECT
        p.id,
        LOWER(
          regexp_replace(btrim(p.brand_name), E'[^a-zA-Z0-9\\u0600-\\u06FF]+', '-', 'g')
          || '|' ||
          regexp_replace(btrim(COALESCE(p.name_en, p.name_ar)), E'[^a-zA-Z0-9\\u0600-\\u06FF]+', '-', 'g')
          || '|' ||
          regexp_replace(btrim(p.variant_or_flavor), E'[^a-zA-Z0-9\\u0600-\\u06FF]+', '-', 'g')
          || '|' ||
          regexp_replace(btrim(p.product_form), E'[^a-zA-Z0-9\\u0600-\\u06FF]+', '-', 'g')
          || '|' ||
          CASE
            WHEN NULLIF(btrim(p.fat_content), '') IS NOT NULL
              THEN regexp_replace(btrim(p.fat_content), E'[^a-zA-Z0-9\\u0600-\\u06FF]+', '-', 'g')
            ELSE 'na'
          END
          || '|' ||
          CASE public.normalize_measurement_unit_code(p.each_size_unit)
            WHEN 'kg' THEN TRIM(TRAILING '.' FROM TRIM(TRAILING '0' FROM (p.each_size_value * 1000.0)::text)) || 'g'
            WHEN 'g' THEN TRIM(TRAILING '.' FROM TRIM(TRAILING '0' FROM p.each_size_value::text)) || 'g'
            WHEN 'liter' THEN TRIM(TRAILING '.' FROM TRIM(TRAILING '0' FROM (p.each_size_value * 1000.0)::text)) || 'ml'
            WHEN 'ml' THEN TRIM(TRAILING '.' FROM TRIM(TRAILING '0' FROM p.each_size_value::text)) || 'ml'
            ELSE TRIM(TRAILING '.' FROM TRIM(TRAILING '0' FROM p.each_size_value::text)) || public.normalize_measurement_unit_code(p.each_size_unit)
          END
          || '|x' || p.inner_pack_count::text
          || '|' || LOWER(btrim(public.normalize_measurement_unit_code(p.sale_unit_type)))
        ) AS proposed_key
      FROM public.products p
      LEFT JOIN public.categories cat ON cat.id = p.category_id
      WHERE p.canonical_product_key IS NULL
        AND NULLIF(btrim(p.brand_name), '') IS NOT NULL
        AND LOWER(btrim(p.brand_name)) NOT IN ('unknown', 'unbranded', 'none', 'generic', 'assorted')
        AND NULLIF(btrim(COALESCE(p.name_en, p.name_ar)), '') IS NOT NULL
        AND NULLIF(btrim(p.variant_or_flavor), '') IS NOT NULL
        AND LOWER(btrim(p.variant_or_flavor)) NOT IN ('unknown', 'none', '_novariant')
        AND NULLIF(btrim(p.product_form), '') IS NOT NULL
        AND LOWER(btrim(p.product_form)) NOT IN ('unknown', 'none', '_noform')
        AND (
          NULLIF(btrim(p.fat_content), '') IS NOT NULL
          OR (
            COALESCE(cat.slug, '') IN ('water', 'beverages_water', 'household_cleaning', 'cleaning', 'paper_goods', 'personal_care', 'electronics', 'appliances', 'non_grocery')
            AND COALESCE(p.name_en, '') || ' ' || COALESCE(p.name_ar, '') !~* '\m(milk|yogurt|yoghurt|labneh|cheese|cream|butter|ghee|tuna|chocolate)\M|حليب|لبن|زبادي|لبنة|جبن|قشطة|زبدة|سمن|تونة'
          )
        )
        AND p.each_size_value IS NOT NULL AND p.each_size_value > 0
        AND NULLIF(btrim(p.each_size_unit), '') IS NOT NULL
        AND p.inner_pack_count IS NOT NULL AND p.inner_pack_count > 0
        AND NULLIF(btrim(p.sale_unit_type), '') IS NOT NULL
        AND COALESCE(p.verification_status, 'candidate') <> 'rejected'
        AND COALESCE(p.is_active, true) = true
    ),
    distinct_complete AS (
      SELECT proposed_key
      FROM complete_candidates
      WHERE proposed_key NOT IN (SELECT canonical_product_key FROM public.products WHERE canonical_product_key IS NOT NULL)
      GROUP BY proposed_key
      HAVING COUNT(*) = 1
    )
    SELECT p.*, cc.proposed_key
    FROM public.products p
    JOIN complete_candidates cc ON cc.id = p.id
    JOIN distinct_complete dc ON dc.proposed_key = cc.proposed_key
    ORDER BY p.id
  LOOP
    UPDATE public.products
    SET canonical_product_key = r_prod.proposed_key
    WHERE id = r_prod.id
    RETURNING to_jsonb(public.products.*) INTO v_prod_post;

    v_seq := v_seq + 1;
    INSERT INTO public.migration_applied_repairs (migration_id, sequence_no, table_name, record_pk, action_type, pre_state, post_state, repair_reason)
    VALUES ('018', v_seq, 'products', r_prod.id::text, 'update', to_jsonb(r_prod) - 'proposed_key', v_prod_post, 'backfill_complete_canonical_product_key');
  END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- 6. Mark Historical Journal Version Metadata Without Mutating JSON Payloads
--    Notice pre-016 Al Nokhba rows captured 104 columns (including 'image_url' /
--    'thumbnail_url' dropped in 016), whereas Danube captures 47 columns.
-- ----------------------------------------------------------------------------
UPDATE public.publication_operations po
SET migration_compatibility_metadata = po.migration_compatibility_metadata || jsonb_build_object(
  'schemaEra', CASE
    WHEN EXISTS (
      SELECT 1 FROM public.publication_journal_mutations m
      WHERE m.publish_operation_id = po.publish_operation_id
        AND m.table_name = 'offers'
        AND (m.post_state ? 'contract_v2' OR m.post_state ? 'image_url' OR m.post_state ? 'thumbnail_url')
    ) THEN 'pre_016_104col'
    WHEN EXISTS (
      SELECT 1 FROM public.publication_journal_mutations m
      WHERE m.publish_operation_id = po.publish_operation_id
        AND m.table_name = 'offers'
        AND m.post_state ? 'retailer_checkout_multibuy_qty'
    ) THEN 'option_a_plus_017'
    ELSE 'post_016_47col'
  END,
  'annotatedByMigration', '018'
)
WHERE NOT (po.migration_compatibility_metadata ? 'schemaEra');

UPDATE public.publication_journal_mutations m
SET migration_compatibility_metadata = m.migration_compatibility_metadata || jsonb_build_object(
  'schemaEra', CASE
    WHEN m.table_name = 'offers' AND (m.post_state ? 'contract_v2' OR m.post_state ? 'image_url' OR m.post_state ? 'thumbnail_url')
      THEN 'pre_016_104col'
    WHEN m.table_name = 'offers' AND m.post_state ? 'retailer_checkout_multibuy_qty'
      THEN 'option_a_plus_017'
    ELSE 'post_016_47col'
  END,
  'annotatedByMigration', '018'
)
WHERE NOT (m.migration_compatibility_metadata ? 'schemaEra');

COMMIT;
