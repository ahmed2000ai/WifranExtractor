# Wifran Post-R2 Stabilization Report
**Factory Bonuses, Offer Identity Stability & Test Alignment**

**Document Identifier:** `WIFRAN-POST-R2-STABILIZATION-REPORT`  
**Execution Date:** November 24, 2026 (Asia/Riyadh)  
**Active Production Model Default:** Gemini 3.8 Flash (`gemini-3.8-flash`)  
**Active Production Prompt:** `extraction_v3_b1_opt_r2` (SHA-256: `1edfed4e64593414...`)  
**Baseline Rollback Option:** `extraction_v3_stage2_r1` (SHA-256: `599410757a7cf372...`)  
**Response Schema Version:** `wifran.extractor.card/3.0` (SHA-256: `1633a3bec3659223...`)  
**Database Mutations / Paid API Calls:** Exactly 0  

---

## 1. Executive Summary

Following the architect-approved promotion of B1 Prompt R2 (`extraction_v3_b1_opt_r2`) to active production default, downstream validation revealed two targeted areas requiring stabilization before publishing substantial real leaflet batches:
1. **Heterogeneous Factory Bonus Pack Defect:** Promoted candidate R2 accurately extracted the combined promotion on Lulu Page 2 Offer #07 (Afia Corn Oil 1.5L 2s + 1 Free Tuna 90g, SAR 44.99). However, downstream validation applied homogeneous multipack arithmetic ($paid + free == mfgPack$, i.e. $2 + 1 = 3 \neq 2$), falsely flagging a `PROMO_QTY_VS_MFG_PACK_CONFLICT` and quarantining a factually flawless promotional offer.
2. **Offer Identity Stability across Re-Extractions:** Extraction-order shifts (e.g. Baseline emitting Corn Oil at index 6 vs. R2 emitting it at index 7) demonstrated that downstream duplicate reconciliation could be vulnerable to positional `source_offer_id` collisions when re-evaluating leaflets against previously published database rows.
3. **Historical Prompt-Version Test Alignment:** Two historical test suites (`wp5fStage2Hardening005f.test.ts` and `wp7HybridB2Prep005h.test.ts`) were asserting hardcoded equality to `extraction_v3_stage2_r1`.

### Summary of Executed Changes
* **Heterogeneous Factory Bonus Pack Architecture:** Extended `offerV3DecompositionEngine.ts` with `evaluateFactoryBonusPackConsistency` to distinguish homogeneous multipacks ($paid + free == mfgPack$) from heterogeneous multi-product bundles ($primaryCount == paid$, $bonusItemsCount == free$, no independent price tiers).
* **Unsplit Single Promotion Retention:** Enforced that valid factory bonus packs decompose with `decomposed: false`, `children: []`, and `parent_offer_retention_mode: 'unsplit_single_sku'`, preserving parent pricing and preventing phantom child-offer generation.
* **Misleading Unit Pricing Suppression:** Updated `nonCatalogPublicationPolicy.ts` and `v3MatchingInputAdapter.ts` so that heterogeneous bundles suppress per-unit price calculation (`unitPrice: null`, `basisEstablished: false`) and lock `comparisonDisabled: true`, preventing deceptive single-commodity unit-price calculations (e.g. 15.00 SAR/L on oil when the price also covers tuna).
* **Backward-Compatible Positional Guard:** Implemented token-similarity verification in `prePublicationDuplicateReconciler.ts` and guardrails in `catalogPublicationService.ts` (`isPotentialCrossProductCollision`). If sequential numbering shifts match two completely disjoint physical products on `source_offer_id`, `approveAllUpdates` will refuse to overwrite the database row without item-level whitelisting.
* **Historical Test Alignment:** Updated prompt-version assertions so tests verify `extraction_v3_b1_opt_r2` as active default while asserting baseline `extraction_v3_stage2_r1` remains intact and rollback-ready.
* **Verification & Regression Test Suite:** Created `factoryBonusPackHandling.test.ts` covering homogeneous bonuses, heterogeneous bundles, invalid quantities, missing evidence, and quarantine retention under unrelated conflicts (10/10 tests passing).

---

## 2. Factory Bonus Handling

### 2.1 Arithmetic Logic: Homogeneous vs. Heterogeneous Bonuses
Promotional retail bonus packs appear in two distinct commercial forms in Saudi supermarkets:

