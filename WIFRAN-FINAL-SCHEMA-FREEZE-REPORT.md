# WIFRAN — FINAL SCHEMA FREEZE & EXTRACTOR READINESS REPORT

**Date:** 2026-11-26  
**Target Environments:**
- **DEV (Authorized & Mutated):** `gykrbpykjhpyrdrinkuk` — Migration `020` applied, verified, clean commercial tables (`0` offers/products/brands), intact reference data.
- **PROD (`swratbmclahjyekouned`):** Strictly untouched (zero writes, zero schema mutations).

---

## 1. Executive Summary

All schema freeze, catalog matching integrity, alias evidence construction, Consumer discount comparability gating, and DEV-only UAT readiness tasks completed cleanly:

1. **Migration `020` Deployed on DEV (`gykrbpykjhpyrdrinkuk`)**:
   - Retired obsolete `products.default_pack_size_value`, `products.default_pack_size_unit`, and `products.default_unit_type` without modifying applied Migrations `001`–`019`.
   - Updated `public.v_consumer_offers` to project `original_price_basis` (column `111`) and tighten `has_comparable_discount` gating (`checkout_total` required for multibuy; `unknown`, `incompatible`, and `single_retail_unit_for_multipack` suppressed).
   - Updated `public.check_wifran_schema_readiness()` to report `schema_era: "option_a_plus_final_020"`, `legacy_product_default_columns_retired: true`, and 11 Consumer contract view columns.
   - Core column counts verified live on `DEV`: `offers` = `48`, `products` = `29`, `offer_sources` = `18` (`95` core columns total), `v_consumer_offers` = `111`.
2. **`original_price_basis` Completed End-to-End**:
   - Extractor writes `offers.original_price_basis` conservatively via `resolveOfferOriginalPriceBasis()` (`offerCommercialCalculator.ts` -> `catalogPublicationService.ts` -> `prePublicationDuplicateReconciler.ts`), never assuming a single-unit original price equals a multibuy checkout total.
   - Consumer `mapper.ts` (`isDiscountComparable`) enforces strict matching between `original_price_basis` and `price_basis` (`checkout_total` for multibuy, `per_kg` for loose weight, `per_liter` for loose volume, retail-unit bases for single/pack offers) and blocks `null`, `'unknown'`, `'incompatible'`, and cross-dimension bases.
3. **Catalog Matching & Alias Staging Integrity Fixed**:
   - **Unknown Pack Quantities (`brandGroupingService.ts`, `productAliasStagingService.ts`)**: Stopped coercing missing `inner_pack_count` / `pack_count` to `1` in `mapRowToCandidate`, `rankCandidatesForIdentities`, and `computeEvidenceSnapshotHash`.
   - **Catalog Lookup Failure Semantics (`brandGroupingService.ts`, `twoStageCandidateRetrievalService.ts`)**: Checked `{ error }` and unavailable `count === null` across `retrieveBrandCandidates`, `verifyAbsenceInBrandCatalog`, and `retrieveBroadCandidates` (`item_name_complete` branch), failing closed instead of proving exhaustive absence or `'complete'`.
   - **Deterministic Approved Primary Image Enrichment (`brandGroupingService.ts`)**: Selects `products.approved_primary_image_id` first, then `approval_status = 'approved'` `product_images` sorted deterministically (`role = 'primary'`, `created_at DESC`, `id DESC`).
   - **Parent Source Query Fix (`productCatalogResolutionService.ts`)**: Migrated `analyzeOfferCatalogCandidates` (reachable via `src/main/ipc/productEnrichmentIpc.ts` `catalog:analyzeCandidates`) off retired `offers.supermarket_id` to `offer_sources!inner(supermarket_id)` and `.eq('offer_sources.supermarket_id', ...)`.
   - **Alias Identity Evidence & Multipack Validation (`productAliasStagingService.ts`, `packageQuantitySafeguards.ts`, `productAliasStaging.ts`)**: Replaced hardcoded `sale_unit_type: 'each'` and blind copying of target `product` packaging in both `proposeProductAlias` and `reviewProductAlias` with `buildAliasOfferEvidenceForCompatibility()`, preserving unknown attributes as `'unknown'`/`undefined` while deriving `sale_unit_type: 'pack'` from reliable `12x1L` source evidence and allowing verified manufacturer multipacks to match exact identical-pack SKUs in `validateCatalogMatchingWithPackageSafeguards` without relaxing single/`6x1L`/variant mismatch checks.
