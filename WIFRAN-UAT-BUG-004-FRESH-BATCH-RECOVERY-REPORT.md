# WIFRAN — UAT BUG 004: Fresh Hybrid V3 Batch Finalization, Metadata Discovery & Review Synchronization Report

## A. Forensic Root-Cause Analysis (`batch-2026-11-25T01-24-48-01b933`)

Observed against `Extracts/batches/batch-2026-11-25T01-24-48-01b933` (`danube-74803991-jeddah.pdf`, 118 pages, selected pages `[67, 68]`, Hybrid V3 @ 400 DPI, `gemini-3.8-flash` MEDIUM Vertex AI Flex):

1. **Why Step 3 Initially Displayed 0 Offers & Unsynced Retailer:**
   - `BatchOrchestrationService.getUnifiedBatchOffers()` skipped every leaflet whose top-level `leaflet.status !== 'completed'` (`src/main/batch/batchOrchestrationService.ts`), even after all selected B1 pages (`[67, 68]`) had already completed and persisted all 24 offers to `staged-draft.json`.
   - `BatchOrchestrationService.runBatch()` ran `discoverDraftMetadataAfterExtraction()` (resolving Danube `c2cc16c2-0004-4444-b000-c00000000004`) in memory and then entered the 198-second `runAutomaticExceptionRecoveryPass()` (on `leaflet-001_p067_011`) **before** calling `saveBatchManifestAtomic(manifest)` or marking `leaflet.status = 'completed'`. During that window (and if interrupted post-extraction), disk `batch-manifest.json` remained at `status: 'extracting'` / `leaflet.status: 'processing'` / `retailer: null`, `BatchProgressDashboard.canPreview` (`totals.completedPdfs > 0`) stayed hidden, and `hybridV3BatchProcessor` left `"retailer": "Unverified Retailer"` in `hybrid_v3_results/page_*.v3.json`.
   - Furthermore, `revalidateOfferItem()` (`src/shared/utils/offerRevalidation.ts`) previously skipped `existingConflicts` `'EN_AR_WEIGHT_VOLUME_CONFLICT'` whenever `detectEnArUnitVolumeConflict()` only saw title strings, which could erase B1 visual/packaging conflicts such as `leaflet-001_p067_011` (`Président Cheddar Cheese Jar` 870g vs 450g) when loaded into Step 3.

2. **Why `Add New Supermarket` Prefilled `Danube` Despite Catalog Existence:**
   - Offline filename hints (`danube-74803991-jeddah.pdf`) were blocked by `disableFilenameHints: true` without a known-catalog-only exception for post-extraction discovery.
   - `resolveAddNewSupermarketPrefill()` (`src/shared/utils/supermarketCandidateUtils.ts`) returned `Danube` (`leaflet_detected` / `filename_suggestion`) for prefilling the creation dialog even when an identical confirmed record (`c2cc16c2-0004-4444-b000-c00000000004`) already existed in `MASTER_SUPERMARKETS` / `catalogSupermarkets`.

3. **Why Metadata Vision Inspected `[1, 67, 68]` & Hit `RECITATION` on p.67:**
   - Offline inspection on `Leaflets/danube-74803991-jeddah.pdf` (`[1, 118]`) confirmed `0` embedded searchable text chars (`hasSearchableText: false`, image-only raster PDF).
   - `prepareMetadataVisionImages()` (`src/main/metadata/pdfCoverMetadataExtractor.ts`) constructed `compositePages` exclusively from `selectedPages` (`[67, 68]`), ignoring `totalPages` (`118`, Last Page / back cover).
   - `TargetedMetadataVisionService.executeTargetedVision()` (`src/main/metadata/targetedMetadataVisionService.ts`) sent generic prompts requesting all metadata fields on interior pages even when only `validity` remained unresolved.

4. **Geographic Scope (`<WEST>`):**
   - Printed `<WEST>` banners are already preserved cleanly via `geographicNotice: 'Unrecognized printed geographic scope ("WEST") — select supported scope manually.'` with `locationScope: null` (never guessed as `Jeddah` or collapsed to `national`). `getUnifiedBatchOffers()` was updated so it never overrides `geographicNotice`-blocked leaflets back to `'national'`.

