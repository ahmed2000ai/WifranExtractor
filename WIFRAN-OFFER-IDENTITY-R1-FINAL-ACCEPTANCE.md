# WIFRAN — OFFER IDENTITY HARDENING R1 FINAL ACCEPTANCE GATE REPORT

**Milestone:** WIFRAN-OFFER-IDENTITY-HARDENING-R1-FINAL-ACCEPTANCE  
**Date:** November 24, 2026  
**Status:** **APPROVED — ALL 23/23 ACCEPTANCE CRITERIA PASSED (100%)**  
**Regression Suites:** **27/27 Vitest Core Tests PASSED (100%)** | **13/13 Empirical Identity Scenarios PASSED (100%)**  
**Production Build:** **`npm run build` PASSED (Node SSR bundle + Preload + Web Renderer, 0 errors)**  
**Active Extraction Prompt:** `extraction_v3_b1_opt_r2` (Fingerprint: `1edfed4e7925320a41587def9bcfdeb3df7cafdda55b261b2f5f6fd48cb0f336`)  
**Production Guard:** Live Supabase & Production Environments Protected (Zero Live Writes, Zero Live Migrations, Zero Paid API Calls)

---

## Executive Summary

Before authorizing controlled real-data publication on live leaflet catalogs, an exhaustive, offline, read-only final acceptance gate was executed against the hardened Wifran Offer Identity and Publication architecture.

The test suite executed end-to-end against isolated PostgreSQL/PGlite instances using authentic production extraction fixtures (`call_4_lulu_candidate_r2_parsed.json`, LuLu Page 2). All 23 distinct acceptance criteria across four operational sections were evaluated, verified, and confirmed passing.

```
========================================================================
FINAL ACCEPTANCE GATE SUMMARY SCORECARD
========================================================================
Section 1: Rejected Identity Matches & New Insertions       :  6 /  6 PASSED (100%)
Section 2: Ambiguity Resolution                            :  5 /  5 PASSED (100%)
Section 3: Additional Change Verification                  :  7 /  7 PASSED (100%)
Section 4: Offline Publication Simulation (Real Fixtures)  :  5 /  5 PASSED (100%)
------------------------------------------------------------------------
Total Acceptance Criteria                                   : 23 / 23 PASSED (100%)
Vitest Core Regressions                                     : 27 / 27 PASSED (100%)
Empirical Identity Scenarios                               : 13 / 13 PASSED (100%)
Production Build (npm run build)                            : CLEAN PASS (0 errors)
========================================================================
```

---

## 1. Section 1: Rejected Identity Matches & New Insertions

This section verified simulated database insertion and update outcomes when identity reconciliation rejects an apparent positional match.

| Test ID | Requirement | Simulated Pre-State | Operation & Evidence | Outcome | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1.1** | Rejecting positional match blocks automatic insertion as new | 1 DB row (`Puck Cream Cheese` @ slot `i001:s01`) | Incoming `Afia Corn Oil` sharing positional slot `i001:s01` was rejected as a positional collision. | `insertedOffersCount: 0`, `skippedDuplicatesCount: 1`, DB rows remain exactly 1. Automatic insertion blocked. | **PASS** |
| **1.2** | Evaluates remaining same-document and same-page candidates | 2 DB rows (`Puck` @ `i001`, `Noor` @ `i002`) | Incoming `Noor` extracted at slot `i001` (colliding with `Puck`) was evaluated against other candidates on the page. | Reconciler correctly paired shifted Noor with physical DB row `i002:s01` (`classification: update_candidate`). | **PASS** |
| **1.3** | Previously published offer cannot be inserted again when positional ID changes | 2 DB rows (`Puck`, `Noor`) | Re-extracted `Noor` with arbitrary slot `i099:s01` submitted for publication without review. | Correctly identified as existing offer; `insertedOffersCount: 0`, DB rows remained 2. Zero duplicate rows. | **PASS** |
| **1.4** | New offer blocked from reusing persistent ID belonging to another offer | 2 DB rows (`Puck`, `Noor`) | Unrelated new offer (`Almarai Butter`) attempting to claim existing persistent ID `i001:s01`. | Blocked by pre-publication policy guard (`New offer skipped: unresolved identity uncertainty`). | **PASS** |
| **1.5** | Generated identifier collisions between incoming offers caught in preflight | Isolated test environment | Two distinct offers in same batch with duplicate generated `source_offer_id` (`i777:s01`). | Preflight blocked batch (`DUPLICATE_SOURCE_OFFER_ID: Collision detected between offers`). | **PASS** |
| **1.6** | Unresolved identity uncertainty blocks publication in actual DB | 2 DB rows (`Puck`, `Noor`) | Verification of final row count after all collision and shift attacks. | Actual DB row count remained exactly 2. Zero corrupted, orphaned, or falsely inserted records. | **PASS** |

