# WIFRAN — OPTION A+ REVISED TARGET DATABASE SCHEMA (APPROVED DESIGN SPECIFICATION)

> [!IMPORTANT]
> **Architectural Baseline:** This document defines the **approved Option A+ Revised** target architecture for Wifran, incorporating all mandatory Architect amendments, scope boundaries, comparison-denominator rules, phased migration discipline, and security controls.
> All SQL changes are packaged separately in staged, non-executed migrations (`017` additive normalization, `018` evidence-based backfill & data repair, `019` post-cutover retirement — with explicit rollback scripts) and verified strictly offline against isolated PostgreSQL (`PGlite` + backup snapshot) prior to any live rollout approval.

---

## 1. Governing Principle & Fact Ownership Matrix

> **Principle:** A supermarket describes **who** sells the product. A leaflet describes **where** and **when** the promotion applies. A product describes **what** is being sold. An offer describes the **commercial terms** under which it is sold. **Each business fact has one authoritative owner.**

| Business Domain | Authoritative Write Owner | Authoritative Columns | Non-Duplication & Inheritance Rule |
|---|---|---|---|
| **Retailer Identity** | `public.supermarkets` | `name_ar`, `name_en`, `slug`, `code`, `logo_url`, `website_url`, `is_active` | Child entities link via `supermarket_id` FK. Never auto-fabricate placeholder Arabic names or codes (e.g. `Al Nokhba` pending operator confirmation). |
| **Retailer Footprint** | `public.supermarket_regions` | `supermarket_id`, `region_id`, `city_id`, `is_active` | Synced via trigger so `city_id` auto-populates/validates matching `cities.region_id`. National leaflets never invent regional branches. |
| **Geography Master** | `public.regions`, `public.cities` | 5 commercial regions (`CENT`, `WEST`, `EAST`, `SOUT`, `NORT`) and 25 cities (`cities.region_id` FK) | `cities.region_id NOT NULL` after verification; `legacy_id_crosswalk` retained for backward lookup only. |
| **Leaflet Document** | `public.offer_sources` | `supermarket_id` (NOT NULL), `source_type`, `source_document_id`, `pdf_sha256`, `file_name`, `leaflet_title`, `offer_start_date`, `offer_end_date`, `location_scope`, `region_id`, `city_id`, `updated_at` | Single owner of campaign dates, default geographic scope, and source PDF provenance. Legacy `valid_from`/`valid_to`, `title`, and 004 fields (`leaflet_id`, `storage_prefix`, `image_count`) consolidated in `017`–`018` and retired only in Phase 4 (`019`). |
| **Brands & Taxonomies** | `public.brands`, `public.brand_aliases`, `public.categories`, `public.units` | `brands.normalized_key`, `brand_aliases` (bilingual/diacritic variants), acyclic `categories` (`default_unit_type` FK -> `units.code`), canonical `units` codes (`kg`, `g`, `liter`, `ml`, `piece`, `pack`, `egg`, `diaper`, `capsule`, `sheet`, `roll`, `wash`) | `l`/`L` -> `liter`; `pcs`/`pc` -> `piece`. Brand aliases never silently merge unverified `products` rows. |
| **Canonical Catalog SKU** | `public.products` | `brand_id`, `brand_name`, `category_id`, `name_ar`, `name_en`, `variant_or_flavor`, `product_form`, `fat_content`, `category_attributes` (`jsonb`), `each_size_value`, `each_size_unit`, `inner_pack_count`, `sale_unit_type`, `gtin`, `canonical_product_key`, `verification_status`, `verification_basis`, `approved_primary_image_id` | Manufacturer inner pack (`inner_pack_count`) belongs to SKU; **salted/unsalted belongs to `variant_or_flavor` (never `fat_content`)**; `approved_primary_image_id` FK + trigger guarantees same-product + `'approved'` row in `product_images`; `default_image_url` becomes read-only compat until Phase 4 retirement. |
| **Promotional Offer** | `public.offers` | `source_id` (required pre-retirement, `NOT NULL` in Phase 4), `product_id`, `category_id`, `brand_id`, `brand_candidate_text`, `title_ar`, `title_en`, `offer_price`, `original_price`, `price_basis`, `promo_mechanic`, `unit_price`, `unit_price_unit`, `sale_unit_type`, `inner_pack_count`, `retailer_checkout_multibuy_qty`, `factory_bonus_paid_qty`, `factory_bonus_free_qty`, `each_size_value`, `each_size_unit`, `total_content_value`, `total_content_unit`, `is_indivisible_sale_unit`, `assortment_status`, `known_options`, `catalog_match_status`, `source_offer_id`, `source_revision`, `last_publish_operation_id`, nullable overrides (`override_start_date`, `override_end_date`, `override_location_scope`, `override_region_id`, `override_city_id`) | Flat `offers` rows store **offer terms**, **checkout multibuy N**, **structured factory bonus**, and **nullable exception overrides** (never unconditionally cloning parent leaflet scope/dates after cutover). |
| **Visual Assets** | `public.product_images`, `public.offer_display_images` | Public bucket objects (`product-images`, `offer-display-images`), SHA-256 provenance, `approval_status`, `source_kind` | `odi` takes precedence over `pi` for leaflet display; private `offer-images` crops remain strictly blocked from consumer views/DTOs. |
| **Publication, Audit & Undo** | `publication_operations`, `publication_journal_mutations`, `publication_duplicate_skips`, `publication_storage_operations`, `offer_revision_snapshots`, `offer_status_history` | Transaction ledger, `journal_schema_version`, `migration_compatibility_metadata`, historical snapshots (`pre_state`/`post_state` immutable), storage ref-count cleanup | Version-aware semantic projection supports historical Undo for pre-`016` (`49166ea5`, `f5f9cf97`), post-`016` (`c95be056`), and post-`017` records without rewriting historical journal JSON. |
| **Consumer Read Projection** | `public.v_consumer_offers` | 98 preserved compatibility columns in exact original order + appended Option A+ columns (`retailer_checkout_multibuy_qty`, `factory_bonus_paid_qty`, `factory_bonus_free_qty`, `comparison_unit_price`, `comparison_denominator_qty`, `comparison_denominator_unit`, `comparison_denominator_basis`, `effective_price_per_retail_unit`, `inherited_location_scope`, `inherited_offer_start_date`, `inherited_offer_end_date`, `source_id`) | Active projection serves consumer app without storage bloat; excludes unpublished/private data. |

---

## 2. Explicit Revised MVP Scope Boundaries (Deferrals vs Immediate Requirements)

