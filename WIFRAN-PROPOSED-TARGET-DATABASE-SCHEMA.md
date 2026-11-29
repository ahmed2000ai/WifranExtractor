# WIFRAN — PROPOSED TARGET DATABASE SCHEMA (DESIGN ARTIFACT ONLY)

> [!CAUTION]
> **NON-EXECUTABLE ARCHITECTURAL DESIGN DOCUMENT — DO NOT APPLY TO LIVE DATABASES.**
> This document defines the proposed **Option A+ (Focused Normalization with Authoritative Fact Ownership & Compatibility Read Models)** target PostgreSQL schema for Wifran. All SQL snippets below are illustrative design specifications only and require explicit Architect approval, phased migration scripts, and offline/DEV verification before any database mutation.

---

## 1. Architectural Ownership Matrix

Every material business fact in Wifran is assigned exactly **one authoritative write-side owner**:

| Business Domain | Authoritative Owner Table | What It Owns | What Must NOT Duplicate It |
|---|---|---|---|
| **Retailer Identity** | `public.supermarkets` | Canonical bilingual names (`name_en`, `name_ar`), `slug`, `code`, `logo_url`, `website_url`, `is_active` | `offers`, `offer_sources` (only hold FKs / `supermarkets` owns names) |
| **Retailer Operating Footprint** | `public.supermarket_regions` | Where a supermarket chain physically operates (cities / Wifran commercial regions) | `offer_sources` or `offers` (a leaflet default `national` must not fabricate branch presence) |
| **Geography Master** | `public.regions`, `public.cities` | Wifran's 5 commercial promotional regions (`CENT`, `WEST`, `EAST`, `SOUT`, `NORT`) and 25 cities (`cities.region_id` -> `regions.id`) | `offers.region_id` when `city_id` is chosen (derivable from `cities.region_id`) |
| **Leaflet Edition & Source PDF** | `public.offer_sources` + `public.offer_source_locations` | Supermarket owner, campaign dates (`offer_start_date`, `offer_end_date`), default geographic scope (`location_scope`, `region_id`, `city_id`, or multi-scope junction), `leaflet_title`, `source_document_id`, `pdf_sha256`, `file_name` | `offers` must inherit these via `source_id NOT NULL` rather than unconditionally duplicating them |
| **Canonical Product SKU** | `public.products` | Brand (`brand_id`), category (`category_id`), `name_en`/`name_ar`, `variant_or_flavor`, `product_form`, `fat_content`, manufacturer packaging (`each_size_value`, `each_size_unit`, `inner_pack_count`, `sale_unit_type`), `gtin`, `canonical_product_key`, verification tier (`verification_status`, `verification_basis`), `approved_primary_image_id` | Offers (must not mutate canonical SKU specs to match temporary promos) |
| **Brand & Unit Taxonomies** | `public.brands`, `public.brand_aliases`, `public.categories`, `public.units` | Canonical brand records & diacritic/bilingual aliases, acyclic category tree, measurement conversion factors (`units.code`) | Raw text casing/accent variants (`Président` vs `President`, `'l'`/`'L'` vs `'liter'`) |
| **Promotional Offer Terms** | `public.offers` (+ optional `public.offer_location_overrides`) | Offer-level advertised titles (`title_ar`, `title_en`), `offer_price`, flyer `original_price`, `verified_non_member_price`, `price_basis`, `promo_mechanic`, `retailer_checkout_multibuy_qty`, `factory_bonus_paid_qty`, `factory_bonus_free_qty`, `bonus_wording`, `bonus_fulfillment`, `loyalty_requirement`, `loyalty_program_name`, `quantity_limit_*`, `assortment_status`, `known_options`, `compound_group_id`, `catalog_match_status`, `source_offer_id`, `source_revision`, nullable date/scope **exceptions** (`override_*`) | Must NOT store checkout multibuy `N` in `inner_pack_count`, must NOT compute `unit_price` ignoring checkout `N`, and must NOT hide conditional/loyalty/bonus fields |
| **Visual Assets** | `public.product_images`, `public.offer_display_images` (Phase 2: backed by `public.media_assets`) | Approved consumer-facing public objects (`product-images`, `offer-display-images`) and SHA-256 provenance; `products.default_image_url` retired as a competing writer | Never expose private `offer-images` crops or signed URLs in public columns |
| **Publication, Revision & Undo** | `public.publication_operations`, `public.publication_journal_mutations`, `public.publication_storage_operations`, `public.publication_duplicate_skips`, `public.offer_revision_snapshots`, `public.offer_status_history` | Transaction idempotency, versioned `pre_state`/`post_state` (`journal_schema_version`), storage ref-count cleanup, revision snapshots, lifecycle transitions | Must never alter historical journal rows post-write |
| **Consumer Read Contract** | `public.v_consumer_offers` | Flattened bilingual consumer DTO resolving parent leaflet inheritance (`COALESCE(o.override_*, os.*)`), brand/category fallbacks, derived discounts, safe `unit_price`, image precedence (`odi > pi`), and capability flags | Never stores redundant base-table state |

---

## 2. Entity Relationship Diagrams (Mermaid)

### 2.1 Core Commercial Data (Retailers, Leaflets, Geography & Offers)

```mermaid
erDiagram
    SUPERMARKETS ||--o{ SUPERMARKET_REGIONS : "operates_in"
    REGIONS ||--o{ CITIES : "groups"
    REGIONS ||--o{ SUPERMARKET_REGIONS : "covers_region"
    CITIES ||--o{ SUPERMARKET_REGIONS : "covers_city"

    SUPERMARKETS ||--o{ OFFER_SOURCES : "publishes_leaflet"
    REGIONS ||--o{ OFFER_SOURCES : "default_region"
    CITIES ||--o{ OFFER_SOURCES : "default_city"
    OFFER_SOURCES ||--o{ OFFER_SOURCE_LOCATIONS : "multi_scope_coverage"
    REGIONS ||--o{ OFFER_SOURCE_LOCATIONS : "targets_region"
    CITIES ||--o{ OFFER_SOURCE_LOCATIONS : "targets_city"

    OFFER_SOURCES ||--|{ OFFERS : "contains_offers"
    PRODUCTS ||--o{ OFFERS : "matched_by"
    CATEGORIES ||--o{ OFFERS : "non_catalog_category"
    BRANDS ||--o{ OFFERS : "non_catalog_brand"
    UNITS ||--o{ OFFERS : "each_unit_fk"
    REGIONS ||--o{ OFFERS : "exception_region"
    CITIES ||--o{ OFFERS : "exception_city"
    OFFERS ||--o{ OFFER_LOCATION_OVERRIDES : "multi_scope_exception"
    REGIONS ||--o{ OFFER_LOCATION_OVERRIDES : "override_region"
    CITIES ||--o{ OFFER_LOCATION_OVERRIDES : "override_city"

    SUPERMARKETS {
        text id PK
        text name_en
        text name_ar
        text slug UK
        text code UK
        boolean is_active
    }
    OFFER_SOURCES {
        uuid id PK
        text supermarket_id FK
        text source_type
        text source_document_id UK
        text pdf_sha256
        text leaflet_title
        date offer_start_date
        date offer_end_date
        text location_scope
        text region_id FK
        text city_id FK
        integer edition_revision
    }
    OFFERS {
        uuid id PK
        uuid source_id FK
        bigint product_id FK
        text source_offer_id UK
        integer source_revision
        numeric offer_price
        numeric original_price
        numeric verified_non_member_price
        text price_basis
        text promo_mechanic
        integer inner_pack_count
        integer retailer_checkout_multibuy_qty
        numeric each_size_value
        text each_size_unit FK
        text loyalty_requirement
        integer factory_bonus_paid_qty
        integer factory_bonus_free_qty
        date override_start_date
        date override_end_date
        text override_location_scope
        text override_region_id FK
        text override_city_id FK
        text status
    }
```

