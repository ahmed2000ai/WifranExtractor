# WIFRAN — FINAL DATABASE PREPARATION REPORT (CLEAN PRE-LAUNCH START)

> [!IMPORTANT]
> **Environment & Authorization Summary:**
> - **Authorized Target Executed:** `DEV: gykrbpykjhpyrdrinkuk` (controlled disposable commercial-data reset + accepted Migration `019`).
> - **`PROD: swratbmclahjyekouned` Strictly Untouched:** Zero database, storage, configuration, or journal mutations.
> - **Restrictions Respected:** Zero new Gemini API calls, zero re-extraction, zero edits to B1 Prompt R2 or extraction schemas/models/routing/budgets, zero Next.js upgrades, zero unauthorized Git commits/pushes.
> - **Credentials Redacted:** Zero passwords, secrets, or service-role keys are included.

---

## 1. Pre-Reset Backup, Storage Assets & Isolated Restoration Parity (§3)

### 1.1 Fresh Pre-Reset DEV Logical Backup & Commercial/Journal Archive
Captured prior to any DEV modification in `C:/Users/AHMED/.gemini/antigravity/brain/cfec5307-3439-47c3-a988-5cc35f2a48d1/scratch/dev-prereset-backup-2026-11-26/`:

| Artifact | Purpose | Bytes | SHA-256 |
|---|---|---:|---|
| `dev_prereset_public.dump` | Custom-format `pg_dump` `18.3` (`public`) | 266114 | `d31ba077197a4a6146b1a0b5afa42ddf820323b35ce3498423499a1713b34c52` |
| `dev_prereset_public_plain.sql` | Plain SQL `pg_dump` `18.3` (`public`) | 329545 | `3e601a6a0a6eba5a3fec4623a85721d210a30e99035fc2e72265d3e139b0d6d2` |
| `dev_prereset_auth_storage.dump` | Custom-format `pg_dump` (`auth` + `storage`) | 255196 | `00bf782ef159a1eb564454174d60720a6b190a294acd7e8c253e26d775f97581` |
| `dev_prereset_roles.sql` | Role definitions (`--no-role-passwords`) | 5900 | `e787533000adc4c4d49be2fd1e8dc70d98b765e35846b44445d5c298ca16409d` |
| `dev_prereset_commercial_and_journal_archive.json` | JSON archive of `offers`, `products`, `brands`, `brand_aliases`, `publication_operations`, `publication_journal_mutations`, `migration_applied_repairs` | 199480 | `843793f5f645cf5a766b56b84eb15243c8e3fdd156b1d464ef344f90eecb7002` |
| `dev_prereset_storage_inventory.json` | Storage bucket & object manifest | 2078 | `0a67978031c3a75fba0a3e4b79d2fd3c1b5dcc74a84296fa41746b3c367ca583` |

### 1.2 Isolated Restoration & Reset + `019` Rehearsal
- Restored `dev_prereset_auth_storage.dump` and `dev_prereset_public.dump` into isolated local PostgreSQL `18.3` database `wifran_dev_prereset` (`127.0.0.1:55432`) with `--exit-on-error` (`0` errors).
- Rehearsed the exact dependency-aware non-cascading reset + [`019_wifran_post_cutover_retirement_verification.sql`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/project-knowledge/wifran_docs/019_wifran_post_cutover_retirement_verification.sql) (`77ms`) before touching live `DEV`, verifying `option_a_plus_retired_019`, `offers` (`48` cols), `offer_sources` (`18` cols), `products` (`32` cols), `v_consumer_offers` (`110` cols), mandatory `NOT NULL` constraints, and `anon` read/deny RLS checks.