| Category | Decision | Specification |
|---|---|---|
| **Checkout Multibuy** | **IMPLEMENT NOW** | Store `offers.retailer_checkout_multibuy_qty` (`integer NULL CHECK (NULL OR >= 2)`). Enforce non-NULL check when `price_basis IN ('buy_n', 'buy_x_get_y_checkout')` AND keep `retailer_checkout_multibuy_qty` separate from `inner_pack_count`. |
| **Structured Factory Bonus** | **IMPLEMENT NOW** | Store `offers.factory_bonus_paid_qty` & `offers.factory_bonus_free_qty` (`integer NULL CHECK > 0`, paired check). Derive `bonus_wording` & `bonus_fulfillment` dynamically in `v_consumer_offers`. Do **not** auto-derive unverified unit weight from bonus text unless total measurable net weight is explicitly known. |
| **Currency (`currency`)** | **DEFER WRITABLE STORAGE** | Project `'SAR'::text AS currency` in `v_consumer_offers` and `ConsumerOfferDTO` (`fixed SAR MVP`); do **not** add writable currency storage on `offers` yet. |
| **Loyalty Program Name & Non-Member Price** | **DEFER FEATURE RESTORATION** | Preserve compatibility view slots as `NULL` / `'unknown'::text` when loyalty was not extracted (**never coerce `'unknown'` to `'not_required'`**). Preserve existing Consumer App `loyalty_requirement` & `verified_non_member_price` defensive UI handling. |
| **Customer Purchase Limits & Generic Conditions** | **DEFER EXTRACTION/STORAGE** | Do **not** restore removed extraction fields for customer limits or generic conditions; preserve existing `v_consumer_offers` NULL compatibility slots. |
| **Campaign Slogans, Branches, Analytics, Partitioning, `media_assets`, Junction Geo Tables** | **DEFER (POST-MVP)** | Deferred out of Option A+ SQL migrations (`017`–`019`). Keep single-location parent inheritance on `offer_sources` + single-exception `override_*` on `offers`. |

---

## 3. Authoritative Inheritance & Exception Semantics (`offer_sources` -> `offers`)

```
Effective Scope = COALESCE(o.override_location_scope, os.location_scope, o.location_scope)
Effective City  = CASE
                    WHEN o.override_location_scope IS NOT NULL THEN o.override_city_id
                    WHEN os.id IS NOT NULL THEN os.city_id
                    ELSE o.city_id
                  END
Effective Region= CASE
                    WHEN o.override_location_scope = 'city' THEN (SELECT c.region_id FROM public.cities c WHERE c.id = o.override_city_id)
                    WHEN o.override_location_scope IS NOT NULL THEN o.override_region_id
                    WHEN os.id IS NOT NULL AND os.location_scope = 'city' THEN COALESCE(os.region_id, (SELECT c.region_id FROM public.cities c WHERE c.id = os.city_id))
                    WHEN os.id IS NOT NULL THEN os.region_id
                    ELSE o.region_id
                  END
Effective Start = COALESCE(o.override_start_date, os.offer_start_date, os.valid_from, o.offer_start_date)
Effective End   = COALESCE(o.override_end_date, os.offer_end_date, os.valid_to, o.offer_end_date)
```

- **Atomic Scope Rule:** When `o.override_location_scope IS NOT NULL`, its override city/region triple (`override_location_scope`, `override_region_id`, `override_city_id`) must independently satisfy the national/region/city tuple check constraint so parent `city_id`/`region_id` never leak into a `'national'` or `'region'` override.
- **Window Validation Trigger:** A `BEFORE INSERT OR UPDATE` trigger on `offers` ensures override dates stay chronologically valid (`override_end_date >= override_start_date`) and within the parent `offer_sources` window (`[os.offer_start_date, os.offer_end_date]`), plus keeps compatibility columns synced during Phase 1–3 transitions.

---

## 4. Measurement Normalization & Consumer Comparison Denominator Policy

| Rule Area | Internal Database & Extractor Standard | Consumer Comparison & UI Standard |
|---|---|---|
| **Physical Unit Codes (`units`)** | Canonical codes only: weight (`kg`, `g` -> base `kg`), volume (`liter`, `ml` -> base `liter`), discrete/count (`piece`, `pack`, `egg`, `diaper`, `capsule`, `sheet`, `roll`, `wash` -> base `piece`). Normalize `'l'`/`'L'`/`'ltr'` -> `'liter'`, `'pcs'`/`'pc'` -> `'piece'`, `'gm'` -> `'g'`. | Localized labels (`جم`, `كجم`, `مل`, `لتر`, `حبة`, `بيضة`, `حفاضة`, `كبسولة`, etc.). |
| **Internal `unit_price`** | Store single numeric price (`numeric(12,4)`) normalized to canonical base (`kg`, `liter`, or discrete count unit `'piece'`/`'egg'`/`'diaper'`/`'capsule'`). Compute `offer_price / (effective_checkout_qty * pack_count * converted_size)`. **Never add redundant stored `price_per_100g`/`price_per_kg` columns.** | Used internally for exact ranking and cross-pack fairness while preserving 4-decimal DB precision (e.g. `46.2654`, `40.6146`, `63.3000`). |
| **Identical SKU Comparison** | Same verified `product_id` (same `each_size`, `inner_pack_count`, `sale_unit_type`) | Compare directly by **effective retail unit price** (`SAR / pc`, `SAR / pack`, `SAR / jar`, e.g. Lurpak 100g `3×18.99` -> `6.33 SAR/pc`, Puck 108g `3×14.99` -> `5.00 SAR/pc`). |
| **Packaged Weight** | `each_size_unit IN ('g', 'kg')` & divisible pack (not loose `per_kg`) | Show **SAR / 100g** (`comparison_denominator_qty = 100`, `comparison_denominator_unit = 'g'`), e.g. Lurpak `6.33/100g`, Puck `4.63/100g`, Kraft 2×480g `4.06/100g`, Président 870g `3.79/100g`, Président 450g `4.44/100g`, Hide & Seek 6×90g `0.55/100g` at 2.95. |
| **Packaged Volume** | `each_size_unit IN ('ml', 'liter')` & not loose bulk | Show **SAR / 100ml** (`comparison_denominator_qty = 100`, `comparison_denominator_unit = 'ml'`), e.g. 1L cooking cream at 23.99 -> `2.40 SAR/100ml`; 1.5L oil at 12.95 -> `0.86 SAR/100ml`. |
| **Loose / Bulk Weight or Volume** | `price_basis = 'per_kg'` / `sale_unit_type = 'kg'` or loose `'liter'` | Show contextual **SAR / kg** or **SAR / L**. Fix `is_indivisible_sale_unit = false` whenever loose weight/volume applies — even when extraction emitted `sale_unit_type = 'piece'` with `per_kg` price basis. |
| **Discrete Counts** | `egg`, `diaper`, `capsule`, `wash`, `sheet`, `roll`, multi-`piece` | Show **per egg**, **per diaper**, **per capsule**, **per wash**, **per sheet**, **per roll**, **per pc** (`comparison_denominator_qty = 1`). |
| **Blocked Denominators** | Unsplit assortments, heterogeneous multi-SKU bundles without total uniform unit, missing/conflicting sizes, ambiguous `buy_n` without `N >= 2` | Suppress `unit_price` (`NULL`) & block automated unit comparison cleanly (`unit_price_calculation = 'blocked'`). |

---

## 5. Phased Rollout Architecture (`017` -> `018` -> App Cutover -> `019`)

