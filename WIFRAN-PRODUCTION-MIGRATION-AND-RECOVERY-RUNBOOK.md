# WIFRAN — PRODUCTION MIGRATION & RECOVERY RUNBOOK (OPTION A+ REVISED)

> [!CAUTION]
> **PROPOSED FUTURE ROLLOUT GOVERNANCE — ZERO LIVE EXECUTION PERFORMED:**
> **None** of Phases 0–4 (`017`, `018`, `019`) have been executed against live `PRODUCTION` (`swratbmclahjyekouned`) or `DEV` (`gykrbpykjhpyrdrinkuk`).
> This runbook is **strictly a proposed future procedure** subject to explicit Architect approval, verified live backup, and pre-flight gates prior to running any SQL script.

---

## 1. Proposed Future Rollout Architecture & Strict Phase Sequence

Option A+ Revised separates **safe additive DDL**, **evidence-backed backfill/repair**, **application cutover**, and **post-cutover column retirement** across independent phases:

| Phase | Artifact / Release | Destructive Drops? | Reversibility | Prerequisite |
|---|---|---|---|---|
| **Phase 0: Pre-Flight & Full Backup** | Offline snapshot (`pg_dump` + JSON dump) | None | N/A | Isolated PGlite replay + test suites pass |
| **Phase 1: Additive Schema & Security** | `project-knowledge/wifran_docs/017_wifran_option_a_plus_additive_normalization.sql` | Zero base-table drops (clears invalid pre-ledger `approved_primary_image_id` pointers; drops dead dangling helper procs) | Full verified backup restoration required (`017_..._rollback.sql` is **partial / best-effort only**) | Fresh backup captured & checksummed |
| **Phase 2: Evidence Backfill & Repair** | `project-knowledge/wifran_docs/018_wifran_evidence_based_backfill_and_repair.sql` | Zero | `018_..._rollback.sql` | Phase 1 committed & verified |
| **Operator Master-Data Confirmation Gate** | Explicit SQL/UI confirmation (if approved) | None | Standard `UPDATE` | Operator verifies Al Nokhba `name_ar` (`أسواق النخبة`) & retailer code |
| **Phase 3: Application Cutover** | Wifran Extractor + Wifran Consumer App releases | None | Deploy prior build | Phase 2 verified; apps dual-read safe |
| **Soak Period** | Minimum live observation window | None | Application rollback only | Zero write/read errors; new publishes inspected |
| **Phase 4: Proposed Future Post-Cutover Retirement** | `project-knowledge/wifran_docs/019_wifran_post_cutover_retirement_verification.sql` | Drops all 8 duplicated `offers` cols (`supermarket_id`, `city_id`, `region_id`, `location_scope`, `offer_start_date`, `offer_end_date`, `source_document_id`, `source_pdf_sha256`), legacy `offer_sources` dup cols, `products.default_image_url` | Restore from pre-Phase-4 snapshot | Zero `offers.source_id IS NULL`; zero `supermarket_id` mismatches; zero legacy writers/readers; explicit Architect Phase 4 sign-off |

---

## 2. Exact Execution Checklist

### Step 2.1 — Pre-Migration Verification & Backup (Phase 0)
1. Confirm zero active batch publications or operator edits in Wifran Extractor.
2. Take a full logical backup of PROD (`swratbmclahjyekouned`): schema + data (`pg_dump --format=custom` and JSON verification snapshot).
3. Verify offline isolated replay (`src/main/db/__tests__/optionAPlusNormalizationAndReplay.test.ts`) passes against the latest PROD snapshot.

### Step 2.2 — Execute Phase 1 (`017_wifran_option_a_plus_additive_normalization.sql`)
- Lock/statement timeouts are explicitly bounded inside `017` (`SET LOCAL lock_timeout = '10s'`, `SET LOCAL statement_timeout = '60s'`).
- **Expected post-`017` SQL checks:**
  - `SELECT count(*) FROM public.v_consumer_offers;` equals baseline (`54` on current snapshot), zero view privilege loss (`anon`, `authenticated` retain `SELECT`).
  - `SELECT public.check_wifran_schema_readiness();` returns `has_option_a_plus_multibuy_col = true`, `has_option_a_plus_override_cols = true`, `has_option_a_plus_brand_aliases = true`.
  - Verify `anon` and `authenticated` **cannot** `SELECT` `public.offers`, `public.offer_status_history`, `public.offer_revision_snapshots`, `public.publication_operations`, or `public.audit_logs`.
  - Verify existing 98-column Consumer App (`consumer-app`) continues reading without errors (columns 1..98 unchanged, new columns 99..110 tolerated cleanly).

