# WIFRAN — B1 PROMPT R2 LIVE A/B BENCHMARK REPORT
## Controlled Benchmark: Baseline (`extraction_v3_stage2_r1`) vs Candidate R2 (`extraction_v3_b1_opt_r2`)

**Executed:** November 24, 2026 (05:01–05:05 UTC+3)  
**Model & Thinking:** `gemini-3.8-flash` | Thinking Level: `MEDIUM`  
**Provider & Routing:** Vertex AI Flex PayGo (`global` endpoint, `X-Vertex-AI-LLM-Shared-Request-Type: flex`)  
**Resolution:** 400 DPI (`3305 x 4677` PNG)  
**Schema Contract:** `wifran.extractor.card/3.0` (Byte-identical SHA-256: `1633a3be8b7f828bf8c8178c66ce956497af3ae94da8112aefe3643c8f66d60f`)  
**Authorized Cap:** $0.50 | **Actual Total Spend:** **$0.0712** (14.2% of cap)  
**Production Default Status:** **Locked to Baseline (`extraction_v3_stage2_r1`) — Untouched**  

---

## 1. Executive Summary

A controlled, paid 4-call A/B benchmark was executed to compare the active production baseline prompt against the architect-reviewed candidate prompt:
- **Baseline Prompt:** `extraction_v3_stage2_r1` (SHA-256: `59941075ce1b47c632e2cb0e9d58c852841bf83a98bd79b2625886d092f788ad`)
- **Candidate R2 Prompt:** `extraction_v3_b1_opt_r2` (SHA-256: `1edfed4e7925320a41587def9bcfdeb3df7cafdda55b261b2f5f6fd48cb0f336`)

The benchmark used a balanced Latin-square design across two diverse supermarket leaflet pages at 400 DPI:
1. **Lulu Hypermarket — Page 2:** Cooking oils, coconut oil, olive oil, and ghee (13 expected offers).
2. **Makkah Hypermarket — Page 1:** Diverse promotional grid covering groceries, fresh loose produce, butchery/fish, personal care, electronics, appliances, and textiles (15 expected offers).

### Core Benchmark Findings:
1. **100% Offer Recall Maintained:** Both Baseline and Candidate R2 extracted **13 out of 13 Lulu offers (100%)** and **15 out of 15 Makkah offers (100%)**. Zero hallucinated cards and zero missed cells across all 4 calls (56 total offers).
2. **Significant Thinking Token Reduction on Lulu (-49.6%):** On Lulu Page 2, Candidate R2 reduced thinking tokens from **1,459 down to 736 (-49.6%)**, yielding a **7.0% net cost reduction per page** ($0.01638 vs $0.01762).
3. **Cost Neutrality on Makkah (-0.5%):** On Makkah Page 1, total cost was virtually identical ($0.01855 vs $0.01864). Candidate R2 produced 199 fewer visible output tokens (-2.6%), which fully offset the additional input tokens of the expanded prompt.
4. **Decoupled Factory Bonus Breakthrough:** On Lulu Offer L07 (Afia Corn Oil 1.5L 2s + Tuna 90g Free), Candidate R2 correctly decoupled the promotion into two distinct structured `sub_items[]` (1.5L Corn Oil with pack count 2, and 90g Tuna with pack count 1). In contrast, Baseline created a composite title string `"Afia Corn Oil + Tuna"` and lost the 90g net content entirely.
5. **100% Zod Schema Validity:** Every extracted offer across all 4 calls (56/56 cards) achieved 100% conformance against `v3PageExtractionCardSchema` with zero schema violations.
6. **Strict Safety Compliance:** Zero Supabase writes occurred, no database records were modified, and the production default remains locked to `extraction_v3_stage2_r1`.

---

## 2. Quantitative Results & Token Accounting

### A. Call-by-Call Execution Summary

