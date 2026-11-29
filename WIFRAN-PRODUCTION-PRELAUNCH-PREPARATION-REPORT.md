# WIFRAN — PRODUCTION PRE-LAUNCH DATABASE & EXTRACTOR PREPARATION REPORT

**Date:** 2026-11-26  
**Target Production Supabase Project:** `swratbmclahjyekouned` (`https://swratbmclahjyekouned.supabase.co`, `db.swratbmclahjyekouned.supabase.co`)  
**Reference Development Supabase Project:** `gykrbpykjhpyrdrinkuk` (read-only parity check only; untouched)  
**Target Frozen Schema Milestone:** Option A+ Final Schema Freeze (`Migration 020`)

---

## 1. Executive Summary

The Wifran Production Supabase project (`swratbmclahjyekouned`) has been safely backed up, rehearsed end-to-end on an isolated restored PostgreSQL 18.3 copy, cleared of disposable pre-launch commercial test records, migrated cleanly through Migrations `017`, `018`, `019`, and `020`, verified for structural parity against the accepted frozen `DEV` schema (`dev_post_020_public_schema.sql` / live `gykrbpykjhpyrdrinkuk`), and paired with cleaned local production matching caches and batch publication markers.

Production is empty of commercial test data, holds intact reference catalog tables, and is ready for controlled live Extractor testing using normal operating mode (`PRODUCTION_UI`).

---

## 2. Protected Production Backup & Storage Inventory (Pre-Reset)

Captured before any live production mutation in:  
`C:/Users/AHMED/.gemini/antigravity/brain/cfec5307-3439-47c3-a988-5cc35f2a48d1/scratch/prod-prelaunch-backup-2026-11-26/`

| Artifact | Size (Bytes) | SHA-256 | Notes |
| --- | ---: | --- | --- |
| `prod_prelaunch_public.dump` | 256,140 | `8b770f475d87fc95c68c88147ead92e74b21d7e3e33fb825ec1afb8df2d9b593` | `pg_dump --format=custom --schema=public` |
| `prod_prelaunch_public.sql` | 829,818 | `03b408691fa40b4cc2b38d8943db0fe829b777774871a62cf315db597a4043f2` | `pg_dump --format=plain --schema=public` |
| `prod_prelaunch_auth_storage.dump` | 292,686 | `7e3b492021ef8e8605ed14876efaf8febe09a49b6cccc5431cbc0494045e4dcf` | `pg_dump --format=custom --schema=auth --schema=storage` |
| `prod_prelaunch_roles.sql` | 5,900 | `ebcad9d0cc466f7986af7574c0e40ae646101ea600d91896f03a36937e6df607` | `pg_dumpall --roles-only --no-role-passwords` |
| `prod_storage_inventory.json` | 94,672 | `723fba818914c4ddafa3c3946de1478d116afc3895e448da6bf4bf43d4a75d17` | Read-only Storage inventory (`337` objects) |
| `storage-objects-readonly/` | 35,189,634 (across 337 files) | Stored per-item in `prod_storage_inventory.json` | Read-only object snapshot across all 4 buckets |

### Storage Bucket Inventory (Untouched on Live PROD)

| Bucket | Visibility | Object Count | Total Size (Bytes) |
| --- | --- | ---: | ---: |
| `offer-images` | private | 273 | 25,385,376 |
| `product-images` | public | 46 | 7,284,930 |
| `offer-display-images` | public | 6 | 969,578 |
| `tmp` | private | 12 | 1,549,750 |
| **Total** | — | **337** | **35,189,634** |

No uncontrolled storage deletions were performed.

---

## 3. Isolated Rehearsal on Restored PROD Copy (PG 18.3)

