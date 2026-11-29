# WIFRAN — FINAL UAT STABILIZATION: API ACCOUNTING INTEGRITY & STREAMLINED PUBLICATION WORKFLOW REPORT

**Date:** 2026-11-25  
**Scope:** Part A (API Usage Accounting Integrity), Part B (Streamlined Publication Workflow), Part C (Targeted Verification & Regression Alignment), and Live Danube Preservation Audit  
**External Mutation Policy:** Zero live Gemini calls, zero live Supabase DB/storage writes/undos, and zero mutations to live Danube batch `batch-2026-11-25T01-24-48-01b933`.

---

## Executive Summary

All requirements for Final UAT Stabilization (Parts A, B, and C) are implemented and verified:

1. **API Usage Accounting Integrity (Part A):** Failed, truncated (`MAX_TOKENS` / `RECITATION`), malformed JSON, schema-invalid, tier-mismatch (`PROVIDER_TIER_MISMATCH`), network/deadline, and aborted calls now preserve full request telemetry (`finishReason`, `apiProvider`, requested vs actual `serviceTier`, `usageMetadata`, token counts, timestamps, raw response archive path, and actual `promptVersion`/`schemaVersion`) prior to throwing or fallback routing. Network/timeout/abort errors record `unavailable_unknown` with `measuredCostUsd: null` so unknown spend is never guessed or added to verified totals.
2. **Accurate Classification, Retry Semantics & Danube Telemetry (Part A):** Non-B1 operations in `hybridGeminiLiveProvider.ts` now classify as `b2_selective_crop` (`crop`) and `other_gemini` (`page_context`). `geminiCostLedgerService.ts` isolates retries strictly by operation class (Metadata Vision, B2 crops, and Hydrogen recovery never inflate `b1Retries`), recovers real Hydrogen duration from timestamps (`batchOrchestrationService.ts` now records real duration rather than hardcoded `1000` ms), and hydrates Danube's historical B1 `promptVersion` (`extraction_v3_b1_opt_r2`) and `schemaVersion` (`wifran.extractor.card/3.0`) read-only without duplicating costs (`$0.04559660` across 5 entries).
3. **Streamlined Step 4 Publication Workflow (Part B):** Redundant `Authorize Production DB Publish` checkbox and standalone `Preflight & Reconcile DB` button are removed from Step 4 (`ProductMatchingReview.tsx`). Operators click a single **`🚀 Publish N Ready Offers`** button to run an automatic read-only database preflight (`readOnlyInspection: true`, zero DB/storage/journal mutations), review a **`Confirm Publication`** summary modal backed by single-use scoped tokens (`ScopedPublicationAuthorizationStore`), and explicitly click **`Confirm & Publish`** (or `Cancel`). In addition, a selective-publication `payloadFingerprint` collision bug in `catalogPublicationService.ts` and a `deferredCount` display mismatch in `ProductMatchingReview.tsx` were caught and fixed during verification.
4. **Typecheck, Production Build & Offline Tests (Part C):** `npm run build` (`tsc --noEmit -p tsconfig.node.json`, `tsc --noEmit -p tsconfig.web.json`, and `electron-vite build`) passed with exit code `0`, and all **18** targeted offline test suites (**111 tests total** across Node/OCR/Batch/IPC/Shared, Isolated PGlite, and React JSDOM UI) passed after the corresponding final edits.

---

## Part A — API Usage Accounting Integrity & Telemetry Fixes

### 1. Failed / Truncated / Malformed / Fallback Call Capture
- **`src/main/ocr/hybrid/hybridGeminiLiveProvider.ts`**
  - Added pre-parse telemetry & archive persistence (`captureResponseTelemetry`) and raw `_error.raw.json` archiving before validation or JSON parsing can throw on `MAX_TOKENS`, `RECITATION`, malformed JSON, schema violations, empty output with `usageMetadata`, or `PROVIDER_TIER_MISMATCH`.
  - Preserved full per-attempt `ledgerEntries` across primary/fallback execution with `retryOfRequestId` linking fallback attempts to their primary attempt, distinguishing measured usage from `unavailable_unknown` on network/timeout/abort errors.
  - Corrected `stageCategory` (`b1_full_page`, `b2_selective_crop`, `other_gemini`), `requestPurpose`, `sourceAnchor`, and mode-accurate `requestId` assignment instead of hardcoding `'b1_full_page'`.
  - Propagated actual `promptVersion` and `schemaVersion` directly onto every emitted ledger entry.
