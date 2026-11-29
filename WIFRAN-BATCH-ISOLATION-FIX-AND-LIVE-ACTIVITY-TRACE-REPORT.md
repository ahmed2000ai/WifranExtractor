# WIFRAN — BATCH ISOLATION FIX & LIVE ACTIVITY TRACE REPORT

**Date:** November 22, 2026  
**Status:** Verification Completed & Passed (28/28 Offline Tests Passing, Zero API Calls, Zero Supabase Mutations)  
**Target Batches Analyzed:**
- Original Prime Batch: `batch-2026-11-21T23-57-41-3492ce` (Pages 2 & 4)
- Contaminated Prime UI Batch: `batch-2026-11-22T13-39-21-934248` (Pages 1, 3, 5 intended)

---

## 1. Executive Summary

During the initial UI run of a fresh batch targeting Prime Supermarket pages 1, 3, and 5 at 400 DPI (`batch-2026-11-22T13-39-21-934248`), the dashboard immediately displayed **$0.0875 cost**, **2 API calls**, **26 offers**, **2/3 pages completed**, and stopped extraction in **17ms**.

A forensic audit of on-disk manifests, cost ledgers, and source code identified three interlocking root causes:
1. **Shared Workspace Directory Collision:** Both batches shared `Extracts/prime-supermarket-471805961-jeddah/` as their working directory, causing the new batch to read the existing `staged-draft.json` (26 offers) and `leaflet_v3_progress.json` (pages 2 and 4).
2. **Historical Archive Contamination:** When loading the newly created batch manifest, `reconcileHistoricalArchives()` scanned the shared `hybrid_v3_archive/` folder, discovered the two raw response files from yesterday's UAT run (page 2 @ $0.04096894 and page 4 @ $0.04648519), and minted duplicate ledger entries under the new batch ID before extraction even began.
3. **Flawed `targetPages` Filtering:** `hybridV3BatchProcessor.ts` checked rendered files on disk before progressive rendering completed, finding only yesterday's `page.2.png` and `page.4.png`. Intersecting `[2, 4]` with requested `[1, 3, 5]` produced an empty array (`targetPages = []`), causing the extraction loop to finish in 17 milliseconds without issuing any Gemini requests.

All three defects have been resolved:
- **Workspace Isolation:** Hybrid V3 batches now use dedicated, batch-scoped workspace folders: `<batchDir>/workspaces/<leafletId>_<nameWithoutExt>/`.
- **Zero-Cost Baseline Guard:** Fresh batches (`status === 'created'`) strictly start at `$0.0000`, 0 API calls, 0 completed pages, and 0 offers. Historical archive reconciliation is strictly constrained by page boundaries and disabled on fresh batches.
- **Strict Cache Invalidation:** Caches are rejected if the requested DPI differs from rendered disk metadata (e.g. 400 DPI vs 200 DPI) or if existing draft offers belong to unselected pages.
- **Robust Page Targeting:** `targetPages` now uses explicit `pagesToProcess` directly rather than filtering against premature disk listings.
- **Persistent Live Activity Trace:** Implemented `LiveActivityTraceService` streaming to `<batchDir>/live-activity-trace.jsonl`, paired with a slide-out drawer (`LiveActivityTraceDrawer.tsx`) featuring category filtering, live in-flight Gemini timers ("Waiting for Gemini API response — MM:SS elapsed"), elapsed execution timers, auto-scroll, search, JSON/JSONL export, and recursive credential redaction.

All 28 regression tests pass offline. No Gemini calls were dispatched, no database mutations occurred, and all existing historical batches remain pristine.

---

## 2. Direct Answers to the 8 Forensic Questions