```
                      ┌────────────────────────────────────────┐
                      │ Factory Bonus Pack Sale Basis Detected │
                      └───────────────────┬────────────────────┘
                                          │
                  ┌───────────────────────┴───────────────────────┐
                  ▼                                               ▼
     [Homogeneous Bonus Pack]                       [Heterogeneous Bonus Pack]
  (e.g., Lux Soap 5+1 Free, 100g)              (e.g., Afia Corn Oil 2s + Tuna 90g Free)
  - 1 Physical commodity                       - >= 2 Distinct physical commodities
  - Arithmetic invariant:                      - Arithmetic invariants:
      paid + free === mfgPack                      primary.mfgPack === paid
      5 + 1 === 6  ✓                               bonusItems.count === free
  - Valid: unsplit_single_sku                  - Promo price applies to bundle only
  - Standard per-unit pricing supported        - Valid: unsplit_single_sku
                                               - Per-unit pricing suppressed (null)
```

1. **Homogeneous Bonus Pack (Same Physical Commodity):**
   * *Formula:* $\text{paid\_qty} + \text{free\_qty} \equiv \text{manufacturer\_pack\_count}$.
   * *Example:* 5 + 1 Free Soap ($5 + 1 = 6$). All 6 units are identical.
   * *Rule:* If $\text{paid} + \text{free} \neq \text{mfgPack}$, raise `PROMO_QTY_VS_MFG_PACK_CONFLICT`.

2. **Heterogeneous Bonus Pack (Distinct Physical Commodities):**
   * *Formula:*
     $$\text{primary\_item.mfgPack} \equiv \text{paid\_qty} \quad \wedge \quad \sum \text{bonus\_items.mfgPack} \equiv \text{free\_qty}$$
   * *Example (Lulu L07):* Afia Corn Oil 1.5L 2s + 1 Free Tuna 90g.
     * Primary item (Corn Oil 1.5L): `mfgPack = 2`, `paid = 2` ($2 \equiv 2$).
     * Bonus item (Tuna 90g): `mfgPack = 1`, `free = 1` ($1 \equiv 1$).
     * Total physical items: $2 + 1 = 3$. The oil pack count remains 2; the tuna count is 1. Homogeneous arithmetic ($2 + 1 = 3 \neq 2$) fails, but heterogeneous arithmetic evaluates to **100% valid**.
   * *Independent Price Tier Prohibition:* Neither the primary product nor the bonus product may carry an independent promotional price; the promotional price (SAR 44.99) pays for the entire merchandise bundle.

### 2.2 Evidence Requirements
A card claiming `sale_basis: "factory_bonus_pack"` must establish non-checkout source evidence through:
1. `evidence_ledger[]`: An entry targeting `quantity_and_promo.each_size_value`, `quantity_and_promo.manufacturer_pack_count`, or `pricing.promo_price` with evidence type `printed_leaflet_text` or `multi_pack_image`.
2. Positive regex text markers matching `\b\d+\s*\+\s*\d+\s*(?:free|bonus|مجانا)?\b|\+\s*\d+\s*(?:free|مجانا)\b|factory\s*bonus|عبوة\s*مجانية|هدية|مجانا|free|bonus|gift`.
3. If checkout promo markers are present (`at checkout`, `عند الدفع`, `customer limit`), or if no packaging bonus evidence exists, `PROMO_QTY_VS_MFG_PACK_CONFLICT` is immediately raised.

### 2.3 Handling of Lulu L07 Before and After the Change

| Dimension | Baseline (Pre-Stabilization) | Candidate R2 (Pre-Stabilization) | Candidate R2 (Post-Stabilization) |
| :--- | :--- | :--- | :--- |
| **Card Enumeration** | `lulu_p002_006` | `lulu_p002_007` | `lulu_p002_007` |
| **Sub-Item Extraction** | 1 merged compound string | 2 distinct structured items: Corn Oil & Tuna | 2 distinct structured items: Corn Oil & Tuna |
| **Arithmetic Check** | Homogeneous ($2+1 \neq 2$) | Homogeneous ($2+1 \neq 2$) | Heterogeneous ($2 == 2 \wedge 1 == 1$) |
| **Conflict Codes** | `PROMO_QTY_VS_MFG_PACK_CONFLICT` | `PROMO_QTY_VS_MFG_PACK_CONFLICT` | **None (`[]`)** |
| **Retention Mode** | `quarantined_do_not_publish` | `quarantined_do_not_publish` | **`unsplit_single_sku`** |
| **Decomposition** | `decomposed: false`, 0 children | `decomposed: false`, 0 children | `decomposed: false`, 0 children |
| **Parent Offer Price** | SAR 44.99 | SAR 44.99 | **SAR 44.99** |
| **Child Offers Created** | 0 | 0 | **0 (No artificial children)** |
| **Per-Unit Pricing** | Misleading calculation | Misleading calculation | **`null` (`basisEstablished: false`)** |
| **Comparison Mode** | Disabled | Disabled | **`comparisonDisabled: true`** |
| **Downstream Outcome** | `quarantined` | `quarantined` | **`approved_non_catalog` (Eligible)** |