### 1.3 DEV Storage Objects & Local Publication Markers
- **DEV Storage Assets (`4` buckets retained untouched):** `offer-images` contains 2 small test WebP assets (`offers/sha256/c3/c364c5d6d8cca3119d67b2ace75aa4aca3e593a86825ebf4b52a48e9b080437f.webp` `84` bytes and `products/sha256/8f/8f73b17c3bc9526a20459647800db40691143fd91e22663de631d29a9f46c79a.webp` `88` bytes, both `updated_at: 2026-11-15T13:30`). Because they have `referencedInArchivedJournalOrOffers: false` and no direct journal link, **both were retained in Storage and reported separately** (while binary backups exist in scratch).
- **Local Publication Markers (Original PROD Artifacts Preserved Untouched):**
  - `Extracts/batches/batch-2026-11-25T01-24-48-01b933` (`danube-74803991-jeddah.pdf`): `batch-manifest.json` carries `leaflets[0].publicationStatus = "published"` and `staged-draft.json` carries `publishOperationId`.
  - `Extracts/batches/batch-2026-11-16T08-39-30-dacbb8`: `batch-manifest.json` carries `status = "partially_published"` and PROD ref (`publishOperationId`).
  - `workspaces_uat/batches/` already contains `batch_003_chunks` and `batch_003_resume`.
  - Originals remain completely untouched; future DEV acceptance testing should copy batches into `workspaces_uat/batches/` with `publicationStatus = "not_published"` and `publishOperationId` cleared.

---

## 2. Controlled DEV Reset, Migration `019` Execution & Final Schema Export (§3, §4)

### 2.1 Dependency-Aware Non-Cascading Reset (Executed on Live `DEV: gykrbpykjhpyrdrinkuk`)
Executed in strict leaf-to-parent order inside an explicit PostgreSQL transaction (`BEGIN ... COMMIT`, zero `CASCADE` wipes):

| Order | Statement | Rows Affected |
|---:|---|---:|
| 1 | `UPDATE public.products SET approved_primary_image_id = NULL WHERE approved_primary_image_id IS NOT NULL` | 0 |
| 2–7 | `DELETE FROM shopping_list_items / saved_offers / issue_reports / offer_status_history / offer_revision_snapshots / offer_display_images` | 0 |
| 8 | `DELETE FROM public.offers` | 4 |
| 9–12 | `DELETE FROM offer_sources / product_images / product_aliases / watched_items` | 0 |
| 13 | `DELETE FROM public.products` | 9 |
| 14 | `DELETE FROM public.brand_aliases` | 2 |
| 15 | `DELETE FROM public.brands` | 2 |
| 16–17 | `DELETE FROM publication_duplicate_skips / publication_storage_operations` | 0 |
| 18 | `DELETE FROM public.publication_journal_mutations` | 22 |
| 19 | `DELETE FROM public.publication_operations` | 12 |
| 20 | `DELETE FROM public.migration_applied_repairs` | 20 |

**Retained Master & Structural Records (`100%` Preserved):**
- `supermarkets`: `13` | `supermarket_regions`: `12` | `regions`: `5` | `cities`: `25` | `categories`: `13` | `units`: `12` | `legacy_id_crosswalk` (`city`/`region` ID crosswalks): `38` | `_applied_migrations`: `18 -> 19`.

### 2.2 Migration `019` Execution & Before/After Schema Counts
- Verified [`019_wifran_post_cutover_retirement_verification.sql`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/project-knowledge/wifran_docs/019_wifran_post_cutover_retirement_verification.sql) SHA-256: `b91b69651022010f4d3e628d0c2b61ea5b194a5c89e53998cc20520177c273b0`.
- Applied to `DEV` in `455ms` at `2026-11-26T07:46:40.614Z` and recorded in `public._applied_migrations` (total applied migrations: `19`).

