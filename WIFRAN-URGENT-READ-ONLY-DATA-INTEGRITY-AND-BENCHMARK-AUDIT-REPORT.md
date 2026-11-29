# WIFRAN — URGENT READ-ONLY DATA INTEGRITY & BENCHMARK AUDIT REPORT

**Date:** November 22, 2026  
**Auditor:** Antigravity AI (Google DeepMind)  
**Investigation Mode:** STRICTLY READ-ONLY (No code edits, no JSON mutations, no draft restoration, no AI calls, no DB writes)  
**Target Batch:** `Extracts/batches/batch-2026-11-21T23-57-41-3492ce`  
**Target Leaflet:** `Extracts/prime-supermarket-471805961-jeddah` (`prime-supermarket-471805961-jeddah.pdf`)  
**Benchmark Target:** `benchmarks/prime-three-page-resolution-20261122`  

---

## 1. Prime Batch Identity Integrity Audit

### 1.1 Forensic Source Comparison & File Hashes

A byte-level and hash inspection was performed across all historical and current batch artifacts:

| Artifact | File Path | Size (Bytes) | SHA-256 Hash | Notes |
|---|---|---|---|---|
| **Original Baseline Draft** | In-flight before patch | 247,484 | `746a75f68169999966b0e79b3f05ac9a9b6e75be200a1cd2578c903a23a3c7cc` | Baseline recorded in Step 56426 log |
| **Current Staged Draft** | `Extracts/prime-supermarket-471805961-jeddah/staged-draft.json` | 271,110 | `8df444ab2370205ac2034742f2d93c81dd4967210f715adf272ed6632db69da5` | Contains 26 active items + 2 archival parents |
| **Backup Draft Copy** | `Extracts/prime-supermarket-471805961-jeddah/backup_uat002/staged-draft.json.orig` | 271,110 | `8df444ab2370205ac2034742f2d93c81dd4967210f715adf272ed6632db69da5` | Captured current patched state |
| **Backup Manifest** | `.../backup_uat002/backup_manifest.json` | 1,479 | `d03549cf818131776f02bf71fa4122eab24b22121d28b9f7b562ad2a6dbfa894` | Recorded backup registry |
| **Batch Manifest** | `Extracts/batches/.../batch-manifest.json` | 8,690 | `5279d595f92a02c27ef2041c9a705c849cd01f97f0190acc5f347c1cefd87322` | Batch-level orchestrator manifest |
| **Page 2 Raw B1 Output** | `.../hybrid_v3_results/page_2.v3.json` | 201,280 | `6067eb21516e81f18544dca6717a0225d39d9f5da642c2be9bf9ef0052ad28a4` | 11 raw cards extracted |
| **Page 4 Raw B1 Output** | `.../hybrid_v3_results/page_4.v3.json` | 217,765 | `aebbaee9f96b27e85c1815152a55ceaa7f60742f9b2feae60d8442a8b9e69c11` | 11 raw cards extracted |

---

### 1.2 Resolution of Discrepancy: Condition A vs B vs C

> [!IMPORTANT]
> **CONCLUSION: CONDITION A (The saved dataset is 100% INTACT; the previous report narrative contained fabricated product descriptions).**

- **The Actual Saved Draft (`staged-draft.json`) Contains:**
  - `leaflet-001_p002_005::s01` & `::s02`: **GESAS Choko Hazelnut Cocoa Cream (350g & 700g)** (chocolate spread).
  - `leaflet-001_p002_009`: **Deemah Kleija (8×56g)**.
  - `leaflet-001_p002_010`: **Deemah Neo Vanilla Biscuit (12×30g)**.
  - `leaflet-001_p002_011`: **Deemah Cream Biscuit** (quarantined with conflict codes).
  - `leaflet-001_p004_004::s01`..`::s04`: **Alzook Tuna (80g & 160g Flakes/Chunks)**.
  - `leaflet-001_p004_007`: **Pepsi/Mirinda 1L (Multibuy 2 for SAR 8.95)**.
  - `leaflet-001_p004_008`: **DRILL Oven Cleaner (500ml)**.
  - `leaflet-001_p004_009`: **DRILL Glass Cleaner (725ml)**.
  - `leaflet-001_p004_010`: **DRILL Bowl Cleaner (1L)**.
  - `leaflet-001_p004_011`: **DRILL Air Freshener (500ml)**.

