# WPR-003 — Product Resolution Data Contract v1.0

**Status:** Proposed for review; not a production migration or implemented interface.

**Taxonomy:** Wifran Product Taxonomy v1.0 (21 approved main categories, 154 approved subcategories). IDs in the taxonomy are Wifran resolution identifiers, not existing database UUIDs. Arabic labels and IDs were assigned during WPR-002.

## 1. Scope and responsibilities

- Gemini B1: one API call per page in the normal target workflow. Extract full offer geometry, verbatim Arabic/English offer text, additional legible product-identifying packaging text, pricing, quantity and promotional structure, component relationships, leaflet/page metadata. Do not invent missing facts.
- Extractor: generate stable offer and source IDs; crop full offer images; retain original offer, pricing, and leaflet evidence; export input; perform deterministic commercial calculations, reconciliation, validation, approval and publication. Preserve existing pricing and publication rules until integration is tested.
- ChatGPT Product Resolver: use text first; consult full offer images only when necessary; research selectively; resolve bilingual product identities, brand, variant, packaging identity, category, optional verified GTIN, and possible existing product matches. Account for every input offer. Never change prices, promotional quantity semantics, existing database records or image policy.
- No product-only crops, external product image sourcing, image generation, or direct database access in this skill. Accurate product image acquisition is a separate future workstream. Full offer crops are evidence, not consumer product images.
- One ZIP upload and one final JSON in regular ChatGPT are the target; one-prompt completion for 1,000 offers is a benchmark goal, not a capability guarantee. Work is optional. No extra Gemini calls from the skill.

## 2. Input package

Proposed archive structure (relative paths with forward slashes):

```text
manifest.json
offers.json
categories.json
existing_products.json
offer_images/<offer_unique_id>.<ext>
```

`manifest.json` identifies `schema_version` (`wifran.product_resolution.input/1.0`), `batch_id`, `generated_at` (ISO timestamp), `offer_count`, `taxonomy_version` (`1.0`), source leaflet/retailer references, and catalog snapshot identity/timestamp if available. For pilot compatibility, `pilot_id` may substitute for `batch_id` and the original `wpr001.pilot_input/1.0` version must be explicitly recognized, never silently treated as production input.

`offers.json` is an array of offer records. Required: unique nonempty `offer_unique_id`, source identity (`batch_id` or equivalent, `leaflet_id`, `page_number`, `source_offer_id`), and `image_file` (unique associated full offer crop). Text fields may be null when absent:

- `raw_arabic_title`, `raw_english_title`, `pack_text`, `raw_size_text`, `raw_shared_caption_text`, `raw_promo_badge_text`, `printed_retailer_sku_codes` (never interpreted as GTIN without evidence).
- `assortment_status`, `is_enumerated_list_complete`, `sub_items` (with stable `sub_item_ref` values), `quantity_and_promo`, `non_grocery_specs`, `evidence_conflicts` where present. Keep structured source observations relevant to product identity. Future exports should omit monetary values, customer limits and unrelated promotional conditions. Preserve retailer multibuy and factory pack semantics; they help distinguish the trade item from the promotion.
- Preserve raw wording and null values; do not generate packaging text from normalized fields. `pack_text` is absent from current B1 and null for the entire WPR-001 pilot.
- Expanded sibling offers can share image content and sub-item context. Match each input row's own text, source ID and quantity to its intended sub-item; never expand every sibling into all products merely because the same image or complete sub-item list is attached. Conflicting scope must be flagged.

`categories.json`: exact approved WPR-002 taxonomy file, with permanent IDs, parent IDs, bilingual colon-separated names and taxonomy version. WPR-001 contains the old 13 database categories; for the pilot, explicitly supply the approved new taxonomy instead, preserving old categories as compatibility reference only. A parent category may be assigned if no approved child is defensible. No invented category IDs. Return null for unclassifiable items and a reason.

`existing_products.json`: read-only snapshot of `products` and `brands`, including existing IDs, names, size, variant, pack count, sale unit, GTIN, category and verification status where present, plus aliases if available. Preserve the existing ID type (WPR-001 product IDs are numeric; brand IDs are UUID strings). All 523 pilot products are candidates, not verified truth. A catalog row is a lead, not evidence sufficient on its own to establish an exact identity. Do not include existing offer-to-product answer mappings.

`offer_images/`: full offer crops named by offer ID. Accept WebP, PNG or JPEG with validated file types. Validate that every referenced image exists. Normalize legacy Windows-style separators safely; reject absolute paths, traversal, duplicate normalized paths and unsafe archives. Distinct offers may legitimately reference identical image bytes; do not deduplicate offers based on image hashes.