| Call # | Page & Retailer | Prompt Arm | Duration (s) | Input Tokens | Thinking Tokens | Visible Output Tokens | Total Tokens | Call Cost (USD) | Offers Extracted | Finish Reason |
| :---: | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Call 1** | Lulu Page 2 | **Baseline** (`stg2_r1`) | 50.84s | 5,733 | 1,459 | 6,791 | 13,983 | **$0.017619** | 13 / 13 | `STOP` |
| **Call 2** | Makkah Page 1 | **Candidate R2** (`opt_r2`) | 61.08s | 6,080 | 1,197 | 7,483 | 14,760 | **$0.018555** | 15 / 15 | `STOP` |
| **Call 3** | Makkah Page 1 | **Baseline** (`stg2_r1`) | 50.75s | 5,736 | 1,113 | 7,682 | 14,531 | **$0.018642** | 15 / 15 | `STOP` |
| **Call 4** | Lulu Page 2 | **Candidate R2** (`opt_r2`) | 54.91s | 6,077 | **736** | 6,786 | 13,599 | **$0.016383** | 13 / 13 | `STOP` |

---

### B. Head-to-Head Comparison by Page

#### 1. Lulu Hypermarket — Page 2 (Cooking Oils, 13 Offers)

| Metric | Baseline (Call 1) | Candidate R2 (Call 4) | Delta (R2 vs Baseline) | % Change |
| :--- | :---: | :---: | :---: | :---: |
| **Thinking Tokens** | **1,459** | **736** | **-723** | **-49.55%** |
| **Visible Output Tokens** | 6,791 | 6,786 | -5 | -0.07% |
| **Input Tokens (Total)** | 5,733 | 6,077 | +344 | +6.00% |
| — Text Prompt Tokens | 4,641 | 4,985 | +344 | +7.41% |
| — Image Modality Tokens | 1,092 | 1,092 | 0 | 0.00% |
| **Total Tokens** | 13,983 | 13,599 | -384 | -2.75% |
| **Input Cost ($0.375/M)** | $0.002150 | $0.002279 | +$0.000129 | +6.00% |
| **Output Cost ($1.875/M)** | $0.012733 | $0.012724 | -$0.000009 | -0.07% |
| **Thinking Cost ($1.875/M)** | **$0.002736** | **$0.001380** | **-$0.001356** | **-49.55%** |
| **Total Cost per Page** | **$0.017619** | **$0.016383** | **-$0.001236** | **-7.02%** |
| **Latency (s)** | 50.84s | 54.91s | +4.07s | +8.01% |
| **Offer Recall** | 13 / 13 (100%) | 13 / 13 (100%) | 0 | Parity |

#### 2. Makkah Hypermarket — Page 1 (Hot Deals / Cool Savings, 15 Offers)

| Metric | Baseline (Call 3) | Candidate R2 (Call 2) | Delta (R2 vs Baseline) | % Change |
| :--- | :---: | :---: | :---: | :---: |
| **Thinking Tokens** | 1,113 | 1,197 | +84 | +7.55% |
| **Visible Output Tokens** | 7,682 | 7,483 | -199 | -2.59% |
| **Input Tokens (Total)** | 5,736 | 6,080 | +344 | +6.00% |
| — Text Prompt Tokens | 4,644 | 4,988 | +344 | +7.41% |
| — Image Modality Tokens | 1,092 | 1,092 | 0 | 0.00% |
| **Total Tokens** | 14,531 | 14,760 | +229 | +1.58% |
| **Input Cost ($0.375/M)** | $0.002151 | $0.002280 | +$0.000129 | +6.00% |
| **Output Cost ($1.875/M)** | $0.014404 | $0.014031 | -$0.000373 | -2.59% |
| **Thinking Cost ($1.875/M)** | $0.002087 | $0.002244 | +$0.000157 | +7.55% |
| **Total Cost per Page** | **$0.018642** | **$0.018555** | **-$0.000087** | **-0.47%** |
| **Latency (s)** | 50.75s | 61.08s | +10.33s | +20.35% |
| **Offer Recall** | 15 / 15 (100%) | 15 / 15 (100%) | 0 | Parity |

---

### C. Aggregate Two-Page Benchmark Comparison