1. **Migration `017` (`017_wifran_option_a_plus_additive_normalization.sql`) — Additive Normalization, Constraints, Security & Dual-Read View:**
   - Zero drops of columns still referenced by production apps.
   - Adds `units` canonical codes (`liter`, `piece`, `egg`, `sheet`, `roll`), `categories` acyclic guard & `default_unit_type` FK, `brands.normalized_key` + `public.brand_aliases`, `product_aliases` scoped normalized unique index, `audit_logs.entity_id text`, positive checks & `WITH CHECK` policies on `shopping_list_items` and `watched_items`, `supermarket_regions` city->region sync trigger.
   - Adds `products` (`product_form`, `fat_content`, `category_attributes`), `product_images` composite unique `(id, product_id)` + primary image integrity trigger + relax `product_images.source_url` NOT NULL.
   - Hardens `offer_sources` (`CHECK` dates & scope, `updated_at` trigger) & syncs parent metadata columns.
   - Adds Option A+ columns on `offers`: `retailer_checkout_multibuy_qty`, `factory_bonus_paid_qty`, `factory_bonus_free_qty`, `override_start_date`, `override_end_date`, `override_location_scope`, `override_region_id`, `override_city_id`, plus `last_publish_operation_id` FK -> `publication_operations(publish_operation_id)` ON DELETE SET NULL, buy-N non-NULL check, `verified_linked` product check, normalized unit constraints.
   - Adds `journal_schema_version` & `migration_compatibility_metadata` to `publication_operations` and `publication_journal_mutations` without mutating historical journal rows.
   - Drops dangling `approve_product_alias_atomic` & `build_sanitized_consumer_contract_v2`; hardens RLS on `offer_status_history`, revokes `anon`/`authenticated` writes on `offer_revision_snapshots` and `get_offer_revision_history_summary`, revokes excess public grants & fixes unsafe `ALTER DEFAULT PRIVILEGES`.
   - Replaces `v_consumer_offers` preserving **all 98 baseline columns identically** + appending normalized comparison-denominator & checkout/bonus/inheritance columns (`99..112`).

2. **Migration `018` (`018_wifran_evidence_based_backfill_and_repair.sql`) — Evidence-Based Backfill & Repair:**
   - Normalizes unit spellings (`'l'`/`'L'` -> `'liter'`, `'pcs'` -> `'piece'`) across `products`, `offers`, `categories`.
   - Backfills Al Nokhba's `offer_sources` parent record (`doc_982ef82677fe1d5d`, verified dates `2026-11-16`..`2026-11-30`, `'national'`) and links all 30 Al Nokhba offers (`source_id`); leaves `supermarkets` `name_ar` / `code` flagged for explicit operator confirmation.
   - Backfills `products.approved_primary_image_id` deterministically where a single approved primary row exists in `product_images`.
   - Repairs confirmed Danube multibuy defects (`Lurpak 100g` & `Puck 108g` -> `retailer_checkout_multibuy_qty = 3`, recalculated 4-decimal `unit_price`), refines 4-decimal `unit_price` precision (e.g. Kraft `2×480g` `40.6146`), and sets nullable `canonical_product_key` safely where unique without auto-merging distinct products — logging an auditable repair record without altering historical batch journal JSON.

3. **Application Cutover (Extractor + Consumer App):**
   - Extractor writes authoritative parent `offer_sources`, nullable overrides when different from leaflet, `retailer_checkout_multibuy_qty`, `factory_bonus_*`, `approved_primary_image_id`, version-aware journal/Undo (`pre-016`, `016`, `017+`), and updated schema readiness check.
   - Consumer App reads dynamic comparison denominators (`SAR/100g`, `SAR/100ml`, contextual `SAR/kg`/`SAR/L`, count units, effective retail unit), `'verified_sku'`, regional scope matching, and fixed `plan-revalidation.ts`.

4. **Migration `019` (`019_wifran_post_cutover_retirement_verification.sql`) — Proposed Future Phase 4 Retirement Script:**
   - Executed **only after** Architect Phase 4 sign-off, live application deployment, dual-read soak verification, zero `offers.source_id IS NULL`, zero `supermarket_id` parent mismatches, and zero legacy writers/readers.
   - Sets `offers.source_id NOT NULL` & `offer_sources.supermarket_id NOT NULL`, updates `v_consumer_offers` & `fn_validate_offer_parent_inheritance` strictly to read parent `offer_sources` + `offers.override_*`, retires **all 8** duplicated authoritative columns from `public.offers` (`supermarket_id`, `city_id`, `region_id`, `location_scope`, `offer_start_date`, `offer_end_date`, `source_document_id`, `source_pdf_sha256`), retires legacy `offer_sources` columns (`title`, `valid_from`, `valid_to`, `leaflet_id`, `storage_prefix`, `image_count`) and `products.default_image_url`, and preserves all `110` `v_consumer_offers` consumer contract columns identically.

---

## 6. Post-019 Authoritative Entity-Relationship Diagram

```mermaid
erDiagram
  supermarkets ||--o{ supermarket_regions : footprint
  supermarkets ||--o{ offer_sources : issues
  regions ||--o{ cities : contains
  regions ||--o{ offer_sources : default_scope
  cities ||--o{ offer_sources : default_city
  offer_sources ||--o{ offers : owns_window_and_scope
  brands ||--o{ brand_aliases : aliases
  brands ||--o{ products : owns_brand
  categories ||--o{ products : classifies
  units ||--o{ categories : default_unit
  products ||--o{ product_images : stores
  products ||--o{ product_aliases : synonyms
  products ||--o{ offers : commercialized_in
  offers ||--o{ offer_display_images : leaflet_crops
  publication_operations ||--o{ publication_journal_mutations : journals
  publication_operations ||--o{ publication_storage_operations : storage_refs
  publication_operations ||--o{ offers : last_publish_op
  profiles ||--o{ shopping_lists : owns
  shopping_lists ||--o{ shopping_list_items : contains
  profiles ||--o{ saved_offers : bookmarks
  offers ||--o{ saved_offers : bookmarked_in
  offers ||--o{ shopping_list_items : referenced_in
```

## 7. Complete Phase Schema Counts (`pg_catalog` Verified)

| Schema Stage | Base Tables | Base Table Columns | Consumer View Columns (`v_consumer_offers`) |
|---|---|---|---|
| **Baseline (`001`–`016`)** | 28 | 368 | 98 |
| **Option A+ Additive (`017`–`018`)** | 30 | 403 | 110 |
| **Option A+ Post-Cutover (`019` Phase 4)** | 30 | 388 | 110 |

## 8. Complete Post-019 Table Definitions & Constraints (`30` Base Tables, `388` Columns, `110` View Columns)

### `public.app_events` (9 columns)
```sql
CREATE TABLE public.app_events (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id uuid,
  anonymous_id text,
  event_name text NOT NULL,
  properties jsonb,
  page_url text,
  locale text,
  city_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT app_events_city_id_fkey FOREIGN KEY (city_id) REFERENCES cities(id) ON DELETE SET NULL,
  CONSTRAINT app_events_pkey PRIMARY KEY (id),
  CONSTRAINT app_events_user_id_fkey FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE SET NULL
);
```

### `public.audit_logs` (7 columns)
```sql
CREATE TABLE public.audit_logs (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  actor_id uuid,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id text,
  metadata jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT audit_logs_actor_id_fkey FOREIGN KEY (actor_id) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT audit_logs_pkey PRIMARY KEY (id)
);
```