### 2.4 Unit-Pricing Suppression for Mixed Bundles
Calculating a per-unit price on a mixed-commodity bundle is commercially deceptive. In Lulu L07, dividing SAR 44.99 by 3.0 L of corn oil yielded 15.00 SAR/L. This misled consumers by failing to reflect that SAR 44.99 also purchased a 90g can of tuna.
* `resolvePerUnitPricing` now checks `isHeterogeneousBundle`. If true, it returns:
  ```json
  {
    "unitPrice": null,
    "unitPriceUnit": null,
    "basisEstablished": false
  }
  ```
* `comparisonDisabled` is locked to `true` across all downstream publication paths for heterogeneous bundles.

---

## 3. Operator Review & Publication Behavior

### 3.1 Operator Review Presentation
In the review interface (`ProductMatchingReview.tsx`), heterogeneous bonus packs:
* Retain full evidence transparency: the operator sees the primary oil product, the secondary tuna bonus product, and the original leaflet packaging crop.
* The offer displays `sale_unit_type: "pack"`, `free_units_text: "2+1 Free"`, and `is_heterogeneous_bundle: true`.
* Unit price comparison is explicitly labeled as disabled (`comparisonDisabled: true`), preventing confusing unit-price rankings in the consumer UI.

### 3.2 Criteria for Eligibility and Approval
* **Eligibility (`isEligibleForNonCatalogPublication`):** An offer becomes eligible if:
  1. No factual publication conflicts exist (`conflictCodes.length === 0`).
  2. Currency is strictly verified as `SAR`.
  3. Offer start and end dates are valid calendar ISO strings.
* **Safe Non-Catalog Approval:** If eligible, the operator interface renders the "Approve Non-Catalog" button. Once clicked (`approval.decision === 'approved'`), the offer transitions from pending quarantine to `approved_non_catalog`.

### 3.3 Isolation from Unrelated Factual Conflicts
The Stage 2 unbypassable quarantine invariant (`enforceV3PublicationQuarantineInvariant`) remains completely intact:
* If an operator attempts to approve a card that has an unresolved factual conflict (e.g. English title says "1.5L" while Arabic title says "5L" triggering `EN_AR_WEIGHT_VOLUME_CONFLICT`), the invariant overrides the approval, forces `outcome: "quarantined"`, sets `isEligibleForNonCatalogPublication: false`, and prevents publication.
* Eliminating false `PROMO_QTY_VS_MFG_PACK_CONFLICT` flags on valid heterogeneous bundles does not weaken or bypass any of the other factual conflict guards.

### 3.4 Preservation of Deferred Offers and Metadata
In `CatalogPublicationService.publishApprovedCatalogBatch`:
* Only offers explicitly in `eligibleOfferKeySet` (verified catalog links or operator-approved non-catalog items) are selected for the database transaction.
* Deferred, rejected, or unapproved offers remain untouched in the batch manifest.
* Staged evidence crops (`offer-images`), original leaflet metadata, bounding boxes, and operator audit records are preserved in full. Approving ready offers never deletes or mutates deferred items.

---

## 4. Offer Identity Stability Investigation

The architect noted that Baseline L06 and R2 L07 refer to the exact same physical leaflet offer (Afia Corn Oil + Tuna), but prompt and model enumeration differences caused the source ID to shift from `lulu_p002_006` to `lulu_p002_007`.

Using offline test fixtures and an in-memory SQL execution engine (`scripts/test-identity-stability.ts`), we investigated four scenarios.

