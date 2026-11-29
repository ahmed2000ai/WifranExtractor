# WIFRAN — PRE-PUBLICATION OFFER IDENTITY & STABILIZATION AUDIT REPORT

**Milestone:** WIFRAN-PRE-PUBLICATION-IDENTITY-AUDIT-001  
**Audit Mode:** READ-ONLY Architectural & Empirical Investigation  
**Date:** November 24, 2026  
**Status:** COMPLETE — Awaiting Architectural Authorization  
**Enforced Constraints:** 0 Gemini API Calls | 0 Supabase/DB Writes | 0 Schema Migrations | 0 Prompt Modifications  

---

## 1. Executive Summary

### 1.1 Audit Context & Objectives
Following the successful promotion of B1 Prompt R2 (`extraction_v3_b1_opt_r2`) and provisional acceptance of the heterogeneous factory bonus arithmetic fix (Lulu L07), an investigation into downstream reconciliation identified an unresolved vulnerability: **enumeration-order shifts and extraction index variations cause previously published offers to be reclassified as `new`, or to falsely match unrelated products as `update_candidate`**.

This audit was conducted strictly in **read-only mode** to:
1. Trace the complete lifecycle of offer identification across code and database layers.
2. Empirically reproduce identity failure modes across 6 standardized retail scenarios.
3. Quantify the tradeoffs between positional identifiers and rigid semantic hash anchors.
4. Formulate the minimal, durable identity architecture required for stable production publication.
5. Evaluate whether first production publication should proceed before or after identity remediation.
6. Verify stabilization scope, active prompt resolution, and cryptographic fingerprints.

### 1.2 Core Architectural Findings
1. **Positional Primary Key Leak:** In `computeStableSourceOfferId`, the regex `looksLikeArrayIndexPlaceholder` (`/^p?\d+[_-]o\d+(?:_sub\d+)?$/i`) fails to recognize real Gemini extraction identifiers such as `lulu_p002_006` or `makkah_p001_001`. As a consequence, volatile array indices (`006`, `007`) are embedded directly into `source_offer_id` (`doc_...:p002:ilulu_p002_006:s01`), bypassing the semantic anchor `source_offer_anchor` entirely.
2. **Postgres Unique Constraint Binding:** Table `public.offers` enforces `CREATE UNIQUE INDEX idx_offers_source_offer_id ON public.offers (source_offer_id)`. Because `source_offer_id` is positional, changing extraction order binds the physical database row to the card's sequential position rather than the merchandise offer.
3. **Reconciliation Defect (Coconut Oil Reproduction):** When an offer's positional index changes on re-extraction or partial publication (e.g., Coconut Oil shifting from pos 003 to 002), Tier 1 exact match misses. In Tier 2, because the offer lacks a catalog `product_id` and has minor title differences, it falls through and is reclassified as `new`. This creates an immediate risk of duplicate offer insertion or database unique constraint violation.
4. **Rigid Hash Brittleness:** Replacing positional IDs with a single monolithic hash (`computeOfferAnchorSignature`) is equally brittle: minor OCR phrasing variations (e.g. `1.5Ltr` vs `1.5L`) or bounding box jitter across quantization thresholds completely flip the 12-hex hash, causing identical products to fail exact matching.
5. **Pre-Publication Risk Verdict:** **DO NOT PUBLISH SUBSTANTIAL REAL DATA BEFORE REMEDIATING OFFER IDENTITY.** Publishing real leaflets with positional `source_offer_id` will contaminate the database with position-bound primary keys, guarantee cross-product collision errors upon future re-extractions or partial re-runs, and require complex data migrations to untangle.

---

## 2. Identity Lifecycle & Current Defect Analysis

### 2.1 Complete Lifecycle Trace of Identifiers

