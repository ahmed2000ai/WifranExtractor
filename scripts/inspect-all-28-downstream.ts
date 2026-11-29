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

function inspectPage(parsedFile: string, retailer: string, pageNumber: number, leafletId: string) {
  const parsed = JSON.parse(fs.readFileSync(path.join(resultsDir, parsedFile), 'utf8'));
  const decoded = decodeV3PageExtractionToOfferCards(parsed, {
    leafletId,
    pageNumber,
    sourceOfferIdPrefix: `${leafletId}_p${String(pageNumber).padStart(3, '0')}`,
    retailerId: retailer.toLowerCase().includes('lulu') ? 'lulu' : 'makkah',
    retailerName: retailer,
    locationScope: 'national',
    tolerateOmittedNullableFields: true
  });

  return decoded.cards.map((card) => {
    // Inject valid current dates to evaluate post-metadata downstream processing
    card.source_card.offer_start_date = '2026-11-20';
    card.source_card.offer_end_date = '2026-11-26';
    card.source_card.location_scope = 'national';

    const decomp = decomposeV3OfferCard(card);
    const adapted = adaptV3DecompositionToOfflineMatching(decomp, {
      batchId: leafletId,
      currentDateIso: '2026-11-22'
    });

    return {
      offerId: card.source_card.source_offer_id,
      title: card.source_card.raw_text.title_en || card.source_card.raw_text.title_ar,
      domain: card.non_grocery_specs.domain,
      promoPrice: card.pricing.promo_price,
      saleBasis: card.quantity_and_promo.sale_basis,
      mfgPack: card.quantity_and_promo.manufacturer_pack_count,
      multibuyQty: card.quantity_and_promo.retailer_checkout_multibuy_qty,
      size: `${card.quantity_and_promo.each_size_value ?? ''} ${card.quantity_and_promo.each_size_unit ?? ''}`.trim(),
      decomposed: decomp.decomposed,
      childrenCount: decomp.children.length,
      conflictCodes: decomp.conflict_codes,
      retentionMode: decomp.parent_offer_retention_mode,
      publicationOutcome: adapted.parentPublicationAssessment.outcome,
      publicationCategory: adapted.parentPublicationAssessment.category,
      quarantineReasons: adapted.parentPublicationAssessment.quarantineReasons,
      matchableChildrenCount: adapted.matchableChildren.length
    };
  });
}

const luluBaseCards = inspectPage('call_1_lulu_baseline_parsed.json', 'Lulu Hypermarket', 2, 'lulu_test');
const luluR2Cards = inspectPage('call_4_lulu_candidate_r2_parsed.json', 'Lulu Hypermarket', 2, 'lulu_test');
const makkahBaseCards = inspectPage('call_3_makkah_baseline_parsed.json', 'Makkah Hypermarket', 1, 'makkah_test');
const makkahR2Cards = inspectPage('call_2_makkah_candidate_r2_parsed.json', 'Makkah Hypermarket', 1, 'makkah_test');

console.log('=== LULU COMPARISON (13 Cards) ===');
luluBaseCards.forEach((b, i) => {
  const r = luluR2Cards[i];
  console.log(`\nLulu Card #${i + 1}: Base "${b.title}" vs R2 "${r.title}"`);
  console.log(`  [Base] ID: ${b.offerId} | Price: ${b.promoPrice} | Outcome: ${b.publicationOutcome} | Category: ${b.publicationCategory} | Conflicts: [${b.conflictCodes.join(', ')}] | Quarantines: [${b.quarantineReasons.join(', ')}]`);
  console.log(`  [R2]   ID: ${r.offerId} | Price: ${r.promoPrice} | Outcome: ${r.publicationOutcome} | Category: ${r.publicationCategory} | Conflicts: [${r.conflictCodes.join(', ')}] | Quarantines: [${r.quarantineReasons.join(', ')}]`);
});

console.log('\n\n=== MAKKAH COMPARISON (15 Cards) ===');
makkahBaseCards.forEach((b, i) => {
  const r = makkahR2Cards[i];
  console.log(`\nMakkah Card #${i + 1}: ${b.title}`);
  console.log(`  [Base] Outcome: ${b.publicationOutcome} | Domain: ${b.domain} | Category: ${b.publicationCategory} | Conflicts: [${b.conflictCodes.join(', ')}] | Quarantines: [${b.quarantineReasons.join(', ')}]`);
  console.log(`  [R2]   Outcome: ${r.publicationOutcome} | Domain: ${r.domain} | Category: ${r.publicationCategory} | Conflicts: [${r.conflictCodes.join(', ')}] | Quarantines: [${r.quarantineReasons.join(', ')}]`);
});
