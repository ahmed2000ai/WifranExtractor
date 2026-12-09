# WPR-008 Consumer Data Contract (Post-Migration 024 Baseline)

**Target Supabase Project**: `swratbmclahjyekouned`  
**Schema Era**: `wpr_007b_consolidated_024` (Migration `024_wpr007b_clean_slate_consolidation.sql` deployed `2026-12-08T15:32:26Z`, `reset_generation = 2`)  
**Scope**: Authoritative read-only consumer contract for WPR-008 (`consumer-app` alignment prior to Migration `025` RLS lockdown).

---

## 1. Curated Consumer Surface (Only Supported Read Targets)

The consumer application (`consumer-app`) MUST read exclusively from the 5 curated views and 1 RPC below (never from raw `offers`, `products`, `brands`, `offer_sources`, `offer_product_associations`, or `system_runtime_state` tables, which will be revoked from `anon` and `authenticated` in Migration `025`):

1. `public.v_consumer_offers` (114 columns)
2. `public.v_consumer_offer_product_associations` (36 columns)
3. `public.v_consumer_categories` (16 columns)
4. `public.v_consumer_geography` (11 columns)
5. `public.v_consumer_supermarkets` (10 columns)
6. `public.get_consumer_offers_for_shopping_date(p_shopping_date date DEFAULT (now() AT TIME ZONE 'Asia/Riyadh')::date, p_city_id text DEFAULT NULL, p_region_id text DEFAULT NULL)` → `SETOF public.v_consumer_offers`

---

## 2. Exact Deployed View Schemas

### 2.1 `public.v_consumer_offers` (114 columns)

| Group | Columns & PostgreSQL Types |
|---|---|
| **Identity & Contract** | `id: uuid`, `source_id: uuid`, `source_offer_id: text`, `source_revision: int4`, `contract_version: text`, `is_front_page: bool` |
| **Supermarket** | `supermarket_id: text`, `supermarket_name_ar: text`, `supermarket_name_en: text`, `supermarket_slug: text`, `supermarket_code: text`, `supermarket_logo_url: text` |
| **Geography** | `location_scope: text`, `location_scope_confidence: text`, `city_id: text`, `city_name_ar: text`, `city_name_en: text`, `city_code: text`, `region_id: text`, `region_name_ar: text`, `region_name_en: text`, `region_code: text`, `applicable_city_ids: text[]`, `applicable_branch_labels: text[]`, `location_restriction_text: text` |
| **Catalog & Comparison** | `product_id: int8`, `primary_product_id: int8`, `associated_product_ids: int8[]`, `association_count: int4`, `resolution_scope: text`, `resolution_coverage: text`, `comparison_tier: text`, `exact_identity_status: text`, `product_identity_type: text`, `product_identity_quality: text`, `product_attributes: jsonb`, `product_form: text`, `fat_content: text` |
| **Taxonomy** | `category_id: uuid`, `taxonomy_id: text`, `category_name_ar: text`, `category_name_en: text`, `category_slug: text`, `category_root_id: uuid`, `category_root_taxonomy_id: text`, `category_root_slug: text`, `category_root_name_ar: text`, `category_root_name_en: text`, `item_domain: text` |
| **Brand** | `brand_id: uuid`, `brand_name_ar: text`, `brand_name_en: text`, `brand_state: text`, `brand_candidate_text: text` |
| **Titles & Assortment** | `title_ar: text`, `title_en: text`, `normalized_title_ar: text`, `normalized_title_en: text`, `assortment_status: text`, `is_uniform_size_across_variants: bool`, `known_options: jsonb` |
| **Packaging & Quantity** | `sale_unit_type: text`, `inner_pack_count: int4`, `each_size_value: numeric`, `each_size_unit: text`, `total_content_value: numeric`, `total_content_unit: text`, `is_indivisible_sale_unit: bool`, `retailer_checkout_multibuy_qty: int4`, `factory_bonus_paid_qty: int4`, `factory_bonus_free_qty: int4`, `factory_bonus_extra_value: numeric`, `factory_bonus_extra_unit: text` |
| **Pricing & Unit Comparison** | `offer_price: numeric`, `source_reported_original_price: numeric`, `original_price_basis: text`, `verified_non_member_price: numeric`, `currency: text`, `price_basis: text`, `unit_price: numeric`, `unit_price_unit: text`, `unit_price_status: text`, `unit_price_suppression_reason: text`, `effective_price_per_retail_unit: numeric`, `comparison_unit_price: numeric`, `comparison_denominator_qty: int4`, `comparison_denominator_unit: text`, `comparison_denominator_basis: text`, `discount_amount: numeric`, `discount_percentage: numeric`, `informational_inner_unit_price: numeric`, `display_unit_price_label_ar: text`, `display_unit_price_label_en: text` |
| **Promo & Loyalty** | `promo_mechanic: text`, `bonus_wording: text`, `bonus_fulfillment: text`, `is_loyalty_required: bool`, `loyalty_requirement: text`, `loyalty_program_name: text` |
| **Images** | `approved_primary_image_id: uuid`, `display_image_url: text`, `display_image_kind: text`, `card_image_subject_scope: text` |
| **Dates & Assessments** | `offer_start_date: date`, `offer_end_date: date`, `valid_from: date`, `valid_to: date`, `publication_status: text`, `temporal_lifecycle_state: text`, `scoped_assessments: jsonb`, `reason_codes: text[]`, `published_at: timestamptz`, `created_at: timestamptz`, `updated_at: timestamptz` |

