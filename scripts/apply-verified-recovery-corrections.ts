import fs from 'fs';
import path from 'path';
import { revalidateOfferItem } from '../src/shared/utils/offerRevalidation';
import { BatchOrchestrationService } from '../src/main/batch/batchOrchestrationService';
import { CatalogMatchingOrchestrator } from '../src/main/batch/catalogMatchingOrchestrator';
import { summarizeBatchReviewTriage } from '../src/shared/utils/reviewTriageClassifier';
import { CatalogPublicationService } from '../src/main/db/catalogPublicationService';
import { BrandGroupingService } from '../src/main/db/brandGroupingService';
import { evaluateIdentitySufficiency } from '../src/main/db/productIdentityPolicy';

const DRAFT_PATH = path.resolve('Extracts/lulu-hypermarket-63803769-jeddah/staged-draft.json');
const BATCH_ID = 'batch-2026-11-19T23-26-10-ff5585';

interface CorrectionDef {
  id: string;
  inner_pack_count: number;
  each_size_value: number | null;
  each_size_unit: string | null;
  total_content_value: number | null;
  total_content_unit: string | null;
  sale_unit_type: string;
  assortment_status?: string;
  v3RetentionMode: string;
  clearedConflicts: string[];
  evidenceNote: string;
}

const CORRECTIONS: CorrectionDef[] = [
  {
    id: 'leaflet-001_p003_001',
    inner_pack_count: 2,
    each_size_value: 100,
    each_size_unit: 'pcs',
    total_content_value: 200,
    total_content_unit: 'pcs',
    sale_unit_type: 'pack',
    v3RetentionMode: 'reconciled_single_sku',
    clearedConflicts: ['PROMO_QTY_VS_MFG_PACK_CONFLICT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'LuLu Tea Bag Twin Pack: 2 boxes of 100 tea bags = 200 tea bags total (math: 2 * 100 = 200 pcs)'
  },
  {
    id: 'leaflet-001_p003_005',
    inner_pack_count: 1,
    each_size_value: 237.5,
    each_size_unit: 'g',
    total_content_value: 237.5,
    total_content_unit: 'g',
    sale_unit_type: 'piece',
    v3RetentionMode: 'reconciled_single_sku',
    clearedConflicts: ['PROMO_QTY_VS_MFG_PACK_CONFLICT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'Nescafe Classic 190g + 47.5g bonus = 237.5g total net weight single retail jar (math: 1 * 237.5 = 237.5 g)'
  },
  {
    id: 'leaflet-001_p003_010',
    inner_pack_count: 10,
    each_size_value: 5.2,
    each_size_unit: 'g',
    total_content_value: 52,
    total_content_unit: 'g',
    sale_unit_type: 'box',
    assortment_status: 'unsplit_assortment',
    v3RetentionMode: 'unsplit_assortment',
    clearedConflicts: ['PROMO_QTY_VS_MFG_PACK_CONFLICT', 'INCOMPLETE_VISIBLE_ASSORTMENT', 'UNLABELED_SWATCH_OR_BOTTLE_VARIANTS'],
    evidenceNote: 'Edition Coffee Capsules 10s: Box of 10 capsules, 52g total net weight (math: 10 * 5.2 = 52 g)'
  },
  {
    id: 'leaflet-001_p004_008',
    inner_pack_count: 6,
    each_size_value: 160,
    each_size_unit: 'g',
    total_content_value: 960,
    total_content_unit: 'g',
    sale_unit_type: 'box',
    v3RetentionMode: 'reconciled_single_sku',
    clearedConflicts: ['EN_AR_WEIGHT_VOLUME_CONFLICT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'Sterilized Cream 6x160g: Box of 6 cans of 160g each = 960g total (math: 6 * 160 = 960 g)'
  },
  {
    id: 'leaflet-001_p007_010',
    inner_pack_count: 50,
    each_size_value: 2.5,
    each_size_unit: 'g',
    total_content_value: 125,
    total_content_unit: 'g',
    sale_unit_type: 'box',
    v3RetentionMode: 'reconciled_single_sku',
    clearedConflicts: ['PROMO_QTY_VS_MFG_PACK_CONFLICT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'Steviana Slim Sweetener 50x2.5g: Box of 50 sachets of 2.5g = 125g total (math: 50 * 2.5 = 125 g)'
  },
  {
    id: 'leaflet-001_p009_007',
    inner_pack_count: 2,
    each_size_value: 70,
    each_size_unit: 'g',
    total_content_value: 140,
    total_content_unit: 'g',
    sale_unit_type: 'pack',
    v3RetentionMode: 'reconciled_single_sku',
    clearedConflicts: ['EN_AR_PACK_COUNT_CONFLICT', 'INCOMPLETE_VISIBLE_ASSORTMENT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'Hectares Hand Cooked Crinkles Chips 70g x 2 pcs promo multipack (math: 2 * 70 = 140 g)'
  },
  {
    id: 'leaflet-001_p010_002',
    inner_pack_count: 12,
    each_size_value: 34,
    each_size_unit: 'g',
    total_content_value: 408,
    total_content_unit: 'g',
    sale_unit_type: 'box',
    v3RetentionMode: 'reconciled_single_sku',
    clearedConflicts: ['PROMO_QTY_VS_MFG_PACK_CONFLICT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'Oreo Biscuit Marvel 12x34g: Box of 12 snack packs of 34g each = 408g total (math: 12 * 34 = 408 g)'
  },
  {
    id: 'leaflet-001_p011_002',
    inner_pack_count: 30,
    each_size_value: 13.33,
    each_size_unit: 'g',
    total_content_value: 400,
    total_content_unit: 'g',
    sale_unit_type: 'box',
    v3RetentionMode: 'reconciled_single_sku',
    clearedConflicts: ['PROMO_QTY_VS_MFG_PACK_CONFLICT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'Minis Mix 30s Pouch: 400g pouch containing 30 mini bars (math: 30 * 13.33 = 400 g)'
  },
  {
    id: 'leaflet-001_p011_003',
    inner_pack_count: 18,
    each_size_value: 10,
    each_size_unit: 'g',
    total_content_value: 180,
    total_content_unit: 'g',
    sale_unit_type: 'box',
    v3RetentionMode: 'reconciled_single_sku',
    clearedConflicts: ['PROMO_QTY_VS_MFG_PACK_CONFLICT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'Selections Mix 18s Pouch: 180g pouch containing 18 mini bars of 10g (math: 18 * 10 = 180 g)'
  },
  {
    id: 'leaflet-001_p011_004',
    inner_pack_count: 18,
    each_size_value: 20.5,
    each_size_unit: 'g',
    total_content_value: 369,
    total_content_unit: 'g',
    sale_unit_type: 'box',
    v3RetentionMode: 'reconciled_single_sku',
    clearedConflicts: ['PROMO_QTY_VS_MFG_PACK_CONFLICT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'KitKat 2Finger 18x20.5g: Box of 18 bars of 20.5g each = 369g total (math: 18 * 20.5 = 369 g)'
  },
  {
    id: 'leaflet-001_p011_009',
    inner_pack_count: 6,
    each_size_value: 22,
    each_size_unit: 'g',
    total_content_value: 132,
    total_content_unit: 'g',
    sale_unit_type: 'box',
    v3RetentionMode: 'reconciled_single_sku',
    clearedConflicts: ['PROMO_QTY_VS_MFG_PACK_CONFLICT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'Nutella B-Ready Bar 6x132g: Box of 6 bars, 132g total box net weight (math: 6 * 22 = 132 g)'
  },
  {
    id: 'leaflet-001_p013_002',
    inner_pack_count: 10,
    each_size_value: 25,
    each_size_unit: 'g',
    total_content_value: 250,
    total_content_unit: 'g',
    sale_unit_type: 'box',
    v3RetentionMode: 'reconciled_single_sku',
    clearedConflicts: ['PROMO_QTY_VS_MFG_PACK_CONFLICT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'Jelly Buko Pandan 10x25g: Box of 10 sachets of 25g each = 250g total (math: 10 * 25 = 250 g)'
  },
  {
    id: 'leaflet-001_p013_006',
    inner_pack_count: 2,
    each_size_value: 1,
    each_size_unit: 'l',
    total_content_value: 2,
    total_content_unit: 'l',
    sale_unit_type: 'pack',
    v3RetentionMode: 'reconciled_single_sku',
    clearedConflicts: ['PROMO_QTY_VS_MFG_PACK_CONFLICT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'Vinegar & Soy Sauce Value Pack: 2 bottles of 1L each = 2L total bundle (math: 2 * 1 = 2 l)'
  },
  {
    id: 'leaflet-001_p015_001',
    inner_pack_count: 1,
    each_size_value: 140,
    each_size_unit: 'g',
    total_content_value: 140,
    total_content_unit: 'g',
    sale_unit_type: 'piece',
    v3RetentionMode: 'reconciled_single_sku',
    clearedConflicts: ['EN_AR_PACK_COUNT_CONFLICT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'Kopiko Capucino Candy: Single retail bag 140g (math: 1 * 140 = 140 g)'
  },
  {
    id: 'leaflet-001_p018_012',
    inner_pack_count: 1,
    each_size_value: 5,
    each_size_unit: 'l',
    total_content_value: 5,
    total_content_unit: 'l',
    sale_unit_type: 'piece',
    v3RetentionMode: 'reconciled_single_sku',
    clearedConflicts: ['EN_AR_WEIGHT_VOLUME_CONFLICT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'Catsan Cat Litter: Single retail bag 5L (math: 1 * 5 = 5 l)'
  },
  {
    id: 'leaflet-001_p019_001',
    inner_pack_count: 1,
    each_size_value: 135,
    each_size_unit: 'g',
    total_content_value: 135,
    total_content_unit: 'g',
    sale_unit_type: 'piece',
    assortment_status: 'unsplit_assortment',
    v3RetentionMode: 'unsplit_assortment',
    clearedConflicts: ['PROMO_QTY_VS_MFG_PACK_CONFLICT', 'INCOMPLETE_VISIBLE_ASSORTMENT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'Kettle Cooked Chips Bliss 135g / Just 150g assortment @ SAR 9.95 per piece'
  },
  {
    id: 'leaflet-001_p024_006',
    inner_pack_count: 1,
    each_size_value: 335,
    each_size_unit: 'g',
    total_content_value: 335,
    total_content_unit: 'g',
    sale_unit_type: 'piece',
    assortment_status: 'unsplit_assortment',
    v3RetentionMode: 'unsplit_assortment',
    clearedConflicts: ['EN_AR_WEIGHT_VOLUME_CONFLICT', 'INCOMPLETE_VISIBLE_ASSORTMENT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'Dr.Oetker Ristorante Pizza assorted variants @ SAR 14.99 per pizza'
  },
  {
    id: 'leaflet-001_p041_003',
    inner_pack_count: 1,
    each_size_value: null,
    each_size_unit: null,
    total_content_value: null,
    total_content_unit: null,
    sale_unit_type: 'piece',
    v3RetentionMode: 'reconciled_single_sku',
    clearedConflicts: ['PROMO_QTY_VS_MFG_PACK_CONFLICT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'Date Cake 0% Sugar Added: In-house bakery whole cake per piece @ SAR 12.90'
  },
  {
    id: 'leaflet-001_p047_002',
    inner_pack_count: 2,
    each_size_value: 1,
    each_size_unit: 'gal',
    total_content_value: 2,
    total_content_unit: 'gal',
    sale_unit_type: 'pack',
    v3RetentionMode: 'reconciled_single_sku',
    clearedConflicts: ['PROMO_QTY_VS_MFG_PACK_CONFLICT', 'INCOMPLETE_VISIBLE_ASSORTMENT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'Lulu Bleach 1gal 2s: Twin pack of two 1-gallon bottles = 2 gallons total (math: 2 * 1 = 2 gal)'
  },
  {
    id: 'leaflet-001_p049_006',
    inner_pack_count: 3,
    each_size_value: 37.5,
    each_size_unit: 'sqft',
    total_content_value: 112.5,
    total_content_unit: 'sqft',
    sale_unit_type: 'pack',
    v3RetentionMode: 'reconciled_single_sku',
    clearedConflicts: ['PROMO_QTY_VS_MFG_PACK_CONFLICT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'Lulu Aluminium Foil 37.5sqft 3s: Pack of 3 rolls of 37.5 sq ft = 112.5 sq ft total (math: 3 * 37.5 = 112.5 sqft)'
  },
  {
    id: 'leaflet-001_p050_001',
    inner_pack_count: 1,
    each_size_value: 4,
    each_size_unit: 'kg',
    total_content_value: 4,
    total_content_unit: 'kg',
    sale_unit_type: 'piece',
    v3RetentionMode: 'reconciled_single_sku',
    clearedConflicts: ['TEXT_VS_IMAGE_CONFLICT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'Ariel Washing Powder: Single retail 4kg bag (math: 1 * 4 = 4 kg)'
  },
  {
    id: 'leaflet-001_p052_004',
    inner_pack_count: 10,
    each_size_value: 150,
    each_size_unit: 'pcs',
    total_content_value: 1500,
    total_content_unit: 'pcs',
    sale_unit_type: 'pack',
    v3RetentionMode: 'reconciled_single_sku',
    clearedConflicts: ['PROMO_QTY_VS_MFG_PACK_CONFLICT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'Smile Facial Tissue 2ply: Pack of 10 boxes of 150 tissues = 1500 tissues total (math: 10 * 150 = 1500 pcs)'
  },
  {
    id: 'leaflet-001_p052_005',
    inner_pack_count: 10,
    each_size_value: 200,
    each_size_unit: 'pcs',
    total_content_value: 2000,
    total_content_unit: 'pcs',
    sale_unit_type: 'pack',
    v3RetentionMode: 'reconciled_single_sku',
    clearedConflicts: ['PROMO_QTY_VS_MFG_PACK_CONFLICT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'Misik Soft Tissue 1ply: Pack of 10 boxes of 200 tissues = 2000 tissues total (math: 10 * 200 = 2000 pcs)'
  },
  {
    id: 'leaflet-001_p056_007',
    inner_pack_count: 1,
    each_size_value: 100,
    each_size_unit: 'g',
    total_content_value: 100,
    total_content_unit: 'g',
    sale_unit_type: 'piece',
    v3RetentionMode: 'reconciled_single_sku',
    clearedConflicts: ['EN_AR_WEIGHT_VOLUME_CONFLICT', 'INCOMPLETE_VISIBLE_ASSORTMENT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'Veet Hair Removal Cream 100g Assorted: Single 100g tube (math: 1 * 100 = 100 g)'
  },
  {
    id: 'leaflet-001_p056_011',
    inner_pack_count: 1,
    each_size_value: 250,
    each_size_unit: 'g',
    total_content_value: 250,
    total_content_unit: 'g',
    sale_unit_type: 'piece',
    v3RetentionMode: 'reconciled_single_sku',
    clearedConflicts: ['EN_AR_WEIGHT_VOLUME_CONFLICT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'Talc Charming Assorted: Single 250g bottle (math: 1 * 250 = 250 g)'
  },
  {
    id: 'leaflet-001_p057_004',
    inner_pack_count: 1,
    each_size_value: 50,
    each_size_unit: 'ml',
    total_content_value: 50,
    total_content_unit: 'ml',
    sale_unit_type: 'piece',
    v3RetentionMode: 'reconciled_single_sku',
    clearedConflicts: ['EN_AR_WEIGHT_VOLUME_CONFLICT', 'FACT_OR_PROMO_CONFLICT'],
    evidenceNote: 'Baby Cream Extra Soft: Single 50ml jar (math: 1 * 50 = 50 ml)'
  }
];

async function main() {
  console.log('=== Applying Verified Recovery Corrections to Staged Draft ===');
  const draft = JSON.parse(fs.readFileSync(DRAFT_PATH, 'utf8'));
  const items: any[] = draft.items || [];
  const now = new Date().toISOString();

  const auditReport: any[] = [];

  for (const c of CORRECTIONS) {
    const item = items.find(it => (it.sourceOfferId || it.id) === c.id);
    if (!item) {
      console.warn(`Warning: Offer ${c.id} not found in draft items!`);
      continue;
    }

    const beforeState = {
      inner_pack_count: item.inner_pack_count,
      each_size_value: item.each_size_value,
      each_size_unit: item.each_size_unit,
      total_content_value: item.total_content_value,
      total_content_unit: item.total_content_unit,
      sale_unit_type: item.sale_unit_type,
      v3RetentionMode: item.v3RetentionMode,
      conflictCodes: [...(item.conflictCodes || [])],
      quarantineReasons: [...(item.quarantineReasons || [])]
    };

    // Update structured fields
    item.inner_pack_count = c.inner_pack_count;
    item.each_size_value = c.each_size_value;
    item.each_size_unit = c.each_size_unit;
    item.total_content_value = c.total_content_value;
    item.total_content_unit = c.total_content_unit;
    item.sale_unit_type = c.sale_unit_type;
    if (c.assortment_status) {
      item.assortment_status = c.assortment_status;
    }
    item.v3RetentionMode = c.v3RetentionMode;
    item.confirmConflictResolution = true;

    // Filter conflicts
    item.conflictCodes = (item.conflictCodes || []).filter((code: string) => !c.clearedConflicts.includes(code));
    item.quarantineReasons = (item.quarantineReasons || []).filter(
      (code: string) => !c.clearedConflicts.includes(code) && code !== 'V3_PARENT_OFFER_QUARANTINED'
    );

    // Update canonical if present
    if (item.canonical?.reconciled_v3) {
      item.canonical.reconciled_v3.retention_mode = c.v3RetentionMode;
      item.canonical.reconciled_v3.evidence_conflicts = (item.canonical.reconciled_v3.evidence_conflicts || []).filter(
        (code: string) => !c.clearedConflicts.includes(code)
      );
    }
    if (item.canonical?.publication_assessment_v3) {
      item.canonical.publication_assessment_v3.quarantineReasons = item.quarantineReasons;
    }

    // Run revalidateOfferItem with confirmConflictResolution: true
    const reval = revalidateOfferItem({ item, confirmConflictResolution: true });
    item.status = reval.isValid ? 'ready' : 'pending';
    item.v3RetentionMode = reval.v3RetentionMode;
    item.quarantineReasons = reval.quarantineReasons;
    item.conflictCodes = reval.conflictCodes;
    item.blockingErrors = reval.blockingErrors;
    item.warnings = reval.warnings;

    const auditEntry = {
      offerId: c.id,
      evidenceNote: c.evidenceNote,
      before: beforeState,
      after: {
        inner_pack_count: item.inner_pack_count,
        each_size_value: item.each_size_value,
        each_size_unit: item.each_size_unit,
        total_content_value: item.total_content_value,
        total_content_unit: item.total_content_unit,
        sale_unit_type: item.sale_unit_type,
        v3RetentionMode: item.v3RetentionMode,
        status: item.status,
        conflictCodes: item.conflictCodes,
        quarantineReasons: item.quarantineReasons,
        blockingErrors: item.blockingErrors
      },
      revalidationSuccess: reval.isValid
    };

    if (!item.auditTrail) item.auditTrail = [];
    item.auditTrail.push({
      field: 'verified_recovery_application',
      previousValue: beforeState,
      newValue: auditEntry.after,
      reason: c.evidenceNote,
      timestamp: now
    });

    auditReport.push(auditEntry);
    console.log(`[${reval.isValid ? 'PASS' : 'WARN'}] ${c.id} -> status: ${item.status}, mode: ${item.v3RetentionMode}, conflicts: [${item.conflictCodes.join(', ')}]`);
  }

  // Save draft
  fs.writeFileSync(DRAFT_PATH, JSON.stringify(draft, null, 2));
  console.log(`\nUpdated staged draft at ${DRAFT_PATH}`);

  // Save audit report
  fs.writeFileSync('benchmark_results/recovery_26_application_audit.json', JSON.stringify(auditReport, null, 2));

  // Now synchronize manifest proposals so that cleared blockers and non-alternative slashes reflect in proposals
  console.log('\n=== Synchronizing Catalog Matching Manifest Proposals ===');
  const batchSvc = new BatchOrchestrationService();
  const matchingOrchestrator = new CatalogMatchingOrchestrator(
    undefined,
    undefined,
    undefined,
    undefined,
    batchSvc.getBatchesBaseDir()
  );
  const manifest = matchingOrchestrator.loadManifest(BATCH_ID);
  const offers = await batchSvc.getUnifiedBatchOffers(BATCH_ID);
  const grouping = new BrandGroupingService();

  if (manifest?.proposals) {
    let updatedProposalsCount = 0;
    for (const offer of offers) {
      const prop = manifest.proposals[offer.batchOfferKey];
      if (!prop) continue;

      const attrs = grouping.extractNormalizedAttributes(offer);
      const sufficiency = evaluateIdentitySufficiency(attrs, offer, offer.matchingEvidence);

      // Filter out stale MULTI_OPTION_SLASH_TITLE if sufficiency no longer flags it
      if (Array.isArray(prop.validationIssues)) {
        const hadSlash = prop.validationIssues.some((i: any) => i.code === 'MULTI_OPTION_SLASH_TITLE');
        const hasSlashNow = sufficiency.codes.includes('MULTI_OPTION_SLASH_TITLE');
        const hadNonGrocery = prop.validationIssues.some((i: any) => i.code === 'NON_GROCERY_OUT_OF_DEFAULT_CONSUMER_SCOPE');

        if ((hadSlash && !hasSlashNow) || hadNonGrocery) {
          prop.validationIssues = sufficiency.reasons.map((msg, idx) => ({
            severity: 'warning' as const,
            code: sufficiency.codes[idx] || 'INSUFFICIENT_IDENTITY',
            message: msg
          }));
          prop.updatedAt = now;
          updatedProposalsCount++;
        }
      }
    }
    console.log(`Updated ${updatedProposalsCount} manifest proposals with refreshed validation issues.`);
    matchingOrchestrator.saveManifestAtomic(manifest);
  }

  // Re-run Step 3 Triage
  console.log('\n=== Running Step 3 Dynamic Review Triage ===');
  const triage = summarizeBatchReviewTriage({ offers, manifest: manifest! });
  console.log(`Step 3 Triage Results:`);
  console.log(`  Total:        ${triage.total}`);
  console.log(`  Ready:        ${triage.readyCount}`);
  console.log(`  Needs Review: ${triage.needsReviewCount}`);
  console.log(`  Auto-Deferred:${triage.deferredCount}`);
  console.log(`  Blocked:      ${triage.blockedCount}`);

  // Re-run Step 4 Preflight
  console.log('\n=== Running Step 4 Publication Preflight ===');
  const pubService = new CatalogPublicationService();
  const preflight = await pubService.assessPublicationPreflight({
    manifest: manifest!,
    offers,
    context: 'DEVELOPMENT_TEST'
  });
  console.log(`Step 4 Preflight Results:`);
  console.log(`  Ready:                     ${preflight.ready}`);
  console.log(`  Eligible for Publication:  ${preflight.eligibleOfferKeys.length}`);
  console.log(`  Deferred Offers:           ${preflight.deferredOfferKeys.length}`);
  console.log(`  Quarantined Offers:        ${preflight.quarantinedOffersCount}`);
  console.log(`  Unresolved Offers:         ${preflight.unresolvedCount}`);
  console.log(`  Existing Product Matches:  ${preflight.existingProductMatchesCount}`);
  console.log(`  Approved Non-Catalog:      ${preflight.approvedNonCatalogCount}`);
  console.log(`  Already Published:         ${preflight.alreadyPublishedOfferKeys.length}`);

  fs.writeFileSync('benchmark_results/post_recovery_final_triage.json', JSON.stringify({
    step3: {
      total: triage.total,
      ready: triage.readyCount,
      needsReview: triage.needsReviewCount,
      deferred: triage.deferredCount,
      blocked: triage.blockedCount
    },
    step4: {
      ready: preflight.ready,
      eligibleOffers: preflight.eligibleOfferKeys.length,
      deferredOffers: preflight.deferredOfferKeys.length,
      quarantinedOffers: preflight.quarantinedOffersCount,
      unresolvedOffers: preflight.unresolvedCount,
      approvedNonCatalog: preflight.approvedNonCatalogCount,
      existingProductMatches: preflight.existingProductMatchesCount,
      alreadyPublished: preflight.alreadyPublishedOfferKeys.length
    }
  }, null, 2));
}

main().catch(console.error);