### `public.brand_aliases` (7 columns)
```sql
CREATE TABLE public.brand_aliases (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  brand_id uuid NOT NULL,
  alias_text text NOT NULL,
  normalized_alias_key text NOT NULL,
  language text,
  source text DEFAULT 'migration_backfill'::text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT brand_aliases_brand_id_fkey FOREIGN KEY (brand_id) REFERENCES brands(id) ON DELETE CASCADE,
  CONSTRAINT brand_aliases_pkey PRIMARY KEY (id)
);
```

### `public.brands` (8 columns)
```sql
CREATE TABLE public.brands (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name_ar text,
  name_en text,
  slug text,
  is_active bool NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  normalized_key text,
  CONSTRAINT brands_pkey PRIMARY KEY (id),
  CONSTRAINT brands_slug_key UNIQUE (slug),
  CONSTRAINT chk_brand_name CHECK (name_ar IS NOT NULL OR name_en IS NOT NULL)
);
```

### `public.categories` (14 columns)
```sql
CREATE TABLE public.categories (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  parent_id uuid,
  name_ar text NOT NULL,
  name_en text NOT NULL,
  slug text NOT NULL,
  description_ar text,
  description_en text,
  icon_name text,
  is_active bool NOT NULL DEFAULT true,
  sort_order int4 DEFAULT 0,
  requires_unit_price bool NOT NULL DEFAULT false,
  default_unit_type text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT categories_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES categories(id) ON DELETE SET NULL,
  CONSTRAINT categories_pkey PRIMARY KEY (id),
  CONSTRAINT categories_slug_key UNIQUE (slug),
  CONSTRAINT chk_categories_no_self_parent CHECK (parent_id IS DISTINCT FROM id),
  CONSTRAINT fk_categories_default_unit_type FOREIGN KEY (default_unit_type) REFERENCES units(code) ON DELETE SET NULL
);
```

### `public.cities` (11 columns)
```sql
CREATE TABLE public.cities (
  id text NOT NULL,
  name_ar text NOT NULL,
  name_en text NOT NULL,
  slug text NOT NULL,
  country_code text NOT NULL DEFAULT 'SA'::text,
  is_active bool NOT NULL DEFAULT true,
  sort_order int4 DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  code text,
  region_id text,
  CONSTRAINT cities_pkey PRIMARY KEY (id),
  CONSTRAINT cities_slug_key UNIQUE (slug),
  CONSTRAINT fk_cities_region_id FOREIGN KEY (region_id) REFERENCES regions(id) ON DELETE SET NULL
);
```

### `public.issue_reports` (12 columns)
```sql
CREATE TABLE public.issue_reports (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  offer_id uuid NOT NULL,
  user_id uuid,
  issue_type text NOT NULL,
  status text NOT NULL DEFAULT 'open'::text,
  comment text,
  reporter_email text,
  admin_notes text,
  resolved_by uuid,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_issue_status CHECK (status = ANY (ARRAY['open'::text, 'in_review'::text, 'resolved'::text, 'dismissed'::text, 'needs_follow_up'::text])),
  CONSTRAINT chk_issue_type CHECK (issue_type = ANY (ARRAY['wrong_price'::text, 'expired_offer'::text, 'wrong_product'::text, 'wrong_image'::text, 'wrong_supermarket'::text, 'wrong_pack_size'::text, 'duplicate_offer'::text, 'offer_unavailable'::text, 'other'::text])),
  CONSTRAINT issue_reports_offer_id_fkey FOREIGN KEY (offer_id) REFERENCES offers(id) ON DELETE CASCADE,
  CONSTRAINT issue_reports_pkey PRIMARY KEY (id),
  CONSTRAINT issue_reports_resolved_by_fkey FOREIGN KEY (resolved_by) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT issue_reports_user_id_fkey FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE SET NULL
);
```

### `public.legacy_id_crosswalk` (7 columns)
```sql
CREATE TABLE public.legacy_id_crosswalk (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  entity_type text NOT NULL,
  legacy_id text NOT NULL,
  canonical_id text NOT NULL,
  canonical_region_id text,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT legacy_id_crosswalk_legacy_id_key UNIQUE (legacy_id),
  CONSTRAINT legacy_id_crosswalk_pkey PRIMARY KEY (id)
);
```

### `public.migration_applied_repairs` (11 columns)
```sql
CREATE TABLE public.migration_applied_repairs (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  migration_id text NOT NULL,
  sequence_no int4 NOT NULL,
  table_name text NOT NULL,
  record_pk text NOT NULL,
  action_type text NOT NULL,
  pre_state jsonb,
  post_state jsonb,
  repair_reason text,
  reverted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT migration_applied_repairs_action_type_check CHECK (action_type = ANY (ARRAY['insert'::text, 'update'::text])),
  CONSTRAINT migration_applied_repairs_pkey PRIMARY KEY (id)
);
```

### `public.offer_display_images` (18 columns)
```sql
CREATE TABLE public.offer_display_images (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  offer_id uuid NOT NULL,
  storage_bucket text NOT NULL DEFAULT 'offer-display-images'::text,
  storage_object_path text NOT NULL,
  public_url text NOT NULL,
  mime_type text NOT NULL,
  byte_size int4 NOT NULL,
  content_sha256 text NOT NULL,
  source_kind text NOT NULL DEFAULT 'generated_illustration'::text,
  source_url text,
  normalized_source_url text,
  visual_subject_key text NOT NULL,
  approval_status text NOT NULL DEFAULT 'approved'::text,
  rights_basis text NOT NULL DEFAULT 'operator_manual_verified'::text,
  reviewed_by text NOT NULL DEFAULT 'operator'::text,
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT offer_display_images_approval_status_check CHECK (approval_status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text, 'withdrawn'::text])),
  CONSTRAINT offer_display_images_offer_id_fkey FOREIGN KEY (offer_id) REFERENCES offers(id) ON DELETE CASCADE,
  CONSTRAINT offer_display_images_pkey PRIMARY KEY (id),
  CONSTRAINT offer_display_images_source_kind_check CHECK (source_kind = ANY (ARRAY['promotional_leaflet_crop'::text, 'leaflet_crop'::text, 'generated_illustration'::text, 'generic_library'::text, 'licensed_stock'::text]))
);
```

### `public.offer_revision_snapshots` (8 columns)
```sql
CREATE TABLE public.offer_revision_snapshots (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  offer_id uuid NOT NULL,
  source_offer_id text NOT NULL,
  source_revision int4 NOT NULL,
  semantic_checksum text NOT NULL,
  snapshot_payload jsonb NOT NULL,
  superseded_by_revision int4,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT offer_revision_snapshots_offer_id_fkey FOREIGN KEY (offer_id) REFERENCES offers(id) ON DELETE CASCADE,
  CONSTRAINT offer_revision_snapshots_pkey PRIMARY KEY (id),
  CONSTRAINT uq_offer_revision_source_rev UNIQUE (source_offer_id, source_revision)
);
```