- **`src/main/ocr/exceptionRecoveryService.ts`**
  - Captures `startedAt`, `completedAt`, `durationMs`, `finishReason`, `actualTier`, `rawUsageMetadata`, token counts, and cost immediately before `JSON.parse` so malformed Hydrogen recovery responses retain measured cost and real elapsed duration.
- **`src/main/batch/batchOrchestrationService.ts`**
  - Replaced hardcoded `durationMs: 1000` on Hydrogen conflict recovery ledger recording with real elapsed duration (`aiResult.durationMs` / `Date.now() - recoveryItemStartMs`), plus `sourceOfferId`, `actualTier`, `finishReason`, and `rawUsageMetadata`.
- **`src/main/ocr/hybrid/hybridWorkflowOrchestrator.ts`**
  - Added unified `recordResponseLedgerAndGovernor` helper across B1 full-page, B2 crops, `page_context`, and bounded split-half recovery calls so every primary and fallback ledger entry is recorded individually and total attempt costs feed `HybridCostLatencyGovernor.recordExecution(...)`.

### 2. Cost Ledger Reconciliation & Read-Only Danube Recovery
- **`src/main/ocr/geminiCostLedgerService.ts`**
  - Ordered tier mismatch handling prior to `confirmedFlex || confirmedStandard` so tier mismatches never report false confirmed flex/standard status.
  - Updated `reconcileHistoricalArchives` and added read-only `resolveMatchedArchiveTelemetry` in `computeCostSummary` so existing `.raw.json` metadata (`promptVersion`, `schemaVersion`, `apiProvider`, `sourceOfferId`, elapsed duration recovery when `durationMs === 1000` and timestamp delta > `2000` ms) hydrates accurately in memory without mutating historical Danube ledger files or duplicating cost.
  - Fixed `retryAttempts` accounting so Metadata Vision, B2 crops, and Hydrogen recovery never inflate B1 retry counts.
- **`src/shared/types/costAccounting.ts` & `src/renderer/src/components/batch/ExtractionCostSummaryCard.tsx`**
  - Added `pricingAssumedTier`, `tierVerificationStatus`, per-page `metadataCostUsd`/`metadataCallsCount`/`b2CallsCount`/`recoveryCallsCount`/`fallbackAttempts`, and batch `hasUnconfirmedTier`/`pricingAssumptionNote` fields, surfaced cleanly in `ExtractionCostSummaryCard.tsx`.

### 3. Staged Draft Parent Preservation & Historical Prime Data Restoration
- **`src/main/batch/hybridV3BatchProcessor.ts`**
  - Updated `persistStagedDraft` to spread existing draft properties (`header` extras, `localPreviewPages`, and `archivalParents`) rather than overwriting parent linkage metadata on re-persist.
- **`Extracts/prime-supermarket-471805961-jeddah/staged-draft.json`**
  - Restored cleanly from `Extracts/prime-supermarket-471805961-jeddah/backup_uat002/staged-draft.json.orig` (SHA-256 `8df444ab2370205ac2034742f2d93c81dd4967210f715adf272ed6632db69da5`, `26` items and `2` authentic `archivalParents`).

---

## Part B — Streamlined Step 4 Publication Workflow & Safety Hardening

### 1. Scoped Single-Use Confirmation & Read-Only Preflight Backend
- **`src/main/db/scopedPublicationAuthorization.ts`** *(new)*
  - Implemented `ScopedPublicationAuthorizationStore` and `computePublicationScopeDigest` binding each preflight confirmation token to `{ batchId, targetContext, projectRef, scopeDigest, selectedOfferKeys, update/conflict overrides }` with single-use consumption and cancellation (`invalidate`).
