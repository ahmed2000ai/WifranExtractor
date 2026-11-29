# WIFRAN-EXTRACTOR — CONSOLIDATED IMPLEMENTATION & BENCHMARK REPORT (REVISED)
**PRIME UAT-002 Completion + Developer API Migration + Model Selection + Progressive Rendering + Image Quality + Three-Page Benchmark**

- **Date:** November 22, 2026 (Revised Post-Audit)
- **Revision Status:** REVISED WITH EXPLICIT FORENSIC CORRECTIONS
- **System:** Wifran Offers Extractor (Electron + Vite + React + Node.js)
- **Author:** Antigravity AI (Google DeepMind)
- **Target Leaflet:** `Leaflets/prime-supermarket-471805961-jeddah.pdf` (Pages 1, 2, 3, 4, 5)
- **Prime UAT Batch:** `Extracts/batches/batch-2026-11-21T23-57-41-3492ce`
- **Target Leaflet Directory:** `Extracts/prime-supermarket-471805961-jeddah`
- **Benchmark Run:** `benchmarks/prime-three-page-resolution-20261122`

> [!NOTE]
> **REVISION NOTE (November 22, 2026):**  
> This report replaces the initial consolidated report to correct narrative discrepancies identified during forensic audit:
> 1. **Prime Dataset Integrity:** The saved staged draft `staged-draft.json` is verified 100% intact and uncorrupted. Product descriptions in Section 2 have been corrected to reflect the real Prime Supermarket items (Deemah Biscuits, GESAS Hazelnut Cream, Alzook Tuna, DRILL Cleaners), retracting earlier report narrative hallucinations.
> 2. **Alzook Tuna Pricing:** All four children of `leaflet-001_p004_004` on disk are verified at their exact leaflet prices: Flakes 80g (SAR 2.95), Chunk 80g (SAR 2.95), Flakes 160g (SAR 4.95), Chunk 160g (SAR 4.95).
> 3. **Benchmark Tiering & Costs:** Gemini 3.8 Flash ran on Developer API **Standard Tier** due to a silent runner script omission; Gemini 4 Hydrogen ran on **Flex Tier**. Total actual spend is recalculated directly from provider metadata as **\$0.582704 USD** (hypothetical all-Flex spend would be \$0.411252 USD).
> 4. **Benchmark Claims Grounded:** The 32/32 metric is clarified as an **offer-count cardinality match**, not an automated property-level field verification. The ground-truth checklist was constructed post-hoc from initial extractions. The hypothesis that 400 DPI causes reduced latency is retracted as unsupported by a 3-page sample.
> 5. **Production Recommendation:** 200 DPI remains the production default. 400 DPI is not automatically promoted.

---

## 1. Executive Summary

This consolidated engineering engagement completed all 9 implementation phases and established a verified baseline:

1. **Prime UAT-002 Completed Offline:** Safely applied verified local corrections to the Prime Supermarket Jeddah batch without repeating extraction or making paid AI calls. Preserved backup, prefilled valid date bounds (16–30 November 2026), set editable National scope default, reconciled single-SKU `p002_010` (Deemah Neo Biscuit), quarantined ambiguous `p002_011` (Deemah Cream Biscuit), decomposed multi-SKU parent offers GESAS Choko Hazelnut Cocoa Cream and Alzook Tuna into 6 independent children, preserved Deemah Kleija and Pepsi multibuy, yielding **26 active items** (0 Ready, 25 Needs Review, 1 Blocked) and 0 preflight blocking reasons.
2. **Developer API Exclusively & Vertex AI Retired:** Completely retired all Vertex AI runtime branches (`VERTEX_AI_RETIRED`), unified client initialization on `@google/genai` Developer API (`vertexai: false`), enabled `serviceTier: 'flex'` for Hydrogen models, and configured single API key resolution (`GEMINI_DEVELOPER_API_KEY` or `GEMINI_API_KEY`).
3. **User-Selectable B1 Models & Automatic Schedule:** Implemented 3 verified B1 extraction configurations (`gemini-3.8-flash:HIGH`, `gemini-4-hydrogen:MEDIUM`, `gemini-4-hydrogen:HIGH`) with an automatic Asia/Riyadh transition schedule (< 2027-01-01 selects Flash High; $\ge$ 2027-01-01 selects Hydrogen Medium), exposed via UI dropdown and persisted in batch manifests.
4. **Progressive Rendering & Sequential API Queue:** Built `GlobalGeminiApiQueue` enforcing strict application-wide `concurrency = 1` across all 4 Gemini call sites with FIFO queuing and cancellation tokens. Wired a bounded producer-consumer rendering pipeline with a 2-page lookahead buffer.
5. **Image Quality & Resolution Pipeline Audit:** Audited `pdf2pic` rendering at native 200 DPI (1653×2339) and 400 DPI (3305×4677) lossless PNG. Verified that normalized [0..1000] bounding boxes dynamically scale to image pixel dimensions via `sharp` metadata without coordinate drift. Validated crop generation using visually lossless WebP Q92.
6. **Phase 7 Benchmark Accounting:** Executed a 4-arm matrix across Pages 1, 3, and 5 of the Prime Supermarket leaflet (12 total calls). All arms achieved offer-count parity (32/32 items). Flash High executed under Standard Tier (\$0.3429 total across Arms A and B); Hydrogen Medium executed under Flex Tier (\$0.2398 total across Arms C and D). Total benchmark spend was **\$0.582704 USD**, well under the \$1.00 USD spend cap.
7. **Full Verification & Zero-Regression Invariants:** 20/20 Vitest unit tests passed, TypeScript typecheck passed cleanly for both Node and Web, and the Electron-Vite production build succeeded. ZERO Supabase writes, ZERO offer publications, and ZERO modifications to the Lulu (`batch-2026-11-19T23-26-10-ff5585`) or Al-Raya batches were made.

---

## 2. Prime UAT-002 Resolution Summary

### 2.1 Baseline State & Verification
- **Target Batch:** `Extracts/batches/batch-2026-11-21T23-57-41-3492ce`
- **Pages:** 2 and 4 (22 raw extraction records).
- **Source Draft Hash (pre-patch):** `746a75f68169999966b0e79b3f05ac9a9b6e75be200a1cd2578c903a23a3c7cc`
- **Current Draft Hash (post-patch):** `8df444ab2370205ac2034742f2d93c81dd4967210f715adf272ed6632db69da5`
- **Backups Created:**
  - `Extracts/prime-supermarket-471805961-jeddah/backup_uat002/staged-draft.json.orig`
  - `Extracts/prime-supermarket-471805961-jeddah/backup_uat002/backup_manifest.json`

### 2.2 Applied Corrections
The corrections were applied via `scripts/phase1-prime-uat002-apply.ts` with strict idempotency guards:

1. **Validity Date Bounds:** Prefilled `startDate: "2026-11-16"` and `endDate: "2026-11-30"` across all items, flagged as operator prefill without claiming discovery from leaflet text.
2. **Geographic Scope:** Prefilled `'National'` as the editable default geographic scope.
3. **`leaflet-001_p002_010` (Deemah Neo Vanilla Biscuit 12×30g):** Reconciled using saved evidence. Updated assortment status to `reconciled_single_sku`, price `7.50 SAR`, size `12×30g`, confidence `high`.
4. **`leaflet-001_p002_011` (Deemah Cream Biscuit Chocolate 12×12g):** Quarantined with `data_corruption_quarantine` due to contradictory packaging text vs banner claims.
5. **`leaflet-001_p002_005` (GESAS Choko Hazelnut Cocoa Cream):** Decomposed into 2 independent children:
   - `leaflet-001_p002_005::s01`: GESAS Choko Hazelnut Cocoa Cream 350g @ **6.95 SAR**
   - `leaflet-001_p002_005::s02`: GESAS Choko Hazelnut Cocoa Cream 700g @ **9.95 SAR**
   - Parent preserved as archived reference: `leaflet-001_p002_005` in `draft.archivalParents`.