## 3. Resolution output

Return one UTF-8 JSON file `Wifran_Product_Resolution_<batch_id>.json`. Top-level fields:

- `schema_version`: `wifran.product_resolution.output/1.0`
- `batch_id`, `taxonomy_version`, `input_archive_sha256`, `taxonomy_sha256`: bind results to the exact submitted package and taxonomy. SHA-256 values computed deterministically, not generated by the model.
- `job_status`: `complete` or `partial`. Complete means every offer has an explicit final disposition and structural validation passes; not that every offer has an exact SKU or GTIN.
- `products`: normalized identity records, each appearing once per resolved identity in this batch. Batch-local `product_ref` is not a permanent DB ID.
- `offers`: exactly one record for every original input `offer_unique_id`, including ambiguous/unresolved cases. No synthetic offer IDs. Multi-product relationships can be represented within the record.
- `summary`: computed counts by offer disposition, product identity type, GTIN status, images inspected, and unresolved/review-required records. Tool usage/time counts only if measured; never invent them.

### 3.1 Product record

Example below is synthetic and is not a WPR-001 answer.

```json
{
  "product_ref": "PR-000001",
  "identity_type": "packaged_product",
  "existing_product_id": null,
  "existing_catalog_status": "no_match_found",
  "brand_id": null,
  "brand_en": "Almarai",
  "brand_ar": "المراعي",
  "product_name_en": "Fresh Full Fat Milk",
  "product_name_ar": "حليب طازج كامل الدسم",
  "variant_en": "Full Fat",
  "variant_ar": "كامل الدسم",
  "size": {"each_value": 1000, "each_unit": "ml", "manufacturer_pack_count": 1, "sale_unit_type": "piece"},
  "attributes": {"product_form": "fresh", "fat_content": "full_fat"},
  "category_unique_id": "CAT-0003-001",
  "gtin": null,
  "gtin_status": "not_researched",
  "evidence": [{"source_type": "offer_text", "offer_unique_id": "DEMO-001", "supports": ["brand", "product_name", "variant", "size"], "observation": "Illustrative source wording identifies the product and size."}],
  "review_required": false,
  "review_reasons": []
}
```

Allowed `identity_type`: `packaged_product`, `generic_product`, `non_grocery_product`. Generic loose goods can be categorized without a brand or GTIN and should not be represented as a verified retail SKU. Preserve identity-relevant attributes such as origin or grade only when grounded, and electronics model numbers/specifications when material. Do not invent manufacturers, variants, sizes, pack counts or brands. Brand null is valid; distinguish truly unbranded from unknown with review reasons where relevant. Names are bilingual, with translations of grounded facts allowed. Keep size and brand separate from product name for consistent display; never lose meaningful variant information. Normalize mass and volume consistently (g/ml), preserve pieces and exact package structure. If size is unavailable, keep unknown fields null; do not default unknown pack counts to one.

`existing_catalog_status`: `verified_match`, `candidate_match`, `no_match_found`, `ambiguous_match`, `not_applicable`. `existing_product_id` may refer to one supported candidate only. A candidate match is not a verified catalog link and requires review before persistence. Never overwrite or merge permanent product rows automatically. An ambiguous match has no selected existing ID; competing IDs may be recorded in review reasons or a structured `candidate_product_ids` array. `brand_id` can reference a known brand only if identity is sufficiently supported; a new brand may be proposed by bilingual names, not a fabricated DB UUID.

`gtin`: null or a digit string, preserving leading zeros. Accept valid GTIN-8/12/13/14 only; require checksum and source evidence establishing the exact trade item and packaging. Preserve evidence linking the number to the variant, size and manufacturer pack, not merely brand. A retailer SKU or a valid checksum alone does not establish identity. Record `gtin_status`: `verified`, `not_found`, `not_researched`, `not_applicable`, or `conflicting`. Only `verified` permits non-null `gtin`; all other states leave it null. Do not use a single-item GTIN for a different manufacturer multipack or assume a factory bonus pack shares its GTIN. Never claim external verification without having inspected its source.

`evidence`: compact field-level evidence records, with source types `offer_text`, `pack_text`, `offer_image`, `catalog`, `manufacturer`, `retailer`, `gs1`, `other`. Include the associated offer ID when source is an input offer, or the existing catalog ID when applicable; for external evidence include actual source URL, access date and a concise factual observation. For `gtin_status=verified`, at least one evidence entry must explicitly support `gtin` and establish variant/pack identity. An observed readable barcode on the exact package can be evidence; a retailer internal SKU cannot. Do not download external images as assets.