| Table / View / Metric | Pre-`019` (`017..018`) | Post-`019` Final `DEV` | Verified Change |
|---|---:|---:|---|
| `public.offers` columns | 56 | **48** | **-8 retired** (`supermarket_id`, `city_id`, `region_id`, `location_scope`, `offer_start_date`, `offer_end_date`, `source_document_id`, `source_pdf_sha256`); `source_id` is now `NOT NULL` |
| `public.offer_sources` columns | 24 | **18** | **-6 retired** (`title`, `valid_from`, `valid_to`, `leaflet_id`, `storage_prefix`, `image_count`); `supermarket_id` is now `NOT NULL` |
| `public.products` columns | 33 | **32** | **-1 retired** (`default_image_url`) |
| `public.v_consumer_offers` columns | 110 | **110** | Contract preserved (`0` rows after clean reset) |
| Schema Readiness (`check_wifran_schema_readiness()`) | `option_a_plus_017_018` | **`option_a_plus_retired_019`** | `has_phase4_retired_legacy_duplicates: true`, `has_offers_source_document_col: false`, `has_parent_offer_sources: true`, `has_authoritative_pricing_fn_and_trigger: true` |
| Public Functions / Constraints / Indexes / RLS Policies | — | `53` / `371` / `107` / `44` | Verified on `DEV` post-`019` |
| Security (`anon` & `authenticated`) | — | `v_consumer_offers` readable (`0` rows); all 6 internal/base tables `denied` | Service-role access preserved server-side |

- **Final Exported DEV Schema (`pg_dump --schema-only --schema=public --no-owner`):**
  [`dev_post_019_public_schema.sql`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/project-knowledge/wifran_docs/dev_post_019_public_schema.sql) (`173344` bytes, SHA-256 `535c7177ac784b5d3ec5c82a594d0f269bb1c23fbb2e1a389b91c487c05c6d10`).

---

## 3. Extractor Post-`019` Compatibility Fix Discovered During Testing

