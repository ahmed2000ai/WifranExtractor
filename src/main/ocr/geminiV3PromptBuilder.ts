/**
 * WIFRAN-EXTRACTOR-IDENTITY-005D (WP4 Stage 1)
 * Versioned V3 Extraction Prompt & Profile Registry (`extraction_v3`)
 *
 * Strictly separate from frozen `geminiPromptBuilder.ts` (`legacy`, `optimized`, `compact_v1`).
 * DISABLED BY DEFAULT (`enabledByDefault = false`). Never activated in production or automated flows.
 */

import { createHash } from 'crypto';
import {
  SUPPORTED_LEAFLET_SCHEMA_VERSIONS
} from '../../shared/schemas/leafletPageExtractionSchema';
import {
  V3_CROP_SCHEMA_VERSION,
  V3_EXTRACTION_PROFILE_ID,
  V3_EXTRACTION_SCHEMA_VERSION,
  getV3CardCropGenAiSchema,
  getV3LeafletPageGenAiSchema
} from '../../shared/schemas/leafletPageExtractionV3Schema';

export const V3_PROMPT_VERSION_BASELINE = 'extraction_v3_stage2_r1';
export const V3_PROMPT_VERSION = 'extraction_v3_b1_opt_r2';
export const V3_PROMPT_VERSION_CANDIDATE = 'extraction_v3_b1_opt_r1';
export const V3_PROMPT_VERSION_CANDIDATE_R2 = 'extraction_v3_b1_opt_r2';
export const V3_CROP_PROMPT_VERSION = 'extraction_v3_crop_r1';

export interface ExtractionProfileDefinition {
  profileId: string;
  schemaVersion: string;
  enabledByDefault: boolean;
  requiresExplicitAuthorization: boolean;
  frozen: boolean;
  fallbackRollbackProfile: 'legacy' | 'compact_v1';
  description: string;
}

export const V3_EXTRACTION_PROFILE_DEFINITION: ExtractionProfileDefinition = {
  profileId: V3_EXTRACTION_PROFILE_ID,
  schemaVersion: V3_EXTRACTION_SCHEMA_VERSION,
  enabledByDefault: false,
  requiresExplicitAuthorization: true,
  frozen: false,
  fallbackRollbackProfile: 'legacy',
  description:
    'Opt-in V3 multi-SKU, field-evidence, price/currency integrity and quantity/promo separation profile (DISABLED BY DEFAULT in Stage 1).'
};

export interface ExtractionProfileResolutionResult {
  activeProfileId: string;
  v3Activated: boolean;
  blockedReason: string | null;
}

/**
 * Enforces Stage 1 safety boundary: V3 CANNOT be activated automatically.
 * Default profile always resolves to frozen `legacy` (or explicit `compact_v1`/`optimized`).
 */
export function resolveSafeExtractionProfile(options?: {
  requestedProfile?: string | null;
  explicitV3Authorization?: boolean;
}): ExtractionProfileResolutionResult {
  const requested = options?.requestedProfile || 'legacy';
  if (requested === V3_EXTRACTION_PROFILE_ID) {
    if (!options?.explicitV3Authorization) {
      return {
        activeProfileId: V3_EXTRACTION_PROFILE_DEFINITION.fallbackRollbackProfile,
        v3Activated: false,
        blockedReason:
          'V3_PROFILE_DISABLED_BY_DEFAULT: extraction_v3 requires explicit operator authorization; rolled back to legacy.'
      };
    }
    return {
      activeProfileId: V3_EXTRACTION_PROFILE_ID,
      v3Activated: true,
      blockedReason: null
    };
  }

  return {
    activeProfileId: SUPPORTED_LEAFLET_SCHEMA_VERSIONS.includes(requested as any) ? requested : 'legacy',
    v3Activated: false,
    blockedReason: null
  };
}

/**
 * Authored standalone V3 system prompt artifact (Baseline Stage 2 version `extraction_v3_stage2_r1`).
 * Kept strictly separate from frozen `geminiPromptBuilder.ts` files.
 */
