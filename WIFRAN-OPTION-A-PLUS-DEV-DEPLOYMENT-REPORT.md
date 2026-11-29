# WIFRAN — CONTROLLED DEV DEPLOYMENT REPORT (OPTION A+ PHASES 0–3)

> [!IMPORTANT]
> **Target & Authorization Boundary Guarantee:**
> - **Authorized Target Executed:** `DEV: gykrbpykjhpyrdrinkuk` (Migrations `017` and `018` only).
> - **PRODUCTION Untouched:** `PROD: swratbmclahjyekouned` received zero database, storage, or configuration mutations.
> - **Migration `019` NOT Executed:** Physical retirement remains prohibited until operator DEV UAT passes and separate architect approval is granted.
> - **Zero Publication / Undo / Paid AI:** No new offers were published, no live Undo was executed, zero Gemini calls were made, and Next.js (`16.4.4`) was not upgraded.
> - **Credentials Redacted:** No database passwords, connection URIs with secrets, API keys, or service-role JWTs appear in this report.

---

## 1. Pre-Deployment Hash & Protected Backup Verification (§2)

Before any database or application action:
1. Verified all **23** Extractor and **5** Consumer App SHA-256 hashes from [`WIFRAN-OPTION-A-PLUS-PRE-DEPLOYMENT-STABILIZATION-REPORT.md`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/WIFRAN-OPTION-A-PLUS-PRE-DEPLOYMENT-STABILIZATION-REPORT.md): **0 mismatches** (re-confirmed `FINAL_HASH_MISMATCHES: 0` at completion).
   - Core SQL scripts verified:
     - [`017_wifran_option_a_plus_additive_normalization.sql`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/project-knowledge/wifran_docs/017_wifran_option_a_plus_additive_normalization.sql): `80411` bytes | `a9e2561502579c423e170270fd1ee55a223d5ca3c9a08d913c326f125ecb4aea`
     - [`018_wifran_evidence_based_backfill_and_repair.sql`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/project-knowledge/wifran_docs/018_wifran_evidence_based_backfill_and_repair.sql): `30639` bytes | `b20a084f221bd3515df2fc317457c4eeb82864cf42cbf2de261236143f54620d`
     - [`019_wifran_post_cutover_retirement_verification.sql`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/project-knowledge/wifran_docs/019_wifran_post_cutover_retirement_verification.sql): `42652` bytes | `b91b69651022010f4d3e628d0c2b61ea5b194a5c89e53998cc20520177c273b0`
2. Protected external snapshot saved at `C:/Users/AHMED/.gemini/antigravity/brain/cfec5307-3439-47c3-a988-5cc35f2a48d1/scratch/protected-dev-deploy-backup-2026-11-26/`:
   - **Extractor**: `275` working files (`package-lock.json` SHA-256 `6e96fb4132068e09d8dabbf6e011e2c0e516be6996778c9e03f5e0cc9db67528`) + baseline `git archive` (`head-baseline.tar` at `3a1f4e22cf7c7d36655037b50317955971cf410f`).
   - **Consumer App**: `4` working files (`package-lock.json` SHA-256 `2a4035140c08fd3b7028af572f64445fa67169de91333a68c14dbc0fae888ac6`) + baseline `git archive` (`head-baseline.tar` at `58199250368ce0ff8d6eb65939364928ddae1cce`).
   - Existing `PROD` connection settings (`consumer-app/.env.local` and `SUPABASE_*` in `wifran-offers-extractor/.env.local`) preserved untouched.

---

## 2. Phase 0 — Confirmed DEV Target & Baseline Inventory (§3)

- **Resolved Project Ref:** `gykrbpykjhpyrdrinkuk` (`db.gykrbpykjhpyrdrinkuk.supabase.co:5432`)
- **Server Version:** `PostgreSQL 17.11 on aarch64-unknown-linux-gnu, compiled by gcc (GCC) 15.2.0, 64-bit` (`postgres` database/user)
- **Active Concurrent Operations at Preflight:** `0` non-idle sessions; all `12` historical `publication_operations` in status `'undone'` (`offers` last updated `2026-11-15 10:18:05Z`, `products` last updated `2026-11-15 10:02:11Z`).
- **Baseline Migrations Applied (`16`):** `001_initial_schema.sql`, `001_seed_core_catalog.sql`, `003`–`016` (up to `016_wifran_drop_deprecated_columns_and_tables.sql`).
- **Pre-`017` Readiness (`check_wifran_schema_readiness()`):** All `11` baseline `016` flags `true` (`offers`: `47` cols, `products`: `30` cols, `v_consumer_offers`: `98` cols, `468` `public` columns, `337` constraints, `104` indexes, `47` functions, `21` triggers, `45` RLS policies).
- **Storage Buckets (`4`):** `product-images` (`public: true`, `0` objects), `offer-display-images` (`public: true`, `0` objects), `offer-images` (`public: false`, `2` objects), `tmp` (`public: false`, `0` objects).