Before mutating live `PROD`, a clean isolated database (`wifran_prod_rehearse_020`) on PostgreSQL 18.3 (`127.0.0.1:55432`) was restored from `prod_prelaunch_auth_storage.dump` and `prod_prelaunch_public.dump`:
- Pre-reset restored counts confirmed: `offers: 54`, `products: 51`, `offer_sources: 1`, `supermarkets: 14`.
- Dependency-aware reset transaction executed cleanly.
- Exact Migrations `017`, `018`, `019`, and `020` applied cleanly in sequence with zero fabricated commercial rows (`017`: 161 ms, `018`: 27 ms, `019`: 61 ms, `020`: 26 ms).
- Rehearsal post-020 columns verified: `offers: 48`, `products: 29`, `offer_sources: 18`, `v_consumer_offers: 111`.
- Ephemeral PostgreSQL 18.3 daemon (`task-71010`) was stopped cleanly after completion.

---

## 4. Live PROD Reset & Migrations `017`–`020` Execution Results

### 4.1 Controlled Commercial Data Reset (Live PROD)

Executed inside an explicit `BEGIN ... COMMIT` transaction on `swratbmclahjyekouned`:

| Statement | Rows Affected |
| --- | ---: |
| `UPDATE public.products SET approved_primary_image_id = NULL` | 0 |
| `DELETE FROM public.shopping_list_items` | 0 |
| `DELETE FROM public.saved_offers` | 0 |
| `DELETE FROM public.issue_reports` | 0 |
| `DELETE FROM public.offer_status_history` | 0 |
| `DELETE FROM public.offer_revision_snapshots` | 0 |
| `DELETE FROM public.offer_display_images` | 6 |
| `DELETE FROM public.offers` | 54 |
| `DELETE FROM public.offer_sources` | 1 |
| `DELETE FROM public.product_images` | 44 |
| `DELETE FROM public.product_aliases` | 0 |
| `DELETE FROM public.watched_items` | 0 |
| `DELETE FROM public.products` | 51 |
| `DELETE FROM public.brands` | 0 |
| `DELETE FROM public.publication_duplicate_skips` | 1 |
| `DELETE FROM public.publication_storage_operations` | 142 |
| `DELETE FROM public.publication_journal_mutations` | 212 |
| `DELETE FROM public.publication_operations` | 3 |

### 4.2 Exact Migrations Applied on Live PROD

Total `_applied_migrations` rows on PROD after completion: **20** (`001`–`016` pre-existing + `017`–`020` applied).

| Migration File | SHA-256 | Duration (ms) |
| --- | --- | ---: |
| `017_wifran_option_a_plus_additive_normalization.sql` | `a9e2561502579c423e170270fd1ee55a223d5ca3c9a08d913c326f125ecb4aea` | 554 |
| `018_wifran_evidence_based_backfill_and_repair.sql` | `b20a084f221bd3515df2fc317457c4eeb82864cf42cbf2de261236143f54620d` | 190 |
| `019_wifran_post_cutover_retirement_verification.sql` | `b91b69651022010f4d3e628d0c2b61ea5b194a5c89e53998cc20520177c273b0` | 234 |
| `020_retire_legacy_product_default_pack_columns.sql` | `e8d93da83d50039f2cebe0be2b69a0e84668a9692ce90190027bc65606661c47` | 194 |

### 4.3 Post-Migration Row Counts on Live PROD

**Commercial & Operational Tables (Confirmed Empty = 0):**
`offers: 0`, `offer_sources: 0`, `products: 0`, `brands: 0`, `brand_aliases: 0`, `product_images: 0`, `offer_display_images: 0`, `product_aliases: 0`, `publication_operations: 0`, `publication_journal_mutations: 0`, `publication_duplicate_skips: 0`, `publication_storage_operations: 0`, `offer_revision_snapshots: 0`, `offer_status_history: 0`, `issue_reports: 0`, `saved_offers: 0`, `watched_items: 0`, `shopping_lists: 0`, `shopping_list_items: 0`, `audit_logs: 0`, `app_events: 0`, `migration_applied_repairs: 0`.

**Preserved Reference Data:**