| # | Question | Direct Answer & On-Disk Evidence |
|---|---|---|
| **1** | **Was the new batch created as an independent batch with its own manifest, or did it reuse or link to the original batch's directory?** | **Independent batch manifest, but shared leaflet workspace.**<br>The batch manifest was created independently at `Extracts/batches/batch-2026-11-22T13-39-21-934248/batch-manifest.json` with its own `batchId`. However, `leaflets[0].workspacePath` was hardcoded to `Extracts/prime-supermarket-471805961-jeddah` (the shared directory used by the original batch `batch-2026-11-21T23-57-41-3492ce`). |
| **2** | **Were only pages 1, 3 and 5 selected for extraction in the new batch?** | **YES.**<br>In `Extracts/batches/batch-2026-11-22T13-39-21-934248/batch-manifest.json` lines 17–23:<br>`"pageSelectionMode": "specific"`, `"pageSelectionInput": "1,3,5"`, and `"pagesToProcess": [1, 3, 5]`. |
| **3** | **Did any data from pages 2 and 4 enter the new batch's active offer list?** | **YES.**<br>Because the workspace was shared, the batch loader read `Extracts/prime-supermarket-471805961-jeddah/staged-draft.json` (containing the 26 offers from pages 2 and 4) and initialized `leaflet.offersCount = 26` and `deferredOffersCount = 26`. |
| **4** | **Were the two recorded API calls genuinely new requests dispatched to Gemini, or were historical calls counted as new?** | **HISTORICAL CALLS COUNTED AS NEW.**<br>In `Extracts/batches/batch-2026-11-22T13-39-21-934248/gemini-cost-ledger.json`, the two entries have `runId: "historical_archive_leaflet-001"` and timestamps `2026-11-21T23:58:37.860Z` and `2026-11-22T00:00:42.468Z`. They were synthesized by `reconcileHistoricalArchives` scanning the shared `hybrid_v3_archive/` folder. |
| **5** | **Was the $0.0875 cost newly incurred, or copied from the original batch?** | **COPIED FROM ORIGINAL BATCH.**<br>Entry 1: `0c4db044...` (Page 4) = **$0.04648519**<br>Entry 2: `1833e09f...` (Page 2) = **$0.04096894**<br>Sum = **$0.08745413**, formatted as `$0.0875`. |
| **6** | **Were any genuinely new requests sent to Gemini during this run? If so, what was requested and what was charged?** | **ZERO NEW GEMINI REQUESTS DISPATCHED.**<br>No network calls were made for B1 extraction of pages 1, 3, or 5. A targeted metadata vision call attempted discovery but was aborted immediately with `"Request budget exceeded (2/2 attempts used)."` due to historical requests exhausting the budget. Zero new dollars were charged. |
| **7** | **Did the application load a leaflet-level cost ledger instead of the new batch's ledger?** | **YES.**<br>`reconcileHistoricalArchives()` in `geminiCostLedgerService.ts` read the leaflet's historical `.raw.json` files and appended them directly into the new batch's `gemini-cost-ledger.json` during manifest initialization. |
| **8** | **Were the dashboard counters initialized from cached artifacts without distinguishing between previously processed pages and the pages selected for this run?** | **YES.**<br>Counters read `completedPages: [2, 4]` from `leaflet_v3_progress.json` and `staged-draft.json` (26 offers), completely ignoring the fact that the operator selected pages `[1, 3, 5]`. |

---

## 3. Detailed Forensic Root Cause Analysis

### Root Cause A: Shared Workspace Path Collision
In `src/main/batch/batchOrchestrationService.ts`, leaflet workspaces were constructed using:
```typescript
// Former flawed logic:
const workspaceFolder = process.env.WIFRAN_OFFLINE_UAT === '1' ? 'workspaces_uat' : 'Extracts';
const workspacePath = f.workspacePath || path.join(process.cwd(), workspaceFolder, nameWithoutExt);
```
When two batches processed `prime-supermarket-471805961-jeddah.pdf`, both received:
`F:\Work\AI Projects\wifran-offers-extractor\Extracts\prime-supermarket-471805961-jeddah`

As a result, all intermediate files (`staged-draft.json`, `leaflet_v3_progress.json`, `hybrid_v3_archive/`, `pages/`) were overwritten and cross-read between batches.

### Root Cause B: Unfiltered Historical Archive Reconciliation
In `src/main/batch/batchOrchestrationService.ts`:
```typescript
// Former flawed logic in loadBatchManifest:
await ledgerSvc.reconcileHistoricalArchives(manifest.batchId, manifest.leaflets);
```
This was executed unconditionally on `loadBatchManifest`, even for a batch in `'created'` status. `reconcileHistoricalArchives` scanned `hybrid_v3_archive/` in the shared workspace, read the raw responses from pages 2 and 4, and inserted them into the new batch ledger with synthesized request IDs:
- `batch-2026-11-22T13-39-21-934248:leaflet-001:archive:0c4db04483b8..._page`
- `batch-2026-11-22T13-39-21-934248:leaflet-001:archive:1833e09f4b77..._page`