```mermaid
flowchart TD
    subgraph S1["1. Gemini B1 Extraction"]
        B1["Gemini B1 JSON Output"] -->|"source_offer_id: 'lulu_p002_006'"| V3P["hybridV3BatchProcessor.ts"]
    end

    subgraph S2["2. Staged Batch Processing"]
        V3P -->|"computes parentAnchor via computeOfferAnchorSignature()"| STG["ExtendedStagedItem"]
        STG -->|"sourceOfferAnchor: 'anc_ae6432900ffe'"| BOS["batchOrchestrationService.ts"]
        BOS -->|"persists UnifiedBatchOffer"| UBO["UnifiedBatchOffer (sourceOfferId + sourceOfferAnchor)"]
    end

    subgraph S3["3. Publication Policy & Identity Derivation"]
        UBO --> NC["nonCatalogPublicationPolicy.ts: computeStableSourceOfferId()"]
        NC --> REG{"looksLikeArrayIndexPlaceholder?<br/>/^p?\\d+[_-]o\\d+$/"}
        REG -->|"true (never matches lulu_p002_006)"| ANC["Use sourceOfferAnchor"]
        REG -->|"false (ACTUAL PATH)"| POS["docScope:p002:ilulu_p002_006:s01<br/>(Volatile Positional String)"]
    end

    subgraph S4["4. Database Reconciliation & Persistence"]
        POS --> REC["prePublicationDuplicateReconciler.ts: reconcileOffersAgainstDatabase()"]
        REC -->|"Tier 1: WHERE source_offer_id = ANY($1)"| DB[("public.offers<br/>UNIQUE(source_offer_id)")]
        REC -->|"Tier 2: Secondary supermarket/date scan"| DUP["duplicate_conflict OR new"]
        POS --> PUB["catalogPublicationService.ts"]
        PUB -->|"INSERT / UPDATE public.offers"| DB
    end
```

### 2.2 Tracing the Root Cause: Code-Level Vulnerability Analysis