4. **DEV-Only UAT Preparation (`workspaces_uat/batches/`)**:
   - Hardened `env.ts`, `databaseEnvironmentResolver.ts`, IPC handlers (`registerIpcHandlers.ts`, `batchExtractionIpc.ts`, `catalogMatchingIpc.ts`), storage (`offerImageStorageService.ts`), workspace paths, and `scripts/launchDevUatHarness.js` so `WIFRAN_DEV_UAT_HARNESS=1` strips PROD Supabase env vars even after `.env.local` loads and fails closed against `PRODUCTION_UI`.
   - Created disposable UAT copies with reset local publication markers under `workspaces_uat/batches/` while leaving `Extracts/batches/` originals untouched.

---

## 2. Deliverables & Checksums

| Artifact | Path | Bytes | SHA-256 |
| --- | --- | ---: | --- |
| Migration `020` SQL | `project-knowledge/wifran_docs/020_retire_legacy_product_default_pack_columns.sql` | 24,837 | `e8d93da83d50039f2cebe0be2b69a0e84668a9692ce90190027bc65606661c47` |
| Actual Post-`020` DEV Schema Export | `project-knowledge/wifran_docs/dev_post_020_public_schema.sql` | 154,008 | `d4834ab40ebfa29f8077f079cf64d4637073bf8232c6f93f53a6227a6813a95d` |
| Updated Dependency & Migration Matrix | `WIFRAN-DATABASE-DEPENDENCY-AND-MIGRATION-MATRIX.csv` | 326,924 | `e7df4ac39b0407abfb55b6d146d20b69f61c1ab6757bf35b19de228a2818628b` |
| Pre-`020` DEV Backup (Custom Dump) | `C:/Users/AHMED/.gemini/antigravity/brain/cfec5307-3439-47c3-a988-5cc35f2a48d1/scratch/dev-pre020-backup-2026-11-26/dev_pre020_public.dump` | 244,571 | `759730624f99d6580e86ea18cf970e116a8e8fcec0911d743021cdcbcbb58cfa` |
| Pre-`020` DEV Backup (Plain SQL) | `C:/Users/AHMED/.gemini/antigravity/brain/cfec5307-3439-47c3-a988-5cc35f2a48d1/scratch/dev-pre020-backup-2026-11-26/dev_pre020_public.sql` | 211,912 | `92f2ea4dd2f20c6df4ae4be430326bd7f14ffadca642600e85cc4d67b8d80dd1` |

- **Dependency Matrix Validation (`WIFRAN-DATABASE-DEPENDENCY-AND-MIGRATION-MATRIX.csv`)**: `522` data rows, `19` columns per row, `0` malformed rows, `0` duplicate keys.

---

## 3. Rehearsal & Live DEV Migration `020` Verification

### 3.1 Isolated PostgreSQL 18.3 Rehearsal (Port `55432`)
- **Clean-DEV Restored Copy (`wifran_rehearse_clean_020`)**: Applied `020` cleanly; verified `offers=48`, `products=29`, `offer_sources=18`, `v_consumer_offers=111`, `schema_era='option_a_plus_final_020'`, `legacy_product_default_columns_retired=true`.
- **Populated DB Copy (`wifran_rehearse_populated_020`)**: Seeded pre-`020` product with `default_pack_size_value`/`unit`/`type` and three `offers` (`src_pop_multibuy_checkout`, `src_pop_multibuy_unknown`, `src_pop_single_per_unit`); applied `020` and confirmed `v_consumer_offers` computed `10.86` discount on explicit `checkout_total` multibuy, `NULL` discount on `unknown` multibuy (`24.95` retained in `source_reported_original_price`), and `2.00` discount on `per_retail_unit` single offer.

