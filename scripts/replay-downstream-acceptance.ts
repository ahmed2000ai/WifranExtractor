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

interface ReplayCallSpec {
  callId: string;
  retailer: string;
  leafletId: string;
  pageNumber: number;
  label: string;
  file: string;
}

const calls: ReplayCallSpec[] = [
  {
    callId: 'call_1_lulu_baseline',
    retailer: 'Lulu Hypermarket',
    leafletId: 'lulu_p2_400dpi_ab_benchmark',
    pageNumber: 2,
    label: 'Lulu Baseline (Call 1)',
    file: 'call_1_lulu_baseline_parsed.json'
  },
  {
    callId: 'call_4_lulu_candidate_r2',
    retailer: 'Lulu Hypermarket',
    leafletId: 'lulu_p2_400dpi_ab_benchmark',
    pageNumber: 2,
    label: 'Lulu Candidate R2 (Call 4)',
    file: 'call_4_lulu_candidate_r2_parsed.json'
  },
  {
    callId: 'call_3_makkah_baseline',
    retailer: 'Makkah Hypermarket',
    leafletId: 'makkah_p1_400dpi_ab_benchmark',
    pageNumber: 1,
    label: 'Makkah Baseline (Call 3)',
    file: 'call_3_makkah_baseline_parsed.json'
  },
  {
    callId: 'call_2_makkah_candidate_r2',
    retailer: 'Makkah Hypermarket',
    leafletId: 'makkah_p1_400dpi_ab_benchmark',
    pageNumber: 1,
    label: 'Makkah Candidate R2 (Call 2)',
    file: 'call_2_makkah_candidate_r2_parsed.json'
  }
];

export interface ProcessedCard {
  offerNumber: number;
  sourceOfferId: string;
  englishTitle: string | null;
  arabicTitle: string | null;
  promoPrice: number | null;
  originalPrice: number | null;
  saleBasis: string | null;
  manufacturerPackCount: number | null;
  eachSizeValue: number | null;
  eachSizeUnit: string | null;
  itemDomain: string | null;
  decomposed: boolean;
  decompositionBasis: string | null;
  childrenCount: number;
  children: Array<{
    candidateId: string;
    subItemRef: string;
    brandEn: string | null;
    productNameEn: string | null;
    variantOrFlavor: string | null;
    promoPrice: number | null;
    packCount: number | null;
    sizeValue: number | null;
    sizeUnit: string | null;
  }>;
  conflictCodes: string[];
  retentionMode: string;
  publicationOutcome: string;
  publicationCategory: string | null;
  quarantineReasons: string[];
  isEligibleForNonCatalog: boolean;
  matchableChildrenCount: number;
  unresolvedChildrenCount: number;
  matchableChildren: Array<{
    subItemRef: string;
    productNameEn: string | null;
    normalizedSearchText: string;
    brandQuery: string | null;
    expectedPromoPrice: number | null;
  }>;
}

const replaySummary: Record<string, any> = {};

for (const call of calls) {
  const filePath = path.join(resultsDir, call.file);
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));

  const decoded = decodeV3PageExtractionToOfferCards(parsed, {
    leafletId: call.leafletId,
    pageNumber: call.pageNumber,
    sourceOfferIdPrefix: `${call.leafletId}_p${String(call.pageNumber).padStart(3, '0')}`,
    retailerId: call.retailer.toLowerCase().includes('lulu') ? 'lulu' : 'makkah',
    retailerName: call.retailer,
    tolerateOmittedNullableFields: true
  });

  const processedCards: ProcessedCard[] = [];

  for (const card of decoded.cards) {
    const decomp = decomposeV3OfferCard(card);
    const adapted = adaptV3DecompositionToOfflineMatching(decomp, {
      batchId: call.leafletId
    });

    processedCards.push({
      offerNumber: Number(card.source_card.source_offer_id.split('_').pop()),
      sourceOfferId: card.source_card.source_offer_id,
      englishTitle: card.source_card.raw_text.title_en,
      arabicTitle: card.source_card.raw_text.title_ar,
      promoPrice: card.pricing.promo_price,
      originalPrice: card.pricing.original_price,
      saleBasis: card.quantity_and_promo.sale_basis,
      manufacturerPackCount: card.quantity_and_promo.manufacturer_pack_count,
      eachSizeValue: card.quantity_and_promo.each_size_value,
      eachSizeUnit: card.quantity_and_promo.each_size_unit,
      itemDomain: card.non_grocery_specs.domain,
      decomposed: decomp.decomposed,
      decompositionBasis: decomp.decomposition_basis,
      childrenCount: decomp.children.length,
      children: decomp.children.map(c => ({
        candidateId: c.candidate_id,
        subItemRef: c.sub_item_ref,
        brandEn: c.brand_en,
        productNameEn: c.product_name_en,
        variantOrFlavor: c.variant_or_flavor,
        promoPrice: c.derived_promo_price,
        packCount: c.manufacturer_pack_count,
        sizeValue: c.each_size_value,
        sizeUnit: c.each_size_unit
      })),
      conflictCodes: decomp.conflict_codes,
      retentionMode: decomp.parent_offer_retention_mode,
      publicationOutcome: adapted.parentPublicationAssessment.outcome,
      publicationCategory: adapted.parentPublicationAssessment.category,
      quarantineReasons: adapted.parentPublicationAssessment.quarantineReasons,
      isEligibleForNonCatalog: adapted.parentPublicationAssessment.isEligibleForNonCatalogPublication,
      matchableChildrenCount: adapted.matchableChildren.length,
      unresolvedChildrenCount: adapted.unresolvedChildren.length,
      matchableChildren: adapted.matchableChildren.map(mc => ({
        subItemRef: mc.subItemRef,
        productNameEn: mc.productNameEn,
        normalizedSearchText: mc.normalizedSearchText,
        brandQuery: mc.brandQuery,
        expectedPromoPrice: mc.expectedPromoPrice
      }))
    });
  }

  replaySummary[call.callId] = {
    label: call.label,
    schemaValid: decoded.schemaValid,
    schemaErrors: decoded.schemaErrors,
    totalCards: decoded.cards.length,
    processedCards
  };
}

// Save detailed replay JSON for offline inspection
fs.writeFileSync(
  path.join(resultsDir, 'downstream_replay_summary.json'),
  JSON.stringify(replaySummary, null, 2),
  'utf8'
);

console.log('=== DOWNSTREAM REPLAY EXECUTION COMPLETED ===');
for (const [id, summary] of Object.entries(replaySummary)) {
  console.log(`\n--- ${summary.label} (${id}) ---`);
  console.log(`  Schema Valid: ${summary.schemaValid} (Errors: ${summary.schemaErrors.length})`);
  console.log(`  Cards Processed: ${summary.totalCards}`);
  const outcomes = summary.processedCards.map((c: ProcessedCard) => c.publicationOutcome);
  const outcomeCounts = outcomes.reduce((acc: any, o: string) => {
    acc[o] = (acc[o] || 0) + 1;
    return acc;
  }, {});
  console.log(`  Publication Outcomes:`, outcomeCounts);
}