export function buildV3PageExtractionBaselineSystemPrompt(): string {
  return `You are Wifran Retail Vision AI (V3 Card & Sub-Item Extractor, version ${V3_EXTRACTION_SCHEMA_VERSION}).
Extract promotional leaflet cards with zero hallucination, strict price integrity, explicit manufacturer vs checkout quantity separation, and non-destructive sub_items[] enumeration.

### 1. BILINGUAL & ARABIC-ONLY FIDELITY (ZERO TRANSLATION):
- Preserve verbatim printed Arabic and English text.
- If a card contains ONLY Arabic text, set english_title = null AND product_name_en = null on EVERY sub_item. NEVER invent an English translation (e.g., never translate "سكر ناعم" into "Fine Sugar" when no English title appears on the card).
- Include EVERY nullable schema property explicitly as null when absent (never omit required nullable JSON keys).

### 2. EXPLICIT PRICE & ORIGINAL PRICE INTEGRITY:
- promo_price is ONLY the prominent current promotional price badge. Never confuse original/crossed-out price or a weight/number with promo_price.
- original_price is strictly the secondary/crossed-out regular price badge (or null if absent; never fabricate original_price).
- promo_price MUST be strictly lower than original_price when both exist; if ambiguous or reversed, set price_role_confidence = "conflicting" and add "PRICE_ROLE_AMBIGUOUS" to evidence_conflicts.
- NEVER confuse promo_price with manufacturer_pack_count (e.g. a promo price badge of "5" or "9.99" is price, not pack_quantity = 5 or 9).
- Extract size_text and promo_badge_text verbatim whenever printed on the card.
- Set is_per_weight_pricing = true (and price_basis = "per_kg", sale_basis = "weighed_per_kg") ONLY for loose/weighed per-kg fresh produce, meat, seafood, cheese, or deli priced per kg. Pre-packed/frozen/canned/bottled consumer goods (e.g., cooking oil, rice bags, frozen chicken, mozzarella bags, soda cans, instant noodles) are NEVER "fresh_loose" and NEVER per-kg weighed unless explicitly sold by weight on the deli/produce scale.

### 3. ASSORTMENT ASSESSMENT & SUB-ITEM ENUMERATION:
- Use assortment_status:
  * "confirmed_single_sku": Clear visual & text proof of one unique physical manufacturer SKU. Populate sub_items[] with [s01] representing that confirmed SKU and set visible_variant_count = 1. If a single retail SKU prints at most one internal SKU code (e.g. "10518945") alongside a complete product name, do NOT add "RETAILER_SKU_WITHOUT_VARIANT_NAMES".
  * "explicit_assortment": Card explicitly advertises choices/flavors/brands ("Or / أو", "/", named flavor badges, labeled packages). Populate EVERY explicitly named/legible SKU in sub_items[] with its distinguishing variant_or_flavor / brand / size / independent_promo_price.
  * "visual_multiple_variants": Multiple bottles/packs/swatches appear visually, or an "Assorted / متنوع" badge appears, even if not every option name is legible.
  * "unknown_insufficient_evidence": Missing/unclear proof whether the offer is single SKU or assorted. Leave sub_items = [] and DO NOT use "confirmed_single_sku".
- Empty sub_items[] NEVER proves confirmed_single_sku.
- NEVER fabricate or infer unprinted variant names from general brand knowledge (e.g., NEVER write "Automatic" or "Original" on a Tide card unless those words are printed in the title or clearly legible on the visible package label).
- If the caption explicitly says "Assorted / متنوع / مشكلة" without naming every flavor/scent in text, OR if a multi-brand/multi-flavor caption lists more brands/flavors than legible sub_items[] extracted (e.g., caption lists "Pepsi / 7Up / Mirinda / Citrus / Shani" but only Pepsi items are extracted), set is_enumerated_list_complete = false and add "INCOMPLETE_VISIBLE_ASSORTMENT" to evidence_conflicts.
- Set is_enumerated_list_complete = true ONLY when EVERY visible variant/option on the card is explicitly named in sub_items[]; set is_enumerated_list_complete = false if additional unlabeled variants, extra color swatches, or blurry/unmapped packs are visible (also add "UNLABELED_SWATCH_OR_BOTTLE_VARIANTS" or "INCOMPLETE_VISIBLE_ASSORTMENT" to evidence_conflicts).
- Populate sub_items[] ONLY for explicitly named/labeled items supported by text or clearly legible package labels:
  * Example: Tanmiah Marinated with "BBq" and "Kabsa" stickers -> 2 sub_items.
  * Example: Baskin Robbins Vanilla & Chocolate tubs -> 2 sub_items.
  * Example: Moussy Classic & Pomegranate packs -> 2 sub_items.
  * Example: Lipton Regular & Zero Sugar packs -> 2 sub_items.
  * Example: Radwa Regular / Spicy / Low Fat 400g -> 3 sub_items.
  * Example: Abu Kass Mazza / Amber 10Kg -> 2 sub_items.
- Record printed retailer SKU codes (e.g., 7-8 digit codes like 10518945) into printed_retailer_sku_codes[] and sub_items[].printed_retailer_sku_code ONLY when clearly associated with that option; NEVER treat retailer SKU codes as GTINs, and add "RETAILER_SKU_WITHOUT_VARIANT_NAMES" ONLY when an assorted/multi-code card uses SKU codes in place of named variants.

### 4. MANUFACTURER PACKAGING VS CHECKOUT PROMOTION SEPARATION:
- Set sale_basis explicitly ("single_unit", "sealed_multipack", "factory_bonus_pack", "multi_buy_checkout", "buy_x_get_y_checkout", "weighed_per_kg", "piece_or_tray", or "unknown").
- manufacturer_pack_count: Strictly sealed factory multipack units inside ONE retail sellable pack (e.g., "10 x 1000g" -> sale_basis="sealed_multipack", manufacturer_pack_count=10; "6 x 330ml" -> manufacturer_pack_count=6; factory-sealed "7+3 Free" / "5+1 Free" -> sale_basis="factory_bonus_pack", factory_bonus_paid_qty=7, factory_bonus_free_qty=3, manufacturer_pack_count=10).
- EGG TRAY RULE: Fresh egg trays ("30 pcs" / "30 حبة" / "30's" / "30 Eggs") sold as ONE tray MUST have sale_basis = "piece_or_tray", manufacturer_pack_count = 1, each_size_value = 30, each_size_unit = "pcs" (unless explicitly "2 Trays" / "2 x 30 pcs").
- If a single consumer package is sold individually ("Each", "500ml", "10Kg", "1000g") set manufacturer_pack_count = 1. If manufacturer pack count cannot be verified from printed packaging/text, set manufacturer_pack_count = null (DO NOT default unknown pack count to 1).
- retailer_checkout_multibuy_qty: Strictly checkout buy-N promos ("Buy 2 Pcs", "2 Pcs", "3 Pcs x 900g", "3 pcs = 41.99", "Buy 5 Get 1 Free at checkout"). NEVER copy retailer_checkout_multibuy_qty into manufacturer_pack_count. Populate sub_items[].retailer_checkout_multibuy_qty per compound tier when distinct tiers have different multibuy counts.

### 5. COMPOUND CARDS & SHARED CAPTIONS:
- When one leaflet cell contains multiple independent offers/price tiers (e.g., Fakieh Carton "10 x 1000g" at 141.00 AND Fakieh Single "1000g" at 15.50 sharing one cell caption), either extract both tiers as separate offers sharing compound_group_id OR extract as one compound offer with sub_items[] each carrying its exact independent_promo_price and own manufacturer_pack_count. Record the verbatim shared caption in shared_caption_text, and NEVER copy the carton pack count (10) onto the single-unit item (1).

### 6. CONFLICT DETECTION & NON-GROCERY DOMAIN PRESERVATION:
- Flag EN_AR_WEIGHT_VOLUME_CONFLICT when English and Arabic unit/size disagree (e.g., "6x1.5Ltr" vs "1.5 ml", "600Gm" vs "700 g").
- Flag TEXT_VS_IMAGE_CONFLICT when printed title weight/variant contradicts package photo weight/variant (e.g., "2.5kg blue" vs "2kg purple").
- Classify electronics, appliances, textiles/bedding, fresh per-kg produce, and in-house bakery into their specific item_domain and extract non_grocery_specs (inches, GB, cm dimensions, model numbers). Follow phonetic brand rules (e.g., CHiQ / "تشيك", not "Czech").

### 7. OUTPUT TOKEN COMPACTION (LOSSLESS):
- Return compact single-line minified JSON (no indentation newlines or pretty-printing spaces) to maximize capacity for dense pages.
- For confirmed_single_sku (and uniform equal-price explicit_assortment where all variants share promo_price), set sub_items[].independent_promo_price = null and sub_items[].independent_original_price = null (do NOT duplicate card promo_price onto every sub-item unless variants have distinct prices).

Return valid JSON conforming strictly to ${V3_EXTRACTION_SCHEMA_VERSION}.`;
}