### 3.2 Live DEV (`gykrbpykjhpyrdrinkuk`) Post-`020` State
- **Applied Migration**: `020_retire_legacy_product_default_pack_columns.sql` recorded at `2026-11-26T08:53:34.202Z` (`20` rows in `public._applied_migrations`).
- **Retired Columns Absent**: `default_pack_size_value`, `default_pack_size_unit`, `default_unit_type` = `[]`.
- **Core Column Counts**: `offers` = `48`, `products` = `29`, `offer_sources` = `18` (`95` total), `v_consumer_offers` = `111`.
- **Row Counts**: Commercial tables clean (`offers = 0`, `offer_sources = 0`, `products = 0`, `brands = 0`, `brand_aliases = 0`, `product_images = 0`, `offer_display_images = 0`, `publication_operations = 0`); reference tables intact (`supermarkets = 13`, `categories = 13`, `units = 12`, `cities = 25`, `regions = 5`, `supermarket_regions = 12`, `legacy_id_crosswalk = 38`).
- **Security**: `tablesWithoutRls = []`.
- **Authoritative Export**: `pg_dump --schema-only --schema=public --no-owner --no-privileges` saved to [`dev_post_020_public_schema.sql`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/project-knowledge/wifran_docs/dev_post_020_public_schema.sql).

---

## 4. Modified Application & Schema Files