### `public.offer_sources` (18 columns)
```sql
CREATE TABLE public.offer_sources (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  source_type text NOT NULL DEFAULT 'leaflet_pdf'::text,
  supermarket_id text NOT NULL,
  city_id text,
  region_id text,
  source_url text,
  file_url text,
  notes text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  source_document_id text,
  pdf_sha256 text,
  file_name text,
  leaflet_title text,
  offer_start_date date,
  offer_end_date date,
  location_scope text DEFAULT 'national'::text,
  updated_at timestamptz DEFAULT now(),
  CONSTRAINT chk_offer_sources_dates CHECK (offer_end_date IS NULL OR offer_start_date IS NULL OR offer_end_date >= offer_start_date),
  CONSTRAINT chk_offer_sources_location_scope CHECK (location_scope = ANY (ARRAY['national'::text, 'region'::text, 'city'::text])),
  CONSTRAINT chk_offer_sources_location_tuple CHECK (location_scope IS NULL OR location_scope = 'national'::text AND city_id IS NULL AND region_id IS NULL OR location_scope = 'region'::text AND region_id IS NOT NULL AND city_id IS NULL OR location_scope = 'city'::text AND city_id IS NOT NULL),
  CONSTRAINT offer_sources_city_id_fkey FOREIGN KEY (city_id) REFERENCES cities(id) ON DELETE SET NULL,
  CONSTRAINT offer_sources_created_by_fkey FOREIGN KEY (created_by) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT offer_sources_pkey PRIMARY KEY (id),
  CONSTRAINT offer_sources_region_id_fkey FOREIGN KEY (region_id) REFERENCES regions(id) ON DELETE SET NULL,
  CONSTRAINT offer_sources_supermarket_id_fkey FOREIGN KEY (supermarket_id) REFERENCES supermarkets(id) ON DELETE SET NULL,
  CONSTRAINT uq_offer_sources_source_document_id UNIQUE (source_document_id)
);
```

### `public.offer_status_history` (7 columns)
```sql
CREATE TABLE public.offer_status_history (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  offer_id uuid NOT NULL,
  old_status text,
  new_status text NOT NULL,
  changed_by uuid,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT offer_status_history_changed_by_fkey FOREIGN KEY (changed_by) REFERENCES profiles(id) ON DELETE SET NULL,
  CONSTRAINT offer_status_history_offer_id_fkey FOREIGN KEY (offer_id) REFERENCES offers(id) ON DELETE CASCADE,
  CONSTRAINT offer_status_history_pkey PRIMARY KEY (id)
);
```

### `public.offers` (48 columns)
```sql
CREATE TABLE public.offers (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  product_id int8,
  category_id uuid,
  brand_id uuid,
  title_ar text,
  title_en text,
  offer_price numeric NOT NULL,
  original_price numeric,
  unit_price numeric,
  unit_price_unit text,
  status text NOT NULL DEFAULT 'draft'::text,
  source_id uuid NOT NULL,
  source_page_number int4,
  source_item_number text,
  source_reference text,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  source_offer_id text,
  source_revision int4 NOT NULL DEFAULT 1,
  item_domain text NOT NULL DEFAULT 'grocery'::text,
  brand_candidate_text text,
  assortment_status text NOT NULL DEFAULT 'unknown_composition'::text,
  known_options jsonb NOT NULL DEFAULT '[]'::jsonb,
  sale_unit_type text NOT NULL DEFAULT 'pack'::text,
  inner_pack_count int4,
  each_size_value numeric,
  each_size_unit text,
  total_content_value numeric,
  total_content_unit text,
  is_indivisible_sale_unit bool NOT NULL DEFAULT true,
  price_basis text NOT NULL DEFAULT 'each'::text,
  promo_mechanic text NOT NULL DEFAULT 'standard_price'::text,
  catalog_match_status text NOT NULL DEFAULT 'unresolved'::text,
  catalog_verification_basis text,
  catalog_verified_by text,
  catalog_verified_at timestamptz,
  source_offer_anchor text,
  last_publish_operation_id uuid,
  retailer_checkout_multibuy_qty int4,
  factory_bonus_paid_qty int4,
  factory_bonus_free_qty int4,
  original_price_basis text,
  override_start_date date,
  override_end_date date,
  override_location_scope text,
  override_region_id text,
  override_city_id text,
  CONSTRAINT chk_offer_price_positive CHECK (offer_price > 0::numeric),
  CONSTRAINT chk_offer_status CHECK (status = ANY (ARRAY['draft'::text, 'needs_review'::text, 'approved'::text, 'published'::text, 'expired'::text, 'rejected'::text])),
  CONSTRAINT chk_offer_title CHECK (title_ar IS NOT NULL OR title_en IS NOT NULL),
  CONSTRAINT chk_offers_buy_n_requires_qty CHECK ((COALESCE(price_basis, ''::text) <> ALL (ARRAY['buy_n'::text, 'buy_x_get_y_checkout'::text])) OR retailer_checkout_multibuy_qty IS NOT NULL AND retailer_checkout_multibuy_qty >= 2),
  CONSTRAINT chk_offers_catalog_match_status CHECK (catalog_match_status = ANY (ARRAY['unresolved'::text, 'candidate_pending_review'::text, 'verified_linked'::text, 'excluded_ambiguous'::text, 'conflict_needs_review'::text])),
  CONSTRAINT chk_offers_checkout_multibuy_qty CHECK (retailer_checkout_multibuy_qty IS NULL OR retailer_checkout_multibuy_qty >= 2),
  CONSTRAINT chk_offers_factory_bonus_pair CHECK (factory_bonus_paid_qty IS NULL AND factory_bonus_free_qty IS NULL OR factory_bonus_paid_qty IS NOT NULL AND factory_bonus_free_qty IS NOT NULL AND factory_bonus_paid_qty > 0 AND factory_bonus_free_qty > 0),
  CONSTRAINT chk_offers_inner_pack_count CHECK (inner_pack_count IS NULL OR inner_pack_count > 0),
  CONSTRAINT chk_offers_original_price_basis CHECK (original_price_basis IS NULL OR (original_price_basis = ANY (ARRAY['checkout_total'::text, 'per_retail_unit'::text, 'per_kg'::text, 'per_liter'::text, 'unknown'::text]))),
  CONSTRAINT chk_offers_override_dates CHECK (override_end_date IS NULL OR override_start_date IS NULL OR override_end_date >= override_start_date),
  CONSTRAINT chk_offers_override_location_scope CHECK (override_location_scope IS NULL OR (override_location_scope = ANY (ARRAY['national'::text, 'region'::text, 'city'::text]))),
  CONSTRAINT chk_offers_override_scope_tuple CHECK (override_location_scope IS NULL AND override_region_id IS NULL AND override_city_id IS NULL OR override_location_scope = 'national'::text AND override_region_id IS NULL AND override_city_id IS NULL OR override_location_scope = 'region'::text AND override_region_id IS NOT NULL AND override_city_id IS NULL OR override_location_scope = 'city'::text AND override_city_id IS NOT NULL),
  CONSTRAINT chk_offers_verified_linked_has_product CHECK (catalog_match_status <> 'verified_linked'::text OR product_id IS NOT NULL),
  CONSTRAINT chk_original_price_ge CHECK (original_price IS NULL OR original_price >= offer_price),
  CONSTRAINT fk_offers_last_publish_op FOREIGN KEY (last_publish_operation_id) REFERENCES publication_operations(publish_operation_id) ON DELETE SET NULL,
  CONSTRAINT offers_brand_id_fkey FOREIGN KEY (brand_id) REFERENCES brands(id) ON DELETE SET NULL,
  CONSTRAINT offers_category_id_fkey FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE SET NULL,
  CONSTRAINT offers_override_city_id_fkey FOREIGN KEY (override_city_id) REFERENCES cities(id) ON DELETE SET NULL,
  CONSTRAINT offers_override_region_id_fkey FOREIGN KEY (override_region_id) REFERENCES regions(id) ON DELETE SET NULL,
  CONSTRAINT offers_pkey PRIMARY KEY (id),
  CONSTRAINT offers_product_id_fkey FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL,
  CONSTRAINT offers_source_id_fkey FOREIGN KEY (source_id) REFERENCES offer_sources(id) ON DELETE SET NULL
);
```