- **`src/main/db/schemaCompatibilityService.ts`**
  - Added `connectivityVerified` flag on `SchemaCompatibilityReport` for fail-closed reporting vs network failures.
- **`src/main/ipc/catalogMatchingIpc.ts`, `src/preload/index.ts`, `src/preload/index.d.ts`**
  - Added `readOnlyInspection: true` preflight execution in `matching:publishApproved` without requiring `WIFRAN_PRODUCTION_PUBLICATION_AUTHORIZED=1` just to inspect readiness, strict token/target/digest enforcement prior to executing production writes, per-batch `inFlightPublicationBatches` concurrency lock (`PUBLICATION_ALREADY_IN_PROGRESS`), and `matching:cancelPublishConfirmation`.
- **`src/main/db/catalogPublicationService.ts`**
  - Added `readOnlyInspection` and `selectedOfferKeys` preflight support, and fixed a selective-publication bug in `computePublishPayloadFingerprint`: previously, `payloadFingerprint` included all batch offers without `selectedOfferKeys`, causing Wave 2 (a different ready-offer subset without field edits) to collide with Wave 1's idempotency key and return `idempotentReplay: true` instead of inserting Wave 2 offers.

### 2. Streamlined Step 4 & Advanced Settings Diagnostic UI
- **`src/renderer/src/components/batch/ProductMatchingReview.tsx`**
  - Replaced `Authorize Production DB Publish` checkbox and standalone `Preflight & Reconcile DB` button with the single **`🚀 Publish N Ready Offers`** button.
  - Added automatic preflight progress states (`Checking Readiness...`), selective ready-offer subset toggle (`Select Ready Subset`), `Confirm Publication` dialog (showing target database, project ref, ready/new/update/skip/conflict counts, and explicit `Cancel` vs `Confirm & Publish`), stale-confirmation invalidation `useEffect`, and Stage 5 `Publication Results` summary card.
  - Fixed Step 4 `Deferred (Needs Review / Blocked)` count and button deferred suffix so `needsReviewCount + blockedCount + deferredCount` stays consistent with `(N review · M blocked)` displayed alongside it.
- **`src/renderer/src/components/settings/PublicationHistoryRecoveryPanel.tsx`**
  - Added standalone **`Run Read-Only DB Preflight Diagnostic`** tool inside Advanced Settings with zero write authorization side effects.

---

## Part C — Verification, Test Alignment & Build Results

### 1. Live Danube Batch Preservation Verification
Verified read-only on `Extracts/batches/batch-2026-11-25T01-24-48-01b933`:
- `gemini-cost-ledger.json` mtime remains `2026-11-25T01:33:49.570Z` (untouched).
- 5 historical entries preserved verbatim summing to **`$0.0455966`** (`completed`, `published`, `24` offers).

### 2. Pre-Existing Test & Fixture Alignments Resolved
1. `src/main/batch/__tests__/hybridV3OptimizationAndCostAccounting.test.ts`: Updated unrecoverable-failure test to check `created.leaflets[0].workspacePath` (reflecting Hybrid V3 batch-scoped workspace isolation in `createBatch`).
2. `src/main/batch/__tests__/uatBug004FreshBatchRecovery.test.ts`: Reset `leaflet-001_p067_011` (`Président Cheddar Cheese Jar`) Arabic weight back to `450 جم` on the isolated temp copy before invoking `getUnifiedBatchOffers`, simulating pre-UAT-resolution conflict detection without touching live Danube.
3. `src/renderer/src/components/batch/__tests__/uatFix08UiAndRecovery.test.tsx`: Added required `contentFingerprint` to `SelectedPdfFile` fixture so `MultiPdfSelector` executes duplicate cache inspection.
4. `src/renderer/src/components/batch/__tests__/selectiveUi008.test.tsx`: Updated obsolete Step 3 pill matcher (`/Blocked \(1\)/i` and `/^Inspect$/i`) and gave `o3` a genuine item-level low-confidence catalog match (`confidence: 'low'`, keeping leaflet metadata verified).
5. `src/main/db/__tests__/streamlinedPublicationSafety.test.ts`: Added `ON CONFLICT (id) DO NOTHING` for `UUID_DANUBE` seed in PGlite harness, checked `storage.storedObjects.size`, and assigned `sourcePage: 2` + next-week dates for Wave 2 offer `o2`.
6. `src/main/db/__tests__/publicationJournalAndUndo008.test.ts` & `src/main/db/__tests__/uatPrePublicationSafetyVerification.test.ts`: Raised explicit WASM cold-start `it(..., ms)` timeout bounds to `90000`/`120000` without weakening any assertions.