### 2.2 `public.v_consumer_offer_product_associations` (36 columns)

`id: uuid`, `offer_id: uuid`, `product_id: int8`, `member_order: int4`, `is_primary: bool`, `association_quality: text`, `resolution_scope: text`, `resolution_coverage: text`, `exact_identity_candidate: bool`, `category_id: uuid`, `taxonomy_id: text`, `category_name_en: text`, `category_name_ar: text`, `product_name_en: text`, `product_name_ar: text`, `brand_id: uuid`, `brand_name_en: text`, `brand_name_ar: text`, `identity_type: text`, `identity_quality: text`, `product_each_size_value: numeric`, `product_each_size_unit: text`, `product_inner_pack_count: int4`, `product_sale_unit_type: text`, `variant_or_flavor: text`, `model_number: text`, `comparison_tier: text`, `sub_item_ref: text`, `sub_item_price: numeric`, `sub_item_title_en: text`, `sub_item_title_ar: text`, `sub_item_size_value: numeric`, `sub_item_size_unit: text`, `sub_item_pack_count: int4`, `created_at: timestamptz`, `updated_at: timestamptz`.

### 2.3 `public.v_consumer_categories` (16 columns)

`id: uuid`, `parent_id: uuid`, `taxonomy_id: text`, `taxonomy_version: text`, `slug: text`, `name_ar: text`, `name_en: text`, `root_id: uuid`, `root_taxonomy_id: text`, `root_slug: text`, `root_name_ar: text`, `root_name_en: text`, `level: int4`, `sort_order: int4`, `requires_unit_price: bool`, `default_unit_type: text`.
- Contains exactly **175** active Wifran Product Taxonomy v1.0 categories (`is_active = true AND taxonomy_id IS NOT NULL`) with clean bilingual labels (no `Root:` prefixes; 13 legacy categories are deactivated and excluded).

### 2.4 `public.v_consumer_geography` (11 columns)

`city_id: text`, `city_name_ar: text`, `city_name_en: text`, `city_slug: text`, `city_code: text`, `city_sort_order: int4`, `region_id: text`, `region_name_ar: text`, `region_name_en: text`, `region_slug: text`, `region_code: text` (25 cities across 5 regions).

### 2.5 `public.v_consumer_supermarkets` (10 columns)

`id: text`, `name_ar: text`, `name_en: text`, `slug: text`, `code: text`, `logo_url: text`, `website_url: text`, `sort_order: int4`, `region_ids: text[]`, `city_ids: text[]` (16 supermarkets).

---

## 3. Domain Rules & Allowed Values

### 3.1 Comparison Eligibility (`comparison_tier`)
- **`confirmed_exact`** (cross-retailer exact price comparison allowed):
  - Requires `primary_assoc_product_id IS NOT NULL`, active non-rejected/non-disputed/non-ambiguous product (`p_is_active = true`), single association (`association_count = 1`), `resolution_scope = 'single'`, **`resolution_coverage = 'complete'`**, `assortment_status IN ('single_sku', 'single_item')`, `association_quality = 'supported'`, `exact_identity_candidate = true`, and `product.identity_quality = 'supported'`.
- **`likely_same_product`** (groupable / soft comparison with caveat; e.g., provisional Protein 30-egg match):
  - Derived strictly from an actual accepted `offer_product_associations` row (`primary_assoc_product_id IS NOT NULL`, never legacy `offers.product_id` alone), active product, `assortment_status IN ('single_sku', 'single_item')`, `resolution_scope = 'single'`, where one or more `confirmed_exact` criteria are not met (e.g., `identity_quality = 'provisional'`, `association_quality = 'likely'`, `resolution_coverage = 'partial'`, or `exact_identity_candidate = false`).
- **`comparable_alternatives`**:
  - Unlinked offers, legacy `product_id`-only rows without `offer_product_associations`, multi-member assortments (`association_count > 1` or `resolution_scope <> 'single'`), or inactive/rejected/disputed/ambiguous products.
  - Multi-member offers expose individual member rows in `v_consumer_offer_product_associations`.