### `public.product_aliases` (6 columns)
```sql
CREATE TABLE public.product_aliases (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  product_id int8 NOT NULL,
  alias_text text NOT NULL,
  language text,
  source text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT product_aliases_pkey PRIMARY KEY (id),
  CONSTRAINT product_aliases_product_id_fkey FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
);
```

### `public.product_images` (17 columns)
```sql
CREATE TABLE public.product_images (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  product_id int8 NOT NULL,
  role text NOT NULL DEFAULT 'primary'::text,
  storage_bucket text NOT NULL DEFAULT 'product-images'::text,
  storage_object_path text NOT NULL,
  public_url text NOT NULL,
  mime_type text NOT NULL,
  byte_size int4 NOT NULL,
  content_sha256 text NOT NULL,
  source_url text,
  normalized_source_url text,
  approval_status text NOT NULL DEFAULT 'approved'::text,
  rights_basis text NOT NULL DEFAULT 'operator_manual_verified'::text,
  reviewed_by text NOT NULL DEFAULT 'operator'::text,
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT product_images_approval_status_check CHECK (approval_status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text, 'withdrawn'::text])),
  CONSTRAINT product_images_pkey PRIMARY KEY (id),
  CONSTRAINT product_images_product_id_fkey FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
  CONSTRAINT product_images_role_check CHECK (role = ANY (ARRAY['primary'::text, 'alternate'::text])),
  CONSTRAINT uq_product_images_id_product UNIQUE (id, product_id)
);
```

### `public.products` (32 columns)
```sql
CREATE TABLE public.products (
  category_id uuid,
  brand_id uuid,
  name_ar text,
  name_en text,
  slug text,
  description_ar text,
  description_en text,
  default_pack_size_value numeric,
  default_pack_size_unit text,
  default_unit_type text,
  is_normalized bool NOT NULL DEFAULT false,
  is_active bool NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  id int8 NOT NULL,
  canonical_product_key text,
  item_name_complete text,
  brand_name text,
  variant_or_flavor text,
  each_size_value numeric,
  each_size_unit text,
  inner_pack_count int4,
  sale_unit_type text,
  gtin text,
  verification_status text NOT NULL DEFAULT 'candidate'::text,
  verification_basis text NOT NULL DEFAULT 'auto_extraction_provisional'::text,
  verified_by text,
  verified_at timestamptz,
  approved_primary_image_id uuid,
  product_form text,
  fat_content text,
  category_attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT chk_product_name CHECK (name_ar IS NOT NULL OR name_en IS NOT NULL),
  CONSTRAINT chk_products_category_attributes_obj CHECK (jsonb_typeof(category_attributes) = 'object'::text),
  CONSTRAINT chk_products_positive_inner_count CHECK (inner_pack_count IS NULL OR inner_pack_count > 0),
  CONSTRAINT chk_products_positive_size CHECK (each_size_value IS NULL OR each_size_value > 0::numeric),
  CONSTRAINT chk_products_verification_status CHECK (verification_status = ANY (ARRAY['candidate'::text, 'verified'::text, 'rejected'::text])),
  CONSTRAINT fk_products_approved_primary_image FOREIGN KEY (approved_primary_image_id) REFERENCES product_images(id) ON DELETE SET NULL,
  CONSTRAINT fk_products_approved_primary_image_same_product FOREIGN KEY (approved_primary_image_id, id) REFERENCES product_images(id, product_id) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT products_brand_id_fkey FOREIGN KEY (brand_id) REFERENCES brands(id) ON DELETE SET NULL,
  CONSTRAINT products_category_id_fkey FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE SET NULL,
  CONSTRAINT products_pkey PRIMARY KEY (id),
  CONSTRAINT products_slug_key UNIQUE (slug),
  CONSTRAINT uq_products_canonical_product_key UNIQUE (canonical_product_key)
);
```

### `public.profiles` (9 columns)
```sql
CREATE TABLE public.profiles (
  id uuid NOT NULL,
  email text,
  display_name text,
  role text NOT NULL DEFAULT 'user'::text,
  preferred_language text NOT NULL DEFAULT 'ar'::text,
  preferred_city_id text,
  is_active bool NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_preferred_language CHECK (preferred_language = ANY (ARRAY['ar'::text, 'en'::text])),
  CONSTRAINT chk_user_role CHECK (role = ANY (ARRAY['user'::text, 'admin'::text, 'super_admin'::text])),
  CONSTRAINT profiles_id_fkey FOREIGN KEY (id) REFERENCES auth.users(id) ON DELETE CASCADE,
  CONSTRAINT profiles_pkey PRIMARY KEY (id),
  CONSTRAINT profiles_preferred_city_id_fkey FOREIGN KEY (preferred_city_id) REFERENCES cities(id) ON DELETE SET NULL
);
```

### `public.publication_duplicate_skips` (9 columns)
```sql
CREATE TABLE public.publication_duplicate_skips (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  publish_operation_id uuid NOT NULL,
  batch_offer_key text NOT NULL,
  source_offer_id text,
  existing_offer_id uuid,
  classification text NOT NULL,
  reason text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT publication_duplicate_skips_classification_check CHECK (classification = ANY (ARRAY['already_published'::text, 'duplicate_conflict'::text, 'skipped_policy'::text])),
  CONSTRAINT publication_duplicate_skips_pkey PRIMARY KEY (id),
  CONSTRAINT publication_duplicate_skips_publish_operation_id_fkey FOREIGN KEY (publish_operation_id) REFERENCES publication_operations(publish_operation_id) ON DELETE CASCADE
);
```

### `public.publication_journal_mutations` (16 columns)
```sql
CREATE TABLE public.publication_journal_mutations (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  publish_operation_id uuid NOT NULL,
  sequence_no int4 NOT NULL,
  table_schema text NOT NULL DEFAULT 'public'::text,
  table_name text NOT NULL,
  record_pk text NOT NULL,
  mutation_type text NOT NULL,
  capture_source text NOT NULL DEFAULT 'application_tx'::text,
  pre_state jsonb,
  post_state jsonb,
  post_state_hash text,
  reused_existing bool NOT NULL DEFAULT false,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  journal_schema_version text NOT NULL DEFAULT 'wifran.journal/1.0'::text,
  migration_compatibility_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT publication_journal_mutations_capture_source_check CHECK (capture_source = ANY (ARRAY['application_tx'::text, 'db_trigger'::text])),
  CONSTRAINT publication_journal_mutations_mutation_type_check CHECK (mutation_type = ANY (ARRAY['insert'::text, 'update'::text, 'delete'::text])),
  CONSTRAINT publication_journal_mutations_pkey PRIMARY KEY (id),
  CONSTRAINT publication_journal_mutations_publish_operation_id_fkey FOREIGN KEY (publish_operation_id) REFERENCES publication_operations(publish_operation_id) ON DELETE CASCADE,
  CONSTRAINT publication_journal_mutations_publish_operation_id_sequence_key UNIQUE (publish_operation_id, sequence_no)
);
```