### Before/After DEV Schema & Data Inventory (§3, §6, §7)

| Entity / Metric | Phase 0 Baseline (Pre-`017`) | Post-`017` (Phase 1) | Post-`018` (Phase 2) | Notes |
|---|---:|---:|---:|---|
| `_applied_migrations` | 16 | 17 | 18 | `019` NOT applied |
| Schema Era (`check_wifran_schema_readiness`) | pre-`017` (`11` keys) | `option_a_plus_017_018` | `option_a_plus_017_018` | `has_phase4_retired_legacy_duplicates: false` |
| `public.offers` columns / `products` columns / `v_consumer_offers` cols | `47` / `30` / `98` | `56` / `33` / `110` | `56` / `33` / `110` | `8` legacy `offers` cols retained prior to `019` |
| `supermarkets` / `regions` / `cities` / `supermarket_regions` | 13 / 5 / 25 / 12 | 13 / 5 / 25 / 12 | 13 / 5 / 25 / 12 | Preserved unchanged |
| `categories` | 13 | 13 | 13 | Preserved unchanged |
| `units` | 9 | 12 | 12 | `017` added 3 canonical units |
| `brands` / `brand_aliases` | 0 / N/A | 0 / 0 | 2 / 2 | `Almarai`, `AdvisoryBrand` derived from `products` |
| `products` | 9 | 9 | 9 | Zero products dropped or fabricated |
| `offers` / `offers` with `source_id IS NULL` | 4 / 4 | 4 / 4 | 4 / 4 | All 4 lack `source_document_id` (see §6) |
| `offer_sources` | 0 | 0 | 0 | Not fabricated where `source_document_id IS NULL` |
| `product_images` / `offer_display_images` / `approved_primary_image_id` non-null | 0 / 0 / N/A | 0 / 0 / 0 | 0 / 0 / 0 | `0` pointer cleanups required |
| `publication_operations` / `publication_journal_mutations` / `publication_storage_operations` | 12 / 22 / 0 | 12 / 22 / 0 | 12 / 22 / 0 | Existing cols byte-for-byte identical |
| `migration_applied_repairs` | N/A | 0 | 20 | Audited ledger for `018` |
| `auth.users` / user-owned tables (`profiles`, `saved_offers`, `shopping_lists`, `watched_items`) | 0 / 0 | 0 / 0 | 0 / 0 | Empty in DEV |

---

## 3. Mandatory PostgreSQL Backup, Isolated Restoration & Parity (§4)

### 3.1 Logical Database Backup (`pg_dump` 18.3) vs. Supabase Storage Inventory

> [!NOTE]
> **Explicit Boundary:** A PostgreSQL logical dump preserves database schemas, tables, functions, triggers, policies, sequences, and grants (`public`, `auth`, `storage` metadata), **not** binary files stored in Supabase Storage buckets. Binary Storage objects were inventoried and snapshotted separately via the Supabase Storage API.

Backup directory: `C:/Users/AHMED/.gemini/antigravity/brain/cfec5307-3439-47c3-a988-5cc35f2a48d1/scratch/dev-pgdump-backup-2026-11-26/`

| Artifact | Purpose | Bytes | SHA-256 |
|---|---|---:|---|
| `dev_public_custom.dump` | Custom-format `pg_dump` of `public` | 196540 | `2641239b940f9c421e20e393082b8da97641bfac82c8cb6f793f19b77824b790` |
| `dev_public_plain.sql` | Plain SQL `pg_dump` of `public` | 219936 | `7502d70d57e33585766500cf5363ef8b50aecfa5b6783504e0ddece133eb6efb` |
| `dev_auth_storage_custom.dump` | Custom-format `pg_dump` of `auth` + `storage` | 255196 | `2bb5a4311b9d28b3ddf62f965b985e5a7b8f4d4279b252334f47e56872e2f5a4` |
| `dev_roles_only.sql` | Role definitions (`--no-role-passwords`) | 5900 | `cf9cb46eff82c429fd6ca13e86ea982301adc7b2f62bbe6ed5ac21825ec1f425` |
| `dev_storage_inventory.json` | Storage bucket & object manifest | 1020 | `96654ec9d67c839f7fbb4466adfa83cc944c22f3f513df8077dedc112cebc523` |