### 3.2 Offer record

```json
{
  "offer_unique_id": "DEMO-001",
  "resolution_status": "resolved_exact",
  "relationship": "single",
  "product_refs": [{"product_ref": "PR-000001", "sub_item_ref": null}],
  "category_unique_id": "CAT-0003-001",
  "review_required": false,
  "review_reasons": []
}
```

Allowed final statuses: `resolved_exact` (single exact trade item or exact known bundle components, with match evidence), `resolved_generic` (grounded non-SKU identity), `resolved_assortment` (offer is an assortment; product refs only for evidenced members), `ambiguous`, `unresolved`. `pending` is allowed in a partial checkpoint only. `relationship`: `single`, `assortment`, `bundle`, `unknown`. An assortment need not enumerate all possible variants; incomplete enumeration must be explicitly flagged, and a representative illustration is not proof of all variants. A bundle is not a new branded packaged SKU unless it is demonstrably a manufacturer trade item. Exact identity requires agreement on material variant and manufacturer packaging, not simply a similar name. An offer's category is the supported common category; for cross-category bundles use null when no single truthful category applies. Preserve component-level product categories. If a parent category is known but child uncertain, use the parent and flag the limitation.

An `ambiguous` or `unresolved` offer may have an empty `product_refs` array and must include clear review reasons. No silent omission or forced catalog creation. `review_required` reflects evidential limitations or a proposed catalog reconciliation, not an instruction to block all other offers. All publication decisions remain with the Extractor/operator.

## 4. Category precedence

Use a single best approved category per product; prefer a specific supported child over a broad parent. Apply the following consistency rules:

- Frozen plain meat, poultry and seafood belong to Meat, Poultry & Seafood; frozen produce, potatoes, prepared meals, dough and ice cream go to Frozen Food. Canned meat/seafood go to Canned & Preserved Food.
- Dates belong to Fruits & Vegetables:Dates; other dried fruit goes to Snacks & Confectionery:Dried Fruits. Fresh herbs go to Fresh Herbs, dried culinary spices to Spices & Seasonings, herbal tea to Herbal Infusions.
- Milk, flavored dairy milk and milk powder belong to Dairy & Eggs; infant formula and explicitly infant-targeted products belong to Baby & Child Care. Coffee creamers belong to Coffee & Tea. Plant-based milk alternatives belong to Dairy Alternatives.
- Tomato paste goes to Tomato Paste, other sauces/condiments to Sauces & Condiments; canned whole vegetables to Canned Vegetables. Olives and pickles have their dedicated subcategory.
- Breakfast cereal, granola and oats intended as breakfast products go to Breakfast & Spreads; other unprepared staple grains go to Rice, Pasta & Grains:Grains.
- Baby wipes and baby-specific personal care go to Baby & Child Care; adult incontinence goes to Health & Wellness.
- Disposable tableware goes to Paper & Disposable Products; reusable tableware to Home & Kitchen. Cleaning tools go to Household Cleaning; powered vacuum cleaners to Electronics & Appliances.
- Do not treat package size, flavor, fat percentage, storage condition (except where explicitly used in this taxonomy), or brand as a category.
- If the approved taxonomy does not cover an item precisely, use a supported parent or null with a taxonomy-gap reason. Suggest a future change separately; never mutate the taxonomy or create new IDs during resolution.

The existing 13 category IDs/slugs and `requires_unit_price`/`default_unit_type` remain in place until WPR-006/WPR-007 integration planning. No one-to-one automatic mapping is assumed; the new classification is distinct from the legacy commercial policy. Determine a migration/compatibility mapping and regression-test unit-price calculations before changing persistence or UI. The skill does not decide normalized price eligibility.

## 5. Processing and efficiency