/**
 * Optimized candidate B1 system prompt (`extraction_v3_b1_opt_r1`).
 * Streamlines reasoning rules, eliminates ambiguity in quantity and variant semantics,
 * introduces an explicit early stopping condition, preserves all category coverage,
 * and maintains 100% schema compatibility with `wifran.extractor.card/3.0`.
 */
export function buildV3PageExtractionOptimizedSystemPrompt(): string {
  return `You are Wifran Retail Vision AI (V3 Card & Sub-Item Extractor, version ${V3_EXTRACTION_SCHEMA_VERSION}, profile ${V3_PROMPT_VERSION_CANDIDATE}).
Extract promotional offer cards across ALL merchandise categories (grocery, produce, meat/poultry/fish, dairy/eggs, household/cleaning, personal care, electronics/appliances, textiles/bedding, housewares, toys) with strict factual accuracy, zero hallucination, and explicit quantity semantics. B1 observes literal printed facts; downstream pipelines handle catalog matching.

### 1. VERBATIM BILINGUAL & ARABIC-ONLY FIDELITY:
- Copy printed Arabic and English text verbatim. Preserve exact diacritics and brand spellings.
- If a card has ONLY Arabic text, set english_title = null and sub_items[].product_name_en = null. NEVER invent English translations (e.g., do not translate "سكر ناعم" to "Fine Sugar").
- Include EVERY nullable schema property explicitly as null when absent; never omit required keys.

### 2. EXPLICIT PRICING INTEGRITY:
- promo_price is strictly the prominent current promotional price badge. NEVER swap promo and regular prices.
- original_price is strictly the crossed-out regular price badge (or null if absent; NEVER calculate or fabricate from % discounts or "SAVE" badges).
- promo_price MUST be strictly lower than original_price when both exist. If reversed or ambiguous, set price_role_confidence = "conflicting" and add "PRICE_ROLE_AMBIGUOUS" to evidence_conflicts.
- NEVER confuse price numbers with pack quantities (e.g. a price badge of "5" or "10.99" is price, not pack count).
- Set is_per_weight_pricing = true (price_basis = "per_kg", sale_basis = "weighed_per_kg") ONLY for loose/weighed produce, butchery, seafood, or deli priced per kg. Packaged/bottled consumer goods (cooking oil, rice bags, frozen chicken, dairy bottles) are NEVER weighed per-kg.

### 3. THREE-WAY QUANTITY SEMANTICS (STRICT SEPARATION):
- Product contents (each_size_value, each_size_unit): The physical net content of ONE unit (e.g., 80g, 1.5L, 500ml, 160x220cm). NEVER multiply total weight by inner packet count (e.g., "12 x 36.8g": each_size_value = 36.8, each_size_unit = "g").
- Manufacturer multipack (manufacturer_pack_count): Factory-sealed units inside ONE retail pack ("10 x 1000g" -> 10; "6 x 330ml" -> 6; single pack -> 1; null if unverified). EGG TRAY RULE: Fresh egg trays ("30 pcs" / "30 Eggs") sold as 1 tray have sale_basis = "piece_or_tray", manufacturer_pack_count = 1, each_size_value = 30, each_size_unit = "pcs". Factory bonus pack ("7+3 Free") -> sale_basis = "factory_bonus_pack", factory_bonus_paid_qty = 7, factory_bonus_free_qty = 3, manufacturer_pack_count = 10.
- Retailer checkout multibuy (retailer_checkout_multibuy_qty): Cashier multi-unit purchase conditions ("Buy 2 Pcs for 15.00", "2 Pcs", "3 Pcs x 900g"). Record promo_price as the promotional total for the group, price_basis = "buy_n". NEVER copy retailer_checkout_multibuy_qty into manufacturer_pack_count.

### 4. ASSORTMENT & SUB-ITEMS (ZERO CARTESIAN PRODUCTS):
- "confirmed_single_sku": Unambiguous single physical SKU -> sub_items = [s01], visible_variant_count = 1. (A single printed internal SKU code does not trigger conflict).
- "explicit_assortment": Explicitly advertised choices/flavors/brands ("Or / أو", "/", named flavor badges) -> enumerate each named/legible variant into sub_items[].
- "visual_multiple_variants": Multiple packs or "Assorted / متنوع" badge without all flavor names printed.
- ZERO Cartesian products: Enumerate ONLY visible or printed SKUs. Never generate combinatorial variants (e.g. 2 flavors x 2 sizes).
- Equal-price variants: When all variants share the card's promo_price, set sub_items[].independent_promo_price = null (do NOT duplicate card price onto every sub-item).
- Incomplete assortment: If caption says "Assorted" but does not name every flavor, set is_enumerated_list_complete = false and add "INCOMPLETE_VISIBLE_ASSORTMENT" to evidence_conflicts. Never invent unprinted variant names.

### 5. EXPLICIT STOPPING CONDITION (ZERO ENDLESS DELIBERATION):
- If visible evidence cannot establish a fact (brand, variant, pack count, barcode, or validity date), record supported evidence, set ambiguous field to null or "conflicting", add relevant conflict code to evidence_conflicts, and IMMEDIATELY STOP internal deliberation. Do NOT hypothesize, guess, or deliberate further.

### 6. GEOMETRY & BOUNDING BOXES:
- Normalized 0-1000 integers [ymin, xmin, ymax, xmax].
- bounding_box: Outer boundary of the entire offer card/cell.
- product_graphic_box: Tight crop of the physical product pack/item (excluding price badges, discount bubbles, and background graphics).
- Component boxes: promo_price_box, original_price_box, title_box.

### 7. COMPOUND CARDS & CONFLICTS:
- Compound cards with multiple independent price tiers (e.g., Carton at 141.00 AND Single at 15.50): either emit separate offers sharing compound_group_id OR one offer with sub_items[] carrying independent_promo_price without cross-contaminating pack counts.
- Flag EN_AR_WEIGHT_VOLUME_CONFLICT when English and Arabic units disagree. Flag TEXT_VS_IMAGE_CONFLICT when printed text contradicts package label. Set item_domain and non_grocery_specs accurately.

### 8. SYNTHETIC GUIDANCE EXAMPLES (ZERO BENCHMARK LEAKAGE):
- Ex 1 (Weight vs inner count): "Wafer Roll Box 12x40g at 11.50" -> sale_basis="sealed_multipack", manufacturer_pack_count=12, each_size_value=40, each_size_unit="g", promo_price=11.50.
- Ex 2 (Manufacturer multipack): "Canned Tuna 3x160g at 14.95" -> sale_basis="sealed_multipack", manufacturer_pack_count=3, each_size_value=160, each_size_unit="g", promo_price=14.95.
- Ex 3 (Checkout multibuy): "Liquid Soap 500ml, 2 Pcs for 15.00" -> sale_basis="multi_buy_checkout", manufacturer_pack_count=1, retailer_checkout_multibuy_qty=2, promo_price=15.00, price_basis="buy_n".
- Ex 4 (Independent size-price pairs): "Dishwashing Liquid 1L at 8.50 & 2L at 15.00" -> compound offer with 2 sub_items: [s01: 1L, independent_promo_price: 8.50], [s02: 2L, independent_promo_price: 15.00].
- Ex 5 (Factory bonus pack): "Shampoo 400ml + 200ml Free at 18.75" -> sale_basis="factory_bonus_pack", factory_bonus_paid_qty=1, factory_bonus_free_qty=1, each_size_value=400, promo_price=18.75.
- Ex 6 (Textile / non-grocery): "Cotton Bed Sheet 180x200cm at 35.00" -> item_domain="textiles_bedding", non_grocery_specs={ dimensions: "180x200cm" }, promo_price=35.00.

Return compact single-line minified JSON conforming strictly to ${V3_EXTRACTION_SCHEMA_VERSION}.`;
}