Separate read-only Storage object snapshots (`offer-images` bucket):
- `offers/sha256/c3/c364c5d6d8cca3119d67b2ace75aa4aca3e593a86825ebf4b52a48e9b080437f.webp` (`84` bytes, SHA-256 `c364c5d6d8cca3119d67b2ace75aa4aca3e593a86825ebf4b52a48e9b080437f`)
- `products/sha256/8f/8f73b17c3bc9526a20459647800db40691143fd91e22663de631d29a9f46c79a.webp` (`88` bytes, SHA-256 `8f73b17c3bc9526a20459647800db40691143fd91e22663de631d29a9f46c79a`)

### 3.2 Isolated PostgreSQL 18.3 Restoration & Parity Results
- Initialized isolated PostgreSQL `18.3` cluster (`initdb` + ephemeral daemon on `127.0.0.1:55432`, terminated cleanly after verification), created compatible Supabase roles (`anon`, `authenticated`, `authenticator`, `service_role`, `supabase_*`), installed `pg_trgm` (`public`), `pgcrypto` & `uuid-ossp` (`extensions`), and restored `dev_auth_storage_custom.dump` + `dev_public_custom.dump` using `-L` TOC filters omitting pre-created `SCHEMA - auth/storage/public` entries with `--exit-on-error`.
- **Errors during `pg_restore`:** `0` (`authRestoreErrorsCount: 0`, `publicRestoreErrorsCount: 0`).
- **Platform/Restore Limitations Explicitly Observed & Documented:**
  1. Supabase-managed role `authenticator` preload libraries (`supautils`, `safeupdate`) and `supabase_vault` extension (`0.3.1`) do not exist in stock local PostgreSQL `18.3` and were omitted on the isolated target without affecting `public`/`auth`/`storage` tables or functions.
  2. Local Windows `initdb` defaults to `Asia/Riyadh` timezone whereas Supabase DEV runs in `UTC`; computing table hashes requires `SET TIME ZONE 'UTC'` so `timestamptz` JSON serializations compare identically.
  3. Isolated target PostgreSQL is `18.3` vs Supabase DEV PostgreSQL `17.11`.
- **Parity Verification (`wifran_dev_restore` vs live `DEV`):**
  - `tablesMatch: true` (`27` base tables + views) | `columnsCountMatch: true` (`468=468`)
  - `constraintsMatch: true` (`337=337`) | `indexesMatch: true` (`104=104`)
  - `functionsMatch: true` (`47=47`) | `triggersMatch: true` (`21=21`)
  - `rlsPoliciesMatch: true` (`45=45`) | `grantsMatch: true` | `sequencesMatch: true` | `schemaReadinessMatch: true`
  - `rowCountsMatch: true` | `UTC_ROW_FINGERPRINT_MISMATCHES: []` (**0 mismatches across all 27 `public` tables**)

---

## 4. Isolated DEV Migration Rehearsal (§5)

Applied exact accepted scripts `017` and `018` sequentially to `wifran_dev_restore`:
- Both `017` and `018` executed with zero errors and reached `schema_era: "option_a_plus_017_018"`.
- Zero PROD records were fabricated (`alNokhbaFabricatedCheck: 0`, `danubeFabricatedCheck: 0`, `offer_sources: 0`).
- Existing columns of `publication_journal_mutations` (`14` cols) and `publication_operations` (`32` cols) matched DEV baseline `EXISTING_COLS_EXACT_MATCH: true` (only additive metadata columns `journal_schema_version` & `migration_compatibility_metadata` were appended).
- Consumer contract check (`v_consumer_offers`) produced all `4` rows with expected comparison denominators (`0.55 SAR / 100ml` packaged milk/juice; `4.95 SAR / kg` loose lamb chops with `effective_price_per_retail_unit = null`), `get_consumer_offers_for_shopping_date('2026-11-05')` returned `3` matching rows, and `anon` role was denied `migration_applied_repairs` while reading `v_consumer_offers`.

---

## 5. Live DEV Phase 1 (`017`) & Phase 2 (`018`) Execution Results (§6, §7)