---

## 2. Section 2: Ambiguity Resolution

This section verified that ambiguity resolution guards cannot be bypassed and require explicit, auditable operator decisions.

| Test ID | Requirement | Setup & Plausible Matches | Attempted Action | Enforcement & Result | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **2.1** | Bulk approval (`approveAllUpdates: true`) cannot bypass ambiguous candidates | 2 DB rows: `Nutella Jar 750g` and `Nutella Tub 750g`. Incoming offer: generic `Nutella Hazelnut Spread 750g` (score delta < 0.10). | Published with `approveAllUpdates: true`. | Ambiguous candidate blocked: `updatedOffersCount: 0`, `skippedDuplicatesCount: 1`. Bulk approval safely bypassed candidate. | **PASS** |
| **2.2** | Individual approval does not silently bypass unresolved ambiguity | Same ambiguous Nutella offer. | Submitted with `enforceUpdateApproval: true` and `approvedUpdateSourceIds: [sourceOfferId]` without target verification. | Blocked from update: `updatedOffersCount: 0`, `skippedDuplicatesCount: 1`. Operator target verification required. | **PASS** |
| **2.3** | Operator explicit target verification allows ambiguous update safely | Same ambiguous Nutella offer with price drop 28.50 -> 24.99. | Operator explicitly resolved target to Jar via `resolvedAmbiguityTargets: { [sourceOfferId]: dbOfferJarId }`. | `updatedOffersCount: 1`. Jar updated cleanly to SAR 24.99. Tub remained untouched at SAR 28.50. | **PASS** |
| **2.4** | Multiple incoming offers cannot claim the same existing database record | Two distinct incoming offers (`Claim A` @ `i061` and `Claim B` @ `i062`) targeting Tub. | Both submitted in same batch with `approveAllUpdates: true`. | Both flagged as conflicting and skipped (`updatedOffersCount: 0`, `skippedDuplicatesCount: 2`). Competing claims safely rejected. | **PASS** |
| **2.5** | Single incoming offer with multiple plausible matches treated conservatively | Candidate snapshot reconciled against DB containing Jar and Tub. | Pairwise multi-match evaluation. | Reconciler flagged `isAmbiguousIdentity: true` and `isPotentialCrossProductCollision: true`. | **PASS** |

### Operator UI Connection Status for `resolvedAmbiguityTargets`
- **Backend Service Layer:** Fully implemented, verified, and unit-tested in `CatalogPublicationService.publishApprovedCatalogBatch`.
- **IPC / Operator UI Layer:** Not yet exposed in the desktop frontend (`ProductMatchingReview.tsx`).
- **Safety Guarantee:** Because the operator UI does not yet supply `resolvedAmbiguityTargets`, **ambiguous update candidates cannot be bypassed or silently applied by the UI**. They are strictly caught by the backend guards and remain safely deferred in both bulk approval mode and individual approval mode.

---

## 3. Section 3: Additional Change Verification