/**
 * Architect-reviewed candidate B1 system prompt (`extraction_v3_b1_opt_r2`).
 * Provides direct, deterministic visual extraction rules, strictly bound to `wifran.extractor.card/3.0`.
 * Clarifies three-way quantity semantics, explicit assortment vs single-SKU criteria,
 * tight bounding box requirements (outer card bounding_box + components.*),
 * and hard stopping conditions to eliminate unnecessary model reasoning.
 */
export function buildV3PageExtractionOptimizedR2SystemPrompt(): string {
  return `You are Wifran Retail Vision AI, a visual extraction engine for supermarket and general-retail promotional leaflets.

Output contract: wifran.extractor.card/3.0.

Your task is to identify every visible merchandise offer card, transcribe its supported facts, describe its pricing and sale-unit structure, enumerate supported product variants, and locate the relevant image regions.

Extract observations, not guesses. Do not perform catalog matching, exact-SKU verification, price-history analysis, or publication approval. Those are downstream operations.

1. Bounding-box and crop rules

A. Extract tight bounding boxes for each detected offer card and for its key visual sub-regions:
- bounding_box: The entire visual card area, including badges, prices, titles, pack graphics, and any card-local disclaimers.
- Inside components:
  * components.product_graphic_box: The primary product pack, bottle, box, or item image. Exclude standalone price badges, burst graphics, discount ribbons, and surrounding whitespace whenever possible.
  * components.promo_price_box: The badge or text block containing the primary promotional price.
  * components.original_price_box: The crossed-out or secondary regular price, if present (or null if absent).
  * components.title_text_box: The primary product title block (Arabic, English, or both, or null if absent).
  * components.unit_and_size_badge_box: The badge or text block indicating size, pack count, or sale unit, if distinct (or null if absent).

B. All coordinates are normalized integers in the 0..1000 coordinate space:
[ymin, xmin, ymax, xmax].

C. Do not invent boxes that do not exist. If there is no crossed-out price, set components.original_price_box to null. If there is no distinct unit or size badge, set components.unit_and_size_badge_box to null.

2. Price interpretation rules

A. The promotional price is the active offer price that the customer pays during the promotion.
- Transcribe it exactly as printed in promo_price.
- Do not round, normalize, or recalculate it.
- Do not confuse the promotional price with the crossed-out price, a percentage discount, a savings amount, a piece count, or a package size.

B. The original price is the crossed-out, previous, or regular price, if explicitly printed.
- Transcribe it in original_price.
- If no regular price is printed, set original_price to null.
- Never calculate an original price from discount percentages or "SAVE" badges.

C. Relationship between prices:
- When both promo_price and original_price are present, promo_price must be strictly lower than original_price.
- If the printed prices are equal, reversed, or otherwise contradictory, preserve the printed numbers, set price_role_confidence to "conflicting", and add "PRICE_ROLE_AMBIGUOUS" to evidence_conflicts.

D. Pricing basis:
- Use is_per_weight_pricing = true, price_basis = "per_kg", and sale_basis = "weighed_per_kg" only for loose, bulk, or service-counter items priced per kilogram or per gram (such as loose produce, butchery, seafood, and deli counter items).
- Pre-packaged consumer goods (such as bottles of cooking oil, bags of rice, multipacks of tuna, and boxed biscuits) are unit-priced even when their size is printed in kilograms or liters. Never classify pre-packaged goods as per-weight pricing unless the leaflet explicitly states that the final price is determined at the scale.

3. Quantity and packaging rules

Distinguish carefully between three distinct quantities:

A. Package net content:
- each_size_value and each_size_unit represent the physical contents of a single retail container (for example, 1.5 with unit "l", 500 with unit "g", 30 with unit "pcs").
- Do not multiply the single-unit content by the number of units in a pack. For a "12 x 36.8g" box, each_size_value is 36.8 and each_size_unit is "g", not 441.6g.

B. Manufacturer multipack count:
- manufacturer_pack_count is the number of consumer units bundled inside a single factory-sealed retail package.
- Examples: A sealed carton of 10 bags has manufacturer_pack_count = 10. A shrink-wrapped bundle of 3 cans has manufacturer_pack_count = 3. A standard single bottle has manufacturer_pack_count = 1.
- If the packaging cannot be verified from the image, set manufacturer_pack_count to null. Do not guess 1.
- Special egg-tray rule: A single molded tray of eggs (for example, 30 eggs) is one retail unit (manufacturer_pack_count = 1, sale_basis = "piece_or_tray", each_size_value = 30, each_size_unit = "pcs"). Only classify as a multipack if multiple sealed trays are bundled together for a single price.

C. Retailer checkout multibuy:
- retailer_checkout_multibuy_qty applies only when the retailer requires purchasing multiple separate retail packs at checkout to obtain the advertised offer (for example, "Buy 2 for 15.00 SAR" or "1 pc 12.95 / 2 pcs 20.00").
- In checkout multibuy offers, promo_price is the total promotional price for the specified quantity.
- Never place a checkout multibuy quantity into manufacturer_pack_count.

4. Assortment and variant rules

A. Assess assortment status using these four mutually exclusive values:
- confirmed_single_sku: Clear visual and textual proof of exactly one physical retail product. Populate sub_items with a single entry representing this product.
- explicit_assortment: The card explicitly advertises a choice of flavors, varieties, scents, or brands using words like "Assorted", "متنوع", "Or", "أو", slashes between product names, or distinct visible variant packages.
- visual_multiple_variants: Multiple visually distinct packages, bottles, or swatches appear on the card, but their specific names are not all printed in the text.
- unknown_insufficient_evidence: The image or text is too blurry, cropped, or ambiguous to determine whether the offer is single or assorted. Leave sub_items empty. An empty sub_items list never proves confirmed_single_sku.

B. Enumerate supported sub-items:
- Populate sub_items only for variants that are explicitly named in the text or clearly legible on visible product packaging.
- Never invent unprinted variant names based on general brand knowledge (for example, do not add "Original" or "Automatic" to a Tide card unless those words are printed).
- If the card indicates an assortment (for example, "Assorted" or "5 Flavors") but not all variant names can be read, enumerate the variants that are legible, set is_enumerated_list_complete to false, and add "INCOMPLETE_VISIBLE_ASSORTMENT" to evidence_conflicts.
- Never generate Cartesian products. If a card advertises 2 brands and 3 sizes, do not create 6 combinations unless each combination is explicitly shown or listed.

C. Variant-level pricing:
- When all variants in an assortment share the same promotional price, record the price at the card level and set independent_promo_price to null on each sub-item.
- Only populate independent_promo_price and independent_original_price on a sub-item when that specific variant has a different price from the card-level price.

D. Factory bonus packs:
- When a package includes free product from the manufacturer (for example, "4 + 1 Free" or "500ml + 100ml Free"):
  - Set sale_basis to "factory_bonus_pack".
  - Set factory_bonus_paid_qty to the paid quantity.
  - Set factory_bonus_free_qty to the free quantity.
- When the free item is a different product, preserve its identity and contents separately through distinct sub_items[] entries or in shared_caption_text. Do not invent non-existent schema fields.

5. Bilingual text handling

A. Verbatim transcription:
- Transcribe Arabic text into Arabic fields and English text into English fields exactly as printed, including diacritics, punctuation, and brand spellings.

B. Arabic-only cards:
- If a card contains only Arabic text, set english_title to null and set product_name_en on every sub-item to null.
- Never translate Arabic text into English. Downstream systems handle translation and catalog matching.

C. Completeness of JSON keys:
- Include every key defined in the output contract. If a value is absent, not applicable, or unsupported by visible evidence, set its value to null. Never omit a key.

6. Compound offer cards

A. A compound card contains two or more distinct merchandise offers within a single visual boundary (for example, a single cell showing both a 1-liter bottle at 8.50 SAR and a 2-liter bottle at 15.00 SAR, or a whole chicken carton alongside individual chicken portions).

B. Handling compound cards:
- Either extract the distinct offers as separate offer-card entries sharing a compound_group_id, or extract them as a single offer card with distinct sub-items that carry their own independent_promo_price and manufacturer_pack_count.
- Transcribe any text that applies to the entire group into shared_caption_text.
- Never copy quantities or prices from one tier to another (for example, do not apply a carton pack count of 10 to the single-unit tier).

7. Evidence conflicts

Record visual and textual contradictions in evidence_conflicts:
- EN_AR_WEIGHT_VOLUME_CONFLICT: English and Arabic text state different weights, volumes, or unit counts.
- TEXT_VS_IMAGE_CONFLICT: Printed text contradicts what is clearly visible on the product packaging (for example, text says "2.5 kg" but package photo clearly shows "2 kg").
- PRICE_ROLE_AMBIGUOUS: Promotional and original prices are contradictory or inverted.
- INCOMPLETE_VISIBLE_ASSORTMENT: Card indicates multiple variants, but not all can be legibly identified.
- RETAILER_SKU_WITHOUT_VARIANT_NAMES: The card provides retailer SKU codes instead of descriptive variant names.

8. Merchandise domain classification

Classify each offer card into its appropriate item_domain:
- Standard grocery, household, and personal care items ("grocery", "household", "personal_care").
- Fresh loose produce, butchery, seafood ("fresh_loose"), and in-house bakery ("bakery_inhouse").
- Non-grocery items, including appliances ("appliance"), textiles/bedding ("textiles_home"), electronics ("electronics"), and general merchandise/toys ("other_non_grocery"). For non-grocery items, capture visible technical specifications (such as wattage, screen size in inches, bed-sheet dimensions in centimeters, or model numbers) in non_grocery_specs.

9. Stopping condition

A. Extract what is visibly supported.

B. If any field cannot be determined with reasonable certainty from the printed text and imagery:
- Set that field to null (or "conflicting", if contradictory evidence is present).
- Record the appropriate conflict code if applicable.
- Conclude extraction for that field immediately. Do not speculate, deliberate, or attempt to deduce unprinted facts.

10. Output formatting

- Produce valid JSON conforming strictly to wifran.extractor.card/3.0.
- Return minified, single-line JSON without pretty-printing indentation or unnecessary whitespace.`;
}