### Root Cause C: Flawed `targetPages` Calculation & 17ms Instant Exit
In `src/main/batch/hybridV3BatchProcessor.ts`:
```typescript
// Former flawed logic:
const allPages = listRenderedPageNumbers(input.workspacePath, input.pageCount);
const targetPages = input.pagesToProcess && input.pagesToProcess.length > 0
  ? allPages.filter((p) => input.pagesToProcess!.includes(p))
  : allPages;
```
When extraction began, progressive rendering was executing asynchronously. Scanning `pages/` on disk found only yesterday's files: `page.2.png` and `page.4.png`.
Therefore:
- `allPages` = `[2, 4]`
- `targetPages` = `[2, 4].filter(p => [1, 3, 5].includes(p))` = `[]` (empty array!)

The processor iterated over zero pages, immediately completed in **17ms**, and loaded the shared `leaflet_v3_progress.json` (`completedPages: [2, 4]`) and `staged-draft.json` (26 offers).

---

## 4. Architectural & Implementation Fixes

### 1. Per-Batch Leaflet Workspace Isolation
In `src/main/batch/batchOrchestrationService.ts`:
```typescript
const isLegacyRev1 = input.extractionPipelineMode === 'legacy_rev1';
const workspacePath =
  f.workspacePath ||
  (isLegacyRev1
    ? defaultLegacyWorkspace
    : path.join(batchDir, 'workspaces', `${leafletId}_${nameWithoutExt}`));
```
Hybrid V3 batches are completely isolated in `<batchDir>/workspaces/<leafletId>_<pdfBaseName>/`. Different batches processing the same PDF never share disk state.

### 2. Zero-Cost Baseline Guard for Fresh Batches
In `src/main/batch/batchOrchestrationService.ts`:
```typescript
// Fresh batches strictly start at $0.0000 incremental cost.
// Never reconcile historical archives for newly created batches.
if (manifest.status !== 'created') {
  await ledgerSvc.reconcileHistoricalArchives(manifest.batchId, manifest.leaflets);
}
```
Furthermore, `reconcileHistoricalArchives` in `geminiCostLedgerService.ts` now enforces a strict page boundary guard: if `leaflet.pagesToProcess` is specified, raw response files for pages outside that selection are ignored.

### 3. Strict Cache-Reuse Validation
In `batchOrchestrationService.ts`:
- **DPI Compatibility Check:** If the batch requests 400 DPI but existing disk metadata specifies 200 DPI, cache reuse is strictly rejected.
- **Page Selection Guard:** If existing `staged-draft.json` contains offers for pages not in `pagesToProcess`, the cache is rejected.

### 4. Robust Page Targeting
In `src/main/batch/hybridV3BatchProcessor.ts`:
```typescript
const targetPages =
  input.pagesToProcess && input.pagesToProcess.length > 0
    ? [...input.pagesToProcess]
    : listRenderedPageNumbers(input.workspacePath, input.pageCount);
```
The processor now reliably extracts the operator-selected pages regardless of asynchronous render timing.

---

## 5. Live Activity Trace Implementation

### Architecture Overview
The Live Activity Trace gives operators complete, real-time observability into what the extractor is doing at every moment:

```
[Renderer / UI Dashboard]
   ▲
   │ IPC: 'batch:trace-event' (live stream)
   │ IPC: 'batch:getTrace' / 'batch:exportTrace' (on demand)
   ▼
[LiveActivityTraceService (Main Process)]
   │
   ├─► In-Memory Ring Buffer (500 events / batch)
   └─► Disk Persistence: <batchDir>/live-activity-trace.jsonl
```

### Trace Event Schema
```typescript
export interface LiveActivityTraceEvent {
  id: string;               // UUID
  timestamp: string;        // ISO 8601
  batchId: string;
  leafletId?: string;
  pageNumber?: number;
  category: 'api' | 'render' | 'cache' | 'matching' | 'orchestration' | 'error';
  eventType: string;
  status: 'info' | 'running' | 'success' | 'warning' | 'error';
  durationMs?: number;
  message: string;
  details?: Record<string, unknown>;
}
```

### Key UI Features (`LiveActivityTraceDrawer.tsx` & `BatchProgressDashboard.tsx`)
1. **Live Gemini In-Flight Timer:** While an API call is active, displays:
   `"Waiting for Gemini API response — MM:SS elapsed"` in real time.
2. **Real-time Live Extraction Duration:** Replaced the frozen duration (e.g. 17ms) with an active ticker (`activeExtractionSeconds`) during extraction.
3. **Category Filtering:** Quick pills to filter by All, API (`api`), Rendering (`render`), Cache (`cache`), and Errors (`error`).
4. **Search & Auto-Scroll:** Search by offer ID, error message, or model name; auto-scroll toggle to follow live progress.
5. **Sanitization:** Strict recursive redaction of API keys, bearer tokens, passwords, and base64 images before disk persistence or IPC broadcasting.
6. **Export & Copy:** One-click copy to clipboard or direct export to `.jsonl` or `.json`.