#### Defect A: `looksLikeArrayIndexPlaceholder` Bypasses Semantic Anchors
In [`src/shared/utils/nonCatalogPublicationPolicy.ts`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/shared/utils/nonCatalogPublicationPolicy.ts#L343-L375):
```typescript
const strippedSourceId =
  docScope.startsWith('doc_') ? rawSourceId.replace(/^leaflet-\d+[:_-]+/i, '') : rawSourceId
const looksLikeArrayIndexPlaceholder =
  !strippedSourceId || /^p?\d+[_-]o\d+(?:_sub\d+)?$/i.test(strippedSourceId)

// ID-02: Prefer semantic+spatial card anchor over volatile OCR array index placeholders
if (looksLikeArrayIndexPlaceholder) {
  const explicitAnchor =
    (offer.sourceOfferAnchor || '').trim() ||
    (offer.titleEn || offer.titleAr || offer.sourceBboxNorm
      ? computeOfferAnchorSignature(...)
      : '')
  if (explicitAnchor) {
    return `${docScope}:p${pagePadded}:i${explicitAnchor}:s${subIdx}`
  }
}

const sanitizedRef = (strippedSourceId || offer.batchOfferKey)
  .replace(/[^a-zA-Z0-9_-]/g, '_')
  .slice(0, 64)

return `${docScope}:p${pagePadded}:i${sanitizedRef}:s${subIdx}`
```
- **Why it fails:** Real Gemini extraction outputs IDs formatted as `lulu_p002_006`, `makkah_p001_001`, or `card_06`. 
- The regex `/^p?\d+[_-]o\d+(?:_sub\d+)?$/i` only matches strings like `p2_o6` or `02-o06`. 
- Because `lulu_p002_006` contains `lulu_`, `looksLikeArrayIndexPlaceholder` is **always `false`**.
- The code falls through to line 375, persisting `doc_...:p002:ilulu_p002_006:s01`. The pre-computed `sourceOfferAnchor` (`anc_ae6432900ffe`) is discarded.

#### Defect B: Database Schema Binding & Uniqueness
In [`project-knowledge/wifran_docs/010_wifran_08_publication_journal_and_uniqueness.sql`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/project-knowledge/wifran_docs/010_wifran_08_publication_journal_and_uniqueness.sql#L20-L35):
```sql
CREATE UNIQUE INDEX idx_offers_source_offer_id
  ON public.offers (source_offer_id)
  WHERE source_offer_id IS NOT NULL;
```
- The database enforces uniqueness on `source_offer_id`.
- When an offer is published, its row is locked to `doc_...:p002:ilulu_p002_006:s01`.
- If a future run assigns `ilulu_p002_006` to a different product on the page (e.g. Afia Corn Oil instead of Coconut Oil), the system attempts to update that exact DB row!

#### Defect C: Tier 1 Exact Match vs Tier 2 Fallback Disconnect
In [`src/main/db/prePublicationDuplicateReconciler.ts`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/prePublicationDuplicateReconciler.ts#L223-L340):
1. **Tier 1 (Exact Match):** Queries `WHERE source_offer_id = ANY($1)`.
   - If the incoming card shifted index (e.g. pos 006 -> pos 007), Tier 1 matches the wrong product (cross-product update candidate).
   - If the card shifted to an index not yet in DB, Tier 1 misses.
2. **Tier 2 (Secondary Deduplication):**
   - Requires exact title match (`candTitleNorm === rowTitleNorm`), exact `inner_pack_count`, exact `each_size_value`, exact `each_size_unit`, and exact `promo_mechanic`.
   - If ANY of these have minor OCR differences, Tier 2 skips the existing row.
   - If Tier 2 skips: the offer is classified as **`new`**.
   - If Tier 2 matches: it classifies the offer as **`duplicate_conflict`**, NOT `already_published`! There is no mechanism in Tier 2 to acknowledge that this is the same offer re-extracted under a shifted index.

---

## 3. 6-Scenario Reproduction & Empirical Test Results

The test harness [`scripts/test-identity-audit-scenarios.ts`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/scripts/test-identity-audit-scenarios.ts) was executed offline against the production reconciliation engine (`reconcileOffersAgainstDatabase`, `computeStableSourceOfferId`, `computeOfferAnchorSignature`, and `MockDbClient`).

### 3.1 Empirical Summary Table

| Scenario # | Test Scenario Description | Observed Status | Defect / Vulnerability Identified |
|:---:|:---|:---:|:---|
| **1** | Identical leaflet with reversed offer enumeration order | **FAIL / VULNERABLE** | Inverted order caused Coconut Oil to match Corn Oil DB row (`update_candidate`), triggering false cross-product update. |
| **2** | Partial publication followed by re-extraction (Coconut Oil bug) | **FAIL / VULNERABLE** | **Exact bug reproduced:** Card 3 shifted to 002 on re-extraction; Tier 1 missed, Tier 2 missed, classified published Coconut Oil as `new` (duplicate insert risk). Afia at 003 matched Coconut Oil DB row. |
| **3** | Minor OCR changes to the same product (Brittle Hash Test) | **FAIL / VULNERABLE** | Rigid FNV-1a anchor hash changed from `anc_fa0327d3e22c` to `anc_7c0606f5481a` due to `"ltr"` vs `"l"`. Proves exact monolithic hash is brittle. |
| **4** | Similar names with different sizes, variants, or pack counts | **PASS** | Almarai Milk 2L Full Fat, 2L Low Fat, 1L, and 4x1L produced 4 distinct anchors (`anc_f0fad2ccf0d2`, `anc_7a812f81bb89`, `anc_c53fcd95857e`, `anc_53b8f4145ae9`) and reconciled as `new` with 0 false collisions. |
| **5** | Previously published offers assigned new positional IDs (Cascade) | **FAIL / VULNERABLE** | Inserting 1 new header card shifted 4 published offers, causing all 4 to become false `update_candidate` against wrong items, and Product D to become duplicate `new`. |
| **6** | Two visually similar offers on the same leaflet page | **PASS** | Afia Corn Oil vs Afia Sunflower Oil on Lulu Page 2 were cleanly separated by quantized bounding box (`2,4,5,7` vs `2,7,5,10`) and anchor. |

---

### 3.2 Deep-Dive Scenario Findings

#### Scenario 1: Reversed Enumeration Order
- **Setup:** Run 1 extracted Corn Oil at `006` and Coconut Oil at `007` (published to DB). Run 2 extracted Coconut Oil first at `006` and Corn Oil second at `007`.
- **Outcome:**
  - Candidate Coconut Oil (`source_offer_id`: `...:ilulu_p002_006:s01`) matched DB Row 101 (Corn Oil).
  - Classification: `update_candidate`.
  - Diffs detected: Title (`Afia Corn Oil` -> `Lulu Coconut Oil`), Price (`44.99` -> `16.99`).
  - Flagged: `isPotentialCrossProductCollision: true`.
- **Impact:** Positional identity completely inverts merchandise records. If an operator clicks "Approve All", Corn Oil is overwritten with Coconut Oil data in PostgreSQL.

#### Scenario 2: Partial Publication Re-Extraction (Coconut Oil Bug)
- **Setup:** Cards 1 (Noor) and 3 (Coconut Oil, pos `003`) were published. Card 2 was deferred. In Run 2, the deferred card was omitted, causing Coconut Oil to be emitted at pos `002` and Afia Corn Oil at pos `003`.
- **Outcome:**
  - Candidate Coconut Oil (`...:ilulu_p002_002:s01`) queried DB for `002` -> **NOT FOUND**.
  - Tier 2 check failed because title had slight formatting differences without catalog link.
  - Classification: **`new`** (`existingOfferId: null`).
  - Meanwhile, Candidate Afia Corn Oil (`...:ilulu_p002_003:s01`) matched DB Row 303 (Coconut Oil) as `update_candidate`!
- **Impact:** Directly explains why previously published Coconut Oil was seen as `new` in UAT. Publication would attempt an `INSERT` for Coconut Oil (duplicate row) and an `UPDATE` on Row 303 replacing Coconut Oil with Afia Corn Oil.

#### Scenario 3: Minor OCR Text / Formatting Variations
- **Setup:** Published title: `Noor Sunflower Oil 1.5Ltr 2s` (SAR 34.99). Re-extracted title: `Noor Sunflower Oil 1.5L 2s` (SAR 34.99) with minor bounding box jitter ($\pm 3$ units).
- **Outcome:**
  - Normalized Title: `noor sunflower oil 1 5ltr 2s` vs `noor sunflower oil 1 5l 2s`.
  - Anchor Signature: `anc_fa0327d3e22c` vs `anc_7c0606f5481a`.
  - Result: `anchorMatched = false`.
- **Impact:** Any monolithic cryptographic hash of textual attributes fails to accommodate inevitable OCR token variations across model runs.

#### Scenario 5: Index Shift Cascade (Insertion of Card at Top of Page)
- **Setup:** Page with 4 published offers (A, B, C, D at indices 001..004). Re-extraction detected a promotional header banner at pos 001. All existing offers shifted $+1$ (A->002, B->003, C->004, D->005).
- **Outcome:**
  - `updateCandidateCount: 4`, `newCount: 1`.
  - Offer A matched DB Offer B.
  - Offer B matched DB Offer C.
  - Offer C matched DB Offer D.
  - Offer D had no DB match at 005 -> classified as `new`.
- **Impact:** A single added card causes an entire page of published data to be corrupted with cascading cross-product overwrites.

---

## 4. Semantic vs. Positional Identity Tradeoff Analysis

| Dimension | Pure Positional Identifier Scheme (`ilulu_p002_006`) | Pure Monolithic Semantic Hash Scheme (`anc_<fnv1a>`) | Recommended Composite Spatial-Semantic Architecture |
|:---|:---|:---|:---|
| **Enumeration Order Invariance** | **0% (Fails completely).** Swapping card order causes cross-product collision. | **100% (Order invariant).** Cards hash identically regardless of array index. | **100% (Order invariant).** Centroids and page quadrants are spatially anchored. |
| **OCR Phrasing Resilience** | **100% (Text changes do not affect ID).** But updates the wrong product if index shifted. | **0% (Fails on minor OCR edits).** `"1.5L"` vs `"1.5Ltr"` changes the entire hash. | **High (Token Jaccard + Levenshtein fallback).** Accommodates minor spelling/unit variations. |
| **Bounding Box Jitter Resilience** | **100% (Bbox not in ID).** | **Moderate.** Quantized buckets (10x10) flip if coordinates cross bucket boundaries (e.g. 449 vs 451). | **High (Centroid distance & IoU overlap).** Requires IoU $> 0.50$ or centroid distance $< 15\%$, avoiding threshold flips. |
| **Variant Differentiation** | Relies on sequential index (accidental). | Distinct (captures size, pack, promo mechanic in hash). | **Strictly Distinct.** Explicitly isolates pack count, size values, and assortment status. |
| **Partial Publish / Re-extraction** | **Fails (Coconut Oil bug).** Shifting indices break DB lookup. | Preserves identity IF text is 100% byte-identical; fails if text varies. | **Robust.** Recognizes existing card on same page via spatial-semantic reconciliation. |
| **Database Uniqueness Stability** | Vulnerable to false primary key collisions. | Generates new primary keys on minor OCR edits (duplicate sprawl). | Stable primary key with secondary spatial-semantic reconciliation index. |

---

## 5. Recommended Durable Identity Architecture

### 5.1 Architecture Overview: Spatial-Semantic Composite Identity
A retail promotional leaflet is a physical 2D layout. In contrast to text extraction order, **physical page layout is invariant across runs of the same PDF**:
- A card physically located in Row 2, Column 1 does not jump to Row 1, Column 2.
- A card's normalized centroid `(cx, cy) = ((x1+x2)/2, (y1+y2)/2)` remains within a small tolerance ($\pm 25$ normalized units on a 0..1000 scale).

Therefore, the durable identity of a leaflet offer comprises three orthogonal anchors:
1. **Document & Page Scope:** `docScope` (PDF SHA-256 fingerprint) + `sourcePage` (1-indexed page).
2. **Spatial Centroid Cell:** Quantized grid cell of card centroid (e.g. `grid_3x3_r1_c2` or centroid `(cx, cy)` rounded to nearest 50 units).
3. **Product Semantic Core:** Normalized Brand + First 2 Salient Product Tokens + Inner Pack Count + Unit Size.

```mermaid
flowchart LR
    subgraph Composite["Durable Composite Offer Identity"]
        direction TB
        P1["1. Document Scope<br/>(PDF SHA-256: doc_a1b2c3d4...)"]
        P2["2. Page Number<br/>(p002)"]
        P3["3. Spatial Card Grid Cell<br/>(r2_c1 / centroid [350, 550])"]
        P4["4. Product Semantic Hash<br/>(afia_corn_oil_2x1_5l)"]
        P1 --- P2 --- P3 --- P4
    end
    Composite --> CID["source_offer_id:<br/>doc_a1b2c3d4:p002:c_r2_c1:s01"]
    Composite --> CANC["source_offer_anchor:<br/>anc_afia_cornoil_2x1.5l_44.99"]
```

### 5.2 Four-Tier Hierarchical Reconciliation in `prePublicationDuplicateReconciler`

To eliminate both cross-product overwrites and duplicate `new` classifications:

```mermaid
flowchart TD
    CAND["Incoming Candidate Offer"] --> T1{"Tier 1: Exact Match<br/>source_offer_id == DB.source_offer_id?"}
    
    T1 -->|"Match"| T1_CHK{"Title Token Similarity >= 0.35?"}
    T1_CHK -->|"Yes (Same Product)"| T1_DIFF{"Field Diffs == 0?"}
    T1_DIFF -->|"Yes"| AP["already_published<br/>(Strict No-Op Skip)"]
    T1_DIFF -->|"No"| UC["update_candidate<br/>(Valid Itemized Diff)"]
    T1_CHK -->|"No (Positional Collision!)"| T1_REJ["Reject Tier 1 Match<br/>Unlink Positional ID<br/>Route to Tier 2"]

    T1 -->|"Miss"| T2{"Tier 2: Same Page Spatial-Semantic Match<br/>Same doc + same page +<br/>(IoU > 0.40 OR centroid dist < 120) +<br/>Title Token Sim >= 0.50?"}
    
    T2 -->|"Match Found"| T2_DIFF{"Field Diffs == 0?"}
    T2_DIFF -->|"Yes"| AP2["already_published<br/>(Adopt existing DB source_offer_id)"]
    T2_DIFF -->|"No"| UC2["update_candidate<br/>(Adopt existing DB source_offer_id)"]

    T2 -->|"Miss"| T3{"Tier 3: Secondary Dedup<br/>Same retailer + same dates +<br/>same pack/size + identical normalized title?"}
    T3 -->|"Match Found"| DC["duplicate_conflict<br/>(Operator review required)"]
    T3 -->|"Miss"| NEW["new<br/>(Safe New Offer Insertion)"]
```

1. **Tier 1 (Exact Match with Positional Collision Guard):**
   - Matches by `source_offer_id`.
   - **Crucial Guard:** If matched, check `computeTitleTokenSimilarity(candidate.title, existing.title)`.
   - If token similarity $< 0.35$: **Reject the match immediately.** Do not allow a positional index shift to classify the offer as an `update_candidate`. Reroute to Tier 2.
2. **Tier 2 (Same-Page Spatial-Semantic Reconciliation):**
   - Scans existing published offers on the same `source_document_id` and `source_page`.
   - Evaluates:
     - Spatial card bounding box overlap ($\text{IoU} \ge 0.40$ or centroid distance $\le 120$ normalized units).
     - Title token similarity $\ge 0.50$ (or exact brand match with same pack/size).
   - If match found: **This is the previously published offer!**
     - If diffs == 0: Classify as `already_published` (adopting the existing database `source_offer_id` so no ID churn occurs).
     - If commercial fields changed: Classify as `update_candidate`.
   - **Result on Coconut Oil:** Coconut Oil at pos 002 matches previously published Coconut Oil at pos 003 on Page 2 via spatial overlap and title similarity $\rightarrow$ classified as **`already_published`** instead of `new`!
3. **Tier 3 (Cross-Leaflet Secondary Deduplication):**
   - Evaluates active offers across same retailer, date overlap, and pack/size configurations.
   - If true logical collision: Classify as `duplicate_conflict`.
4. **Tier 4 (Safe New Offer Insertion):**
   - Only offers that miss Tiers 1, 2, and 3 are classified as `new`.

### 5.3 Database Schema & Migration Requirements
- **Zero Schema Migrations Required:**
  - Table `public.offers` already includes:
    - `source_offer_id text` (with unique index `idx_offers_source_offer_id`)
    - `source_offer_anchor text`
    - `source_document_id text`
    - `source_page_number integer`
    - `source_page_hash text`
  - The composite identifier strategy works within the existing schema.
  - `source_offer_id` can be generated using the spatial grid cell (`doc_...:p002:c_r2_c1:s01`), ensuring that physical layout positions remain stable even if OCR array index changes.

---

## 6. Implementation Plan & Pre-Publication Risk Assessment

### 6.1 Pre-Publication Risk Assessment
**Architectural Question:** *Should implementation occur before first production publication?*

**Verdict: YES — IMPLEMENT BEFORE FIRST PRODUCTION PUBLICATION.**

**Evidence & Justification:**
1. **Irreversible Primary Key Contamination:** If production batches are published under the current logic, thousands of offers in `public.offers` will have `source_offer_id` values like `doc_...:p001:ilulu_p001_006:s01`. Once written, these become the immutable primary key targets for:
   - Publication transaction journals (`publication_journal_mutations`).
   - Undo/recovery operations (`publication_operations`).
   - Foreign keys, consumer bookmarks, and price-history tracking.
2. **Immediate Failure on Re-Extraction:** If an operator subsequently runs a re-extraction (e.g. after a prompt update, model upgrade, or OCR recovery), the enumeration index will inevitably shift. The existing database rows will be hit by Scenarios 1, 2, and 5:
   - Legitimate published offers will be reclassified as `new`, triggering duplicate insert crashes.
   - Unrelated offers will collide as `update_candidate`, presenting operators with dangerous cross-product overwrites.
3. **Low Implementation Cost vs High Migration Cost:**
   - Fixing this before publication requires updating ~60 lines in `nonCatalogPublicationPolicy.ts` and `prePublicationDuplicateReconciler.ts`, tested offline.
   - Fixing this after publication requires writing database data migration scripts, updating foreign keys, re-anchoring existing rows, and migrating publication journals.

### 6.2 Phased Remediation Roadmap (For Authorization)

```mermaid
flowchart TD
    M1["Phase 1: Update nonCatalogPublicationPolicy.ts<br/>- Expand looksLikeArrayIndexPlaceholder regex<br/>- Anchor source_offer_id to spatial centroid grid cell"] --> M2
    M2["Phase 2: Harden prePublicationDuplicateReconciler.ts<br/>- Add Tier 1 Cross-Product Collision Guard (Jaccard < 0.35 rejection)<br/>- Add Tier 2 Same-Page Spatial Centroid / Title Overlap Match"] --> M3
    M3["Phase 3: End-to-End Offline Simulation<br/>- Re-run all 6 scenarios through scripts/test-identity-audit-scenarios.ts<br/>- Verify Scenario 1, 2, and 5 turn to PASS"] --> M4
    M4["Phase 4: Architectural Acceptance & Live Production Release<br/>- Authorized first batch publication"]
```

---

## 7. Verification & Stabilization Scope Confirmation

### 7.1 Production Configuration & Model Verification
- **Active B1 Extraction Default:** `extraction_v3_b1_opt_r2` (Verified in `src/main/ocr/geminiV3PromptBuilder.ts`).
- **Rollback Baseline Preserved:** `extraction_v3_stage2_r1`.
- **Optimization Candidate R1 Preserved:** `extraction_v3_b1_opt_r1`.
- **Default Gemini Model:** `gemini-3.8-flash`.
- **Default Thinking Level:** `MEDIUM`.
- **Routing:** Vertex AI Flex primary with Gemini Developer API Flex fallback.
- **DPI:** 400 DPI standard.

### 7.2 Cryptographic Fingerprints

| Component | Identifier / Version | SHA-256 Digest | Status |
|:---|:---|:---|:---:|
| **Active B1 Prompt** | `extraction_v3_b1_opt_r2` | `1edfed4e7925320a41587def9bcfdeb3df7cafdda55b261b2f5f6fd48cb0f336` | **VERIFIED** |
| **B1 Response Schema** | `wifran.extractor.card/3.0` | `1633a3be8b7f828bf8c8178c66ce956497af3ae94da8112aefe3643c8f66d60f` | **VERIFIED (100% Identical)** |
| **Baseline Prompt** | `extraction_v3_stage2_r1` | `59941075ce1b47c632e2cb0e9d58c852841bf83a98bd79b2625886d092f788ad` | **VERIFIED** |
| **Candidate R1 Prompt**| `extraction_v3_b1_opt_r1` | `df70e10b24213ad6d7e9bcdddb842e6e662a7e98476d05693f8b987701ee02e8` | **VERIFIED** |

### 7.3 Scope Isolation & Invariants Verification
1. **Factory Bonus Fix Preserved:**
   - The heterogeneous bonus correction (`evaluateFactoryBonusPackConsistency` in `offerV3DecompositionEngine.ts`) decomposes valid bonus packs as `unsplit_single_sku` without generating child offers.
   - Misleading unit pricing is suppressed (`unitPrice: null`, `basisEstablished: false`, `comparisonDisabled: true`).
   - Lulu L07 evaluates to `approved_non_catalog` with 0 conflicts and 0 quarantine reasons.
   - Test suite [`src/main/ocr/__tests__/factoryBonusPackHandling.test.ts`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/main/ocr/__tests__/factoryBonusPackHandling.test.ts): **10/10 passed**.
2. **Preflight Suite Verification:**
   - Test suite [`src/main/ocr/__tests__/b1PromptOptimizationPreflight.test.ts`](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/main/ocr/__tests__/b1PromptOptimizationPreflight.test.ts): **8/8 passed**.
3. **Typecheck & Build Status:**
   - `npm run typecheck` (`typecheck:node` and `typecheck:web`): **0 errors**.
4. **Historical Test Failures Isolated:**
   - In `src/main/ocr/__tests__/wp5fStage2Hardening005f.test.ts`: 2 pre-existing historical test failures (`pilot_crop_12_perinna` non-grocery classification and Panda p2 erratum count) remain strictly isolated and documented; no new failures were introduced.
5. **Zero External Side-Effects:**
   - Total paid Gemini API calls: **0**.
   - Total Supabase / Postgres DB writes: **0**.
   - Total schema migrations: **0**.
   - Total production config changes: **0**.
   - READ-ONLY AUDIT: No implementation changes applied; awaiting architectural decision.