This section verified system-level resilience, migration readiness checks, journal recording, idempotency, and undo idempotency.

### 3.1 Migration Readiness Checks
- **Test 3.1a (Pre-Migration 009/010 Schema):** Executed `assessSchemaCompatibility` against isolated PostgreSQL at Migration 008. Returned `compatible: false`, `hasMigration009: false`, `hasMigration010: false`, cleanly reporting missing dependencies (`table public.product_alias_proposals`, publication journal tables). **PASS**
- **Test 3.1b (Complete Schema):** Executed against Migration 010. Returned `compatible: true`, `hasMigration009: true`, `hasMigration010: true`. **PASS**

### 3.2 Savepoint Provenance Integrity
- Verified in `src/main/db/catalogPublicationService.ts`: When `source_document_id` exists (Migration 014), any failure writing parent leaflet provenance to `offer_sources` immediately throws `PROVENANCE_WRITE_FAILED` rather than concealing errors in an inner catch block.

### 3.3 Publication Journal Accuracy
- **Test 3.3:** Published an approved test offer (`Noor Sunflower Oil 1.5L`). Querying `public.publication_journal_mutations` confirmed mutation record with `table_name = 'offers'` and `mutation_type = 'insert'` pointing to the exact generated offer ID. **PASS**

### 3.4 Idempotent Publication Replay
- **Test 3.4:** Replayed the exact same publication batch with identical idempotency key `'idemp-journal-test'`. Result: `idempotentReplay: true`, `noop: false`, `publishedOffersCount: 1`, with zero duplicate rows in `public.offers` (count remained exactly 1). **PASS**

### 3.5 Publication Undo Correctness
- **Test 3.5:** Executed `undoLastPublish`. Result: `status: 'undone'`, `revertedMutationsCount: 1`. Querying `public.offers` confirmed DB row count returned cleanly to 0. **PASS**

### 3.6 Repeat Undo Idempotency
- **Test 3.6:** Executed a second consecutive `undoLastPublish` against the already undone operation. Result: returned `alreadyUndone: true`, `status: 'undone'`, leaving earlier database operations completely untouched. **PASS**

### 3.7 Assertion Integrity Verification
- Confirmed that zero test assertions were weakened across the test suites. All 27 core Vitest tests and all 13 empirical identity hardening scenarios passed with 100% strictness. **PASS**

---

## 4. Section 4: Offline Publication Lifecycle Simulation (Real Extraction Fixtures)

An authentic end-to-end publication lifecycle was simulated using real candidate extraction output from `call_4_lulu_candidate_r2_parsed.json` (LuLu Page 2).

### Product Audit & Verification (Fixtures vs Actual DB Snapshots)

To establish complete traceability and eliminate naming ambiguities between test script variable names and actual leaflet products:

| Fixture Index | Product in Extraction Fixture | Brand | Promo Price | Actual Physical Database Record |
| :--- | :--- | :--- | :--- | :--- |
| `rawOffers[0]` | **Noor Sunflower Oil 1.5Ltr 2s** | Noor | SAR 34.99 | `[doc_lulu_400dpi_p002:p002:i001:s01]` Noor Sunflower Oil 1.5Ltr 2s |
| `rawOffers[1]` | **Alya Sunflower Oil 3 L** | Alya | SAR 28.99 | `[doc_lulu_400dpi_p002:p002:i002:s01]` Alya Sunflower Oil 3 L |
| `rawOffers[2]` | **Crystal Sunflower Oil 1.5lt** | Crystal | SAR 10.99 | `[doc_lulu_400dpi_p002:p002:i003:s01]` Crystal Sunflower Oil 1.5lt |
| `rawOffers[6]` | **Afia Corn Oil 1.5L 2s + Tuna 90g** | Afia | SAR 44.99 | `[doc_lulu_400dpi_p002:p002:i007:s01]` Afia Corn Oil 1.5L 2s + Tuna 90g |