| Table | Post-020 Row Count | Notes |
| --- | ---: | --- |
| `supermarkets` | 14 | Preserved intact |
| `categories` | 13 | Preserved intact |
| `cities` | 25 | Preserved intact |
| `regions` | 5 | Preserved intact |
| `units` | 12 | Preserved + seeded canonical units from `017` |
| `supermarket_regions` | 12 | Preserved intact |
| `legacy_id_crosswalk` | 38 | Preserved intact |

---

## 5. Schema Parity Verification (`DEV` vs Live `PROD`) & Schema Export

Actual post-migration `PROD` public schema export saved at:  
[`project-knowledge/wifran_docs/prod_post_020_public_schema.sql`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/project-knowledge/wifran_docs/prod_post_020_public_schema.sql)  
- **Size:** `153,536` bytes  
- **SHA-256:** `d1d055d23e98639cca249662e8eb216b2e67e73f8366709fb3a46b5e7e212781`

### Column Counts Confirmed on Live PROD
- `offers`: **48** columns
- `products`: **29** columns
- `offer_sources`: **18** columns
- `v_consumer_offers`: **111** columns

### `public.check_wifran_schema_readiness()` on Live PROD
- `schema_era`: `"option_a_plus_final_020"`
- `legacy_product_default_columns_retired`: `true`
- `has_phase4_retired_legacy_duplicates`: `true`
- `legacy_alias_proposals_retired`: `true`
- `has_authoritative_pricing_fn_and_trigger`: `true`
- `has_consumer_view_v_consumer_offers`: `true`
- `has_option_a_plus_brand_aliases`: `true`
- `has_option_a_plus_constraints`: `true`
- `has_option_a_plus_multibuy_col`: `true`
- `has_option_a_plus_override_cols`: `true`

### Live Structural Parity Comparison (`DEV gykrbpykjhpyrdrinkuk` vs `PROD swratbmclahjyekouned`)

| Object Category | DEV Count | PROD Count | Missing / Extra / Definition Diffs | Notes |
| --- | ---: | ---: | --- | --- |
| Tables & Views (`relrowsecurity` incl.) | 32 | 32 | `onlyInA: []`, `onlyInB: []`, `diffKeys: []` | Exact match (`ensure_rls` enabled RLS on `brand_aliases`) |
| Columns | 498 | 498 | `onlyInA: []`, `onlyInB: []` | Same column names/types/defaults/nullability; `ordinal_position` differs on historical altered cols |
| Constraints | 143 | 143 | `onlyInA: []`, `onlyInB: []`, `diffKeys: []` | Exact match |
| Indexes | 107 | 107 | `onlyInA: []`, `onlyInB: []`, `diffKeys: []` | Exact match |
| Triggers | 26 | 26 | `onlyInA: []`, `onlyInB: []`, `diffKeys: []` | Exact match |
| Views (`v_consumer_offers`) | 1 | 1 | `onlyInA: []`, `onlyInB: []`, `diffKeys: []` | Exact match |
| RLS Policies | 44 | 44 | `onlyInA: []`, `onlyInB: []`, `diffKeys: []` | Exact match |
| Table/View Grants | 315 | 315 | `onlyInA: []`, `onlyInB: []`, `diffKeys: []` | Exact match |
| Functions | 22 | 21 | 1 only on DEV (0 active diffs) | `approve_product_alias_atomic(uuid, text, text, text)` stub exists only on DEV from an earlier `016_rollback` test; PROD has zero deprecated overloads (`has_migration_009_approve_fn: false`), matching `017` cleanup cleanly with zero callers in `src/` |

---

## 6. Local Caches & Publication Markers Cleanup

Original files were preserved in `scratch/prod-prelaunch-backup-2026-11-26/local-artifacts-backup/` before clearing stale production DB IDs:

