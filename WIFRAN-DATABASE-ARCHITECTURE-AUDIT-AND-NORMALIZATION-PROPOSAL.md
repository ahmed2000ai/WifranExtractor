# WIFRAN — COMPREHENSIVE DATABASE ARCHITECTURE AUDIT & NORMALIZATION PROPOSAL

**Audit Mode:** Strictly Read-Only Inspection & Architectural Design  
**Scope:** Wifran Extractor (`F:\Work\AI Projects\wifran-offers-extractor`), Wifran Consumer Application (`F:\Work\AI Projects\Wifran\consumer-app`), Live Production PostgreSQL & Storage (`swratbmclahjyekouned`), Live Development PostgreSQL & Storage (`gykrbpykjhpyrdrinkuk`), and Migrations `001`–`016` (`project-knowledge/wifran_docs/`)  
**Target Companion Deliverables:**
- [WIFRAN-PROPOSED-TARGET-DATABASE-SCHEMA.md](file:///F:/Work/AI%20Projects/wifran-offers-extractor/WIFRAN-PROPOSED-TARGET-DATABASE-SCHEMA.md)
- [WIFRAN-DATABASE-DEPENDENCY-AND-MIGRATION-MATRIX.csv](file:///F:/Work/AI%20Projects/wifran-offers-extractor/WIFRAN-DATABASE-DEPENDENCY-AND-MIGRATION-MATRIX.csv)

---

## 1. Executive Summary

Wifran's PostgreSQL database and Storage layer are **operational for basic flyer publication and consumer feed rendering**, and **Production (`swratbmclahjyekouned`) and Development (`gykrbpykjhpyrdrinkuk`) schemas are nearly synchronized** across all 16 applied migrations (`001`–`016`: zero table, column, or index drift; one orphaned function overload difference in DEV). All recent Danube commercial records (`24` offers, `22` new provisional products, `2` non-catalog offers, `1` `offer_sources` leaflet record) and historical Al Nokhba records (`30` offers, `29` products including `4` from repair op) remain intact in Production (`14` supermarkets, `51` products, `54` offers total).

However, **an independent architectural and code-level audit exposes critical pre-launch structural defects**—several inadvertently introduced by recent Stage C–F consolidation migrations (`014`, `015`, `016`) alongside pre-existing schema normalization gaps:

1. **P0 Quantity Semantics & Unit-Price Corruption:** `public.offers` lacks a `retailer_checkout_multibuy_qty` column. On Danube **Lurpak Butter 100g ("3 Pcs for SAR 18.99")** (`offers.id = 8c250edf-124a-452f-b925-3617249c420a`) and **Puck Cream Cheese Squares 108g ("3 Pcs for SAR 14.99")** (`983f2fb5-7b68-4d17-8c70-002b727693fe`), the V3 `promo_condition_quantity = 3` was dropped during publication, and `nonCatalogPublicationPolicy.ts` (`resolvePerUnitPricing`) divided checkout price by a single pack instead of `3` packs—storing **3× overstated unit prices in live Production** (`189.90 SAR/kg` instead of `63.30 SAR/kg` for Lurpak; `138.80 SAR/kg` instead of `46.27 SAR/kg` for Puck).
2. **P0 Silent Hardcoding Regressions in `v_consumer_offers` (Migration `015` + `016`):** Dropping `57` columns in `016` caused `015` to hardcode `is_loyalty_required = false`, `loyalty_requirement = 'none'`, `bonus_wording = NULL`, `bonus_fulfillment = 'not_applicable'`, `quantity_limit* = NULL`, `verified_non_member_price = NULL`, `compound_group_id = NULL`, `commodity_tag = NULL`, and `product_attributes = '{}'`—destroying fidelity for loyalty-gated, bonus-pack (`5+1`, `3+1`), and limited-quantity offers while Consumer App UI/logic actively inspects those fields.
3. **P0 Historical Undo Hash Incompatibility (`publication_journal_mutations`):** `publicationJournalAndUndoService.ts:505-516` compares `computeRowStateHash(SELECT * FROM public.offers)` (`47` columns post-`016`) against `m.post_state_hash` captured before `016` (`104` columns in operations `49166ea5` and `f5f9cf97`), guaranteeing false `CONCURRENT_POST_PUBLISH_EDIT` blocks on any attempt to undo pre-`016` operations, while `applyMutationReversal` silently skips `offer_sources` updates.
4. **P0 Competing Image Authority & Broken Primary-Image Pointer:** `catalogPublicationService.ts:2636` sets `products.default_image_url` (`40/51` PROD rows) and leaves `products.approved_primary_image_id = NULL` (`0/51` rows!), whereas `v_consumer_offers` ignores `default_image_url` and joins `product_images` directly. Meanwhile `fk_products_approved_primary_image` lacks same-product and `'approved'` validation.
5. **P0 Consumer & Security View Drift:** `v_consumer_offers` runs with `security_invoker = false`, bypassing `offers` RLS date filters (exposing upcoming/expired published rows directly to `anon`), emits `exact_identity_status = 'verified_sku'` while `presentation.ts:406,895` checks `'verified_exact'`, `matching/retrieval.ts:114` omits regional offers (`location_scope = 'region'`), and `plan-revalidation.ts:164,198` checks non-existent columns `is_published`/`is_expired`.
6. **P1 Incomplete Leaflet/Product/Taxonomy Normalization:** `30/54` offers lack `source_id`; `offer_sources` duplicates `title`/`leaflet_title` and `valid_from`/`offer_start_date`; `offers` duplicates 8 parent leaflet/source columns; `brands` (`0` rows) & `canonical_product_key` (`0/51`) are unused (`Président` vs `President` brand drift); `'l'`/`'L'`/`'pcs'` violate `units.code`; `supermarket_regions` seeds all 12 chains exclusively in Riyadh; dangling `SECURITY DEFINER` `approve_product_alias_atomic` survived `016` due to a signature typo (`bigint` vs `uuid`).

**Definitive Architectural Recommendation:** Execute **Option A+ (Focused Normalization of Authoritative Entities with Restored Offer Semantics, Version-Aware Undo Adapter, and Hardened `v_consumer_offers` Read Model)** before commercial launch rather than a disruptive Option B clean-room rewrite or premature Option C materialized analytics warehouse.

---

## 2. Current Database Architecture Assessment

### Architectural Trajectory & Evolution
Wifran's schema evolved through four distinct phases visible in `project-knowledge/wifran_docs/`:
1. **Baseline & Ingestion (`001`–`004`):** Established bilingual master data (`supermarkets`, `regions`, `cities`, `categories`, `brands`, `units`), legacy staging tables (`offer_sources`, `import_batches`, `import_rows`, `validation_errors`), and consumer user tables (`profiles`, `saved_offers`, `watched_items`, `shopping_lists`, `shopping_list_items`, `issue_reports`, `app_events`).
2. **V2/Catalog & Security Hardening (`005`–`009`):** Added 100+ wide columns + `contract_v2 jsonb` onto `offers`, introduced `legacy_id_crosswalk` (`006`), `products.id bigint GENERATED ALWAYS AS IDENTITY` + `product_images` + `offer_display_images` (`007`), `v_consumer_offers` identity masking (`008`), and alias staging (`009`).
3. **Publication Journaling & MVP Visibility (`010`–`013`):** Added transactional Undo tables (`publication_operations`, `publication_journal_mutations`, `publication_duplicate_skips`, `publication_storage_operations`) (`010`), exposed provisional `'candidate'` products in `v_consumer_offers` (`011`), prioritized `offer_display_images` over `product_images` (`012`), and defaulted `products` to `candidate` (`013`).
4. **Stage C–F Consolidation (`014`–`016`):** Rehabilitated `offer_sources` with `source_document_id` (`014`), rewrote `v_consumer_offers` to project dynamically without `contract_v2` (`015`), and dropped `57` columns from `offers` + `6` dormant tables (`016`).

### Overall Strengths vs Systemic Weaknesses
- **Strengths:** Strong transactional publication journaling (`010`), deterministic `source_document_id` + `source_offer_id` deduplication, explicit separation of private crop evidence (`offer-images`) from public consumer buckets (`product-images`, `offer-display-images`), bilingual support across entities, and clean `COALESCE`/`CASE` identity masking in `v_consumer_offers`.
- **Weaknesses:** Stage F (`016`) over-pruned `offers` before separating *derived* fields from *authoritative transactional terms* (multibuy N, bonus packs, loyalty, limits, compound links), while leaving leaflet/offer duplication (`offers` vs `offer_sources`), unpopulated taxonomies (`brands`, `products.brand_id`, `products.category_id`, `products.canonical_product_key`), competing image pointers (`default_image_url` vs `approved_primary_image_id`), and schema-coupled Undo hashing unaddressed.

---

## 3. Complete Database Object Inventory & PROD vs DEV Parity

Verified directly via read-only inspection (`SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY`):

| Object Category | PROD (`swratbmclahjyekouned`) | DEV (`gykrbpykjhpyrdrinkuk`) | Drift / Parity Status |
|---|---|---|---|
| **Applied Migrations (`_applied_migrations`)** | 16 (`001_initial_schema.sql` .. `016_wifran_drop_deprecated_columns_and_tables.sql`) | 16 (identical filenames, applied Nov 11–20 vs Nov 16–21) | **Aligned** (`002_migrate_identifiers_to_codes.sql` & `002_seed_beta_demo_data.sql` exist on disk only) |
| **Base Tables (`public`)** | 29 tables, 370 total columns | 29 tables, 370 total columns | **0 column/type/default drift** |
| **Views (`public`)** | 1 (`v_consumer_offers`, 98 columns, `security_invoker=false`) | 1 (`v_consumer_offers`, 98 columns) | **Aligned** |
| **Materialized Views** | 0 | 0 | **None** |
| **Constraints (`public`)** | 123 (29 PK, 46 FK, 15 UNIQUE, 33 CHECK) | 123 (identical) | **Aligned** |
| **Indexes (`public`)** | 104 (including B-tree, partial unique, GIN `pg_trgm`) | 104 (identical) | **Aligned** |
| **Triggers (`public`)** | 21 (13 `updated_at`, 6 journal triggers on `revision_snapshots`/`status_history`, 1 `issue_reports`, 1 `profiles`, 1 `products.id` immutability) | 21 (identical) | **Aligned** |
| **Functions (`public`)** | 46 (incl. 10 custom + 36 `pg_trgm`) | 47 (extra 4-arg `approve_product_alias_atomic(uuid,text,text,text)`!) | **Minor drift:** `016` wrote `DROP FUNCTION ...(bigint,...)` so dangling `SECURITY DEFINER` `approve_product_alias_atomic` survived in BOTH PROD & DEV |
| **RLS Policies** | 45 policies across all 29 tables | 45 policies | **Aligned** (13 tables have write grants/policies gaps; see §17) |
| **Role Table Grants** | 318 (`anon`, `authenticated`, `service_role`) | 318 | **Aligned** (`anon`/`authenticated` lack `INSERT` on `saved_offers`, `shopping_lists`, `shopping_list_items`, `watched_items`, `issue_reports`, `app_events`!) |
| **Extensions** | `pg_stat_statements` 1.11, `pg_trgm` 1.6, `pgcrypto` 1.3, `plpgsql` 1.0, `supabase_vault` 0.3.1, `uuid-ossp` 1.1 | Identical | **Aligned** |
| **Storage Buckets** | 4 (`offer-display-images` public, `product-images` public, `offer-images` private, `tmp` private) | 4 (same names; DEV private buckets carry 10MB limit) | **Aligned buckets**, divergent data counts (`tmp` 12 objs in PROD, 0 in DEV) |

---

## 4. Actual Data-Quality and Redundancy Findings

### Live Inventory Counts (PROD vs DEV)

| Table | PROD Rows | DEV Rows | State / Classification |
|---|---:|---:|---|
| `supermarkets` | **14** | 13 | Populated (`12` seeded + `Noori` + `Al Nokhba`). **Defect:** `Al Nokhba Markets` has English copied into `name_ar`; `Al Nokhba` & `Noori` have `code = NULL` |
| `regions` / `cities` / `units` / `categories` | **5 / 25 / 9 / 13** | 5 / 25 / 9 / 13 | Populated core taxonomies |
| `supermarket_regions` | **12** | 12 | **Defect:** All 12 seeded rows map ONLY to Riyadh (`CENT`); missing Western/Eastern coverage (e.g. Danube in Jeddah) |
| `legacy_id_crosswalk` | **38** | 38 | Historical pre-`006` ID reconciliation evidence |
| `offer_sources` | **1** | 0 | Danube leaflet (`doc_ddd67be573c5fa32`); **Defect:** 30 Al Nokhba offers lack parent `offer_sources` row (`source_id = NULL`) |
| `products` | **51** | 9 | `47` `auto_extraction_provisional` + `4` `operator_maintenance_repair`; `51/51` `candidate`, `0/51` `brand_id`, `0/51` `category_id`, `0/51` `canonical_product_key`, `40/51` `default_image_url`, **`0/51` `approved_primary_image_id`!** |
| `offers` (`v_consumer_offers`) | **54 (54)** | 4 (4) | `30` Al Nokhba (national, `source_id=NULL`, `brand_candidate_text=NULL`) + `24` Danube (Western `region`, `source_id=98789488-...`). `48` catalog-linked (`22` Danube + `26` Al Nokhba), `6` non-catalog (`2` Danube + `4` Al Nokhba). **P0 Defect:** Lurpak & Puck `unit_price` 3× inflated |
| `product_images` / `offer_display_images` | **44 / 6** | 0 / 0 | All `approved`; `product_images.source_url` copies `public_url` (`44/44`); `offer_display_images` `source_url` is `0/6` |
| `publication_operations` / `journal_mutations` / `storage_ops` / `skips` | **3 / 212 / 142 / 1** | 12 / 22 / 0 / 0 | Operational journaling records; historical `49166ea5` & `f5f9cf97` hold `104`-col `offers` JSONB |
| `brands`, `product_aliases`, `offer_revision_snapshots`, `offer_status_history`, `audit_logs`, `profiles`, `saved_offers`, `watched_items`, `shopping_lists`, `shopping_list_items`, `issue_reports`, `app_events` | **0** | **0** | Empty pre-launch tables (distinguish *unused/unwired* pipeline tables like `brands`/`offer_revision_snapshots` from *pre-launch consumer feature* tables like `saved_offers`/`profiles`) |

### Six-Way Finding Taxonomy
1. **Confirmed Defects:** (a) Lurpak (`189.90/kg` vs `63.30/kg`) & Puck (`138.80/kg` vs `46.27/kg`) missing `retailer_checkout_multibuy_qty`; (b) Migration `015` hardcoded `is_loyalty_required=false`/`bonus_wording=NULL`/`quantity_limit*=NULL`; (c) `products.approved_primary_image_id` is `0/51` while `default_image_url` is `40/51`; (d) `'l'`/`'L'`/`'pcs'` in 4 `products` and 4 `offers` absent from `units.code`; (e) `Al Nokhba Markets` `name_ar` copied English; (f) `offer_sources` missing for 30 Al Nokhba offers (`offers_vs_sources_mismatch = 30`); (g) Undo post-state hash mismatch on pre-`016` journal rows.
2. **Potential Design Weaknesses:** Global uniqueness on `product_aliases(normalize_alias_key(alias_text))`; `audit_logs.entity_id uuid`; `supermarket_regions` lacking city-region consistency trigger; `categories` lacking cycle check; `v_consumer_offers` `security_invoker = false`.
3. **Intentional Denormalization:** Offer-level `title_ar`, `title_en`, `brand_candidate_text`, `known_options`, `each_size_value`, `inner_pack_count` on `offers` intentionally support non-catalog/assorted offers and immutable historical flyer wording even if `products` is later edited or `product_id IS NULL`.
4. **Historical Compatibility Mechanisms:** `legacy_id_crosswalk` (`38` rows), `offer_status_history` / `offer_revision_snapshots`, `products.brand_name` fallback in `v_consumer_offers`, text PKs on `cities`/`regions`/`supermarkets`.
5. **Legitimate Audit / Evidence Duplication:** `publication_journal_mutations.pre_state`/`post_state`, `publication_storage_operations`, `publication_operations.preflight_summary` (`leafletMetadataSnapshots`), `offer_sources.pdf_sha256` & `file_name`.
6. **Unused / Obsolete Fields:** `offer_sources.leaflet_id`, `storage_prefix`, `image_count` (0/1), `offers.source_pdf_sha256` (0/54), `offers.source_reference` (0/54), `products.default_pack_size_value`/`default_pack_size_unit`/`default_unit_type`/`item_name_complete` (0/51), `products.is_normalized` (51/51 `false`), `v_consumer_offers` unused DTO hints (`deal_score`, `deal_label`, `is_hero_offer`, `is_front_page`, `page_area_share_pct`).

---

## 5. Table-by-Table Assessment

1. **`offer_sources` (1 row PROD):** Partially rehabilitated in `014` alongside legacy `001`/`004` columns. Duplicates `title`/`leaflet_title` and `valid_from`/`offer_start_date`, `valid_to`/`offer_end_date`. Missing `NOT NULL` on `supermarket_id`/`offer_end_date`/`location_scope`, missing date-order and location-scope CHECK constraints, missing `updated_at` trigger.
2. **`offers` (54 rows):** Core commercial table, recently stripped of 57 cols in `016`. Duplicates 8 parent leaflet fields (`supermarket_id`, `location_scope`, `region_id`, `city_id`, `offer_start_date`, `offer_end_date`, `source_document_id`, `source_pdf_sha256`), lacks `retailer_checkout_multibuy_qty`, bonus/loyalty/limit/compound fields, and `FK` on `last_publish_operation_id`. Contains P0 `unit_price` defect on `buy_n`.
3. **`products` (51 rows):** Strong bigint identity key + immutability trigger (`fn_prevent_product_id_update`). However, `brand_id`, `category_id`, `canonical_product_key`, `approved_primary_image_id` are `0/51` populated; missing `product_form` and `fat_content`; retains 6 obsolete `001`/`005` columns (`default_pack_*`, `default_image_url`, `is_normalized`, `item_name_complete`).
4. **`brands` (0 rows):** Unused in Hybrid V3 publish; lacks normalized diacritic/case deduplication key (`Président` vs `President`) and `brand_aliases` table.
5. **`categories` (13 rows):** Cleanly seeded; lacks self-loop/cycle prevention on `parent_id` and FK from `default_unit_type` to `units(code)`.
6. **`units` (9 rows):** Clean conversion factors (`g->kg 0.001`, `ml->liter 0.001`); not enforced via FKs, allowing `'l'`/`'L'`/`'pcs'` drift.
7. **`regions` (5) & `cities` (25) & `supermarket_regions` (12):** `regions` represents 5 Wifran commercial regions, not 13 Saudi provinces; `cities.region_id` is properly linked (`25/25`), though nullable; `supermarket_regions` seed data only covers Riyadh (`CENT`) and lacks a city-region consistency trigger.
8. **`supermarkets` (14 rows):** Needs cleanup of `Al Nokhba` `name_ar` and NULL `code` (`Al Nokhba`, `Noori`) plus DEV/PROD sync.
9. **`product_images` (44) & `offer_display_images` (6):** Clean public storage separation; `product_images` still requires `NOT NULL source_url`/`normalized_source_url` from defunct CSV flow and lacks composite FK `(id, product_id)` protection from `products.approved_primary_image_id`.
10. **`publication_operations` (3), `publication_journal_mutations` (212), `publication_storage_operations` (142), `publication_duplicate_skips` (1):** Essential rollback infrastructure; missing `journal_schema_version` and self-FKs on `undo_*`.
11. **`offer_revision_snapshots` (0), `offer_status_history` (0), `audit_logs` (0):** `offer_revision_snapshots` is only called by legacy `offerSyncService.ts` (never `catalogPublicationService.ts`) and its RPC `get_offer_revision_history_summary` is open to `anon`; `offer_status_history` RLS allows public `true` read; `audit_logs.entity_id` is `uuid` (incompatible with bigint `products` and text `supermarkets`).
12. **`product_aliases` (0):** Global unique index blocks shared legitimate aliases across distinct products.
13. **`legacy_id_crosswalk` (38) & `_applied_migrations` (16):** Healthy read-only operational/historical metadata.
14. **Consumer User Tables (`profiles`, `saved_offers`, `watched_items`, `shopping_lists`, `shopping_list_items`, `issue_reports`, `app_events` — all 0 rows):** Have RLS policies defined, yet **no `INSERT`/`UPDATE`/`DELETE` table grants exist for `authenticated` or `anon`** in `PROD.tableGrants`! Plus `shopping_list_items` lacks `CHECK(quantity > 0)` and `WITH CHECK`, and `shopping_lists`/`shopping_list_items` overlap structurally with Consumer's proposed `household_collaboration_schema.sql`.

---

## 6. Column-by-Column Disposition Summary

Complete 19-column disposition for **all 468 existing columns** (`370` base-table columns across `29` tables + `98` view columns of `v_consumer_offers`) is delivered in [WIFRAN-DATABASE-DEPENDENCY-AND-MIGRATION-MATRIX.csv](file:///F:/Work/AI%20Projects/wifran-offers-extractor/WIFRAN-DATABASE-DEPENDENCY-AND-MIGRATION-MATRIX.csv). Summary breakdown across the 370 physical columns:
- **KEEP / KEEP WITH HARDENING:** ~304 columns (core identifiers, prices, pack sizes, journal tables, user tables, taxonomies).
- **MOVE (to `offer_sources`):** 8 duplicated leaflet-level columns on `offers` (`supermarket_id`, `city_id`, `region_id`, `location_scope`, `offer_start_date`, `offer_end_date`, `source_document_id`, `source_pdf_sha256`, retaining only nullable `override_*` exceptions for dates/geography).
- **CONSOLIDATE:** 9 redundant/legacy columns (`offer_sources.title`->`leaflet_title`, `valid_from`->`offer_start_date`, `valid_to`->`offer_end_date`; `products.default_pack_*`->`each_size_*`/`sale_unit_type`; `offers.total_content_unit`->`each_size_unit`).
- **DERIVE:** 4 fields (`products.default_image_url`, `offers.unit_price`/`unit_price_unit`/`total_content_value` -> authoritative derived computation / trigger invariant).
- **DEPRECATE / REMOVE (after Phase 3):** ~14 columns (`offer_sources.leaflet_id`/`storage_prefix`/`image_count`/`source_url`/`file_url`, `products.is_normalized`/`item_name_complete`, `product_images.source_url`/`normalized_source_url`, `offer_display_images.source_url`/`normalized_source_url`, `offers.source_reference`).
- **RETAIN AS HISTORICAL EVIDENCE / COMPATIBILITY:** `legacy_id_crosswalk`, `publication_journal_mutations` JSON snapshots, `products.brand_name` during brand transition.

---

## 7. Application Dependency Analysis

### Wifran Extractor Writers & Readers
- **Active V3 -> Publication Path:** `offerV3DecompositionEngine.ts` -> `v3MatchingInputAdapter.ts` -> `hybridV3BatchProcessor.ts` -> `batchOrchestrationService.ts` -> `productIdentityPolicy.ts` & `nonCatalogPublicationPolicy.ts` -> `prePublicationDuplicateReconciler.ts` -> `catalogPublicationService.ts`.
  - Reads/writes `supermarkets`, `offer_sources`, `products`, `offers`, `product_images`, `offer_display_images`, `publication_operations`, `publication_journal_mutations`, `publication_storage_operations`, `publication_duplicate_skips`.
  - Also `publishedOfferRepairService.ts`, `stagedLeafletDraftService.ts`, `productImageEnrichmentService.ts`, `stagedStorageLifecycleService.ts`, `publicationJournalAndUndoService.ts`.
- **Dead / Obsolete Writers Referencing Dropped `016` Tables (`P2` cleanup):**
  - `src/main/db/importTrackingService.ts` & `importTrackingMappers.ts` still `INSERT` into dropped tables `import_batches`, `import_rows`, `validation_errors` and legacy `offer_sources` columns (`title`, `valid_from`, `valid_to`).
  - `src/main/db/productAliasStagingService.ts` references dropped `product_alias_proposals` and `product_alias_audit_log`.
  - `src/main/db/offerSyncService.ts` & `shared/utils/offerSyncMapper.ts` write legacy `2.0` offer shape + `offer_revision_snapshots`.
- **Schema Gate:** `schemaCompatibilityService.ts` calls `check_wifran_schema_readiness()` (decoupled in `014`) and `scopedPublicationAuthorization.ts` enforces PROD vs DEV target guard.

### Wifran Consumer Application Dependencies
- **Direct Table/View Queries (Anon client in `src/lib/supabase.ts`):**
  - `v_consumer_offers`: `repository.ts`, `matching/retrieval.ts`, `lists/revalidation.ts`, `planning/plan-revalidation.ts`, `app/api/dev/historical-offers/route.ts`.
  - `supermarkets` & `categories`: `lib/consumer-offers/filter-registries.ts`.
  - `regions` & `cities`: `lib/geography/repository.ts`.
- **Confirmed Consumer Bugs Discovered During Audit:**
  1. `src/lib/consumer-offers/presentation.ts:406,895` checks `offer.exact_identity_status === "verified_exact"`, whereas `v_consumer_offers` (`015:83`) emits `'verified_sku'` — meaning even operator-verified SKUs would render as "exact SKU unconfirmed"!
  2. `src/lib/matching/retrieval.ts:114` filters `.or('location_scope.eq.national,city_id.eq...')`, omitting regional offers (`location_scope = 'region'`) from shopping-list matching!
  3. `src/lib/planning/plan-revalidation.ts:164,198` checks `fresh.is_published === false` and `fresh.is_expired`, neither of which exists on `v_consumer_offers` (`publication_status` and `temporal_lifecycle_state` exist instead)!
  4. `mapper.ts` & `quantity-calculator.ts` check `bonus_wording`, `is_loyalty_required`, `quantity_limit*`, `verified_non_member_price` — all silently blinded by `015` hardcoding!

---

## 8. Product & Offer Semantic Integrity Assessment

### Product Identity Gaps (`products`)
- **Missing Material Discriminators:** Extraction contract `wifran.extractor.card/3.0` (`sub_items`) extracts `product_form` and `category_evidence`, and `productIdentityPolicy.ts` / `VerifiedMatchCacheService` track `fatContent` and `productForm` (`catalogPublicationService.ts:1817-1822`), yet PostgreSQL `products` has **no `product_form`, `fat_content`, or structured `category_attributes` columns**, losing those attributes upon publication.
- **Unpopulated `canonical_product_key` & Fragmented `brand_name`:** `0/51` products have `canonical_product_key` or `brand_id`. In Danube alone, `Président` (`P[52], P[53], P[62]`) and `President` (`P[54], P[55], P[56]`) coexist as unlinked strings, and Al Nokhba has `Al Bayt` vs `AL BAYT`.
- **Preservation of Provisional Distinction:** All 51 live products remain `verification_status = 'candidate'` (`auto_extraction_provisional` / `operator_maintenance_repair`), never auto-promoted to `'verified'`. `Président 450g` (`P[52]`) and `Président 870g` (`P[62]`) are properly separated.

### Critical Quantity Semantics Trace (Real UAT Artifacts -> Live PROD DB -> Consumer App)

| Real UAT Example | Source / V3 Contract (`staged-draft.json`) | Live PROD `offers` / Publication Behavior | Consumer Impact & Root Defect |
|---|---|---|---|
| **Danube — Lurpak Butter 100g** (`leaflet-001_p067_006`, PROD `8c250edf`) | `price_basis='buy_n'`, `promo_price=18.99`, `each_size=100g`, `manufacturer_pack_count=1`, **`retailer_checkout_multibuy_qty=3`** (`"3 حبات PCS"`), `promo_condition_quantity=3` | **`3` is LOST completely on write** (`offers` has no checkout multibuy col). `total_content_value=100g`, **`unit_price=189.9000/kg`** (`nonCatalogPublicationPolicy.ts:656` used `inner_pack_count=1`!) | **CONFIRMED P0:** Consumer displays `189.90 SAR/kg` (3× actual `63.30 SAR/kg`) & cannot show `6.33 SAR/pc` or enforce 3-unit checkout rule! |
| **Danube — Puck Squares 108g** (`leaflet-001_p068_011`, PROD `983f2fb5`) | `price_basis='buy_n'`, `promo_price=14.99`, `each_size=108g`, `manufacturer_pack_count=1`, **`retailer_checkout_multibuy_qty=3`** | **`3` is LOST on write**, `unit_price=138.8000/kg` instead of `46.27 SAR/kg` (`5.00 SAR/pc`) | **CONFIRMED P0:** Same 3× `unit_price` overstatement in live Production! |
| **Danube — Kraft Cream Cheese 2×480g** (`leaflet-001_p068_010`, PROD `55e58f19`) | `price_basis='per_pack'`, `sale_basis='sealed_multipack'`, `each_size=480g`, **`manufacturer_pack_count=2`**, `retailer_checkout_multibuy_qty=null`, `promo_price=38.99` | `inner_pack_count=2`, `each_size=480g`, `total_content=960g`, `sale_unit_type='pack'`, `unit_price=40.6100/kg` | Accurate for sealed multipacks (`P[51]`), proving manufacturer vs checkout separation MUST stay explicit |
| **Lulu — Hide & Seek 540g (6×90g)** (`Extracts/lulu.../staged-draft.json` `p014_009`) | Initial OCR misread `6x540g=3240g`; operator + deterministic repair corrected to `inner_pack_count=6`, `each_size_value=90g`, `total_content_value=540g`, `sale_unit_type='box'`, `assortment_status='explicit_assortment'` | Not yet published to PROD; `perUnitPricing` blocked (`null`) due to assortment, `total_content_value=540g` correct | Safe: schema must enforce `total = each * inner_pack` and support `box` |
| **Lulu — Kraft 5+1 (`p007_012`) & Puck 3+1 (`p016_006`)** | `factory_bonus_paid_qty=5/3`, `factory_bonus_free_qty=1`, `free_units_text="5+1 Free"`, `promotion_mechanic="factory_bonus_pack"`, `inner_pack_count=6/4` | If published today, **`bonus_wording` & `paid/free` qty are dropped**; `015` hardcodes `bonus_wording=NULL`, `bonus_fulfillment='not_applicable'` | Loss of bonus transparency for consumers (`Consumer` `OfferDetailModal` & `quantity-calculator`) |
| **Danube/Al Nokhba Assorted (`Frico`, `President`, `Sadia`, `Lux`, `Omo`, `Al Nokhba Water`)** | `assortment_status='visual_multiple_variants'` / `'multiple_variants'` | `product_id=NULL`, `unit_price=NULL`, `scoped_assessments.exact_product_comparison='blocked'` (6 offers in PROD) | **Note:** `Sadia` & Danube `Frico`/`President` have `known_options=[]` in PROD even when title lists variants (`700g/750g`). `Al Nokhba Water` stores `48×200ml` in `each/inner` while `known_options` also lists `40×330ml` |
| **Lulu Per-Kg & Prime Compound Cards** | Lulu `per_kg` (`p001_001`): `sale_unit_type='piece'`, `price_basis='per_kg'`. Prime `p002_005::s01`: decomposed child (`compound_group_id`) | `catalogPublicationService.ts:2382` sets `is_indivisible_sale_unit = !(sale_unit_type==='kg')`, so weighed `per_kg` items with `sale_unit_type='piece'` become falsely `indivisible=true`! `compound_group_id` dropped in `016` | Loose produce falsely marked indivisible; compound sibling relationship lost in DB |

---

## 9. Leaflet and Geographic Architecture Assessment

- **Commercial vs Administrative Regions:** `regions` (`CENT`, `WEST`, `EAST`, `SOUT`, `NORT`) are **Wifran-defined commercial grocery regions**, NOT the 13 official Saudi administrative provinces (e.g., `cities` places Hail inside `CENT` alongside Riyadh/Buraydah, and Tabuk/Sakaka/Arar inside `NORT`). This is pragmatic for retailer flyer campaigns—document it explicitly rather than rebuilding around 13 provinces before launch.
- **Retailer Operating Footprint vs Promotion Scope (`supermarket_regions` vs `offer_sources`/`offers`):** Currently all 12 rows in `supermarket_regions` point solely to Riyadh (`CENT`), even though Danube's live leaflet is Western Region (`WEST`) and several chains are Makkah/Jeddah-based. Keep `national` default policy for leaflets *without discovered geographic restrictions*, but never equate a leaflet's default scope with branch presence in `supermarket_regions`. Populate `supermarket_regions` separately and use nullable `offer_sources` -> `offer_source_locations` (for future multi-region flyers) and `offers.override_*` for offer exceptions.
- **Parent Leaflet Consolidation (`offer_sources`):** In PROD, all `24` Danube `offers` match `offer_sources` (`98789488`) 100% identically across `supermarket_id`, `location_scope`, `region_id`, `city_id`, `offer_start_date`, `offer_end_date`, and `source_document_id`, while `30` Al Nokhba offers (`doc_982ef82677fe1d5d`) predate `014` and have `source_id = NULL`. Promoting `offer_sources` as the mandatory parent (`source_id NOT NULL` after backfilling Al Nokhba) eliminates 8 duplicated columns per offer row cleanly.

---

## 10. Image and Storage Architecture Assessment

- **Bucket Inventory & Orphaned Objects (PROD):**
  - `offer-images` (private): `273` objects (`25.4 MB`) vs `91` distinct `publication_storage_operations` paths (**182 legacy/unjournaled crop objects**).
  - `product-images` (public): `46` objects (`7.28 MB`) vs `44` `product_images` DB rows (`45` journalled paths -> **2 unlinked objects**).
  - `offer-display-images` (public): `6` objects (`0.97 MB`) vs `6` `offer_display_images` rows (**100% reconciled**).
  - `tmp` (private): `12` objects (`1.55 MB`) uncleaned in PROD.
- **Competing Authority Defect (`P0`):** `catalogPublicationService.ts:2636` sets `products.default_image_url` (`40/51` PROD products) without updating `products.approved_primary_image_id` (`0/51`!). Meanwhile `v_consumer_offers` joins `product_images` directly (`role='primary' AND approval_status='approved'`), while `stagedLeafletDraftService.ts:3208` and `productImageEnrichmentService.ts:1511` read/write `approved_primary_image_id`! Worse, `fk_products_approved_primary_image` checks only `product_images(id)`, not that `product_images.product_id = products.id` or `approval_status = 'approved'`.
- **Legacy CSV Constraints:** `product_images.source_url` and `normalized_source_url` are `NOT NULL` yet no longer fed by external CSV ingestion (`catalogPublicationService.ts:2603` stubs both with `public_url`), tying active crops to a retired workflow.
- **`image_assets` Evaluation (Before Launch vs Deferred):** While unifying physical storage metadata into a single `media_assets` table keyed by `content_sha256` cleanly prevents duplicate blob deletion across buckets, migrating all storage adapters (`stagedStorageLifecycleService.ts`, `publicationJournalAndUndoService.ts`) immediately introduces high regression risk for zero current duplicate-asset pain (`44` `product_images` = `44` distinct SHA-256s; `6` `offer_display_images` = `6` distinct paths). **Recommendation:** Fix `approved_primary_image_id` + retire `products.default_image_url` + relax `source_url` `NOT NULL` **before launch (`P0`/`P1`)**, and defer physical `media_assets` refactoring to **Phase 2 (`P2`)**.

---

## 11. Publication & Historical Undo Compatibility

- **Existing PROD Operations:**
  1. `49166ea5-0ab5-48ca-aa4d-9e4250bd577a` (`batch-2026-11-16`, Al Nokhba, 30 inserts, `undo_eligible=true`)
  2. `f5f9cf97-cd78-4d00-ace3-0042bc44ea90` (`operator_stage_b_repair`, 15 offer updates, 4 products, `undo_eligible=true`)
  3. `c95be056-97b3-405c-9bd2-d2b3536fdbbc` (`batch-2026-11-25`, Danube, 24 inserts, 22 products, `undo_eligible=true`)
- **Verified Breakages in `publicationJournalAndUndoService.ts`:**
  1. **Zero `schema_version` & `post_state_hash` Mismatch (`P0`):** `49166ea5` and `f5f9cf97` stored `104`-key `offers` JSONB before `016` dropped `57` columns. `checkUndoConflictsAndDependencies` (`L506`) computes `computeRowStateHash(curRes.rows[0])` over live `47`-column `SELECT *`, guaranteeing hash mismatch on any pre-`016` record!
  2. **Hardcoded Column List & Missing `offer_sources` Reversal (`P1`):** `applyMutationReversal` (`L642-738`) hardcodes 45 `offers` column names for `UPDATE` and completely lacks an `offer_sources` branch (`L739-793`), silently failing to revert shared leaflet metadata updates.
  3. **Missing Consumer FK Guards in Conflict Check (`P1`):** `checkUndoConflictsAndDependencies` checks `saved_offers` (`L521`), yet ignores `shopping_list_items` and `issue_reports`.
  4. **Missing `offer_revision_snapshots` Write in `catalogPublicationService.ts` (`P1`):** Updates bump `source_revision` without archiving prior revision JSON into `offer_revision_snapshots`.
- **Safe Strategy:** Do **not** alter the existing `212` journal rows. Add `journal_schema_version` (`1` = `104`-col `offers`, `2` = `47`-col `offers`, `3` = target normalized schema) and upgrade `publicationJournalAndUndoService.ts` to project common non-deprecated columns when checking historical `post_state_hash` and restoring `pre_state` (including parent `offer_sources` reconstruction). Danube (`c95be056`) uses post-`016` schema and remains fully reversible.

---

## 12. Consumer Interface Assessment

- **Retaining `v_consumer_offers`:** Keeping `v_consumer_offers` as the Consumer read-model contract is strongly validated—Consumer App touches only `v_consumer_offers`, `supermarkets`, `categories`, `regions`, and `cities`, completely shielding UI code from normalized joins (`offer_sources`, `offer_display_images`, `product_images`, `brands`).
- **Required Immediate Fixes (`P0`/`P1`):**
  1. Restore true `loyalty_requirement`, `is_loyalty_required`, `bonus_wording`, `bonus_fulfillment`, `quantity_limit*`, `verified_non_member_price`, `commodity_tag`, `compound_group_id` projections and expose `retailer_checkout_multibuy_qty`.
  2. Fix `security_invoker` / view active-date security: currently `WITH (security_invoker = false)` (`015:30`) allows `anon` to read expired and upcoming published offers from `v_consumer_offers` bypassing `offers` RLS! Switch to `security_invoker = true` (with explicit historical preview separation or active-window predicate + RLS policy alignment) AND remove unused `page_area_share_pct`/`deal_score`/`deal_label`/`is_front_page`/`is_hero_offer` bloat in v2.
  3. Fix Consumer App bugs: `presentation.ts:406,895` (`'verified_exact'` -> `'verified_sku'`), `matching/retrieval.ts:114` (add `region_id` / `location_scope='region'`), `plan-revalidation.ts:164,198` (`is_published`/`is_expired` -> `publication_status`/`temporal_lifecycle_state`).
  4. User-owned tables (`saved_offers`, `watched_items`, `shopping_lists`, `shopping_list_items`, `issue_reports`, `app_events`): grant explicit DML (`INSERT`/`UPDATE`/`DELETE`) to `authenticated` (and restricted `INSERT` on `issue_reports`/`app_events` if needed), add missing `WITH CHECK` on `shopping_list_items`, and align `shopping_lists` with `household_collaboration_schema.sql` (`spaces`, `shared_lists`, `shared_needs`).

---

## 13. Market Intelligence Readiness

Can Wifran's target schema support commercial retailer/manufacturer pricing intelligence (price trends, cross-retailer price spreads, promo depth, promo frequency, regional variance, assortment share, brand visibility)?
- **Yes—with three mandatory safeguards:**
  1. **Never delete expired offers:** Keep `status = 'published'` rows after `offer_end_date` passes; compute `temporal_lifecycle_state = 'expired'` dynamically.
  2. **Separate lifecycle states (`status`):** Distinguish `'expired'` (valid campaign ended naturally) from `'withdrawn'` (operator/retailer pulled erroneous promo), `'superseded'` (edited/re-extracted via `offer_revision_snapshots`), and `'undone'`/`deleted` (publication rolled back).
  3. **Immutable Historical Snapshot Guarantee:** Editing `products` (e.g., merging or fixing a brand) or correcting `offer_sources` must NOT overwrite an offer's observed flyer text (`title_en`/`title_ar`), `offer_price`, `original_price`, or `offer_revision_snapshots`, and **dedicated OLAP/price-history summary tables should be deferred (`P3`)** until offer volume exceeds ~100k–1M rows (`offers` + `offer_sources` + `offer_revision_snapshots` suffices completely pre-launch).

---

## 14. Performance and Scalability Assessment

*(Architectural projections; no load tests executed against PROD per read-only rules.)*

| Scale Scenario | Offers Retained | Concurrent Consumers | Expected Bottleneck in Current Design | Recommended Mitigation (`Option A+`) |
|---|---|---|---|---|
| **Initial MVP** | 10,000 | 10–100 | Negligible (~15–30 MB heap); main cost is Consumer `search-and-filters` client scan batches (`48 × 6` rows) | Composite active index `(status, source_id)` + `(offer_start_date, offer_end_date, location_scope)` on `offer_sources` |
| **Early Growth** | 100,000 | 100–1,000 | Joining `offers` -> `offer_sources` + `products` + `product_images` + `offer_display_images` in `v_consumer_offers`; `OFFSET` pagination degrades | Replace `OFFSET` with keyset cursor (`(published_at, id)` / `(offer_price, id)`); GIN `pg_trgm` on `title_ar`, `title_en`, `products.name_*` |
| **Established** | 1,000,000 | 1,000–5,000 | Expired rows (`90%+` of `offers`) bloat active consumer view scans; `publication_journal_mutations` JSONB grows to ~2–5 GB; `app_events` explodes | **Partial active materialized/partitioned feed** (`v_active_consumer_offers` or partitioned `offers` / archive table); monthly range partitioning on `app_events` |
| **Large-Scale** | 10,000,000 | 5,000+ | Single-node OLTP + heavy BI aggregations contend; deep joins on unindexed analytical slices | Partition `offers`/`app_events` by date; dedicated read replica + summary analytics materialized views |

**Observed Pre-Launch Evidence Note:** Currently PROD `offers` heap is `57 KB` (`794 KB` total with 16+ indexes) and `publication_journal_mutations` is `262 KB` (`581 KB` total for 212 rows — ~2.7 KB/row due to full `pre_state`/`post_state` JSONB!). Under Option A+, removing `57` bloat cols (`016` already did) + normalizing parent `offer_sources` keeps average `offers` row payload smaller and slashes journal JSONB bloat by ~50%.

---

## 15. Alternative Architecture Comparison

| Criterion | **Option A: Focused Normalization** | **Option A+ (Recommended): Focused Normalization + Restored Semantics & Hardened Read Model** | **Option B: Comprehensive Redesign (`leaflets` + `source_docs` + `media_assets` + `offer_terms`)** | **Option C: Full Normalization + Separate Materialized Consumer/BI Stores** |
|---|---|---|---|---|
| **Data Integrity** | Good, but misses `units` FKs / `brands` / multi-scope / checkout qty | **High:** fixes all `P0` semantic & FK defects without new core sprawl | Very High | Very High |
| **Architectural Simplicity** | **Highest** | **High** (retains existing table names & PKs) | Medium-Low (10+ new tables/splits) | Low (cache sync complexity) |
| **Maintainability** | High | **Highest** (clean ownership + 1 view) | Medium | Low-Medium |
| **Performance (MVP -> 100k)** | High | **High** (1 extra FK join to `offer_sources`, <1 ms) | Medium (more joins) | Highest at 1M+ |
| **Storage Efficiency** | Medium | **High** (eliminates 8 dup cols/offer) | Highest (`media_assets` dedup) | Lowest (duplicated read tables) |
| **Product Identity Safety** | Medium (`brand_name` drift remains if `brands` unused) | **High** (`brands` + `brand_aliases` + `product_form`/`fat_content` + `canonical_product_key`) | High | High |
| **Migration Complexity** | Lowest | **Low-Medium** (phased SQL + backfill 30 Al Nokhba rows) | High (rewrites 46 FKs/journals) | Very High |
| **App Modification Effort** | Small | **Moderate** (`catalogPublicationService`, Undo, 3 Consumer bugs) | Heavy rewrite of both repos | Heavy + sync pipeline |
| **Historical Undo Compatibility** | Easy | **Preserved via v1/v2 projection adapter** | Very hard (breaks 212 historical rows) | Hard |
| **Regression Risk** | Lowest | **Low** (zero PK/table renames) | High | High |
| **Launch Readiness** | Blocks on `P0` Lurpak/015 bugs | **Optimal (launch-ready in days)** | Delays launch weeks | Delays launch months |
| **Long-Term Commercial Value** | Limited analytics separation | **Strong** (`offer_revision_snapshots` + `status` history + clean SKUs) | Strong | Strongest at >1M scale |

---

## 16. Recommended Target Architecture (Option A+)

See [WIFRAN-PROPOSED-TARGET-DATABASE-SCHEMA.md](file:///F:/Work/AI%20Projects/wifran-offers-extractor/WIFRAN-PROPOSED-TARGET-DATABASE-SCHEMA.md) for complete DDL blueprints, Mermaid ER diagrams, constraints, indexes, derived formulas, and `v_consumer_offers` view SQL.

**Summary of Target Choices:**
1. **Keep existing physical table names & PK types** (`supermarkets.id text`, `regions.id text`, `cities.id text`, `products.id bigint`, `offers.id uuid`) — PK type rewrites carry high regression risk for zero business gain before launch.
2. **Promote `offer_sources` to Authoritative Leaflet Edition Entity (`source_id NOT NULL`)**: retire `title`/`valid_from`/`valid_to`/`leaflet_id`/`storage_prefix`/`image_count`; replace duplicated `offers` defaults (`supermarket_id`, `offer_start_date`, `offer_end_date`, `location_scope`, `region_id`, `city_id`, `source_document_id`, `source_pdf_sha256`) with inheritance via `source_id` + nullable `override_*` exception columns + optional `offer_source_locations` for future multi-region leaflets.
3. **Restore & Separate Commercial Offer Semantics (`P0`)**: add `retailer_checkout_multibuy_qty`, `factory_bonus_paid_qty`, `factory_bonus_free_qty`, `bonus_wording`, `bonus_fulfillment`, `loyalty_requirement`, `loyalty_program_name`, `verified_non_member_price`, `quantity_limit_*`, `compound_group_id`, `commodity_tag`; fix `unit_price` calculation across Extractor & DB invariants.
4. **Strengthen Product Identity (`products` + `brands` + `brand_aliases`)**: populate `brands` & `brand_aliases`, enforce `canonical_product_key`, add `product_form`/`fat_content`/`category_attributes`, unify `approved_primary_image_id` as single primary-image authority, scope `product_aliases` uniqueness per `(product_id, normalized_key)`, and enforce `units(code)` FKs after normalizing `'l'`/`'L'`->`'liter'` and `'pcs'`->`'piece'`.
5. **Versioned Undo & Security Hardening**: add `journal_schema_version` + intersection-based conflict hashing in `publicationJournalAndUndoService.ts`; fix `v_consumer_offers` `security_invoker`, `exact_identity_status`, and Consumer `retrieval.ts` / `plan-revalidation.ts`; drop dangling `approve_product_alias_atomic` and fix user-table DML grants prior to user login launch.

---

## 17. Migration and Rollback Strategy

Zero live changes are proposed for immediate execution without Architect sign-off. Execution sequence when approved:
1. **Verified Backups:** Snapshot PROD (`swratbmclahjyekouned`) schema + full data dump + storage manifest; verify restore in isolated local Postgres/branch first.
2. **DEV Environment Sync (`gykrbpykjhpyrdrinkuk`):** Drop DEV's extra 4-arg `approve_product_alias_atomic` overload; align DEV test data.
3. **Phase 1 — Additive Schema & Semantic Fixes (Zero-Downtime Compatible):**
   - Add `retailer_checkout_multibuy_qty`, bonus/loyalty/limit/`compound_group_id`/`commodity_tag`, `override_*` cols on `offers`; add `product_form`/`fat_content`/`category_attributes` on `products`; add `brand_aliases` and `journal_schema_version`; add `uq_product_images_id_product`.
4. **Phase 2 — Verified Data Backfill & Conflict Remediation (Architect-Approved Rules):**
   - **Never guess arbitrarily or overwrite operator edits with lower-confidence OCR.**
   - Reconstruct & link `1` parent `offer_sources` row for the `30` historical Al Nokhba offers (`doc_982ef82677fe1d5d`, `Al Nokhba`, `2026-11-16`..`2026-11-30`, `national`) — requires operator sign-off on Al Nokhba `name_ar` & `NOKH` code.
   - Recompute `unit_price` for Danube `buy_n` offers (`Lurpak` `8c250edf`: `189.90` -> `63.30/kg`; `Puck` `983f2fb5`: `138.80` -> `46.27/kg`) and populate `retailer_checkout_multibuy_qty = 3` from verified Danube `staged-draft.json` (`canonical.reconciled_v3`), logging an explicit repair `publication_operations` row!
   - Normalize `'l'`/`'L'` -> `'liter'` and `'pcs'` -> `'piece'` on `products`/`offers`; populate `products.approved_primary_image_id` from the `44` approved primary `product_images` rows; seed `brands` (`Président` unified with alias `President`, `Al Bayt` unified with `AL BAYT`) and populate `canonical_product_key`.
   - Backfill `supermarket_regions` from verified branch coverage (not from `national` flyers).
5. **Phase 3 — Application & View Cutover:**
   - Update Extractor (`catalogPublicationService.ts`, `nonCatalogPublicationPolicy.ts`, `publicationJournalAndUndoService.ts`) and Consumer App (`presentation.ts`, `matching/retrieval.ts`, `plan-revalidation.ts`, `mapper.ts`) + deploy updated `v_consumer_offers`.
6. **Phase 4 — Tightening & Retirement (Post-Verification):**
   - Set `offers.source_id NOT NULL`; drop duplicated/obsolete columns (`offers.supermarket_id`, `offer_start_date`, `offer_end_date`, `location_scope`, `region_id`, `city_id`, `source_document_id`, `source_pdf_sha256`; `offer_sources.title`/`valid_*`/`leaflet_id`/`storage_prefix`/`image_count`; `products.default_image_url`/`default_pack_*`/`is_normalized`/`item_name_complete`); drop dangling functions & dead Extractor mappers (`importTrackingService.ts`, `productAliasStagingService.ts`).
7. **Rollback Plan:** Each phase uses transactional DDL (`lock_timeout = '5s'`), preserves old columns during Phase 1–3 compatibility windows, and keeps full pre-cutover `pg_dump` backups + reversible view definitions (`015_rollback` pattern).

---

## 18. Required Acceptance Tests

All verification suites run **100% offline or against isolated Postgres / DEV clones with ZERO paid Gemini API calls**:
- **Data Migration Verification:** Verify `14` supermarkets, `51` products, `54` offers, `44` `product_images`, `6` `offer_display_images` preserved with identical PKs; `0` orphaned FKs (`offers.source_id IS NOT NULL` `54/54`); Lurpak `unit_price = 63.30`, Puck `unit_price = 46.27`; `0` unit codes outside `units.code`; `approved_primary_image_id` populated for all `product_images` owners; no private `offer-images` or signed URLs in `v_consumer_offers`.
- **Extractor Pipeline Verification:** Re-run offline fixtures for Danube (`batch-2026-11-25T01-24-48-01b933` — `24` offers, Lurpak `3×100g`, Kraft `2×480g`, Puck `3×108g`, Président `450g`/`870g`, Frico/President assorted), Al Nokhba (`batch-2026-11-16`), Lulu (`Hide & Seek 6×90g = 540g`, `Kraft 5+1`, `Puck 3+1`, `per_kg` produce), and Prime (`compound_group_id`); test multi-batch partial page publication, offer-specific date/city exceptions overriding `offer_sources`, `product_aliases` cross-product duplicate allowance, `publication_operations` idempotency, and **historical Undo simulation against copies of `49166ea5`, `f5f9cf97`, and `c95be056`**.
- **Consumer App Verification:** Verify `v_consumer_offers` queries in Riyadh & Jeddah (`national` + `WEST` region + city), active vs expired preview isolation (`security_invoker`), `exact_identity_status = 'verified_sku'` rendering verified SKU badges, `Lurpak` displaying `6.33 SAR/pc` (`63.30 SAR/kg`) + `Buy 3`, `Kraft 5+1` displaying bonus wording, loyalty badge rendering, `matching/retrieval.ts` finding Danube `WEST` offers in Jeddah, `plan-revalidation.ts` detecting expired/withdrawn offers, and RLS tests blocking cross-user writes / anon private reads.

---

## 19. Estimated Implementation Effort and Risk

| Phase | Effort Estimate (Engineering Days) | Primary Risks & Mitigations |
|---|---:|---|
| **Phase 1: Additive Schema + Semantic Columns + Security/View Fixes** | 1.5–2 days | Low risk (additive DDL); test `v_consumer_offers` column compatibility with Consumer `mapper.ts` |
| **Phase 2: Live Data Backfill + Danube `unit_price` Repair + Al Nokhba Parent Source** | 1–1.5 days | Medium risk (data cleanup); run dry-run reconciliation script on cloned PROD dump before PROD apply |
| **Phase 3: Extractor & Consumer Code Updates + Versioned Undo Adapter** | 3–4 days | Medium risk (`catalogPublicationService.ts`, `publicationJournalAndUndoService.ts`, Consumer `presentation`/`retrieval`/`plan-revalidation`); full Vitest + isolated Postgres suite |
| **Phase 4: Obsolete Column/Code Retirement + Storage GC** | 1–1.5 days | Low-Medium risk once compatibility window confirms zero readers on dropped columns |
| **Total (Option A+)** | **~6.5–9 engineering days** | Far lower risk/cost than Option B rewrite (~3–4 weeks) |

---

## 20. Outstanding Questions Requiring Architect Decisions

1. **Consumer `exact_identity_status` Vocabulary:** Standardize on `'verified_sku'` (DB `015` + Extractor `catalogPublicationService.ts`) by updating Consumer `presentation.ts:406,895`, OR emit `'verified_exact'` from `v_consumer_offers`? *(Recommended: update Consumer to `'verified_sku'`.)*
2. **Al Nokhba Markets (`e42b923f-...`):** Provide verified Arabic name (`name_ar`) and 4-char code (e.g. `NOKH`) + confirm whether DEV (`13` supermarkets) should sync Al Nokhba's UUID from PROD.
3. **Consumer Account Tables Timing:** Grant `authenticated` DML on `saved_offers`, `watched_items`, `shopping_lists`, `shopping_list_items` now, OR supersede `shopping_lists`/`shopping_list_items` with Consumer's `household_collaboration_schema.sql` (`spaces`, `shared_lists`, `shared_needs`) before any user data is created?
4. **Multi-Region / Multi-City Leaflets (`offer_source_locations`):** Include optional junction table now in Phase 1 vs defer until the first multi-region (non-national) retailer flyer arrives?
5. **`media_assets` Table:** Defer physical storage normalization to Phase 2 (`P2`), OR implement pre-launch? *(Recommended: defer physical split; fix `approved_primary_image_id` + orphan cleanup in Phase 1/2.)*
6. **Legacy Pre-`016` Operations (`49166ea5`, `f5f9cf97`) Undo Policy:** Keep version-projected soft-compatibility Undo in code vs formally marking pre-consolidation operations immutable baseline? *(Recommended: version-projected adapter + Architect sign-off on baseline lock.)*
7. **Unlinked PROD Storage Objects (`182` unjournaled in `offer-images`, `2` in `product-images`, `12` in `tmp`):** Authorize read-verify + safe cleanup of orphaned objects?

---

## 28. Final Architectural Recommendation & Prioritized Findings

### Prioritized Defect & Improvement Register
- **P0 (Confirmed Critical Integrity / Security Defects — Fix Before Launch):**
  1. Add `retailer_checkout_multibuy_qty`, bonus/loyalty/limit/compound columns to `offers`, fix `resolvePerUnitPricing` (`nonCatalogPublicationPolicy.ts:656`), repair Danube Lurpak (`189.90` -> `63.30/kg`) & Puck (`138.80` -> `46.27/kg`), and stop `v_consumer_offers` `015` hardcoded falsifications.
  2. Wire `products.approved_primary_image_id` as sole primary-image pointer (`0/51` currently!), add `(id, product_id)` integrity, and stop writing `products.default_image_url`.
  3. Upgrade `publicationJournalAndUndoService.ts` with `journal_schema_version` + common-column hash projection + `offer_sources` reversal so historical Undo never breaks.
  4. Fix `v_consumer_offers` `security_invoker` / date leakage (`anon` reading upcoming/expired offers), fix `exact_identity_status` mismatch (`presentation.ts`), `retrieval.ts` missing `region` scope, and `plan-revalidation.ts` non-existent fields.
  5. Backfill `offer_sources` parent for Al Nokhba (`30` offers) and make `offers.source_id NOT NULL`.
- **P1 (Important Pre-Launch Normalization & Governance):**
  6. Move 8 leaflet-inherited attributes (`supermarket_id`, dates, default geography, `source_document_id`, `source_pdf_sha256`) to authoritative `offer_sources` with nullable `offers.override_*` exceptions.
  7. Populate `brands`, add `brand_aliases` (fixing `Président`/`President` & `Al Bayt`/`AL BAYT`), populate `products.canonical_product_key`, add `product_form` & `fat_content`, and normalize `'l'`/`'L'`/`'pcs'` to `units(code)` FKs.
  8. Scope `product_aliases` uniqueness per `(product_id, normalize_alias_key(alias_text))`; add `categories` cycle check; fix `offer_status_history` & `get_offer_revision_history_summary` RLS/grants; drop dangling `approve_product_alias_atomic`; wire `offer_revision_snapshots` in `catalogPublicationService.ts`; fix Al Nokhba `name_ar` & `supermarket_regions` coverage; fix `audit_logs.entity_id` to `text`; fix user-table DML grants.
- **P2 (Valuable Deferrable Improvements):**
  10. Retire 14 obsolete `001`/`004`/`005` columns & dead Extractor modules (`importTracking*`, `productAliasStagingService`, legacy `offerSync*`); clean orphaned storage objects (`182` + `2` + `12`); extract unified `media_assets`.
- **P3 (Optional Future Optimizations):**
  11. Monthly partitioning on `app_events` / `offers` (>100k–1M rows), dedicated read replica & BI price-observation materialized views, keyset pagination.

### Concise Answers to Architect's 12 Questions
1. **How significant are current architectural inefficiencies?** Moderate-to-high operationally (`P0` bugs on `unit_price`, `015` view hardcoding, primary image pointer, Undo hashing, and Consumer query mismatches), though the core entity boundary is salvageable without rewriting the database.
2. **Confirmed functional or data-integrity defects:** Missing `retailer_checkout_multibuy_qty` causing 3× unit-price inflation on Lurpak & Puck in PROD; `015` hardcoding loyalty/bonus/limits to false/null; `approved_primary_image_id` `0/51` vs `default_image_url` `40/51`; `'l'`/`'L'`/`'pcs'` outside `units`; Al Nokhba `name_ar` placeholder & missing `source_id`; pre-`016` Undo `post_state_hash` mismatch; Consumer `verified_exact` vs `verified_sku`, missing regional retrieval, and `plan-revalidation` invalid fields; `v_consumer_offers` RLS bypass; dangling `approve_product_alias_atomic`.
3. **Primarily maintainability concerns:** Redundant columns in `offer_sources`/`products`/`offers`, unpopulated `brands`/`canonical_product_key`, hardcoded 45-col Undo SQL, dead `importTracking`/`aliasStaging` code paths, unused DTO projection columns.
4. **Redundant fields that should genuinely be eliminated:** `offers`'s 8 leaflet-level duplicates (`supermarket_id`, dates, default scope, `source_document_id`, `source_pdf_sha256` -> replaced by `source_id` + nullable `override_*`); `offer_sources.title`, `valid_from`, `valid_to`, `leaflet_id`, `storage_prefix`, `image_count`; `products.default_image_url`, `default_pack_size_*`, `default_unit_type`, `is_normalized`, `item_name_complete`; `offers.total_content_unit`, `source_reference`.
5. **Apparent redundancies that are intentional and MUST be preserved:** `offers.title_ar`, `title_en`, `brand_candidate_text`, `each_size_value`, `inner_pack_count`, `known_options` (needed for non-catalog/assorted offers and immutable historical flyer text); `publication_journal_mutations` JSON snapshots; `legacy_id_crosswalk`.
6. **Essential before launch:** All **P0** items + key **P1** items (canonical units/brands/keys, `offer_sources` parent inheritance, `product_aliases` per-product uniqueness, Consumer & RLS security fixes).
7. **Should be deferred:** Splitting `offer_sources` into `leaflets` + `source_documents`, introducing `media_assets` table (`P2`), BI warehouse/partitioning (`P3`). *(Challenging initial assumption: splitting `offer_sources` adds extra joins for <1% edge cases pre-launch; normalizing `source_id` + `edition_revision` on `offer_sources` gives 95% of the benefit at 20% of the risk.)*
8. **Retain & normalize vs redesign:** **Retain core tables/PKs and apply Option A+ focused normalization.**
9. **Application modification scope:** Targeted edits across ~8 Extractor files (`catalogPublicationService`, `nonCatalogPublicationPolicy`, `publicationJournalAndUndoService`, `stagedLeafletDraftService`, `productIdentityPolicy`, cleanup of dead files) and ~4 Consumer files (`presentation`, `matching/retrieval`, `plan-revalidation`, `mapper`).
10. **Can production data & historical Undo be safely preserved?** **Yes — 100%** (all `14` supermarkets, `51` products, `54` offers including all `24` Danube records preserved; historical `212` journal rows preserved untouched via version-aware Undo adapter).
11. **Main implementation risks:** Breaking `v_consumer_offers` column contracts during `offers`/`offer_sources` cutover, failing to handle pre-`016` vs post-`016` journal shapes, and overwriting operator-verified data during backfill.
12. **Simplest long-term architecture:** **Option A+:** Single-owner write tables (`supermarkets` -> `offer_sources` -> `offers` + nullable exceptions; `brands`/`categories`/`units` -> `products` -> `product_images`; `publication_*`), strict separation of manufacturer vs checkout vs bonus quantities, and a security-invoker `v_consumer_offers` view insulating Consumer App.

---

## 29. Completion & Read-Only Compliance Confirmation

- **Zero** live database mutations (`SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY` used for all DB queries; live PROD counts remain verified at `14` supermarkets / `51` products / `54` offers).
- **Zero** database migrations created or executed.
- **Zero** storage bucket mutations.
- **Zero** paid Gemini API calls executed.
- **Zero** modifications to existing application source code, extraction artifacts, publication journals, or uncommitted Git state (`git status --short` unchanged outside the 3 new audit deliverables).
- **Disclosed Audit Limitations:** `002_migrate_identifiers_to_codes.sql` text in `wifran_docs` was not executed in `_applied_migrations`; scale projections in §14 are architectural estimates rather than live PROD load benchmarks; consumer auth-table DML paths (`saved_offers`, `shopping_lists`, etc.) are currently unexercised in live UI (`0` rows) and audited via schema, RLS, grants, and `household_collaboration_schema.sql`.

**Stopped cleanly after delivering the 3 architectural audit deliverables. Awaiting explicit Architect approval before any implementation or migration.**