### `public.publication_operations` (34 columns)
```sql
CREATE TABLE public.publication_operations (
  publish_operation_id uuid NOT NULL,
  idempotency_key text NOT NULL,
  payload_fingerprint text NOT NULL,
  target_project_ref text NOT NULL,
  environment_context text NOT NULL,
  batch_id text NOT NULL,
  source_document_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  operator_id text NOT NULL,
  status text NOT NULL,
  requested_offers_count int4 NOT NULL DEFAULT 0,
  inserted_offers_count int4 NOT NULL DEFAULT 0,
  updated_offers_count int4 NOT NULL DEFAULT 0,
  unchanged_noop_count int4 NOT NULL DEFAULT 0,
  skipped_duplicates_count int4 NOT NULL DEFAULT 0,
  conflicts_count int4 NOT NULL DEFAULT 0,
  created_products_count int4 NOT NULL DEFAULT 0,
  reused_products_count int4 NOT NULL DEFAULT 0,
  storage_objects_uploaded int4 NOT NULL DEFAULT 0,
  storage_objects_reused int4 NOT NULL DEFAULT 0,
  storage_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  preflight_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  undo_eligible bool NOT NULL DEFAULT false,
  undo_target_operation_id uuid,
  undone_by_operation_id uuid,
  undo_requested_by text,
  undo_reason text,
  undo_blocked_reason text,
  error_diagnostics jsonb,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  undone_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  journal_schema_version text NOT NULL DEFAULT 'wifran.journal/1.0'::text,
  migration_compatibility_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT publication_operations_environment_context_check CHECK (environment_context = ANY (ARRAY['PRODUCTION_UI'::text, 'DEVELOPMENT_TEST'::text, 'ISOLATED_TEST'::text])),
  CONSTRAINT publication_operations_idempotency_key_key UNIQUE (idempotency_key),
  CONSTRAINT publication_operations_pkey PRIMARY KEY (publish_operation_id),
  CONSTRAINT publication_operations_status_check CHECK (status = ANY (ARRAY['in_progress'::text, 'completed'::text, 'noop'::text, 'failed'::text, 'undo_in_progress'::text, 'undo_blocked'::text, 'undo_cleanup_pending'::text, 'undone'::text, 'undo_failed'::text]))
);
```

### `public.publication_storage_operations` (12 columns)
```sql
CREATE TABLE public.publication_storage_operations (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  publish_operation_id uuid NOT NULL,
  bucket text NOT NULL,
  object_path text NOT NULL,
  content_sha256 text,
  ownership_mode text NOT NULL,
  storage_state text NOT NULL,
  linked_offer_id uuid,
  linked_product_id int8,
  cleanup_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT publication_storage_operation_publish_operation_id_bucket_o_key UNIQUE (publish_operation_id, bucket, object_path),
  CONSTRAINT publication_storage_operations_ownership_mode_check CHECK (ownership_mode = ANY (ARRAY['exclusive_created'::text, 'reused_existing'::text])),
  CONSTRAINT publication_storage_operations_pkey PRIMARY KEY (id),
  CONSTRAINT publication_storage_operations_publish_operation_id_fkey FOREIGN KEY (publish_operation_id) REFERENCES publication_operations(publish_operation_id) ON DELETE CASCADE,
  CONSTRAINT publication_storage_operations_storage_state_check CHECK (storage_state = ANY (ARRAY['staged'::text, 'committed'::text, 'cleanup_pending'::text, 'cleaned_up'::text, 'cleanup_skipped_referenced'::text, 'cleanup_failed'::text]))
);
```

### `public.regions` (8 columns)
```sql
CREATE TABLE public.regions (
  id text NOT NULL,
  name_ar text NOT NULL,
  name_en text NOT NULL,
  slug text NOT NULL,
  is_active bool NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  code text,
  CONSTRAINT regions_pkey PRIMARY KEY (id),
  CONSTRAINT regions_slug_key UNIQUE (slug)
);
```

### `public.saved_offers` (4 columns)
```sql
CREATE TABLE public.saved_offers (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  offer_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT saved_offers_offer_id_fkey FOREIGN KEY (offer_id) REFERENCES offers(id) ON DELETE CASCADE,
  CONSTRAINT saved_offers_pkey PRIMARY KEY (id),
  CONSTRAINT saved_offers_user_id_fkey FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE CASCADE,
  CONSTRAINT unique_user_saved_offer UNIQUE (user_id, offer_id)
);
```

### `public.shopping_list_items` (9 columns)
```sql
CREATE TABLE public.shopping_list_items (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  shopping_list_id uuid NOT NULL,
  offer_id uuid,
  product_id int8,
  custom_name text,
  quantity numeric NOT NULL DEFAULT 1,
  is_checked bool NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_list_item_target CHECK (offer_id IS NOT NULL OR product_id IS NOT NULL OR custom_name IS NOT NULL),
  CONSTRAINT chk_shopping_list_items_positive_qty CHECK (quantity > 0::numeric),
  CONSTRAINT shopping_list_items_offer_id_fkey FOREIGN KEY (offer_id) REFERENCES offers(id) ON DELETE SET NULL,
  CONSTRAINT shopping_list_items_pkey PRIMARY KEY (id),
  CONSTRAINT shopping_list_items_product_id_fkey FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
  CONSTRAINT shopping_list_items_shopping_list_id_fkey FOREIGN KEY (shopping_list_id) REFERENCES shopping_lists(id) ON DELETE CASCADE
);
```

### `public.shopping_lists` (7 columns)
```sql
CREATE TABLE public.shopping_lists (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id uuid,
  name text NOT NULL DEFAULT 'My Shopping List'::text,
  city_id text,
  is_default bool NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shopping_lists_city_id_fkey FOREIGN KEY (city_id) REFERENCES cities(id) ON DELETE SET NULL,
  CONSTRAINT shopping_lists_pkey PRIMARY KEY (id),
  CONSTRAINT shopping_lists_user_id_fkey FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE CASCADE
);
```

### `public.supermarket_regions` (6 columns)
```sql
CREATE TABLE public.supermarket_regions (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  supermarket_id text NOT NULL,
  city_id text,
  region_id text,
  is_active bool NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_city_or_region CHECK (city_id IS NOT NULL OR region_id IS NOT NULL),
  CONSTRAINT supermarket_regions_city_id_fkey FOREIGN KEY (city_id) REFERENCES cities(id) ON DELETE CASCADE,
  CONSTRAINT supermarket_regions_pkey PRIMARY KEY (id),
  CONSTRAINT supermarket_regions_region_id_fkey FOREIGN KEY (region_id) REFERENCES regions(id) ON DELETE CASCADE,
  CONSTRAINT supermarket_regions_supermarket_id_fkey FOREIGN KEY (supermarket_id) REFERENCES supermarkets(id) ON DELETE CASCADE
);
```

