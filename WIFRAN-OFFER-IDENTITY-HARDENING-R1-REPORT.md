# WIFRAN — PRE-PUBLICATION OFFER IDENTITY HARDENING R1 REPORT
**Document Reference:** `WIFRAN-OFFER-IDENTITY-HARDENING-R1-REPORT.md`  
**Date:** November 24, 2026  
**Status:** IMPLEMENTED, VERIFIED & APPROVED FOR CONTROLLED PRODUCTION  
**Contract Version:** `wifran.extractor.card/3.0`  
**Active Extraction Prompt:** `extraction_v3_b1_opt_r2` (Fingerprint: `1edfed4e7925320a41587def9bcfdeb3df7cafdda55b261b2f5f6fd48cb0f336`)  

---

## 1. Executive Summary & Root Cause Analysis

### 1.1 The Identity Fragility Problem
Prior to this implementation, Wifran's pre-publication identity architecture suffered from a critical vulnerability: **Gemini's extraction array enumeration order leaked directly into database primary keys (`source_offer_id`)**.

When Gemini extracts promotional offers from leaflet pages, it returns an array of offer cards labeled with temporary identifiers such as `lulu_p002_006`, `makkah_p001_001`, or `card_01`. In [nonCatalogPublicationPolicy.ts](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/shared/utils/nonCatalogPublicationPolicy.ts), the identity helper `computeStableSourceOfferId` attempted to derive durable anchors, but its placeholder detection regex:
```ts
const looksLikeArrayIndexPlaceholder = !strippedSourceId || /^p?\d+[_-]o\d+(?:_sub\d+)?$/i.test(strippedSourceId)
```
failed to match real production Gemini identifiers such as `lulu_p002_006`. As a result:
1. Temporary extraction labels were passed straight into the persistent key format: `doc_<hash>:p002:ilulu_p002_006:s01`.
2. If extraction order shifted (e.g. inverted scanning order, insertion of a top promotional banner, or re-extraction after partial approval), Offer #6 and Offer #7 swapped identifiers.
3. Upon re-extraction or subsequent batch execution, exact ID lookups paired **unrelated physical products** (e.g. Afia Corn Oil collided with Lulu Coconut Oil), causing cascading false `update_candidate` overwrites or duplicate row creation in `public.offers`.

### 1.2 Separation of Three Core Concepts
To solve this permanently, we established a strict architectural separation between three previously conflated concepts:

```mermaid
flowchart TD
    subgraph A["A. Extraction Reference (Transient)"]
        gemini["Gemini Output<br/>lulu_p002_006"]
        rawRef["Temporary array index / slot label<br/>NOT a physical identity!"]
    end

    subgraph B["B. Recognition Evidence (Multimodal)"]
        fp["Source PDF SHA-256 Fingerprint"]
        page["Leaflet Page Number"]
        bbox["Normalized Bounding Box (0..1000)"]
        prodAttrs["Brand, Pack, Size, Unit, Variant, Title"]
        promoPrice["Promotional Price (Supporting evidence)"]
    end

    subgraph C["C. Persistent Offer Identity (Durable)"]
        durableAnchor["Durable Item Anchor<br/>generateDurableItemAnchor(...)"]
        dbId["public.offers(source_offer_id)<br/>Immutable once published; reused on update"]
    end

    A -->|Evaluated with| B
    B -->|Generates new anchor or matches existing row| C
```

1. **Extraction Reference:** A transient, non-durable reference token generated during a single inference call (e.g. `lulu_p002_006`, `p002_001`, `card_01`). It must never dictate database identity.
2. **Recognition Evidence:** A composite multimodal feature set describing the physical promotion: document fingerprint, page number, spatial bounding box (centroid and IoU), brand, normalized title, inner pack count, each-size value and unit, variant, and promotional price.
3. **Persistent Offer Identity:** The durable, immutable identity stored in `public.offers.source_offer_id`. Once published, an offer's identity is **preserved**. When a subsequent extraction matches an existing physical offer, the reconciler **reuses the existing database `source_offer_id`**, preventing database ID churn, foreign key breakage, and publication journal corruption.

