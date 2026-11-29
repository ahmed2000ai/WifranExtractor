import * as fs from 'fs';
import * as path from 'path';
import {
  decodeV3PageExtractionToOfferCards
} from '../src/shared/schemas/leafletPageExtractionV3Schema';
import {
  decomposeV3OfferCard
} from '../src/main/ocr/offerV3DecompositionEngine';
import {
  adaptV3DecompositionToOfflineMatching
} from '../src/main/db/v3MatchingInputAdapter';

const resultsDir = path.resolve('benchmarks/b1-prompt-optimization-ab/results');
const luluBaseParsed = JSON.parse(fs.readFileSync(path.join(resultsDir, 'call_1_lulu_baseline_parsed.json'), 'utf8'));
const luluR2Parsed = JSON.parse(fs.readFileSync(path.join(resultsDir, 'call_4_lulu_candidate_r2_parsed.json'), 'utf8'));

const luluBaseDec = decodeV3PageExtractionToOfferCards(luluBaseParsed, {
  leafletId: 'lulu_test',
  pageNumber: 2,
  sourceOfferIdPrefix: 'lulu_p002',
  retailerId: 'lulu',
  retailerName: 'Lulu Hypermarket',
  tolerateOmittedNullableFields: true
});

const luluR2Dec = decodeV3PageExtractionToOfferCards(luluR2Parsed, {
  leafletId: 'lulu_test',
  pageNumber: 2,
  sourceOfferIdPrefix: 'lulu_p002',
  retailerId: 'lulu',
  retailerName: 'Lulu Hypermarket',
  tolerateOmittedNullableFields: true
});

// Find L07 in both
const l07Base = luluBaseDec.cards.find(c => c.source_card.raw_text.title_en?.includes('Tuna'));
const l07R2 = luluR2Dec.cards.find(c => c.source_card.raw_text.title_en?.includes('Tuna'));

console.log('=================================================================');
console.log('   DEEP DIVE: LULU L07 (AFIA CORN OIL 1.5L 2s + TUNA 90g FREE)');
console.log('=================================================================');

console.log('\n--- BASELINE L07 ---');
if (l07Base) {
  // Supply valid active dates to simulate downstream ingestion with metadata
  l07Base.source_card.offer_start_date = '2026-11-20';
  l07Base.source_card.offer_end_date = '2026-11-26';
  l07Base.source_card.location_scope = 'national';
  const decompBase = decomposeV3OfferCard(l07Base);
  const adaptedBase = adaptV3DecompositionToOfflineMatching(decompBase, {
    batchId: 'lulu_test',
    currentDateIso: '2026-11-22'
  });
  console.log('Card ID:', l07Base.source_card.source_offer_id);
  console.log('Title EN:', l07Base.source_card.raw_text.title_en);
  console.log('Promo Price:', l07Base.pricing.promo_price);
  console.log('Sale Basis:', l07Base.quantity_and_promo.sale_basis);
  console.log('Paid Qty:', l07Base.quantity_and_promo.factory_bonus_paid_qty, 'Free Qty:', l07Base.quantity_and_promo.factory_bonus_free_qty, 'Mfg Pack Count:', l07Base.quantity_and_promo.manufacturer_pack_count);
  console.log('Sub-items in Card:', JSON.stringify(l07Base.sub_items, null, 2));
  console.log('Decomposition Decomposed?:', decompBase.decomposed);
  console.log('Decomposition Basis:', decompBase.decomposition_basis);
  console.log('Children count:', decompBase.children.length);
  console.log('Retention Mode:', decompBase.parent_offer_retention_mode);
  console.log('Conflict Codes:', decompBase.conflict_codes);
  console.log('Publication Assessment Outcome:', adaptedBase.parentPublicationAssessment.outcome);
  console.log('Quarantine Reasons:', adaptedBase.parentPublicationAssessment.quarantineReasons);
  console.log('Matchable Children Count:', adaptedBase.matchableChildren.length);
  console.log('Matchable Children:', JSON.stringify(adaptedBase.matchableChildren, null, 2));
}

console.log('\n--- CANDIDATE R2 L07 ---');
if (l07R2) {
  l07R2.source_card.offer_start_date = '2026-11-20';
  l07R2.source_card.offer_end_date = '2026-11-26';
  l07R2.source_card.location_scope = 'national';
  const decompR2 = decomposeV3OfferCard(l07R2);
  const adaptedR2 = adaptV3DecompositionToOfflineMatching(decompR2, {
    batchId: 'lulu_test',
    currentDateIso: '2026-11-22'
  });
  console.log('Card ID:', l07R2.source_card.source_offer_id);
  console.log('Title EN:', l07R2.source_card.raw_text.title_en);
  console.log('Title AR:', l07R2.source_card.raw_text.title_ar);
  console.log('Promo Badge:', l07R2.source_card.raw_text.promo_badge_text);
  console.log('Evidence Ledger:', JSON.stringify(l07R2.evidence_ledger, null, 2));
  console.log('Assortment:', JSON.stringify(l07R2.assortment, null, 2));
  console.log('Promo Price:', l07R2.pricing.promo_price);
  console.log('Sale Basis:', l07R2.quantity_and_promo.sale_basis);
  console.log('Paid Qty:', l07R2.quantity_and_promo.factory_bonus_paid_qty, 'Free Qty:', l07R2.quantity_and_promo.factory_bonus_free_qty, 'Mfg Pack Count:', l07R2.quantity_and_promo.manufacturer_pack_count);
  console.log('Sub-items in Card:', JSON.stringify(l07R2.sub_items, null, 2));
  console.log('Decomposition Decomposed?:', decompR2.decomposed);
  console.log('Decomposition Basis:', decompR2.decomposition_basis);
  console.log('Children count:', decompR2.children.length);
  console.log('Children detail:', JSON.stringify(decompR2.children, null, 2));
  console.log('Retention Mode:', decompR2.parent_offer_retention_mode);
  console.log('Conflict Codes:', decompR2.conflict_codes);
  console.log('Publication Assessment Outcome:', adaptedR2.parentPublicationAssessment.outcome);
  console.log('Quarantine Reasons:', adaptedR2.parentPublicationAssessment.quarantineReasons);
  console.log('Matchable Children Count:', adaptedR2.matchableChildren.length);
  console.log('Matchable Children:', JSON.stringify(adaptedR2.matchableChildren, null, 2));
  console.log('Per Unit Pricing:', JSON.stringify(adaptedR2.parentPublicationAssessment.perUnitPricing, null, 2));
  console.log('Comparison Disabled:', adaptedR2.parentPublicationAssessment.comparisonDisabled);
  console.log('Is Eligible for Non-Catalog:', adaptedR2.parentPublicationAssessment.isEligibleForNonCatalogPublication);
}