Running `catalogMatching.test.ts` Part 4 against live post-`019` `DEV` revealed that two product candidate retrieval services still hardcoded `default_image_url` in PostgREST `.select()` lists (causing PostgreSQL `column products.default_image_url does not exist` errors after `019`):
1. Fixed [`brandGroupingService.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/brandGroupingService.ts) (removed `default_image_url` from all `7` `.select()` queries; `enrichCandidatesWithProductImages()` already populates approved primary `product_images` URLs).
2. Fixed [`twoStageCandidateRetrievalService.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/twoStageCandidateRetrievalService.ts#L59-L60) (`PRODUCT_COLUMNS` updated to omit `default_image_url`).
3. **Remaining Legacy Pre-V3 Note:** [`productCatalogResolutionService.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/productCatalogResolutionService.ts#L110-L138) (`analyzePublishedOffersForCatalogResolution`) still queries `offers.supermarket_id` via PostgREST `.from('offers')`; that legacy pre-V3 helper is unused by the Batch Extraction V3 workflow, and is flagged here rather than refactored out of scope.

---

## 4. Final Focused Redundancy Review (§5)

Inspected against [`dev_post_019_public_schema.sql`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/project-knowledge/wifran_docs/dev_post_019_public_schema.sql), Extractor `src/`, and Consumer App `src/`:

| Field | Table | Classification | Schema & App Evidence | Recommendation |
|---|---|---|---|---|
| `unit_price`, `unit_price_unit` | `offers` | **(4) Controlled derived value / cache** | Written exclusively by PostgreSQL trigger `trg_recalculate_offer_pricing` -> `compute_authoritative_offer_unit_pricing()` (`11`/`13` SQL hits), read by `v_consumer_offers` and `prePublicationDuplicateReconciler.ts`. | **Retain** |
| `total_content_value`, `total_content_unit`, `each_size_value`, `each_size_unit`, `inner_pack_count`, `sale_unit_type` | `offers` | **(1) Essential commercial fact & (3) Necessary for non-catalog offers** | Direct inputs to `compute_authoritative_offer_unit_pricing()`, `v_consumer_offers`, `offerCommercialCalculator.ts`, and Consumer `mapper.ts`. Essential for `product_id IS NULL` non-catalog offers and offer-level pack/loose semantics (`trg_propagate_product_packaging_to_offers` syncs catalog defaults safely). | **Retain** |
| `brand_id`, `category_id` | `offers` | **(1) Essential commercial fact & (3) Necessary for non-catalog offers** | `v_consumer_offers` resolves `COALESCE(o.brand_id, o.p_brand_id)` and `COALESCE(o.category_id, o.p_category_id)`. Non-catalog offers (`product_id IS NULL`) depend directly on `offers.brand_id` / `category_id`. | **Retain** |
| `default_pack_size_value`, `default_pack_size_unit` | `products` | **(5) Obsolete compatibility field** | `0` constraints, `0` triggers, `0` views (`v_consumer_offers` does not read them), `0` Consumer App refs. Only legacy fallbacks in `productAliasStagingService.ts`, `productIdentityCompatibilityValidator.ts`, legacy `productMatchingService.ts` (`L156-157`), and `publicationJournalAndUndoService.ts` column allowlist. Superseded by `each_size_value` / `each_size_unit` / `inner_pack_count`. | **Propose retirement in optional Migration `020`** (do not apply without review) |
| `default_unit_type` | `products` | **(5) Obsolete compatibility field** | `0` constraints/triggers/views (`fk_categories_default_unit_type` is on `categories`, not `products`), `0` Consumer App refs, only listed in `publicationJournalAndUndoService.ts` allowlist. Superseded by `products.sale_unit_type` & `products.each_size_unit`. | **Propose retirement in optional Migration `020`** |
| `brand_name` | `products` | **(6) Competing text denormalization (active pre-refactor reader cache)** | Read in `13` Extractor files (`brandGroupingService`, `publishedOfferRepairService`, `catalogPublicationService`, `twoStageCandidateRetrievalService`, `offerSyncService`, etc.) and queried directly by live DEV regression tests; `v_consumer_offers` uses `p.brand_name` as fallback. | **Defer retirement** until Extractor matching/lookup services read strictly via `brand_id` + `brands` join |

**Proposed Future Migration `020` (Optional, Low-Risk Cleanup Only — NOT Applied):**
If approved after launch or UAT, one small migration (`020_retire_legacy_product_default_pack_columns.sql`) can safely `ALTER TABLE public.products DROP COLUMN IF EXISTS default_pack_size_value, DROP COLUMN IF EXISTS default_pack_size_unit, DROP COLUMN IF EXISTS default_unit_type;` after removing those 3 fallback lines in `productMatchingService.ts`, `productAliasStagingService.ts`, and `productIdentityCompatibilityValidator.ts`.

---

## 5. Verification of the 9 New Optional Offer Fields (§6)

Tested end-to-end against isolated post-`019` PostgreSQL `18.3` (`wifran_dev_prereset`) using [`CatalogPublicationService.publishApprovedCatalogBatch`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/catalogPublicationService.ts) + `v_consumer_offers` + Consumer [`mapConsumerOfferRow`](file:///F:/Work/AI%20Projects/Wifran/consumer-app/src/lib/consumer-offers/mapper.ts):

1. **All 9 Optional Fields `NULL` (Offer `1 Baseline All 9 Null Item`):** Published cleanly into post-`019` `offers` (`unit_price = 20.0000 / kg`, `effective_price_per_retail_unit = 10.0000`, `comparison_unit_price = 2.0000 / 100g`), inheriting `2026-11-20..2026-11-30` & `'national'` from `offer_sources`.
2. **Checkout Multibuy & Factory Bonus Fields:**
   - `retailer_checkout_multibuy_qty = 3` (`2 Multibuy Biscuits 3x500g`, `10.00 SAR`): DB trigger computed `unit_price = 6.6667 / kg`; `v_consumer_offers` computed `effective_price_per_retail_unit = 3.3333` & `comparison_unit_price = 0.6667 / 100g`; Consumer DTO mapped `retailer_checkout_multibuy_qty = 3`.
   - `factory_bonus_paid_qty = 2`, `factory_bonus_free_qty = 1`: Stored cleanly and mapped to Consumer DTO `bonus_wording = "2+1 Free"`, `bonus_fulfillment = "factory_packaged_bonus"`. *(Note: `compute_authoritative_offer_unit_pricing()` computes unit price from `total_content_value` / `inner_pack_count`, so Extractor must fold the total physical paid+free weight into `total_content_value` / `inner_pack_count` rather than expecting DB triggers to multiply by `paid+free`.)*
3. **Offer-Level Override Fields (`override_start_date`, `override_end_date`, `override_location_scope`, `override_region_id`, `override_city_id`):**
   - When `isOfferLevelOverride: true` (or an `override*` property) is set on the offer, `CatalogPublicationService` persists all applicable `override_*` columns and `v_consumer_offers` resolved `valid_from = 2026-11-22`, `valid_to = 2026-11-26`, `location_scope = 'city'`, `region_id`, `city_id`.
   - **UI Gap:** No renderer UI form (`src/renderer/`) exposes manual controls for offer-level `override_*` fields; without `isOfferLevelOverride`/`override*`, differing dates/scope trigger `PARENT_LEAFLET_METADATA_CONFLICT`.
4. **Confirmed Implementation Gap — `original_price_basis`:**
   - Column `offers.original_price_basis` exists in post-`019` DDL, **is NOT written by `CatalogPublicationService`** (`L2857-2912`), **is NOT projected in `public.v_consumer_offers`**, and always evaluates to `null` / `'unknown'` in Consumer `mapper.ts`. Left optional (`NULL`-safe) with zero impact on MVP price-cut offers.

---

## 6. Post-Final-Edit Build & Regression Verification (§8)

| Workspace | Command / Scope | Result | Notes |
|---|---|---|---|
| **Extractor** | `npm run build` (`tsc --noEmit` node + web + `electron-vite build`) | **PASS** | `out/main/index.js` SHA-256 `4a7a5c703dcd4bb14d514d21533dca150403ca93ad157e5e3276e5932ad8813e` |
| **Extractor** | 11 DB, Isolation & Matching Vitest suites (`--maxWorkers=1`, `143.15s`) | **11/11 files, 114/114 PASS** | Includes updated [`environmentIsolation.test.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/__tests__/environmentIsolation.test.ts) (verifying `product_alias_proposals` & `product_alias_audit_log` retired + `check_wifran_schema_readiness()` `option_a_plus_retired_019` on live `DEV`) and [`catalogMatching.test.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/batch/__tests__/catalogMatching.test.ts) (`58/58` incl. Part 4 live 400-product `DEV` retrieval) |
| **Extractor** | 3 Batch UAT Vitest suites (`--maxWorkers=1`, `8.75s`) | **3/3 files, 20/20 PASS** | `uatUnblock005j.test.ts` (6), `uatBug002UnbrandedAndBlanketSafety.test.ts` (11), `uatBug003Step4MatchingEligibility.test.ts` (3) |
| **Live `DEV` Post-Test Cleanliness** | Row count & readiness check after tests | **PASS (`0` test rows left)** | `offers: 0`, `products: 0`, `brands: 0`, `supermarkets: 13`, `categories: 13`, `units: 12`, `legacy_id_crosswalk: 38`, `schema_era: option_a_plus_retired_019` |
| **Consumer App** | `npm run typecheck`, `npm run build`, `npm run test:option-a-plus`, `node scripts/launch-dev-uat.mjs --smoke` | **ALL PASS** | `26/26` Next.js routes built; Option A+ tests **8/8 PASS**; live `DEV` `v_consumer_offers` anon smoke: `READ_OK_EMPTY` (`httpStatus: 200`, `totalVisibleRows: 0`, host `gykrbpykjhpyrdrinkuk.supabase.co`) |

*(Note: Next.js `16.4.4` printed its standard security upgrade advisory during `npm run build`; Next.js was NOT upgraded per §9. Ask operator separately if `next upgrade --agent=security` should be run later.)*

---

## 7. Instructions for Starting Extractor Against Clean Post-`019` DEV & Manual Acceptance Plan (§7, §8)

### 7.1 Starting Wifran Extractor Exclusively Against `DEV` (`gykrbpykjhpyrdrinkuk`)
1. **Offline-AI UAT Harness (Mocked `$0.00` AI + Live `DEV` DB/Storage):**
   ```powershell
   Set-Location "F:\Work\AI Projects\wifran-offers-extractor"
   npm run dev:uat-harness
   ```
   Confirm header badge `⚠️ Database: DEVELOPMENT — TEST ONLY` (`gykrbpykjhpyrdrinkuk`). Production credentials are stripped in memory.
2. **Future Small Genuine Gemini Extraction Test Exclusively Against `DEV` (Do NOT run without owner go-ahead):**
   - Why existing harness blocks live Gemini: [`launchDevUatHarness.js`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/scripts/launchDevUatHarness.js) sets `WIFRAN_OFFLINE_UAT=1`, which routes `geminiClient.ts` to offline mocks.
   - How to run a tiny 1–2 page live Gemini test safely on `DEV` ONLY: run in a shell with PROD Supabase keys unset, `WIFRAN_DEV_UAT_HARNESS=1` set (keep `DEV_SUPABASE_*` intact so UI & Step 4 preflight/publish stay locked to `gykrbpykjhpyrdrinkuk`), and **without** `WIFRAN_OFFLINE_UAT=1` (allowing real Gemini API calls while `configStatus.ts`, `ImportPage.tsx`, and `databaseEnvironmentResolver.ts` keep all DB/Storage writes strictly inside `DEV`). Wait for explicit architect authorization before executing paid extraction tests.
3. **Read-Only Consumer Smoke Verification:** `Set-Location "F:\Work\AI Projects\Wifran\consumer-app"; node scripts/launch-dev-uat.mjs --smoke` (or `--port 3000` to view published DEV offers).

### 7.2 Short Manual Extractor Acceptance Test Plan (Clean `DEV` Schema `019`)

| # | Test Scenario | Artifacts / Setup | Expected Verification Outcome on Clean `DEV` |
|---:|---|---|---|
| 1 | **Disposable Artifact Copy & Marker Reset** | Copy Danube (`batch-2026-11-25T01-24-48-01b933`) and another retailer batch (e.g., Panda/Al Nokhba `batch-2026-11-21T23-57-41-3492ce`) into `workspaces_uat/batches/`; reset copy `publicationStatus = "not_published"` & remove `publishOperationId` | Originals in `Extracts/batches/` untouched; copied batches load cleanly in UI Step 1–4 with DEV badge |
| 2 | **Parent Leaflet Creation & Reuse** | Publish subset A (e.g., 12 offers) from Danube copy; reopen batch & publish subset B (remaining offers) | Subset A creates 1 `offer_sources` row (`supermarket_id NOT NULL`); Subset B reuses the same `offer_sources.id` without duplicating parent leaflet |
| 3 | **Multiple Leaflets & Retailers** | Publish 2nd retailer batch alongside Danube in DEV | Distinct `offer_sources` and `supermarkets` links preserved; no cross-retailer leakage |
| 4 | **Product Matching, Reconciliation & Packaging** | Include exact/variant match, new provisional SKU, non-catalog offer, manufacturer pack, and `retailer_checkout_multibuy_qty` | Candidate retrieval queries succeed post-`019`; `compute_authoritative_offer_unit_pricing` computes `unit_price` & Consumer denominators (`v_consumer_offers`) accurately |
| 5 | **Optional Quantities & Product-Only Images** | Verify 9 optional fields (`NULL` baseline vs multibuy/bonus) + approved product-only image (`products.approved_primary_image_id` without `default_image_url`) | Offer publishes cleanly with `default_image_url` absent; `v_consumer_offers` resolves approved primary image & denominators |
| 6 | **Duplicate Prevention, Selective Publish & Deferred Retention** | Run preflight twice; publish only selected Ready items leaving Deferred items unchecked | Re-running preflight flags already-published keys; unchecked Deferred offers remain in local batch without `offer_sources` blocking |
| 7 | **Undo Last Publish** | Execute Undo on Subset B publication in Settings -> Publication History & Recovery | Reverts Subset B offers/journal rows cleanly while keeping Subset A and shared `offer_sources` intact |

---

## 8. Final Decision Gate

`DEV` (`gykrbpykjhpyrdrinkuk`) is reset cleanly (`0` disposable test commercial rows), updated to **Migration `019` (`option_a_plus_retired_019`)**, schema-exported, and verified across builds and `134/134` Extractor tests + Consumer smoke checks. **Execution is paused here awaiting architect review before any optional `020` schema cleanup or manual Extractor UAT.**