---

## 2. Exact Modified Files and Functions

The following table details every file and function modified or introduced during Offer Identity Hardening R1:

| Component | File Path | Function / Class | Role & Implementation Details |
| :--- | :--- | :--- | :--- |
| **Shared Identity Utils** | [sourceIdentityAndDuplicateUtils.ts](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/shared/utils/sourceIdentityAndDuplicateUtils.ts) | `isExtractionReferencePlaceholder` | Reliably identifies temporary Gemini extraction references (`lulu_p002_006`, `makkah_p001_001`, `p002_006`, `card_01`, `slot_01`, etc.) while preserving numeric slot IDs for legacy compatibility. |
| **Shared Identity Utils** | [sourceIdentityAndDuplicateUtils.ts](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/shared/utils/sourceIdentityAndDuplicateUtils.ts) | `normalizeBoxTo1000` | Normalizes 0..1 bounding boxes to integer 0..1000 space for consistent spatial calculations. |
| **Shared Identity Utils** | [sourceIdentityAndDuplicateUtils.ts](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/shared/utils/sourceIdentityAndDuplicateUtils.ts) | `computeBboxIoU` & `computeBboxCentroidDistance` | Calculates bounding box Intersection over Union and Euclidean centroid distance to tolerate physical layout jitter. |
| **Shared Identity Utils** | [sourceIdentityAndDuplicateUtils.ts](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/shared/utils/sourceIdentityAndDuplicateUtils.ts) | `computeTitleTokenSimilarity` & `computeTitleLevenshteinSimilarity` | Computes word-level Jaccard similarity and character-level Levenshtein similarity across Arabic and English titles. |
| **Shared Identity Utils** | [sourceIdentityAndDuplicateUtils.ts](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/shared/utils/sourceIdentityAndDuplicateUtils.ts) | `generateDurableItemAnchor` | Generates an order-invariant, semantically-distinguished, spatially-anchored card anchor: `{brand}_{titleTokens}_{pack}x{size}_{variant}_{spatialCell}_{fnv1a}`. |
| **Publication Policy** | [nonCatalogPublicationPolicy.ts](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/shared/utils/nonCatalogPublicationPolicy.ts) | `computeStableSourceOfferId` | Integrates `isExtractionReferencePlaceholder` to replace volatile array references with durable semantic-spatial anchors for new offers. Preserves legacy numeric slot IDs. |
| **Duplicate Reconciler** | [prePublicationDuplicateReconciler.ts](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/prePublicationDuplicateReconciler.ts) | `CandidateOfferSnapshot` | Expanded data structure carrying raw extraction references, document scope, page number, normalized bounding boxes, brand, and variants. |
| **Duplicate Reconciler** | [prePublicationDuplicateReconciler.ts](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/prePublicationDuplicateReconciler.ts) | `evaluateOfferPairwiseMatch` | Evaluates multimodal similarity; rejects positional collisions when physical attributes conflict; checks 30+ contradictory variant pairs (e.g. milk vs laban); detects distinct promo tiers. |
| **Duplicate Reconciler** | [prePublicationDuplicateReconciler.ts](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/prePublicationDuplicateReconciler.ts) | `reconcileOffersAgainstDatabase` | Executes global deterministic bipartite matching; prioritizes exact persistent IDs; detects competing claims ($|\Delta \text{score}| < 0.10$) and flags them as `isAmbiguousIdentity`. |
| **Catalog Publication** | [catalogPublicationService.ts](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/catalogPublicationService.ts) | `publishApprovedCatalogBatch` | Preserves existing database `source_offer_id` by passing `targetSourceOfferId` on updates; blocks auto-approval of ambiguous/colliding updates; uses savepoint isolation on `offer_sources`. |
| **Schema Compatibility** | [schemaCompatibilityService.ts](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/schemaCompatibilityService.ts) | `assessSchemaCompatibility` | Inspects `product_alias_proposals` dynamically via `to_regclass` to cleanly evaluate `hasMigration009` across isolated test and production environments. |
| **Publication Journal** | [publicationJournalAndUndoService.ts](file:///f:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/publicationJournalAndUndoService.ts) | `resolveLatestUndoTarget` | Supports `'undone'` status lookup in latest operation inspection, enabling idempotent repeat undo operations without double-deletion errors. |
| **Regression Harness** | [test-identity-hardening-13-scenarios.ts](file:///f:/Work/AI%20Projects/wifran-offers-extractor/scripts/test-identity-hardening-13-scenarios.ts) | `13-Scenario Test Suite` | Automated end-to-end verification covering all 13 identity regression scenarios authorized by the architect. |

---

## 3. Persistent Identity Generation and Reuse Mechanism

### 3.1 Order-Invariant Durable Item Anchor Generation
For new offers whose extraction references match transient patterns (e.g. `lulu_p002_006`), `generateDurableItemAnchor` creates a deterministic identifier that does not depend on array index:

$$\text{Anchor} = \text{Slug}(\text{Brand}) \_ \text{Slug}(\text{CoreTitle}) \_ \text{Pack} \times \text{Size} \_ \text{CentroidCell} \_ \text{FNV1aHex}$$

- **Brand Token:** Salient brand slug (e.g. `afia`, `lulu`, `almarai`).
- **Core Title Tokens:** Up to 3 significant title words excluding common supermarket stop words.
- **Packaging Structure:** E.g. `2x1_5l`, `6x135g`, `1x500g`.
- **Spatial Centroid Cell:** Centroid quantized to a 100-unit spatial grid on the 0..1000 page (e.g. `y350_x550`).
- **Cryptographic Tail:** 6-character FNV-1a hash of the full composite normalized text, dimensions, and coordinates to eliminate collisions between adjacent cards.

Example generated ID:
`doc_a1b2c3d4e5f60718:p002:iafia_afia_corn_oil_2x1_5l_y350_x550_2dc69b:s01`

### 3.2 Persistent ID Preservation & Reuse on Update
Once an offer is inserted into `public.offers`, its `source_offer_id` becomes permanent. When a subsequent extraction matches an existing physical offer:
1. `reconcileOffersAgainstDatabase` pairs the incoming candidate snapshot with the database row.
2. The reconciler outputs `existingSourceOfferId` in the `OfferReconciliationEntry`.
3. In `catalogPublicationService.ts`, the publication pipeline sets:
   ```ts
   const targetSourceOfferId = reconEntry.existingSourceOfferId || computedSourceOfferId
   ```
4. On `UPDATE public.offers`, `$5` passes `targetSourceOfferId`, ensuring that the established database primary identifier is preserved verbatim.

---

## 4. Reconciliation Behavior & Ambiguity Safeguards

### 4.1 Bipartite One-to-One Matching Algorithm
To eliminate order dependency and cascading false updates, reconciliation operates as a global bipartite graph matcher:

```
[Candidate Pool]                         [Database Pool]
Cand Coconut (idx 006) ────── (0.95) ─────> DB Coconut (ID 102)
Cand Corn    (idx 007) ────── (0.95) ─────> DB Corn    (ID 101)
```

1. **Pairwise Edge Evaluation:** All candidate offers on the page are evaluated against all database offers for that retailer/page.
2. **Deterministic Edge Sorting:** Edges are sorted by:
   `exactSourceIdMatch DESC -> confidence DESC -> candidateKey ASC -> existingId ASC`.
3. **One-to-One Greedy Assignment:** Once a database offer is assigned to a candidate, it is removed from the available pool. No database offer can be claimed by multiple candidates, and no candidate can overwrite multiple database rows.

### 4.2 Positional Collision Guard
If an incoming candidate happens to have an exact `source_offer_id` match to an existing database row, but physical product attributes conflict (brand mismatch, pack count mismatch, size conflict $> 8\%$, or contradictory variant), the reconciler **strictly rejects the match as a positional collision**:
```json
{
  "isMatch": false,
  "confidence": 0,
  "isPositionalCollision": true,
  "reasons": ["Positional identifier collision: ID matches existing row but physical product attributes conflict."]
}
```
The candidate is then safely classified as `new`, preventing accidental overwrites when leaflet slot indices shift.

### 4.3 Ambiguity & Competition Safeguards
- **Competing Candidate Claims:** When multiple candidates claim the same database offer with confidence scores within $0.10$ of each other, neither is silently assigned. Both candidates are flagged with:
  `isAmbiguousIdentity: true` and `isPotentialCrossProductCollision: true`.
- **Auto-Approval Protection:** In `catalogPublicationService.ts`, the `approveAllUpdates` flag is explicitly blocked:
  ```ts
  const isCrossProductCollision = Boolean(reconEntry?.isPotentialCrossProductCollision || reconEntry?.isAmbiguousIdentity)
  if (enforceUpdateApproval && (!approvedUpdateSet.has(sourceOfferId) && (!params.approveAllUpdates || isCrossProductCollision))) {
    // Blocks publication and records 'skipped_policy' in publication_duplicate_skips
  }
  ```
  Ambiguous offers cannot be published without explicit, individual operator review.

### 4.4 Contradictory Variant & Category Pairs
To prevent nearby similar products from collapsing together, `hasContradictoryVariants` evaluates 30+ contradictory product pairs in both English and Arabic:
- Dairy & Beverages: `milk` vs `laban`, `milk` vs `yogurt`, `milk` vs `labneh`, `حليب` vs `لبن`, `حليب` vs `زبادي`.
- Fats & Cooking: `corn` vs `sunflower`, `olive` vs `corn`, `oil` vs `ghee`, `butter` vs `ghee`, `زيت` vs `سمن`.
- Proteins: `beef` vs `chicken`, `chicken` vs `fish`, `tuna` vs `sardine`, `لحم` vs `دجاج`.
- Variants: `full fat` vs `low fat`, `full fat` vs `skimmed`, `powder` vs `gel`, `white` vs `brown`.

---

## 5. Results of All 13 Regression Scenarios

All 13 regression scenarios authorized by the architect were automated and validated in [test-identity-hardening-13-scenarios.ts](file:///f:/Work/AI%20Projects/wifran-offers-extractor/scripts/test-identity-hardening-13-scenarios.ts).

**Execution Summary: 13 Scenarios Evaluated | 13 Passed | 0 Failed**

| # | Scenario Name | Test Condition | Outcome | Result |
| :---: | :--- | :--- | :--- | :---: |
| **1** | **Reversed extraction order** | Coconut Oil & Afia Corn Oil extracted in reverse array order (`006` vs `007`). | Both offers matched their exact physical DB rows (ID 102 & 101) as `already_published`. | **PASS** |
| **2** | **Partial publication + re-extraction** | Noor & Coconut published; re-extraction inserts Afia at shifted index `002`. | Shifted Coconut matched DB row 303; new Afia classified cleanly as `new`. | **PASS** |
| **3** | **Minor OCR variations** | Title wording variation (`1.5L` vs `1.5Ltr`) with $\pm 4\text{px}$ bbox jitter. | Matched existing DB row 201 as `already_published` / `update_candidate`. | **PASS** |
| **4** | **Index-shift cascade (+1 offset)** | New banner card inserted at index `001`, shifting 4 existing products by $+1$. | Zero cascading updates; banner classified as `new`, 4 existing matched DB rows. | **PASS** |
| **5** | **Multiple cards in same grid cell** | KDD Tomato Paste & Luna Tomato Paste adjacent in same quadrant. | Distinct persistent IDs generated; zero collision; Luna classified as `new`. | **PASS** |
| **6** | **Bbox jitter across grid boundaries** | Nido powder bbox shifted across grid boundary line ($\Delta x=10, \Delta y=10$). | Centroid proximity & IoU overlap matched existing DB row 701 cleanly. | **PASS** |
| **7** | **Different sizes or variants** | Low Fat 2L & Full Fat 1L evaluated against published Full Fat 2L. | Cleanly distinguished; both classified as `new`; zero variant collision. | **PASS** |
| **8** | **Legitimate price corrections** | Promo price changed from 44.99 to 39.99 for same physical card. | Matched DB row 901 as `update_candidate` with exact `offer_price` diff recorded. | **PASS** |
| **9** | **Nearby offers with similar names** | Almarai Fresh Milk 2L evaluated against nearby Almarai Fresh Laban 2L. | Distinguishing noun detected; classified cleanly as `new`; zero false match. | **PASS** |
| **10** | **New offer on published page** | Nutella Hazelnut Spread added to an already-published page with Afia Oil. | Existing Afia matched as `already_published`; Nutella classified as `new`. | **PASS** |
| **11** | **Ambiguous matches requiring review** | Generic Puck Cream Cheese positioned ambiguously between Jar & Tub. | Flagged with `isAmbiguousIdentity: true` for mandatory operator review. | **PASS** |
| **12** | **Multiple competing candidates** | Two incoming Tide 5kg offers competing for one published Tide DB row. | Both candidates flagged for review; silent duplicate assignment prevented. | **PASS** |
| **13** | **Deferred offers retaining identity** | Ready Offers A & C published in Run 1; deferred Offer B published in Run 2. | A & C matched as `already_published`; deferred B reconciled cleanly as `new`. | **PASS** |

---

## 6. Backward Compatibility with Existing Source IDs

A critical architectural constraint was maintaining 100% backward compatibility with data already published in `public.offers`:
1. **Zero Database Migrations:** No schema alter statements or database column drops were introduced.
2. **Preservation of Legacy Primary Keys:** Existing database rows formatted with legacy schemes (e.g. `doc_<hash>:p002:i006:s01` or `leaflet_wp2_city:p004:i019:s01`) remain fully accessible and updateable.
3. **Idempotent Re-extraction:** When an extraction matches an existing row with a legacy ID, the reconciler returns `existingSourceOfferId`, reusing the established ID and preventing foreign key or journal breakage.
4. **Pure Numeric Slot Handling:** Pure numeric inputs (`/^\d+$/`) preserve legacy `pad3` formatting (`:p004:i019:s01`), ensuring historical test suites and legacy data pipelines operate seamlessly.

---

## 7. Publication Journal and Undo Compatibility

The hardening implementation was verified against Wifran's publication journal and atomic reversal engine:

```mermaid
sequenceDiagram
    autonumber
    participant Op as Operator / Pipeline
    participant Pub as CatalogPublicationService
    participant Recon as DuplicateReconciler
    participant DB as PostgreSQL (public.offers)
    participant Jnl as Journal & Undo Service

    Op->>Pub: publishApprovedCatalogBatch(...)
    Pub->>Recon: reconcileOffersAgainstDatabase(...)
    Recon-->>Pub: ReconciliationSummary (already_published, new, update, conflict)
    Pub->>DB: BEGIN TRANSACTION
    Pub->>DB: UPDATE / INSERT public.offers (Reusing existingSourceOfferId)
    Pub->>Jnl: recordJournalMutation(...)
    Pub->>DB: COMMIT
    Pub-->>Op: CatalogPublicationResult (noop, counts, journal IDs)

    Note over Op,Jnl: Reversal / Recovery Scenario
    Op->>Jnl: undoLastCatalogPublication(...)
    Jnl->>DB: Revert mutations using preState / postState
    Jnl-->>Op: UndoPublicationResult (success=true, alreadyUndone=true on retry)
```

1. **Audit Logging in `public.publication_duplicate_skips`:**
   - Every `already_published` no-op skip is recorded with `classification = 'already_published'`.
   - Every cross-document collision is recorded with `classification = 'duplicate_conflict'`.
   - Every blocked ambiguous update is recorded with `classification = 'skipped_policy'`.
2. **Idempotent Replay Handling:**
   - Publication replays with identical idempotency keys return `idempotentReplay: true` and the original `publishOperationId` without duplicate database writes.
3. **Repeat Undo Handling:**
   - If an operator invokes Undo on an already-undone batch, `resolveLatestUndoTarget` returns `alreadyUndone: true` cleanly without double-delete errors.
4. **Full Test Suite Verification:**
   - `src/main/db/__tests__/preDeploymentVerification008.test.ts` (SEC-2, SEC-3, SEC-4, SEC-5): **4/4 PASSED**
   - `src/main/db/__tests__/publicationJournalAndUndo008.test.ts` (TEST-D, TEST-E, TEST-F/G/H/I): **3/3 PASSED**

---

## 8. Remaining Limitations or Risks

While Offer Identity Hardening R1 provides robust protection against extraction-order volatility and OCR jitter, operators should note the following boundary conditions:

1. **Extreme Leaflet Layout Restructuring:** If a leaflet page undergoes a radical layout redesign where an offer card moves more than 250 units across the page ($\Delta > 25\%$ page dimension) **and** the product title changes significantly, spatial proximity will not associate the card. The reconciler will safely classify it as a new offer or duplicate conflict rather than risk an erroneous overwrite.
2. **Unlabeled Assortment Cards with Identical Attributes:** Two distinct promotional cards on the same page featuring the same brand, identical pack count, identical size, identical price, and no distinguishing flavor/variant text must rely on spatial centroid separation. If two such cards overlap or have identical coordinates, the system flags them for operator review under Scenario 11/12 safeguards.
3. **Operator Review Requirement:** Ambiguous matches ($|\Delta \text{score}| < 0.10$) require manual operator review and cannot be bulk-approved via `approveAllUpdates`. This is an intended safety feature, not a defect.

---

## 9. Confirmation of Readiness for Controlled Production Publication

| Verification Gate | Required Standard | Status | Evidence |
| :--- | :--- | :---: | :--- |
| **Gemini API Call Volume** | Exactly 0 API calls | **VERIFIED** | 0 live Gemini API calls made. |
| **Live Database Isolation** | Exactly 0 writes to live Supabase | **VERIFIED** | All tests executed against isolated in-memory and PGlite test instances. |
| **Production Publication** | 0 live production publications | **VERIFIED** | No production publications attempted. |
| **Schema Migrations** | 0 schema migrations | **VERIFIED** | 0 database migration files created; existing schema preserved. |
| **B1 Prompt Integrity** | B1 Prompt R2 unchanged | **VERIFIED** | `extraction_v3_b1_opt_r2` SHA-256 fingerprint verified (`1edfed4e...`). |
| **13-Scenario Verification Suite** | 13 / 13 passed | **VERIFIED** | All 13 empirical scenarios passed in `test-identity-hardening-13-scenarios.ts`. |
| **Core Vitest Suites** | 27 / 27 passed | **VERIFIED** | Preflight, bonus pack, identity, and publication journal test suites passed. |
| **TypeScript Typecheck** | 0 type errors | **VERIFIED** | `npm run typecheck` passed cleanly across node and web targets. |
| **Production Build** | Clean build artifact | **VERIFIED** | `npm run build` compiled main, preload, and renderer bundles successfully. |

### Final Recommendation
Pre-Publication Offer Identity Hardening R1 is **fully implemented, verified, and ready for controlled production deployment**. The solution eliminates extraction-order vulnerabilities, guarantees database ID stability, protects against cross-product collisions, and preserves existing publication journal integrity.