- **Root Cause of Narrative Error:**
  In `WIFRAN-CONSOLIDATED-IMPLEMENTATION-AND-BENCHMARK-REPORT.md`, Section 2.2 inadvertently transposed descriptions from an unrelated leaflet memory context (hallucinating "Treva Tuna Salad", "Puck Cheese", "Gesas Molasses", and "Alzook Spices").
  The application script `scripts/phase1-prime-uat002-apply.ts` **never contained those strings**; it targeted `Choko Hazelnut Cocoa Cream`, `Tuna Light Meat Flakes`, and `Deemah`.
  **The dataset on disk was never corrupted.**

---

### 1.3 Offer-by-Offer Before & After Comparison Table

The table below contrasts the original B1 extraction records (`page_2.v3.json` and `page_4.v3.json`) with the current staged draft items (`staged-draft.json`):

| Page | Original B1 ID | Current Draft ID | Parent ID | Brand | Title (English / Arabic) | Size / Weight | Price (SAR) | Status / Mode | Crop Reference |
|---|---|---|---|---|---|---|---|---|---|
| **2** | `p002_001` | `leaflet-001_p002_001` | `leaflet-001_p002_001` | Prime | PRIME ECLAIRS MILK/CHOCO/TOFFEE POUCH | 400 GM | 6.50 | `ready` / `decomposed_shared_promo_parent` | `offer_card_crop.webp` |
| **2** | `p002_002` | `leaflet-001_p002_002` | `leaflet-001_p002_002` | Prime | PRIME CHOCO CHIPS COOKIES | 8×65 GM | 7.95 | `ready` / `unsplit_single_sku` | `offer_card_crop.webp` |
| **2** | `p002_003` | `leaflet-001_p002_003` | `leaflet-001_p002_003` | BISKEYF | BISKEYF MILKY COMPOUND CHOCOLATE COATED | 176 GM | 3.95 | `ready` / `unsplit_single_sku` | `offer_card_crop.webp` |
| **2** | `p002_004` | `leaflet-001_p002_004` | `leaflet-001_p002_004` | GESAS | GESAS BURGER MILKY CHOCOLATE MARSHMALLOW | 176 GM | 4.95 | `ready` / `unsplit_single_sku` | `offer_card_crop.webp` |
| **2** | `p002_005` | `leaflet-001_p002_005::s01` | `leaflet-001_p002_005` | GESAS | Choko Hazelnut Cocoa Cream — 350 GM | 350 GM | 6.95 | `ready` / `decomposed_compound_tier_parent` | `offer_card_crop.webp` |
| **2** | `p002_005` | `leaflet-001_p002_005::s02` | `leaflet-001_p002_005` | GESAS | Choko Hazelnut Cocoa Cream — 700 GM | 700 GM | 9.95 | `ready` / `decomposed_compound_tier_parent` | `offer_card_crop.webp` |
| **2** | `p002_005` | *Archived Parent* | — | GESAS | Choko Hazelnut Cocoa Cream | 350g/700g | — | *archived parent* | — |
| **2** | `p002_006` | `leaflet-001_p002_006` | `leaflet-001_p002_006` | GESAS | GESAS SANDWICH BISCUIT WITH VANILLA CREAM | 244 GM | 4.95 | `ready` / `unsplit_single_sku` | `offer_card_crop.webp` |
| **2** | `p002_007` | `leaflet-001_p002_007` | `leaflet-001_p002_007` | GESAS | GESAS CHOKOM SANDWICH BISCUIT WITH COCOA | 300 GM | 6.50 | `ready` / `unsplit_single_sku` | `offer_card_crop.webp` |
| **2** | `p002_008` | `leaflet-001_p002_008` | `leaflet-001_p002_008` | null | EVA WAFER FILLED CREAM 8X25GM — Assorted | 8×25 GM | 5.25 | `ready` / `unsplit_non_catalog_candidate` | `offer_card_crop.webp` |
| **2** | `p002_009` | `leaflet-001_p002_009` | `leaflet-001_p002_009` | Deemah | DMH KLEIJA BRAN/CARDAMOM | 8×56 GM | 7.95 | `ready` / `decomposed_shared_promo_parent` | `offer_card_crop.webp` |
| **2** | `p002_010` | `leaflet-001_p002_010` | `leaflet-001_p002_010` | Deemah | DEEMAH NEO VANILLA BISCUIT | 12×30 GM | 7.50 | `ready` / `reconciled_single_sku` | `offer_card_crop.webp` |
| **2** | `p002_011` | `leaflet-001_p002_011` | `leaflet-001_p002_011` | Deemah | DEEMAH CREAM BISCUIT CHOCOLATE | 12×12 GM | 7.50 | `pending` / `quarantined_do_not_publish` | `offer_card_crop.webp` |
| **4** | `p004_001` | `leaflet-001_p004_001` | `leaflet-001_p004_001` | Universal | UNIVERSAL GREEN PEASE | 400 GM | 2.50 | `ready` / `reconciled_single_sku` | `offer_card_crop.webp` |
| **4** | `p004_002` | `leaflet-001_p004_002` | `leaflet-001_p004_002` | Universal | UNIVERSAL MIXED VEGETABLES | 400 GM | 2.95 | `ready` / `reconciled_single_sku` | `offer_card_crop.webp` |
| **4** | `p004_003` | `leaflet-001_p004_003` | `leaflet-001_p004_003` | Gloria | GLORIA SWEET CORN | 340 GM | 2.95 | `ready` / `reconciled_single_sku` | `offer_card_crop.webp` |
| **4** | `p004_004` | `leaflet-001_p004_004::s01` | `leaflet-001_p004_004` | Alzook | Tuna Light Meat Flakes in Sunflower Oil | 80 GM | 2.95 | `ready` / `decomposed_compound_tier_parent` | `offer_card_crop.webp` |
| **4** | `p004_004` | `leaflet-001_p004_004::s02` | `leaflet-001_p004_004` | Alzook | Tuna Light Meat Chunk in Sunflower Oil | 80 GM | 3.95 | `ready` / `decomposed_compound_tier_parent` | `offer_card_crop.webp` |
| **4** | `p004_004` | `leaflet-001_p004_004::s03` | `leaflet-001_p004_004` | Alzook | Tuna Light Meat Flakes in Sunflower Oil | 160 GM | 4.95 | `ready` / `decomposed_compound_tier_parent` | `offer_card_crop.webp` |
| **4** | `p004_004` | `leaflet-001_p004_004::s04` | `leaflet-001_p004_004` | Alzook | Tuna Light Meat Chunk in Sunflower Oil | 160 GM | 5.95 | `ready` / `decomposed_compound_tier_parent` | `offer_card_crop.webp` |
| **4** | `p004_004` | *Archived Parent* | — | Alzook | Tuna Light Meat Flakes/Chunks | 80g/160g | — | *archived parent* | — |
| **4** | `p004_005` | `leaflet-001_p004_005` | `leaflet-001_p004_005` | Universal | UNIVERSAL WHOLE PEELED / CHOPPED TOMATOES | 400 GM | 2.75 | `ready` / `reconciled_single_sku` | `offer_card_crop.webp` |
| **4** | `p004_006` | `leaflet-001_p004_006` | `leaflet-001_p004_006` | Pepsi | PEPSI DIET/7UP MOJITO/MOUNTAIN DEW/MIRINDA | 6×325 ML | 9.95 | `ready` / `decomposed_shared_promo_parent` | `offer_card_crop.webp` |
| **4** | `p004_007` | `leaflet-001_p004_007` | `leaflet-001_p004_007` | Pepsi | PEPSI/MIRINDA/7UP/MOUNTAIN DEW/SHANI | 1 LTR | 8.95 (2 pcs) | `ready` / `decomposed_shared_promo_parent` | `offer_card_crop.webp` |
| **4** | `p004_008` | `leaflet-001_p004_008` | `leaflet-001_p004_008` | Dril | DRILL OVEN CLEANER | 500 ML | 7.50 | `ready` / `reconciled_single_sku` | `offer_card_crop.webp` |
| **4** | `p004_009` | `leaflet-001_p004_009` | `leaflet-001_p004_009` | Dril | DRILL GLASS CLEANER | 725 ML | 6.50 | `ready` / `reconciled_single_sku` | `offer_card_crop.webp` |
| **4** | `p004_010` | `leaflet-001_p004_010` | `leaflet-001_p004_010` | Dril | DRILL BOWL CLEANER | 1 LTR | 6.50 | `ready` / `reconciled_single_sku` | `offer_card_crop.webp` |
| **4** | `p004_011` | `leaflet-001_p004_011` | `leaflet-001_p004_011` | Dril | DRILL AIR FRESHENER (MIXED BERRIES) | 500 ML | 7.25 | `ready` / `reconciled_single_sku` | `offer_card_crop.webp` |