### Step 2.3 — Execute Phase 2 (`018_wifran_evidence_based_backfill_and_repair.sql`)
- Runs under `SET LOCAL wifran.suppress_journal_trigger = 'true'` so repairs do **not** corrupt historical batch journals (`49166ea5`, `f5f9cf97`, `c95be056`).
- **Expected post-`018` verification queries:**
  1. **Zero orphaned offers (`source_id` linkage):**
     ```sql
     SELECT count(*) AS orphan_offers FROM public.offers WHERE source_id IS NULL;
     -- Expected: 0
     ```
  2. **Al Nokhba parent leaflet verification:**
     ```sql
     SELECT id, supermarket_id, source_document_id, leaflet_title, offer_start_date, offer_end_date, location_scope
     FROM public.offer_sources
     WHERE source_document_id = 'doc_982ef82677fe1d5d';
     -- Expected: 1 row, 2026-11-16..2026-11-30, 'national', supermarket_id = e42b923f-5682-4a55-9650-0bc4562c7c66
     ```
  3. **Danube multibuy & denominator repair verification:**
     ```sql
     SELECT id, title_en, offer_price, price_basis, retailer_checkout_multibuy_qty,
            unit_price, unit_price_unit, comparison_unit_price, comparison_denominator_qty,
            comparison_denominator_unit, display_unit_price_label_en
     FROM public.v_consumer_offers
     WHERE id IN (
       '8c250edf-124a-452f-b925-3617249c420a', -- Lurpak 100g (3x = 18.99 -> 63.3000/kg -> 6.33/100g)
       '983f2fb5-7b68-4d17-8c70-002b727693fe', -- Puck 108g (3x = 14.99 -> 46.2654/kg -> 4.63/100g)
       '55e58f19-cab3-4842-a17b-ce4c3cde691f'  -- Kraft 2x480g (38.99 -> 40.6146/kg -> 4.06/100g)
     );
     ```
  4. **Unit normalization & primary image pointer backfill:**
     ```sql
     SELECT count(*) FROM public.offers WHERE each_size_unit IN ('l', 'L', 'pcs') OR unit_price_unit IN ('l', 'L', 'pcs');
     -- Expected: 0
     SELECT count(*) FROM public.products WHERE approved_primary_image_id IS NOT NULL;
     -- Expected: >= 40
     ```
  5. **Al Nokhba operator confirmation gate (separate explicit step):**
     - `SELECT id, name_en, name_ar, code FROM public.supermarkets WHERE slug IN ('al-nokhba', 'noori');`
     - Notice: `018` deliberately preserves `name_ar = 'Al Nokhba Markets'` and `code = NULL` (**no fabricated master data**). Vision cache evidence (`"أسواق النخبة"`) is recorded for explicit operator sign-off before running an explicit master-data `UPDATE`.

### Step 2.4 — Deploy Application Releases (Phase 3)
1. Deploy updated **Wifran Extractor** (`offerCommercialCalculator.ts`, `catalogPublicationService.ts`, `publicationJournalAndUndoService.ts`, `schemaCompatibilityService.ts`).
2. Deploy updated **Wifran Consumer App** (`mapper.ts`, `presentation.ts`, `matching/retrieval.ts`, `planning/plan-revalidation.ts`, `lists/quantity-calculator.ts`).
3. Verify live Consumer smoke checks: `SAR/100g`, `SAR/100ml`, contextual `SAR/kg`, `'verified_sku'` badge, and Jeddah regional retrieval (`WEST`).

### Step 2.5 — Future Post-Cutover Retirement (`019_wifran_post_cutover_retirement_verification.sql`) — Phase 4 Only
Execute **only** after soaking Phase 3 cleanly and confirming ALL pre-checks inside `019` pass:
- Zero `offers` have `source_id IS NULL`.
- Zero `products` rely solely on `default_image_url` while having approved rows in `product_images` without `approved_primary_image_id`.
- Extractor `schemaCompatibilityService.ts` updated version (passing `usesNormalizedParentSource`) is live everywhere.

---

## 3. Historical Publication Journal & Semantic Undo Strategy