5. **Cost & Telemetry Accounting (`gemini-cost-ledger.json` vs UI):**
   - The saved Danube ledger contains 5 entries totaling `$0.04559660`:
     - Page 67 B1 (`vertex_ai`, `gemini-3.8-flash`): `$0.01698749`
     - Page 68 B1 (`vertex_ai`, `gemini-3.8-flash`): `$0.01633311`
     - Page 1 Metadata Vision (`vertex_ai`, `gemini-3.8-flash`): `$0.00122774`
     - Page 67 Metadata Vision `RECITATION` failure (`vertex_ai`, `gemini-3.8-flash`): `$0.00470026`
     - *(4-call subtotal = `$0.03924860`)*
     - Plus Call 5 (`leaflet-001_p067_011`, `b2_selective_crop` / `hydrogen_high_conflict_resolution`, `gemini-4-hydrogen`, `gemini_developer`, failed): `$0.00634800`
   - `GeminiCostLedgerService.computeCostSummary()` previously folded out-of-scope `metadata_discovery` Page 1 calls into `pageAttemptSetByLeaflet` and `perPageMap`, creating a phantom `Page 1: In Progress (0 offers)` row and inflating `pagesAttempted` from `2` to `3`.
   - `ExtractionCostSummaryCard.tsx` hardcoded literal `"Developer API {verifiedActualTier}"` instead of checking `actualProvider` (`Vertex AI FLEX` vs `Vertex AI → Developer API FLEX`), and did not surface read-only Prompt/Schema/B2 Prompt version metadata.
   - `hybridWorkflowOrchestrator.ts` & `ImportPage.tsx` fell back to `'gemini-4-hydrogen'` in several places instead of `provider.model` / `resolveB1ModelConfig()`.

6. **Image Selection & Routine B2 Reporting:**
   - `hybridV3BatchProcessor.ts` checked raw `quarantineReasons.length === 0` and `overallStatus !== 'quarantined_conflict'` **before** filtering deferred leaflet-level codes (`MISSING_CRITICAL_OFFER_DATES`, `MISSING_SUPERMARKET_PROVENANCE`, `INVALID_LOCATION_SCOPE`), causing 22/24 clean cards with valid `productThumbLocalPath` to save `selectedImageSource: 'none'` on disk in `staged-draft.json`.
   - `hybridWorkflowOrchestrator.ts` marked B2-skipped cards on routine MVP runs (`enableDiagnosticB2CropVerification = false`) with `cropStatus: 'skipped_budget'` and `cropsSkippedBudgetCount++` instead of distinguishing policy-disabled routine B2 (`skipped_policy` / `cropsSkippedPolicyCount`).

---

## B. Implemented Fixes

### Backend & Shared Logic
- [`src/main/batch/batchOrchestrationService.ts`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/main/batch/batchOrchestrationService.ts)
  - Added `runningBatches` tracking and `reconcileStalledManifestOnLoad()` inside `loadBatchManifest()` to finalize stalled post-extraction batches offline (`$0` AI cost, zero Ghostscript launches when metadata discovery already completed) and reconcile `pagesProcessed`, `offersCount`, catalog retailer matching (`MASTER_SUPERMARKETS`), and ledger costs.
  - Persists discovered metadata (`saveBatchManifestAtomic`) before `runAutomaticExceptionRecoveryPass()` runs.
  - Added `allowCatalogRetailerFilenameMatch: true` post-extraction so catalog retailers (e.g., `Danube` / `الدانوب`) resolve automatically without inferring dates or city scopes from filenames, and synced resolved retailer names into `hybrid_v3_results/page_*.v3.json`.
  - Updated `getUnifiedBatchOffers()` to load staged drafts when extracted pages/offers exist even if `leaflet.status === 'processing'` and preserve `locationScope: null` when `geographicNotice` indicates unresolved ambiguity (`<WEST>`).