### 5.1 Live Migration `017`
- **Status:** Applied cleanly in `491ms` at `2026-11-26T03:04:20.250Z` and recorded in `public._applied_migrations`.
- Verified `offers` (`56` cols, all `8` legacy columns still present), `products` (`33` cols), `offer_sources` (`24` cols), `v_consumer_offers` (`110` cols), `fk_products_approved_primary_image_same_product` constraint present, `0` pre-existing `approved_primary_image_id` cleanups required, and Option A+ functions (`compute_authoritative_offer_unit_pricing`, `fn_propagate_product_packaging_to_offers`, `fn_validate_offer_parent_inheritance`, `fn_validate_product_primary_image`, `check_wifran_schema_readiness`) present.

### 5.2 Live Migration `018` & Logged Repairs
- **Status:** Applied cleanly at `2026-11-26T03:04:57.014Z` and recorded in `public._applied_migrations`.
- **20 Audited Repairs (`public.migration_applied_repairs`):**
  - `brands` (`insert`): `2` (`backfill_brand_from_product` — `Almarai`, `AdvisoryBrand`)
  - `brand_aliases` (`insert`): `2` (`backfill_brand_alias`)
  - `products` (`update`): `9` (`backfill_product_brand_id`) + `1` (`normalize_product_unit_codes`, `L -> liter`)
  - `offers` (`update`): `3` (`backfill_offer_brand_id_from_product`) + `3` (`normalize_offer_unit_codes`, `L -> liter`, preserving prices `5.50` / `4.95`)
- **Database Security Verification (live DEV under `BEGIN ... ROLLBACK`):**
  - `anon`: `v_consumer_offers` readable (`4` rows); direct `SELECT` on `migration_applied_repairs`, `publication_operations`, `publication_journal_mutations`, `offer_sources`, `offers`, `products` all **denied**.
  - `authenticated`: `v_consumer_offers` readable (`4` rows); all `6` internal/base tables listed above **denied**.

---

## 6. Unresolved Records & Remaining Limitations (§5, §7, §9, §10)

1. **4 Pre-Existing DEV Test Offers Missing `source_document_id` (`offers.source_id = NULL`):**
   - Offers `34d2cfc2...` (`Almarai Fresh Milk Full Fat`), `39704e54...` (`Fresh Lamb Chops Per Kg`), `4eac0fd1...` (`Almarai Fresh Milk Full Fat`), and `5933cab0...` (`Juice Orange 1L`) all have `source_document_id = NULL` (`source_reference` `'leaflet1'` or `'leaflet_wp2'`).
   - Consistent with Section 7, `018` did **not** invent synthetic `offer_sources` rows for them (`offer_sources = 0`). These `4` legacy test rows remain safely readable through `v_consumer_offers` under `017..018`, though `019` cannot be considered for DEV until obsolete test rows are either resolved with real `offer_sources` evidence or intentionally cleaned up under separate authorization.
