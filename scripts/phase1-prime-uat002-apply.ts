import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { revalidateOfferItem } from '../src/shared/utils/offerRevalidation';
import { summarizeBatchReviewTriage } from '../src/shared/utils/reviewTriageClassifier';
import { CatalogPublicationService } from '../src/main/db/catalogPublicationService';
import { BatchOrchestrationService } from '../src/main/batch/batchOrchestrationService';
import type { StagedOfferItem } from '../src/shared/types/batchExtraction';

const BATCH_ID = 'batch-2026-11-21T23-57-41-3492ce';
const LEAFLET_DIR = path.resolve('Extracts/prime-supermarket-471805961-jeddah');
const BATCH_DIR = path.resolve('Extracts/batches', BATCH_ID);
const DRAFT_PATH = path.join(LEAFLET_DIR, 'staged-draft.json');
const MANIFEST_PATH = path.join(LEAFLET_DIR, 'manifest.json');
const METADATA_PATH = path.join(LEAFLET_DIR, 'metadata.json');
const BATCH_MANIFEST_PATH = path.join(BATCH_DIR, 'batch-manifest.json');
const COST_LEDGER_PATH = path.join(BATCH_DIR, 'gemini-cost-ledger.json');

const LEAFLET_BACKUP_DIR = path.join(LEAFLET_DIR, 'backup_uat002');
const BATCH_BACKUP_DIR = path.join(BATCH_DIR, 'backup_uat002');