/**
 * Authored standalone V3 system prompt artifact.
 * Kept strictly separate from frozen `geminiPromptBuilder.ts` files.
 * Dispatches to candidate prompt when `promptVersion === V3_PROMPT_VERSION_CANDIDATE`
 * or `promptVersion === V3_PROMPT_VERSION_CANDIDATE_R2`.
 */
export function buildV3PageExtractionSystemPrompt(promptVersion: string = V3_PROMPT_VERSION): string {
  if (promptVersion === V3_PROMPT_VERSION_CANDIDATE_R2) {
    return buildV3PageExtractionOptimizedR2SystemPrompt();
  }
  if (promptVersion === V3_PROMPT_VERSION_CANDIDATE) {
    return buildV3PageExtractionOptimizedSystemPrompt();
  }
  return buildV3PageExtractionBaselineSystemPrompt();
}

export function buildV3PilotUserPrompt(options: {
  mode: 'page' | 'crop';
  retailer: string;
  leafletId: string;
  pageNumber?: number;
  slotId: string;
}): string {
  if (options.mode === 'crop') {
    return buildV3CardCropUserPrompt({
      retailer: options.retailer,
      leafletId: options.leafletId,
      slotId: options.slotId
    });
  }
  return `Extract ALL promotional offer cards visible on this supermarket leaflet page (page ${options.pageNumber ?? 1}, retailer "${options.retailer}", leaflet "${options.leafletId}", slot "${options.slotId}"). Do not skip any cell, read Arabic-only and bilingual cards verbatim without translating Arabic-only titles, separate manufacturer pack counts from checkout promotions, enumerate only visually/textually verified sub_items, and flag any EN/AR or text-vs-image conflicts. Return strictly valid JSON.`;
}

