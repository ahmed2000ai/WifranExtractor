# WIFRAN — REAL EXTRACTOR UAT-01 CORRECTIVE IMPLEMENTATION REPORT

**Date:** 2026-11-26  
**Target Environment Safety:** Zero mutations to live PROD (`swratbmclahjyekouned`), live DEV (`gykrbpykjhpyrdrinkuk`), live Supabase Storage, or saved batch directory `Extracts/batches/batch-2026-11-26T11-46-31-4537cc/`. Zero Gemini API calls, zero new SQL migrations (frozen Schema `020`), and zero B1 prompt modifications.

---

## 1. Root Causes Identified

1. **Secondary Duplicate Reconciliation False Collisions & Phantom Replay Diffs (§2)**
   - Same-retailer, same-validity offers on equivalent physical sizes (e.g. decomposed oil siblings `Sunny Sunflower Oil 1.5L` `leaflet-001_p001_001::1` vs `Sharooq Sunflower Oil 1.5L` `leaflet-001_p001_001::2`) collided in secondary reconciliation whenever secondary structural comparison ignored brand/variant/form/packaging asymmetry, treated missing brand/variant as neutral equality, or failed to evaluate `KNOWN_OPTIONS_OR_FLAVORS` / multibuy / factory-bonus differences and intra-batch Tier 3 conflicts symmetrically between preflight and commit.
   - English-only items (`titleAr === null/empty`) previously cross-filled `offer.titleEn` into `titleAr` during `buildCandidateSnapshotFromUnifiedOffer`, producing phantom `title_ar` diffs on no-op replay checks.

2. **Decomposed Single-SKU Blocking & Representative Crop Misrouting (§3)**
   - Individual child items split from a shared promotional card (`decomposedChildIndex != null`) could still inherit parent `isAssortment` / `decomposed_shared_promo_parent` / multi-`sub_items` assortment blocking in `productIdentityPolicy.ts`, `nonCatalogPublicationPolicy.ts`, and `batchOrchestrationService.ts`, or lose `imageSubjectScope: 'representative_assortment'` when sharing the parent promotional crop (risking shared card images being saved to `product_images`).

3. **Model-Code Trailing Slash False Ambiguity & Review Edit Tracking (§4)**
   - `cleanNonAlternativeSlashes` and `hasSemanticSlash` misclassified appended model codes preceded by whitespace (such as `Single Soild Hot Plate /F013`) as multi-option alternatives, while preserving true alternatives (`F013 / F014`, `Apple / Orange`, `طماطم / خيار`).
   - `updateBatchOfferFields` and reloaded `UnifiedBatchOffer` records needed minimal diff-only `operatorEditedFields` population without mutating `originalOcrSnapshot`, and `UnifiedBatchOffer` in `src/shared/types/batchExtraction.ts` was missing the `operatorEditedFields?: string[]` property.

4. **Geographic Metadata Precedence & Future-Branch Ads (§5)**
   - In saved `batch-2026-11-26T11-46-31-4537cc/batch-manifest.json`, `leaflet-002` (`makkah-hypermarket-796807482-jeddah.pdf`) captured `evidenceByField.locationScope.evidenceText = "Jeddah"` on page 1 and `detectedCities: ["Jeddah"]`, yet ended up with `locationScope: "national"` (`Location (National assumed)`) because `default_national` was allowed to override explicit narrower evidence.
   - Multi-page Vision inspection needed explicit exclusion of `"OPENING SOON"` / `"coming soon"` / `"قريباً"` future branch ads (e.g., Makkah page 4 `Rabwah, Riyadh`) via `stripNonApplicableBranchClauses()` while still surfacing `geographicNotice` and clearing `locationHint` on genuine active multi-city conflicts.

5. **Duplicate Retailer Creation Across Transliterations (§6)**
   - Pending retailer `Nukhba Markets` / `أسواق النخبة` (`bdfa16a6-188c-41d7-9fde-53760f1cb3d2` on `leaflet-001`) bypassed matching against canonical `Al Nokhba Markets` (`e42b923f-5682-4a55-9650-0bc4562c7c66`, slug `al-nokhba`), causing duplicate provisional creation risk instead of deterministic resolution or explicit near-match confirmation.

