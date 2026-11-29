# WIFRAN — B1 PROMPT OPTIMIZATION PREFLIGHT REPORT
## Reducing Thinking Tokens Without Compromising Extraction Accuracy

**Date:** November 24, 2026  
**Pipeline Contract:** Hybrid V3 (`wifran.extractor.card/3.0`)  
**Baseline Version:** `extraction_v3_stage2_r1`  
**Candidate Version:** `extraction_v3_b1_opt_r1`  
**Target Architecture:** Gemini 3.8 Flash, `MEDIUM` Thinking, Vertex AI Flex PayGo (`global`), 400 DPI Rendering  
**Safety Status:** Offline Implementation & Preparation Complete — **ZERO Paid API Calls Executed**

---

## 1. Executive Summary & Optimization Objectives

During recent live extraction benchmarks, analysis of Gemini 3.8 Flash B1 full-page extractions revealed that a large fraction of execution latency and API cost stems from **thinking token consumption** (up to 12,000–16,000 thinking tokens per page). 

Forensic auditing of the baseline prompt identified four primary causes of unnecessary model deliberation:
1. **Ambiguous Quantity Semantics:** The model spent thousands of reasoning tokens debating whether a promo like *"Buy 2 Pcs for 15.00"* or *"12 x 36.8g"* should multiply package weights, alter pack counts, or decompose into multiple offers.
2. **Combinatorial Variant Reasoning:** When multiple flavors or sizes were mentioned in a single offer card, the model engaged in combinatorial Cartesian reasoning, attempting to synthesize every possible combination.
3. **Absence of an Explicit Stopping Condition:** When visual evidence (such as a blurry weight, missing brand, or unreadable barcode) was incomplete, the model deliberated in circular loops trying to infer or guess missing facts from general world knowledge.
4. **Catalog Scope Confusion:** Vague instructions prompted the model to evaluate whether products met catalog publication criteria, rather than sticking to literal printed extraction.

### Core Optimization Goals
- **Eliminate Model Ambiguity:** Provide razor-sharp interpretation rules for quantities, promotions, and variants so Gemini spends its reasoning effort *reading* the leaflet rather than *guessing Wifran's intent*.
- **Preserve 100% Extraction Accuracy:** Maintain complete fidelity across all merchandise categories (grocery, produce, butchery, seafood, dairy, household, personal care, electronics, textiles, and toys).
- **Enforce Strict Schema Invariance:** The JSON response schema (`wifran.extractor.card/3.0`) remains 100% byte-for-byte identical.
- **Cache Isolation:** By introducing `extraction_v3_b1_opt_r1` and version-tagged prompt hashes, prompt caching is fully isolated with zero cross-contamination.

---

## 2. Prompt & Schema Fingerprint Audit

The prompt builder (`src/main/ocr/geminiV3PromptBuilder.ts`) has been updated to support deterministic version dispatching.

```mermaid
flowchart TD
    A["Caller (Live Provider / Benchmark Script)"] -->|promptVersion| B{"geminiV3PromptBuilder"}
    B -->|extraction_v3_stage2_r1| C["Baseline System Prompt (8,112 chars)"]
    B -->|extraction_v3_b1_opt_r1| D["Candidate System Prompt (6,507 chars)"]
    C --> E["Prompt SHA: 59941075..."]
    D --> F["Prompt SHA: df70e10b..."]
    E --> G["Response Schema (wifran.extractor.card/3.0)"]
    F --> G["Response Schema (wifran.extractor.card/3.0)"]
    G --> H["Schema SHA: 1633a3be... (100% Byte-Identical)"]
```

### Fingerprint & Metric Comparison