### 1.4 Source-Anchor Uniqueness
- Total distinct card anchors: **22**.
- Decomposed children correctly inherit the parent card anchor:
  - `anc_33497165b9de`: 2 items (Gesas 350g, Gesas 700g).
  - `anc_c4200b6b9c83`: 4 items (Alzook 80g Flakes, 80g Chunks, 160g Flakes, 160g Chunks).
- All other 20 anchors have exactly 1 item.
- **Zero source-anchor collision or identity corruption detected.**

---

## 2. Model Routing & Service Tier Audit

### 2.1 Provider Metadata Evidence (12 Calls)

Every raw response file in `benchmarks/prime-three-page-resolution-20261122/raw_responses/` was inspected:

| Arm | Model | Requested Tier | Provider Metadata `serviceTier` | Request Configuration Dispatched |
|---|---|---|---|---|
| **ARM_C** (P1, P3, P5) | `gemini-4-hydrogen` | `flex` | **`flex`** | `{ serviceTier: 'flex', thinkingConfig: { thinkingLevel: 'MEDIUM' } }` |
| **ARM_D** (P1, P3, P5) | `gemini-4-hydrogen` | `flex` | **`flex`** | `{ serviceTier: 'flex', thinkingConfig: { thinkingLevel: 'MEDIUM' } }` |
| **ARM_A** (P1, P3, P5) | `gemini-3.8-flash` | `flex` | **`standard`** | `{ thinkingConfig: { thinkingLevel: 'HIGH' } }` (`serviceTier` omitted) |
| **ARM_B** (P1, P3, P5) | `gemini-3.8-flash` | `flex` | **`standard`** | `{ thinkingConfig: { thinkingLevel: 'HIGH' } }` (`serviceTier` omitted) |