1. Historical batch records on `publication_operations` (`49166ea5`, `f5f9cf97` pre-016 `104`-col era; `c95be056` post-016 `47`-col era) and all `212` `publication_journal_mutations` rows remain **100% immutable** (`pre_state`/`post_state` JSON payloads untouched).
2. `018` annotates `migration_compatibility_metadata.schemaEra` (`pre_016_104col` using `image_url`/`thumbnail_url`/`contract_v2` presence, and `post_016_47col` otherwise) on existing ledger rows without altering historical payloads or hashes.
3. Updated [`publicationJournalAndUndoService.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/publicationJournalAndUndoService.ts) runs **`evaluateSemanticRowIntegrity()`**:
   - Reconstructs effective parent-relocated leaflet fields (`supermarket_id`, `source_document_id`, `source_pdf_sha256`, `offer_start_date`, `offer_end_date`, `location_scope`, `city_id`, `region_id`) via `offer_sources` + `offers.override_*` so post-`019` column removal does not break historical Undo.
   - Consults `public.migration_applied_repairs` so authorized Migration `018` fixes (`Lurpak`, `Puck`, `Kraft`, unit normalizations, `approved_primary_image_id`, `canonical_product_key`) do **not** trigger false-positive Undo conflicts.
   - Normalizes unit aliases (`L`->`liter`, `pcs`->`piece`), integer/bigint string formats (`"41"` == `41`), and `Asia/Riyadh` `UTC+3` date serialization artifacts (`node-pg` midnight ISO timestamps).
   - **Explicitly detects external post-publish edits** on any newly introduced Option A+ field (`retailer_checkout_multibuy_qty`, `factory_bonus_*`, `override_*`, `products.product_form`, `products.fat_content`, `products.approved_primary_image_id`, `offer_sources.*`), failing closed with `CONCURRENT_POST_PUBLISH_EDIT`.
4. **Verified Danube `c95be056` behavior:** Across `017`, `018`, and `019`, Danube batch `c95be056` remains **cleanly Undo-eligible** unless modified outside the recorded `018` repair delta.
5. **Conflict-checked Rollbacks & Strict Recovery Policy (§8):**
   - **Pre-commit SQL failures (`017` / `018` / `019`):** All migrations execute inside explicit transactions (`BEGIN ... COMMIT`); any verification or constraint failure aborts and rolls back atomically with zero live mutations.
   - **`018_..._rollback.sql` (Targeted Ledger Reversal):** Inspects `public.migration_applied_repairs` in reverse sequence under `SET LOCAL wifran.migration_rollback_mode = 'true'` (allowing exact historical `unit_price` restoration), verifies zero post-`018` column drift (`ROLLBACK_018_CONFLICT` aborts before mutating anything), and reverts/deletes **only** `018`-touched rows/inserts while preserving unrelated pre-existing products and offers.
   - **`017_..._rollback.sql` (PARTIAL / BEST-EFFORT ONLY):** Dropping/reverting additive DDL in `017` CANNOT restore pre-ledger cleanup performed during `017` (such as clearing invalid/cross-product `products.approved_primary_image_id` pointers prior to `migration_applied_repairs` capture) and is blocked if `018` repairs or dependent objects remain. Therefore `017_rollback` is strictly documented as a **partial/best-effort development helper**, NOT a complete production restore guarantee.
   - **Required Production Recovery Path for Committed `017` or Committed Destructive `019`:** Restore from the **verified, checksummed pre-migration PostgreSQL backup (`pg_dump --format=custom` / physical snapshot + JSON snapshot)** captured in Phase 0, verifying pre-backup schema, view, RLS policy, grant, and journal counts parity on an isolated target before cutover. Also restore compatible Extractor/Consumer application builds (`usesNormalizedParentSource` / read compatibility) and handle any post-backup writes explicitly (freeze writes before cutover, or reconcile deltas using immutable `publication_operations` / `publication_journal_mutations` logs).
     - *Evidence boundary:* Offline test coverage (`optionAPlusPreDeployStabilization.test.ts` Test 6) exercises **isolated PGlite baseline DDL + logical snapshot table reconstruction** (proving schema/view/RLS/journal parity and `approved_primary_image_id` preservation); actual PostgreSQL `pg_dump` / `pg_restore` against DEV/staging PostgreSQL has **not** yet been exercised and must be run prior to live cutover.

---

## 4. Rollback Decision Tree & Procedures

| Failure Trigger | Phase | Required Action & App Compatibility |
|---|---|---|
| DDL / constraint / privilege / equivalence check failure **before COMMIT** | Any (`017` / `018` / `019`) | Transaction aborts automatically; zero changes persisted. Fix offline & re-replay before retrying. |
| Data/pricing/repair issue after **committed `018`** (with zero conflicting post-`018` writes) | Phase 2 (`018`) | Run `018_..._rollback.sql` (targeted `migration_applied_repairs` reversal under `wifran.migration_rollback_mode = 'true'`). If Phase 1 DDL must also be removed cleanly, restore from verified Phase 0 backup (`017_..._rollback.sql` is partial only). |
| Structural defect or pointer loss discovered after **committed `017`** | Phase 1 (`017`) | **Restore from verified Phase 0 pre-migration backup** (because pre-ledger `approved_primary_image_id` cleanup and post-`017` trigger/constraint state make `017_rollback` partial only). Roll back Phase 3 app versions if deployed. |
| Extractor or Consumer serialization regression during Phase 3 | Phase 3 | **Do not drop schema or run `019`!** `017`/`018` preserve backward-compatible 98-column `v_consumer_offers` and duplicated offer columns; roll back application binaries independently. |
| Any blocking defect after **committed `019`** (retired duplicated columns) | Phase 4 (`019`) | **Irreversible in-place.** Restore from verified pre-migration `pg_dump` backup into staging/recovery target, verify RLS/grants/counts/journals, pin compatible pre-`019` app builds, and explicitly reconcile any post-backup writes before cutover. |