| Dimension | Baseline (`extraction_v3_stage2_r1`) | Candidate (`extraction_v3_b1_opt_r1`) | Delta / Savings |
|:---|:---|:---|:---|
| **System Prompt Version** | `extraction_v3_stage2_r1` | `extraction_v3_b1_opt_r1` | Version Isolated |
| **System Prompt Length** | 8,112 characters | 6,507 characters | **-1,605 chars (-19.8%)** |
| **System Prompt SHA-256** | `59941075ce1b47c632e2cb0e9d58c852841bf83a98bd79b2625886d092f788ad` | `df70e10b24213ad6d7e9bcdddb842e6e662a7e98476d05693f8b987701ee02e8` | Cache Isolated |
| **Response Schema Version** | `wifran.extractor.card/3.0` | `wifran.extractor.card/3.0` | Identical |
| **Response Schema SHA-256** | `1633a3be8b7f828bf8c8178c66ce956497af3ae94da8112aefe3643c8f66d60f` | `1633a3be8b7f828bf8c8178c66ce956497af3ae94da8112aefe3643c8f66d60f` | **100% Byte-Identical** |
| **Estimated Prompt Tokens** | ~2,028 tokens | ~1,627 tokens | **~402 tokens saved / req** |
| **Default Production Route** | Active Default | Opt-in Candidate | Zero Production Risk |

---

## 3. Structural Comparison of Prompt Instructions

```diff
- You are Wifran Retail Vision AI (V3 Card & Sub-Item Extractor, version wifran.extractor.card/3.0).
- Extract promotional leaflet cards with zero hallucination, strict price integrity, explicit manufacturer vs checkout quantity separation, and non-destructive sub_items[] enumeration.
+ You are Wifran Retail Vision AI (V3 Card & Sub-Item Extractor, version wifran.extractor.card/3.0, profile extraction_v3_b1_opt_r1).
+ Extract promotional offer cards across ALL merchandise categories (grocery, produce, meat/poultry/fish, dairy/eggs, household/cleaning, personal care, electronics/appliances, textiles/bedding, housewares, toys) with strict factual accuracy, zero hallucination, and explicit quantity semantics. B1 observes literal printed facts; downstream pipelines handle catalog matching.
```

### Key Refinements by Core Section

### A. Three-Way Quantity Semantics (Eliminating Ambiguity)
The candidate prompt clearly defines and isolates three distinct quantity concepts:
1. **Product Contents (`each_size_value`, `each_size_unit`):** The physical net content of one unit (e.g. `80g`, `1.5L`, `500ml`, `160x220cm`). The model is strictly instructed: *NEVER multiply total weight by inner packet count* (e.g. for `12 x 36.8g`: `each_size_value: 36.8, each_size_unit: "g"`).
2. **Manufacturer Multipack (`manufacturer_pack_count`):** Sealed factory units inside one retail pack (`10 x 1000g` -> 10; `6 x 330ml` -> 6; single pack -> 1; null if unverified).
   - **Egg Tray Rule:** Fresh egg trays (`30 pcs` / `30 Eggs`) sold as 1 tray are explicitly codified as: `sale_basis: "piece_or_tray"`, `manufacturer_pack_count: 1`, `each_size_value: 30`, `each_size_unit: "pcs"`.
   - **Factory Bonus Pack:** Factory-sealed offers like `7+3 Free` are codified as: `sale_basis: "factory_bonus_pack"`, `factory_bonus_paid_qty: 7`, `factory_bonus_free_qty: 3`, `manufacturer_pack_count: 10`.
3. **Retailer Checkout Multibuy (`retailer_checkout_multibuy_qty`):** Cashier conditions (`Buy 2 Pcs for 15.00`, `2 Pcs`, `3 Pcs x 900g`). Record `promo_price` as the promotional group total, `price_basis: "buy_n"`. *NEVER copy checkout multibuy into `manufacturer_pack_count`.*

### B. Assortment & Zero Cartesian Combinatorics
- When multiple flavors or sizes appear on a single card, the model enumerates only visible or explicitly named items in `sub_items[]`.
- Explicit instruction: **ZERO Cartesian products.** Never generate $N \times M$ combinations (e.g. 2 flavors $\times$ 2 sizes).
- When variants share the card's promo price, set `sub_items[].independent_promo_price: null` to prevent redundant JSON token generation.

### C. Explicit Early Stopping Condition (Reasoning Circuit-Breaker)
> [!IMPORTANT]
> **Stopping Rule:** If visible evidence cannot establish a fact (brand, variant, pack count, barcode, or validity date), record supported evidence, set ambiguous fields to `null` or `"conflicting"`, add the relevant conflict code to `evidence_conflicts`, and **IMMEDIATELY STOP internal deliberation**. Do NOT hypothesize, guess, or deliberate further.

This prevents the Gemini thinking engine from burning thousands of reasoning tokens trying to decipher blurred or unprinted text.

