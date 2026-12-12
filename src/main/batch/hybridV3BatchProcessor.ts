/**
 * WIFRAN-EXTRACTOR-IDENTITY-005I
 * Hybrid V3 Leaflet Extraction Processor for Single & Batch App Workflows.
 *
 * Bridges validated `runHybridPageWorkflow` (`005G–005H-B2`) with:
 * - Page-level durable checkpointing, cancellation & resume
 * - Two-image cropping (`offer_card_crop.webp` + `product_thumb_crop.webp`)
 * - V3 safety & assortment decomposition (`adaptV3DecompositionToOfflineMatching`)
 * - Safe image-subject scoping (multi-product/conflicted crops never become verified SKU thumbnails)
 * - `staged-draft.json` persistence preserving full `originalOcr` evidence snapshots
 */

import fs from 'fs';
import path from 'path';
import type {
  HybridExecutionContext,
  HybridExtractionProvider,
  HybridPageRunResult,
  ReconciledV3CardResult
} from '../../shared/types/hybridExtractionV3';
import type {
  StagedLeafletDraft,
  StagedOfferItem
} from '../../shared/types/stagedDraft';
import type { LeafletMetadataScope } from '../../shared/types/batchExtraction';
import {
  InMemoryHybridCacheStore,
  runHybridPageWorkflow,
  type HybridResponseCacheStore
} from '../ocr/hybrid/hybridWorkflowOrchestrator';
import { createHybridGeminiLiveProvider } from '../ocr/hybrid/hybridGeminiLiveProvider';
import { auditHybridSafetyInvariants } from '../ocr/hybrid/hybridSafetyInvariants';
import { buildLedgerEntryFromProviderCall, sharedGeminiCostLedgerService } from '../ocr/geminiCostLedgerService';
import type { GeminiUsageLedgerEntry } from '../../shared/types/costAccounting';
import {
  canAttachProductImageToCatalogSku,
  generateOfferAndProductCrops
} from '../ocr/hybrid/hybridCropGenerator';
import { adaptV3DecompositionToOfflineMatching } from '../db/v3MatchingInputAdapter';
import { decomposeV3OfferCard } from '../ocr/offerV3DecompositionEngine';
import { detectSingleDayOfferException } from '../metadata/validityDateParser';
import { applyAuthoritativeOfferNormalization } from '../../shared/utils/sharedOfferNormalization';
import {
  DocumentExtractionHistoryService,
  sharedDocumentExtractionHistoryService
} from '../cache/documentExtractionHistoryService';
import {
  globalGeminiApiQueue,
  normalizeGeminiConcurrency
} from '../ocr/globalGeminiApiQueue';

async function mapWithBoundedConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= items.length) return;
        results[idx] = await fn(items[idx], idx);
      }
    })
  );
  return results;
}

let atomicWriteCounter = 0