### 3.2 Geographic Precedence & `get_consumer_offers_for_shopping_date`
- `location_scope` allowed values: `'national'`, `'region'`, `'city'`, `'multi_city'`, `'selected_branches'`.
- **Atomic offer overrides**: When `offers.override_location_scope` is set, parent `applicable_city_ids` and `applicable_branch_labels` are NOT inherited across scopes.
- **Shopping-date filtering (`get_consumer_offers_for_shopping_date`)**:
  - Active window: `offer_start_date <= p_shopping_date AND offer_end_date >= p_shopping_date` (evaluated in `Asia/Riyadh` date when `p_shopping_date` is omitted).
  - `location_scope = 'national'` always matches.
  - **City precedence**: When `p_city_id IS NOT NULL`, city applicability controls: matches `'city'` (`city_id = p_city_id`), `'multi_city'` (`p_city_id = ANY(applicable_city_ids)`), `'selected_branches'` (`p_city_id = ANY(applicable_city_ids)` — empty `applicable_city_ids` never matches), and `'region'` (`region_id = city.region_id`). Does NOT return another city's `'multi_city'` or `'selected_branches'` offer even if both cities share `p_region_id`.
  - **Region-wide discovery**: Only when `p_city_id IS NULL AND p_region_id IS NOT NULL`, matches `'region'` (`region_id = p_region_id`) and `'multi_city'`/`'selected_branches'` where at least one city in `applicable_city_ids` belongs to `p_region_id`.
  - **Branch UI**: Display `applicable_branch_labels` and `location_restriction_text` separately from city discovery so consumers know branch-level restrictions apply.

### 3.3 Loyalty Eligibility
- `loyalty_requirement`: `'required' | 'not_required' | 'unknown'` (`is_loyalty_required` is `true` only when `'required'`).
- `loyalty_program_name`: text (e.g., `'Iktissab'`, `'SHARE'`, `'MyClub'`) or `NULL`.
- `verified_non_member_price`: numeric or `NULL`. Never treat `'unknown'` as `'not_required'`.

### 3.4 Commercial Quantity & Unit Pricing Semantics
- Grocery-only unit pricing: `unit_price_status` is `'computed'` (with `unit_price`, `unit_price_unit`, `comparison_unit_price`, `comparison_denominator_qty`, `comparison_denominator_unit`, `comparison_denominator_basis`, `display_unit_price_label_ar`, `display_unit_price_label_en`) for eligible `item_domain = 'grocery'` offers, and `'not_applicable'` (UI) / `'suppressed'` (`unit_price = NULL`) for `'household'`, `'appliance'`, `'electronics'`, `'personal_care'`, `'non_grocery'`, or ambiguous/multi-variant assortments.
- `price_basis`: `'per_item'`, `'per_pack'`, `'per_kg'`, `'per_liter'`, `'each'`, `'per_package'`, `'multi_buy_checkout'`, `'buy_n'`, `'factory_packaged_bonus'`, `'unknown'`.
- `original_price_basis`: `'per_retail_unit'`, `'per_bundle_total'`, `'per_kg'`, `'per_liter'`, `'unknown'`.
- Checkout multibuy (`retailer_checkout_multibuy_qty >= 2`) divides `offer_price` to compute `effective_price_per_retail_unit` and `unit_price`.
- Factory bonus (`factory_bonus_paid_qty`, `factory_bonus_free_qty`, `factory_bonus_extra_value`, `factory_bonus_extra_unit`) populates `bonus_wording` and `bonus_fulfillment = 'factory_packaged_bonus'`.

### 3.5 Consumer Image Policy
- `display_image_kind`: `'exact_product' | 'illustrative' | 'none'`.
- `card_image_subject_scope`: `'product_package' | 'representative_assortment' | 'unverified'`.
- `display_image_url` is populated ONLY from approved, rights-cleared images in `product-images` (`exact_product`, single-SKU) or `offer-display-images` (`illustrative`) whose `rights_basis` satisfies the positive consumer image allowlist (`operator_manual_verified`, `operator_replaced_image`, `existing_verified_catalog_image`, `staged_product_image_reuse`, `manufacturer_official`, `brand_official`, `licensed_stock`, `retailer_cleared`, `csv_enrichment_verified`, plus `generated_illustration`/`generic_library`/`operator_verified_display_image` for display images).
- Leaflet crops (`offer-images` bucket) are private evidence only and never exposed; offers without cleared consumer images return `display_image_url = NULL`, `display_image_kind = 'none'`, `card_image_subject_scope = 'unverified'`.