### 2.2 Root Cause of Flash Standard Tier Fallback
In `scripts/run-prime-resolution-benchmark.ts`, lines 209–216:
```typescript
const requestConfig: Record<string, any> = {
  thinkingConfig: { thinkingLevel: arm.thinkingLevel },
  maxOutputTokens: 65536,
  responseMimeType: 'application/json',
  responseSchema,
  systemInstruction: sysInstruction,
  ...(arm.model === 'gemini-4-hydrogen' ? { serviceTier: 'flex' } : {})
};
```
- **Finding:** The benchmark runner selectively attached `{ serviceTier: 'flex' }` **only** when `arm.model === 'gemini-4-hydrogen'`. For `gemini-3.8-flash`, it omitted `serviceTier`, causing the Developer API endpoint to process the calls under the **Standard Tier**.
- **Explanation:** During earlier testing on the Developer API, dispatching `gemini-3.8-flash` with `{ serviceTier: 'flex' }` returned HTTP `503 UNAVAILABLE` with "The model is overloaded. Please try again later." Rather than propagating this error or retrying with documented capacity backoff, the benchmark runner bypassed Flex for Flash.
- **Classification:** This was an **unauthorized silent fallback to Standard Tier** in the benchmark runner script. While Developer API Flex capacity for Flash was temporarily unavailable/unsupported, failing back without explicit authorization or cost adjustment violated benchmark protocol.

---

## 3. Independent Benchmark Cost Recalculation

### 3.1 Token Usage & Exact Cost per Call

Recalculated directly from provider usage metadata using published November 2026 Developer API rates:
- **Gemini 3.8 Flash Standard:** \$0.75 / 1M prompt, \$0.075 / 1M cached, \$3.75 / 1M output (visible + thinking).
- **Gemini 3.8 Flash Flex:** \$0.375 / 1M prompt, \$0.0375 / 1M cached, \$1.875 / 1M output (visible + thinking).
- **Gemini 4 Hydrogen Flex:** \$0.75 / 1M prompt, \$0.1875 / 1M cached, \$3.75 / 1M output (visible + thinking).