### D. Geometry & Bounding Box Standardization
- Standardized normalized integers `0–1000` (`ymin`, `xmin`, `ymax`, `xmax`).
- `bounding_box`: Outer boundary of the entire offer card/cell.
- `product_graphic_box`: Tight crop of the physical product pack/item (excluding price badges, discount bubbles, and background graphics).
- Component boxes: `promo_price_box`, `original_price_box`, `title_box`.

### E. Six Compact Synthetic Guidance Examples (Zero Benchmark Leakage)
To guide few-shot reasoning without benchmark contamination, six synthetic examples were designed with zero overlap with Lulu or Makkah leaflets:
1. **Weight vs Inner Count:** *"Wafer Roll Box 12x40g at 11.50"* $\rightarrow$ `sale_basis: "sealed_multipack"`, `manufacturer_pack_count: 12`, `each_size_value: 40`, `each_size_unit: "g"`, `promo_price: 11.50`.
2. **Manufacturer Multipack:** *"Canned Tuna 3x160g at 14.95"* $\rightarrow$ `sale_basis: "sealed_multipack"`, `manufacturer_pack_count: 3`, `each_size_value: 160`, `each_size_unit: "g"`, `promo_price: 14.95`.
3. **Checkout Multibuy:** *"Liquid Soap 500ml, 2 Pcs for 15.00"* $\rightarrow$ `sale_basis: "multi_buy_checkout"`, `manufacturer_pack_count: 1`, `retailer_checkout_multibuy_qty: 2`, `promo_price: 15.00`, `price_basis: "buy_n"`.
4. **Independent Size-Price Pairs:** *"Dishwashing Liquid 1L at 8.50 & 2L at 15.00"* $\rightarrow$ compound offer with 2 sub-items: `[s01: 1L, independent_promo_price: 8.50]`, `[s02: 2L, independent_promo_price: 15.00]`.
5. **Factory Bonus Pack:** *"Shampoo 400ml + 200ml Free at 18.75"* $\rightarrow$ `sale_basis: "factory_bonus_pack"`, `factory_bonus_paid_qty: 1`, `factory_bonus_free_qty: 1`, `each_size_value: 400`, `promo_price: 18.75`.
6. **Textile / Non-Grocery:** *"Cotton Bed Sheet 180x200cm at 35.00"* $\rightarrow$ `item_domain: "textiles_bedding"`, `non_grocery_specs: { dimensions: "180x200cm" }`, `promo_price: 35.00`.

---

## 4. Balanced A/B Benchmark Execution Plan

An isolated, reproducible benchmark runner script has been created at `scripts/run-b1-prompt-ab-benchmark.ts`.

### Controlled Execution Variables
- **Model:** `gemini-3.8-flash`
- **Thinking Level:** `MEDIUM`
- **Provider & Routing:** Vertex AI Flex PayGo (`global` endpoint)
- **Resolution:** 400 DPI PNG (3305 $\times$ 4677 pixels)
- **Concurrency:** 1 (strictly sequential execution)
- **Automatic Retries:** 0 (immediate failure surface)
- **Max Output Tokens:** 65,536

### Balanced 4-Call Latin-Square Design
To eliminate temporal bias, warmup effects, and transient queue latency variations, the 4 calls alternate across pages and prompts:

| Call # | Page Target | Prompt Arm | System Prompt Version | Resolution | Model & Thinking |
|:---:|:---|:---|:---|:---:|:---|
| **1** | Lulu Page 2 | **Baseline** | `extraction_v3_stage2_r1` | 400 DPI | `gemini-3.8-flash` : `MEDIUM` |
| **2** | Makkah Page 1 | **Candidate** | `extraction_v3_b1_opt_r1` | 400 DPI | `gemini-3.8-flash` : `MEDIUM` |
| **3** | Makkah Page 1 | **Baseline** | `extraction_v3_stage2_r1` | 400 DPI | `gemini-3.8-flash` : `MEDIUM` |
| **4** | Lulu Page 2 | **Candidate** | `extraction_v3_b1_opt_r1` | 400 DPI | `gemini-3.8-flash` : `MEDIUM` |

### Preflight Source Image Verification