6. **Publication Latency & Telemetry Bottlenecks (§7)**
   - Confirm-stage publication re-ran preflight checks even after fresh UI preflight (`Confirm Publication`), re-checked storage bucket existence/visibility repeatedly inside per-offer loops without per-op caching, uploaded duplicate shared crops serially, executed per-offer `reconcileOffersAgainstDatabase` calls, queried `information_schema.columns` inside the TX offer loop, and lacked live `matching:publicationProgress` telemetry and `performanceSummary` timing persistence.

7. **Journal & Undo Gap for `brands` and `brand_aliases` (§8)**
   - `CatalogPublicationService` did not journal inserted/reused `brands` records (via `(xmax = 0) AS _was_inserted`) and `publicationJournalAndUndoService.ts` did not handle dependency warnings or safe ref-count-checked deletion for `brands` and `brand_aliases` during Undo.

---

## 2. Modified Files & Key Symbols

| Area | File | Key Symbols & Changes |
|---|---|---|
| Secondary Reconciler | `src/main/db/prePublicationDuplicateReconciler.ts` | `CandidateOfferSnapshot`, `buildCandidateSnapshotFromUnifiedOffer` (stopped English->Arabic fallback), `hasSecondaryLogicalConflict`, `candidateSnapshotToExistingRowLike`, `reconcileOffersAgainstDatabase` (`preloadedTableColsMap`, schema-era-safe `brands`/`products` selects) |
| Identity & Slash Policy | `src/main/db/productIdentityPolicy.ts` | `cleanNonAlternativeSlashes` (`(?=[A-Za-z]*\d)` trailing `/CODE` cleanup), `hasSemanticSlash`, `evaluateIdentitySufficiency` (`isDecomposedChild` bypasses assortment inheritance) |
| Non-Catalog Policy | `src/shared/utils/nonCatalogPublicationPolicy.ts` | Guarded `v3RetentionMode === 'decomposed_shared_promo_parent'` with `!isDecomposedChild` (`assessOfferPublicationOutcome`) |
| Batch Orchestration | `src/main/batch/batchOrchestrationService.ts` | `discoverDraftMetadataAfterExtraction`, `applyPackageMetadataDiscovery`, `runTargetedVisionForLeaflet` (explicit geo overrides `default_national`), `updateBatchOfferFields` (changed-only `operatorEditedFields`, untouched `originalOcrSnapshot`), `getUnifiedBatchOffers`, `isAssortment`, `preserveRepresentativeScope` |
| Targeted Vision Metadata | `src/main/metadata/targetedMetadataVisionService.ts` | `TARGETED_METADATA_SYSTEM_INSTRUCTION`, `stripNonApplicableBranchClauses`, `analyzeExplicitGeographicScope`, `mergeProcessedStep`, `resolveRetailerCandidate` (`findMatchingCatalogSupermarket`) |
| Supermarket Matching & UI | `src/shared/utils/supermarketCandidateUtils.ts` & `src/renderer/src/components/batch/UnifiedBatchPreview.tsx` | `SUPERMARKET_SYNONYMS` (`Al Nokhba` / `Nukhba` / `أسواق النخبة`), `normalizeRetailerPhoneticSkeleton`, `findMatchingCatalogSupermarket`, `findNearMatchingCatalogSupermarkets`, `buildPendingSupermarketCatalogEntry` (`forceCreateDistinct`, `nearMatches`), Step 3A Retailer editor & Add New Supermarket modal near-match UI warnings |
| Shared Types & IPC/UI Telemetry | `src/shared/types/batchExtraction.ts`, `src/shared/types/catalogMatching.ts`, `src/main/ipc/catalogMatchingIpc.ts`, `src/preload/index.ts`, `src/preload/index.d.ts`, `src/renderer/src/components/batch/ProductMatchingReview.tsx` | `UnifiedBatchOffer.operatorEditedFields`, `PublicationPerformanceSummary`, `PublicationProgressEvent`, `matching:publicationProgress`, `onPublicationProgress`, `precomputedPreflight` reuse |
| Publication Service | `src/main/db/catalogPublicationService.ts` | `CatalogPublicationService.publishApprovedCatalogBatch`: near-match retailer guard (`findNearMatchingCatalogSupermarkets`), cached bucket validation (`<= 3`), content-addressed dedup + bounded 4-worker concurrent storage uploads with `Promise.allSettled` rollback, `representative_assortment` blocking `product_images`, cached `brand` lookup + `(xmax = 0) AS _was_inserted` journaling, single batched `reconcileOffersAgainstDatabase` in TX with `preloadedTableColsMap`, `performanceSummary` saved in `publication_operations.storage_summary` |
| Journal & Undo | `src/main/db/publicationJournalAndUndoService.ts` | Added `'brands'` & `'brand_aliases'` to `loadTableColumnsMap`, post-state checks, dependency warnings (`Shared brand(...)`), and safe conditional deletion when zero references exist across `products`, `offers`, `brand_aliases` |
| New Verification & Benchmark | `src/main/db/__tests__/uat01CorrectiveImplementation.test.ts` | 6 offline + PGlite Schema `020` integration tests using cloned `batch-2026-11-26T11-46-31-4537cc` data |