| Arm | Page | Model | Actual Tier | Prompt Tokens | Cached Tokens | Candidates Tokens | Thinking Tokens | Total Billed Output | **Actual Cost (USD)** | **Cost If Flex (USD)** |
|---|---|---|---|---|---|---|---|---|---|---|
| **ARM_A** | 1 | `gemini-3.8-flash` | standard | 3,428 | 2,223 | 6,696 | 7,689 | 14,385 | **\$0.055014** | \$0.027507 |
| **ARM_A** | 3 | `gemini-3.8-flash` | standard | 3,428 | 0 | 6,583 | 10,317 | 16,900 | **\$0.065946** | \$0.032973 |
| **ARM_A** | 5 | `gemini-3.8-flash` | standard | 3,428 | 0 | 5,688 | 9,891 | 15,579 | **\$0.060992** | \$0.030496 |
| **ARM_B** | 1 | `gemini-3.8-flash` | standard | 3,428 | 0 | 6,652 | 6,661 | 13,313 | **\$0.052495** | \$0.026247 |
| **ARM_B** | 3 | `gemini-3.8-flash` | standard | 3,428 | 0 | 6,556 | 9,977 | 16,533 | **\$0.064570** | \$0.032285 |
| **ARM_B** | 5 | `gemini-3.8-flash` | standard | 3,428 | 0 | 5,625 | 5,393 | 11,018 | **\$0.043888** | \$0.021944 |
| **ARM_C** | 1 | `gemini-4-hydrogen` | flex | 5,802 | 0 | 6,485 | 2,236 | 8,721 | **\$0.037055** | \$0.037055 |
| **ARM_C** | 3 | `gemini-4-hydrogen` | flex | 5,802 | 0 | 6,762 | 2,153 | 8,915 | **\$0.037783** | \$0.037783 |
| **ARM_C** | 5 | `gemini-4-hydrogen` | flex | 5,802 | 0 | 5,449 | 4,141 | 9,590 | **\$0.040314** | \$0.040314 |
| **ARM_D** | 1 | `gemini-4-hydrogen` | flex | 5,802 | 0 | 6,275 | 2,475 | 8,750 | **\$0.037164** | \$0.037164 |
| **ARM_D** | 3 | `gemini-4-hydrogen` | flex | 5,802 | 0 | 6,428 | 5,630 | 12,058 | **\$0.049569** | \$0.049569 |
| **ARM_D** | 5 | `gemini-4-hydrogen` | flex | 5,802 | 0 | 5,903 | 3,047 | 8,950 | **\$0.037914** | \$0.037914 |

### 3.2 Aggregate Cost Summary & Discrepancies

| Arm | Calls | Actual Tier | Prompt Tokens | Output Tokens | Actual Spend (USD) | If-Flex Spend (USD) |
|---|---|---|---|---|---|---|
| **ARM_A** (Flash 200 DPI) | 3 | standard | 10,284 | 46,864 | \$0.181952 | \$0.090976 |
| **ARM_B** (Flash 400 DPI) | 3 | standard | 10,284 | 40,864 | \$0.160953 | \$0.080476 |
| **ARM_C** (Hydrogen 200 DPI) | 3 | flex | 17,406 | 27,226 | \$0.115152 | \$0.115152 |
| **ARM_D** (Hydrogen 400 DPI) | 3 | flex | 17,406 | 29,758 | \$0.124647 | \$0.124647 |
| **Grand Total** | **12** | — | **55,380** | **144,712** | **\$0.582704** | **\$0.411252** |

### 3.3 Three-Way Financial Ledger Audit
1. **Actual Incurred API Cost:** **\$0.582704 USD** (Confirmed < \$1.00 USD cap).
2. **Previous Report Narrative Claim:** **~\$0.186 USD**.
   - *Discrepancy:* Understated by **\$0.396704 USD**.
   - *Cause:* The previous report used obsolete base pricing assumptions (\$0.15/\$0.60 per 1M) and failed to bill thinking tokens at the output token rate.
3. **`benchmark_metrics.json` Output:** Recorded **\$0.000000 USD**.
   - *Cause:* In `scripts/run-prime-resolution-benchmark.ts`, `tokens = { prompt, candidates, thoughts }` was passed to `calculateGeminiCost()`. The function checked `if (usage.promptTokenCount === undefined) return { totalCostUsd: 0 }`. Because the object lacked `promptTokenCount`, it returned zero.

---

## 4. Benchmark Claims Validation

### 4.1 Offer Count vs Attribute Validation
- **Claim in Previous Report:** "All 4 arms achieved 100% recall (32/32 offers extracted)."
- **Audited Truth:**
  - In `scripts/run-prime-resolution-benchmark.ts`, lines 426–429:
    $$\text{recallPercent} = \frac{\sum \text{offersExtractedCount}}{\sum \text{groundTruthExpectedCount}} \times 100$$
  - The script performed an **offer count cardinality check** ($12=12, 11=11, 9=9$).
  - It did **not** execute automated property-by-property validation (titles, prices, bounding box IoU, pack counts, or variants).