### 3. Offline Test Suite & Build Verification Summary

> Note on Windows Vitest runner: Multi-file JSDOM/Node mixed runs and multi-file PGlite WASM runs were executed cleanly in separated Node, JSDOM UI, and per-file PGlite Vitest thread invocations (`--pool=threads --fileParallelism=false`) to prevent worker pool teardown contention.

**Node (OCR / Batch / IPC / Shared) Suites — 9/9 Files Passed (82/82 Tests):**
- `src/main/ocr/__tests__/finalAccountingIntegrity.test.ts`: **4/4 passed** *(re-verified post-final edit)*
- `src/main/ocr/__tests__/gemini504DeadlineAndRetryPolicy.test.ts`: **9/9 passed**
- `src/main/ocr/__tests__/dualProviderFallbackRouting.test.ts`: **13/13 passed**
- `src/main/batch/__tests__/hybridV3OptimizationAndCostAccounting.test.ts`: **12/12 passed**
- `src/main/batch/__tests__/uatBug004FreshBatchRecovery.test.ts`: **4/4 passed**
- `src/main/batch/__tests__/primeFinalCorrectionsRegression.test.ts`: **9/9 passed**
- `src/main/batch/__tests__/primeUat002Verification.test.ts`: **7/7 passed**
- `src/main/ipc/__tests__/catalogMatchingIpcWp3.test.ts`: **1/1 passed**
- `src/shared/utils/__tests__/reviewTriageAndNormalization.test.ts`: **23/23 passed**

**React JSDOM UI Suites — 5/5 Files Passed (17/17 Tests):**
- `src/renderer/src/components/batch/__tests__/streamlinedPublicationWorkflow.test.tsx`: **2/2 passed** *(post-final edit)*
- `src/renderer/src/components/batch/__tests__/selectiveUi008.test.tsx`: **3/3 passed** *(post-final edit)*
- `src/renderer/src/components/batch/__tests__/uatFix08UiAndRecovery.test.tsx`: **3/3 passed**
- `src/renderer/src/components/batch/__tests__/extractionCostSummaryUi.test.tsx`: **8/8 passed**
- `src/renderer/src/components/batch/__tests__/uatBug003Step4Ui.test.tsx`: **1/1 passed**

**Isolated PGlite PostgreSQL DB Publication Safety Suites — 4/4 Files Passed (12/12 Tests):**
- `src/main/db/__tests__/streamlinedPublicationSafety.test.ts`: **2/2 passed** *(post-final edit)*
- `src/main/db/__tests__/selectivePublication008.test.ts`: **3/3 passed** *(post-final edit)*
- `src/main/db/__tests__/publicationJournalAndUndo008.test.ts`: **3/3 passed** *(post-final edit)*
- `src/main/db/__tests__/uatPrePublicationSafetyVerification.test.ts`: **4/4 passed** *(post-final edit)*

**TypeScript Typecheck & Electron-Vite Production Build (`npm run build`):**
- `tsc --noEmit -p tsconfig.node.json`: **Passed (0 errors)**
- `tsc --noEmit -p tsconfig.web.json`: **Passed (0 errors)**
- `electron-vite build` (`out/main`, `out/preload`, `out/renderer`): **Passed (0 errors)**