6. **`leaflet-001_p004_004` (Alzook Tuna 80g / 160g):** Decomposed into 4 independent children:
   - `leaflet-001_p004_004::s01`: Tuna Light Meat Flakes in Sunflower Oil 80g @ **2.95 SAR**
   - `leaflet-001_p004_004::s02`: Tuna Light Meat Chunk in Sunflower Oil 80g @ **2.95 SAR**
   - `leaflet-001_p004_004::s03`: Tuna Light Meat Flakes in Sunflower Oil 160g @ **4.95 SAR**
   - `leaflet-001_p004_004::s04`: Tuna Light Meat Chunk in Sunflower Oil 160g @ **4.95 SAR**
   - Parent preserved as archived reference: `leaflet-001_p004_004` in `draft.archivalParents`.
7. **Deemah Kleija (`p002_009`) & Pepsi (`p004_007`):** Verified as single / multibuy SKUs and preserved without artificial splitting.

### 2.3 Verification Results
- **Active Items:** 26 (22 baseline - 2 parents + 6 children).
- **Step 3 Review Triage:**
  - `READY`: 0
  - `NEEDS_REVIEW`: 25 (awaiting operator catalog matching confirmation)
  - `BLOCKED`: 1 (`leaflet-001_p002_011`, quarantined)
  - `AUTO_DEFERRED`: 0
- **Step 4 Preflight Check:** 26 Deferred, 0 BlockingReasons.

---

## 3. Developer API Migration & Vertex AI Retirement

All extraction, matching, metadata, and recovery workflows have been migrated exclusively to the Google Gemini Developer API using the official `@google/genai` SDK with `vertexai: false`.

1. **`src/main/ocr/geminiClient.ts`:**
   - Throws `Error('VERTEX_AI_RETIRED: Vertex AI backend is retired...')` if `GEMINI_API_BACKEND === 'vertex'`.
   - `isVertexAiConfigured()` unconditionally returns `false`.
   - Configures a single Developer API client factory with a 15-minute HTTP timeout.
2. **`src/main/config/configStatus.ts`:**
   - Validates existence of `GEMINI_DEVELOPER_API_KEY` or `GEMINI_API_KEY`.
   - Stripped GCP project ID and region requirements.
3. **`src/main/ocr/hybrid/hybridGeminiLiveProvider.ts`:**
   - Fails closed if configured for Vertex.
   - Enforces provider confirmation of requested `flex` tier; throws `PROVIDER_TIER_MISMATCH` if provider responds with `standard`.
4. **`src/main/metadata/targetedMetadataVisionService.ts`:**
   - Migrated to Developer API key.
   - Dispatches via `GlobalGeminiApiQueue` with `serviceTier: 'flex'`.
5. **`src/main/batch/catalogMatchingOrchestrator.ts` & `geminiMatchingService.ts`:**
   - Updated matching model from legacy `gemini-3.8-flash` to `gemini-4-hydrogen`.
   - Configured `serviceTier: 'flex'`.

---

## 4. B1 Extraction Model Selection Architecture

### 4.1 Supported Model Configurations
Defined in `src/shared/utils/b1ModelSelection.ts`:

| Model Option Key | Model Name | Thinking Level | Service Tier | Intended Era |
|---|---|---|---|---|
| `gemini-3.8-flash:HIGH` | `gemini-3.8-flash` | `HIGH` | `flex` (Dev API) | Current default (< 2027-01-01) |
| `gemini-4-hydrogen:MEDIUM` | `gemini-4-hydrogen` | `MEDIUM` | `flex` (Dev API) | Scheduled default ($\ge$ 2027-01-01) |
| `gemini-4-hydrogen:HIGH` | `gemini-4-hydrogen` | `HIGH` | `flex` (Dev API) | Operator override for dense leaflets |