### 2.2 Product Identity, Taxonomy & Visual Media

```mermaid
erDiagram
    BRANDS ||--o{ BRAND_ALIASES : "has_aliases"
    BRANDS ||--o{ PRODUCTS : "brands"
    CATEGORIES ||--o{ CATEGORIES : "parent_category"
    CATEGORIES ||--o{ PRODUCTS : "categorizes"
    UNITS ||--o{ CATEGORIES : "default_unit"
    UNITS ||--o{ PRODUCTS : "each_unit_fk"

    PRODUCTS ||--o{ PRODUCT_ALIASES : "searchable_by"
    PRODUCTS ||--o{ PRODUCT_IMAGES : "has_images"
    PRODUCTS |o--o| PRODUCT_IMAGES : "approved_primary_image_id"
    OFFERS ||--o{ OFFER_DISPLAY_IMAGES : "has_display_image"

    MEDIA_ASSETS ||--o{ PRODUCT_IMAGES : "phase2_asset_ref"
    MEDIA_ASSETS ||--o{ OFFER_DISPLAY_IMAGES : "phase2_asset_ref"

    BRANDS {
        uuid id PK
        text name_en
        text name_ar
        text normalized_key UK
        text slug UK
    }
    PRODUCTS {
        bigint id PK
        uuid brand_id FK
        uuid category_id FK
        text canonical_product_key UK
        text gtin UK
        text name_en
        text name_ar
        text variant_or_flavor
        text product_form
        text fat_content
        numeric each_size_value
        text each_size_unit FK
        integer inner_pack_count
        text sale_unit_type
        text verification_status
        text verification_basis
        uuid approved_primary_image_id FK
    }
    PRODUCT_IMAGES {
        uuid id PK
        bigint product_id FK
        uuid asset_id FK
        text role
        text approval_status
        text storage_bucket
        text storage_object_path
        text content_sha256
    }
    OFFER_DISPLAY_IMAGES {
        uuid id PK
        uuid offer_id FK
        uuid asset_id FK
        text source_kind
        text approval_status
        text visual_subject_key
        text storage_bucket
        text storage_object_path
        text content_sha256
    }
    MEDIA_ASSETS {
        uuid id PK
        text content_sha256 UK
        text storage_bucket
        text storage_object_path
        text mime_type
        integer byte_size
        boolean is_public
    }
```

### 2.3 Publication, Revision History & Rollback Architecture

```mermaid
erDiagram
    PUBLICATION_OPERATIONS ||--o{ PUBLICATION_JOURNAL_MUTATIONS : "logs_mutations"
    PUBLICATION_OPERATIONS ||--o{ PUBLICATION_STORAGE_OPERATIONS : "logs_storage"
    PUBLICATION_OPERATIONS ||--o{ PUBLICATION_DUPLICATE_SKIPS : "logs_skips"
    PUBLICATION_OPERATIONS ||--o{ OFFERS : "last_publish_op"
    PUBLICATION_OPERATIONS ||--o| PUBLICATION_OPERATIONS : "undone_by"

    OFFERS ||--o{ OFFER_REVISION_SNAPSHOTS : "snapshots"
    OFFERS ||--o{ OFFER_STATUS_HISTORY : "status_transitions"
    PROFILES ||--o{ AUDIT_LOGS : "actors"

    PUBLICATION_OPERATIONS {
        uuid publish_operation_id PK
        text idempotency_key UK
        text payload_fingerprint
        text environment_context
        text status
        integer journal_schema_version
        boolean undo_eligible
        uuid undo_target_operation_id FK
        uuid undone_by_operation_id FK
    }
    PUBLICATION_JOURNAL_MUTATIONS {
        uuid id PK
        uuid publish_operation_id FK
        integer sequence_no
        integer journal_schema_version
        text table_name
        text record_pk
        text mutation_type
        jsonb pre_state
        jsonb post_state
        text post_state_hash
    }
    OFFER_REVISION_SNAPSHOTS {
        uuid id PK
        uuid offer_id FK
        text source_offer_id
        integer source_revision
        text semantic_checksum
        jsonb snapshot_payload
        integer superseded_by_revision
    }
```

### 2.4 Consumer Read Model & User-Owned Entities

```mermaid
erDiagram
    PROFILES ||--o{ SAVED_OFFERS : "bookmarks"
    PROFILES ||--o{ WATCHED_ITEMS : "watches"
    PROFILES ||--o{ SHOPPING_LISTS : "owns_lists"
    PROFILES ||--o{ ISSUE_REPORTS : "submits"
    PROFILES ||--o{ APP_EVENTS : "emits"

    OFFERS ||--o{ SAVED_OFFERS : "bookmarked_in"
    OFFERS ||--o{ ISSUE_REPORTS : "reported_on"
    SHOPPING_LISTS ||--o{ SHOPPING_LIST_ITEMS : "contains"
    OFFERS ||--o{ SHOPPING_LIST_ITEMS : "selected_offer"
    PRODUCTS ||--o{ SHOPPING_LIST_ITEMS : "desired_sku"
    PRODUCTS ||--o{ WATCHED_ITEMS : "watched_sku"
    BRANDS ||--o{ WATCHED_ITEMS : "watched_brand"
    CATEGORIES ||--o{ WATCHED_ITEMS : "watched_cat"
    CITIES ||--o{ SHOPPING_LISTS : "shopping_city"

    PROFILES {
        uuid id PK
        text role
        text preferred_language
        text preferred_city_id FK
        boolean is_active
    }
    SHOPPING_LISTS {
        uuid id PK
        uuid user_id FK
        text name
        text city_id FK
        boolean is_default
    }
    SHOPPING_LIST_ITEMS {
        uuid id PK
        uuid shopping_list_id FK
        uuid offer_id FK
        bigint product_id FK
        text custom_name
        numeric quantity
        boolean is_checked
    }
```