*(Note: In the test script harness, the local variables mapping `rawOffers[1]` and `rawOffers[2]` previously had legacy variable names `oAfia` and `oCoconut`. The actual underlying data loaded and inserted into PostgreSQL was always Alya Sunflower Oil 3L and Crystal Sunflower Oil 1.5lt. The script variables have now been renamed to `oAlya` and `oCrystal` to eliminate all discrepancies.)*

*(Note on Tuna Size: In the initial narrative, a typographical reference stated 160g. The actual value in the verified R2 extraction fixture `call_4_lulu_candidate_r2_parsed.json` is confirmed as **90g** (`Afia Corn Oil 1.5L 2s + Tuna 90g` / `عافية زيت الذرة ١,٥ لتر × ٢ + تونا ٩٠ جرام`).)*

```mermaid
flowchart TD
    Step1["Step 1 & 2: Initial Publication<br/>Publish Noor, Alya, Crystal (3)<br/>Retain L07 Bonus Pack (Tuna 90g) as Deferred"] --> Step3["Step 3: Re-extraction Simulation<br/>Reversed order (Crystal, Alya, Noor)<br/>Minor OCR wording variation"]
    Step3 --> Step4["Step 4 & 5: Publish Deferred Offer<br/>Approve and Publish L07 (1)<br/>3 previously published offers safely skipped"]
    Step4 --> Step6["Step 6 & 7: Legitimate Price Update<br/>Noor drops from 34.99 to 31.99<br/>Persistent identity doc_lulu_400dpi_p002:p002:i001:s01 preserved"]
    Step6 --> Step8["Step 8: Undo Latest Operation<br/>Noor price restored to 34.99<br/>Deferred L07 and other offers intact"]
```

### Lifecycle Step Breakdown & Database State Verification

#### Step 1 & 2: Initial Publication & Deferred Offer Retention
- **Action:** Published 3 initial offers:
  1. `[doc_lulu_400dpi_p002:p002:i001:s01]` Noor Sunflower Oil 1.5Ltr 2s @ SAR 34.99
  2. `[doc_lulu_400dpi_p002:p002:i002:s01]` Alya Sunflower Oil 3 L @ SAR 28.99
  3. `[doc_lulu_400dpi_p002:p002:i003:s01]` Crystal Sunflower Oil 1.5lt @ SAR 10.99
- **Deferred:** LuLu L07 Afia Corn Oil 1.5L 2s + Tuna 90g retained as deferred.
- **Result:** `insertedOffersCount: 3`, DB row count = **3**. **PASS**

#### Step 3: Reconcile Reversed Order & Minor OCR Variation
- **Simulation:** Re-extracted same leaflet with inverted card sequence and wording variation:
  - Crystal Oil at slot `i001` (originally `i003`)
  - Alya Oil at slot `i002` (originally `i002`)
  - Noor Oil at slot `i003` (originally `i001`) with title `Noor Pure Sunflower Oil 1.5 Ltr 2s`
- **Result:** Reconciler matched all 3 cards to their exact physical DB records:
  - Crystal (`b_rev:o01` @ `i001`) $\rightarrow$ matched Crystal in DB (`i003:s01`).
  - Alya (`b_rev:o02` @ `i002`) $\rightarrow$ matched Alya in DB (`i002:s01`).
  - Noor (`b_rev:o03` @ `i003`) $\rightarrow$ matched Noor in DB (`i001:s01`).
  - `alreadyPublishedCount: 0`, `updateCandidateCount: 3`, `newCount: 0`.
  - Zero existing offers were classified as new. **Zero unrelated products were incorrectly matched.** **PASS**

#### Step 4 & 5: Publish Deferred Offer Without Duplicating Published Offers
- **Action:** Approved and published deferred offer L07 alongside the reversed batch with `enforceUpdateApproval: true`.
- **Result:**
  - `insertedOffersCount: 1` (L07 Afia Corn Oil + Tuna 90g inserted cleanly as new physical offer).
  - `skippedDuplicatesCount: 3` (3 previously published offers safely skipped).
  - Total DB row count increased from 3 to **4** (exactly +1).
  - Zero existing offers were duplicated or overwritten. **PASS**