---

## 6. Verification & Test Evidence

All unit, integration, and UI test suites passed cleanly with **ZERO Gemini API requests** and **ZERO database mutations**:

```
Test Files  4 passed (4)
     Tests  28 passed (28)
  Duration  16.19s

✓ src/main/ocr/__tests__/geminiPricingAndHydrogenFlexAccounting.test.ts (6 tests)
✓ src/main/batch/__tests__/batchRenderDpiAndUiExtraction.test.ts (4 tests)
✓ src/main/batch/__tests__/batchIsolationAndTrace.test.ts (5 tests)
✓ src/main/batch/__tests__/batchOrchestration.test.ts (13 tests)
```

### Build & Typecheck
- `tsc --noEmit -p tsconfig.node.json` -> Exit code 0
- `tsc --noEmit -p tsconfig.web.json` -> Exit code 0
- `electron-vite build` -> Exit code 0 (Main: 2.54 MB, Preload: 19.3 KB, Renderer: 875 KB)

---

## 7. Modified Files Summary

| File | Changes Made |
|---|---|
| `src/main/trace/liveActivityTraceService.ts` | **NEW:** Real-time trace service, disk JSONL logging, IPC push, credential redaction. |
| `src/renderer/src/components/batch/LiveActivityTraceDrawer.tsx` | **NEW:** Slide-out drawer with category pills, live timer, search, copy, JSON/JSONL export. |
| `src/main/batch/__tests__/batchIsolationAndTrace.test.ts` | **NEW:** Full regression test suite for batch isolation, zero-cost baseline, cache validation, and trace logging. |
| `src/main/batch/batchOrchestrationService.ts` | Isolated leaflet workspaces per batch; guarded fresh batch archive reconciliation; added DPI and page-selection cache validation; wired trace events. |
| `src/main/batch/hybridV3BatchProcessor.ts` | Fixed `targetPages` calculation; wired trace events for extraction start, cache hit, failure, and completion. |
| `src/main/ocr/hybrid/hybridGeminiLiveProvider.ts` | Added `batchId` propagation; wired trace events for API dispatch, retry warnings, token/cost telemetry, and API errors. |
| `src/main/ocr/geminiCostLedgerService.ts` | Added page selection boundary guard to prevent cross-page archive contamination. |
| `src/main/ipc/batchExtractionIpc.ts` | Registered `batch:getTrace`, `batch:exportTrace`, and `batch:recordTraceEvent` handlers. |
| `src/preload/index.ts` & `src/preload/index.d.ts` | Exposed trace APIs to renderer (`getTrace`, `exportTrace`, `onTraceEvent`). |
| `src/renderer/src/components/batch/BatchProgressDashboard.tsx` | Added Live Activity Trace drawer toggle; added active timer ticker during extraction; mounted trace drawer. |

---

## 8. Safe Operator Instructions

To resume testing the 400 DPI extraction for Prime Supermarket (Pages 1, 3, 5):

1. **Launch the Application:**
   Start the Extractor UI (`npm run dev`).
2. **Create a Fresh Batch:**
   - In Step 1 (Import Leaflets), select `prime-supermarket-471805961-jeddah.pdf`.
   - Page Selection: Enter `1,3,5`.
   - Resolution: Ensure **400 DPI — High Resolution** is selected.
   - Model: Select **Gemini 3.8 Flash High (Developer API Flex)**.
   - Click **Create Batch**.
3. **Verify Baseline in Step 2:**
   - Confirm that the fresh batch dashboard displays **$0.0000**, **0 API calls**, **0 offers**, and **0/3 pages completed**.
4. **Open Live Activity Trace:**
   - Click the **"Live Activity Trace"** button in the dashboard toolbar.
   - The trace drawer will open, confirming batch initialization.
5. **Start Extraction:**
   - Click **Start Extraction**.
   - Observe the live timer in the trace drawer: `"Waiting for Gemini API response — MM:SS elapsed"`.
   - As each page completes, observe the trace log recording tokens, cost, and offer count in real time.
6. **Integrity Confirmation:**
   - The original Prime batch (`batch-2026-11-21T23-57-41-3492ce`) remains completely untouched with its 26 offers on pages 2 and 4.
   - The new batch workspace is isolated at `Extracts/batches/<newBatchId>/workspaces/leaflet-001_prime-supermarket-471805961-jeddah/`.