---

## 3. Target Logical Schema & Illustrative SQL Definitions

> [!NOTE]
> **Illustrative Only:** Existing populated tables preserve their primary keys (`supermarkets.id text`, `regions.id text`, `cities.id text`, `products.id bigint`, `offers.id uuid`) to avoid risky foreign-key cascades and Consumer local-storage breakage before launch. Additions/alterations are shown cleanly separated from optional Phase 2 enhancements.

### 3.1 Master Reference & Normalization Tables

```sql
-- ILLUSTRATIVE TARGET SCHEMA (NON-EXECUTABLE DESIGN SPECIFICATION)

-- 1. Supermarkets: enforce bilingual/code discipline without breaking existing text IDs
ALTER TABLE public.supermarkets
  ADD CONSTRAINT uq_supermarkets_code UNIQUE (code), -- partial unique WHERE code IS NOT NULL preferred initially until NOKH/NORI assigned
  ADD CONSTRAINT chk_supermarkets_names_nonempty CHECK (length(btrim(name_en)) > 0 AND length(btrim(name_ar)) > 0);
-- Note: Clean 'Al Nokhba Markets' placeholder name_ar via operator verification before enforcing name_ar <> name_en checks if desired.

-- 2. Cities: enforce authoritative parent commercial region
ALTER TABLE public.cities
  ALTER COLUMN region_id SET NOT NULL;

-- 3. Supermarket Operating Footprint (distinct from promotion applicability!)
-- Add city->region consistency trigger: if city_id IS NOT NULL, region_id MUST equal cities.region_id
CREATE OR REPLACE FUNCTION public.fn_sync_supermarket_region_city()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_city_region text;
BEGIN
  IF NEW.city_id IS NOT NULL THEN
    SELECT region_id INTO v_city_region FROM public.cities WHERE id = NEW.city_id;
    IF v_city_region IS NULL THEN
      RAISE EXCEPTION 'Invalid city_id % in supermarket_regions', NEW.city_id;
    END IF;
    NEW.region_id := v_city_region;
  END IF;
  RETURN NEW;
END;
$$;

-- 4. Units: canonical codes ('kg','g','liter','ml','piece','pack','diaper','wash','capsule')
-- Remediate 'l'->'liter', 'pcs'->'piece' in products/offers before enabling FKs.
ALTER TABLE public.categories
  ADD CONSTRAINT fk_categories_default_unit_type
  FOREIGN KEY (default_unit_type) REFERENCES public.units(code) ON UPDATE CASCADE ON DELETE SET NULL;

-- 5. Categories: prevent self-loops and hierarchy cycles
ALTER TABLE public.categories
  ADD CONSTRAINT chk_categories_no_self_parent CHECK (parent_id IS DISTINCT FROM id);
-- Plus BEFORE INSERT OR UPDATE trigger walking parent chain up to depth 16 to reject cycles.

-- 6. Brands & Brand Aliases (resolves Président vs President and Al Bayt vs AL BAYT drift)
ALTER TABLE public.brands
  ADD COLUMN IF NOT EXISTS normalized_key text; -- lower(unaccent/folded ASCII + normalized Arabic)
CREATE UNIQUE INDEX IF NOT EXISTS uq_brands_normalized_key
  ON public.brands (normalized_key) WHERE normalized_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.brand_aliases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brand_id uuid NOT NULL REFERENCES public.brands(id) ON DELETE CASCADE,
  alias_text text NOT NULL,
  normalized_alias_key text NOT NULL,
  language text CHECK (language IN ('ar', 'en', 'mixed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (brand_id, normalized_alias_key)
);
CREATE INDEX IF NOT EXISTS idx_brand_aliases_norm_key ON public.brand_aliases (normalized_alias_key);
```

### 3.2 Leaflet Editions, Geographic Scope & Physical Source Provenance (`offer_sources`)

**Architectural Decision:** Retain `public.offer_sources` as the single **Leaflet Edition + Source Document** parent entity pre-launch (`Option A+`), removing its redundant columns (`title`, `valid_from`, `valid_to`, `leaflet_id`, `storage_prefix`, `image_count`) once callers migrate. Why NOT split `leaflets` and `source_documents` immediately? Because `99%` of Wifran leaflets have a 1:1 correspondence between a logical leaflet campaign and its canonical PDF SHA-256 (`doc_<sha16>`), and duplicate filenames / partial-page batches already resolve cleanly to one row via `uq_offer_sources_source_document_id`! If a retailer ever issues two *different* PDF scans for the exact same campaign week or a revised PDF, `edition_group_key` + `supersedes_source_id` handles edition chaining cleanly without double-joining every consumer query.

```sql
-- ILLUSTRATIVE TARGET SCHEMA (NON-EXECUTABLE DESIGN SPECIFICATION)

-- Authoritative Leaflet Edition & Source Document table (retaining physical name offer_sources)
CREATE TABLE public.offer_sources_target_blueprint (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_type text NOT NULL DEFAULT 'leaflet_pdf'
    CHECK (source_type IN ('leaflet_pdf', 'manual_entry', 'api_feed')),
  supermarket_id text NOT NULL REFERENCES public.supermarkets(id) ON DELETE RESTRICT,
  source_document_id text NOT NULL UNIQUE,   -- 'doc_' || left(pdf_sha256, 16)
  pdf_sha256 text,                           -- 64-hex SHA-256; NOT NULL when source_type = 'leaflet_pdf'
  file_name text,
  leaflet_title text NOT NULL,               -- replaces duplicate `title`
  offer_start_date date NOT NULL,            -- replaces duplicate `valid_from`
  offer_end_date date NOT NULL,              -- replaces duplicate `valid_to`
  location_scope text NOT NULL DEFAULT 'national'
    CHECK (location_scope IN ('national', 'region', 'city', 'multi_region', 'multi_city')),
  region_id text REFERENCES public.regions(id) ON DELETE RESTRICT,
  city_id text REFERENCES public.cities(id) ON DELETE RESTRICT,
  edition_revision integer NOT NULL DEFAULT 1 CHECK (edition_revision >= 1),
  supersedes_source_id uuid REFERENCES public.offer_sources(id) ON DELETE SET NULL,
  notes text,
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_offer_sources_dates CHECK (offer_end_date >= offer_start_date),
  CONSTRAINT chk_offer_sources_pdf_sha CHECK (source_type <> 'leaflet_pdf' OR pdf_sha256 IS NOT NULL),
  CONSTRAINT chk_offer_sources_location_scope_rules CHECK (
    (location_scope = 'national' AND region_id IS NULL AND city_id IS NULL) OR
    (location_scope = 'region' AND region_id IS NOT NULL AND city_id IS NULL) OR
    (location_scope = 'city' AND city_id IS NOT NULL) OR
    (location_scope IN ('multi_region', 'multi_city') AND region_id IS NULL AND city_id IS NULL)
  )
);

-- Optional multi-region / multi-city leaflet association (populated only when location_scope IN ('multi_region','multi_city'))
CREATE TABLE IF NOT EXISTS public.offer_source_locations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL REFERENCES public.offer_sources(id) ON DELETE CASCADE,
  region_id text REFERENCES public.regions(id) ON DELETE CASCADE,
  city_id text REFERENCES public.cities(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_osl_target CHECK ((region_id IS NOT NULL AND city_id IS NULL) OR (city_id IS NOT NULL AND region_id IS NULL)),
  UNIQUE NULLS NOT DISTINCT (source_id, region_id, city_id)
);
```