| File | Original SHA-256 | Action Taken | Preserved Data |
| --- | --- | --- | --- |
| [`Extracts/cache/verified-matches-production.json`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/Extracts/cache/verified-matches-production.json) | `38662f139ee667141db87c2b2d6ae0f42face17f818e77c2ae8cf530b42da4e9` | Reset `records` from 9 stale PROD IDs (`"1"`–`"7"`) to `{}` | File structure (`version: "1.0"`, `environment: "production"`) |
| [`Extracts/batches/batch-2026-11-16T08-39-30-dacbb8/batch-manifest.json`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/Extracts/batches/batch-2026-11-16T08-39-30-dacbb8/batch-manifest.json) | `62107d99ede4dbf1041058edfaf1d178391636b644a41b6ff3de1145c41e1319` | Cleared `publishedOffers` (30 entries) and `publicationOperations` (1 entry) | Leaflets, costSummary, matchingSummary, PDFs, crops, LEDGERs |
| [`Extracts/batches/batch-2026-11-25T01-24-48-01b933/batch-manifest.json`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/Extracts/batches/batch-2026-11-25T01-24-48-01b933/batch-manifest.json) | `bb36a35589f101017d0e9b5f6b8167fc41b26f2f3b2fc5a0d82145721254ad65` | Cleared `publishedOffers` (24 entries), `publicationOperations` (1 entry), set `publicationStatus: "not_published"`, `publishedOffersCount: 0` | Leaflets, costSummary, matchingSummary, PDFs, crops, LEDGERs |
| [`Extracts/alnokhbah-markets-1/staged-draft.json`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/Extracts/alnokhbah-markets-1/staged-draft.json) | `b1c23696120384bdc7cd355d93601a5273a41180fdb33a96d9017cd927ae3b9f` | Removed `publicationState` from 30 items | All 33 items, OCR, crops, and operator corrections intact |
| [`Extracts/batches/batch-2026-11-25T01-24-48-01b933/workspaces/leaflet-001_danube-74803991-jeddah/staged-draft.json`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/Extracts/batches/batch-2026-11-25T01-24-48-01b933/workspaces/leaflet-001_danube-74803991-jeddah/staged-draft.json) | `395d7539aa94fccf2cb68a43776db21b465e05a0fbb571b39f37bd2c3ddbafa4` | Removed `publicationState` from 24 items | All 24 items, OCR, crops, and operator corrections intact |

All historical `gemini-cost-ledger.json` files, `.wifran-document-history.json`, `document-history-index.json`, PDFs, page renders, crops, and operator field corrections remain preserved on disk. Zero `matching-proposals.json` files contain non-null `matchedProductId` or `'existing'` product decisions.

---

## 7. Normal Extractor Mode Verification & Launch Command

Verified with `WIFRAN_DEV_UAT_HARNESS` unset and `WIFRAN_OFFLINE_UAT` unset (`isOfflineUatMode() === false`):
- `resolveDatabaseConfig('PRODUCTION_UI')`:
  - `projectRef`: `"swratbmclahjyekouned"`
  - `url`: `"https://swratbmclahjyekouned.supabase.co"`
  - `dbHost`: `"db.swratbmclahjyekouned.supabase.co"`
  - `storageBucket`: `"offer-images"`
  - `isValidated`: `true`
- Storage bucket reachability (`PRODUCTION_UI`): `offer-images: true`, `product-images: true`, `offer-display-images: true`, `tmp: true`.
- `assessSchemaCompatibility({ context: 'PRODUCTION_UI', bucketChecker })`:
  - `compatible`: `true`
  - `connectivityVerified`: `true`
  - `hasMigration009`: `true`, `hasMigration010`: `true`, `hasConsumerView`: `true`, `hasSourceOfferUniqueIndex`: `true`, `hasRequiredColumns`: `true`
  - `missingDependencies`: `[]`
  - `blockingReasons`: `[]`

### Exact Command to Launch the Extractor in Normal Production Mode

From repository root (`f:\Work\AI Projects\wifran-offers-extractor`), with no UAT environment variables set:

```powershell
npm run dev
```

*(Alternatively, for a production preview build: `npm run build; if ($?) { npm run start }`.)*

**Status:** Production is clean, frozen at Migration `020`, and ready. Stopped awaiting operator leaflet testing.