---

## 3. Isolated PostgreSQL 18.3 Schema 020 Benchmark (BEFORE vs AFTER)

Executed using isolated PostgreSQL 18.3 (`wifran_prod_rehearse_020`, Schema `020`, port `55432`) via `scratch/benchmark-uat01-pg18.mts` on the real **25-selected-offer UAT-01 workload** from `batch-2026-11-26T11-46-31-4537cc` with `45 ms` simulated HTTP latency per Supabase Storage API call:

| Metric | BEFORE (Simulated Legacy Path) | AFTER (Optimized `publishApprovedCatalogBatch`) | Observed Impact |
|---|---:|---:|---|
| Preflight Execution | `487 ms` (preflight twice pattern) | `138 ms` single preflight (`preflightDurationMs: 0`, `preflightReused: true`) | Redundant confirm preflight eliminated |
| Storage Staging Duration | `9,815 ms` | `2,071 ms` | **~4.74x faster** (`78.9%` reduction) |
| Bucket Validation Calls | `54` `bucketExists` / `50` `getBucketVisibility` | `bucketValidationCount: 3` (`5` `bucketExists`, `3` `getBucketVisibility`) | Per-op bucket caching (`<= 3` visibility validations) |
| Content-Addressed Dedup Reuse | `0` (`50` `objectExists`, `42` uploads uncached/serial) | `8` shared crops reused (`57` `objectExists`, `57` bounded 4-worker uploads across all 25 offers) | Shared crop deduplication + 4-worker concurrency |
| DB Reconciliation Calls | `25` per-offer calls (`txMs: 241 ms`) | `1` batched call in TX (`dbTransactionDurationMs: 849 ms` for all 25 offers + images + brands + journal) | Single batched TX reconciliation (`dbReconciliationCallsCount: 1`) |
| Finalization | — | `9 ms` | — |
| **Total Wall-Clock** | **`10,543 ms`** | **`2,932 ms` inside publish (`3,070 ms` incl. 1x preflight)** | **~3.43x total speedup (`70.9%` faster)** |
| **UAT-01 Publication Outcome** | Sharooq 1.5L conflicted (`24/25`) | **`25/25` inserted, `0` conflicts**, `10` provisional products, `15` non-catalog offers | **Sharooq 1.5L published alongside Sunny & Hayat** |
| **Post-Publish Undo Verification** | N/A | `previewBlockedReasons: []`, `undoSuccess: true`, **`postUndoBrands: 0`**, **`postUndoOffers: 0`**, canonical `Al Nokhba Markets` (`al-nokhba`, `e42b923f-5682-4a55-9650-0bc4562c7c66`) intact | Clean full reversal without duplicate supermarket |

*(Note: during benchmark teardown/queries, `pg@8` emitted a non-fatal Node deprecation warning `Calling client.query() when the client is already executing a query` on a shared `pg.Client`; benchmark exited `0` cleanly.)*

---

## 4. Build, Typecheck & Regression Verification Results

Ran after the final edits:
- **`npm run typecheck`** (`tsc --noEmit -p tsconfig.node.json && tsc --noEmit -p tsconfig.web.json`): **PASSED** (exit `0`).
- **`npm run build`** (`electron-vite build`): **PASSED** in `2.04s` after all production source & UI edits (`typecheck` re-verified `exit 0` after the subsequent `uat01CorrectiveImplementation.test.ts` timeout annotation edit).
- **Sequential Post-Final-Edit Focused Run** (`npx vitest run --no-file-parallelism src/main/db/__tests__/uat01CorrectiveImplementation.test.ts src/main/metadata/__tests__/automaticMetadataDiscoveryUat005jFix03.test.ts`):
  - `src/main/db/__tests__/uat01CorrectiveImplementation.test.ts`: **6/6 PASSED** (`6.85s`)
  - `src/main/metadata/__tests__/automaticMetadataDiscoveryUat005jFix03.test.ts`: **6/6 PASSED** (`28.49s`)