1. Validate archive, input schema, unique IDs and file associations. Compute input/taxonomy fingerprints. Create a deterministic ledger of all input IDs and pending states.
2. Pre-index existing brands/products and identify likely duplicate candidates using normalized text, units and known aliases; treat fuzzy similarity as candidate generation only. Avoid sending the whole catalog into reasoning context for every offer.
3. Resolve text and relevant component/quantity evidence in manageable batches (start with 100 offers; split difficult cases if required). Do not inspect every image by default. Open individual source crops for text/variant conflicts or insufficient identifying information. For WPR-001, recognize that pack text is missing; expect more visual exceptions than in the future design.
4. Reuse grounded identities across offers; keep different variants, package sizes and manufacturer multipacks distinct. Retailer checkout multibuys do not automatically change product identity. Research GTIN once per unique, sufficiently identified trade item within a bounded selective research budget; do not chase every missing GTIN at the expense of resolving the leaflet.
5. Write and validate batch checkpoints immediately. Reconcile proposed products across batches. Do not label a partial result complete. If execution ends, a durable checkpoint is needed for recovery in a new conversation; ordinary chat cannot guarantee a downloadable checkpoint if a hard limit terminates execution before delivery. Use explicitly saved/downloadable checkpoints where the environment supports them; resume with the same input fingerprints, and never reprocess completed offers without a recorded reason.
6. Run deterministic final structural validation and assemble the single JSON. No API credentials, direct Supabase connection or paid Gemini calls.

## 6. Mandatory validation before completion

- Input and output offer ID sets must be exactly equal; one output record per input ID; no duplicate or unknown IDs. No pending statuses for a complete job.
- Unique product refs; all offer references point to present product records. No orphan product records in final output. Source sub-item references must belong to the original offer where used. Do not expand a row to all sibling sub-items unless the source actually describes that relationship.
- Every category ID is null or in the exact approved taxonomy; version/hash match. Category gaps/review reasons are explicit.
- Existing product and brand IDs, if present, exist in the supplied snapshot. Candidate matches require review. Conflicting exact identity evidence is surfaced, not suppressed.
- GTIN digit length/checksum, exact trade item evidence, and status consistency validated. Check for one verified GTIN being assigned to materially incompatible product identities; flag conflict rather than merge automatically.
- Size/unit and pack fields have valid positive values or null. Preserve commercial semantics from source. No offer price updates or direct publication.
- Summary counts computed from actual records. Report structural coverage separately from exact resolution rate and independent accuracy. Never mark a failed validation as passed or claim 100% semantic accuracy from schema validation.

## 7. Pilot and benchmark protocol

WPR-001 is a 100-offer, seven-retailer challenge set, not a full representative leaflet. Its catalog is provisional, `pack_text` is null, some offer images are shared by siblings, and the reference contains existing system results rather than verified ground truth. The benchmark reference must not be available to the resolving chat. Keep it for separate evaluation after results are frozen. Establish independently reviewed identity, category, pack and match answers; label genuinely ambiguous/assorted offers separately rather than penalize honest abstention as an exact identity error.

- Begin in a fresh regular ChatGPT conversation with the installed skill and only the pilot package plus approved taxonomy (or one pilot archive repackaged with the approved taxonomy and old categories retained separately for compatibility). Use GPT-6.2 High as the initial candidate, then compare Medium on identical input and research budget.
- Measure: offer coverage, exact-match precision and recall/coverage, bilingual names/brand/size/category accuracy, incorrect GTIN count, verified GTIN coverage, image inspections, web research volume, elapsed time, operator prompts/interventions and actual usage where visible.
- Targets: 100% structural coverage, zero missing/duplicate IDs, at least 99% exact-match precision on independently verified evaluable cases, zero observed incorrect GTINs. Report uncertainty and sample sizes; 100 pilot records cannot establish a statistically guaranteed 99% precision. No minimum GTIN coverage. Track resolution/abstention rates so high precision cannot be achieved by declining most resolvable offers.
- After the 100-offer accuracy test, progress to 200, 500 and 1,000 offers, including a representative complete leaflet. One upload, one prompt and one consolidated JSON are targets, with recovery tests. Do not claim capacity before measuring it.
- Separately benchmark B1 with/without additional packaging text, measuring incremental input/output/thinking tokens and reduction in visual research workload. No new Gemini calls or production changes in WPR-002/003.

## 8. Integration gate and open decisions

This draft proposes, but does not finalize, output field names, identity types, product reference structure, review semantics, category compatibility mapping and checkpoint implementation. Confirm these in WPR-003 before skill implementation (WPR-004). Independently verify the pilot reference before judging accuracy. Do not migrate the database, remove product-only crop assets, simplify B1 or disable selective B2 recovery before pilot and regression gates. Existing selective B2 also addresses commercial conflicts, which a product-only resolver must not silently take over. Plan a manual or deterministic exception route for pricing/quantity conflicts and metadata before removing those auxiliary stages. Consumer images remain a separate future mechanism; use a neutral approved fallback during any image transition.