### 3.3 Canonical Products & Safe Alias Uniqueness

```sql
-- ILLUSTRATIVE TARGET SCHEMA (NON-EXECUTABLE DESIGN SPECIFICATION)

-- Additions & constraints on public.products
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS product_form text,   -- e.g. 'jar', 'tin', 'squares', 'shredded', 'block', 'bottle'
  ADD COLUMN IF NOT EXISTS fat_content text,    -- e.g. 'full_fat', 'low_fat', 'skim', 'unsalted', 'salted'
  ADD COLUMN IF NOT EXISTS category_attributes jsonb NOT NULL DEFAULT '{}'::jsonb;

-- Strengthen existing columns & constraints on products:
--   each_size_unit -> FK public.units(code) (after normalizing 'l'->'liter', 'pcs'->'piece')
--   gtin -> partial unique WHERE gtin IS NOT NULL
--   canonical_product_key -> deterministic populated key for every active SKU:
--     norm(brand_key)|norm(name_en_or_ar)|norm(variant)|norm(product_form)|norm(fat_content)|each_val|each_unit|inner_pack|sale_unit_type
--   Retire default_pack_size_value, default_pack_size_unit, default_unit_type, is_normalized, item_name_complete, default_image_url in Phase 3.

-- Composite uniqueness safety on approved_primary_image_id:
-- Enforce via composite FK (approved_primary_image_id, id) -> product_images(id, product_id)
-- PLUS trigger rejecting non-approved images:
ALTER TABLE public.product_images
  ADD CONSTRAINT uq_product_images_id_product UNIQUE (id, product_id);

-- Fix product_aliases: scope uniqueness per product (NOT globally!)
DROP INDEX IF EXISTS public.idx_product_aliases_normalized_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_product_aliases_product_norm_key
  ON public.product_aliases (product_id, public.normalize_alias_key(alias_text))
  WHERE public.normalize_alias_key(alias_text) IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_product_aliases_norm_lookup
  ON public.product_aliases (public.normalize_alias_key(alias_text));
```

### 3.4 Offers, Quantity Semantics, Conditional Pricing & Exceptions

This is the **single highest-priority (`P0`) target normalization**:
1. Inherit leaflet defaults (`supermarket_id`, `offer_start_date`, `offer_end_date`, `location_scope`, `region_id`, `city_id`, `source_document_id`, `pdf_sha256`) from `offer_sources` via `source_id NOT NULL`.
2. Support genuine offer-level exceptions cleanly via nullable `override_*` columns on `offers` (`override_start_date`, `override_end_date`, `override_location_scope`, `override_region_id`, `override_city_id`) — avoiding unnecessary sidecar join rows for 99% of uniform leaflet offers, with an optional `offer_location_overrides` junction table if an exception ever targets multiple cities.
3. Explicitly store **`retailer_checkout_multibuy_qty`**, **factory bonus quantities**, **loyalty requirements**, and **customer purchase limits** so Stage C–F regressions (Lurpak 3x100g, Puck 3x108g, Kraft 5+1, loyalty/quantity limits) are eliminated permanently!