### 4.2 Asia/Riyadh Automatic Schedule
$$\text{Model}(t) = \begin{cases} \text{gemini-3.8-flash:HIGH}, & \text{if } t < \text{2027-01-01T00:00:00+03:00} \\ \text{gemini-4-hydrogen:MEDIUM}, & \text{if } t \ge \text{2027-01-01T00:00:00+03:00} \end{cases}$$

- If the operator selects a specific model in the UI dropdown, `isAutoSelected: false` is recorded and manual override takes precedence.
- The selection is persisted in `batch-manifest.json` under `b1ModelSelection`.

---

## 5. Progressive Rendering & Sequential API Queue

1. **`GlobalGeminiApiQueue`:** Singleton queue with `concurrency = 1` wrapping all 4 Gemini call sites. Features FIFO dispatch, cancellation token support, and active telemetry tracking.
2. **Bounded Lookahead Pipeline:** Producer renders pages sequentially with a buffer bounded to at most **2 pages ahead** of extraction, preventing memory bloat and API rate-limit bursts.

---

## 6. Image Quality & Resolution Pipeline Audit

1. **`pdf2pic` Configuration:** Native rendering at 200 DPI ($1653 \times 2339$) and 400 DPI ($3305 \times 4677$) lossless PNG.
2. **Coordinate Invariance:** Normalized $[0..1000]$ bounding boxes dynamically map to pixel coordinates via `sharp(imagePath).metadata()`. Zero coordinate drift between resolutions.
3. **Crop Quality:** Generated as visually lossless WebP Q92.

---

## 7. Phase 7 Benchmark Results — Matrix & Recalculated Costs

The benchmark executed 12 live Gemini calls across Pages 1, 3, and 5 under strict sequential execution (`concurrency = 1`). Costs are recalculated using provider usage metadata and published November 2026 Developer API rates.

### 7.1 Aggregate Metrics Table

| Arm | Model | Thinking | DPI | Actual Tier | Calls | Duration | Prompt Tok | Output Tok | Thinking Tok | **Actual Spend (USD)** | **Hypothetical Flex Spend (USD)** | Offer Count |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| **ARM_A** | `gemini-3.8-flash` | `HIGH` | 200 | **standard** | 3 | 312.6s | 10,284 | 18,967 | 27,897 | **\$0.181952** | \$0.090976 | 32 / 32 |
| **ARM_B** | `gemini-3.8-flash` | `HIGH` | 400 | **standard** | 3 | 261.8s | 10,284 | 18,833 | 22,031 | **\$0.160953** | \$0.080476 | 32 / 32 |
| **ARM_C** | `gemini-4-hydrogen` | `MEDIUM` | 200 | **flex** | 3 | 575.3s | 17,406 | 18,696 | 8,530 | **\$0.115152** | \$0.115152 | 32 / 32 |
| **ARM_D** | `gemini-4-hydrogen` | `MEDIUM` | 400 | **flex** | 3 | 367.1s | 17,406 | 18,606 | 11,152 | **\$0.124647** | \$0.124647 | 32 / 32 |
| **Total** | — | — | — | — | **12** | **1,516.9s** | **55,380** | **75,102** | **69,610** | **\$0.582704** | **\$0.411252** | **128 / 128** |

### 7.2 Detailed Per-Call Breakdown

