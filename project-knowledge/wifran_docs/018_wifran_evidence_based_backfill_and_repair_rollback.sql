-- ============================================================================
-- Migration 018 Rollback: Evidence-Backed, Delta-Driven Reversal
-- ============================================================================
-- Reverses ONLY exact changes recorded in public.migration_applied_repairs
-- for migration_id = '018', preserving all unrelated pre-existing products,
-- unrelated buy_n offers, and any post-018 records. Fails safely on conflict
-- if any repaired row was modified subsequently by an operator.
-- ============================================================================
BEGIN;

SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '60s';
SET LOCAL wifran.suppress_journal_trigger = 'true';
SET LOCAL wifran.migration_rollback_mode = 'true';

-- Temporarily drop validated buy_n check before restoring pre-018 NULL multibuy values, then re-attach NOT VALID
ALTER TABLE public.offers DROP CONSTRAINT IF EXISTS chk_offers_buy_n_requires_qty;

DO $$
DECLARE
  r_delta record;
  v_live jsonb;
  v_pre jsonb;
  v_post jsonb;
  v_col text;
  v_conflict_cols text[] := ARRAY[]::text[];
BEGIN
  IF to_regclass('public.migration_applied_repairs') IS NULL THEN
    RAISE EXCEPTION 'ROLLBACK_018_ABORT: public.migration_applied_repairs is missing. Restore from pre-018 verified backup instead.';
  END IF;

  FOR r_delta IN
    SELECT *
    FROM public.migration_applied_repairs
    WHERE migration_id = '018'
      AND reverted_at IS NULL
    ORDER BY sequence_no DESC
  LOOP
    v_pre := r_delta.pre_state;
    v_post := r_delta.post_state;
    v_conflict_cols := ARRAY[]::text[];

    -- Load live row for conflict detection before reverting
    IF r_delta.table_name = 'products' THEN
      SELECT to_jsonb(t.*) INTO v_live FROM public.products t WHERE t.id = r_delta.record_pk::bigint;
    ELSIF r_delta.table_name = 'offers' THEN
      SELECT to_jsonb(t.*) INTO v_live FROM public.offers t WHERE t.id = r_delta.record_pk::uuid;
    ELSIF r_delta.table_name = 'categories' THEN
      SELECT to_jsonb(t.*) INTO v_live FROM public.categories t WHERE t.id = r_delta.record_pk::uuid;
    ELSIF r_delta.table_name = 'offer_sources' THEN
      SELECT to_jsonb(t.*) INTO v_live FROM public.offer_sources t WHERE t.id = r_delta.record_pk::uuid;
    ELSIF r_delta.table_name = 'brands' THEN
      SELECT to_jsonb(t.*) INTO v_live FROM public.brands t WHERE t.id = r_delta.record_pk::uuid;
    ELSIF r_delta.table_name = 'brand_aliases' THEN
      SELECT to_jsonb(t.*) INTO v_live FROM public.brand_aliases t WHERE t.id = r_delta.record_pk::uuid;
    END IF;

    IF r_delta.action_type = 'insert' THEN
      IF v_live IS NOT NULL AND v_post IS NOT NULL THEN
        FOR v_col IN SELECT key FROM jsonb_object_keys(v_post) AS key LOOP
          CONTINUE WHEN v_col IN ('updated_at', 'created_at');
          IF (v_live -> v_col) IS DISTINCT FROM (v_post -> v_col) THEN
            v_conflict_cols := array_append(v_conflict_cols, v_col);
          END IF;
        END LOOP;
        IF array_length(v_conflict_cols, 1) IS NOT NULL THEN
          RAISE EXCEPTION 'ROLLBACK_018_CONFLICT: Inserted row %.% modified post-migration on column(s): %. Use verified backup restoration if full revert is needed.',
            r_delta.table_name, r_delta.record_pk, array_to_string(v_conflict_cols, ', ');
        END IF;
      END IF;

      IF r_delta.table_name = 'brand_aliases' THEN
        DELETE FROM public.brand_aliases WHERE id = r_delta.record_pk::uuid;
      ELSIF r_delta.table_name = 'brands' THEN
        DELETE FROM public.brands WHERE id = r_delta.record_pk::uuid;
      ELSIF r_delta.table_name = 'offer_sources' THEN
        DELETE FROM public.offer_sources WHERE id = r_delta.record_pk::uuid;
      END IF;
    ELSIF r_delta.action_type = 'update' THEN
      IF v_live IS NULL THEN
        RAISE EXCEPTION 'ROLLBACK_018_CONFLICT: Modified row %.% no longer exists.', r_delta.table_name, r_delta.record_pk;
      END IF;

      -- Conflict check: fail safely if row was modified post-018 on any column other than timestamps
      FOR v_col IN SELECT key FROM jsonb_object_keys(v_post) AS key LOOP
        CONTINUE WHEN v_col IN ('updated_at', 'created_at');
        IF (v_live -> v_col) IS DISTINCT FROM (v_post -> v_col) THEN
          v_conflict_cols := array_append(v_conflict_cols, v_col);
        END IF;
      END LOOP;

      IF array_length(v_conflict_cols, 1) IS NOT NULL THEN
        RAISE EXCEPTION 'ROLLBACK_018_CONFLICT: Row %.% edited after Migration 018 on column(s): %.',
          r_delta.table_name, r_delta.record_pk, array_to_string(v_conflict_cols, ', ');
      END IF;

      IF r_delta.table_name = 'offers' THEN
        UPDATE public.offers
        SET
          source_id = (v_pre ->> 'source_id')::uuid,
          brand_id = (v_pre ->> 'brand_id')::uuid,
          retailer_checkout_multibuy_qty = (v_pre ->> 'retailer_checkout_multibuy_qty')::integer,
          unit_price = (v_pre ->> 'unit_price')::numeric,
          unit_price_unit = v_pre ->> 'unit_price_unit',
          each_size_unit = v_pre ->> 'each_size_unit',
          total_content_unit = v_pre ->> 'total_content_unit',
          sale_unit_type = v_pre ->> 'sale_unit_type'
        WHERE id = r_delta.record_pk::uuid;
      ELSIF r_delta.table_name = 'products' THEN
        UPDATE public.products
        SET
          approved_primary_image_id = (v_pre ->> 'approved_primary_image_id')::uuid,
          brand_id = (v_pre ->> 'brand_id')::uuid,
          canonical_product_key = v_pre ->> 'canonical_product_key',
          each_size_unit = v_pre ->> 'each_size_unit',
          sale_unit_type = v_pre ->> 'sale_unit_type'
        WHERE id = r_delta.record_pk::bigint;
      ELSIF r_delta.table_name = 'categories' THEN
        UPDATE public.categories
        SET default_unit_type = v_pre ->> 'default_unit_type'
        WHERE id = r_delta.record_pk::uuid;
      END IF;
    END IF;

    UPDATE public.migration_applied_repairs
    SET reverted_at = now()
    WHERE id = r_delta.id;
  END LOOP;
END $$;

UPDATE public.publication_operations
SET migration_compatibility_metadata = migration_compatibility_metadata - 'schemaEra' - 'annotatedByMigration'
WHERE migration_compatibility_metadata->>'annotatedByMigration' = '018';

UPDATE public.publication_journal_mutations
SET migration_compatibility_metadata = migration_compatibility_metadata - 'schemaEra' - 'annotatedByMigration'
WHERE migration_compatibility_metadata->>'annotatedByMigration' = '018';

ALTER TABLE public.offers
  ADD CONSTRAINT chk_offers_buy_n_requires_qty
  CHECK (
    COALESCE(price_basis, '') NOT IN ('buy_n', 'buy_x_get_y_checkout')
    OR (retailer_checkout_multibuy_qty IS NOT NULL AND retailer_checkout_multibuy_qty >= 2)
  ) NOT VALID;

COMMIT;