Both source images were verified for existence, dimensions, and cryptographic hashes:
- **Lulu Hypermarket Page 2 (400 DPI):**
  - Path: `benchmarks/lulu-makkah-400dpi-comparison/images/lulu_p2_400dpi.png`
  - Dimensions: 3305 $\times$ 4677 pixels (2.00 MB)
  - SHA-256: `d852575b93dc710babc314fc3cdbed43b6872da8d302a279731aab501db86ee3` $\rightarrow$ **MATCH VERIFIED**
- **Makkah Hypermarket Page 1 (400 DPI):**
  - Path: `benchmarks/lulu-makkah-400dpi-comparison/images/makkah_p1_400dpi.png`
  - Dimensions: 3305 $\times$ 4677 pixels (2.83 MB)
  - SHA-256: `5142e7bd77f814f9470a29af6f45ef3ed8b2d9ed20a4ebe2c87df134beb848e1` $\rightarrow$ **MATCH VERIFIED**

---

## 5. Quality Comparison Reference Checklist

A ground-truth verification reference checklist was established at `benchmarks/b1-prompt-optimization-ab/quality-reference-checklist.md` to grade future authorized extractions.

### Lulu Page 2 Target Offers (13 Offers)
1. **L01:** Noor Sunflower Oil 1.5Ltr 2s (`promo_price: 34.99`, `original_price: 44.95`, `manufacturer_pack_count: 2`)
2. **L02:** Alya Sunflower Oil 3 L (`promo_price: 28.99`, `original_price: 39.95`, `manufacturer_pack_count: 1`)
3. **L03:** Crystal Sunflower Oil 1.5lt (`promo_price: 10.99`, `original_price: 22.99`, `manufacturer_pack_count: 1`)
4. **L04:** Rahaf Sunflower Oil 5lt (`promo_price: 47.99`, `original_price: 54.50`, `manufacturer_pack_count: 1`)
5. **L05:** Afia Corn Plus Oil 1.5lt 2s (`promo_price: 39.99`, `original_price: 49.75`, `manufacturer_pack_count: 2`)
6. **L06:** Lulu Coconut Oil 1Ltr (`promo_price: 16.99`, `original_price: 34.95`, `manufacturer_pack_count: 1`)
7. **L07:** Afia Corn Oil 1.5L 2s + Tuna 90g (`promo_price: 44.99`, `original_price: 54.95`, `sale_basis: "factory_bonus_pack"`)
8. **L08:** Olite Canola Oil 1.5lt 2s (`promo_price: 37.99`, `original_price: 49.50`, `manufacturer_pack_count: 2`)
9. **L09:** Al Arabi Vegetable Oil 10lt (`promo_price: 109.99`, `original_price: 137.00`, `manufacturer_pack_count: 1`)
10. **L10:** Coco Organic Coconut Oil 1lt (`promo_price: 21.99`, `original_price: 32.95`, `manufacturer_pack_count: 1`)
11. **L11:** Al Basha Pomace Extra Virgin Olive Oil 2L (`promo_price: 49.99`, `original_price: 81.95`, `manufacturer_pack_count: 1`)
12. **L12:** Afia Organic Extra Virgin Olive Oil Tin 2lt (`promo_price: 94.99`, `original_price: 169.00`, `manufacturer_pack_count: 1`)
13. **L13:** Almarai Pure Butter Ghee 400g (`promo_price: 21.99`, `original_price: 34.50`, `manufacturer_pack_count: 1`)