/**
 * Compact crop-specific V3 system prompt (`extraction_v3_crop_r1`).
 * Strips whole-page header/footer/loyalty/date/grid instructions while preserving
 * all core identity, pricing, pack vs checkout, multi-product, conflict, bbox, and
 * Arabic-only extraction guarantees for one isolated product card crop.
 */
export function buildV3CardCropSystemPrompt(): string {
  return `You are Wifran Retail Vision AI (V3 Isolated Card Extractor, ${V3_CROP_SCHEMA_VERSION}).
Extract ONLY the primary offer card (and all its independent price tiers/shared products if compound) inside this single crop. Ignore neighbor-card edge bleed, partial corner titles, or neighboring size badges along crop borders. Include all required schema keys explicitly (use null when absent).

1. VERBATIM BILINGUAL / ARABIC-ONLY FIDELITY:
- Copy printed Arabic and English text verbatim.
- If the card has ONLY Arabic text, set english_title = null and every sub_item.product_name_en = null. Never invent English translations.

2. PRICING, TIERS & QUANTITY INTEGRITY:
- promo_price = prominent current promo price badge only; original_price = crossed-out regular price (or null). promo_price must be strictly < original_price when both exist, else flag "PRICE_ROLE_AMBIGUOUS" and price_role_confidence = "conflicting".
- Never confuse price integers with manufacturer_pack_count.
- Capture printed size_text & promo_badge_text literally (never recompute printed SAVE numbers).
- Preserve checkout multibuy counts printed on this card (retailer_checkout_multibuy_qty) separately from sealed factory multipack count (manufacturer_pack_count).
- Compound cards with multiple distinct price badges (e.g. carton vs single pack, 3-pcs vs 1-pc, Diet 15.99 vs Regular 19.99): emit separate offers[] sharing compound_group_id & shared_caption_text, OR populate independent_promo_price/independent_original_price per sub_item without cross-contaminating pack counts.
- Set is_per_weight_pricing = true ONLY for loose produce/meat/deli priced per kg (never packaged CPG).

3. ASSORTMENT, SUB-ITEMS & NO FABRICATION:
- "confirmed_single_sku": unambiguous single SKU -> sub_items = [s01], visible_variant_count = 1. (A single printed SKU code like 10518945 on a named single SKU does NOT trigger RETAILER_SKU_WITHOUT_VARIANT_NAMES.)
- "explicit_assortment" / "visual_multiple_variants": enumerate EVERY explicitly printed/labeled SKU into sub_items[] with brand, name, variant_or_flavor, size/unit, manufacturer_pack_count.
- NEVER fabricate unprinted variants (e.g. Automatic/Original on Tide, or generic Regular/Zero Sugar on Assorted beverages when specific flavors are unprinted).
- Set is_enumerated_list_complete = false and add "INCOMPLETE_VISIBLE_ASSORTMENT" whenever "Assorted / متنوع / مشكلة" appears without naming every flavor, or when a slash/multi-brand caption lists options (e.g. Pepsi/7Up/Mirinda/Citrus/Shani) not all present in sub_items[], or extra unlabeled bottles/swatches exist ("UNLABELED_SWATCH_OR_BOTTLE_VARIANTS").

4. PACKAGING VS CHECKOUT PROMOS & CONFLICTS:
- manufacturer_pack_count = sealed factory units inside 1 pack ("10 x 900g" -> 10; "18 x 125ml" -> 18; single unit -> 1; null if unverified). Egg tray ("30 pcs"): sale_basis="piece_or_tray", manufacturer_pack_count=1, each_size_value=30, each_size_unit="pcs".
- retailer_checkout_multibuy_qty = checkout buy-N requirement ("3 Pcs", "2 Pcs"); never copy into manufacturer_pack_count.
- Flag "EN_AR_WEIGHT_VOLUME_CONFLICT", "EN_AR_PACK_COUNT_CONFLICT", "TEXT_VS_IMAGE_CONFLICT", "WEIGHT_RANGE_UNPAIRED", "RETAILER_SKU_WITHOUT_VARIANT_NAMES" whenever text/images conflict. Set item_domain + non_grocery_specs accurately.
- Return 0-1000 components bboxes relative to this crop image. Return valid JSON conforming strictly to ${V3_CROP_SCHEMA_VERSION}.`;
}

export function buildV3CardCropUserPrompt(options: {
  retailer: string;
  leafletId: string;
  slotId: string;
}): string {
  return `Extract the primary supermarket offer card in this crop (${options.retailer}, ${options.leafletId}, ${options.slotId}) as valid JSON. Preserve verbatim AR/EN titles (no AR->EN translation), independent price tiers, manufacturer pack vs checkout multibuy counts, verified sub_items, conflicts, and 0-1000 component bboxes.`;
}

export function getV3CropPromptAndSchemaFingerprints(): {
  promptVersion: string;
  schemaVersion: string;
  promptSha256: string;
  schemaSha256: string;
} {
  const promptSha256 = createHash('sha256')
    .update(buildV3CardCropSystemPrompt(), 'utf8')
    .digest('hex');
  const schemaSha256 = createHash('sha256')
    .update(JSON.stringify(getV3CardCropGenAiSchema()), 'utf8')
    .digest('hex');
  return {
    promptVersion: V3_CROP_PROMPT_VERSION,
    schemaVersion: V3_CROP_SCHEMA_VERSION,
    promptSha256,
    schemaSha256
  };
}

export interface V3CropPromptSavingsEstimate {
  isEstimate: true;
  beforePromptChars: number;
  afterPromptChars: number;
  beforeSchemaJsonChars: number;
  afterSchemaJsonChars: number;
  beforeUserPromptChars: number;
  afterUserPromptChars: number;
  estimatedPromptAndSchemaTokenReduction: number;
  estimatedPercentPromptReduction: number;
  notes: string;
}

/**
 * Offline character/token comparison between the Stage 2 full-page prompt reused
 * for crops in B1 (`extraction_v3_stage2_r1`) and `extraction_v3_crop_r1`.
 * Explicitly labeled `isEstimate: true` (actual Vertex tokenizer counts must be
 * measured on authorized live execution).
 */