function sha256(filePath: string): string {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function getFileSize(filePath: string): number {
  return fs.statSync(filePath).size;
}

export async function runPhase1() {
  console.log('=== PHASE 1.1: BACKUP AND PATCH INTEGRITY ===');

  // Create backup directories
  fs.mkdirSync(LEAFLET_BACKUP_DIR, { recursive: true });
  fs.mkdirSync(BATCH_BACKUP_DIR, { recursive: true });

  const filesToBackup = [
    { src: DRAFT_PATH, dest: path.join(LEAFLET_BACKUP_DIR, 'staged-draft.json.orig') },
    { src: MANIFEST_PATH, dest: path.join(LEAFLET_BACKUP_DIR, 'manifest.json.orig') },
    { src: METADATA_PATH, dest: path.join(LEAFLET_BACKUP_DIR, 'metadata.json.orig') },
    { src: BATCH_MANIFEST_PATH, dest: path.join(BATCH_BACKUP_DIR, 'batch-manifest.json.orig') },
    { src: COST_LEDGER_PATH, dest: path.join(BATCH_BACKUP_DIR, 'gemini-cost-ledger.json.orig') }
  ];

  const backupManifest: any[] = [];
  for (const f of filesToBackup) {
    if (fs.existsSync(f.src)) {
      const hash = sha256(f.src);
      const size = getFileSize(f.src);
      fs.copyFileSync(f.src, f.dest);
      backupManifest.push({ file: path.basename(f.src), hash, size, backupPath: f.dest });
      console.log(`Backed up ${path.basename(f.src)}: ${size} bytes, SHA-256: ${hash}`);
    }
  }
  fs.writeFileSync(
    path.join(LEAFLET_BACKUP_DIR, 'backup_manifest.json'),
    JSON.stringify(backupManifest, null, 2)
  );

  console.log('\n=== PHASE 1.2: VALIDATE SOURCE DRAFT & APPLY CORRECTIONS ===');
  const rawDraft = fs.readFileSync(DRAFT_PATH, 'utf8');
  const draft = JSON.parse(rawDraft);

  let alreadyApplied = false;
  if (draft.items.length === 26 && Array.isArray(draft.archivalParents) && draft.archivalParents.length === 2) {
    console.log('Patch is already applied (idempotency guard active). Skipping re-application.');
    alreadyApplied = true;
  } else if (draft.items.length !== 22) {
    throw new Error(`Expected 22 baseline items, found ${draft.items.length}`);
  }

  if (!alreadyApplied) {
    const p10Orig = draft.items.find((i: any) => i.id === 'leaflet-001_p002_010');
    if (!p10Orig) throw new Error('p002_010 not found in draft');

    const p11Orig = draft.items.find((i: any) => i.id === 'leaflet-001_p002_011');
    if (!p11Orig) throw new Error('p002_011 not found in draft');

    const p5GesasOrig = draft.items.find((i: any) => i.id === 'leaflet-001_p002_005');
    if (!p5GesasOrig) throw new Error('p002_005 (Gesas) not found in draft');

    const p4AlzookOrig = draft.items.find((i: any) => i.id === 'leaflet-001_p004_004');
    if (!p4AlzookOrig) throw new Error('p004_004 (Alzook) not found in draft');

    const p9KleijaOrig = draft.items.find((i: any) => i.id === 'leaflet-001_p002_009');
    if (!p9KleijaOrig) throw new Error('p002_009 not found in draft');

    const p7PepsiOrig = draft.items.find((i: any) => i.id === 'leaflet-001_p004_007');
    if (!p7PepsiOrig) throw new Error('p004_007 not found in draft');

    console.log('Source draft baseline validated cleanly.');

    // 1. Update Header
    draft.header = {
      ...draft.header,
      supermarketId: null, // Unverified pending operator confirmation
      region: 'National — Saudi Arabia (assumed)',
      locationScope: 'national',
      cityId: null,
      regionId: null,
      locationSlug: 'national',
      validFrom: '2026-11-16',
      validTo: '2026-11-30',
      currency: 'SAR',
      headerModifiedByOperator: false
    };

    // 2. Reconcile p002_010
    p10Orig.blockingErrors = [];
    p10Orig.conflictCodes = [];
    p10Orig.quarantineReasons = [];
    p10Orig.warnings = [];
    p10Orig.status = 'ready';
    p10Orig.v3RetentionMode = 'reconciled_single_sku';

    // 3. Preserve p002_011 quarantine
    p11Orig.conflictCodes = ['EN_AR_WEIGHT_VOLUME_CONFLICT', 'TEXT_VS_IMAGE_CONFLICT'];
    p11Orig.quarantineReasons = ['EN_AR_WEIGHT_VOLUME_CONFLICT', 'TEXT_VS_IMAGE_CONFLICT'];
    p11Orig.blockingErrors = [
      'V3_PARENT_OFFER_QUARANTINED',
      'FACT_OR_PROMO_CONFLICT',
      'EN_AR_WEIGHT_VOLUME_CONFLICT',
      'TEXT_VS_IMAGE_CONFLICT'
    ];
    p11Orig.status = 'pending';
    p11Orig.v3RetentionMode = 'quarantined_do_not_publish';

    // 4. Preserve p002_009 Kleija 8x56g
    p9KleijaOrig.inner_pack_count = 8;
    p9KleijaOrig.each_size_value = 56;
    p9KleijaOrig.each_size_unit = 'g';
    p9KleijaOrig.total_content_value = 448;
    p9KleijaOrig.total_content_unit = 'g';
    p9KleijaOrig.sizeOrWeight = '8x56g';
    if (p9KleijaOrig.originalOcr) {
      p9KleijaOrig.originalOcr.inner_pack_count = 8;
      p9KleijaOrig.originalOcr.each_size_value = 56;
      p9KleijaOrig.originalOcr.each_size_unit = 'g';
      p9KleijaOrig.originalOcr.total_content_value = 448;
      p9KleijaOrig.originalOcr.total_content_unit = 'g';
      p9KleijaOrig.originalOcr.sizeOrWeight = '8x56g';
    }

    // 5. Preserve p004_007 Pepsi checkout multibuy
    p7PepsiOrig.promo_condition_quantity = 2;
    p7PepsiOrig.promotion_mechanic = 'multi_buy_checkout';
    p7PepsiOrig.quantity_semantics = 'checkout_multibuy';
    (p7PepsiOrig as any).price_basis = 'buy_n';

    // 6. Decompose Gesas into 2 children
    const gesasChildren: StagedOfferItem[] = [
      {
        id: 'leaflet-001_p002_005::s01',
        sourceOfferId: 'leaflet-001_p002_005::s01',
        pageNumber: 2,
        originalOcr: {
          titleEn: 'Choko Hazelnut Cocoa Cream — 350 GM',
          titleAr: 'كريمة شوكولا بالبندق و الكاكاو — 350 GM',
          brand: 'GESAS',
          sizeOrWeight: '350g',
          priceBefore: null,
          priceAfter: 6.95,
          discountPercent: null,
          promoNotes: null,
          inner_pack_count: 1,
          each_size_value: 350,
          each_size_unit: 'g',
          total_content_value: 350,
          total_content_unit: 'g',
          free_units_text: null,
          customer_limit: null,
          sale_unit_type: 'piece',
          productThumbLocalPath: p5GesasOrig.productThumbLocalPath
        },
        isAiCorrected: false,
        operatorEditedFields: [],
        isOperatorModified: false,
        titleEn: 'Choko Hazelnut Cocoa Cream — 350 GM',
        titleAr: 'كريمة شوكولا بالبندق و الكاكاو — 350 GM',
        brand: 'GESAS',
        sizeOrWeight: '350g',
        priceBefore: null,
        priceAfter: 6.95,
        discountPercent: null,
        promoNotes: null,
        inner_pack_count: 1,
        each_size_value: 350,
        each_size_unit: 'g',
        total_content_value: 350,
        total_content_unit: 'g',
        free_units_text: null,
        customer_limit: null,
        sale_unit_type: 'piece',
        croppedEvidenceLocalPath: p5GesasOrig.croppedEvidenceLocalPath,
        productThumbLocalPath: p5GesasOrig.productThumbLocalPath,
        selectedImageSource: 'product_thumb',
        status: 'ready',
        parentSourceOfferId: 'leaflet-001_p002_005',
        sourceDocumentId: p5GesasOrig.sourceDocumentId,
        sourceOfferAnchor: p5GesasOrig.sourceOfferAnchor,
        sourceBboxNorm: p5GesasOrig.sourceBboxNorm,
        brandAr: 'جيساس',
        brandEn: 'GESAS',
        variantOrFlavor: '350 GM',
        promo_condition_quantity: null,
        promotion_mechanic: null,
        quantity_semantics: null,
        assortment_status: 'single_sku',
        category: 'grocery',
        confidence: 'high',
        originalPageImagePath: p5GesasOrig.originalPageImagePath,
        imageSubjectScope: 'product_package',
        conflictCodes: [],
        quarantineReasons: [],
        v3RetentionMode: 'decomposed_compound_tier_parent',
        v3CropStatus: p5GesasOrig.v3CropStatus,
        decomposedChildIndex: 1,
        decomposedChildrenCount: 2,
        warnings: [],
        blockingErrors: [],
        canonical: {
          source: {
            source_item_number: 'leaflet-001_p002_005::s01',
            source_page_number: 2,
            parent_source_offer_id: 'leaflet-001_p002_005',
            crop_path: p5GesasOrig.croppedEvidenceLocalPath
          },
          product: {
            product_name_en: 'Choko Hazelnut Cocoa Cream — 350 GM',
            product_name_ar: 'كريمة شوكولا بالبندق و الكاكاو — 350 GM',
            brand: 'GESAS',
            brand_en: 'GESAS',
            brand_ar: 'جيساس',
            variant_or_flavor: '350 GM',
            item_domain: 'grocery'
          },
          pricing: {
            promotional_price: 6.95,
            original_price: null,
            currency: 'SAR'
          }
        } as any
      },
      {
        id: 'leaflet-001_p002_005::s02',
        sourceOfferId: 'leaflet-001_p002_005::s02',
        pageNumber: 2,
        originalOcr: {
          titleEn: 'Choko Hazelnut Cocoa Cream — 700 GM',
          titleAr: 'كريمة شوكولا بالبندق و الكاكاو — 700 GM',
          brand: 'GESAS',
          sizeOrWeight: '700g',
          priceBefore: null,
          priceAfter: 9.95,
          discountPercent: null,
          promoNotes: null,
          inner_pack_count: 1,
          each_size_value: 700,
          each_size_unit: 'g',
          total_content_value: 700,
          total_content_unit: 'g',
          free_units_text: null,
          customer_limit: null,
          sale_unit_type: 'piece',
          productThumbLocalPath: p5GesasOrig.productThumbLocalPath
        },
        isAiCorrected: false,
        operatorEditedFields: [],
        isOperatorModified: false,
        titleEn: 'Choko Hazelnut Cocoa Cream — 700 GM',
        titleAr: 'كريمة شوكولا بالبندق و الكاكاو — 700 GM',
        brand: 'GESAS',
        sizeOrWeight: '700g',
        priceBefore: null,
        priceAfter: 9.95,
        discountPercent: null,
        promoNotes: null,
        inner_pack_count: 1,
        each_size_value: 700,
        each_size_unit: 'g',
        total_content_value: 700,
        total_content_unit: 'g',
        free_units_text: null,
        customer_limit: null,
        sale_unit_type: 'piece',
        croppedEvidenceLocalPath: p5GesasOrig.croppedEvidenceLocalPath,
        productThumbLocalPath: p5GesasOrig.productThumbLocalPath,
        selectedImageSource: 'product_thumb',
        status: 'ready',
        parentSourceOfferId: 'leaflet-001_p002_005',
        sourceDocumentId: p5GesasOrig.sourceDocumentId,
        sourceOfferAnchor: p5GesasOrig.sourceOfferAnchor,
        sourceBboxNorm: p5GesasOrig.sourceBboxNorm,
        brandAr: 'جيساس',
        brandEn: 'GESAS',
        variantOrFlavor: '700 GM',
        promo_condition_quantity: null,
        promotion_mechanic: null,
        quantity_semantics: null,
        assortment_status: 'single_sku',
        category: 'grocery',
        confidence: 'high',
        originalPageImagePath: p5GesasOrig.originalPageImagePath,
        imageSubjectScope: 'product_package',
        conflictCodes: [],
        quarantineReasons: [],
        v3RetentionMode: 'decomposed_compound_tier_parent',
        v3CropStatus: p5GesasOrig.v3CropStatus,
        decomposedChildIndex: 2,
        decomposedChildrenCount: 2,
        warnings: [],
        blockingErrors: [],
        canonical: {
          source: {
            source_item_number: 'leaflet-001_p002_005::s02',
            source_page_number: 2,
            parent_source_offer_id: 'leaflet-001_p002_005',
            crop_path: p5GesasOrig.croppedEvidenceLocalPath
          },
          product: {
            product_name_en: 'Choko Hazelnut Cocoa Cream — 700 GM',
            product_name_ar: 'كريمة شوكولا بالبندق و الكاكاو — 700 GM',
            brand: 'GESAS',
            brand_en: 'GESAS',
            brand_ar: 'جيساس',
            variant_or_flavor: '700 GM',
            item_domain: 'grocery'
          },
          pricing: {
            promotional_price: 9.95,
            original_price: null,
            currency: 'SAR'
          }
        } as any
      }
    ];

    // 7. Decompose Alzook into 4 children
    const alzookChildren: StagedOfferItem[] = [
      {
        id: 'leaflet-001_p004_004::s01',
        sourceOfferId: 'leaflet-001_p004_004::s01',
        pageNumber: 4,
        originalOcr: {
          titleEn: 'Tuna Light Meat Flakes in Sunflower Oil',
          titleAr: 'لحم تونة لايت رقائق بزيت دوار الشمس',
          brand: 'Alzook',
          sizeOrWeight: '80g',
          priceBefore: null,
          priceAfter: 2.95,
          discountPercent: null,
          promoNotes: null,
          inner_pack_count: 1,
          each_size_value: 80,
          each_size_unit: 'g',
          total_content_value: 80,
          total_content_unit: 'g',
          free_units_text: null,
          customer_limit: null,
          sale_unit_type: 'piece',
          productThumbLocalPath: p4AlzookOrig.productThumbLocalPath
        },
        isAiCorrected: false,
        operatorEditedFields: [],
        isOperatorModified: false,
        titleEn: 'Tuna Light Meat Flakes in Sunflower Oil',
        titleAr: 'لحم تونة لايت رقائق بزيت دوار الشمس',
        brand: 'Alzook',
        sizeOrWeight: '80g',
        priceBefore: null,
        priceAfter: 2.95,
        discountPercent: null,
        promoNotes: null,
        inner_pack_count: 1,
        each_size_value: 80,
        each_size_unit: 'g',
        total_content_value: 80,
        total_content_unit: 'g',
        free_units_text: null,
        customer_limit: null,
        sale_unit_type: 'piece',
        croppedEvidenceLocalPath: p4AlzookOrig.croppedEvidenceLocalPath,
        productThumbLocalPath: p4AlzookOrig.productThumbLocalPath,
        selectedImageSource: 'product_thumb',
        status: 'ready',
        parentSourceOfferId: 'leaflet-001_p004_004',
        sourceDocumentId: p4AlzookOrig.sourceDocumentId,
        sourceOfferAnchor: p4AlzookOrig.sourceOfferAnchor,
        sourceBboxNorm: p4AlzookOrig.sourceBboxNorm,
        brandAr: 'الزوق',
        brandEn: 'Alzook',
        variantOrFlavor: 'Flakes',
        promo_condition_quantity: null,
        promotion_mechanic: null,
        quantity_semantics: null,
        assortment_status: 'single_sku',
        category: 'grocery',
        confidence: 'high',
        originalPageImagePath: p4AlzookOrig.originalPageImagePath,
        imageSubjectScope: 'product_package',
        conflictCodes: [],
        quarantineReasons: [],
        v3RetentionMode: 'decomposed_compound_tier_parent',
        v3CropStatus: p4AlzookOrig.v3CropStatus,
        decomposedChildIndex: 1,
        decomposedChildrenCount: 4,
        warnings: [],
        blockingErrors: [],
        canonical: {
          source: {
            source_item_number: 'leaflet-001_p004_004::s01',
            source_page_number: 4,
            parent_source_offer_id: 'leaflet-001_p004_004',
            crop_path: p4AlzookOrig.croppedEvidenceLocalPath
          },
          product: {
            product_name_en: 'Tuna Light Meat Flakes in Sunflower Oil',
            product_name_ar: 'لحم تونة لايت رقائق بزيت دوار الشمس',
            brand: 'Alzook',
            brand_en: 'Alzook',
            brand_ar: 'الزوق',
            variant_or_flavor: 'Flakes',
            item_domain: 'grocery'
          },
          pricing: {
            promotional_price: 2.95,
            original_price: null,
            currency: 'SAR'
          }
        } as any
      },
      {
        id: 'leaflet-001_p004_004::s02',
        sourceOfferId: 'leaflet-001_p004_004::s02',
        pageNumber: 4,
        originalOcr: {
          titleEn: 'Tuna Light Meat Chunk in Sunflower Oil',
          titleAr: 'لحم تونة لايت قطعة بزيت دوار الشمس',
          brand: 'Alzook',
          sizeOrWeight: '80g',
          priceBefore: null,
          priceAfter: 2.95,
          discountPercent: null,
          promoNotes: null,
          inner_pack_count: 1,
          each_size_value: 80,
          each_size_unit: 'g',
          total_content_value: 80,
          total_content_unit: 'g',
          free_units_text: null,
          customer_limit: null,
          sale_unit_type: 'piece',
          productThumbLocalPath: p4AlzookOrig.productThumbLocalPath
        },
        isAiCorrected: false,
        operatorEditedFields: [],
        isOperatorModified: false,
        titleEn: 'Tuna Light Meat Chunk in Sunflower Oil',
        titleAr: 'لحم تونة لايت قطعة بزيت دوار الشمس',
        brand: 'Alzook',
        sizeOrWeight: '80g',
        priceBefore: null,
        priceAfter: 2.95,
        discountPercent: null,
        promoNotes: null,
        inner_pack_count: 1,
        each_size_value: 80,
        each_size_unit: 'g',
        total_content_value: 80,
        total_content_unit: 'g',
        free_units_text: null,
        customer_limit: null,
        sale_unit_type: 'piece',
        croppedEvidenceLocalPath: p4AlzookOrig.croppedEvidenceLocalPath,
        productThumbLocalPath: p4AlzookOrig.productThumbLocalPath,
        selectedImageSource: 'product_thumb',
        status: 'ready',
        parentSourceOfferId: 'leaflet-001_p004_004',
        sourceDocumentId: p4AlzookOrig.sourceDocumentId,
        sourceOfferAnchor: p4AlzookOrig.sourceOfferAnchor,
        sourceBboxNorm: p4AlzookOrig.sourceBboxNorm,
        brandAr: 'الزوق',
        brandEn: 'Alzook',
        variantOrFlavor: 'Chunk',
        promo_condition_quantity: null,
        promotion_mechanic: null,
        quantity_semantics: null,
        assortment_status: 'single_sku',
        category: 'grocery',
        confidence: 'high',
        originalPageImagePath: p4AlzookOrig.originalPageImagePath,
        imageSubjectScope: 'product_package',
        conflictCodes: [],
        quarantineReasons: [],
        v3RetentionMode: 'decomposed_compound_tier_parent',
        v3CropStatus: p4AlzookOrig.v3CropStatus,
        decomposedChildIndex: 2,
        decomposedChildrenCount: 4,
        warnings: [],
        blockingErrors: [],
        canonical: {
          source: {
            source_item_number: 'leaflet-001_p004_004::s02',
            source_page_number: 4,
            parent_source_offer_id: 'leaflet-001_p004_004',
            crop_path: p4AlzookOrig.croppedEvidenceLocalPath
          },
          product: {
            product_name_en: 'Tuna Light Meat Chunk in Sunflower Oil',
            product_name_ar: 'لحم تونة لايت قطعة بزيت دوار الشمس',
            brand: 'Alzook',
            brand_en: 'Alzook',
            brand_ar: 'الزوق',
            variant_or_flavor: 'Chunk',
            item_domain: 'grocery'
          },
          pricing: {
            promotional_price: 2.95,
            original_price: null,
            currency: 'SAR'
          }
        } as any
      },
      {
        id: 'leaflet-001_p004_004::s03',
        sourceOfferId: 'leaflet-001_p004_004::s03',
        pageNumber: 4,
        originalOcr: {
          titleEn: 'Tuna Light Meat Flakes in Sunflower Oil',
          titleAr: 'لحم تونة لايت رقائق بزيت دوار الشمس',
          brand: 'Alzook',
          sizeOrWeight: '160g',
          priceBefore: null,
          priceAfter: 4.95,
          discountPercent: null,
          promoNotes: null,
          inner_pack_count: 1,
          each_size_value: 160,
          each_size_unit: 'g',
          total_content_value: 160,
          total_content_unit: 'g',
          free_units_text: null,
          customer_limit: null,
          sale_unit_type: 'piece',
          productThumbLocalPath: p4AlzookOrig.productThumbLocalPath
        },
        isAiCorrected: false,
        operatorEditedFields: [],
        isOperatorModified: false,
        titleEn: 'Tuna Light Meat Flakes in Sunflower Oil',
        titleAr: 'لحم تونة لايت رقائق بزيت دوار الشمس',
        brand: 'Alzook',
        sizeOrWeight: '160g',
        priceBefore: null,
        priceAfter: 4.95,
        discountPercent: null,
        promoNotes: null,
        inner_pack_count: 1,
        each_size_value: 160,
        each_size_unit: 'g',
        total_content_value: 160,
        total_content_unit: 'g',
        free_units_text: null,
        customer_limit: null,
        sale_unit_type: 'piece',
        croppedEvidenceLocalPath: p4AlzookOrig.croppedEvidenceLocalPath,
        productThumbLocalPath: p4AlzookOrig.productThumbLocalPath,
        selectedImageSource: 'product_thumb',
        status: 'ready',
        parentSourceOfferId: 'leaflet-001_p004_004',
        sourceDocumentId: p4AlzookOrig.sourceDocumentId,
        sourceOfferAnchor: p4AlzookOrig.sourceOfferAnchor,
        sourceBboxNorm: p4AlzookOrig.sourceBboxNorm,
        brandAr: 'الزوق',
        brandEn: 'Alzook',
        variantOrFlavor: 'Flakes',
        promo_condition_quantity: null,
        promotion_mechanic: null,
        quantity_semantics: null,
        assortment_status: 'single_sku',
        category: 'grocery',
        confidence: 'high',
        originalPageImagePath: p4AlzookOrig.originalPageImagePath,
        imageSubjectScope: 'product_package',
        conflictCodes: [],
        quarantineReasons: [],
        v3RetentionMode: 'decomposed_compound_tier_parent',
        v3CropStatus: p4AlzookOrig.v3CropStatus,
        decomposedChildIndex: 3,
        decomposedChildrenCount: 4,
        warnings: [],
        blockingErrors: [],
        canonical: {
          source: {
            source_item_number: 'leaflet-001_p004_004::s03',
            source_page_number: 4,
            parent_source_offer_id: 'leaflet-001_p004_004',
            crop_path: p4AlzookOrig.croppedEvidenceLocalPath
          },
          product: {
            product_name_en: 'Tuna Light Meat Flakes in Sunflower Oil',
            product_name_ar: 'لحم تونة لايت رقائق بزيت دوار الشمس',
            brand: 'Alzook',
            brand_en: 'Alzook',
            brand_ar: 'الزوق',
            variant_or_flavor: 'Flakes',
            item_domain: 'grocery'
          },
          pricing: {
            promotional_price: 4.95,
            original_price: null,
            currency: 'SAR'
          }
        } as any
      },
      {
        id: 'leaflet-001_p004_004::s04',
        sourceOfferId: 'leaflet-001_p004_004::s04',
        pageNumber: 4,
        originalOcr: {
          titleEn: 'Tuna Light Meat Chunk in Sunflower Oil',
          titleAr: 'لحم تونة لايت قطعة بزيت دوار الشمس',
          brand: 'Alzook',
          sizeOrWeight: '160g',
          priceBefore: null,
          priceAfter: 4.95,
          discountPercent: null,
          promoNotes: null,
          inner_pack_count: 1,
          each_size_value: 160,
          each_size_unit: 'g',
          total_content_value: 160,
          total_content_unit: 'g',
          free_units_text: null,
          customer_limit: null,
          sale_unit_type: 'piece',
          productThumbLocalPath: p4AlzookOrig.productThumbLocalPath
        },
        isAiCorrected: false,
        operatorEditedFields: [],
        isOperatorModified: false,
        titleEn: 'Tuna Light Meat Chunk in Sunflower Oil',
        titleAr: 'لحم تونة لايت قطعة بزيت دوار الشمس',
        brand: 'Alzook',
        sizeOrWeight: '160g',
        priceBefore: null,
        priceAfter: 4.95,
        discountPercent: null,
        promoNotes: null,
        inner_pack_count: 1,
        each_size_value: 160,
        each_size_unit: 'g',
        total_content_value: 160,
        total_content_unit: 'g',
        free_units_text: null,
        customer_limit: null,
        sale_unit_type: 'piece',
        croppedEvidenceLocalPath: p4AlzookOrig.croppedEvidenceLocalPath,
        productThumbLocalPath: p4AlzookOrig.productThumbLocalPath,
        selectedImageSource: 'product_thumb',
        status: 'ready',
        parentSourceOfferId: 'leaflet-001_p004_004',
        sourceDocumentId: p4AlzookOrig.sourceDocumentId,
        sourceOfferAnchor: p4AlzookOrig.sourceOfferAnchor,
        sourceBboxNorm: p4AlzookOrig.sourceBboxNorm,
        brandAr: 'الزوق',
        brandEn: 'Alzook',
        variantOrFlavor: 'Chunk',
        promo_condition_quantity: null,
        promotion_mechanic: null,
        quantity_semantics: null,
        assortment_status: 'single_sku',
        category: 'grocery',
        confidence: 'high',
        originalPageImagePath: p4AlzookOrig.originalPageImagePath,
        imageSubjectScope: 'product_package',
        conflictCodes: [],
        quarantineReasons: [],
        v3RetentionMode: 'decomposed_compound_tier_parent',
        v3CropStatus: p4AlzookOrig.v3CropStatus,
        decomposedChildIndex: 4,
        decomposedChildrenCount: 4,
        warnings: [],
        blockingErrors: [],
        canonical: {
          source: {
            source_item_number: 'leaflet-001_p004_004::s04',
            source_page_number: 4,
            parent_source_offer_id: 'leaflet-001_p004_004',
            crop_path: p4AlzookOrig.croppedEvidenceLocalPath
          },
          product: {
            product_name_en: 'Tuna Light Meat Chunk in Sunflower Oil',
            product_name_ar: 'لحم تونة لايت قطعة بزيت دوار الشمس',
            brand: 'Alzook',
            brand_en: 'Alzook',
            brand_ar: 'الزوق',
            variant_or_flavor: 'Chunk',
            item_domain: 'grocery'
          },
          pricing: {
            promotional_price: 4.95,
            original_price: null,
            currency: 'SAR'
          }
        } as any
      }
    ];

    // Build the active items array: replace parent Gesas with 2 children, parent Alzook with 4 children
    const nextItems: StagedOfferItem[] = [];
    for (const item of draft.items) {
      if (item.id === 'leaflet-001_p002_005') {
        nextItems.push(...gesasChildren);
      } else if (item.id === 'leaflet-001_p004_004') {
        nextItems.push(...alzookChildren);
      } else {
        nextItems.push(item);
      }
    }

    // Preserve archival parents in a dedicated archival property for full provenance
    draft.archivalParents = [
      {
        ...p5GesasOrig,
        v3RetentionMode: 'decomposed_compound_tier_parent',
        status: 'decomposed',
        activeChildrenIds: gesasChildren.map((c) => c.id)
      },
      {
        ...p4AlzookOrig,
        v3RetentionMode: 'decomposed_compound_tier_parent',
        status: 'decomposed',
        activeChildrenIds: alzookChildren.map((c) => c.id)
      }
    ];

    draft.items = nextItems;
    draft.updatedAt = new Date().toISOString();

    // Atomic write to staged-draft.json
    const tmpDraftPath = `${DRAFT_PATH}.tmp`;
    fs.writeFileSync(tmpDraftPath, JSON.stringify(draft, null, 2), 'utf8');
    fs.renameSync(tmpDraftPath, DRAFT_PATH);
    console.log(`Saved updated staged-draft.json with ${draft.items.length} active items.`);
  }

  console.log('\n=== PHASE 1.3: OFFLINE STEP 3 TRIAGE & STEP 4 PREFLIGHT ===');
  const batchOrch = new BatchOrchestrationService();
  const unifiedOffers = await batchOrch.getUnifiedBatchOffers(BATCH_ID);
  console.log(`UnifiedBatchOffers loaded from batch: ${unifiedOffers.length} offers`);

  // Run Step 3 Triage
  const triage = summarizeBatchReviewTriage({ offers: unifiedOffers });
  console.log('Step 3 Dynamic Review Triage:');
  console.log(`  Total: ${triage.total}`);
  console.log(`  Ready: ${triage.readyCount}`);
  console.log(`  ReadyToPublish: ${triage.readyToPublishCount}`);
  console.log(`  NeedsReview: ${triage.needsReviewCount}`);
  console.log(`  Blocked: ${triage.blockedCount}`);
  console.log(`  Deferred: ${triage.deferredCount}`);

  // Inspect each non-ready offer
  for (const [key, res] of Object.entries(triage.byOfferKey)) {
    if (res.category !== 'ready') {
      console.log(`  - [${res.category.toUpperCase()}] ${key} (${res.diagnosticKind}): ${res.blockingReasons.join('; ') || res.reviewReasons.join('; ')}`);
    }
  }

  // Run Step 4 Preflight (Offline, targeting DEVELOPMENT_TEST)
  const pubService = new CatalogPublicationService();
  // Minimal dummy manifest with no live matching requests
  const dummyManifest: any = {
    batchId: BATCH_ID,
    requests: {},
    proposals: {},
    temporaryProducts: {},
    nonCatalogApprovals: {},
    publishedOffers: {}
  };

  const preflight = await pubService.assessPublicationPreflight({
    manifest: dummyManifest,
    offers: unifiedOffers,
    context: 'DEVELOPMENT_TEST',
    enforceMetadataVerification: false
  });

  console.log('\nStep 4 Publication Preflight:');
  console.log(`  CanPublish: ${preflight.canPublish}`);
  console.log(`  Eligible: ${preflight.eligibleOfferKeys.length}`);
  console.log(`  Deferred: ${preflight.deferredOfferKeys.length}`);
  console.log(`  BlockingReasons Count: ${preflight.blockingReasons.length}`);
  if (preflight.blockingReasons.length > 0) {
    console.log(`  Blocking Reasons:`, preflight.blockingReasons);
  }

  return {
    backupManifest,
    activeItemCount: draft.items.length,
    archivalParentCount: draft.archivalParents.length,
    triage,
    preflight
  };
}

// If executed directly
if (require.main === module) {
  runPhase1()
    .then((res) => {
      console.log('\nPhase 1 completed successfully.');
      process.exit(0);
    })
    .catch((err) => {
      console.error('\nPhase 1 failed:', err);
      process.exit(1);
    });
}