- [`src/main/batch/hybridV3BatchProcessor.ts`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/main/batch/hybridV3BatchProcessor.ts)
  - Filtered deferred leaflet-level quarantine codes before evaluating `canUseProductThumbForCatalogSku`, so valid clean single-SKU items persist `selectedImageSource: 'product_thumb'` on disk even before leaflet dates are confirmed, while genuine item-level conflicts remain blocked.
- [`src/shared/utils/offerRevalidation.ts`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/shared/utils/offerRevalidation.ts)
  - Preserves unedited, unconfirmed `EN_AR_WEIGHT_VOLUME_CONFLICT` and `EN_AR_PACK_COUNT_CONFLICT` flags (e.g. `Président` 870g vs 450g) during dynamic revalidation until an operator edits or confirms resolution.
- [`src/main/metadata/pdfCoverMetadataExtractor.ts`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/main/metadata/pdfCoverMetadataExtractor.ts), [`src/main/metadata/leafletMetadataService.ts`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/main/metadata/leafletMetadataService.ts), [`src/main/metadata/targetedMetadataVisionService.ts`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/main/metadata/targetedMetadataVisionService.ts)
  - Stage A inspects both Page 1 and Last Page (`totalPages`) embedded PDF text; Stage B (`includeLastPage: true`) prioritizes `[1, totalPages, ...selectedInterior]` for multi-page PDFs and restricts 1-page PDFs to `[1]` only; Stage C prompts target only `unresolvedFields` within strict `maxAttempts = 2`.
- [`src/main/ocr/geminiCostLedgerService.ts`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/main/ocr/geminiCostLedgerService.ts), [`src/main/ocr/hybrid/hybridWorkflowOrchestrator.ts`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/main/ocr/hybrid/hybridWorkflowOrchestrator.ts), [`src/main/ocr/hybrid/hybridGeminiLiveProvider.ts`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/main/ocr/hybrid/hybridGeminiLiveProvider.ts), [`src/shared/types/costAccounting.ts`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/shared/types/costAccounting.ts), [`src/shared/types/hybridExtractionV3.ts`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/shared/types/hybridExtractionV3.ts)
  - Excluded non-extraction `metadata_discovery` pages from extraction `perPage` / `pagesAttempted` while retaining all MV call costs and failure statuses in ledger totals.
  - Added `actualProvider`, `fallbackActivated`, `actualModel`, `b1PromptVersion`, `b1SchemaVersion`, and `b2PromptVersion` tracking (`null` when absent from historical ledgers — never fabricated).
  - Replaced `skipped_budget` on routine policy-disabled B2 runs with `skipped_policy` / `cropsSkippedPolicyCount` and corrected `'gemini-4-hydrogen'` model fallbacks to `'gemini-3.8-flash'` / `provider.model`.
- [`src/shared/utils/supermarketCandidateUtils.ts`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/shared/utils/supermarketCandidateUtils.ts)
  - Prevented `resolveAddNewSupermarketPrefill()` from prefilling names that already match a confirmed non-pending catalog entry (such as `Danube`), returning `existingCatalogMatch` + notice instead while keeping unrecognized retailers (`Makkah Hypermarket`) prefilled cleanly.

### Renderer / UI
- [`src/renderer/src/components/batch/ExtractionCostSummaryCard.tsx`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/renderer/src/components/batch/ExtractionCostSummaryCard.tsx): Renders `Vertex AI {TIER}` / `Vertex AI → Developer API {TIER}` / `Developer API {TIER}` based on actual recorded provider and displays read-only `B1 Prompt`, `B1 Schema`, and `B2 Crop Prompt` status (marking absent historical values as `Unavailable` / `Not executed (policy disabled)`).
- [`src/renderer/src/components/batch/BatchProgressDashboard.tsx`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/renderer/src/components/batch/BatchProgressDashboard.tsx): Enables Step 3 preview when `totals.completedPdfs > 0 || totals.totalOffers > 0`.
- [`src/renderer/src/components/batch/UnifiedBatchPreview.tsx`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/renderer/src/components/batch/UnifiedBatchPreview.tsx): Surfaces `Select Existing {Supermarket}` one-click shortcut when `Add New Supermarket` detects a confirmed catalog match (`existingCatalogMatch`).
- [`src/renderer/src/pages/ImportPage.tsx`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/renderer/src/pages/ImportPage.tsx): Uses `resolveB1ModelConfig(startOpts?.b1ModelSelection).model` instead of hardcoded `'gemini-4-hydrogen'`.