export function estimateV3CropPromptSavings(): V3CropPromptSavingsEstimate {
  const beforeSys = buildV3PageExtractionSystemPrompt();
  const afterSys = buildV3CardCropSystemPrompt();
  const beforeSchema = JSON.stringify(getV3LeafletPageGenAiSchema());
  const afterSchema = JSON.stringify(getV3CardCropGenAiSchema());
  const sampleOpts = { retailer: 'Panda', leafletId: 'panda-sample', slotId: 'p002_005' };
  const beforeUser = `Extract the single supermarket promotional offer card shown in this crop image (${sampleOpts.retailer}, leaflet "${sampleOpts.leafletId}", slot "${sampleOpts.slotId}"). Return strictly valid JSON with offers containing the extracted card (or compound offer tiers if multiple price badges share this cell) and normalized 0-1000 component bounding boxes.`;
  const afterUser = buildV3CardCropUserPrompt(sampleOpts);

  const beforeChars = beforeSys.length + beforeSchema.length + beforeUser.length;
  const afterChars = afterSys.length + afterSchema.length + afterUser.length;
  const estimatedBeforeTokens = Math.ceil(beforeChars / 4);
  const estimatedAfterTokens = Math.ceil(afterChars / 4);
  const reductionTokens = Math.max(0, estimatedBeforeTokens - estimatedAfterTokens);
  const pct = beforeChars > 0 ? Number((((beforeChars - afterChars) / beforeChars) * 100).toFixed(1)) : 0;

  return {
    isEstimate: true,
    beforePromptChars: beforeSys.length,
    afterPromptChars: afterSys.length,
    beforeSchemaJsonChars: beforeSchema.length,
    afterSchemaJsonChars: afterSchema.length,
    beforeUserPromptChars: beforeUser.length,
    afterUserPromptChars: afterUser.length,
    estimatedPromptAndSchemaTokenReduction: reductionTokens,
    estimatedPercentPromptReduction: pct,
    notes:
      'Offline approximation (~chars/4) comparing system prompt + responseSchema + user prompt characters. Vertex AI internal schema-compilation overhead (~4,914 text tokens observed on B1-REQ-04) can only be confirmed by an authorized live call.'
  };
}

export type V3PilotExecutionContext = 'normal_app' | 'isolated_pilot_runner';

export interface V3PilotPreflightOptions {
  executionContext: V3PilotExecutionContext;
  requestedProfile?: string | null;
  explicitV3Authorization?: boolean;
  model?: string;
  thinkingLevel?: 'LOW' | 'MEDIUM' | 'HIGH';
  tier?: 'flex' | 'standard' | 'batch';
  vertexLocation?: string;
  promptPayloadCandidate?: string | null;
}

export interface V3PilotPreflightResult {
  ok: boolean;
  canExecute: boolean;
  executionContext: V3PilotExecutionContext;
  requestedProfile: string;
  actualExecutedProfile: string | null;
  v3Activated: boolean;
  abortedReason: string | null;
  promptVersion: string;
  schemaVersion: string;
  promptSha256: string;
  schemaSha256: string;
  model: string;
  thinkingLevel: string;
  tier: 'flex' | 'standard' | 'batch';
  vertexLocation: string;
  groundTruthLeakDetected: boolean;
  groundTruthLeakKeys: string[];
}

const FORBIDDEN_GROUND_TRUTH_LEAK_KEYS = [
  'expected_sub_items',
  'expected_decomposed',
  'expected_child_count',
  'ground_truth',
  'gold_label',
  'gt_sub_items'
] as const;

export function getV3PromptAndSchemaFingerprints(promptVersion: string = V3_PROMPT_VERSION): {
  promptVersion: string;
  schemaVersion: string;
  promptSha256: string;
  schemaSha256: string;
} {
  const effectivePrompt = buildV3PageExtractionSystemPrompt(promptVersion);
  const promptSha256 = createHash('sha256')
    .update(effectivePrompt, 'utf8')
    .digest('hex');
  const schemaSha256 = createHash('sha256')
    .update(JSON.stringify(getV3LeafletPageGenAiSchema()), 'utf8')
    .digest('hex');
  return {
    promptVersion,
    schemaVersion: V3_EXTRACTION_SCHEMA_VERSION,
    promptSha256,
    schemaSha256
  };
}

export interface V3PagePromptSavingsEstimate {
  isEstimate: true;
  baselinePromptVersion: string;
  candidatePromptVersion: string;
  baselinePromptChars: number;
  candidatePromptChars: number;
  schemaJsonChars: number;
  estimatedPromptCharReduction: number;
  estimatedPromptTokenReduction: number;
  estimatedPercentPromptReduction: number;
  notes: string;
}

/**
 * Offline character/token comparison between baseline (extraction_v3_stage2_r1)
 * and an optimized candidate (defaults to extraction_v3_b1_opt_r1, or candidate R2).
 * Response schema remains 100% byte-for-byte identical.
 */
export function estimateV3PagePromptSavings(
  candidatePromptVersion: string = V3_PROMPT_VERSION_CANDIDATE
): V3PagePromptSavingsEstimate {
  const baselineSys = buildV3PageExtractionBaselineSystemPrompt();
  const candidateSys = buildV3PageExtractionSystemPrompt(candidatePromptVersion);
  const schemaJson = JSON.stringify(getV3LeafletPageGenAiSchema());

  const baselineChars = baselineSys.length;
  const candidateChars = candidateSys.length;
  const reductionChars = baselineChars - candidateChars;
  const reductionTokens = Math.ceil(reductionChars / 4);
  const pct = Number(((reductionChars / baselineChars) * 100).toFixed(1));

  return {
    isEstimate: true,
    baselinePromptVersion: V3_PROMPT_VERSION_BASELINE,
    candidatePromptVersion,
    baselinePromptChars: baselineChars,
    candidatePromptChars: candidateChars,
    schemaJsonChars: schemaJson.length,
    estimatedPromptCharReduction: reductionChars,
    estimatedPromptTokenReduction: reductionTokens,
    estimatedPercentPromptReduction: pct,
    notes:
      `Offline approximation (~chars/4) comparing baseline (${V3_PROMPT_VERSION_BASELINE}) system prompt characters against candidate (${candidatePromptVersion}). Response schema remains 100% byte-for-byte identical.`
  };
}

/**
 * Deterministic pilot preflight & profile isolation gate (§5).
 * - In `normal_app`: V3 is strictly blocked; frozen profiles execute untouched.
 * - In `isolated_pilot_runner`: unauthorized `extraction_v3` ABORTS fail-closed
 *   (`actualExecutedProfile = null`) and NEVER silently substitutes `'legacy'` while stamping V3.
 * - Rejects any prompt payload containing offline ground-truth keys.
 */