| Metric | Baseline Combined | Candidate R2 Combined | Net Delta | Overall % Delta |
| :--- | :---: | :---: | :---: | :---: |
| **Total Spend (USD)** | **$0.036261** | **$0.034938** | **-$0.001323** | **-3.65%** |
| **Total Thinking Tokens** | **2,572** | **1,933** | **-639** | **-24.84%** |
| **Total Output Tokens** | 14,473 | 14,269 | -204 | -1.41% |
| **Total Input Tokens** | 11,469 | 12,157 | +688 | +6.00% |
| **Total Elapsed Latency** | 101.59s | 115.99s | +14.40s | +14.17% |
| **Average Cost per Page** | $0.01813 | $0.01747 | -$0.00066 | -3.65% |
| **Total Offers Extracted** | 28 / 28 (100%) | 28 / 28 (100%) | 0 | 100% Recall Parity |

---

## 3. Qualitative Extraction & Factual Accuracy Audit

Extraction quality was evaluated against the ground-truth reference checklist ([quality-reference-checklist.md](file:///f:/Work/AI%20Projects/wifran-offers-extractor/benchmarks/b1-prompt-optimization-ab/quality-reference-checklist.md)).

### A. Lulu Hypermarket — Page 2 (13 Offers)

| Offer # | Product Name | Ground Truth | Baseline (Call 1) | Candidate R2 (Call 4) | Evaluation |
| :---: | :--- | :---: | :---: | :---: | :--- |
| **L01** | Noor Sunflower Oil 1.5Ltr 2s | 34.99 / 44.95, pack=2, 1.5L | 34.99 / 44.95, pack=2, 1.5L | 34.99 / 44.95, pack=2, 1.5L | **Exact Match** |
| **L02** | Alya Sunflower Oil 3 L | 28.99 / 39.95, pack=1, 3L | 28.99 / 39.95, pack=1, 3L | 28.99 / 39.95, pack=1, 3L | **Exact Match** |
| **L03** | Crystal Sunflower Oil 1.5lt | 10.99 / 22.99, pack=1, 1.5L | 10.99 / 22.99, pack=1, 1.5L | 10.99 / 22.99, pack=1, 1.5L | **Exact Match** |
| **L04** | Rahaf Sunflower Oil 5lt | 47.99 / 54.50, pack=1, 5L | 47.99 / 54.50, pack=1, 5L | 47.99 / 54.50, pack=1, 5L | **Exact Match** |
| **L05** | Afia Corn Plus Oil 1.5lt 2s | 39.99 / 49.75, pack=2, 1.5L | 39.99 / 49.75, pack=2, 1.5L | 39.99 / 49.75, pack=2, 1.5L | **Exact Match** |
| **L06** | Lulu Coconut Oil 1Ltr | 16.99 / 34.95, pack=1, 1L | 16.99 / 34.95, pack=1, 1L | 16.99 / 34.95, pack=1, 1L | **Exact Match** |
| **L07** | Afia Corn Oil 1.5L 2s + Tuna 90g | 44.99 / 54.95, 2x1.5L + 1x90g | Single composite sub-item: `"Afia Corn Oil + Tuna"`, size=1.5L (tuna 90g lost) | **Two distinct sub-items:** `s01`: 1.5L Corn Oil (pack=2); `s02`: 90g Tuna (pack=1) | **R2 Superior (Decoupled Bonus)** |
| **L08** | Olite Canola Oil 1.5lt 2s | 37.99 / 49.50, pack=2, 1.5L | 37.99 / 49.50, pack=2, 1.5L | 37.99 / 49.50, pack=2, 1.5L | **Exact Match** |
| **L09** | Al Arabi Vegetable Oil 10lt | 109.99 / 137.00, pack=1, 10L | 109.99 / 137.00, pack=1, 10L | 109.99 / 137.00, pack=1, 10L | **Exact Match** |
| **L10** | Coco Organic Coconut Oil 1lt | 21.99 / 32.95, pack=1, 1L | 21.99 / 32.95, pack=1, 1L | 21.99 / 32.95, pack=1, 1L | **Exact Match** |
| **L11** | Al Basha Pomace EVOO 2L | 49.99 / 81.95, pack=1, 2L | 49.99 / 81.95, pack=1, 2L | 49.99 / 81.95, pack=1, 2L | **Exact Match** |
| **L12** | Afia Organic EVOO Tin 2lt | 94.99 / 169.00, pack=1, 2L | 94.99 / 169.00, pack=1, 2L | 94.99 / 169.00, pack=1, 2L | **Exact Match** |
| **L13** | Almarai Pure Butter Ghee 400g | 21.99 / 34.50, pack=1, 400g | 21.99 / 34.50, pack=1, 400g | 21.99 / 34.50, pack=1, 400g | **Exact Match** |

> [!IMPORTANT]
> **Key Qualitative Finding on L07:**
> In Baseline, the model produced `sub_items[0].product_name_en = "Afia Corn Oil + Tuna"`, conflating both commodities into one text string with `each_size_value = 1.5` and `each_size_unit = "l"`. The bonus tuna's 90g net weight was completely lost.
> In Candidate R2, the model obeyed the reconciled Section 4.D instruction, populating:
> - `sub_item[0]`: `Corn Oil` (1.5 L, manufacturer_pack_count: 2)
> - `sub_item[1]`: `Tuna` (90 g, manufacturer_pack_count: 1)
> This cleanly preserves both physical products for catalog matching and price-per-unit indexing downstream.

---

### B. Makkah Hypermarket — Page 1 (15 Offers)

| Offer # | Product Name | Ground Truth | Baseline (Call 3) | Candidate R2 (Call 2) | Evaluation |
| :---: | :--- | :---: | :---: | :---: | :--- |
| **M01** | Cinar Cooking Oil 1.5 Ltr | 12.95 / 17.95, pack=1, 1.5L | 12.95 / 17.95, pack=1, 1.5L | 12.95 / 17.95, pack=1, 1.5L | **Exact Match** |
| **M02** | Taza Baladi Brown Eggs 30pcs | 12.95 / 21.95, `piece_or_tray`, pack=1, 30 pcs | `piece_or_tray`, pack=1, 30 pcs | `piece_or_tray`, pack=1, 30 pcs | **Exact Match (Egg Tray Rule Passed)** |
| **M03** | Cafe Amour Instant Coffee 200gm | 15.95 / 19.95, pack=1, 200g | 15.95 / 19.95, pack=1, 200g | 15.95 / 19.95, pack=1, 200g | **Exact Match** |
| **M04** | La Tansa Jasmine Rice 5 Kg | 24.95 / 33.95, pack=1, 5kg | 24.95 / 33.95, pack=1, 5kg | 24.95 / 33.95, pack=1, 5kg | **Exact Match** |
| **M05** | Oreo Original 12x36.8gm | 10.95 / 15.95, `sealed_multipack`, pack=12, 36.8g | `sealed_multipack`, pack=12, 36.8g | `sealed_multipack`, pack=12, 36.8g | **Exact Match (No Total Weight Multiplication)** |
| **M06** | Mixed Nuts 500gm | 16.95 / 21.95, pack=1, 500g | 16.95 / 21.95, pack=1, 500g | 16.95 / 21.95, pack=1, 500g | **Exact Match** |
| **M07** | Mixed Minis Bag 400gm | 17.95 / 24.95, pack=1, 400g | 17.95 / 24.95, pack=1, 400g | 17.95 / 24.95, pack=1, 400g | **Exact Match** |
| **M08** | Onion Kg | 3.95 / 6.95, `weighed_per_kg`, pack=null, 1kg | `weighed_per_kg`, pack=null, 1kg | `weighed_per_kg`, pack=null, 1kg | **Exact Match (Fresh Weighed Rule Passed)** |
| **M09** | Milk Fish Taiwan | 29.95 / 36.95, `weighed_per_kg`, pack=null, 1kg | `weighed_per_kg`, pack=null, 1kg | `weighed_per_kg`, pack=null, 1kg | **Exact Match (Fresh Weighed Rule Passed)** |
| **M10** | Papaya Yellow | 2.95 / 4.95, `weighed_per_kg`, pack=null, 1kg | `weighed_per_kg`, pack=null, 1kg | `weighed_per_kg`, pack=null, 1kg | **Exact Match (Fresh Weighed Rule Passed)** |
| **M11** | Pantene Shampoo 500ml | 12.95 / 19.95, personal care | 12.95 / 19.95, personal care | 12.95 / 19.95, personal care | **Exact Match** |
| **M12** | Aywa Wash Detergent Powder 1.5kg | 7.95 / 12.95, household | 7.95 / 12.95, household | 7.95 / 12.95, household | **Exact Match** |
| **M13** | Smart Watch | 15.00 / 39.00, `electronics` | 15.00 / 39.00, `electronics` | 15.00 / 39.00, `electronics` | **Exact Match (Non-Grocery Domain Passed)** |
| **M14** | Micro Speed Dry Iron MS-9806 | 22.00 / 49.00, `appliance`, model=MS-9806 | `appliance`, model=MS-9806 | `appliance`, model=MS-9806 | **Exact Match (Appliance Specs Extracted)** |
| **M15** | Trend Blanket 160x220 | 15.00 / 39.00, `textiles_home`, dim=160x220 | `textiles_home`, dim="160x220 cm" | `textiles_home`, dim="160x220" | **Exact Match (Textile Specs Extracted)** |

---

### C. Assortment Conflict Detection

Both Baseline and Candidate R2 exhibited identical conflict detection behavior without false positives:
- **`INCOMPLETE_VISIBLE_ASSORTMENT`** was correctly flagged on exactly three offers across both arms:
  1. `Pantene Shampoo 500ml` (visible assortment badge and multiple bottle variants).
  2. `Smart Watch` (visible multi-color options badge).
  3. `Trend Super Soft Blanket 160x220` (visible assorted color swatches badge).
- On Lulu Page 2, neither prompt raised spurious conflict codes (0 conflicts across all 13 offers).

---

## 4. Bounding Box Geometry & Structured Output Conformance

### A. Component Box Completeness

| Box Key | Lulu Baseline (Call 1) | Lulu Candidate R2 (Call 4) | Makkah Baseline (Call 3) | Makkah Candidate R2 (Call 2) |
| :--- | :---: | :---: | :---: | :---: |
| `components.product_graphic_box` | 13 / 13 (100%) | 13 / 13 (100%) | 15 / 15 (100%) | 15 / 15 (100%) |
| `components.promo_price_box` | 13 / 13 (100%) | 13 / 13 (100%) | 15 / 15 (100%) | 15 / 15 (100%) |
| `components.title_text_box` | 13 / 13 (100%) | 13 / 13 (100%) | 15 / 15 (100%) | 15 / 15 (100%) |
| `components.original_price_box` | 13 / 13 (100%) | 13 / 13 (100%) | 15 / 15 (100%) | 15 / 15 (100%) |
| `components.unit_and_size_badge_box` | **0 / 13 (0%)** | **4 / 13 (30.8%)** | 10 / 15 (66.7%) | 10 / 15 (66.7%) |

> [!NOTE]
> Candidate R2 successfully localized `components.unit_and_size_badge_box` on 4 Lulu offers where distinct size badges were printed (e.g. "1.5 Ltr 2s", "3 L", "5lt"), whereas Baseline omitted this field entirely (set to null) on all 13 Lulu offers.

### B. Zod Schema Conformance (`wifran.extractor.card/3.0`)

Validation against `v3PageExtractionCardSchema` in [leafletPageExtractionV3Schema.ts](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/shared/schemas/leafletPageExtractionV3Schema.ts):
- **Call 1 (Lulu Baseline):** 13 / 13 valid (100.0%) | 0 invalid
- **Call 2 (Makkah Candidate R2):** 15 / 15 valid (100.0%) | 0 invalid
- **Call 3 (Makkah Baseline):** 15 / 15 valid (100.0%) | 0 invalid
- **Call 4 (Lulu Candidate R2):** 13 / 13 valid (100.0%) | 0 invalid

---

## 5. Artifact Directory & Raw JSON Results

All generated artifacts, request configurations, prompt files, raw model responses, and parsed JSON structures are preserved on disk:

| Artifact Description | Path |
| :--- | :--- |
| **Benchmark Summary Record** | [ab_benchmark_results.json](file:///f:/Work/AI%20Projects/wifran-offers-extractor/benchmarks/b1-prompt-optimization-ab/results/ab_benchmark_results.json) |
| **Call 1: Lulu Baseline (Raw)** | [call_1_lulu_baseline_raw.json](file:///f:/Work/AI%20Projects/wifran-offers-extractor/benchmarks/b1-prompt-optimization-ab/results/call_1_lulu_baseline_raw.json) |
| **Call 1: Lulu Baseline (Parsed)** | [call_1_lulu_baseline_parsed.json](file:///f:/Work/AI%20Projects/wifran-offers-extractor/benchmarks/b1-prompt-optimization-ab/results/call_1_lulu_baseline_parsed.json) |
| **Call 2: Makkah Candidate R2 (Raw)** | [call_2_makkah_candidate_r2_raw.json](file:///f:/Work/AI%20Projects/wifran-offers-extractor/benchmarks/b1-prompt-optimization-ab/results/call_2_makkah_candidate_r2_raw.json) |
| **Call 2: Makkah Candidate R2 (Parsed)** | [call_2_makkah_candidate_r2_parsed.json](file:///f:/Work/AI%20Projects/wifran-offers-extractor/benchmarks/b1-prompt-optimization-ab/results/call_2_makkah_candidate_r2_parsed.json) |
| **Call 3: Makkah Baseline (Raw)** | [call_3_makkah_baseline_raw.json](file:///f:/Work/AI%20Projects/wifran-offers-extractor/benchmarks/b1-prompt-optimization-ab/results/call_3_makkah_baseline_raw.json) |
| **Call 3: Makkah Baseline (Parsed)** | [call_3_makkah_baseline_parsed.json](file:///f:/Work/AI%20Projects/wifran-offers-extractor/benchmarks/b1-prompt-optimization-ab/results/call_3_makkah_baseline_parsed.json) |
| **Call 4: Lulu Candidate R2 (Raw)** | [call_4_lulu_candidate_r2_raw.json](file:///f:/Work/AI%20Projects/wifran-offers-extractor/benchmarks/b1-prompt-optimization-ab/results/call_4_lulu_candidate_r2_raw.json) |
| **Call 4: Lulu Candidate R2 (Parsed)** | [call_4_lulu_candidate_r2_parsed.json](file:///f:/Work/AI%20Projects/wifran-offers-extractor/benchmarks/b1-prompt-optimization-ab/results/call_4_lulu_candidate_r2_parsed.json) |
| **Prompt: Baseline Stage 2 R1** | [baseline_b1_prompt_stage2_r1.txt](file:///f:/Work/AI%20Projects/wifran-offers-extractor/benchmarks/b1-prompt-optimization-ab/prompts/baseline_b1_prompt_stage2_r1.txt) |
| **Prompt: Candidate R2** | [candidate_b1_prompt_opt_r2.txt](file:///f:/Work/AI%20Projects/wifran-offers-extractor/benchmarks/b1-prompt-optimization-ab/prompts/candidate_b1_prompt_opt_r2.txt) |
| **GenAI Response Schema** | [b1_response_schema.json](file:///f:/Work/AI%20Projects/wifran-offers-extractor/benchmarks/b1-prompt-optimization-ab/prompts/b1_response_schema.json) |

---

## 6. Safety Invariants & Boundary Compliance

1. **Zero Database / Supabase Mutation:** Zero queries or writes were executed against Supabase or Postgres databases.
2. **Zero Production Default Mutation:** `V3_PROMPT_VERSION` remains strictly assigned to `'extraction_v3_stage2_r1'` in `geminiV3PromptBuilder.ts`.
3. **Zero Automated Promotion:** Even though Candidate R2 demonstrated a 49.6% thinking token reduction on Lulu, superior bonus pack decoupling on L07, and identical 100% recall, Candidate R2 has **NOT** been automatically promoted to production default.
4. **Budget Cap Adherence:** Total benchmark spend was **$0.0712** across all four live calls, well below the authorized $0.50 cap. Zero additional paid calls were dispatched.