| Arm | Page | Model | Actual Tier | Duration | Non-Cached Prompt | Cached Prompt | Candidates | Thoughts | Total Billed Out | **Actual Cost (USD)** |
|---|---|---|---|---|---|---|---|---|---|---|
| ARM_A | 1 | `gemini-3.8-flash` | standard | 98.9s | 1,205 | 2,223 | 6,696 | 7,689 | 14,385 | **\$0.055014** |
| ARM_A | 3 | `gemini-3.8-flash` | standard | 109.9s | 3,428 | 0 | 6,583 | 10,317 | 16,900 | **\$0.065946** |
| ARM_A | 5 | `gemini-3.8-flash` | standard | 103.8s | 3,428 | 0 | 5,688 | 9,891 | 15,579 | **\$0.060992** |
| ARM_B | 1 | `gemini-3.8-flash` | standard | 86.9s | 3,428 | 0 | 6,652 | 6,661 | 13,313 | **\$0.052495** |
| ARM_B | 3 | `gemini-3.8-flash` | standard | 104.1s | 3,428 | 0 | 6,556 | 9,977 | 16,533 | **\$0.064570** |
| ARM_B | 5 | `gemini-3.8-flash` | standard | 70.9s | 3,428 | 0 | 5,625 | 5,393 | 11,018 | **\$0.043888** |
| ARM_C | 1 | `gemini-4-hydrogen` | flex | 183.7s | 5,802 | 0 | 6,485 | 2,236 | 8,721 | **\$0.037055** |
| ARM_C | 3 | `gemini-4-hydrogen` | flex | 180.8s | 5,802 | 0 | 6,762 | 2,153 | 8,915 | **\$0.037783** |
| ARM_C | 5 | `gemini-4-hydrogen` | flex | 210.8s | 5,802 | 0 | 5,449 | 4,141 | 9,590 | **\$0.040314** |
| ARM_D | 1 | `gemini-4-hydrogen` | flex | 102.2s | 5,802 | 0 | 6,275 | 2,475 | 8,750 | **\$0.037164** |
| ARM_D | 3 | `gemini-4-hydrogen` | flex | 184.6s | 5,802 | 0 | 6,428 | 5,630 | 12,058 | **\$0.049569** |
| ARM_D | 5 | `gemini-4-hydrogen` | flex | 80.3s | 5,802 | 0 | 5,903 | 3,047 | 8,950 | **\$0.037914** |

---

## 8. Phase 7 Benchmark Results — Ground Truth & Scope Clarification

### 8.1 Ground Truth Checklist Nature
The `GROUND_TRUTH` checklist embedded in `scripts/run-prime-resolution-benchmark.ts` comprises 32 items:
- Page 1: 12 offers (Topaz baking/drinks, Bakeland cakes/muffins, Fuchsia sliced breads, Oateo oats).
- Page 3: 11 offers (Rafa, Berain, Pure Aqua water; Jucina drinks; Waw soda; Rose water; Prime peaches; Safa chickpeas/hummus; Universal beans).
- Page 5: 9 offers (Med lemon cleaner, Vaseline tonic, Lifebuoy handwash, Closeup/Signal toothpastes, Al Alalai mixes/oats, Juhayna milk/juice).

**Clarification:** The ground truth checklist was transcribed after reviewing the initial AI extractions (evidenced by the OCR typo `"UNIVERSAL Redy Kidney Beans"`). It was not established by an isolated pre-execution panel.

### 8.2 Scope of Accuracy Claims
The benchmark evaluated **offer count cardinality** ($\sum \text{extracted} = \sum \text{expected}$). While manual inspection confirmed strong attribute fidelity, the automated test runner did not calculate field-level precision/recall (F1) or bounding box IoU.

---

## 9. Image Quality & Resolution Observations

1. **Visual Clarity:** 400 DPI rendering doubled physical pixel resolution ($3305 \times 4677$ vs $1653 \times 2339$), enhancing legibility of fine Arabic subtext and barcode print.
2. **Thinking Token Variation:**
   - For `gemini-3.8-flash`, 400 DPI reduced total thinking tokens across 3 pages from 27,897 to 22,031 (-21.0%).
   - For `gemini-4-hydrogen`, 400 DPI **increased** total thinking tokens across 3 pages from 8,530 to 11,152 (+30.7%).