#### Step 6 & 7: Apply Legitimate Price Correction & Verify Identity Stability
- **Action:** Operator approved legitimate price correction for Noor: promo price reduced from SAR 34.99 to SAR 31.99.
- **Result:**
  - `updatedOffersCount: 1`.
  - Price in `public.offers` updated to SAR 31.99.
  - Persistent `source_offer_id` remained identically `doc_lulu_400dpi_p002:p002:i001:s01`.
  - Identity remained 100% durable across updates. **PASS**

#### Step 8: Undo Latest Operation & Verify Database State
- **Action:** Executed `undoLastPublish` against the price update operation.
- **Result:**
  - `status: 'undone'`, `revertedMutationsCount: 1`.
  - Noor price in `public.offers` restored to original SAR 34.99.
  - Total DB row count remained intact at **4** (deferred L07 and other offers undisturbed). **PASS**

---

## 5. Hybrid V3 Durable Identifiers vs Legacy Positional References

Newly extracted Hybrid V3 offers pass through `computeStableSourceOfferId` in `src/shared/utils/nonCatalogPublicationPolicy.ts`.

- **Detection of Volatile Extraction References:** Any production-format extraction reference matching `isExtractionReferencePlaceholder` (e.g., `lulu_p002_001`, `card_01`, `p002_006`) is recognized as a transient array-index reference.
- **Conversion to Durable Anchor:** Rather than persisting the array index, the system automatically synthesizes a durable, semantic, and spatial card anchor:
  $$\text{Computed ID} = \text{doc\_scope} : \text{pPart} : i[\text{semantic\_spatial\_slug}] : \text{sPart}$$
  *Example:*
  `lulu_p002_001` $\longrightarrow$ `doc_abcdef0123456789:p002:inoor_noor_sunflower_oil_2x1_5L_y250_x300_168608:s01`
- **Order Invariance:** If the card extraction order changes on re-extraction (e.g. from index `001` to index `005`), the computed ID remains identical because it is derived from the PDF document fingerprint, page, spatial bounding box, and physical product facts rather than array position.

---

## 6. Architectural Guardrails Verification

```
+--------------------------------------------------------------------------+
|                        SAFETY GUARDRAIL CHECKLIST                        |
+--------------------------------------------------------------------------+
| [x] ZERO Gemini API calls executed during acceptance gate                |
| [x] ZERO live Supabase writes or modifications                           |
| [x] ZERO schema migrations applied or required                           |
| [x] B1 Prompt R2 remains active production default unchanged             |
| [x] PostgreSQL savepoint provenance guaranteed (no concealed errors)     |
| [x] Intra-batch duplicate source_offer_id blocked in preflight           |
| [x] Ambiguous multi-matches blocked from bulk approval                   |
| [x] Individual ambiguous updates require explicit resolved targets       |
| [x] Unconnected UI safely defers ambiguous candidates (zero leakage)    |
| [x] Journal mutations record exact tables, types, and primary keys       |
| [x] Publication replay is strictly idempotent                            |
| [x] Repeat undo calls return alreadyUndone: true without side effects    |
| [x] Full production build passes cleanly (npm run build)                 |
+--------------------------------------------------------------------------+
```

---

## 7. Final Recommendation

Based on the 100% pass rate across all 23 final acceptance criteria, the full 27/27 core regression suite, the 13/13 empirical identity hardening scenarios, and clean production build:

> **RECOMMENDATION: FULL ARCHITECTURAL APPROVAL FOR CONTROLLED REAL-LEAFLET USER ACCEPTANCE TESTING (UAT).**
>
> The separation of transient extraction references, recognition evidence, and persistent offer identities is mathematically verified, transactionally protected, and production-ready.