```sql
-- ILLUSTRATIVE TARGET SCHEMA (NON-EXECUTABLE DESIGN SPECIFICATION)

-- Target columns on public.offers (showing ownership & additions clearly)
CREATE TABLE public.offers_target_blueprint (
  -- Identity & Parent Links
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id uuid NOT NULL REFERENCES public.offer_sources(id) ON DELETE RESTRICT,
  product_id bigint REFERENCES public.products(id) ON DELETE SET NULL,
  category_id uuid REFERENCES public.categories(id) ON DELETE SET NULL, -- used when product_id IS NULL
  brand_id uuid REFERENCES public.brands(id) ON DELETE SET NULL,       -- used when product_id IS NULL & single-brand

  -- Source Anchor & Revision Provenance (per-offer within leaflet)
  source_offer_id text NOT NULL,
  source_revision integer NOT NULL DEFAULT 1 CHECK (source_revision >= 1),
  source_page_number integer CHECK (source_page_number IS NULL OR source_page_number >= 1),
  source_item_number text,
  source_offer_anchor text,
  compound_group_id text,                                             -- links child offers decomposed from 1 compound flyer card
  last_publish_operation_id uuid REFERENCES public.publication_operations(publish_operation_id) ON DELETE SET NULL,

  -- Commercial Offer Presentation & Matching Evidence
  title_ar text,
  title_en text,
  brand_candidate_text text,
  commodity_tag text,
  item_domain text NOT NULL DEFAULT 'grocery',
  assortment_status text NOT NULL DEFAULT 'unknown_composition'
    CHECK (assortment_status IN ('confirmed_single_sku', 'single_item', 'multiple_variants', 'ambiguous_alternatives', 'unknown_composition')),
  known_options jsonb NOT NULL DEFAULT '[]'::jsonb,

  -- Authoritative Pricing & Checkout Terms
  offer_price numeric(10,2) NOT NULL CHECK (offer_price > 0),
  original_price numeric(10,2) CHECK (original_price IS NULL OR original_price >= offer_price),
  verified_non_member_price numeric(10,2) CHECK (verified_non_member_price IS NULL OR verified_non_member_price > 0),
  currency text NOT NULL DEFAULT 'SAR' CHECK (currency = 'SAR'),
  price_basis text NOT NULL DEFAULT 'each'
    CHECK (price_basis IN ('each', 'per_package', 'per_pack', 'per_kg', 'buy_n', 'buy_x_get_y_checkout', 'bundle', 'unknown')),
  promo_mechanic text NOT NULL DEFAULT 'standard_price'
    CHECK (promo_mechanic IN ('standard_price', 'single_unit', 'price_cut', 'markdown', 'sealed_multipack', 'multi_buy_checkout', 'multi_buy', 'factory_bonus_pack', 'bonus_pack', 'weighed_per_kg', 'bundle')),

  -- Manufacturer Packaging vs Retailer Checkout & Bonus Semantics (STRICT SEPARATION)
  sale_unit_type text NOT NULL DEFAULT 'piece' CHECK (sale_unit_type IN ('piece', 'pack', 'box', 'carton', 'kg', 'bundle')),
  inner_pack_count integer CHECK (inner_pack_count IS NULL OR inner_pack_count > 0),          -- manufacturer inner units (e.g. Kraft 2x480g -> 2; Hide&Seek 6x90g -> 6)
  each_size_value numeric(12,4) CHECK (each_size_value IS NULL OR each_size_value > 0),     -- single inner unit size (e.g. 100 in Lurpak 100g; 90 in Hide&Seek 6x90g)
  each_size_unit text REFERENCES public.units(code) ON UPDATE CASCADE,
  is_indivisible_sale_unit boolean NOT NULL DEFAULT true,
  retailer_checkout_multibuy_qty integer CHECK (retailer_checkout_multibuy_qty IS NULL OR retailer_checkout_multibuy_qty >= 2), -- e.g. 3 for Lurpak "3 Pcs for 18.99"
  factory_bonus_paid_qty integer CHECK (factory_bonus_paid_qty IS NULL OR factory_bonus_paid_qty > 0),                        -- e.g. 5 for Kraft 5+1
  factory_bonus_free_qty integer CHECK (factory_bonus_free_qty IS NULL OR factory_bonus_free_qty > 0),                        -- e.g. 1 for Kraft 5+1
  bonus_wording text,
  bonus_fulfillment text NOT NULL DEFAULT 'not_applicable'
    CHECK (bonus_fulfillment IN ('not_applicable', 'factory_in_pack', 'checkout_free_item')),

  -- Controlled Derived Cache Columns (maintained deterministically by BEFORE INSERT/UPDATE trigger or removed in favor of view)
  unit_price numeric(12,4) CHECK (unit_price IS NULL OR unit_price >= 0),
  unit_price_unit text REFERENCES public.units(code) ON UPDATE CASCADE,

  -- Eligibility & Purchase Limits
  loyalty_requirement text NOT NULL DEFAULT 'none' CHECK (loyalty_requirement IN ('none', 'required', 'unknown')),
  loyalty_program_name text,
  quantity_limit_value integer CHECK (quantity_limit_value IS NULL OR quantity_limit_value > 0),
  quantity_limit_unit text REFERENCES public.units(code) ON UPDATE CASCADE,
  quantity_limit_scope text CHECK (quantity_limit_scope IS NULL OR quantity_limit_scope IN ('per_customer', 'per_invoice', 'per_day', 'per_card')),
  quantity_limit_text text,

  -- Offer-Specific Exceptions (NULL = inherit from parent offer_sources!)
  override_start_date date,
  override_end_date date,
  override_location_scope text CHECK (override_location_scope IS NULL OR override_location_scope IN ('national', 'region', 'city', 'multi_region', 'multi_city')),
  override_region_id text REFERENCES public.regions(id) ON DELETE RESTRICT,
  override_city_id text REFERENCES public.cities(id) ON DELETE RESTRICT,

  -- Matching & Publication Lifecycle
  catalog_match_status text NOT NULL DEFAULT 'unresolved'
    CHECK (catalog_match_status IN ('unresolved', 'candidate_pending_review', 'verified_linked', 'excluded_ambiguous', 'conflict_needs_review')),
  catalog_verification_basis text,
  catalog_verified_by text,
  catalog_verified_at timestamptz,
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'needs_review', 'approved', 'published', 'withdrawn', 'superseded', 'rejected', 'expired')),
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  -- Structural Invariants
  CONSTRAINT chk_offer_title CHECK (NULLIF(btrim(title_ar), '') IS NOT NULL OR NULLIF(btrim(title_en), '') IS NOT NULL),
  CONSTRAINT chk_offer_override_dates CHECK (
    override_start_date IS NULL OR override_end_date IS NULL OR override_end_date >= override_start_date
  ),
  CONSTRAINT chk_offer_override_location_rules CHECK (
    override_location_scope IS NULL OR
    (override_location_scope = 'national' AND override_region_id IS NULL AND override_city_id IS NULL) OR
    (override_location_scope = 'region' AND override_region_id IS NOT NULL AND override_city_id IS NULL) OR
    (override_location_scope = 'city' AND override_city_id IS NOT NULL) OR
    (override_location_scope IN ('multi_region', 'multi_city') AND override_region_id IS NULL AND override_city_id IS NULL)
  ),
  CONSTRAINT chk_offer_buy_n_requires_qty CHECK (
    price_basis NOT IN ('buy_n', 'buy_x_get_y_checkout') OR retailer_checkout_multibuy_qty >= 2
  ),
  CONSTRAINT chk_offer_verified_link_requires_product CHECK (
    catalog_match_status <> 'verified_linked' OR product_id IS NOT NULL
  ),
  CONSTRAINT chk_offer_bonus_pair CHECK (
    (factory_bonus_paid_qty IS NULL AND factory_bonus_free_qty IS NULL) OR
    (factory_bonus_paid_qty IS NOT NULL AND factory_bonus_free_qty IS NOT NULL)
  )
);
```

### 3.5 Images, Media & Phase 2 Unified `media_assets`

- **Immediate Pre-Launch Fix (`P0`/`P1`)**:
  1. Stop writing `products.default_image_url`.
  2. Wire `catalogPublicationService.ts` to populate `products.approved_primary_image_id` from `product_images.id` whenever inserting/reusing a primary approved product image, backed by `uq_product_images_id_product` + composite FK + trigger verifying `approval_status = 'approved'`.
  3. Make `product_images.source_url` and `product_images.normalized_source_url` nullable (decoupled from retired CSV image ingestion).
- **Phase 2 Optional Normalization (`media_assets`)**:
  Once volume grows beyond MVP, extract `(content_sha256 UNIQUE, storage_bucket, storage_object_path, mime_type, byte_size, is_public)` into `public.media_assets`, and reference `asset_id uuid REFERENCES public.media_assets(id)` from `product_images` and `offer_display_images` so storage deduplication and reference-counted garbage collection operate cleanly across buckets.

### 3.6 Publication Journal, Historical Audit & Remaining Tables