### Extractor (`F:/Work/AI Projects/wifran-offers-extractor`)
- [`020_retire_legacy_product_default_pack_columns.sql`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/project-knowledge/wifran_docs/020_retire_legacy_product_default_pack_columns.sql)
- [`dev_post_020_public_schema.sql`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/project-knowledge/wifran_docs/dev_post_020_public_schema.sql)
- [`WIFRAN-DATABASE-DEPENDENCY-AND-MIGRATION-MATRIX.csv`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/WIFRAN-DATABASE-DEPENDENCY-AND-MIGRATION-MATRIX.csv)
- [`src/main/db/productMatchingService.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/productMatchingService.ts)
- [`src/main/db/productAliasStagingService.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/productAliasStagingService.ts)
- [`src/shared/types/productAliasStaging.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/shared/types/productAliasStaging.ts)
- [`src/main/db/productIdentityCompatibilityValidator.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/productIdentityCompatibilityValidator.ts)
- [`src/shared/utils/packageQuantitySafeguards.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/shared/utils/packageQuantitySafeguards.ts)
- [`src/main/db/schemaCompatibilityService.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/schemaCompatibilityService.ts)
- [`src/shared/utils/offerCommercialCalculator.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/shared/utils/offerCommercialCalculator.ts)
- [`src/main/db/catalogPublicationService.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/catalogPublicationService.ts)
- [`src/main/db/prePublicationDuplicateReconciler.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/prePublicationDuplicateReconciler.ts)
- [`src/shared/types/catalogMatching.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/shared/types/catalogMatching.ts)
- [`src/main/db/brandGroupingService.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/brandGroupingService.ts)
- [`src/main/db/twoStageCandidateRetrievalService.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/twoStageCandidateRetrievalService.ts)
- [`src/main/db/productCatalogResolutionService.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/productCatalogResolutionService.ts)
- [`src/main/batch/catalogMatchingOrchestrator.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/batch/catalogMatchingOrchestrator.ts)
- [`src/main/config/env.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/config/env.ts)
- [`src/main/db/databaseEnvironmentResolver.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/databaseEnvironmentResolver.ts)
- [`src/main/batch/batchOrchestrationService.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/batch/batchOrchestrationService.ts)
- [`src/main/ocr/geminiCostLedgerService.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/ocr/geminiCostLedgerService.ts)
- [`src/main/pdf/pdfWorkspace.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/pdf/pdfWorkspace.ts)
- [`src/main/cache/documentExtractionHistoryService.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/cache/documentExtractionHistoryService.ts)
- [`src/main/ipc/registerIpcHandlers.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/ipc/registerIpcHandlers.ts)
- [`src/main/ipc/batchExtractionIpc.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/ipc/batchExtractionIpc.ts)
- [`src/main/ipc/catalogMatchingIpc.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/ipc/catalogMatchingIpc.ts)
- [`src/main/storage/offerImageStorageService.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/storage/offerImageStorageService.ts)
- [`scripts/launchDevUatHarness.js`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/scripts/launchDevUatHarness.js)
- [`package.json`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/package.json)
- Tests: [`src/main/db/__tests__/finalSchemaFreezeAndReadiness.test.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/__tests__/finalSchemaFreezeAndReadiness.test.ts), [`src/main/db/__tests__/environmentIsolation.test.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/__tests__/environmentIsolation.test.ts), [`src/main/db/__tests__/streamlinedPublicationSafety.test.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/__tests__/streamlinedPublicationSafety.test.ts)

### Consumer App (`F:/Work/AI Projects/Wifran/consumer-app`)
- [`src/lib/consumer-offers/mapper.ts`](file:///F:/Work/AI%20Projects/Wifran/consumer-app/src/lib/consumer-offers/mapper.ts)
- [`src/lib/consumer-offers/__tests__/option-a-plus-denominator.test.ts`](file:///F:/Work/AI%20Projects/Wifran/consumer-app/src/lib/consumer-offers/__tests__/option-a-plus-denominator.test.ts)

---

## 5. Verification Summary

- **Extractor Vitest Regression Suite (13 test files)**: `13 passed (13)`, `158 passed (158)`, `0` failed, `0` skipped:
  - `wifranExtractorIdentity002e.test.ts` (20 tests)
  - `packageQuantitySafeguards.test.ts` (17 tests)
  - `packageSafeguardsEndToEndIntegration.test.ts` (14 tests)
  - `finalSchemaFreezeAndReadiness.test.ts` (4 tests)
  - `environmentIsolation.test.ts`
  - `streamlinedPublicationSafety.test.ts` (2 tests)
  - `prePublishApprovalDbGate.test.ts` (9 tests)
  - `publicationJournalAndUndo008.test.ts`
  - `selectivePublication008.test.ts`
  - `optionAPlusFinalAcceptance.test.ts`
  - `optionAPlusNormalizationAndReplay.test.ts` (5 tests)
  - `optionAPlusPreDeployStabilization.test.ts` (6 tests)
  - `catalogMatching.test.ts` (58 tests)
- **Extractor Production Build (`npm run build`)**: Passed (`typecheck:node`, `typecheck:web`, and `electron-vite build` main/preload/renderer bundles cleanly emitted).
- **Consumer App (`F:/Work/AI Projects/Wifran/consumer-app`)**:
  - `npm run typecheck`: Passed (`next typegen && tsc --noEmit`).
  - `npm run test:option-a-plus`: `8/8` passed across 2 suites (`option-a-plus-denominator.test.ts` and `option-a-plus-rendered-ui.test.ts`).
  - `npm run build`: Passed (`26/26` static routes; Next.js `16.4.4` emitted its standard security-advisory upgrade notice on initial clean build and completed cleanly on retry).
  - `node scripts/launch-dev-uat.mjs --smoke`: `READ_OK_EMPTY`, HTTP `200`, host `gykrbpykjhpyrdrinkuk.supabase.co`.

---

## 6. Guarded DEV-Only UAT Procedures

Disposable copies (with reset local publication markers and rewritten `workspaces_uat/batches/` paths, preserving `Extracts/batches/` originals untouched):
- `workspaces_uat/batches/batch-2026-11-25T01-24-48-01b933` (Danube, 24 offers, `publicationStatus: "not_published"`)
- `workspaces_uat/batches/batch-2026-11-23T12-14-03-533fcc` (Makkah Hypermarket, 16 offers, `publicationStatus: "not_published"`)

1. **Option A — Mocked AI + Live DEV DB/Storage (`$0` API Spend):**
   - Command: `npm run dev:uat-harness`
   - Environment: `WIFRAN_DEV_UAT_HARNESS=1`, `WIFRAN_OFFLINE_UAT=1`, `workspaces_uat/batches`, live `DEV` (`gykrbpykjhpyrdrinkuk`) DB & Storage, `PRODUCTION_UI` stripped and blocked in both `env.ts` and `databaseEnvironmentResolver.ts`.
2. **Option B — Real Gemini Calls + Live DEV DB/Storage (Operator-Approved Only):**
   - Command: `npm run dev:uat-live-ai` (or `node scripts/launchDevUatHarness.js --live-ai`)
   - Environment: `WIFRAN_DEV_UAT_HARNESS=1`, `WIFRAN_OFFLINE_UAT=0`, `workspaces_uat/batches`, live `DEV` (`gykrbpykjhpyrdrinkuk`) DB & Storage, `PRODUCTION_UI` stripped and fail-closed. Zero paid calls were executed during preparation.