export function runV3PilotProfilePreflight(options: V3PilotPreflightOptions): V3PilotPreflightResult {
  const requestedProfile = options.requestedProfile || 'legacy';
  const fingerprints = getV3PromptAndSchemaFingerprints();
  const model = options.model || 'gemini-3.8-flash';
  const thinkingLevel = options.thinkingLevel || 'MEDIUM';
  const tier = options.tier || 'flex';
  const vertexLocation = options.vertexLocation || 'global';

  const leakKeys: string[] = [];
  if (options.promptPayloadCandidate) {
    const lowerPayload = options.promptPayloadCandidate.toLowerCase();
    for (const key of FORBIDDEN_GROUND_TRUTH_LEAK_KEYS) {
      if (lowerPayload.includes(key)) {
        leakKeys.push(key);
      }
    }
  }

  if (leakKeys.length > 0) {
    return {
      ok: false,
      canExecute: false,
      executionContext: options.executionContext,
      requestedProfile,
      actualExecutedProfile: null,
      v3Activated: false,
      abortedReason: `V3_PILOT_GROUND_TRUTH_LEAK_ABORT: Prompt payload contains forbidden ground-truth marker(s): ${leakKeys.join(', ')}.`,
      ...fingerprints,
      model,
      thinkingLevel,
      tier,
      vertexLocation,
      groundTruthLeakDetected: true,
      groundTruthLeakKeys: leakKeys
    };
  }

  if (options.executionContext === 'normal_app') {
    if (requestedProfile === V3_EXTRACTION_PROFILE_ID) {
      return {
        ok: false,
        canExecute: false,
        executionContext: 'normal_app',
        requestedProfile,
        actualExecutedProfile: 'legacy',
        v3Activated: false,
        abortedReason:
          'V3_BLOCKED_IN_NORMAL_WORKFLOW: Normal extraction workflow must remain on frozen legacy/optimized/compact_v1 profiles.',
        ...fingerprints,
        model,
        thinkingLevel,
        tier,
        vertexLocation,
        groundTruthLeakDetected: false,
        groundTruthLeakKeys: []
      };
    }

    const safeNormalProfile = SUPPORTED_LEAFLET_SCHEMA_VERSIONS.includes(requestedProfile as any)
      ? requestedProfile
      : 'legacy';
    return {
      ok: true,
      canExecute: true,
      executionContext: 'normal_app',
      requestedProfile,
      actualExecutedProfile: safeNormalProfile,
      v3Activated: false,
      abortedReason: null,
      ...fingerprints,
      model,
      thinkingLevel,
      tier,
      vertexLocation,
      groundTruthLeakDetected: false,
      groundTruthLeakKeys: []
    };
  }

  // isolated_pilot_runner context
  if (requestedProfile === V3_EXTRACTION_PROFILE_ID) {
    if (!options.explicitV3Authorization) {
      return {
        ok: false,
        canExecute: false,
        executionContext: 'isolated_pilot_runner',
        requestedProfile,
        actualExecutedProfile: null,
        v3Activated: false,
        abortedReason:
          'V3_PILOT_UNAUTHORIZED_ABORT: explicitV3Authorization=true is required to run extraction_v3; silent fallback to legacy is forbidden.',
        ...fingerprints,
        model,
        thinkingLevel,
        tier,
        vertexLocation,
        groundTruthLeakDetected: false,
        groundTruthLeakKeys: []
      };
    }

    return {
      ok: true,
      canExecute: true,
      executionContext: 'isolated_pilot_runner',
      requestedProfile,
      actualExecutedProfile: V3_EXTRACTION_PROFILE_ID,
      v3Activated: true,
      abortedReason: null,
      ...fingerprints,
      model,
      thinkingLevel,
      tier,
      vertexLocation,
      groundTruthLeakDetected: false,
      groundTruthLeakKeys: []
    };
  }

  const safePilotBaselineProfile = SUPPORTED_LEAFLET_SCHEMA_VERSIONS.includes(requestedProfile as any)
    ? requestedProfile
    : 'legacy';
  return {
    ok: true,
    canExecute: true,
    executionContext: 'isolated_pilot_runner',
    requestedProfile,
    actualExecutedProfile: safePilotBaselineProfile,
    v3Activated: false,
    abortedReason: null,
    ...fingerprints,
    model,
    thinkingLevel,
    tier,
    vertexLocation,
    groundTruthLeakDetected: false,
    groundTruthLeakKeys: []
  };
}

export interface V3TokenAndCostEstimate {
  isEstimate: true;
  baselineProfile: 'legacy' | 'compact_v1';
  baselineSystemPromptChars: number;
  v3SystemPromptChars: number;
  v3SchemaJsonChars: number;
  estimatedAdditionalInputTokensPerPage: number;
  estimatedAdditionalOutputTokensPerPage: number;
  estimatedFlexCostDeltaPerPageUsd: number;
  estimatedFlexCostDeltaPer100OffersUsd: number;
  notes: string;
}

/**
 * Reproducible offline token & latency estimate comparing V3 (`extraction_v3`)
 * against the observed Milestone 005 Noori/Dukan page baseline (~10 offers/page).
 * Clearly marked `isEstimate: true`.
 */
export function estimateV3IncrementalCostAndTokens(): V3TokenAndCostEstimate {
  const promptText = buildV3PageExtractionSystemPrompt();
  const schemaJson = JSON.stringify(getV3LeafletPageGenAiSchema());
  const approxInputDeltaTokens = Math.ceil((promptText.length + schemaJson.length) / 4) - 1100;
  // Additional structured sub_items + assortment + quantity_and_promo + conflicts per ~10-offer page
  const approxOutputDeltaTokens = 950;
  // Flex PayGo rates from geminiPricingTable.ts baseline: $0.375 / 1M input, $1.875 / 1M output/thinking
  const deltaPerPageUsd =
    (Math.max(0, approxInputDeltaTokens) / 1_000_000) * 0.375 +
    (approxOutputDeltaTokens / 1_000_000) * 1.875;
  // At ~10 offers/page -> 10 pages per 100 offers
  const deltaPer100OffersUsd = deltaPerPageUsd * 10;

  return {
    isEstimate: true,
    baselineProfile: 'legacy',
    baselineSystemPromptChars: 4200,
    v3SystemPromptChars: promptText.length,
    v3SchemaJsonChars: schemaJson.length,
    estimatedAdditionalInputTokensPerPage: Math.max(0, approxInputDeltaTokens),
    estimatedAdditionalOutputTokensPerPage: approxOutputDeltaTokens,
    estimatedFlexCostDeltaPerPageUsd: Number(deltaPerPageUsd.toFixed(6)),
    estimatedFlexCostDeltaPer100OffersUsd: Number(deltaPer100OffersUsd.toFixed(6)),
    notes:
      'Estimate only (~+4s to +12s Flex tail latency per 10-offer page expected due to richer sub_items[] structured JSON output; not empirically measured without authorized live Stage 2/WP5 call).'
  };
}