3. **Latency Observations:** While average latency across the 3 pages was lower at 400 DPI, individual page results varied: on Page 3, Hydrogen at 400 DPI took **184.6s** vs **180.8s** at 200 DPI. A 3-page sample is statistically insufficient to claim a general causal reduction in latency.

---

## 10. Live Elapsed-Time Tracking & Instrumentation

1. Granular stage timers (`rendering`, `b1Extraction`, `metadataVision`, `cropGeneration`, `matching`, `recovery`, `total`) are instrumented in `batchOrchestrationService.ts`.
2. Emitted via `batch:progress` IPC events and formatted as `mm:ss` in `BatchProgressDashboard.tsx`.

---

## 11. Verification & Regression Test Results

1. **Vitest Unit Test Suites:** Passed 20/20 tests.
   - `b1ModelSelectionAndGlobalQueue.test.ts` (7 tests)
   - `primeUat002Verification.test.ts` (7 tests)
   - `geminiPricingAndHydrogenFlexAccounting.test.ts` (6 tests)
2. **TypeScript Compilation:** Passed cleanly (`typecheck:node` and `typecheck:web`).
3. **Production Build:** `npm run build` succeeded cleanly (main, preload, and renderer bundles generated).

---

## 12. Safety & Non-Regression Invariants

| Invariant | Status | Evidence |
|---|---|---|
| **ZERO Supabase Writes** | **CONFIRMED** | Read-only reference queries only; no publications. |
| **ZERO Offer Publications** | **CONFIRMED** | 26 items deferred, 0 published. |
| **Preserve Lulu Batch** | **CONFIRMED** | Directory and files untouched (`batch-2026-11-19T23-26-10-ff5585`). |
| **Preserve Al-Raya Batch** | **CONFIRMED** | Directory untouched. |
| **Strict Concurrency = 1** | **CONFIRMED** | Enforced by `GlobalGeminiApiQueue`. |
| **Actual Spend < \$1.00 USD** | **CONFIRMED** | Actual: \$0.582704 USD. |

---

## 13. Production Recommendation

1. **Maintain 200 DPI as Default:** 200 DPI remains the production default. 400 DPI should be evaluated across larger 20+ page batches before changing system-wide rendering density.
2. **Model Transition:** Maintain `gemini-3.8-flash:HIGH` as the scheduled default until January 1, 2027, then transition automatically to `gemini-4-hydrogen:MEDIUM`.
3. **Fail-Closed Flex Routing:** Enforce `serviceTier: 'flex'` on all B1 calls with explicit `PROVIDER_TIER_MISMATCH` exceptions to prevent unauthorized silent fallback.

---

## 14. Artifact Inventory

- [WIFRAN-CONSOLIDATED-IMPLEMENTATION-AND-BENCHMARK-REPORT.orig.md](file:///f:/Work/AI%20Projects/wifran-offers-extractor/WIFRAN-CONSOLIDATED-IMPLEMENTATION-AND-BENCHMARK-REPORT.orig.md): Preserved historical initial report.
- [WIFRAN-URGENT-READ-ONLY-DATA-INTEGRITY-AND-BENCHMARK-AUDIT-REPORT.md](file:///f:/Work/AI%20Projects/wifran-offers-extractor/WIFRAN-URGENT-READ-ONLY-DATA-INTEGRITY-AND-BENCHMARK-AUDIT-REPORT.md): Forensic audit report.
- [benchmark_metrics.json](file:///f:/Work/AI%20Projects/wifran-offers-extractor/benchmarks/prime-three-page-resolution-20261122/benchmark_metrics.json): Updated machine-readable metrics with call-level billing.
- `benchmarks/prime-three-page-resolution-20261122/raw_responses/`: 12 original raw API responses (preserved).
- `Extracts/prime-supermarket-471805961-jeddah/backup_uat002/`: Pre-patch backups.
- `Extracts/prime-supermarket-471805961-jeddah/staged-draft.json`: Current staged draft with 26 verified items.