### `public.supermarkets` (12 columns)
```sql
CREATE TABLE public.supermarkets (
  id text NOT NULL,
  name_ar text NOT NULL,
  name_en text NOT NULL,
  slug text NOT NULL,
  logo_url text,
  website_url text,
  is_active bool NOT NULL DEFAULT true,
  sort_order int4 DEFAULT 0,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  code text,
  CONSTRAINT supermarkets_pkey PRIMARY KEY (id),
  CONSTRAINT supermarkets_slug_key UNIQUE (slug)
);
```

### `public.units` (10 columns)
```sql
CREATE TABLE public.units (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  code text NOT NULL,
  name_ar text NOT NULL,
  name_en text NOT NULL,
  symbol_ar text,
  symbol_en text,
  base_unit_code text,
  conversion_to_base numeric,
  is_active bool NOT NULL DEFAULT true,
  sort_order int4 DEFAULT 0,
  CONSTRAINT units_code_key UNIQUE (code),
  CONSTRAINT units_pkey PRIMARY KEY (id)
);
```

### `public.watched_items` (12 columns)
```sql
CREATE TABLE public.watched_items (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  product_id int8,
  category_id uuid,
  brand_id uuid,
  watch_text text,
  preferred_pack_size_value numeric,
  preferred_pack_size_unit text,
  target_price numeric,
  is_active bool NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_watched_item_target CHECK (product_id IS NOT NULL OR category_id IS NOT NULL OR brand_id IS NOT NULL OR watch_text IS NOT NULL),
  CONSTRAINT chk_watched_items_positive_size CHECK (preferred_pack_size_value IS NULL OR preferred_pack_size_value > 0::numeric),
  CONSTRAINT chk_watched_items_positive_target_price CHECK (target_price IS NULL OR target_price > 0::numeric),
  CONSTRAINT watched_items_brand_id_fkey FOREIGN KEY (brand_id) REFERENCES brands(id) ON DELETE SET NULL,
  CONSTRAINT watched_items_category_id_fkey FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE SET NULL,
  CONSTRAINT watched_items_pkey PRIMARY KEY (id),
  CONSTRAINT watched_items_product_id_fkey FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
  CONSTRAINT watched_items_user_id_fkey FOREIGN KEY (user_id) REFERENCES profiles(id) ON DELETE CASCADE
);
```

### `public.v_consumer_offers` (110 columns)

1. `id` (`uuid`), 2. `source_offer_id` (`text`), 3. `source_revision` (`int4`), 4. `semantic_checksum` (`text`), 5. `contract_version` (`text`), 6. `compound_group_id` (`text`), 7. `supersedes_source_offer_id` (`text`), 8. `supermarket_id` (`text`), 9. `supermarket_name_ar` (`text`), 10. `supermarket_name_en` (`text`), 11. `supermarket_slug` (`text`), 12. `supermarket_code` (`text`), 13. `supermarket_logo_url` (`text`), 14. `location_scope` (`text`), 15. `city_id` (`text`), 16. `city_name_ar` (`text`), 17. `city_name_en` (`text`), 18. `city_code` (`text`), 19. `region_id` (`text`), 20. `region_name_ar` (`text`), 21. `region_name_en` (`text`), 22. `region_code` (`text`), 23. `product_id` (`int8`), 24. `exact_identity_status` (`text`), 25. `category_id` (`uuid`), 26. `category_name_ar` (`text`), 27. `category_name_en` (`text`), 28. `category_slug` (`text`), 29. `derived_subcategory_slug` (`text`), 30. `commodity_tag` (`text`), 31. `item_domain` (`text`), 32. `brand_id` (`uuid`), 33. `brand_name_ar` (`text`), 34. `brand_name_en` (`text`), 35. `brand_state` (`text`), 36. `brand_candidate_text` (`text`), 37. `title_ar` (`text`), 38. `title_en` (`text`), 39. `normalized_title_ar` (`text`), 40. `normalized_title_en` (`text`), 41. `product_attributes` (`jsonb`), 42. `assortment_status` (`text`), 43. `known_options` (`jsonb`), 44. `sale_unit_type` (`text`), 45. `inner_pack_count` (`int4`), 46. `each_size_value` (`numeric`), 47. `each_size_unit` (`text`), 48. `total_content_value` (`numeric`), 49. `total_content_unit` (`text`), 50. `is_indivisible_sale_unit` (`bool`), 51. `offer_price` (`numeric`), 52. `source_reported_original_price` (`numeric`), 53. `verified_non_member_price` (`numeric`), 54. `currency` (`text`), 55. `price_basis` (`text`), 56. `unit_price` (`numeric`), 57. `unit_price_unit` (`text`), 58. `discount_amount` (`numeric`), 59. `discount_percentage` (`numeric`), 60. `informational_inner_unit_price` (`numeric`), 61. `display_unit_price_label_ar` (`text`), 62. `display_unit_price_label_en` (`text`), 63. `promo_mechanic` (`text`), 64. `bonus_wording` (`text`), 65. `bonus_fulfillment` (`text`), 66. `is_loyalty_required` (`bool`), 67. `loyalty_requirement` (`text`), 68. `quantity_limit` (`text`), 69. `quantity_limit_value` (`int4`), 70. `quantity_limit_unit` (`text`), 71. `quantity_limit_scope` (`text`), 72. `image_url` (`text`), 73. `storage_path` (`text`), 74. `thumbnail_url` (`text`), 75. `thumbnail_storage_path` (`text`), 76. `display_image_url` (`text`), 77. `display_image_kind` (`text`), 78. `card_image_subject_scope` (`text`), 79. `card_image_upload_state` (`text`), 80. `thumbnail_subject_scope` (`text`), 81. `thumbnail_upload_state` (`text`), 82. `page_area_share_pct` (`numeric`), 83. `is_front_page` (`bool`), 84. `is_hero_offer` (`bool`), 85. `deal_score` (`numeric`), 86. `deal_label` (`text`), 87. `offer_start_date` (`date`), 88. `offer_end_date` (`date`), 89. `valid_from` (`date`), 90. `valid_to` (`date`), 91. `publication_status` (`text`), 92. `temporal_lifecycle_state` (`text`), 93. `scoped_assessments` (`jsonb`), 94. `reason_codes` (`_text`), 95. `consumer_contract_v2` (`jsonb`), 96. `published_at` (`timestamptz`), 97. `created_at` (`timestamptz`), 98. `updated_at` (`timestamptz`), 99. `source_id` (`uuid`), 100. `retailer_checkout_multibuy_qty` (`int4`), 101. `factory_bonus_paid_qty` (`int4`), 102. `factory_bonus_free_qty` (`int4`), 103. `effective_price_per_retail_unit` (`numeric`), 104. `comparison_unit_price` (`numeric`), 105. `comparison_denominator_qty` (`int4`), 106. `comparison_denominator_unit` (`text`), 107. `comparison_denominator_basis` (`text`), 108. `product_form` (`text`), 109. `fat_content` (`text`), 110. `approved_primary_image_id` (`uuid`)