2. **Legacy Pre-`017` Test Assertion in [`environmentIsolation.test.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/db/__tests__/environmentIsolation.test.ts#L149):**
   - Ran after build + DEV deployment: **13/14 passed, 1 failed** (`Test G: Development database schema and storage buckets exist`) solely because `Test G` asserts `product_alias_proposals` exists on DEV, whereas Migration `017` intentionally retired `product_alias_proposals` (`legacy_alias_proposals_retired: true`).
3. **Outstanding Consumer Integration Assertion (`offers-search-filters.test.ts:1220`):**
   - Left untouched per Section 9; DEV UAT with controlled active/historical DEV offers is needed next to validate historical retrieval cleanly.

---

## 7. Phase 3 — Application DEV UAT Readiness & Read-Only Smoke Results (§8)

### 7.1 Build & Isolation Fixes Applied During Phase 3
- **Extractor `.env.local`:** Fixed stale `DEV_NEXT_PUBLIC_SUPABASE_URL` (previously pointed to `swratbmclahjyekouned`) to point cleanly to `https://gykrbpykjhpyrdrinkuk.supabase.co`.
- **[`launchDevUatHarness.js`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/scripts/launchDevUatHarness.js) & [`configStatus.ts`](file:///F:/Work/AI%20Projects/wifran-offers-extractor/src/main/config/configStatus.ts):** Removed the `cleanEnv.SUPABASE_URL = devUrl` aliasing that caused `resolveDatabaseConfig('DEVELOPMENT_TEST')` to fail with `DEV_SUPABASE_URL matches production SUPABASE_URL`, and updated `getSafeConfigStatus()` so `WIFRAN_DEV_UAT_HARNESS=1` validates `effectiveSupabase` against `DEVELOPMENT_TEST` while keeping `SUPABASE_*` stripped (ensuring any accidental `PRODUCTION_UI` fallback fails closed).
- **Consumer App:** Created untracked/gitignored [`.env.dev.uat`](file:///F:/Work/AI%20Projects/Wifran/consumer-app/.env.dev.uat) (`anon`-only key for `gykrbpykjhpyrdrinkuk`, leaving `.env.local` PROD settings completely untouched) and [`launch-dev-uat.mjs`](file:///F:/Work/AI%20Projects/Wifran/consumer-app/scripts/launch-dev-uat.mjs) which strips any `service_role` env var and verifies DEV ref before spawning `next dev` or read-only smoke checks.

### 7.2 Identifiable Build Versions & Smoke Results

| Application | Version / Git Base | Build Artifact | Connection Context | Read-Only Smoke Verification Results |
|---|---|---|---|---|
| **Wifran Extractor** | `1.0.0` \| Git `3a1f4e22cf7c7d36655037b50317955971cf410f` + uncommitted stabilization & harness isolation edits | `npm run build` (`out/main/index.js` SHA-256 `8bee68ae8453de64a764258b568a8fa53597db91753c4940e564d77fd0b046c8`) | `DEVELOPMENT_TEST` (`WIFRAN_DEV_UAT_HARNESS=1`, target `gykrbpykjhpyrdrinkuk`) | - `getSafeConfigStatus()`: `validationOk: true`, `displayBadge: "Database: DEVELOPMENT — TEST ONLY"`, `isValidatedProduction: false`<br>- `prodGuardBlockedWhenStripped: true`<br>- `assessSchemaCompatibility()`: `compatible: true`, `connectivityVerified: true`, `storageBucketsVerified: true` (`offer-images`)<br>- Read-only `assessPublicationPreflight()`: `ready: true`, `blockingIssuesCount: 0`<br>- `listPublicationHistory()`: `12` ops read cleanly |
| **Wifran Consumer App** | `0.1.0` \| Git `58199250368ce0ff8d6eb65939364928ddae1cce` + uncommitted stabilization & DEV launcher edits | `next dev` runtime compiled from DEV env overrides (preserves `.env.local` untouched) | Anonymous read-only (`role: anon`, target `gykrbpykjhpyrdrinkuk.supabase.co`) | - `node scripts/launch-dev-uat.mjs --smoke`: `READ_OK_WITH_ROWS`, `httpStatus: 206`, `totalVisibleRows: 4`<br>- `mapConsumerOfferRow()`: `4/4` mapped cleanly (`0.55 SAR / 100ml` packaged, `4.95 SAR / kg` loose with `effective_price_per_retail_unit: null`)<br>- Geographic & search checks: `4/4` `MATCHED_NATIONAL_SA_SCOPE`, search `'Almarai'` `3`, `'lamb'` `1`, normalized sort ok<br>- Live `next dev` SSR routes `/ar`, `/en`, `/ar/offers`, `/en/offers`, `/en/stores`: all HTTP `200`, `hasProdLeak: false` |

---

## 8. Operator Instructions for Controlled DEV Manual UAT

### Start Wifran Extractor against `DEV` (`gykrbpykjhpyrdrinkuk`)
```powershell
Set-Location "F:\Work\AI Projects\wifran-offers-extractor"
npm run dev:uat-harness
```
Confirm the header badge displays `⚠️ Database: DEVELOPMENT — TEST ONLY` (`gykrbpykjhpyrdrinkuk`). *(Note: `launchDevUatHarness.js` sets `WIFRAN_OFFLINE_UAT=1` for `$0.00` mocked AI spend while IPC Step 4 publication preflight, publication, and History/Undo use guarded `DEVELOPMENT_TEST` credentials against live DEV.)*

### Start Wifran Consumer App against `DEV` (`gykrbpykjhpyrdrinkuk`)
First verify read-only DEV view connectivity:
```powershell
Set-Location "F:\Work\AI Projects\Wifran\consumer-app"
node scripts/launch-dev-uat.mjs --smoke
```
Then launch Next.js DEV server on `http://localhost:3000`:
```powershell
Set-Location "F:\Work\AI Projects\Wifran\consumer-app"
node scripts/launch-dev-uat.mjs --port 3000
```
*(Do **not** use `npm run start` directly against a pre-built `.next` generated with PROD `.env.local`; always use `launch-dev-uat.mjs` so `DEV` env overrides are active during Next compilation and requests.)*

---

## 9. Completion Gate

Controlled `DEV` deployment (`017` + `018`, Phases 0–3) and read-only application smoke verification are complete. **Execution is stopped here pending operator-controlled DEV manual UAT and separate architect authorization before any Migration `019` or `PROD` action.**