- Add `journal_schema_version integer NOT NULL DEFAULT 2` to `public.publication_journal_mutations` and `public.publication_operations` (historical rows written prior to migration default/tag as `1` via backfill metadata or read-side detection based on `post_state ? 'contract_v2'` without altering `pre_state`/`post_state`).
- Add `CONSTRAINT fk_offers_last_publish_op FOREIGN KEY (last_publish_operation_id) REFERENCES public.publication_operations(publish_operation_id) ON DELETE SET NULL`.
- Fix `public.audit_logs.entity_id`: `ALTER COLUMN entity_id TYPE text` (supports `uuid`, `bigint`, and `text` primary keys uniformly).
- Fix `public.offer_status_history`: restrict RLS `SELECT` to `is_admin()` (remove public `true` read policy exposing internal moderation/withdrawal reasons).
- Drop dangling `approve_product_alias_atomic(uuid, text, text, text, boolean)` (and DEV's 4-arg overload) plus unused `build_sanitized_consumer_contract_v2(...)` functions left over from `016`.

---

## 4. Derived Fields & Deterministic Calculation Rules

| Field | Authoritative Inputs | Exact Formula & Unit Conversion | NULL / Unknown / Blocked Rules | Rounding & Display Policy |
|---|---|---|---|---|
| `manufacturer_pack_total_value` | `each_size_value`, `inner_pack_count`, `each_size_unit` | `each_size_value * COALESCE(inner_pack_count, 1)` in `each_size_unit` | NULL if `each_size_value IS NULL` or `each_size_unit IS NULL` or `price_basis = 'per_kg'` without pack | Raw exact numeric; never conflated with checkout multibuy qty |
| `effective_purchase_total_value` | `each_size_value`, `inner_pack_count`, `retailer_checkout_multibuy_qty` | `each_size_value * COALESCE(inner_pack_count, 1) * COALESCE(retailer_checkout_multibuy_qty, 1)` | NULL if `assortment_status IN ('multiple_variants','ambiguous_alternatives')` or `price_basis = 'bundle'` | **Fixes Lurpak 100g x3 -> `300g` and Puck 108g x3 -> `324g`** |
| `effective_unit_price` (`unit_price`) | `offer_price`, `each_size_value`, `each_size_unit` (`units.conversion_to_base`, `units.base_unit_code`), `inner_pack_count`, `retailer_checkout_multibuy_qty`, `price_basis`, `assortment_status` | Convert `effective_purchase_total_value * u.conversion_to_base` (`g->0.001 kg`, `ml->0.001 liter`); `unit_price = offer_price / total_base_qty` when `u.base_unit_code IN ('kg','liter')`; for `per_kg`, `offer_price` (`divisor = 1 kg`) | **MUST BE NULL** (blocked for comparison) when: `assortment_status IN ('multiple_variants','ambiguous_alternatives')`, `price_basis IN ('bundle','unknown')`, `promo_mechanic = 'bundle'`, or `u.base_unit_code = 'piece'` | `ROUND(..., 4)` in DB (`ROUND(..., 2)` in UI labels). Retain `offer_price` untouched as checkout price |
| `effective_price_per_piece` | `offer_price`, `retailer_checkout_multibuy_qty`, `inner_pack_count`, `price_basis`, `assortment_status` | If `price_basis IN ('buy_n','buy_x_get_y_checkout') AND retailer_checkout_multibuy_qty >= 2`: `ROUND(offer_price / retailer_checkout_multibuy_qty, 2)` (e.g. Lurpak `18.99 / 3 = 6.33 SAR/pc`). Else if `inner_pack_count > 1`: informational `ROUND(offer_price / inner_pack_count, 4)` | Must label clearly: *checkout unit price* vs *informational per-inner-unit breakdown (indivisible pack)* | `ROUND(..., 2)` for checkout piece price; never allow partial purchase if `is_indivisible_sale_unit = true` |
| `discount_amount` & `discount_percentage` | `offer_price`, `original_price` | `original_price - offer_price`; `ROUND(((original_price - offer_price) / original_price) * 100, 2)` | NULL whenever `original_price IS NULL` or `original_price <= offer_price` | Treated strictly as **flyer-reported reference savings**, never verified historical price drop unless `verified_non_member_price` exists |
| `effective_valid_from`, `effective_valid_to` | `offers.override_start_date`, `offers.override_end_date`, `offer_sources.offer_start_date`, `offer_sources.offer_end_date` | `COALESCE(o.override_start_date, os.offer_start_date)`, `COALESCE(o.override_end_date, os.offer_end_date)` | Inherited from `offer_sources` by default; `override_*` checked within parent leaflet window (`<= os.offer_end_date`) | Used directly for `Asia/Riyadh` active/upcoming/expired state |
| `effective_location_scope`, `effective_region_id`, `effective_city_id` | `offers.override_*`, `offer_sources.*`, `cities.region_id` | If `o.override_location_scope IS NOT NULL`, use `o.override_*`; else use `os.*`. When city set, derive `region_id = COALESCE(city.region_id, effective_region_id)` | Preserves National leaflet default without altering `supermarket_regions` operating footprint | Consumer query matches city OR parent region OR national |
| `temporal_lifecycle_state` | `effective_valid_from`, `effective_valid_to`, `(now() AT TIME ZONE 'Asia/Riyadh')::date` | `'upcoming'` / `'expired'` / `'active'` | Never computed inside Consumer static cache; always dynamic SQL or query-time Riyadh date | Expired offers remain retained (`status = 'published'` + `temporal_lifecycle_state = 'expired'`) for price intelligence |
| `is_loyalty_required` | `offers.loyalty_requirement` | `o.loyalty_requirement = 'required'` | `'unknown'` MUST preserve `is_loyalty_required = false` while `loyalty_requirement = 'unknown'` prevents "No membership required" claim | Fixes Migration 015 hardcoded `false` regression |
| `effective_image_url` | `offer_display_images` (`approved`), `product_images` (`role='primary'`, `approval_status='approved'`), `products.approved_primary_image_id` | `COALESCE(odi.public_url, pi_primary.public_url)` (`odi` for assorted/non-catalog overrides, `pi_primary` for catalog SKUs) | Never falls back to private `offer-images` or unapproved rows | `products.default_image_url` removed as competing source |

---

## 5. Consumer-Facing View Design (`v_consumer_offers`)

### Key Fixes Over Migration `015`
1. **Security Context (`P0`):** Set `security_invoker = true` (or restrict the view with explicit `WHERE o.status = 'published' AND COALESCE(o.override_start_date, os.offer_start_date) <= (now() AT TIME ZONE 'Asia/Riyadh')::date AND COALESCE(o.override_end_date, os.offer_end_date) >= (now() AT TIME ZONE 'Asia/Riyadh')::date`, while exposing expired historical dev previews strictly via an authenticated/local-dev protected RPC or separate view `v_consumer_historical_offers`!). Currently `security_invoker = false` leaks expired AND upcoming offers on direct `v_consumer_offers` queries via `anon`!
2. **Exact Identity Status Alignment (`P0`):** Keep `exact_identity_status = 'verified_sku'` when `catalog_match_status = 'verified_linked'` and update Consumer App (`presentation.ts:406,895`), OR align Consumer to accept `'verified_sku'` (recommended — keeps DB migration zero-breakage and matches Extractor `catalogPublicationService.ts:2021`).
3. **Restore Conditional / Loyalty / Multibuy / Bonus Projections (`P0`):** Expose `o.retailer_checkout_multibuy_qty`, `o.factory_bonus_paid_qty`, `o.factory_bonus_free_qty`, `o.bonus_wording`, `o.bonus_fulfillment`, `o.loyalty_requirement`, `(o.loyalty_requirement = 'required') AS is_loyalty_required`, `o.loyalty_program_name`, `o.verified_non_member_price`, `o.quantity_limit_text`, `o.quantity_limit_value`, `o.quantity_limit_unit`, `o.quantity_limit_scope`, `o.compound_group_id`, `o.commodity_tag`.
4. **Parent Leaflet Inheritance:** `JOIN public.offer_sources os ON o.source_id = os.id` so `supermarket_id`, `offer_start_date`/`valid_from`, `offer_end_date`/`valid_to`, `location_scope`, `region_id`, and `city_id` all resolve cleanly via `COALESCE(o.override_*, os.*)`.

```sql
-- ILLUSTRATIVE TARGET VIEW DEFINITION (NON-EXECUTABLE DESIGN SPECIFICATION)
CREATE OR REPLACE VIEW public.v_consumer_offers
WITH (security_invoker = true)
AS
WITH resolved_offers AS (
  SELECT
    o.*,
    os.supermarket_id AS effective_supermarket_id,
    os.leaflet_title,
    COALESCE(o.override_start_date, os.offer_start_date) AS effective_start_date,
    COALESCE(o.override_end_date, os.offer_end_date) AS effective_end_date,
    COALESCE(o.override_location_scope, os.location_scope) AS effective_location_scope,
    COALESCE(o.override_city_id, os.city_id) AS effective_city_id,
    CASE
      WHEN COALESCE(o.override_location_scope, os.location_scope) = 'city'
        THEN COALESCE(c_ov.region_id, o.override_region_id, os.region_id)
      ELSE COALESCE(o.override_region_id, os.region_id)
    END AS effective_region_id
  FROM public.offers o
  JOIN public.offer_sources os ON o.source_id = os.id
  LEFT JOIN public.cities c_ov ON c_ov.id = COALESCE(o.override_city_id, os.city_id)
  WHERE o.status = 'published'
)
SELECT
  ro.id,
  ro.source_offer_id,
  ro.source_revision,
  ro.compound_group_id,
  ro.effective_supermarket_id AS supermarket_id,
  s.name_ar AS supermarket_name_ar,
  s.name_en AS supermarket_name_en,
  s.slug AS supermarket_slug,
  s.code AS supermarket_code,
  s.logo_url AS supermarket_logo_url,
  ro.effective_location_scope AS location_scope,
  ro.effective_city_id AS city_id,
  c.name_ar AS city_name_ar,
  c.name_en AS city_name_en,
  c.code AS city_code,
  ro.effective_region_id AS region_id,
  r.name_ar AS region_name_ar,
  r.name_en AS region_name_en,
  r.code AS region_code,
  -- Product visibility & identity masking preserved from Migration 008 & 011
  CASE
    WHEN ro.catalog_match_status = 'verified_linked'
      AND (p.id IS NULL OR (COALESCE(p.verification_status, 'verified') <> 'rejected' AND COALESCE(p.is_active, true) = true))
    THEN ro.product_id
    WHEN ro.catalog_match_status = 'candidate_pending_review'
      AND ro.product_id IS NOT NULL AND p.id IS NOT NULL
      AND p.verification_status IN ('verified', 'candidate')
      AND COALESCE(p.is_active, true) = true
    THEN ro.product_id
    ELSE NULL
  END AS product_id,
  CASE WHEN ro.catalog_match_status = 'verified_linked' THEN 'verified_sku' ELSE 'unresolved' END AS exact_identity_status,
  COALESCE(ro.category_id, p.category_id) AS category_id,
  cat.name_ar AS category_name_ar,
  cat.name_en AS category_name_en,
  cat.slug AS category_slug,
  ro.commodity_tag,
  ro.item_domain,
  COALESCE(ro.brand_id, p.brand_id) AS brand_id,
  b.name_ar AS brand_name_ar,
  COALESCE(b.name_en, NULLIF(btrim(p.brand_name), '')) AS brand_name_en,
  CASE
    WHEN p.id IS NOT NULL AND (b.id IS NOT NULL OR NULLIF(btrim(p.brand_name), '') IS NOT NULL) THEN 'supported'
    WHEN NULLIF(btrim(ro.brand_candidate_text), '') IS NOT NULL THEN 'supported'
    ELSE 'unknown'
  END AS brand_state,
  COALESCE(ro.brand_candidate_text, b.name_en, NULLIF(btrim(p.brand_name), '')) AS brand_candidate_text,
  ro.title_ar,
  ro.title_en,
  ro.assortment_status,
  ro.known_options,
  ro.sale_unit_type,
  ro.inner_pack_count,
  ro.retailer_checkout_multibuy_qty,
  ro.each_size_value,
  ro.each_size_unit,
  -- Derived manufacturer total vs checkout total
  CASE WHEN ro.each_size_value IS NOT NULL THEN ro.each_size_value * COALESCE(ro.inner_pack_count, 1) ELSE NULL END AS total_content_value,
  ro.each_size_unit AS total_content_unit,
  ro.is_indivisible_sale_unit,
  ro.offer_price,
  ro.original_price AS source_reported_original_price,
  ro.verified_non_member_price,
  ro.currency,
  ro.price_basis,
  ro.unit_price,
  ro.unit_price_unit,
  CASE WHEN ro.original_price > ro.offer_price THEN (ro.original_price - ro.offer_price)::numeric(10,2) ELSE NULL END AS discount_amount,
  CASE WHEN ro.original_price > ro.offer_price THEN ROUND(((ro.original_price - ro.offer_price) / ro.original_price) * 100, 2)::numeric(5,2) ELSE NULL END AS discount_percentage,
  CASE
    WHEN ro.price_basis IN ('buy_n', 'buy_x_get_y_checkout') AND ro.retailer_checkout_multibuy_qty >= 2
      THEN ROUND(ro.offer_price / ro.retailer_checkout_multibuy_qty, 2)
    WHEN ro.inner_pack_count > 1
      THEN ROUND(ro.offer_price / ro.inner_pack_count::numeric, 4)
    ELSE NULL
  END AS informational_inner_unit_price,
  ro.promo_mechanic,
  ro.factory_bonus_paid_qty,
  ro.factory_bonus_free_qty,
  ro.bonus_wording,
  ro.bonus_fulfillment,
  (ro.loyalty_requirement = 'required') AS is_loyalty_required,
  ro.loyalty_requirement,
  ro.loyalty_program_name,
  ro.quantity_limit_text AS quantity_limit,
  ro.quantity_limit_value,
  ro.quantity_limit_unit,
  ro.quantity_limit_scope,
  COALESCE(odi.public_url, pi.public_url) AS display_image_url,
  COALESCE(odi.public_url, pi.public_url) AS image_url, -- legacy compat alias
  CASE
    WHEN odi.public_url IS NOT NULL THEN
      CASE WHEN odi.source_kind IN ('promotional_leaflet_crop','leaflet_crop')
            AND ro.assortment_status IN ('single_item','confirmed_single_sku')
            AND ro.product_id IS NOT NULL THEN 'exact_product'
           ELSE 'illustrative' END
    WHEN pi.public_url IS NOT NULL THEN 'exact_product'
    ELSE NULL
  END AS display_image_kind,
  ro.effective_start_date AS offer_start_date,
  ro.effective_end_date AS offer_end_date,
  ro.effective_start_date AS valid_from,
  ro.effective_end_date AS valid_to,
  ro.status AS publication_status,
  CASE
    WHEN (now() AT TIME ZONE 'Asia/Riyadh')::date < ro.effective_start_date THEN 'upcoming'
    WHEN (now() AT TIME ZONE 'Asia/Riyadh')::date > ro.effective_end_date THEN 'expired'
    ELSE 'active'
  END AS temporal_lifecycle_state,
  ro.published_at,
  ro.created_at,
  ro.updated_at
FROM resolved_offers ro
JOIN public.supermarkets s ON ro.effective_supermarket_id = s.id
LEFT JOIN public.products p ON p.id = ro.product_id
LEFT JOIN public.categories cat ON COALESCE(ro.category_id, p.category_id) = cat.id
LEFT JOIN public.brands b ON COALESCE(ro.brand_id, p.brand_id) = b.id
LEFT JOIN public.cities c ON ro.effective_city_id = c.id
LEFT JOIN public.regions r ON ro.effective_region_id = r.id
LEFT JOIN public.product_images pi ON pi.id = p.approved_primary_image_id AND pi.approval_status = 'approved'
LEFT JOIN public.offer_display_images odi ON odi.offer_id = ro.id AND odi.approval_status = 'approved';
```

---

## 6. Proposed Indexes Based on Real Query Patterns

| Index Name / Table | Definition | Query Pattern Served |
|---|---|---|
| `idx_offers_active_feed_keyset` (`offers`) | `(status, source_id, id) WHERE status = 'published'` | Consumer active feed pagination & source join without scanning withdrawn/draft rows |
| `idx_offers_analytics_product_time` (`offers`) | `(product_id, published_at DESC, offer_price) WHERE product_id IS NOT NULL AND status IN ('published','expired')` | Cross-retailer & historical price-trend analytics by SKU |
| `idx_offers_source_page_item` (`offers`) | `(source_id, source_page_number, source_item_number)` | Multi-batch partial leaflet publishing & pre-publication page reconciliation |
| `idx_offer_sources_active_scope` (`offer_sources`) | `(offer_start_date, offer_end_date, location_scope, region_id, city_id, supermarket_id)` | Consumer active-leaflet discovery + date/city/region filtering |
| `idx_offers_secondary_dedup_v2` (`offers`) | `(source_id, product_id, COALESCE(override_start_date, ...))` or `(product_id, source_id)` where `product_id IS NOT NULL` + app-level check across `(supermarket_id, product_id, effective dates)` | Prevents same-SKU duplicate offers within a retailer/date window while allowing multi-retailer & multi-week promos |
| `idx_products_canon_lookup` (`products`) | `UNIQUE (canonical_product_key) WHERE canonical_product_key IS NOT NULL AND is_active = true` | Deterministic SKU deduplication without merging deactivated/rejected historical rows |
| `idx_products_brand_cat_active` (`products`) | `(brand_id, category_id, verification_status) WHERE is_active = true` | Step 4 catalog candidate retrieval & consumer category/brand filtering |
| `idx_product_aliases_norm_lookup` (`product_aliases`) | `(normalize_alias_key(alias_text))` + `UNIQUE (product_id, normalize_alias_key(alias_text))` | Bilingual alias search without false global uniqueness collisions |

---

## 7. Source & Revision Identity Policy

1. **Physical PDF Identity (`source_document_id`, `pdf_sha256`):** Computed deterministically from PDF file SHA-256 (`doc_<first 16 hex>`). Guarantees that **re-processing the same PDF under a different filename** or **publishing pages 67–68 now and pages 69–72 later** resolves to the exact same `offer_sources` row (`uq_offer_sources_source_document_id`).
2. **Offer Card Identity (`source_offer_id` = `<source_document_id>:p<NNN>:<anchor>:<sub_item>`):**
   - Primary uniqueness enforced by `uq_offers_source_offer_id`.
   - **Same PDF processed twice:** Hits `source_offer_id` -> `already_published` (identical semantic state) or `update_candidate` (corrected operator terms, incrementing `source_revision` and archiving old state in `offer_revision_snapshots`).
   - **Revised leaflet PDF edition (different bytes):** Produces a new `source_document_id`, inserts a new `offer_sources` row (`edition_revision + 1`, `supersedes_source_id`), and creates distinct `offers` rows — preserving historical price history rather than mutating old campaign records!
   - **Same product at different supermarkets / different weeks:** Produces completely distinct `source_document_id` and `source_offer_id` values, never colliding.
3. **Transaction Idempotency (`idempotency_key`, `payload_fingerprint`):** Bound to batch/operator publish payload; protects against double-click or retry replay while allowing selective/deferred publication (`deferredOfferKeys` later submitted as a distinct idempotent operation).

---

## 8. Historical Compatibility Strategy for Journals & Undo

Existing PROD tables hold **3 `publication_operations`** (`49166ea5` Al Nokhba, `f5f9cf97` Repair, `c95be056` Danube) and **212 `publication_journal_mutations`** rows — including `offers` snapshots with **104 pre-016 columns**.
1. **Immutable History Rule:** Never rewrite historical `pre_state` or `post_state` JSONB in `publication_journal_mutations`.
2. **Schema Version Tagging:** Add `journal_schema_version integer NOT NULL DEFAULT 2` (`1` = pre-016 `104`-col `offers`; `2` = current `47`-col `offers`; `3` = normalized target schema).
3. **Version-Aware Undo Conflict Detector:** Replace brittle full-row `SELECT *` hashing (`checkUndoConflictsAndDependencies`) with **column-intersection canonical hashing**: hash only columns common to `m.post_state` and the live target table (plus `offer_sources` lookup when `supermarket_id`/dates/scope migrated to `offer_sources`). Only trigger `CONCURRENT_POST_PUBLISH_EDIT` if an authoritative shared business column genuinely diverged!
4. **Version-Aware Reversal Mapper (`applyMutationReversal`):** Replace hardcoded 45-column `UPDATE public.offers SET ...` with dynamic schema-filtered field restoration + support for `offer_sources` updates, `offer_status_history` marking `'undone'`, and ref-counted storage deletion safeguards (`publication_storage_operations`).