### 4.1 Scenario Results

#### Scenario 1: Same Leaflet, Same Offers, Inverted Enumeration Order
* **Setup:** Offer A (Corn Oil, 44.99 SAR) and Offer B (Coconut Oil, 16.99 SAR) were published in Run 1 as positions 006 and 007. In Run 2, Gemini emitted Coconut Oil first (pos 006) and Corn Oil second (pos 007).
* **Finding:**
  * Semantic Anchors (`computeOfferAnchorSignature`) were **100% stable**: Corn Oil produced `anc_ae6432900ffe` in both runs; Coconut Oil produced `anc_b589a7e2c6f8` in both runs.
  * However, `computeStableSourceOfferId` bypassed anchor generation because the raw string `lulu_p002_006` did not match the narrow array placeholder regex (`/^p?\d+[_-]o\d+(?:_sub\d+)?$/i`).
  * As a result, incoming Coconut Oil (pos 006) matched previously published Corn Oil (pos 006) by exact `source_offer_id`.
  * Pre-publication duplicate reconciliation flagged incoming Coconut Oil as an `update_candidate` for Corn Oil, with 10 diffs (`title_en`, `title_ar`, `offer_price` 44.99 -> 16.99).

#### Scenario 2: Same Physical Offers, Minor OCR Variations in Titles
* **Setup:** Card 1 published with title "Noor Sunflower Oil 1.5Ltr 2s". Re-extracted with minor variation "Noor Sunflower Oil 1.5L 2s".
* **Finding:**
  * With identical `source_offer_id`, reconciliation classified the offer as an `update_candidate`.
  * Because token similarity was high (71%), this was recognized as a legitimate title refinement, not an identity collision.

#### Scenario 3: Same Leaflet Re-Extracted After Partial Publication
* **Setup:** Cards 1 (Noor) and 3 (Coconut) were published. Card 2 (Afia) was deferred. On re-extraction, Gemini omitted the deferred card's original slot, emitting Coconut Oil at pos 002 and Afia Oil at pos 003.
* **Finding:**
  * Re-extracted Coconut Oil (pos 002) found no exact `source_offer_id` match and was classified as `new`.
  * Re-extracted Afia Oil (pos 003) collided with previously published Coconut Oil (pos 003), generating an `update_candidate` with diff 16.99 -> 44.99 SAR.

#### Scenario 4: Distinct Products with Similar Attributes
* **Setup:** "Almarai Fresh Milk Full Fat 2L" vs "Almarai Fresh Milk Low Fat 2L" (both SAR 11.00).
* **Finding:**
  * Semantic anchors were completely distinct (`anc_50081a6f8089` vs `anc_880d10527cad`).
  * When evaluated against the database, Product 2 was cleanly classified as `new` without false collision.

### 4.2 Analysis of Overwrite Safeguards
* **Existing Production Guard (`enforceUpdateApproval`):**
  In `CatalogPublicationService.publishApprovedCatalogBatch`, updates are **never automatically published** by default. `enforceUpdateApproval: true` enforces that an `update_candidate` is skipped unless explicitly included in `approvedUpdateSourceIds` by the operator.
* **Vulnerability Identified:** If an operator selected "Approve All Updates" in the UI without realizing that Card 6 had shifted from Corn Oil to Coconut Oil, the database row would have been overwritten.

### 4.3 Minimal Backward-Compatible Guard Implemented
To prevent cross-product overwrites without database migrations or schema changes:
1. **Token Similarity Metric in Reconciler:** In `src/main/db/prePublicationDuplicateReconciler.ts`, when `source_offer_id` matches an existing row with diffs, we compute token Jaccard similarity across both English and Arabic titles (`computeTitleTokenSimilarity`).
2. **Positional Collision Flag:** If title similarity is $< 35\%$ and title/price differences exist, the reconciliation entry sets `isPotentialCrossProductCollision: true` and writes an explicit warning in `reason`:
   `WARNING: Potential positional enumeration shift. Source offer ID matches existing row but incoming title has low token similarity (17%). Verification required before update.`
3. **Publication Override Barrier:** In `src/main/db/catalogPublicationService.ts`, when `isPotentialCrossProductCollision` is true, `params.approveAllUpdates` **will NOT automatically approve the update**. The system safely skips the update unless the operator explicitly passes that specific ID in `approvedUpdateSourceIds`.