- **19-Suite Targeted Parallel Regression Run** (`npx vitest run ...`, `126` tests total):
  - **16/19 test files PASSED** (`119/126` tests passed):
    - `optionAPlusPreDeployStabilization.test.ts` (6/6)
    - `optionAPlusFinalAcceptance.test.ts` (all passed)
    - `optionAPlusNormalizationAndReplay.test.ts` (all passed)
    - `finalSchemaFreezeAndReadiness.test.ts` (all passed)
    - `preDeploymentVerification008.test.ts` (all passed)
    - `publicationJournalAndUndo008.test.ts` (3/3)
    - `streamlinedPublicationSafety.test.ts` (2/2)
    - `postgresConcurrency008.test.ts` (1/1)
    - `uatPrePublicationSafetyVerification.test.ts` (4/4)
    - `arabicRetailerPersistenceAndPublishSafety.test.ts` (5/5)
    - `reviewTriageAndNormalization.test.ts` (23/23)
    - `supermarketCandidateUtils.test.ts` (10/10)
    - `wifranExtractorIdentity001.test.ts` (20/20)
    - `addNewSupermarketPrefillUat001.test.tsx` (9/9)
    - `streamlinedPublicationWorkflow.test.tsx` (2/2)
    - `uatFix08UiAndRecovery.test.tsx` (3/3)
  - **Failures in 19-suite parallel run (`3` files, `7` assertions):**
    1. `uat01CorrectiveImplementation.test.ts` (2 PGlite `5000ms` timeouts under 19-suite parallel CPU load — resolved by explicit `30000ms` PGlite timeouts and verified **6/6 PASSED** in sequential post-edit run above).
    2. `automaticMetadataDiscoveryUat005jFix03.test.ts` (3 `5000ms` timeouts + Windows `EBUSY` temp cleanup under parallel load — verified **6/6 PASSED** in sequential run above).
    3. `leafletMetadataUatHardening.test.ts` (**2 pre-existing legacy Rev1 failures**, Scenarios 7 & 8 at lines 484 and 531: `mapPageOfferToCanonical` returned `'skip_or_quarantine'` instead of `['publish', 'publish_but_exclude_from_comparison']` in untouched Rev1 pipeline code).

---

## 5. Preservation Checks (§9)

Verified explicitly in `uat01CorrectiveImplementation.test.ts` (Test `9 & 10`), `optionAPlusPreDeployStabilization.test.ts`, and `optionAPlusFinalAcceptance.test.ts`:
- Multibuy (`Roaya 2 × 500g`): `computeAuthoritativeUnitPricing` preserves `basisEstablished: true`, positive derived unit price, and `resolveEffectiveIndivisibleSaleUnit(roaya) === true`.
- Multipacks (`Maggi 12 × 8g`, `Americana 12 × 44g`, Al Safi `12 × 1L` compatibility): indivisible manufacturer pack pricing and pack attributes remain intact.
- Original-price / discount comparison denominator rules and normalized Schema `020` calculations remain completely intact.

---

## 6. Environment & Process Cleanliness Confirmations (§10 & §11g)

- **Gemini API Calls:** None (`0`).
- **New SQL Migrations:** None (`0`); Schema `020` remains frozen.
- **PROD / DEV / Live Storage:** Untouched (read-only zero-mutation verification).
- **Saved UAT-01 Batch (`Extracts/batches/batch-2026-11-26T11-46-31-4537cc/`):** Verified all files retain original `26/11/2026 14:43–15:20` timestamps (`batch-manifest.json` `33,954` bytes at `15:20:14`).
- **PostgreSQL 18.3 Daemon Cleanup:** Stopped cleanly via `pg_ctl.exe stop -m fast`; `Get-Process -Name postgres` confirmed **zero** active `postgres` processes.

---

## 7. Operator Procedure: Fix Makkah Geography Metadata & Safely Test Remaining Sharooq Offer