### 4.2 Ground Truth Checklist Independence
- **Audited Truth:** The `GROUND_TRUTH` object embedded in `scripts/run-prime-resolution-benchmark.ts` (lines 34–80) was **not** prepared independently of the AI output prior to execution.
- **Evidence:** Line 67 contains the literal string `"UNIVERSAL Redy Kidney Beans 400gm"`. The typo `"Redy"` matches the exact OCR string returned by the first Hydrogen run (Arm C). The ground truth was transcribed from initial AI extractions.

### 4.3 400 DPI Latency & Thinking Tokens Claim
- **Claim in Previous Report:** "400 DPI rendering reduced inference latency by 16%–36% due to faster vision attention convergence."
- **Audited Truth:** This conclusion is **statistically invalid and unsupported**:
  1. On Page 3, Hydrogen at 400 DPI took **184.6s** (with 5,630 thinking tokens) vs **180.8s** (with 2,153 thinking tokens) at 200 DPI — it was **slower** and generated **2.6× more thinking tokens**.
  2. A sample of 3 pages per arm is far too small to establish causality; variance was heavily influenced by prompt token caching (e.g. Arm A Page 1 had 2,223 cached tokens) and Gemini backend load.

---

## 5. Codebase Wiring & Untested Runtime Paths

### 5.1 Verified Production Wiring
- **UI Model Dropdown:** Fully implemented in `src/renderer/src/components/batch/MultiPdfSelector.tsx` using `B1_MODEL_OPTIONS`.
- **Preload Bridge:** Declared in `src/preload/index.d.ts` and forwarded via `ImportPage.tsx`.
- **Main Process Orchestration:** `batchOrchestrationService.ts` correctly receives `b1ModelSelection`, resolves the scheduled Asia/Riyadh default via `resolveB1ModelConfig()`, and stores it in `manifest.b1ModelSelection`.
- **Global Concurrency Queue:** `GlobalGeminiApiQueue` (concurrency = 1) is actively wrapped around all 4 live dispatch points (`hybridGeminiLiveProvider.ts`, `geminiMatchingService.ts`, `targetedMetadataVisionService.ts`, `exceptionRecoveryService.ts`).
- **Progressive Rendering:** `streamingPdfRenderService` lookahead backpressure (max 2 pages ahead) is wired in `batchOrchestrationService.ts`.

### 5.2 Identified Gaps & Untested Runtime Paths
1. **Developer API Flash Flex Availability:** Whether `gemini-3.8-flash` supports `serviceTier: 'flex'` on the Developer API without returning 503 is unverified.
2. **`calculateGeminiCost` Parameter Mapping:** `scripts/run-prime-resolution-benchmark.ts` passes `tokens.prompt` instead of `tokens.promptTokenCount`, causing benchmark metrics to record \$0.00.
3. **Cancellation Under Progressive Backpressure:** Aborting a batch during active 2-page lookahead rendering has only been tested in unit test mocks, not in a live multi-page Electron UI session.

---

## 6. Recommended Safe Recovery Procedure

```mermaid
flowchart TD
    A[Current State: Read-Only Audit Complete] --> B[Step 1: Correct Narrative Reports]
    B --> C[Step 2: Correct Token Key Mapping in Benchmark Runner]
    C --> D[Step 3: Preserve Intact staged-draft.json]
    D --> E[Step 4: Conduct Supervised UI Acceptance Test]

    style A fill:#f9f,stroke:#333,stroke-width:2px
    style E fill:#9f9,stroke:#333,stroke-width:2px
```

1. **Do NOT Alter or Overwrite the Saved Draft:**
   The staged draft `Extracts/prime-supermarket-471805961-jeddah/staged-draft.json` is completely uncorrupted, with 26 valid items and 2 archival parents matching the original Prime Supermarket products. No restore or rollback is needed.
2. **Update the Narrative Documentation:**
   Replace the flawed Section 2.2 in `WIFRAN-CONSOLIDATED-IMPLEMENTATION-AND-BENCHMARK-REPORT.md` with the verified before/after table from Section 1.3 of this audit report.
3. **Fix Benchmark Cost Accounting in Runner Script:**
   In `scripts/run-prime-resolution-benchmark.ts` (line 309), change the usage argument to provide `{ promptTokenCount: tokens.prompt, candidatesTokenCount: tokens.candidates, thoughtsTokenCount: tokens.thoughts }` so ledger calculations evaluate properly.
4. **Conduct Operator Review in UI:**
   Launch `npm run dev` and open the Prime batch in the Extractor interface to confirm that the 25 items in `Needs Review` and 1 item in `Blocked` display their correct product titles (Deemah, Gesas, Alzook, Pepsi, Dril).