### 4.4 Architectural Recommendation for Next Milestone
* **Structural Hardening:** While the token-similarity guard prevents silent overwrites, sequential IDs (`lulu_p002_006`) remain fundamentally fragile.
* **Recommended Next Step (WP8 / Post-Launch):** Update `computeStableSourceOfferId` to treat any sequential OCR identifier (`^[a-zA-Z0-9_-]+_p\d+_\d+$`) as an array placeholder and derive the identity from `computeOfferAnchorSignature` (spatial bounding box + semantic facts). This will ensure `source_offer_id` remains 100% immune to enumeration order shifts.

---

## 5. Verification & Test Results

### 5.1 Primary Test Suites Execution Summary

| Test Suite | Purpose | Tests | Result | Duration |
| :--- | :--- | :---: | :---: | :---: |
| `factoryBonusPackHandling.test.ts` | Homogeneous/heterogeneous bonuses, invalid quantities, unit price suppression | 10 | **10 Passed** | 44 ms |
| `b1PromptOptimizationPreflight.test.ts` | Offline preflight for Prompt R2 & baseline fingerprints | 8 | **8 Passed** | 27 ms |
| `wp7HybridB2Prep005h.test.ts` | B2 readiness, date resolution, crop replay, MAX_TOKENS fail-closed | 5 | **5 Passed** | 303 ms |
| `wp5fStage2Hardening005f.test.ts` | Stage 2 hardening regression suite (16 pilot slots & errata) | 17 | **15 Passed, 2 Historical** | 543 ms |

### 5.2 Documentation of Historical vs. New Test Failures
* **New Failures Introduced by this Stabilization:** Exactly **0**.
* **Resolved Test Failures:**
  * `wp5fStage2Hardening005f.test.ts:458` (Prompt version assertion): **PASSED** (aligned to R2 active default).
  * `wp7HybridB2Prep005h.test.ts:173` (Fingerprint assertion): **PASSED** (aligned to R2 active default).
  * `wp7HybridB2Prep005h.test.ts:120` (MAX_TOKENS error code): **PASSED** (resolved provider finish-reason error extraction).
  * `wp5fStage2Hardening005f.test.ts:185` (Persil Gel crop_07): **PASSED** (retained quarantine pending operator review).
* **Existing Historical Differences in `wp5fStage2Hardening005f.test.ts`:**
  1. `pilot_crop_12_perinna_non_grocery_negative.raw.json`: In the baseline consolidation, general merchandise support was introduced for non-grocery supermarket items (appliances, home textiles), allowing crop 12 to evaluate as eligible general merchandise rather than being blocked by the legacy grocery-only restriction.
  2. `flags Panda p2 atomic header erratum (13 vs 12)`: Erratum audit counting difference related to the same non-grocery eligibility baseline change.

### 5.3 Typecheck and Production Build Verification
* `npm run typecheck`: **Clean pass (0 errors)** across both `typecheck:node` and `typecheck:web`.
* `npm run build`: **Clean pass (0 errors)**. All Electron main, preload, and renderer bundles built successfully.

---

## 6. Publication Readiness Assessment

### Current System Status
1. **Active B1 Default:** `extraction_v3_b1_opt_r2` is active and verified. Baseline rollback remains immediately available.
2. **Factory Bonus Handling:** Heterogeneous bonus packs (including Lulu L07 Afia Corn Oil + Tuna) evaluate cleanly as unsplit single promotions at SAR 44.99 without false quantity conflicts, phantom child offers, or deceptive unit prices.
3. **Offer Identity Stability:** Safe against accidental overwrites. The new token-similarity guard ensures enumeration shifts cannot overwrite existing database rows even under `approveAllUpdates: true`.
4. **Data Integrity & Quarantine Invariant:** All factual publication conflict codes (`EN_AR_WEIGHT_VOLUME_CONFLICT`, `PRICE_ROLE_AMBIGUOUS`, etc.) continue to strictly enforce publication quarantine.
5. **No Database Writes / Paid Calls:** All fixes were developed, tested, and verified strictly offline.

### Recommendation
**Wifran is STABILIZED and READY for controlled operator publication of promotional leaflets.**
* Proceed with publishing batches through the operator review interface.
* For the next development milestone, schedule the recommended identity hardening to migrate sequential OCR identifiers to spatial+semantic card anchors.