> Do not run unrequested PROD mutations. Follow these steps in the Extractor UI only when ready to test against PROD:

1. **Pre-check / Backup Awareness:** Confirm `batch-2026-11-26T11-46-31-4537cc` loads in read-only history/preview mode and inspect `Settings` -> `Database Context` (`PRODUCTION_UI`).
2. **Correct Makkah Hypermarket (`leaflet-002`) Geographic Scope before re-publication:**
   - Open Batch `batch-2026-11-26T11-46-31-4537cc` -> **Step 3A (Leaflet Metadata & Review)** and select `leaflet-002` (`makkah-hypermarket-796807482-jeddah.pdf`).
   - Change **Location Scope** from `National` (`locationScope: 'national'`) to **`Jeddah`** (matching `evidenceByField.locationScope.evidenceText = "Jeddah"` printed on Page 1), and verify/save metadata so `locationScope: 'city'`, `locationLabel: 'Jeddah'`, and `cityId` populate cleanly. (Any `"OPENING SOON ... Rabwah, Riyadh"` notice on Page 4 is now ignored on fresh extraction/discovery.)
3. **Align `leaflet-001` (`prime-supermarket-471808202-jeddah.pdf`) Retailer with Canonical `Al Nokhba Markets`:**
   - In Step 3A for `leaflet-001`, switch the pending retailer (`Nukhba Markets` / `bdfa16a6-...`) to the canonical existing supermarket **`Al Nokhba Markets`** (`al-nokhba`, `e42b923f-5682-4a55-9650-0bc4562c7c66`) using the Step 3A near-match selector warning (avoiding any duplicate retailer row).
4. **Verify & Publish Remaining Sharooq Offer (`leaflet-001_p001_001::2`) or Re-Test Publication:**
   - Proceed to **Step 4 (`ProductMatchingReview`)**, select the deferred `Sharooq Sunflower Oil 1.5L` offer (`leaflet-001_p001_001::2`) alongside `Sunny` and `Hayat`, run single preflight (`Confirm Publication`), inspect `0` false conflicts, and click **Confirm & Publish** while observing live `matching:publicationProgress` updates.
   - Note: Re-publishing updated metadata (`Jeddah` on `leaflet-002`) can optionally be re-tested cleanly in an Undo/re-publish cycle or as a new batch publication once verified.

---

## 8. Expected Behavior & Limitations of Undo for Historical Operation `c079920a-1ae5-4340-b6b5-1ab6085e72d3`

- **What Undo DOES revert cleanly for historical op `c079920a-1ae5-4340-b6b5-1ab6085e72d3`:**
  - All journaled records written by that operation that already appear in its saved publication journal (`offers`, `offer_sources`, `offer_status_history`, `offer_display_images`, `product_images`, newly created `products`, any newly created `supermarkets` created by that operation if unreferenced elsewhere, and uploaded storage objects tracked in the operation's storage manifest).
- **Known Limitation for Historical Op `c079920a-1ae5-4340-b6b5-1ab6085e72d3` (`brands` & `brand_aliases`):**
  - Because op `c079920a-1ae5-4340-b6b5-1ab6085e72d3` executed **before** the §8 fix, its saved pre-fix publication journal file does **not** contain `brands` or `brand_aliases` mutation entries.
  - Consequently, running Undo on historical op `c079920a-1ae5-4340-b6b5-1ab6085e72d3` will cleanly roll back all offers, provisional products, images, and storage objects recorded in its journal, **but any `brands` rows newly inserted during `c079920a` are not tracked in that historical journal** (and will stay as harmless unreferenced catalog rows unless manually cleaned up).
- **Behavior for All NEW Publications After This Fix:**
  - Every new `publishApprovedCatalogBatch` execution journals created/reused `brands` via `(xmax = 0) AS _was_inserted` and `brand_aliases` mutations.
  - `previewUndoLastPublish` emits non-blocking warnings when a journaled brand is still referenced by unrelated catalog rows (`Shared brand(...) remains referenced by unrelated catalog records and will be preserved`), and `undoLastPublish` deletes exclusively created `brands` with zero references in `products`, `offers`, and `brand_aliases` while preserving shared brands.

---

## 9. Status

**Implementation, isolated PG 18.3 Schema `020` benchmark, `typecheck`, `build`, and regression checks are COMPLETE. Awaiting operator UI / PROD UAT testing.**