function writeJsonAtomic(targetPath: string, value: unknown): void {
  const dir = path.dirname(targetPath)
  fs.mkdirSync(dir, { recursive: true })
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${++atomicWriteCounter}`
  fs.writeFileSync(tmpPath, JSON.stringify(value, null, 2), 'utf8')
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmpPath, targetPath)
      return
    } catch (err: any) {
      const code = err?.code || ''
      if (attempt < 4 && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
        const until = Date.now() + 25 * (attempt + 1)
        while (Date.now() < until) { /* brief Windows rename retry */ }
        continue
      }
      try { fs.unlinkSync(tmpPath) } catch { /* ignore */ }
      throw err
    }
  }
}

export interface HybridFailureClassification {
  retryable: boolean
  category:
    | 'cancelled'
    | 'budget_exhausted'
    | 'auth_error'
    | 'unsupported_model'
    | 'invalid_request'
    | 'capacity_unavailable'
    | 'rate_limited'
    | 'deadline_exceeded'
    | 'failed'
}

export function classifyHybridPageFailure(
  errMsg: string,
  pageResult?: Partial<HybridPageRunResult> | null
): HybridFailureClassification {
  const msg = String(errMsg || '')
  if (/cancelled by operator/i.test(msg)) {
    return { retryable: false, category: 'cancelled' }
  }
  if (
    /LEAFLET_AI_CAP_EXCEEDED|BUDGET_EXHAUSTED|FINANCIAL_INTEGRITY_HOLD|AUXILIARY_LEDGER_INTEGRITY_ERROR|SETTLEMENT_PERSISTENCE_FAILED/i.test(
      msg
    )
  ) {
    return { retryable: false, category: 'budget_exhausted' }
  }
  if (
    /\b401\b|\b403\b|UNAUTHENTICATED|PERMISSION_DENIED|VERTEX_AI_NOT_CONFIGURED|GOOGLE_APPLICATION_CREDENTIALS|HYBRID_V3_NOT_AUTHORIZED|DEVELOPER_API_RETIRED/i.test(
      msg
    )
  ) {
    return { retryable: false, category: 'auth_error' }
  }
  if (/\b404\b|MODEL_NOT_FOUND|UNSUPPORTED_MODEL/i.test(msg)) {
    return { retryable: false, category: 'unsupported_model' }
  }
  if (/INVALID_ARGUMENT|PREFLIGHT_INVARIANT_VIOLATION/i.test(msg)) {
    return { retryable: false, category: 'invalid_request' }
  }
  if (pageResult?.capacityUnavailable || /\b503\b|UNAVAILABLE|CAPACITY_UNAVAILABLE|OVERLOADED/i.test(msg)) {
    return { retryable: true, category: 'capacity_unavailable' }
  }
  if (/\b429\b|RESOURCE_EXHAUSTED|RATE_LIMIT|QUOTA/i.test(msg)) {
    return { retryable: true, category: 'rate_limited' }
  }
  if (pageResult?.recoverableTimeout || /\b504\b|DEADLINE_EXCEEDED|TIMEOUT|ETIMEDOUT|ECONNRESET|FETCH FAILED/i.test(msg)) {
    return { retryable: true, category: 'deadline_exceeded' }
  }
  return { retryable: true, category: 'failed' }
}

function hasValidatedZeroOfferPageArtifact(
  resultsDir: string,
  _checkpointsDir: string,
  pageNumber: number
): boolean {
  const resultPath = path.join(resultsDir, `page_${pageNumber}.v3.json`);
  if (!fs.existsSync(resultPath)) {
    return false;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    return DocumentExtractionHistoryService.isValidatedZeroOfferPageResult(parsed);
  } catch {
    return false;
  }
}
import {
  CURRENT_HYBRID_COMPATIBILITY_PROFILE,
  computeDocumentIdFromFingerprint,
  computeOfferAnchorSignature
} from '../../shared/utils/sourceIdentityAndDuplicateUtils';
import { sharedLiveActivityTraceService } from '../trace/liveActivityTraceService';

function annotateSingleDayOfferException(params: {
  promoNotes: string | null | undefined;
  card: ReconciledV3CardResult['reconciledCard'];
  conflictCodes: string[];
}): { promoNotes: string | null; conflictCodes: string[] } {
  const textToCheck = [
    params.promoNotes,
    params.card.pricing.promo_conditions,
    params.card.source_card.raw_text.title_en,
    params.card.source_card.raw_text.title_ar,
    params.card.source_card.raw_text.promo_badge_text,
    params.card.source_card.raw_text.size_text,
    ...(params.card.source_card.raw_text.price_text_candidates || [])
  ]
    .filter(Boolean)
    .join(' ');
  const singleDay = detectSingleDayOfferException(textToCheck);
  if (!singleDay.isSingleDay) {
    return {
      promoNotes: params.promoNotes ?? null,
      conflictCodes: params.conflictCodes
    };
  }
  const nextConflicts = params.conflictCodes.includes('SINGLE_DAY_OFFER_EXCEPTION')
    ? params.conflictCodes
    : [...params.conflictCodes, 'SINGLE_DAY_OFFER_EXCEPTION'];
  const baseNotes = (params.promoNotes || '').trim();
  const nextNotes = baseNotes.toLowerCase().includes('one day only')
    ? baseNotes
    : [baseNotes, singleDay.reason].filter(Boolean).join(' — ');
  return {
    promoNotes: nextNotes || singleDay.reason || null,
    conflictCodes: nextConflicts
  };
}

export interface HybridV3LeafletRunInput {
  batchId?: string;
  explicitLedgerPath?: string;
  ledgerSessionRunId?: string;
  onLedgerEntry?: (entry: GeminiUsageLedgerEntry) => void;
  leafletId: string;
  fileName: string;
  filePath: string;
  fileFingerprint?: string | null;
  workspacePath: string;
  pageCount: number;
  pagesToProcess?: number[];
  metadata: LeafletMetadataScope;
  executionContext?: HybridExecutionContext;
  explicitAuthorization: boolean;
  featureEnabled: boolean;
  explicitLiveAuthorization?: boolean;
  disablePageContextVerification?: boolean;
  enforceNonExpiredForPublication?: boolean;
  publicationReferenceDateIso?: string | null;
  approvedMaxBudgetUsd?: number | null;
  overallCapUsd?: number | null;
  forceReextract?: boolean;
  onlyPageNumbers?: number[];
  maxImmediateRetries?: number;
  maxDeferredRecoveryRounds?: number;
  maxConcurrentPages?: number;
  retryBackoffBaseMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
  historyService?: DocumentExtractionHistoryService;
  provider?: HybridExtractionProvider;
  cacheStore?: HybridResponseCacheStore;
  model?: string;
  thinkingLevel?: 'LOW' | 'MEDIUM' | 'HIGH';
  tier?: 'flex' | 'standard';
  renderDpi?: number;
  waitForPageRender?: (pageNumber: number) => Promise<string | boolean | void>;
  isCancelled?: () => boolean;
  onPageProgress?: (info: {
    pageNumber: number;
    completedPages: number;
    totalPages: number;
    offersSoFar: number;
    costUsdSoFar: number;
    activePages?: number[];
    message: string;
  }) => void;
  preflightVerified?: boolean;
}

export interface HybridV3LeafletRunOutput {
  ok: boolean;
  partialSuccess?: boolean;
  capacityUnavailable?: boolean;
  recoverableTimeout?: boolean;
  cancelled: boolean;
  error?: string | null;
  pagesProcessed: number;
  completedPageNumbers: number[];
  failedPageNumbers?: number[];
  failedPageDetails?: Array<{ pageNumber: number; error: string; category?: string; attempts?: number }>;
  reusedPageNumbers?: number[];
  offersCount: number;
  estimatedCostUsd: number;
  pageResults: HybridPageRunResult[];
  ledgerEntries?: GeminiUsageLedgerEntry[];
  safetyViolationsCount: number;
}

interface HybridV3LeafletProgressCheckpoint {
  schemaVersion: 'wifran.hybrid_v3.leaflet_progress/1.0';
  leafletId: string;
  completedPages: number[];
  failedPages?: Record<
    number,
    {
      attempts: number;
      immediateAttempts?: number;
      deferredRounds?: number;
      retryable?: boolean;
      recoveryExhausted?: boolean;
      lastError: string;
      category?: string;
      updatedAt: string;
    }
  >;
  recoveredPages?: Record<
    number,
    { stage: string; attempts: number; recoveredAt: string }
  >;
  totalCostUsd: number;
  updatedAt: string;
}

function listRenderedPageNumbers(workspacePath: string, fallbackCount: number): number[] {
  const pagesDir = path.join(workspacePath, 'pages');
  const discovered: number[] = [];
  if (fs.existsSync(pagesDir)) {
    for (const file of fs.readdirSync(pagesDir)) {
      const m = file.match(/^page\.(\d+)\.(png|jpg|jpeg|webp)$/i);
      if (m) {
        discovered.push(parseInt(m[1], 10));
      }
    }
  }
  if (discovered.length > 0) {
    return discovered.sort((a, b) => a - b);
  }
  const n = Math.max(1, fallbackCount || 1);
  return Array.from({ length: n }, (_, i) => i + 1);
}

function resolvePageImagePath(workspacePath: string, pageNumber: number): string {
  const candidates = [
    path.join(workspacePath, 'pages', `page.${pageNumber}.png`),
    path.join(workspacePath, 'pages', `page.${pageNumber}.webp`),
    path.join(workspacePath, 'pages', `page.${pageNumber}.jpg`)
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

function computeDiscountPercent(promo: number | null, orig: number | null): number | null {
  if (promo == null || orig == null || orig <= 0 || promo >= orig) return null;
  return Math.round(((orig - promo) / orig) * 100);
}

const DEFERRED_LEAFLET_LEVEL_CODES = new Set([
  'MISSING_SUPERMARKET_PROVENANCE',
  'MISSING_CRITICAL_OFFER_DATES',
  'MISSING_OR_INVALID_VALIDITY_DATES',
  'INVALID_LOCATION_SCOPE',
  'WEIGHT_RANGE_UNPAIRED',
  'MULTIPLE_PRODUCT_VARIANTS_DETECTED',
  'INCOMPLETE_VISIBLE_ASSORTMENT'
]);

function createExtendedStagedItem(params: {
  itemId: string;
  sourceOfferId: string;
  parentSourceOfferId: string;
  pageNumber: number;
  titleEn: string | null;
  titleAr: string | null;
  brand: string | null;
  brandAr?: string | null;
  brandEn?: string | null;
  variantOrFlavor?: string | null;
  sizeOrWeight: string | null;
  priceBefore: number | null;
  priceAfter: number | null;
  promoNotes: string | null;
  innerPackCount: number | null;
  eachSizeValue: number | null;
  eachSizeUnit: string | null;
  totalContentValue: number | null;
  totalContentUnit: string | null;
  freeUnitsText: string | null;
  customerLimit: number | null;
  promoConditionQty: number | null;
  promotionMechanic: string | null;
  quantitySemantics: string | null;
  saleUnitType: string | null;
  assortmentStatus: string | null;
  category: string | null;
  confidence: 'high' | 'medium' | 'low';
  offerCardCropPath: string;
  productThumbCropPath: string | null;
  originalPageImagePath: string;
  imageSubjectScope: 'product_package' | 'representative_assortment' | 'unverified';
  canUseProductThumbForCatalogSku: boolean;
  conflictCodes: string[];
  quarantineReasons: string[];
  v3RetentionMode: string;
  v3CropStatus: string;
  decomposedChildIndex?: number | null;
  decomposedChildrenCount?: number | null;
  sourceDocumentId?: string | null;
  sourceOfferAnchor?: string | null;
  sourceBboxNorm?: [number, number, number, number] | null;
  reconciled: ReconciledV3CardResult;
}): StagedOfferItem {
  const discountPercent = computeDiscountPercent(params.priceAfter, params.priceBefore);
  // Supermarket provenance & leaflet validity dates are verified in Step 3 and dynamically
  // re-checked in Step 5 publication preflight; do not freeze them as stale item blockingErrors.
  const itemLevelQuarantineReasons = params.quarantineReasons.filter(
    (code) => !DEFERRED_LEAFLET_LEVEL_CODES.has(code)
  );

  const isAssortedOffer =
    params.assortmentStatus === 'multiple_variants' ||
    params.assortmentStatus === 'visual_multiple_variants' ||
    params.assortmentStatus === 'unsplit_assortment' ||
    params.assortmentStatus === 'ambiguous_alternatives' ||
    params.v3RetentionMode === 'unsplit_assortment';

  const formatAssorted = (text: string | null | undefined, lang: 'en' | 'ar'): string => {
    if (!text || !text.trim()) return '';
    const trimmed = text.trim();
    if (lang === 'en') {
      return /\b(?:assorted|asstd|variety|mixed)\b/i.test(trimmed) ? trimmed : `${trimmed} — Assorted`;
    }
    return /(?:متنوع|منوع|مشكل|نكهات)/u.test(trimmed) ? trimmed : `${trimmed} — متنوع`;
  };

  const finalTitleEn = isAssortedOffer ? formatAssorted(params.titleEn, 'en') : params.titleEn;
  const finalTitleAr = isAssortedOffer ? formatAssorted(params.titleAr, 'ar') : params.titleAr;

  const originalOcr = {
    titleEn: params.titleEn,
    titleAr: params.titleAr,
    brand: params.brand,
    sizeOrWeight: params.sizeOrWeight,
    priceBefore: params.priceBefore,
    priceAfter: params.priceAfter,
    discountPercent,
    promoNotes: params.promoNotes,
    inner_pack_count: params.innerPackCount,
    each_size_value: params.eachSizeValue,
    each_size_unit: params.eachSizeUnit,
    total_content_value: params.totalContentValue,
    total_content_unit: params.totalContentUnit,
    free_units_text: params.freeUnitsText,
    customer_limit: params.customerLimit != null ? String(params.customerLimit) : null,
    sale_unit_type: params.saleUnitType,
    productThumbLocalPath: params.productThumbCropPath
  };

  const selectedImageSource =
    params.productThumbCropPath && (params.canUseProductThumbForCatalogSku || isAssortedOffer)
      ? 'product_thumb'
      : 'none';

  const isPerWeight =
    params.saleUnitType === 'kg' ||
    params.promotionMechanic === 'weighed_per_kg' ||
    Boolean(params.reconciled?.reconciledCard?.quantity_and_promo?.is_per_weight_pricing) ||
    params.reconciled?.reconciledCard?.pricing?.price_basis === 'per_kg';

  const normalizedFields = applyAuthoritativeOfferNormalization({
    titleEn: finalTitleEn,
    titleAr: finalTitleAr,
    sizeOrWeight: params.sizeOrWeight,
    inner_pack_count: isPerWeight ? null : params.innerPackCount,
    each_size_value: isPerWeight ? null : params.eachSizeValue,
    each_size_unit: isPerWeight ? null : params.eachSizeUnit,
    total_content_value: isPerWeight ? null : params.totalContentValue,
    total_content_unit: isPerWeight ? null : params.totalContentUnit,
    free_units_text: params.freeUnitsText,
    sale_unit_type: isPerWeight ? 'kg' : params.saleUnitType,
    promotion_mechanic: params.promotionMechanic,
    quantity_semantics: params.quantitySemantics,
    price_basis: params.reconciled?.reconciledCard?.pricing?.price_basis ?? (isPerWeight ? 'per_kg' : null),
    is_per_weight_pricing: isPerWeight,
    assortment_status: params.assortmentStatus,
    category: params.category,
    originalOcr,
    conflictCodes: params.conflictCodes,
    quarantineReasons: itemLevelQuarantineReasons,
    warnings: params.conflictCodes
  }).normalizedOffer;

  return {
    id: params.itemId,
    sourceOfferId: params.sourceOfferId,
    pageNumber: params.pageNumber,
    originalOcr,
    isAiCorrected: false,
    operatorEditedFields: [],
    isOperatorModified: false,
    titleEn: normalizedFields.titleEn ?? finalTitleEn,
    titleAr: normalizedFields.titleAr ?? finalTitleAr,
    brand: params.brand,
    sizeOrWeight: normalizedFields.sizeOrWeight ?? params.sizeOrWeight,
    priceBefore: params.priceBefore,
    priceAfter: params.priceAfter,
    discountPercent,
    promoNotes: params.promoNotes,
    inner_pack_count: normalizedFields.inner_pack_count ?? null,
    each_size_value: normalizedFields.each_size_value ?? null,
    each_size_unit: normalizedFields.each_size_unit ?? null,
    total_content_value: normalizedFields.total_content_value ?? null,
    total_content_unit: normalizedFields.total_content_unit ?? null,
    free_units_text: normalizedFields.free_units_text ?? params.freeUnitsText,
    customer_limit: params.customerLimit != null ? String(params.customerLimit) : null,
    sale_unit_type: normalizedFields.sale_unit_type ?? params.saleUnitType,
    croppedEvidenceLocalPath: params.offerCardCropPath,
    productThumbLocalPath: params.productThumbCropPath,
    selectedImageSource,
    status: itemLevelQuarantineReasons.length > 0 ? 'pending' : 'ready',
    // Extended metadata preserved dynamically in staged-draft.json for UnifiedBatchOffer
    ...( {
      parentSourceOfferId: params.parentSourceOfferId,
      sourceDocumentId: params.sourceDocumentId ?? null,
      sourceOfferAnchor: params.sourceOfferAnchor ?? null,
      sourceBboxNorm: params.sourceBboxNorm ?? null,
      brandAr: params.brandAr ?? params.brand,
      brandEn: params.brandEn ?? params.brand,
      variantOrFlavor: params.variantOrFlavor ?? null,
      promo_condition_quantity: params.promoConditionQty,
      retailer_checkout_multibuy_qty:
        params.promoConditionQty ??
        params.reconciled.reconciledCard.quantity_and_promo.retailer_checkout_multibuy_qty ??
        null,
      factory_bonus_paid_qty:
        params.reconciled.reconciledCard.quantity_and_promo.factory_bonus_paid_qty ?? null,
      factory_bonus_free_qty:
        params.reconciled.reconciledCard.quantity_and_promo.factory_bonus_free_qty ?? null,
      promotion_mechanic: params.promotionMechanic,
      quantity_semantics: params.quantitySemantics,
      assortment_status: params.assortmentStatus,
      category: params.category,
      confidence: params.confidence,
      originalPageImagePath: params.originalPageImagePath,
      imageSubjectScope: params.imageSubjectScope,
      conflictCodes: params.conflictCodes,
      quarantineReasons: itemLevelQuarantineReasons,
      v3RetentionMode: params.v3RetentionMode,
      v3CropStatus: params.v3CropStatus,
      decomposedChildIndex: params.decomposedChildIndex ?? null,
      decomposedChildrenCount: params.decomposedChildrenCount ?? null,
      warnings: params.conflictCodes,
      blockingErrors: itemLevelQuarantineReasons,
      canonical: {
        source: {
          source_item_number: params.sourceOfferId,
          source_page_number: params.pageNumber,
          parent_source_offer_id: params.parentSourceOfferId,
          crop_path: params.offerCardCropPath
        },
        product: {
          product_name_en: params.titleEn,
          product_name_ar: params.titleAr,
          brand: params.brand,
          brand_en: params.brandEn ?? params.brand,
          brand_ar: params.brandAr ?? params.brand,
          variant_or_flavor: params.variantOrFlavor ?? null,
          item_domain: params.category || 'grocery'
        },
        pricing: {
          promotional_price: params.priceAfter,
          original_price: params.priceBefore,
          currency: params.reconciled.reconciledCard.pricing.currency
        },
        reconciled_v3: params.reconciled.reconciledCard,
        publication_assessment_v3: params.reconciled.publicationAssessment
      }
    } as Record<string, unknown> )
  };
}

/**
 * Runs Hybrid V3 extraction across one leaflet's rendered pages with durable
 * page-level checkpointing, cancellation, two-image cropping, and V3 decomposition.
 */
export async function runHybridV3LeafletExtraction(
  input: HybridV3LeafletRunInput
): Promise<HybridV3LeafletRunOutput> {
  if (!input.featureEnabled || !input.explicitAuthorization) {
    return {
      ok: false,
      cancelled: false,
      error: 'HYBRID_V3_NOT_AUTHORIZED: Hybrid V3 mode requires explicit operator opt-in.',
      pagesProcessed: 0,
      completedPageNumbers: [],
      offersCount: 0,
      estimatedCostUsd: 0,
      pageResults: [],
      safetyViolationsCount: 0
    };
  }

  if (input.preflightVerified === false) {
    return {
      ok: false,
      cancelled: false,
      error: 'PREFLIGHT_INVARIANT_VIOLATION: No Gemini calls may begin while mandatory verification is pending or failed.',
      pagesProcessed: 0,
      completedPageNumbers: [],
      offersCount: 0,
      estimatedCostUsd: 0,
      pageResults: [],
      safetyViolationsCount: 0
    };
  }

  const targetPages =
    input.pagesToProcess && input.pagesToProcess.length > 0
      ? [...input.pagesToProcess]
      : listRenderedPageNumbers(input.workspacePath, input.pageCount);

  const checkpointDir = path.join(input.workspacePath, 'hybrid_v3_checkpoints');
  const resultsDir = path.join(input.workspacePath, 'hybrid_v3_results');
  const archiveDir = path.join(input.workspacePath, 'hybrid_v3_archive');
  fs.mkdirSync(checkpointDir, { recursive: true });
  fs.mkdirSync(resultsDir, { recursive: true });

  const progressFile = path.join(checkpointDir, 'leaflet_v3_progress.json');
  let checkpoint: HybridV3LeafletProgressCheckpoint = {
    schemaVersion: 'wifran.hybrid_v3.leaflet_progress/1.0',
    leafletId: input.leafletId,
    completedPages: [],
    totalCostUsd: 0,
    updatedAt: new Date().toISOString()
  };

  if (!input.forceReextract && fs.existsSync(progressFile)) {
    try {
      checkpoint = JSON.parse(fs.readFileSync(progressFile, 'utf8')) as HybridV3LeafletProgressCheckpoint;
    } catch {
      // ignore corrupted progress checkpoint and restart cleanly
    }
  }

  const effectiveBatchId = input.batchId || input.leafletId;

  const provider: HybridExtractionProvider =
    input.provider ||
    createHybridGeminiLiveProvider({
      batchId: effectiveBatchId,
      executionContext: input.executionContext || 'normal_app',
      featureEnabled: input.featureEnabled,
      explicitLiveAuthorization: input.explicitLiveAuthorization === true,
      model: input.model,
      thinkingLevel: input.thinkingLevel,
      tier: input.tier || 'flex',
      archiveDir
    });

  const cacheStore = input.cacheStore || new InMemoryHybridCacheStore();
  const historyService = input.historyService || sharedDocumentExtractionHistoryService;
  const documentId = computeDocumentIdFromFingerprint(input.fileFingerprint, input.fileName);
  const collectedLedgerEntries: GeminiUsageLedgerEntry[] = [];
  const effectiveSessionRunId = input.ledgerSessionRunId || `run_${Date.now()}`;
  const draftPath = path.join(input.workspacePath, 'staged-draft.json');
  const existingDraft = fs.existsSync(draftPath)
    ? (JSON.parse(fs.readFileSync(draftPath, 'utf8')) as StagedLeafletDraft)
    : null;

  // ID-03: Preserve prior revision backup before overwriting when forceReextract is enabled
  if (input.forceReextract && fs.existsSync(draftPath)) {
    try {
      const revisionDir = path.join(input.workspacePath, '.revision_history');
      fs.mkdirSync(revisionDir, { recursive: true });
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      fs.copyFileSync(draftPath, path.join(revisionDir, `staged-draft.${ts}.json`));
    } catch {
      // Non-fatal archival backup
    }
  }

  // DUP-01E/F: Query validated historical extractions for overlapping pages across workspaces/filenames
  const historyLookup =
    !input.forceReextract && input.fileFingerprint
      ? historyService.getReusablePagesForDocument({
          fileFingerprint: input.fileFingerprint,
          fileName: input.fileName,
          targetPages,
          expectedProfile: {
            ...CURRENT_HYBRID_COMPATIBILITY_PROFILE,
            pipelineMode: 'hybrid_v3',
            ...(input.renderDpi ? { renderDpi: input.renderDpi } : {})
          },
          expectedMetadata: input.metadata
        })
      : { reusableByPage: {}, incompatibilityReasons: [], matchedPriorFileName: null, matchedPriorWorkspace: null };
  const reusedPageNumbers: number[] = [];

  // Preserve staged items from already-completed pages during resume
  const itemsByPage = new Map<number, StagedOfferItem[]>();
  if (!input.forceReextract && existingDraft?.items) {
    for (const item of existingDraft.items) {
      const p = item.pageNumber || 1;
      if (checkpoint.completedPages.includes(p)) {
        const arr = itemsByPage.get(p) || [];
        arr.push(item);
        itemsByPage.set(p, arr);
      }
    }
  }

  const pageResults: HybridPageRunResult[] = [];
  let safetyViolationsCount = 0;

  const persistStagedDraft = (): number => {
    const allStagedItems: StagedOfferItem[] = [];
    for (const p of Array.from(itemsByPage.keys()).sort((a, b) => a - b)) {
      allStagedItems.push(...(itemsByPage.get(p) || []));
    }

    const nowIso = new Date().toISOString();
    const stagedDraft: StagedLeafletDraft = {
      ...(existingDraft || {}),
      schemaVersion: 'wifran.staged.draft/1.0',
      jobDir: input.workspacePath,
      leafletHash: input.fileFingerprint || existingDraft?.leafletHash || undefined,
      documentId,
      sourcePdfPath: input.filePath,
      createdAt: existingDraft?.createdAt || nowIso,
      updatedAt: nowIso,
      status: 'draft',
      header: {
        ...(existingDraft?.header || {}),
        supermarketId: input.metadata.supermarketId ?? existingDraft?.header?.supermarketId ?? null,
        region: input.metadata.locationLabel ?? existingDraft?.header?.region ?? null,
        locationScope: input.metadata.locationScope ?? existingDraft?.header?.locationScope ?? null,
        cityId: input.metadata.cityId ?? existingDraft?.header?.cityId ?? null,
        regionId: input.metadata.regionId ?? existingDraft?.header?.regionId ?? null,
        locationSlug: input.metadata.locationSlug ?? existingDraft?.header?.locationSlug ?? null,
        validFrom: input.metadata.offerStartDate ?? existingDraft?.header?.validFrom ?? null,
        validTo: input.metadata.offerEndDate ?? existingDraft?.header?.validTo ?? null,
        localPreviewPages:
          targetPages.length > 0
            ? targetPages.map((p) => ({
                pageNumber: p,
                imagePath: resolvePageImagePath(input.workspacePath, p)
              }))
            : existingDraft?.header?.localPreviewPages || [],
        headerModifiedByOperator: Boolean(input.metadata.verified)
      },
      ...(Array.isArray((existingDraft as any)?.archivalParents) && (existingDraft as any).archivalParents.length > 0
        ? { archivalParents: (existingDraft as any).archivalParents }
        : {}),
      items: allStagedItems
    } as StagedLeafletDraft;

    writeJsonAtomic(draftPath, stagedDraft);
    return allStagedItems.length;
  };

  const maxImmediateRetries = Math.max(0, input.maxImmediateRetries ?? 2);
  const maxDeferredRecoveryRounds = Math.max(0, input.maxDeferredRecoveryRounds ?? 2);
  const retryBackoffBaseMs = input.retryBackoffBaseMs ?? 1500;
  const sleep = input.sleepFn ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const computeBackoffWithJitterMs = (attemptIdx: number, hintMs?: number | null): number => {
    if (hintMs != null && Number.isFinite(hintMs) && hintMs > 0) {
      return Math.min(60_000, Math.round(hintMs));
    }
    if (retryBackoffBaseMs <= 0) return 0;
    const base = Math.min(30_000, retryBackoffBaseMs * Math.pow(2, attemptIdx));
    const jitter = Math.round(base * (Math.random() * 0.25));
    return base + jitter;
  };

  const pagesForRun =
    Array.isArray(input.onlyPageNumbers) && input.onlyPageNumbers.length > 0
      ? targetPages.filter((p) => input.onlyPageNumbers!.includes(p))
      : targetPages;
  const effectiveWorkerConcurrency = normalizeGeminiConcurrency(
    input.maxConcurrentPages ?? globalGeminiApiQueue.getConcurrencyConfig().maxConcurrency,
    1
  );
  const activePageClaims = new Set<number>();
  let persistChain: Promise<void> = Promise.resolve();
  const enqueuePersist = <T>(fn: () => T): Promise<T> => {
    const next = persistChain.then(() => fn());
    persistChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };
  const deferredRecoveryQueue: number[] = [];
  let fatalStopError: string | null = null;
  let leafletBudgetStopped = false;

  const runSinglePageAttempt = async (
    pageNumber: number,
    stageTag: 'initial' | 'immediate_retry' | 'deferred_round_1' | 'deferred_round_2'
  ): Promise<{
    outcome: 'ok' | 'cancelled' | 'fatal_stop' | 'retryable_fail' | 'non_retryable_fail';
    failInfo?: HybridFailureClassification & { message: string; retryAfterMs?: number | null };
  }> => {
    if (input.isCancelled?.()) {
      return { outcome: 'cancelled' };
    }

    const prePageIntegrity = sharedGeminiCostLedgerService.getAuxiliaryBudgetStatus(effectiveBatchId, {
      overallCapUsd: input.overallCapUsd ?? input.approvedMaxBudgetUsd ?? null,
      explicitLedgerPath: input.explicitLedgerPath
    });
    if (!prePageIntegrity.ledgerIntegrityValid) {
      return {
        outcome: 'fatal_stop',
        failInfo: {
          retryable: false,
          category: 'budget_exhausted',
          message:
            prePageIntegrity.ledgerIntegrityError ||
            `FINANCIAL_INTEGRITY_HOLD: Batch financial integrity hold active before page ${pageNumber}.`
        }
      };
    }

    let pageImagePath = resolvePageImagePath(input.workspacePath, pageNumber);
    if (!fs.existsSync(pageImagePath) && input.waitForPageRender) {
      await input.waitForPageRender(pageNumber);
      pageImagePath = resolvePageImagePath(input.workspacePath, pageNumber);
    }

    const cropOutputDir = path.join(input.workspacePath, 'crops', 'hybrid_v3', `page_${pageNumber}`);
    const pageCheckpointPath = path.join(checkpointDir, `page_${pageNumber}.checkpoint.json`);

    sharedLiveActivityTraceService.record({
      batchId: effectiveBatchId,
      leafletId: input.leafletId,
      pageNumber,
      category: 'workflow',
      eventType: stageTag === 'initial' ? 'page_extraction_started' : 'page_recovery_started',
      status: 'running',
      message: `Starting page ${pageNumber} extraction (${stageTag}, ${input.model || 'gemini-3.8-flash'}, ${input.thinkingLevel || 'MEDIUM'})`,
      details: {
        pageNumber,
        leafletId: input.leafletId,
        stageTag,
        model: input.model,
        thinkingLevel: input.thinkingLevel,
        tier: input.tier,
        pageImagePath
      }
    });

    const pageResult = await runHybridPageWorkflow({
      executionContext: input.executionContext || 'normal_app',
      explicitAuthorization: true,
      featureEnabled: true,
      runId: `${input.leafletId}_p${pageNumber}`,
      batchId: effectiveBatchId,
      explicitLedgerPath: input.explicitLedgerPath,
      ledgerSessionRunId: effectiveSessionRunId,
      onLedgerEntry: (entry) => {
        collectedLedgerEntries.push(entry);
        input.onLedgerEntry?.(entry);
      },
      leafletId: input.leafletId,
      documentId,
      fileFingerprint: input.fileFingerprint ?? null,
      pageNumber,
      retailer: input.metadata.supermarketName || input.metadata.supermarketId || 'Unverified Retailer',
      retailerId: input.metadata.supermarketId || null,
      offerStartDate: input.metadata.offerStartDate || null,
      offerEndDate: input.metadata.offerEndDate || null,
      locationScope: input.metadata.locationScope || null,
      pageAssetPath: pageImagePath,
      pageImagePath,
      cropOutputDir,
      checkpointPath: pageCheckpointPath,
      disablePageContextVerification: input.disablePageContextVerification ?? true,
      enforceNonExpiredForPublication: input.enforceNonExpiredForPublication ?? false,
      publicationReferenceDateIso: input.publicationReferenceDateIso ?? null,
      provider,
      cacheStore
    });

    let stepOutcome: {
      outcome: 'ok' | 'cancelled' | 'fatal_stop' | 'retryable_fail' | 'non_retryable_fail';
      failInfo?: HybridFailureClassification & { message: string; retryAfterMs?: number | null };
    } = { outcome: 'ok' };

    if (!pageResult.ok) {
      await enqueuePersist(() => {
        pageResults.push(pageResult);
        checkpoint.totalCostUsd = Number(
          (checkpoint.totalCostUsd + (pageResult.telemetry?.pageCostUsd || 0)).toFixed(6)
        );
        const failErrMsg = pageResult.abortedReason || `Hybrid V3 page ${pageNumber} failed.`;
        const cls = classifyHybridPageFailure(failErrMsg, pageResult);
        const prevFail = checkpoint.failedPages?.[pageNumber];
        checkpoint.failedPages = checkpoint.failedPages || {};
        checkpoint.failedPages[pageNumber] = {
          attempts: (prevFail?.attempts || 0) + 1,
          immediateAttempts:
            stageTag === 'immediate_retry'
              ? (prevFail?.immediateAttempts || 0) + 1
              : prevFail?.immediateAttempts || 0,
          deferredRounds:
            stageTag === 'deferred_round_1' || stageTag === 'deferred_round_2'
              ? (prevFail?.deferredRounds || 0) + 1
              : prevFail?.deferredRounds || 0,
          retryable: cls.retryable,
          recoveryExhausted: !cls.retryable,
          lastError: failErrMsg,
          category: cls.category,
          updatedAt: new Date().toISOString()
        };
        checkpoint.updatedAt = new Date().toISOString();
        writeJsonAtomic(progressFile, checkpoint);
        persistStagedDraft();

        sharedLiveActivityTraceService.record({
          batchId: effectiveBatchId,
          leafletId: input.leafletId,
          pageNumber,
          category: 'error',
          eventType: cls.category === 'capacity_unavailable' ? 'page_capacity_unavailable' : 'page_extraction_failed',
          status: cls.retryable ? 'warning' : 'error',
          message: `${failErrMsg} (Stage=${stageTag}, retryable=${cls.retryable})`,
          details: {
            pageNumber,
            stageTag,
            error: failErrMsg,
            category: cls.category,
            retryable: cls.retryable,
            attempts: checkpoint.failedPages[pageNumber].attempts
          }
        });

        const retryAfterMs =
          typeof (pageResult as any).retryAfterMs === 'number' ? (pageResult as any).retryAfterMs : null;
        stepOutcome = {
          outcome: cls.retryable ? 'retryable_fail' : 'non_retryable_fail',
          failInfo: { ...cls, message: failErrMsg, retryAfterMs }
        };
      });
      return stepOutcome;
    }

    const audit = auditHybridSafetyInvariants(pageResult);
    writeJsonAtomic(path.join(resultsDir, `page_${pageNumber}.v3.json`), { pageResult, safetyAudit: audit });

    const pageItems: StagedOfferItem[] = [];
    await mapWithBoundedConcurrency(pageResult.reconciledCards, 4, async (reconciled) => {
      const card = reconciled.reconciledCard;
      const cardDir = path.join(input.workspacePath, 'crops', `page_${pageNumber}`, reconciled.sourceOfferId);
      const conflictCodes = Array.from(new Set([...card.evidence_conflicts, ...reconciled.decomposition.conflict_codes]));
      const quarantineReasons = reconciled.publicationAssessment.quarantineReasons || [];
      const itemLevelQuarantineReasons = quarantineReasons.filter(
        (code) => !DEFERRED_LEAFLET_LEVEL_CODES.has(code)
      );

      const matchingAdapted = adaptV3DecompositionToOfflineMatching(reconciled.decomposition, {
        batchId: input.leafletId
      });

      const childrenCount = matchingAdapted.matchableChildren.length;
      const hasOwnBox = Boolean(pageResult.componentBoxesBySourceOfferId?.[reconciled.sourceOfferId]);
      const cardComponents =
        pageResult.componentBoxesBySourceOfferId?.[reconciled.sourceOfferId] ||
        (reconciled.parentSourceOfferId
          ? pageResult.componentBoxesBySourceOfferId?.[reconciled.parentSourceOfferId]
          : null) ||
        null;
      const fallbackCardBox = reconciled.cropLineage?.rawUnionNormalizedBox || null;
      const isSecondarySharedTier = /__tier_([2-9]|\d{2,})$/.test(reconciled.sourceOfferId) && !hasOwnBox;

      const cropPair = await generateOfferAndProductCrops({
        sourceOfferId: reconciled.sourceOfferId,
        pageImagePath,
        outputDir: cardDir,
        components: isSecondarySharedTier ? null : cardComponents,
        explicitCardBox: fallbackCardBox,
        assortmentStatus: card.assortment.status,
        conflictCodes,
        decomposedChildrenCount: childrenCount > 0 ? childrenCount : card.sub_items.length,
        hasSeparateChildProductBox: hasOwnBox,
        generateProductOnlyCrop: false
      });

      const offerSquarePath = cropPair.offerSquareCrop?.cropImagePath || reconciled.cropLineage?.cropImagePath || pageImagePath;
      const rawThumbPath = cropPair.productOnlyCrop?.cropImagePath || null;
      const cardBboxNorm = (
        reconciled.cropLineage?.rawUnionNormalizedBox &&
        Array.isArray(reconciled.cropLineage.rawUnionNormalizedBox) &&
        reconciled.cropLineage.rawUnionNormalizedBox.length === 4
          ? reconciled.cropLineage.rawUnionNormalizedBox
          : null
      ) as [number, number, number, number] | null;

      if (
        childrenCount > 0 &&
        reconciled.overallStatus !== 'quarantined_conflict' &&
        reconciled.overallStatus !== 'held_unverified_p0_budget_or_failure'
      ) {
        matchingAdapted.matchableChildren.forEach((child, idx) => {
          const off = child.offerInput;
          const imgGuard = canAttachProductImageToCatalogSku({
            assortmentStatus: childrenCount > 1 ? 'multiple_variants' : card.assortment.status,
            conflictCodes,
            decomposedChildrenCount: childrenCount,
            hasSeparateChildProductBox: false,
            hasValidProductGraphicBox: Boolean(rawThumbPath)
          });
          const childSingleDay = annotateSingleDayOfferException({
            promoNotes: off.promoNotes,
            card,
            conflictCodes
          });
          const childAnchor = computeOfferAnchorSignature({
            sourcePage: pageNumber,
            supermarketId: input.metadata.supermarketId,
            titleEn: off.titleEn,
            titleAr: off.titleAr,
            brand: off.brand,
            promoPrice: off.promoPrice,
            originalPrice: off.originalPrice,
            sizeOrWeight: off.sizeOrWeight,
            bboxNorm: cardBboxNorm,
            fallbackRawId: off.sourceOfferId
          });

          pageItems.push(
            createExtendedStagedItem({
              itemId: off.sourceOfferId,
              sourceOfferId: off.sourceOfferId,
              parentSourceOfferId: reconciled.sourceOfferId,
              sourceDocumentId: documentId,
              sourceOfferAnchor: childAnchor,
              sourceBboxNorm: cardBboxNorm,
              pageNumber,
              titleEn: off.titleEn || null,
              titleAr: off.titleAr || null,
              brand: off.brand || null,
              brandAr: off.brandAr || null,
              brandEn: off.brandEn || null,
              variantOrFlavor: off.variantOrFlavor || null,
              sizeOrWeight: off.sizeOrWeight || null,
              priceBefore: off.originalPrice,
              priceAfter: off.promoPrice,
              promoNotes: childSingleDay.promoNotes,
              innerPackCount: off.inner_pack_count,
              eachSizeValue: off.each_size_value,
              eachSizeUnit: off.each_size_unit,
              totalContentValue: off.total_content_value,
              totalContentUnit: off.total_content_unit,
              freeUnitsText: off.free_units_text,
              customerLimit: off.customer_limit,
              promoConditionQty: off.promo_condition_quantity ?? null,
              promotionMechanic: off.promotion_mechanic ?? null,
              quantitySemantics: off.quantity_semantics ?? null,
              saleUnitType: off.sale_unit_type,
              assortmentStatus: 'single_sku',
              category: card.non_grocery_specs.domain,
              confidence: card.extraction_confidence,
              offerCardCropPath: offerSquarePath,
              productThumbCropPath: rawThumbPath,
              originalPageImagePath: pageImagePath,
              imageSubjectScope: imgGuard.imageSubjectScope,
              canUseProductThumbForCatalogSku: imgGuard.canUseForCatalogSku,
              conflictCodes: childSingleDay.conflictCodes,
              quarantineReasons,
              v3RetentionMode: reconciled.decomposition.parent_offer_retention_mode,
              v3CropStatus: reconciled.cropStatus,
              decomposedChildIndex: idx + 1,
              decomposedChildrenCount: childrenCount,
              reconciled
            })
          );
        });
      } else {
        // Parent retained for operator review / quarantine visibility (never silently dropped)
        const primarySku = card.sub_items[0];
        const qty = card.quantity_and_promo;
        const isPerWeight =
          qty.sale_basis === 'weighed_per_kg' ||
          qty.is_per_weight_pricing ||
          card.pricing.price_basis === 'per_kg';
        const packCount = isPerWeight ? 1 : (qty.manufacturer_pack_count ?? 1);
        const sizeLabel = isPerWeight
          ? null
          : qty.each_size_value != null && qty.each_size_unit
            ? packCount > 1
              ? `${packCount}x${qty.each_size_value}${qty.each_size_unit}`
              : `${qty.each_size_value}${qty.each_size_unit}`
            : null;
        const totalContentVal = isPerWeight
          ? null
          : qty.each_size_value != null
            ? qty.each_size_value * packCount
            : null;
        const parentSingleDay = annotateSingleDayOfferException({
          promoNotes: card.pricing.promo_conditions,
          card,
          conflictCodes
        });
        const parentTitleEn = primarySku?.product_name_en || card.source_card.raw_text.title_en || null;
        const parentTitleAr = primarySku?.product_name_ar || card.source_card.raw_text.title_ar || null;
        const parentAnchor = computeOfferAnchorSignature({
          sourcePage: pageNumber,
          supermarketId: input.metadata.supermarketId,
          titleEn: parentTitleEn,
          titleAr: parentTitleAr,
          brand: primarySku?.brand_en || primarySku?.brand_ar || null,
          promoPrice: card.pricing.promo_price,
          originalPrice: card.pricing.original_price,
          sizeOrWeight: sizeLabel,
          bboxNorm: cardBboxNorm,
          fallbackRawId: reconciled.sourceOfferId
        });
        const isItemLevelQuarantined =
          itemLevelQuarantineReasons.length > 0 ||
          (reconciled.overallStatus === 'quarantined_conflict' && quarantineReasons.length === 0) ||
          reconciled.overallStatus === 'held_unverified_p0_budget_or_failure';

        pageItems.push(
          createExtendedStagedItem({
            itemId: reconciled.sourceOfferId,
            sourceOfferId: reconciled.sourceOfferId,
            parentSourceOfferId: reconciled.sourceOfferId,
            sourceDocumentId: documentId,
            sourceOfferAnchor: parentAnchor,
            sourceBboxNorm: cardBboxNorm,
            pageNumber,
            titleEn: parentTitleEn,
            titleAr: parentTitleAr,
            brand: primarySku?.brand_en || primarySku?.brand_ar || null,
            brandAr: primarySku?.brand_ar || null,
            brandEn: primarySku?.brand_en || null,
            variantOrFlavor: primarySku?.variant_or_flavor || null,
            sizeOrWeight: sizeLabel,
            priceBefore: card.pricing.original_price,
            priceAfter: card.pricing.promo_price,
            promoNotes: parentSingleDay.promoNotes,
            innerPackCount: isPerWeight ? null : qty.manufacturer_pack_count,
            eachSizeValue: isPerWeight ? null : qty.each_size_value,
            eachSizeUnit: isPerWeight ? null : qty.each_size_unit,
            totalContentValue: totalContentVal,
            totalContentUnit: isPerWeight ? null : (qty.each_size_unit || null),
            freeUnitsText:
              qty.factory_bonus_paid_qty && qty.factory_bonus_free_qty
                ? `${qty.factory_bonus_paid_qty}+${qty.factory_bonus_free_qty} Free`
                : null,
            customerLimit: qty.customer_limit_pcs,
            promoConditionQty: qty.retailer_checkout_multibuy_qty,
            promotionMechanic: qty.sale_basis,
            quantitySemantics:
              qty.sale_basis === 'sealed_multipack' || qty.sale_basis === 'factory_bonus_pack'
                ? 'manufacturer_multipack'
                : qty.sale_basis === 'multi_buy_checkout'
                  ? 'checkout_multibuy'
                  : 'retail_promo_quantity',
            saleUnitType: isPerWeight ? 'kg' : packCount > 1 ? 'pack' : 'piece',
            assortmentStatus: card.assortment.status,
            category: card.non_grocery_specs.domain,
            confidence: card.extraction_confidence,
            offerCardCropPath: offerSquarePath,
            productThumbCropPath: rawThumbPath,
            originalPageImagePath: pageImagePath,
            imageSubjectScope: cropPair.imageSubjectScope,
            canUseProductThumbForCatalogSku:
              cropPair.canUseProductThumbForCatalogSku && !isItemLevelQuarantined,
            conflictCodes: parentSingleDay.conflictCodes,
            quarantineReasons:
              quarantineReasons.length > 0
                ? quarantineReasons
                : reconciled.overallStatus === 'quarantined_conflict' ||
                    reconciled.overallStatus === 'held_unverified_p0_budget_or_failure'
                  ? [`V3_STATUS:${reconciled.overallStatus}`]
                  : [],
            v3RetentionMode: reconciled.decomposition.parent_offer_retention_mode,
            v3CropStatus: reconciled.cropStatus,
            reconciled
          })
        );
      }
    });

    await enqueuePersist(() => {
      pageResults.push(pageResult);
      safetyViolationsCount += audit.violations.length;
      if (checkpoint.failedPages && checkpoint.failedPages[pageNumber]) {
        delete checkpoint.failedPages[pageNumber];
        if (stageTag !== 'initial') {
          checkpoint.recoveredPages = checkpoint.recoveredPages || {};
          checkpoint.recoveredPages[pageNumber] = {
            stage: stageTag,
            attempts: pageResults.filter((r) => r.pageNumber === pageNumber).length,
            recoveredAt: new Date().toISOString()
          };
        }
      }
      itemsByPage.set(pageNumber, pageItems);

      if (!checkpoint.completedPages.includes(pageNumber)) {
        checkpoint.completedPages.push(pageNumber);
        checkpoint.completedPages.sort((a, b) => a - b);
      }
      checkpoint.totalCostUsd = Number(
        (checkpoint.totalCostUsd + (pageResult.telemetry?.totalEstimatedCostUsd || 0)).toFixed(6)
      );
      checkpoint.updatedAt = new Date().toISOString();
      writeJsonAtomic(progressFile, checkpoint);
      persistStagedDraft();

      // DUP-01F: Register completed page extraction in persistent document history index
      if (input.fileFingerprint && audit.violations.length === 0) {
        try {
          const cropPaths = Array.from(
            new Set(
              pageItems
                .flatMap((it) => [it.croppedEvidenceLocalPath, it.productThumbLocalPath])
                .filter((p): p is string => Boolean(p))
            )
          );
          historyService.recordExtractedPage({
            documentId,
            fileFingerprint: input.fileFingerprint,
            fileName: input.fileName,
            workspacePath: input.workspacePath,
            leafletId: input.leafletId,
            pageNumber,
            compatibilityProfile: {
              ...CURRENT_HYBRID_COMPATIBILITY_PROFILE,
              pipelineMode: 'hybrid_v3'
            },
            resultJsonPath: path.join(resultsDir, `page_${pageNumber}.v3.json`),
            stagedDraftPath: draftPath,
            cropPaths,
            supermarketId: input.metadata.supermarketId ?? null,
            offerStartDate: input.metadata.offerStartDate ?? null,
            offerEndDate: input.metadata.offerEndDate ?? null,
            locationScope: input.metadata.locationScope ?? null,
            offersCount: pageItems.length,
            quarantinedCount: pageItems.filter((it) => ((it as any).quarantineReasons || []).length > 0).length,
            corrupted: false,
            extractedAt: new Date().toISOString()
          });
        } catch {
          // Non-fatal history index write
        }
      }

      const totalOffersSoFar = Array.from(itemsByPage.values()).reduce((sum, a) => sum + a.length, 0);
      input.onPageProgress?.({
        pageNumber,
        completedPages: checkpoint.completedPages.length,
        totalPages: targetPages.length,
        offersSoFar: totalOffersSoFar,
        costUsdSoFar: Number(checkpoint.totalCostUsd.toFixed(6)),
        activePages: Array.from(activePageClaims).filter((p) => p !== pageNumber).sort((a, b) => a - b),
        message: `Hybrid V3 page ${pageNumber} reconciled (${pageItems.length} offers, cost $${checkpoint.totalCostUsd.toFixed(4)})`
      });

      sharedLiveActivityTraceService.record({
        batchId: effectiveBatchId,
        leafletId: input.leafletId,
        pageNumber,
        category: 'workflow',
        eventType: 'page_reconciled',
        status: 'success',
        durationMs: pageResult.telemetry?.totalLatencyMs,
        message: `Hybrid V3 page ${pageNumber} reconciled (${pageItems.length} offers, cost $${(pageResult.telemetry?.totalEstimatedCostUsd || 0).toFixed(4)})`,
        details: {
          pageNumber,
          offersExtracted: pageItems.length,
          totalOffersSoFar,
          pageCostUsd: pageResult.telemetry?.totalEstimatedCostUsd || 0,
          cumulativeCostUsd: checkpoint.totalCostUsd
        }
      });
    });

    return { outcome: 'ok' };
  };

  let dispatchCursor = 0;
  let cancelledDuringWorkers = false;
  const workerCount = Math.min(Math.max(1, effectiveWorkerConcurrency), Math.max(1, pagesForRun.length));

  const runInitialPageWorker = async (): Promise<void> => {
    while (true) {
      if (input.isCancelled?.()) {
        cancelledDuringWorkers = true;
        return;
      }
      if (fatalStopError || leafletBudgetStopped) {
        return;
      }
      const idx = dispatchCursor++;
      if (idx >= pagesForRun.length) {
        return;
      }
      const pageNumber = pagesForRun[idx];
      if (activePageClaims.has(pageNumber)) {
        continue;
      }
      activePageClaims.add(pageNumber);
      try {
        const pageImagePath = resolvePageImagePath(input.workspacePath, pageNumber);
        const isTargetedRetryForPage =
          Array.isArray(input.onlyPageNumbers) && input.onlyPageNumbers.includes(pageNumber);

        let localOrHistoryDone = false;
        await enqueuePersist(() => {
          const hasDurablePageResult =
            fs.existsSync(path.join(resultsDir, `page_${pageNumber}.v3.json`)) ||
            hasValidatedZeroOfferPageArtifact(resultsDir, checkpointDir, pageNumber);
          const isLocalCompletedPage =
            !input.forceReextract &&
            !isTargetedRetryForPage &&
            checkpoint.completedPages.includes(pageNumber) &&
            hasDurablePageResult &&
            (itemsByPage.has(pageNumber) || hasValidatedZeroOfferPageArtifact(resultsDir, checkpointDir, pageNumber));
          if (isLocalCompletedPage) {
            reusedPageNumbers.push(pageNumber);
            localOrHistoryDone = true;
            return;
          }

          // DUP-01E: Hydrate cross-workspace / renamed-PDF historical page artifacts at $0 API cost
          const historicalRec =
            !input.forceReextract && !isTargetedRetryForPage ? historyLookup.reusableByPage[pageNumber] : undefined;
          if (historicalRec) {
            try {
              const histDraft = JSON.parse(fs.readFileSync(historicalRec.stagedDraftPath, 'utf8')) as StagedLeafletDraft;
              const histPageItems = (histDraft.items || []).filter((it) => (it.pageNumber || 1) === pageNumber);
              const histResult = JSON.parse(fs.readFileSync(historicalRec.resultJsonPath, 'utf8'));
              const isZeroOfferHistorical = DocumentExtractionHistoryService.isValidatedZeroOfferPageResult(histResult);
              if (histResult?.pageResult?.ok && (histPageItems.length > 0 || isZeroOfferHistorical)) {
                writeJsonAtomic(path.join(resultsDir, `page_${pageNumber}.v3.json`), histResult);
                const sameWorkspace = path.resolve(input.workspacePath) === path.resolve(historicalRec.workspacePath);
                const reusedCropsDir = path.join(input.workspacePath, 'crops', `page_${pageNumber}`);
                if (!sameWorkspace && !fs.existsSync(reusedCropsDir)) {
                  fs.mkdirSync(reusedCropsDir, { recursive: true });
                }
                const copyCropIfNeeded = (srcPath?: string | null, itemIdx?: number, suffix?: string): string | null | undefined => {
                  if (!srcPath) return srcPath;
                  if (sameWorkspace || !fs.existsSync(srcPath)) return srcPath;
                  try {
                    const baseName = path.basename(srcPath);
                    const destName = itemIdx !== undefined ? `reused_${itemIdx}_${suffix || ''}_${baseName}` : baseName;
                    const destPath = path.join(reusedCropsDir, destName);
                    if (!fs.existsSync(destPath)) {
                      fs.copyFileSync(srcPath, destPath);
                    }
                    return destPath;
                  } catch {
                    return srcPath;
                  }
                };

                itemsByPage.set(
                  pageNumber,
                  histPageItems.map((it, itIdx) => ({
                    ...it,
                    croppedEvidenceLocalPath: copyCropIfNeeded(it.croppedEvidenceLocalPath, itIdx, 'offer') || it.croppedEvidenceLocalPath || '',
                    productThumbLocalPath: copyCropIfNeeded(it.productThumbLocalPath, itIdx, 'thumb') ?? it.productThumbLocalPath,
                    ...(pageImagePath || (it as any).originalPageImagePath
                      ? { originalPageImagePath: pageImagePath || (it as any).originalPageImagePath }
                      : {}),
                    sourceDocumentId: documentId
                  }))
                );
                pageResults.push({
                  ...histResult.pageResult,
                  telemetry: {
                    ...(histResult.pageResult.telemetry || {}),
                    totalEstimatedCostUsd: 0
                  }
                });
                if (!checkpoint.completedPages.includes(pageNumber)) {
                  checkpoint.completedPages.push(pageNumber);
                  checkpoint.completedPages.sort((a, b) => a - b);
                }
                checkpoint.updatedAt = new Date().toISOString();
                writeJsonAtomic(progressFile, checkpoint);
                persistStagedDraft();
                reusedPageNumbers.push(pageNumber);
                input.onPageProgress?.({
                  pageNumber,
                  completedPages: checkpoint.completedPages.length,
                  totalPages: targetPages.length,
                  offersSoFar: Array.from(itemsByPage.values()).reduce((sum, a) => sum + a.length, 0),
                  costUsdSoFar: Number(checkpoint.totalCostUsd.toFixed(6)),
                  activePages: Array.from(activePageClaims).filter((p) => p !== pageNumber).sort((a, b) => a - b),
                  message: `Reused validated historical extraction for page ${pageNumber} ($0.00 cost)`
                });
                const cacheEntry = buildLedgerEntryFromProviderCall({
                  requestId: `${effectiveBatchId}:${input.leafletId}:p${pageNumber}:hist_cache:${effectiveSessionRunId}`,
                  batchId: effectiveBatchId,
                  runId: effectiveSessionRunId,
                  leafletId: input.leafletId,
                  pageNumber,
                  sourceAnchor: `page:${pageNumber}`,
                  stageCategory: 'b1_full_page',
                  requestPurpose: 'b1_historical_cache_reuse',
                  modelId: 'gemini-3.8-flash',
                  apiProvider: 'cache',
                  requestedTier: 'flex',
                  startedAt: new Date().toISOString(),
                  completedAt: new Date().toISOString(),
                  durationMs: 0,
                  outcome: 'cache_hit',
                  cacheHit: true,
                  usageReported: true
                });
                collectedLedgerEntries.push(cacheEntry);
                input.onLedgerEntry?.(cacheEntry);
                sharedLiveActivityTraceService.record({
                  batchId: effectiveBatchId,
                  leafletId: input.leafletId,
                  pageNumber,
                  category: 'cache',
                  eventType: 'cache_hit',
                  status: 'success',
                  durationMs: 0,
                  message: `Reused validated historical extraction for page ${pageNumber} ($0.00 cost)`,
                  details: {
                    pageNumber,
                    documentId,
                    offersCount: histPageItems.length,
                    reusedFromWorkspace: historicalRec.workspacePath
                  }
                });
                localOrHistoryDone = true;
              }
            } catch {
              // Fall through cleanly to normal extraction if historical payload cannot be hydrated
            }
          }
        });

        if (localOrHistoryDone) continue;

        let stepRes = await runSinglePageAttempt(pageNumber, 'initial');
        if (stepRes.outcome === 'cancelled') {
          cancelledDuringWorkers = true;
          return;
        }
        if (stepRes.outcome === 'fatal_stop') {
          fatalStopError = stepRes.failInfo?.message || 'FINANCIAL_INTEGRITY_HOLD';
          return;
        }

        let immAttempt = 0;
        while (stepRes.outcome === 'retryable_fail' && immAttempt < maxImmediateRetries && !input.isCancelled?.()) {
          const waitMs = computeBackoffWithJitterMs(immAttempt, stepRes.failInfo?.retryAfterMs);
          if (waitMs > 0) await sleep(waitMs);
          immAttempt++;
          stepRes = await runSinglePageAttempt(pageNumber, 'immediate_retry');
          if (stepRes.outcome === 'cancelled') {
            cancelledDuringWorkers = true;
            return;
          }
          if (stepRes.outcome === 'fatal_stop') {
            fatalStopError = stepRes.failInfo?.message || 'FINANCIAL_INTEGRITY_HOLD';
            return;
          }
        }

        if (stepRes.outcome === 'retryable_fail') {
          deferredRecoveryQueue.push(pageNumber);
        } else if (stepRes.outcome === 'non_retryable_fail' && stepRes.failInfo?.category === 'budget_exhausted') {
          // Concurrent in-flight reservations can transiently saturate the per-leaflet cap even though
          // little has actually been spent. If other pages are still in flight, defer this page to the
          // sequential recovery rounds (run after reservations settle) instead of stopping the leaflet.
          // Genuine exhaustion fails again there and remains a recorded failed page.
          if (activePageClaims.size > 1) {
            deferredRecoveryQueue.push(pageNumber);
          } else {
            leafletBudgetStopped = true;
            return;
          }
        }
      } finally {
        activePageClaims.delete(pageNumber);
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runInitialPageWorker()));

  if (cancelledDuringWorkers || input.isCancelled?.()) {
    const offersSoFar = persistStagedDraft();
    return {
      ok: false,
      cancelled: true,
      error: 'Cancelled by operator.',
      pagesProcessed: checkpoint.completedPages.length,
      completedPageNumbers: [...checkpoint.completedPages],
      reusedPageNumbers,
      offersCount: offersSoFar,
      estimatedCostUsd: Number(checkpoint.totalCostUsd.toFixed(6)),
      pageResults,
      safetyViolationsCount
    };
  }

  deferredRecoveryQueue.sort((a, b) => a - b);

  // Up to 2 automatic deferred recovery rounds at concurrency=1 for remaining retryable failed pages
  if (!fatalStopError && !input.isCancelled?.()) {
    let remainingDeferred = [...deferredRecoveryQueue];
    for (let round = 1; round <= maxDeferredRecoveryRounds && remainingDeferred.length > 0; round++) {
      const roundTag = round === 1 ? 'deferred_round_1' : 'deferred_round_2';
      const nextRemaining: number[] = [];
      for (const failedPageNum of remainingDeferred) {
        if (input.isCancelled?.()) break;
        const roundWaitMs = computeBackoffWithJitterMs(round, null);
        if (roundWaitMs > 0) await sleep(roundWaitMs);
        const recRes = await runSinglePageAttempt(failedPageNum, roundTag);
        if (recRes.outcome === 'fatal_stop') {
          fatalStopError = recRes.failInfo?.message || 'FINANCIAL_INTEGRITY_HOLD';
          break;
        }
        if (recRes.outcome === 'retryable_fail') {
          nextRemaining.push(failedPageNum);
        }
      }
      remainingDeferred = nextRemaining;
      if (fatalStopError || input.isCancelled?.()) break;
    }

    if (checkpoint.failedPages) {
      for (const pNumStr of Object.keys(checkpoint.failedPages)) {
        const pNum = Number(pNumStr);
        if (checkpoint.failedPages[pNum]) {
          checkpoint.failedPages[pNum].recoveryExhausted = true;
        }
      }
      writeJsonAtomic(progressFile, checkpoint);
    }
  }

  if (fatalStopError) {
    const offersSoFar = persistStagedDraft();
    return {
      ok: false,
      cancelled: false,
      error: fatalStopError,
      pagesProcessed: checkpoint.completedPages.length,
      completedPageNumbers: [...checkpoint.completedPages],
      failedPageNumbers: Object.keys(checkpoint.failedPages || {})
        .map(Number)
        .filter((n) => Number.isFinite(n) && !checkpoint.completedPages.includes(n))
        .sort((a, b) => a - b),
      failedPageDetails: Object.entries(checkpoint.failedPages || {})
        .map(([pKey, info]) => ({
          pageNumber: Number(pKey),
          error: info.lastError,
          category: info.category,
          attempts: info.attempts
        }))
        .filter((x) => Number.isFinite(x.pageNumber) && !checkpoint.completedPages.includes(x.pageNumber))
        .sort((a, b) => a.pageNumber - b.pageNumber),
      offersCount: offersSoFar,
      estimatedCostUsd: Number(checkpoint.totalCostUsd.toFixed(6)),
      pageResults,
      safetyViolationsCount
    };
  }

  // Write consolidated staged-draft.json preserving full page ordering
  const totalPersistedOffers = persistStagedDraft();

  const failedEntries = Object.entries(checkpoint.failedPages || {})
    .map(([pKey, info]) => ({
      pageNumber: Number(pKey),
      error: info.lastError,
      category: info.category,
      attempts: info.attempts
    }))
    .filter((x) => Number.isFinite(x.pageNumber) && targetPages.includes(x.pageNumber))
    .sort((a, b) => a.pageNumber - b.pageNumber);
  const failedPageNumbers = failedEntries.map((f) => f.pageNumber);
  const hasFailures = failedEntries.length > 0;
  const anyCapFailed = failedEntries.some((f) => f.category === 'capacity_unavailable');
  const anyDeadlineFailed = failedEntries.some((f) => f.category === 'deadline_exceeded');
  const partialSuccess = hasFailures && checkpoint.completedPages.length > 0;

  return {
    ok: !hasFailures,
    partialSuccess,
    ...(anyCapFailed ? { capacityUnavailable: true } : {}),
    ...(anyDeadlineFailed ? { recoverableTimeout: true } : {}),
    ...(hasFailures
      ? {
          error:
            failedEntries.length === 1
              ? failedEntries[0].error
              : `Failed pages [${failedPageNumbers.join(', ')}]: ${failedEntries.map((f) => `p${f.pageNumber}: ${f.error}`).join(' | ')}`
        }
      : {}),
    cancelled: false,
    pagesProcessed: checkpoint.completedPages.length,
    completedPageNumbers: [...checkpoint.completedPages],
    ...(hasFailures ? { failedPageNumbers, failedPageDetails: failedEntries } : {}),
    reusedPageNumbers,
    offersCount: totalPersistedOffers,
    estimatedCostUsd: Number(checkpoint.totalCostUsd.toFixed(6)),
    pageResults,
    ledgerEntries: collectedLedgerEntries,
    safetyViolationsCount
  };
}

/**
 * Re-applies updated deterministic V3 compound card decomposition to already-extracted staged items
 * using cached `hybrid_v3_results/page_*.v3.json` artifacts ($0.00 AI cost, preserves operator edits).
 */
export function redecomposeV3StagedItemsFromPageResults(params: {
  items: StagedOfferItem[];
  resultsDir: string;
  supermarketId: string | null;
}): { items: StagedOfferItem[]; decomposedParentsCount: number; createdChildrenCount: number } {
  const { items, resultsDir, supermarketId } = params;
  if (!Array.isArray(items) || items.length === 0 || !resultsDir || !fs.existsSync(resultsDir)) {
    return { items, decomposedParentsCount: 0, createdChildrenCount: 0 };
  }

  const existingParentIdsWithChildren = new Set<string>();
  for (const it of items) {
    const anyIt = it as any;
    const pId = anyIt.parentSourceOfferId || null;
    if (pId && anyIt.decomposedChildIndex && pId !== (it.sourceOfferId || it.id)) {
      existingParentIdsWithChildren.add(String(pId));
    }
  }

  const pageJsonCache = new Map<number, HybridPageRunResult | null>();
  const loadPageResult = (pageNumber: number): HybridPageRunResult | null => {
    if (pageJsonCache.has(pageNumber)) return pageJsonCache.get(pageNumber) ?? null;
    const pPath = path.join(resultsDir, `page_${pageNumber}.v3.json`);
    if (!fs.existsSync(pPath)) {
      pageJsonCache.set(pageNumber, null);
      return null;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(pPath, 'utf8')) as any;
      const unwrapped = (parsed?.pageResult ?? parsed) as HybridPageRunResult;
      pageJsonCache.set(pageNumber, unwrapped);
      return unwrapped;
    } catch {
      pageJsonCache.set(pageNumber, null);
      return null;
    }
  };

  const nextItems: StagedOfferItem[] = [];
  let decomposedParentsCount = 0;
  let createdChildrenCount = 0;

  for (const item of items) {
    const anyItem = item as any;
    const srcId = String(item.sourceOfferId || item.id || '');
    const isEligibleUnsplitParent =
      !item.isOperatorModified &&
      !anyItem.operatorEdited &&
      !anyItem.decomposedChildIndex &&
      !existingParentIdsWithChildren.has(srcId) &&
      (anyItem.v3RetentionMode === 'unsplit_non_catalog_candidate' ||
        anyItem.v3RetentionMode === 'quarantined_do_not_publish' ||
        (item.priceAfter == null && (item as any).promoPrice == null));

    if (!isEligibleUnsplitParent) {
      nextItems.push(item);
      continue;
    }

    const pageNumber = Number(item.pageNumber || 1);
    const pageResult = loadPageResult(pageNumber);
    const reconciled =
      pageResult?.reconciledCards?.find(
        (c) => c.sourceOfferId === srcId || srcId.endsWith(`_${c.sourceOfferId}`)
      ) ?? null;
    if (!reconciled || !reconciled.reconciledCard) {
      nextItems.push(item);
      continue;
    }

    const nextDecomp = decomposeV3OfferCard(reconciled.reconciledCard);
    if (
      !nextDecomp.decomposed ||
      nextDecomp.children.length < 2 ||
      nextDecomp.parent_offer_retention_mode === 'quarantined_do_not_publish'
    ) {
      nextItems.push(item);
      continue;
    }

    const card = nextDecomp.normalized_card;
    const conflictCodes = Array.from(
      new Set([
        ...(nextDecomp.conflict_codes || []),
        ...(((card as any).quality?.reason_codes as string[] | undefined) || [])
      ])
    );
    const matchingAdapted = adaptV3DecompositionToOfflineMatching(nextDecomp, {
      enforceNonExpiredForPublication: false,
      publicationReferenceDateIso: null
    });
    if (
      matchingAdapted.matchableChildren.length < 2 ||
      reconciled.overallStatus === 'held_unverified_p0_budget_or_failure'
    ) {
      nextItems.push(item);
      continue;
    }

    const offerSquarePath = item.croppedEvidenceLocalPath || '';
    const rawThumbPath = item.productThumbLocalPath || null;
    const pageImagePath = anyItem.originalPageImagePath || '';
    const cardBboxNorm = anyItem.sourceBboxNorm ?? (card.source_card as any).union_bbox_norm ?? null;
    const childrenCount = matchingAdapted.matchableChildren.length;
    const rawParentStatus = String(reconciled.overallStatus || '');

    matchingAdapted.matchableChildren.forEach((child, idx) => {
      const off = child.offerInput;
      const imgGuard = canAttachProductImageToCatalogSku({
        assortmentStatus: childrenCount > 1 ? 'multiple_variants' : card.assortment.status,
        conflictCodes,
        decomposedChildrenCount: childrenCount,
        hasSeparateChildProductBox: false,
        hasValidProductGraphicBox: Boolean(rawThumbPath)
      });
      const childSingleDay = annotateSingleDayOfferException({
        promoNotes: off.promoNotes,
        card,
        conflictCodes
      });
      const childAnchor = computeOfferAnchorSignature({
        sourcePage: pageNumber,
        supermarketId,
        titleEn: off.titleEn,
        titleAr: off.titleAr,
        brand: off.brand,
        promoPrice: off.promoPrice,
        originalPrice: off.originalPrice,
        sizeOrWeight: off.sizeOrWeight,
        bboxNorm: cardBboxNorm,
        fallbackRawId: off.sourceOfferId
      });

      nextItems.push(
        createExtendedStagedItem({
          itemId: off.sourceOfferId,
          sourceOfferId: off.sourceOfferId,
          parentSourceOfferId: reconciled.sourceOfferId,
          sourceDocumentId: anyItem.sourceDocumentId ?? null,
          sourceOfferAnchor: childAnchor,
          sourceBboxNorm: cardBboxNorm,
          pageNumber,
          titleEn: off.titleEn || null,
          titleAr: off.titleAr || null,
          brand: off.brand || null,
          brandAr: off.brandAr || null,
          brandEn: off.brandEn || null,
          variantOrFlavor: off.variantOrFlavor || null,
          sizeOrWeight: off.sizeOrWeight || null,
          priceBefore: off.originalPrice,
          priceAfter: off.promoPrice,
          promoNotes: childSingleDay.promoNotes,
          innerPackCount: off.inner_pack_count,
          eachSizeValue: off.each_size_value,
          eachSizeUnit: off.each_size_unit,
          totalContentValue: off.total_content_value,
          totalContentUnit: off.total_content_unit,
          freeUnitsText: off.free_units_text,
          customerLimit: off.customer_limit,
          promoConditionQty: off.promo_condition_quantity ?? null,
          promotionMechanic: off.promotion_mechanic ?? null,
          quantitySemantics: off.quantity_semantics ?? null,
          saleUnitType: off.sale_unit_type,
          assortmentStatus: 'single_sku',
          category: card.non_grocery_specs.domain,
          confidence: card.extraction_confidence,
          offerCardCropPath: offerSquarePath,
          productThumbCropPath: rawThumbPath,
          originalPageImagePath: pageImagePath,
          imageSubjectScope: imgGuard.imageSubjectScope,
          canUseProductThumbForCatalogSku: imgGuard.canUseForCatalogSku && !rawParentStatus.includes('quarantined'),
          conflictCodes: childSingleDay.conflictCodes,
          quarantineReasons: [],
          v3RetentionMode: nextDecomp.parent_offer_retention_mode,
          v3CropStatus: reconciled.cropStatus,
          decomposedChildIndex: idx + 1,
          decomposedChildrenCount: childrenCount,
          reconciled: {
            ...reconciled,
            decomposition: nextDecomp
          }
        })
      );
    });

    decomposedParentsCount++;
    createdChildrenCount += childrenCount;
  }

  return {
    items: nextItems,
    decomposedParentsCount,
    createdChildrenCount
  };
}