### Tests Added / Extended
- [`src/main/batch/__tests__/uatBug004FreshBatchRecovery.test.ts`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/main/batch/__tests__/uatBug004FreshBatchRecovery.test.ts) (4 tests, isolated temp copy of Danube batch, 0 live AI calls)
- [`src/renderer/src/components/batch/__tests__/extractionCostSummaryUi.test.tsx`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/renderer/src/components/batch/__tests__/extractionCostSummaryUi.test.tsx)
- [`src/renderer/src/components/batch/__tests__/addNewSupermarketPrefillUat001.test.tsx`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/renderer/src/components/batch/__tests__/addNewSupermarketPrefillUat001.test.tsx)

---

## C. Constraints & Safety Compliance

- **Zero live Gemini / Vision calls executed** during investigation, fixes, or verification.
- **Zero Supabase writes, zero auto-publication, zero DB schema migrations.**
- **B1 Prompt R2 (`extraction_v3_b1_opt_r2`) and B1 Schema (`wifran.extractor.card/3.0`) preserved untouched.**
- **Saved Danube batch `Extracts/batches/batch-2026-11-25T01-24-48-01b933` preserved untouched** on disk; recovery tests operated strictly on an isolated `os.tmpdir()` clone.

---

## D. Post-Edit Verification Results

1. **TypeScript & Electron Vite Build (`npm run typecheck; if ($?) { npm run build }`):**
   - `tsc --noEmit -p tsconfig.node.json`: **Passed (0 errors)**
   - `tsc --noEmit -p tsconfig.web.json`: **Passed (0 errors)**
   - `electron-vite build` (main + preload + renderer): **Passed (exit code 0)**
2. **Targeted Vitest Regression Suites (`npx vitest run ...` — 10 test files, 64 tests):**
   - `src/main/batch/__tests__/uatBug004FreshBatchRecovery.test.ts`: **4/4 passed**
   - `src/renderer/src/components/batch/__tests__/extractionCostSummaryUi.test.tsx`: **8/8 passed**
   - `src/renderer/src/components/batch/__tests__/batchCrashRecoveryAndIsolation.test.tsx`: **4/4 passed**
   - `src/renderer/src/components/batch/__tests__/addNewSupermarketPrefillUat001.test.tsx`: **9/9 passed**
   - `src/main/metadata/__tests__/automaticMetadataDiscoveryUat005jFix03.test.ts`: **6/6 passed**
   - `src/main/batch/__tests__/arabicRetailerPersistenceAndPublishSafety.test.ts`: **5/5 passed**
   - `src/main/batch/__tests__/uatBug002UnbrandedAndBlanketSafety.test.ts`: **11/11 passed**
   - `src/main/batch/__tests__/uatBug003Step4MatchingEligibility.test.ts`: **3/3 passed**
   - `src/main/batch/__tests__/primeUat001IntegrityFixes.test.ts`: **9/9 passed**
   - `src/main/batch/__tests__/postExtractionUnblockingAndImages.test.ts`: **5/5 passed**
   - **Total across 10 files: 10/10 files passed, 64/64 tests passed (exit code 0).**
3. *(Note on pre-existing unedited suites from prior optimization/migration milestones: earlier spot checks on `hybridV3OptimizationAndCostAccounting.test.ts` and `primeFinalCorrectionsRegression.test.ts` retain pre-existing assertions tied to legacy R1 prompt text, `alnokhbah-sim.pdf` timestamp check, archival parent format, and legacy Developer API / `HIGH` routing expectations that predate R2 promotion and Vertex AI Flex routing.)*