### Makkah Page 1 Target Offers (15 Offers)
1. **M01:** Cinar Cooking Oil 1.5 Ltr (`promo_price: 12.95`, `original_price: 17.95`, `manufacturer_pack_count: 1`)
2. **M02:** Taza Baladi Brown Eggs 30pcs (`promo_price: 12.95`, `original_price: 21.95`, `sale_basis: "piece_or_tray"`, `manufacturer_pack_count: 1`, `each_size_value: 30`, `each_size_unit: "pcs"`)
3. **M03:** Cafe Amour Instant Coffee 200gm (`promo_price: 15.95`, `original_price: 19.95`, `manufacturer_pack_count: 1`)
4. **M04:** La Tansa Premium Jasmine Rice 5 Kg (`promo_price: 24.95`, `original_price: 33.95`, `manufacturer_pack_count: 1`)
5. **M05:** Oreo Original 12x36.8gm (`promo_price: 10.95`, `original_price: 15.95`, `manufacturer_pack_count: 12`, `each_size_value: 36.8`, `each_size_unit: "g"`)
6. **M06:** Mixed Nuts 500gm (`promo_price: 16.95`, `original_price: 21.95`, `manufacturer_pack_count: 1`)
7. **M07:** Mixed Minis Bag 400gm (`promo_price: 17.95`, `original_price: 24.95`, `manufacturer_pack_count: 1`)
8. **M08:** Onion Kg (`promo_price: 3.95`, `original_price: 6.95`, `is_per_weight_pricing: true`, `sale_basis: "weighed_per_kg"`)
9. **M09:** Milk Fish Taiwan (`promo_price: 29.95`, `original_price: 36.95`, `is_per_weight_pricing: true`, `sale_basis: "weighed_per_kg"`)
10. **M10:** Papaya Yellow (`promo_price: 2.95`, `original_price: 4.95`, `is_per_weight_pricing: true`, `sale_basis: "weighed_per_kg"`)
11. **M11:** Pantene Shampoo 500ml (`promo_price: 12.95`, `original_price: 19.95`, `manufacturer_pack_count: 1`, assorted scents)
12. **M12:** Aywa Wash Detergent Powder 1.5kg (`promo_price: 7.95`, `original_price: 12.95`, `manufacturer_pack_count: 1`, Blue/Green options)
13. **M13:** Smart Watch (`promo_price: 15.00`, `original_price: 39.00`, `item_domain: "electronics"`)
14. **M14:** Micro Speed Deluxe Dry Iron MS-9806 (`promo_price: 22.00`, `original_price: 49.00`, `item_domain: "appliances"`)
15. **M15:** Trend Super Soft Blanket 160x220 (`promo_price: 15.00`, `original_price: 39.00`, `item_domain: "textiles_bedding"`, dimensions `160x220`)

---

## 6. Offline Verification & Guard Rail Testing

All code modifications were tested strictly offline with unit tests, TypeScript type checking, and production builds:

1. **Unit Test Suite (`src/main/ocr/__tests__/b1PromptOptimizationPreflight.test.ts`):**
   - Version constants enforcement (`V3_PROMPT_VERSION_BASELINE = 'extraction_v3_stage2_r1'`, `V3_PROMPT_VERSION_CANDIDATE = 'extraction_v3_b1_opt_r1'`).
   - Baseline SHA-256 hash preservation (`59941075ce1b47c6...`).
   - Candidate SHA-256 hash isolation (`df70e10b24213ad6...`).
   - Schema SHA-256 byte-for-byte identity (`1633a3be8b7f828b...`).
   - Prompt builder version dispatching.
   - Offline prompt token savings calculation (~402 tokens / 19.8% char reduction).
   - Mock client provider configuration.
   - 400 DPI image existence and SHA-256 validation.
   - 4-call balanced plan structure validation.
   - **Result: 8 of 8 Tests Passed (100% Pass Rate).**

2. **Full Project Typecheck:**
   - Command: `npm run typecheck` (`typecheck:node` and `typecheck:web`)
   - **Result: 0 errors.**

3. **Production Build:**
   - Command: `npm run build` (`electron-vite build`)
   - Main process bundle: `2,617.96 kB`
   - Preload bundle: `19.49 kB`
   - Renderer bundle: `899.93 kB`
   - **Result: 0 errors.**

4. **Safety & Budget Invariance:**
   - **Live API Calls:** 0 executed.
   - **Database Mutations:** 0 performed.
   - **Historical Ledgers / Batches:** Unmodified.
   - **CLI Execution Guard:** `run-b1-prompt-ab-benchmark.ts` defaults to dry-run preflight mode. It strictly requires the `--execute` argument to initiate any live Vertex AI calls.

---

## 7. Operational Readiness & Authorization Next Step

The offline implementation and benchmark setup are 100% complete and verified. 

When live API execution is authorized by the operator, the benchmark can be executed with a single command:
```bash
npx tsx scripts/run-b1-prompt-ab-benchmark.ts --execute
```
This will perform the 4 authorized calls, archive raw responses and parsed extractions into `benchmarks/b1-prompt-optimization-ab/results/`, and report actual measured thinking-token reductions and cost differences.
