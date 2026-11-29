import * as fs from 'fs';
import * as path from 'path';
import { v3PageExtractionCardSchema } from '../src/shared/schemas/leafletPageExtractionV3Schema';

const resultsDir = path.resolve('benchmarks/b1-prompt-optimization-ab/results');

const luluBase = JSON.parse(fs.readFileSync(path.join(resultsDir, 'call_1_lulu_baseline_parsed.json'), 'utf8')).offers;
const luluR2 = JSON.parse(fs.readFileSync(path.join(resultsDir, 'call_4_lulu_candidate_r2_parsed.json'), 'utf8')).offers;

const makkahBase = JSON.parse(fs.readFileSync(path.join(resultsDir, 'call_3_makkah_baseline_parsed.json'), 'utf8')).offers;
const makkahR2 = JSON.parse(fs.readFileSync(path.join(resultsDir, 'call_2_makkah_candidate_r2_parsed.json'), 'utf8')).offers;

console.log('=== LULU COMPARISON (13 Offers) ===');
console.log(`Baseline offers: ${luluBase.length} | Candidate R2 offers: ${luluR2.length}`);

for (let i = 0; i < Math.max(luluBase.length, luluR2.length); i++) {
  const b = luluBase[i];
  const r = luluR2[i];
  console.log(`\nOffer #${i + 1}:`);
  console.log(`  [Baseline]     Title: "${b?.english_title || b?.arabic_title}" | Price: ${b?.promo_price} (Orig: ${b?.original_price}) | Pack: ${b?.manufacturer_pack_count} | Size: ${b?.each_size_value} ${b?.each_size_unit} | SaleBasis: ${b?.sale_basis} | Domain: ${b?.item_domain}`);
  console.log(`  [Candidate R2] Title: "${r?.english_title || r?.arabic_title}" | Price: ${r?.promo_price} (Orig: ${r?.original_price}) | Pack: ${r?.manufacturer_pack_count} | Size: ${r?.each_size_value} ${r?.each_size_unit} | SaleBasis: ${r?.sale_basis} | Domain: ${r?.item_domain}`);
  if (b?.components && r?.components) {
    console.log(`  [Boxes B] Graphic: [${b.components.product_graphic_box}] | Price: [${b.components.promo_price_box}] | Title: [${b.components.title_text_box}]`);
    console.log(`  [Boxes R] Graphic: [${r.components.product_graphic_box}] | Price: [${r.components.promo_price_box}] | Title: [${r.components.title_text_box}]`);
  }
}

console.log('\n\n=== MAKKAH COMPARISON (15 Offers) ===');
console.log(`Baseline offers: ${makkahBase.length} | Candidate R2 offers: ${makkahR2.length}`);

for (let i = 0; i < Math.max(makkahBase.length, makkahR2.length); i++) {
  const b = makkahBase[i];
  const r = makkahR2[i];
  console.log(`\nOffer #${i + 1}:`);
  console.log(`  [Baseline]     Title: "${b?.english_title || b?.arabic_title}" | Price: ${b?.promo_price} (Orig: ${b?.original_price}) | Pack: ${b?.manufacturer_pack_count} | Size: ${b?.each_size_value} ${b?.each_size_unit} | SaleBasis: ${b?.sale_basis} | Domain: ${b?.item_domain} | Weighed: ${b?.is_per_weight_pricing}`);
  console.log(`  [Candidate R2] Title: "${r?.english_title || r?.arabic_title}" | Price: ${r?.promo_price} (Orig: ${r?.original_price}) | Pack: ${r?.manufacturer_pack_count} | Size: ${r?.each_size_value} ${r?.each_size_unit} | SaleBasis: ${r?.sale_basis} | Domain: ${r?.item_domain} | Weighed: ${r?.is_per_weight_pricing}`);
  if (b?.non_grocery_specs || r?.non_grocery_specs) {
    console.log(`  [Specs B]: ${JSON.stringify(b?.non_grocery_specs)}`);
    console.log(`  [Specs R]: ${JSON.stringify(r?.non_grocery_specs)}`);
  }
  if (b?.components && r?.components) {
    console.log(`  [Boxes B] Graphic: [${b.components.product_graphic_box}] | Price: [${b.components.promo_price_box}]`);
    console.log(`  [Boxes R] Graphic: [${r.components.product_graphic_box}] | Price: [${r.components.promo_price_box}]`);
  }
}

function summarizeBBoxes(offers: any[], label: string) {
  let validGraphic = 0, validPrice = 0, validTitle = 0, validOrig = 0, validSizeBadge = 0;
  offers.forEach(o => {
    const c = o.components;
    if (c) {
      if (Array.isArray(c.product_graphic_box) && c.product_graphic_box.length === 4) validGraphic++;
      if (Array.isArray(c.promo_price_box) && c.promo_price_box.length === 4) validPrice++;
      if (Array.isArray(c.title_text_box) && c.title_text_box.length === 4) validTitle++;
      if (Array.isArray(c.original_price_box) && c.original_price_box.length === 4) validOrig++;
      if (Array.isArray(c.unit_and_size_badge_box) && c.unit_and_size_badge_box.length === 4) validSizeBadge++;
    }
  });
  console.log(`\n${label} (Total offers: ${offers.length}):`);
  console.log(`  - product_graphic_box: ${validGraphic}/${offers.length}`);
  console.log(`  - promo_price_box:     ${validPrice}/${offers.length}`);
  console.log(`  - title_text_box:       ${validTitle}/${offers.length}`);
  console.log(`  - original_price_box:   ${validOrig}/${offers.length}`);
  console.log(`  - unit_size_badge_box:  ${validSizeBadge}/${offers.length}`);
}

console.log('\n=== BOUNDING BOX SUMMARY ===');
summarizeBBoxes(luluBase, 'Lulu Baseline (Call 1)');
summarizeBBoxes(luluR2, 'Lulu Candidate R2 (Call 4)');
summarizeBBoxes(makkahBase, 'Makkah Baseline (Call 3)');
summarizeBBoxes(makkahR2, 'Makkah Candidate R2 (Call 2)');

function validateCards(offers: any[], label: string) {
  let valid = 0;
  let invalid = 0;
  const errors: string[] = [];
  offers.forEach((o, i) => {
    const res = v3PageExtractionCardSchema.safeParse(o);
    if (res.success) {
      valid++;
    } else {
      invalid++;
      errors.push(`Offer #${i + 1} (${o.english_title}): ${res.error.issues.map(e => e.path.join('.') + ' - ' + e.message).join('; ')}`);
    }
  });
  console.log(`\nZod Schema Conformance — ${label}:`);
  console.log(`  Valid: ${valid}/${offers.length} (${((valid / offers.length) * 100).toFixed(1)}%) | Invalid: ${invalid}`);
  if (errors.length > 0) {
    errors.forEach(e => console.log(`  - ${e}`));
  }
}

console.log('\n=== ZOD SCHEMA VALIDATION ===');
validateCards(luluBase, 'Lulu Baseline (Call 1)');
validateCards(luluR2, 'Lulu Candidate R2 (Call 4)');
validateCards(makkahBase, 'Makkah Baseline (Call 3)');
validateCards(makkahR2, 'Makkah Candidate R2 (Call 2)');
