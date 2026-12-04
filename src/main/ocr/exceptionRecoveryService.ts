import fs from 'fs';
import path from 'path';
import { GoogleGenAI, ServiceTier, ThinkingLevel } from '@google/genai';
import { getGeminiApiKey, getVertexAiClient } from './geminiClient';
import {
  sharedGeminiCostLedgerService,
  estimateConservativeGeminiRequestCostUsd,
  buildLedgerEntryFromProviderCall
} from './geminiCostLedgerService';
import { recordApiTraceFromLedgerEntry } from '../trace/liveActivityTraceService';
import { globalGeminiApiQueue } from './globalGeminiApiQueue';
import { calculateGeminiCost } from '../../shared/utils/geminiPricingAndCostEstimator';
import { summarizeBatchReviewTriage } from '../../shared/utils/reviewTriageClassifier';
import { revalidateOfferItem } from '../../shared/utils/offerRevalidation';
import {
  applyAuthoritativeOfferNormalization,
  clearResolvedQuantityConflictCodes,
  hasExplicitTotalBoxWeightEvidence,
  isDecomposedChildOffer
} from '../../shared/utils/sharedOfferNormalization';
import type { UnifiedBatchOffer } from '../../shared/types/batchExtraction';
import type { MatchingRunManifest } from '../../shared/types/catalogMatching';

export interface OfferAuditTrailEntry {
  field: string;
  previousValue: any;
  newValue: any;
  reason: string;
  timestamp: string;
}

export interface DeterministicRepairResult {
  resolved: boolean;
  repairedOffer: any;
  auditTrail: OfferAuditTrailEntry[];
  rulesApplied: string[];
}

export interface HydrogenHighRecoveryResult {
  resolved: boolean;
  repairedOffer: any;
  auditTrail: OfferAuditTrailEntry[];
  tokens?: {
    promptTokens: number;
    candidatesTokens: number;
    thoughtsTokens: number;
    totalTokens: number;
  };
  costUsd?: number;
  providerUsed?: 'gemini_developer' | 'vertex_ai';
  modelUsed?: string;
  durationMs?: number;
  startedAt?: string;
  completedAt?: string;
  finishReason?: string | null;
  actualTier?: string | null;
  rawUsageMetadata?: Record<string, any> | null;
  evidence?: Record<string, any>;
  recordedAttemptRequestIds?: string[];
  error?: string;
  budgetPrevented?: boolean;
  circuitBroken?: boolean;
}

/**
 * Deterministically validates and repairs retail offers before escalating to AI recovery.
 * Rules:
 * 1. Inner-pack count vs total box weight (e.g. Hide&Seek 6x540g -> 1 box, 6 inner packs, total 540g, 90g each).
 * 2. Multipack arithmetic & promo badge alignment (EACH vs multipack count).
 * 3. Bilingual quantity & title discrepancies.
 * 4. Assortment & variant classification (e.g. Chocolate / Vanilla).
 * 5. Non-grocery eligibility (household, electronics, toys, apparel eligible for publication without grocery weight).
 */
export function deterministicOfferRepair(offer: any): DeterministicRepairResult {
  const normRes = applyAuthoritativeOfferNormalization(offer);
  const cloned = JSON.parse(JSON.stringify(normRes.normalizedOffer));
  const auditTrail: OfferAuditTrailEntry[] = [];
  const rulesApplied: string[] = [...normRes.rulesApplied];

  // Respect independently verified operator corrections across all recovery paths.
  // Only intervene if an older pending/conflicting baseline still carries contradictory un-repaired pack math.
  const v3EvidenceConflicts: string[] = Array.isArray(cloned.canonical?.reconciled_v3?.evidence_conflicts)
    ? cloned.canonical.reconciled_v3.evidence_conflicts.map(String)
    : [];
  const hasPendingPackContradiction =
    cloned.status === 'pending' &&
    v3EvidenceConflicts.includes('PROMO_QTY_VS_MFG_PACK_CONFLICT') &&
    typeof cloned.each_size_value === 'number' &&
    typeof cloned.total_content_value === 'number' &&
    cloned.total_content_value > cloned.each_size_value;
  if ((cloned.isOperatorModified || cloned.operatorEdited) && !hasPendingPackContradiction) {
    return {
      resolved: cloned.status === 'ready',
      repairedOffer: cloned,
      auditTrail: [],
      rulesApplied: []
    };
  }

  const now = new Date().toISOString();
  for (const m of normRes.mutations) {
    auditTrail.push({
      field: m.field,
      previousValue: m.previousValue,
      newValue: m.newValue,
      reason: m.reason,
      timestamp: now
    });
  }
  function recordChange(field: string, previousValue: any, newValue: any, reason: string) {
    if (JSON.stringify(previousValue) !== JSON.stringify(newValue)) {
      auditTrail.push({
        field,
        previousValue,
        newValue,
        reason,
        timestamp: now
      });
    }
  }

  const isDecomposedChild = isDecomposedChildOffer(cloned);
  const category = cloned.category || cloned.canonical?.product?.item_domain || 'unknown';
  const titleEn = cloned.titleEn || (!isDecomposedChild ? cloned.canonical?.product?.product_name_en : '') || '';
  const titleAr = cloned.titleAr || (!isDecomposedChild ? cloned.canonical?.product?.product_name_ar : '') || '';
  const sizeOrWeight = cloned.sizeOrWeight || (!isDecomposedChild ? cloned.originalOcr?.sizeOrWeight : '') || '';
  const promoNotes = cloned.promoNotes || '';
  const rawTextObj = isDecomposedChild ? {} : (cloned.canonical?.reconciled_v3?.source_card?.raw_text || {});
  const promoBadge = rawTextObj.promo_badge_text || '';
  const rawTitleEn = rawTextObj.title_en || '';
  const rawTitleAr = rawTextObj.title_ar || '';
  const rawSizeText = isDecomposedChild ? String(cloned.sizeOrWeight || '') : (rawTextObj.size_text || '');
  const rawBadge = rawTextObj.promo_badge_text || '';
  const combinedText = `${titleEn} ${titleAr} ${rawTitleEn} ${rawTitleAr} ${rawSizeText} ${sizeOrWeight} ${promoNotes} ${promoBadge} ${rawBadge}`;

  // --------------------------------------------------------------------------
  // Rule 1: Non-Grocery Scope Eligibility
  // --------------------------------------------------------------------------
  const isNonGroceryDomain =
    ['household', 'personal_care', 'other_non_grocery', 'electronics', 'appliance', 'clothing', 'toys', 'beauty', 'textiles_home'].includes(category) ||
    /doll|cricket|r\/c|stunt|car|microphone|cash register|track set|fishing game|toy|fryer|microwave|blender|oven|washer|refrigerator|scale|kettle|iron/i.test(titleEn);

  if (isNonGroceryDomain) {
    const prevDomain = cloned.category;
    const preserveConsumableDomain = prevDomain === 'household' || prevDomain === 'personal_care';
    if (!preserveConsumableDomain && (prevDomain === 'grocery' || !prevDomain)) {
      cloned.category = 'other_non_grocery';
      recordChange('category', prevDomain, 'other_non_grocery', 'classified_as_non_grocery_merchandise');
    }
    if (cloned.canonical?.product) {
      cloned.canonical.product.item_domain = cloned.category;
    }

    // Clear grocery-only quarantine reasons
    const qReasons: string[] = cloned.quarantineReasons || cloned.canonical?.publication_assessment_v3?.quarantineReasons || [];
    const filteredQReasons = qReasons.filter((r: string) => r !== 'NON_GROCERY_OUT_OF_DEFAULT_CONSUMER_SCOPE');
    if (filteredQReasons.length !== qReasons.length) {
      recordChange('quarantineReasons', qReasons, filteredQReasons, 'removed_grocery_only_scope_quarantine');
      cloned.quarantineReasons = filteredQReasons;
      if (cloned.canonical?.publication_assessment_v3) {
        cloned.canonical.publication_assessment_v3.quarantineReasons = filteredQReasons;
      }
    }

    // Non-grocery items do not require comparison unit price
    if (cloned.canonical?.publication_assessment_v3) {
      cloned.canonical.publication_assessment_v3.isEligibleForNonCatalogPublication = true;
      cloned.canonical.publication_assessment_v3.isSafeForNonCatalogPublication = true;
      cloned.canonical.publication_assessment_v3.itemDomain = cloned.category;
    }

    rulesApplied.push('non_grocery_eligibility_unblocked');
  }

  // --------------------------------------------------------------------------
  // Rule 2: Inner-Pack Count vs Total Box Weight (Structural Printed Evidence Only)
  // Never infer total-box division from brand names alone; never divide standard NxM multipacks.
  // --------------------------------------------------------------------------
  const multipackMatch = sizeOrWeight.match(/^(\d+)\s*[x×]\s*(\d+(?:\.\d+)?)\s*(g|gm|gms|gram|grams|kg|ml|l|ltr|جم|جرام|كجم|مل|لتر)$/i);
  const titleOnlyText = `${titleEn} ${titleAr} ${rawTitleEn} ${rawTitleAr}`.trim();
  const titleSizeMatch = titleOnlyText.match(/\b(\d+(?:\.\d+)?)\s*(gm|gms|g|gram|grams|جرام|جم|غ|كجم|kg|ml|l|ltr|لتر)\b/i);
  const v3Qty = isDecomposedChild ? null : cloned.canonical?.reconciled_v3?.quantity_and_promo;

  if (!isDecomposedChild && multipackMatch && titleSizeMatch) {
    const packCount = parseInt(multipackMatch[1], 10);
    const multiWeight = parseFloat(multipackMatch[2]);
    const multiUnitRaw = multipackMatch[3].toLowerCase();
    const multiUnit = /^(gm|gms|g|gram|grams|جم|جرام|غ)$/i.test(multiUnitRaw) ? 'g' : multiUnitRaw;

    const titleWeight = parseFloat(titleSizeMatch[1]);
    const titleUnitRaw = titleSizeMatch[2].toLowerCase();
    const titleUnit = /^(gm|gms|g|gram|grams|جم|جرام|غ)$/i.test(titleUnitRaw) ? 'g' : titleUnitRaw;

    if (packCount > 1 && multiWeight === titleWeight && multiUnit === titleUnit) {
      const titleHasMultipackNotation = /\b\d+\s*[x×]\s*\d+(?:\.\d+)?/i.test(titleOnlyText);
      const rawHasExplicitPerUnitEvidence =
        /\b\d+\s*[x×]\s*\d+/i.test(rawSizeText) ||
        /\d+\s*\+\s*\d+\s*free/i.test(rawSizeText) ||
        (v3Qty &&
          Number(v3Qty.each_size_value) === multiWeight &&
          Number(v3Qty.manufacturer_pack_count) === packCount &&
          !v3EvidenceConflicts.includes('PROMO_QTY_VS_MFG_PACK_CONFLICT'));
      const explicitTotalNetBoxMarker = hasExplicitTotalBoxWeightEvidence({
        titleOnlyText,
        rawSizeText,
        rawBadgeText: rawBadge,
        multiWeight,
        packCount,
        titleHasMultipackNotation,
        rawHasExplicitPerUnitEvidence,
        evidenceConflicts: [...(cloned.conflictCodes || []), ...v3EvidenceConflicts],
        retailerCheckoutMultibuyQty: v3Qty?.retailer_checkout_multibuy_qty ?? cloned.promo_condition_quantity ?? null
      });

      let totalBoxContent: number;
      const innerPackCount = packCount;
      let eachInnerPackWeight: number;

      if (explicitTotalNetBoxMarker) {
        // Verified structural total net box weight (e.g. single box printed 540g containing 6 inner packs of 90g)
        totalBoxContent = titleWeight;
        eachInnerPackWeight = Number((totalBoxContent / innerPackCount).toFixed(2));
      } else {
        // Standard retail multipack: N x M (e.g. 10x1100g, 24x200ml, 8x135g, 12x34g)
        eachInnerPackWeight = multiWeight;
        totalBoxContent = Number((packCount * multiWeight).toFixed(2));
      }

      recordChange('total_content_value', cloned.total_content_value, totalBoxContent, 'derived_multipack_total_content');
      recordChange('total_content_unit', cloned.total_content_unit, titleUnit, 'derived_multipack_total_unit');
      recordChange('inner_pack_count', cloned.inner_pack_count, innerPackCount, 'derived_inner_pack_count');
      recordChange('each_size_value', cloned.each_size_value, eachInnerPackWeight, 'derived_each_inner_pack_weight');
      recordChange('each_size_unit', cloned.each_size_unit, titleUnit, 'derived_each_inner_pack_unit');
      recordChange('sale_unit_type', cloned.sale_unit_type, 'box', 'retail_sale_basis_box');

      cloned.total_content_value = totalBoxContent;
      cloned.total_content_unit = titleUnit;
      cloned.inner_pack_count = innerPackCount;
      cloned.each_size_value = eachInnerPackWeight;
      cloned.each_size_unit = titleUnit;
      cloned.sale_unit_type = 'box';

      // Update canonical reconciled_v3 structure if present
      if (cloned.canonical?.reconciled_v3) {
        const qp = cloned.canonical.reconciled_v3.quantity_and_promo || {};
        qp.each_size_value = eachInnerPackWeight;
        qp.each_size_unit = titleUnit;
        qp.manufacturer_pack_count = innerPackCount;
        qp.sale_basis = 'sealed_multipack';
        cloned.canonical.reconciled_v3.quantity_and_promo = qp;

        // Clear ONLY PROMO_QTY_VS_MFG_PACK_CONFLICT (preserve unrelated factual conflicts)
        const conflicts = cloned.canonical.reconciled_v3.evidence_conflicts || [];
        cloned.canonical.reconciled_v3.evidence_conflicts = conflicts.filter(
          (c: string) => c !== 'PROMO_QTY_VS_MFG_PACK_CONFLICT'
        );
      }

      // Clear quarantine and blocking reasons strictly for pack conflict (keep unrelated factual conflicts)
      const qReasons = cloned.quarantineReasons || cloned.canonical?.publication_assessment_v3?.quarantineReasons || [];
      const otherConflictSources = [
        ...(cloned.conflictCodes || []),
        ...(cloned.canonical?.reconciled_v3?.evidence_conflicts || [])
      ];
      const updatedQ = clearResolvedQuantityConflictCodes(
        qReasons,
        ['PROMO_QTY_VS_MFG_PACK_CONFLICT'],
        otherConflictSources
      );
      cloned.quarantineReasons = updatedQ;
      if (Array.isArray(cloned.blockingErrors)) {
        cloned.blockingErrors = cloned.blockingErrors.filter(
          (r: string) => r !== 'PROMO_QTY_VS_MFG_PACK_CONFLICT'
        );
      }
      if (cloned.canonical?.publication_assessment_v3) {
        cloned.canonical.publication_assessment_v3.quarantineReasons = updatedQ;
      }

      rulesApplied.push('inner_pack_vs_total_box_weight_corrected');
    }
  }

  // --------------------------------------------------------------------------
  // Rule 3: Varieties & Assortments Resolution
  // If title lists multiple explicit flavors/variants (e.g. Chocolate / Vanilla)
  // --------------------------------------------------------------------------
  if (/\b(?:chocolate|vanilla|strawberry|mint|orange|lemon|شوكولاتة|فانيلا|فراولة)\s*(?:\/|or|أو)\s*(?:chocolate|vanilla|strawberry|mint|orange|lemon|شوكولاتة|فانيلا|فراولة)/i.test(combinedText)) {
    const rawVariants: string[] = [];
    if (/chocolate|شوكولاتة/i.test(combinedText)) rawVariants.push('Chocolate');
    if (/vanilla|فانيلا/i.test(combinedText)) rawVariants.push('Vanilla');
    if (/strawberry|فراولة/i.test(combinedText)) rawVariants.push('Strawberry');

    recordChange('assortment_status', cloned.assortment_status, 'explicit_assortment', 'explicit_bilingual_flavor_variants');
    cloned.assortment_status = 'explicit_assortment';
    cloned.variants = rawVariants;

    if (cloned.canonical?.reconciled_v3) {
      // Clear INCOMPLETE_VISIBLE_ASSORTMENT
      const conflicts = cloned.canonical.reconciled_v3.evidence_conflicts || [];
      cloned.canonical.reconciled_v3.evidence_conflicts = conflicts.filter(
        (c: string) => c !== 'INCOMPLETE_VISIBLE_ASSORTMENT'
      );
    }
    rulesApplied.push('assortment_variants_reconciled');
  }

  // --------------------------------------------------------------------------
  // Rule 4: Shared Promotional Card Captions (EACH / للحبة)
  // Clarify that SAR 12.99 is per retail box / per unit
  // --------------------------------------------------------------------------
  if (/each|للحبة|لكل حبة/i.test(promoBadge)) {
    if (cloned.canonical?.reconciled_v3?.quantity_and_promo) {
      cloned.canonical.reconciled_v3.quantity_and_promo.customer_limit_pcs = null; // Do not confuse EACH with customer limit
    }
    rulesApplied.push('shared_promo_caption_aligned');
  }

  // Recompute active validation state & retire stale warnings once repaired (preserving genuine conflicts)
  const postPassReval = revalidateOfferItem({
    item: {
      ...cloned,
      priceAfter: cloned.priceAfter ?? cloned.promoPrice,
      priceBefore: cloned.priceBefore ?? cloned.originalPrice
    }
  });
  if (postPassReval.isValid) {
    cloned.blockingErrors = [];
    cloned.quarantineReasons = [];
    cloned.conflictCodes = (postPassReval.conflictCodes || []).filter(
      (c: string) => c !== 'MISSING_CRITICAL_IDENTITY_ATTRIBUTES'
    );
    cloned.warnings = (Array.isArray(cloned.warnings) ? cloned.warnings : []).filter(
      (w: string) =>
        !/^(?:MISSING_CRITICAL_IDENTITY_ATTRIBUTES|PROMO_QTY_VS_MFG_PACK_CONFLICT|FACT_OR_PROMO_CONFLICT|V3_PARENT_OFFER_QUARANTINED)$/i.test(
          String(w)
        )
    );
    if (postPassReval.v3RetentionMode) {
      cloned.v3RetentionMode = postPassReval.v3RetentionMode;
    }
  } else {
    cloned.blockingErrors = postPassReval.blockingErrors;
    cloned.quarantineReasons = postPassReval.quarantineReasons;
    cloned.conflictCodes = postPassReval.conflictCodes;
    cloned.warnings = (Array.isArray(cloned.warnings) ? cloned.warnings : []).filter(
      (w: string) => String(w) !== 'MISSING_CRITICAL_IDENTITY_ATTRIBUTES'
    );
  }

  // Final Evaluation: Can this offer be approved as READY?
  const remainingConflicts = [
    ...(cloned.canonical?.reconciled_v3?.evidence_conflicts || []),
    ...(cloned.conflictCodes || [])
  ];
  const remainingQuarantine = cloned.quarantineReasons || cloned.canonical?.publication_assessment_v3?.quarantineReasons || [];
  const hasCriticalConflict = remainingConflicts.some((c: string) =>
    [
      'PRICE_ROLE_AMBIGUOUS',
      'INVALID_OR_MISSING_OFFER_PRICE',
      'EN_AR_WEIGHT_VOLUME_CONFLICT',
      'EN_AR_PACK_COUNT_CONFLICT',
      'TEXT_VS_IMAGE_CONFLICT',
      'INCOMPLETE_VISIBLE_ASSORTMENT',
      'CROSS_SKU_GIFT_AMBIGUITY'
    ].includes(String(c))
  );
  const priceValid = typeof cloned.priceAfter === 'number' && cloned.priceAfter > 0;

  const resolved = postPassReval.isValid && !hasCriticalConflict && priceValid && remainingQuarantine.length === 0;

  if (resolved) {
    recordChange('status', cloned.status, 'ready', 'deterministic_repair_complete');
    cloned.status = 'ready';
    cloned.v3RetentionMode = 'reconciled_single_sku';
    cloned.conflictCodes = (cloned.conflictCodes || []).filter(
      (c: string) => c !== 'PROMO_QTY_VS_MFG_PACK_CONFLICT' && c !== 'FACT_OR_PROMO_CONFLICT'
    );
    const postRepairReval = revalidateOfferItem({
      item: cloned,
      confirmConflictResolution: false
    });
    cloned.blockingErrors = postRepairReval.blockingErrors;
    cloned.quarantineReasons = postRepairReval.quarantineReasons;
    if (cloned.canonical?.reconciled_v3) {
      cloned.canonical.reconciled_v3.retention_mode = 'reconciled_single_sku';
      cloned.canonical.reconciled_v3.evidence_conflicts = (cloned.canonical.reconciled_v3.evidence_conflicts || []).filter(
        (c: string) => c !== 'PROMO_QTY_VS_MFG_PACK_CONFLICT' && c !== 'FACT_OR_PROMO_CONFLICT'
      );
    }
    if (cloned.canonical?.publication_assessment_v3) {
      cloned.canonical.publication_assessment_v3.outcome = 'ready';
      cloned.canonical.publication_assessment_v3.isEligibleForNonCatalogPublication = true;
      cloned.canonical.publication_assessment_v3.isSafeForNonCatalogPublication = true;
    }
  }

  // Preserve existing audit trail and append new entries
  if (!cloned.auditTrail) cloned.auditTrail = [];
  cloned.auditTrail.push(...auditTrail);

  return {
    resolved,
    repairedOffer: cloned,
    auditTrail,
    rulesApplied
  };
}

export interface HydrogenHighRecoveryOptions {
  /**
   * Explicit operator authorization to use Vertex AI Standard PayGo fallback
   * (e.g. Gemini 4 Neon HIGH or Argon HIGH) when Developer API Hydrogen Flex fails.
   * NOTE: Vertex AI Flex PayGo does NOT support Neon/Argon; only Vertex Standard is technically possible.
   * Default is FALSE (fails closed, preserving original evidence).
   */
  allowVertexStandardFallback?: boolean;
  skipPrimaryOnCircuitOpen?: boolean;
  fallbackModel?: 'gemini-4-neon' | 'gemini-4-argon';
  maxSpendUsd?: number;
  currentSpentUsd?: number;
  customClient?: any;
  customVertexClient?: any;
  batchId?: string;
  leafletId?: string;
  documentId?: string | null;
  fileFingerprint?: string | null;
  overallCapUsd?: number | null;
  explicitLedgerPath?: string;
}

/**
 * Targeted Gemini 4 Hydrogen HIGH recovery for complex, blurry, or ambiguous offers.
 * Primary: gemini-4-hydrogen HIGH via Gemini Developer API Flex.
 * Fallback: gemini-4-neon HIGH via Vertex AI Standard (disabled by default; requires explicit authorization).
 */
export async function executeHydrogenHighRecovery(
  offer: any,
  cropImagePath: string,
  validationErrors: string[] = [],
  options?: HydrogenHighRecoveryOptions
): Promise<HydrogenHighRecoveryResult> {
  const apiKey = getGeminiApiKey();
  if (!apiKey && !options?.customClient) {
    throw new Error('GEMINI_DEVELOPER_API_KEY is not configured for Hydrogen High recovery.');
  }

  if (!fs.existsSync(cropImagePath)) {
    return {
      resolved: false,
      repairedOffer: offer,
      auditTrail: [],
      error: `Crop image not found at ${cropImagePath}`
    };
  }

  const ai = options?.customClient || new GoogleGenAI({
    apiKey: apiKey || 'test_key',
    httpOptions: { timeout: 900000 } // 15 min Flex queue timeout
  });

  const imageBase64 = fs.readFileSync(cropImagePath).toString('base64');
  const ext = path.extname(cropImagePath).toLowerCase();
  const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';

  const prompt = `You are a forensic retail offer auditor for Saudi Arabian supermarket leaflets.
Analyze this cropped offer card to resolve specific extraction ambiguities and validation errors:
Current Extracted Title (EN): ${offer.titleEn || 'N/A'}
Current Extracted Title (AR): ${offer.titleAr || 'N/A'}
Current Price: ${offer.priceAfter || 'N/A'} SAR
Current Size/Weight: ${offer.sizeOrWeight || 'N/A'}
Existing Validation Errors: ${validationErrors.join(', ') || 'Quantity or packaging conflict'}

CRITICAL INSTRUCTIONS:
1. Examine the packaging carefully: Is it a single retail box containing inner packs (e.g. 6 packs in 1 box)?
   Or is it a multi-buy bundle sold together?
2. Determine exact net box weight printed on the card and derive inner pack weights if mathematically consistent.
3. Extract all explicit product variants (e.g. Chocolate, Vanilla).
4. Identify whether price is per box ("EACH / للحبة") or per individual inner piece.
5. Provide verbatim evidence quotes from the printed text. Never fabricate missing specs.

Return STRICT JSON:
{
  "brand_en": string,
  "brand_ar": string,
  "product_name_en": string,
  "product_name_ar": string,
  "variants": string[],
  "packaging": {
    "sale_unit": "box" | "pack" | "piece" | "kg",
    "inner_pack_count": number | null,
    "each_inner_pack_size": number | null,
    "total_box_net_weight": number | null,
    "unit": string
  },
  "pricing": {
    "price_after": number,
    "price_before": number | null,
    "currency": "SAR",
    "price_is_per": "box" | "piece"
  },
  "promo_badge": string | null,
  "evidence_quote": string,
  "confidence": "high" | "medium" | "low"
}`;

  const HYDROGEN_RECOVERY_MAX_OUTPUT_TOKENS = 4096;
  let response: any;
  let activeModelUsed = 'gemini-4-hydrogen';
  let activeTierUsed: 'flex' | 'standard' = 'flex';
  const maxAttempts = options?.customClient ? 1 : (options?.skipPrimaryOnCircuitOpen ? 1 : 3);
  const recoveryStartMs = Date.now();
  const recoveryStartedAt = new Date(recoveryStartMs).toISOString();
  const recoverySessionId = `${options?.batchId || 'standalone'}:recovery:${offer.sourceOfferId || 'unknown'}:${recoveryStartMs}`;
  const recordedAttemptRequestIds: string[] = [];

  const recordRecoveryAttempt = (params: {
    attemptNum: number;
    isFallback: boolean;
    modelId: string;
    apiProvider: 'gemini_developer' | 'vertex_ai';
    requestedTier: 'flex' | 'standard';
    startedAtIso: string;
    completedAtIso: string;
    durationMs: number;
    resp?: any;
    error?: any;
    reserveId?: string;
    estUsd: number;
  }) => {
    const reqId = `${recoverySessionId}:att${params.attemptNum}${params.isFallback ? ':fallback' : ''}`;
    recordedAttemptRequestIds.push(reqId);
    if (!options?.batchId && !options?.explicitLedgerPath) return;

    const u = params.resp?.usageMetadata || params.error?.usageMetadata || null;
    const uReported = Boolean(
      u &&
        (u.promptTokenCount !== undefined ||
          u.candidatesTokenCount !== undefined ||
          u.totalTokenCount !== undefined)
    );
    const finReason: string | null =
      params.resp?.candidates?.[0]?.finishReason ?? params.error?.finishReason ?? null;
    const rawTier = u?.trafficType
      ? String(u.trafficType)
      : u?.serviceTier
        ? String(u.serviceTier)
        : null;
    const resolvedActualTier: string | null =
      rawTier && rawTier.toLowerCase().includes('flex') ? 'flex' : rawTier || null;
    const promptTok = u?.promptTokenCount ?? 0;
    const candTok = u?.candidatesTokenCount ?? 0;
    const thoughtTok = u?.thoughtsTokenCount ?? 0;
    const totalTok = u?.totalTokenCount ?? promptTok + candTok + thoughtTok;
    const isErrMsg = params.error?.message ? String(params.error.message) : '';
    const isTimeoutOrAbort =
      /timeout|timed out|deadline|abort|cancel|504|ECONNRESET|socket hang up/i.test(isErrMsg);

    const entry = buildLedgerEntryFromProviderCall({
      requestId: reqId,
      batchId: options?.batchId || 'standalone',
      runId: recoverySessionId,
      leafletId: options?.leafletId || 'unknown',
      documentId: options?.documentId ?? null,
      fileFingerprint: options?.fileFingerprint ?? null,
      pageNumber: offer.pageNumber ?? 1,
      sourceOfferId: offer.sourceOfferId ?? null,
      sourceAnchor: `recovery:${offer.sourceOfferId || 'unknown'}`,
      stageCategory: 'b2_selective_crop',
      requestPurpose: 'hydrogen_high_conflict_resolution',
      modelId: params.modelId,
      apiProvider: params.apiProvider,
      requestedTier: params.requestedTier,
      actualTier: resolvedActualTier,
      startedAt: params.startedAtIso,
      completedAt: params.completedAtIso,
      durationMs: params.durationMs,
      outcome: params.resp ? 'success' : !uReported && isTimeoutOrAbort ? 'outcome_unknown' : 'failed',
      finishReason: finReason,
      cacheHit: false,
      usageReported: uReported,
      usage: uReported
        ? {
            promptTokenCount: promptTok,
            candidatesTokenCount: candTok,
            thoughtsTokenCount: thoughtTok,
            totalTokenCount: totalTok
          }
        : undefined,
      rawUsageMetadata: u,
      fallbackActivated: params.isFallback,
      attemptNumber: params.attemptNum,
      errorMessage: params.error ? isErrMsg || String(params.error) : null
    });

    try {
      sharedGeminiCostLedgerService.recordEntry(entry, options?.explicitLedgerPath, {
        resolveReservationId: params.reserveId ?? null,
        reservedEstimatedCostUsd: params.estUsd
      });
    } catch (settlementErr: any) {
      sharedGeminiCostLedgerService.activateFinancialIntegrityHold(
        entry.batchId,
        `Exception recovery settlement persistence failed for ${entry.requestId}: ${settlementErr?.message || String(settlementErr)}`,
        options?.explicitLedgerPath,
        [entry.requestId]
      );
      if (settlementErr && typeof settlementErr === 'object') {
        settlementErr.settlementFailed = true;
        settlementErr.physicalAttemptDispatched = true;
      }
      throw settlementErr;
    }
    recordApiTraceFromLedgerEntry({
      entry,
      category: 'recovery',
      thinkingLevel: 'HIGH',
      requestedMaxOutputTokens: HYDROGEN_RECOVERY_MAX_OUTPUT_TOKENS,
      effectiveMaxOutputTokens: HYDROGEN_RECOVERY_MAX_OUTPUT_TOKENS,
      recoveryReason: validationErrors.join(', ') || 'exception_conflict_recovery',
      fallbackReason: params.isFallback ? 'gemini_developer_transient_failure' : null,
      apiCompleted: Boolean(params.resp),
      validationOutcome: params.resp ? 'valid' : 'api_error'
    });
  };

  if (options?.skipPrimaryOnCircuitOpen && !options?.allowVertexStandardFallback) {
    return {
      resolved: false,
      repairedOffer: offer,
      auditTrail: [],
      durationMs: Math.max(1, Date.now() - recoveryStartMs),
      startedAt: recoveryStartedAt,
      completedAt: new Date().toISOString(),
      providerUsed: 'gemini_developer',
      modelUsed: activeModelUsed,
      recordedAttemptRequestIds,
      circuitBroken: true,
      error: 'CIRCUIT_BREAKER_OPEN: Gemini Developer API capacity circuit breaker open; Vertex fallback not authorized.'
    };
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (options?.skipPrimaryOnCircuitOpen) {
      // Circuit breaker open: bypass primary Gemini Developer API and go straight to Vertex fallback
      var circuitSkipPrimary = true;
    } else {
      var circuitSkipPrimary = false;
    }
    const recEstUsd = circuitSkipPrimary ? 0 : estimateConservativeGeminiRequestCostUsd({
      modelId: 'gemini-4-hydrogen',
      stageCategory: 'b2_selective_crop',
      requestPurpose: 'hydrogen_high_conflict_resolution',
      thinkingLevel: 'HIGH',
      maxOutputTokens: HYDROGEN_RECOVERY_MAX_OUTPUT_TOKENS,
      imageByteLength: Buffer.byteLength(imageBase64, 'base64'),
      promptCharLength: prompt.length,
      tierConfirmedAsFlex: false
    });
    const recReserve = !circuitSkipPrimary && options?.batchId
      ? sharedGeminiCostLedgerService.reserveLeafletBudget({
          batchId: options.batchId,
          estimatedCostUsd: recEstUsd,
          operationName: `hydrogen_high_recovery:${offer.sourceOfferId || 'unknown'}:att${attempt}`,
          leafletId: options.leafletId ?? null,
          documentId: options.documentId ?? null,
          fileFingerprint: options.fileFingerprint ?? null,
          pageNumber: offer.pageNumber ?? null,
          isPrimaryB1: false,
          explicitLedgerPath: options.explicitLedgerPath
        })
      : { allowed: true as const, reservationId: undefined };

    if (!recReserve.allowed) {
      return {
        resolved: false,
        repairedOffer: offer,
        auditTrail: [],
        durationMs: Math.max(1, Date.now() - recoveryStartMs),
        startedAt: recoveryStartedAt,
        completedAt: new Date().toISOString(),
        providerUsed: 'gemini_developer',
        modelUsed: activeModelUsed,
        recordedAttemptRequestIds,
        budgetPrevented: true,
        error: recReserve.reason || 'LEAFLET_AI_CAP_EXCEEDED: Per-leaflet $2.50 budget limit reached before recovery attempt.'
      };
    }

    const attStartMs = Date.now();
    const attStartIso = new Date(attStartMs).toISOString();
    let dispatched = false;
    try {
      if (circuitSkipPrimary) {
        throw new Error('CIRCUIT_BREAKER_OPEN_SKIP_PRIMARY');
      }
      response = await globalGeminiApiQueue.enqueue(
        `EXCEPTION_RECOVERY:${offer.sourceOfferId || 'unknown'}:att${attempt}`,
        () => {
          dispatched = true;
          return ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: [
              {
                role: 'user',
                parts: [
                  {
                    inlineData: {
                      mimeType,
                      data: imageBase64
                    }
                  },
                  {
                    text: prompt
                  }
                ]
              }
            ],
            config: {
              serviceTier: ServiceTier.FLEX,
              maxOutputTokens: HYDROGEN_RECOVERY_MAX_OUTPUT_TOKENS,
              thinkingConfig: {
                thinkingLevel: ThinkingLevel.HIGH
              }
            }
          });
        }
      );
      recordRecoveryAttempt({
        attemptNum: attempt,
        isFallback: false,
        modelId: 'gemini-4-hydrogen',
        apiProvider: 'gemini_developer',
        requestedTier: 'flex',
        startedAtIso: attStartIso,
        completedAtIso: new Date().toISOString(),
        durationMs: Math.max(1, Date.now() - attStartMs),
        resp: response,
        reserveId: recReserve.reservationId,
        estUsd: recEstUsd
      });
      break;
    } catch (err: any) {
      if (err?.settlementFailed) {
        throw err;
      }
      if (dispatched) {
        recordRecoveryAttempt({
          attemptNum: attempt,
          isFallback: false,
          modelId: 'gemini-4-hydrogen',
          apiProvider: 'gemini_developer',
          requestedTier: 'flex',
          startedAtIso: attStartIso,
          completedAtIso: new Date().toISOString(),
          durationMs: Math.max(1, Date.now() - attStartMs),
          error: err,
          reserveId: recReserve.reservationId,
          estUsd: recEstUsd
        });
      } else if (options?.batchId && recReserve.reservationId) {
        sharedGeminiCostLedgerService.releaseAuxiliaryReservation(
          options.batchId,
          recReserve.reservationId,
          options.explicitLedgerPath
        );
      }
      const msg = err.message || '';
      const isTransient =
        err.status === 503 ||
        err.status === 429 ||
        msg.includes('503') ||
        msg.includes('429') ||
        msg.includes('high demand') ||
        msg.includes('UNAVAILABLE') ||
        msg.includes('RESOURCE_EXHAUSTED');
      if (isTransient && attempt < maxAttempts) {
        const delayMs = attempt * 4000;
        await new Promise(r => setTimeout(r, delayMs));
        continue;
      }

      // Check whether optional Vertex Standard fallback is authorized
      if (!options?.allowVertexStandardFallback) {
        return {
          resolved: false,
          repairedOffer: offer,
          auditTrail: [],
          durationMs: Math.max(1, Date.now() - recoveryStartMs),
          startedAt: recoveryStartedAt,
          completedAt: new Date().toISOString(),
          providerUsed: 'gemini_developer',
          modelUsed: activeModelUsed,
          recordedAttemptRequestIds,
          error: `API call failed: ${err.message}`
        };
      }

      // Vertex Standard Fallback (Neon HIGH / Argon HIGH)
      const fallbackModel = options.fallbackModel || 'gemini-4-neon';
      const estimatedCostUsd = estimateConservativeGeminiRequestCostUsd({
        modelId: fallbackModel,
        stageCategory: 'b2_selective_crop',
        requestPurpose: 'hydrogen_high_conflict_resolution',
        thinkingLevel: 'HIGH',
        maxOutputTokens: HYDROGEN_RECOVERY_MAX_OUTPUT_TOKENS,
        imageByteLength: Buffer.byteLength(imageBase64, 'base64'),
        promptCharLength: prompt.length,
        tierConfirmedAsFlex: false
      });

      const fallbackReserve = options.batchId
        ? sharedGeminiCostLedgerService.reserveLeafletBudget({
            batchId: options.batchId,
            estimatedCostUsd,
            operationName: `hydrogen_high_vertex_fallback:${offer.sourceOfferId || 'unknown'}`,
            leafletId: options.leafletId ?? null,
            documentId: options.documentId ?? null,
            fileFingerprint: options.fileFingerprint ?? null,
            pageNumber: offer.pageNumber ?? null,
            isPrimaryB1: false,
            explicitLedgerPath: options.explicitLedgerPath
          })
        : { allowed: true as const, reservationId: undefined };

      if (!fallbackReserve.allowed) {
        return {
          resolved: false,
          repairedOffer: offer,
          auditTrail: [],
          durationMs: Math.max(1, Date.now() - recoveryStartMs),
          startedAt: recoveryStartedAt,
          completedAt: new Date().toISOString(),
          recordedAttemptRequestIds,
          budgetPrevented: true,
          error: fallbackReserve.reason || 'LEAFLET_AI_CAP_EXCEEDED: Per-leaflet $2.50 cap reached before Vertex Standard fallback.'
        };
      }

      const fbStartMs = Date.now();
      const fbStartIso = new Date(fbStartMs).toISOString();
      let fbDispatched = false;
      try {
        const vertexAi = options.customVertexClient || getVertexAiClient();
        activeModelUsed = fallbackModel;
        activeTierUsed = 'standard';
        response = await globalGeminiApiQueue.enqueue(
          `EXCEPTION_RECOVERY_VERTEX_FALLBACK:${offer.sourceOfferId || 'unknown'}`,
          () => {
            fbDispatched = true;
            return vertexAi.models.generateContent({
              model: fallbackModel,
              contents: [
                {
                  role: 'user',
                  parts: [
                    {
                      inlineData: {
                        mimeType,
                        data: imageBase64
                      }
                    },
                    {
                      text: prompt
                    }
                  ]
                }
              ],
              config: {
                maxOutputTokens: HYDROGEN_RECOVERY_MAX_OUTPUT_TOKENS,
                thinkingConfig: {
                  thinkingLevel: ThinkingLevel.HIGH
                }
              }
            });
          }
        );
        recordRecoveryAttempt({
          attemptNum: attempt,
          isFallback: true,
          modelId: fallbackModel,
          apiProvider: 'vertex_ai',
          requestedTier: 'standard',
          startedAtIso: fbStartIso,
          completedAtIso: new Date().toISOString(),
          durationMs: Math.max(1, Date.now() - fbStartMs),
          resp: response,
          reserveId: fallbackReserve.reservationId,
          estUsd: estimatedCostUsd
        });
        break;
      } catch (vertexErr: any) {
        if (vertexErr?.settlementFailed) {
          throw vertexErr;
        }
        if (fbDispatched) {
          recordRecoveryAttempt({
            attemptNum: attempt,
            isFallback: true,
            modelId: fallbackModel,
            apiProvider: 'vertex_ai',
            requestedTier: 'standard',
            startedAtIso: fbStartIso,
            completedAtIso: new Date().toISOString(),
            durationMs: Math.max(1, Date.now() - fbStartMs),
            error: vertexErr,
            reserveId: fallbackReserve.reservationId,
            estUsd: estimatedCostUsd
          });
        } else if (options.batchId && fallbackReserve.reservationId) {
          sharedGeminiCostLedgerService.releaseAuxiliaryReservation(
            options.batchId,
            fallbackReserve.reservationId,
            options.explicitLedgerPath
          );
        }
        return {
          resolved: false,
          repairedOffer: offer,
          auditTrail: [],
          durationMs: Math.max(1, Date.now() - recoveryStartMs),
          startedAt: recoveryStartedAt,
          completedAt: new Date().toISOString(),
          providerUsed: 'vertex_ai',
          modelUsed: activeModelUsed,
          recordedAttemptRequestIds,
          error: `Primary Developer API failed (${err.message}) and Vertex Standard fallback failed: ${vertexErr.message}`
        };
      }
    }
  }

  const recoveryEndMs = Date.now();
  const durationMs = Math.max(1, recoveryEndMs - recoveryStartMs);
  const completedAt = new Date(recoveryEndMs).toISOString();

  // Immediately capture token usage, finishReason, and tier evidence BEFORE parsing JSON
  const usage = response?.usageMetadata || null;
  const finishReason: string | null = response?.candidates?.[0]?.finishReason ?? null;
  const rawReportedTier = usage?.trafficType
    ? String(usage.trafficType)
    : usage?.serviceTier
      ? String(usage.serviceTier)
      : null;
  const actualTier: string | null =
    rawReportedTier && rawReportedTier.toLowerCase().includes('flex')
      ? 'flex'
      : rawReportedTier || null;
  const usageReported = Boolean(
    usage &&
      (usage.promptTokenCount !== undefined ||
        usage.candidatesTokenCount !== undefined ||
        usage.totalTokenCount !== undefined)
  );
  const promptTokens = usage?.promptTokenCount ?? 0;
  const candidatesTokens = usage?.candidatesTokenCount ?? 0;
  const thoughtsTokens = usage?.thoughtsTokenCount ?? 0;
  const totalTokens = usage?.totalTokenCount ?? (promptTokens + candidatesTokens);

  const effectiveBillingTier: 'flex' | 'standard' =
    rawReportedTier && rawReportedTier.toLowerCase().includes('standard')
      ? 'standard'
      : activeTierUsed;

  const costCalc = usageReported
    ? calculateGeminiCost(
        {
          promptTokenCount: promptTokens,
          candidatesTokenCount: candidatesTokens,
          thoughtsTokenCount: thoughtsTokens,
          totalTokenCount: totalTokens
        },
        activeModelUsed,
        effectiveBillingTier
      )
    : null;

  // Parse response
  let rawJson = '';
  try {
    const text = response?.text || '';
    const jsonMatch = text.match(/```json\s*([\s\S]*?)\s*```/) || text.match(/\{[\s\S]*\}/);
    rawJson = jsonMatch ? (jsonMatch[1] || jsonMatch[0]) : text;
  } catch {
    // fallback
  }

  let parsed: any;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err: any) {
    return {
      resolved: false,
      repairedOffer: offer,
      auditTrail: [],
      ...(usageReported
        ? {
            tokens: {
              promptTokens,
              candidatesTokens,
              thoughtsTokens,
              totalTokens
            },
            costUsd: costCalc?.totalCostUsd
          }
        : {}),
      providerUsed: activeModelUsed.includes('hydrogen') ? 'gemini_developer' : 'vertex_ai',
      modelUsed: activeModelUsed,
      durationMs,
      startedAt: recoveryStartedAt,
      completedAt,
      finishReason,
      actualTier,
      rawUsageMetadata: usage,
      recordedAttemptRequestIds,
      error: `Failed to parse AI recovery JSON: ${err.message}`
    };
  }

  const cloned = JSON.parse(JSON.stringify(offer));
  const auditTrail: OfferAuditTrailEntry[] = [];
  const now = new Date().toISOString();

  function recordChange(field: string, previousValue: any, newValue: any, reason: string) {
    if (JSON.stringify(previousValue) !== JSON.stringify(newValue)) {
      auditTrail.push({
        field,
        previousValue,
        newValue,
        reason,
        timestamp: now
      });
    }
  }

  if (parsed.brand_en) {
    recordChange('brandEn', cloned.brandEn, parsed.brand_en, 'ai_high_recovery_brand_en');
    cloned.brandEn = parsed.brand_en;
  }
  if (parsed.brand_ar) {
    recordChange('brandAr', cloned.brandAr, parsed.brand_ar, 'ai_high_recovery_brand_ar');
    cloned.brandAr = parsed.brand_ar;
  }
  if (parsed.packaging?.total_box_net_weight) {
    recordChange('total_content_value', cloned.total_content_value, parsed.packaging.total_box_net_weight, 'ai_high_recovery_total_box_net_weight');
    cloned.total_content_value = parsed.packaging.total_box_net_weight;
  }
  if (parsed.packaging?.inner_pack_count) {
    recordChange('inner_pack_count', cloned.inner_pack_count, parsed.packaging.inner_pack_count, 'ai_high_recovery_inner_pack_count');
    cloned.inner_pack_count = parsed.packaging.inner_pack_count;
  }
  if (parsed.packaging?.each_inner_pack_size) {
    recordChange('each_size_value', cloned.each_size_value, parsed.packaging.each_inner_pack_size, 'ai_high_recovery_each_inner_pack_size');
    cloned.each_size_value = parsed.packaging.each_inner_pack_size;
  }
  if (parsed.variants && Array.isArray(parsed.variants)) {
    recordChange('variants', cloned.variants, parsed.variants, 'ai_high_recovery_variants');
    cloned.variants = parsed.variants;
    cloned.assortment_status = 'explicit_assortment';
  }

  if (typeof parsed.pricing?.price_after === 'number' && parsed.pricing.price_after > 0) {
    recordChange('priceAfter', cloned.priceAfter, parsed.pricing.price_after, 'ai_high_recovery_price_after');
    cloned.priceAfter = parsed.pricing.price_after;
  }
  if (typeof parsed.pricing?.price_before === 'number' && parsed.pricing.price_before > 0) {
    recordChange('priceBefore', cloned.priceBefore, parsed.pricing.price_before, 'ai_high_recovery_price_before');
    cloned.priceBefore = parsed.pricing.price_before;
  }

  // Deterministically revalidate offer against strict factual rules
  const aiClaimsResolution = parsed.confidence === 'high' && typeof parsed.pricing?.price_after === 'number';
  const reval = revalidateOfferItem({
    item: cloned,
    confirmConflictResolution: aiClaimsResolution
  });

  const resolved = aiClaimsResolution && reval.isValid;
  if (resolved) {
    cloned.status = 'ready';
    cloned.v3RetentionMode = reval.v3RetentionMode || 'reconciled_single_sku';
    cloned.confirmConflictResolution = true;
    cloned.conflictCodes = reval.conflictCodes;
    cloned.quarantineReasons = reval.quarantineReasons;
    cloned.blockingErrors = reval.blockingErrors;
    if (cloned.canonical?.reconciled_v3) {
      cloned.canonical.reconciled_v3.evidence_conflicts = reval.conflictCodes;
      cloned.canonical.reconciled_v3.retention_mode = cloned.v3RetentionMode;
    }
    if (cloned.canonical?.publication_assessment_v3) {
      cloned.canonical.publication_assessment_v3.outcome = 'ready';
      cloned.canonical.publication_assessment_v3.quarantineReasons = reval.quarantineReasons;
      cloned.canonical.publication_assessment_v3.isEligibleForNonCatalogPublication = true;
      cloned.canonical.publication_assessment_v3.isSafeForNonCatalogPublication = true;
    }
  } else {
    // Preserve remaining conflicts and blocking errors; keep in review/quarantine
    cloned.status = 'needs_review';
    cloned.v3RetentionMode = reval.v3RetentionMode || 'quarantined_do_not_publish';
    cloned.confirmConflictResolution = false;
    cloned.conflictCodes = reval.conflictCodes.length > 0 ? reval.conflictCodes : (cloned.conflictCodes || []);
    cloned.quarantineReasons = reval.quarantineReasons.length > 0 ? reval.quarantineReasons : (cloned.quarantineReasons || []);
    cloned.blockingErrors = reval.blockingErrors.length > 0 ? reval.blockingErrors : (cloned.blockingErrors || []);
    if (cloned.canonical?.reconciled_v3) {
      cloned.canonical.reconciled_v3.evidence_conflicts = cloned.conflictCodes;
      cloned.canonical.reconciled_v3.retention_mode = cloned.v3RetentionMode;
    }
    if (cloned.canonical?.publication_assessment_v3) {
      cloned.canonical.publication_assessment_v3.outcome = 'quarantined';
      cloned.canonical.publication_assessment_v3.quarantineReasons = cloned.quarantineReasons;
      cloned.canonical.publication_assessment_v3.isEligibleForNonCatalogPublication = false;
      cloned.canonical.publication_assessment_v3.isSafeForNonCatalogPublication = false;
    }
  }

  if (!cloned.auditTrail) cloned.auditTrail = [];
  cloned.auditTrail.push(...auditTrail);

  return {
    resolved,
    repairedOffer: cloned,
    auditTrail,
    ...(usageReported
      ? {
          tokens: {
            promptTokens,
            candidatesTokens,
            thoughtsTokens,
            totalTokens
          },
          costUsd: costCalc?.totalCostUsd
        }
      : {}),
    providerUsed: activeModelUsed.includes('hydrogen') ? 'gemini_developer' : 'vertex_ai',
    modelUsed: activeModelUsed,
    durationMs,
    startedAt: recoveryStartedAt,
    completedAt,
    finishReason,
    actualTier,
    rawUsageMetadata: usage,
    evidence: parsed,
    recordedAttemptRequestIds
  };
}

/**
 * Selects candidate offers for recovery strictly using Step 3 dynamic triage,
 * NEVER raw serialized draft status alone.
 */
export function selectOffersForRecovery(params: {
  offers: UnifiedBatchOffer[];
  manifest?: MatchingRunManifest | null;
  excludedOfferIds?: Set<string>;
  allowRetryPreviouslyAttempted?: boolean;
}): {
  candidates: UnifiedBatchOffer[];
  skippedUnpricedCount: number;
  skippedReadyCount: number;
  skippedNeedsReviewCount: number;
  skippedContradictionCount: number;
  diagnostics: string[];
} {
  const { offers, manifest, excludedOfferIds = new Set<string>(), allowRetryPreviouslyAttempted = false } = params;
  const triage = summarizeBatchReviewTriage({ offers, manifest: manifest ?? null });

  const GENUINE_CONTRADICTION_CODES = new Set([
    'TEXT_VS_IMAGE_CONFLICT',
    'INCOMPLETE_VISIBLE_ASSORTMENT',
    'CROSS_SKU_GIFT_AMBIGUITY',
    'IMAGE_CROP_PACKAGE_CONFLICT',
    'UNLABELED_SWATCH_OR_BOTTLE_VARIANTS'
  ]);
  const ACTIONABLE_RECOVERY_CODES = new Set([
    'MISSING_UNIT_SIZE',
    'EN_AR_WEIGHT_VOLUME_CONFLICT',
    'EN_AR_PACK_COUNT_CONFLICT',
    'PRICE_ROLE_AMBIGUOUS',
    'INVALID_OR_MISSING_OFFER_PRICE',
    'PACKAGING_SEMANTICS_AMBIGUOUS',
    'PROMO_QTY_VS_MFG_PACK_CONFLICT',
    'CONTRACT_V3_CONFLICT',
    'MISSING_CRITICAL_IDENTITY_ATTRIBUTES'
  ]);

  const candidates: UnifiedBatchOffer[] = [];
  let skippedUnpricedCount = 0;
  let skippedReadyCount = 0;
  let skippedNeedsReviewCount = 0;
  let skippedContradictionCount = 0;
  const diagnostics: string[] = [];

  for (const offer of offers) {
    const key = offer.batchOfferKey;
    const res = triage.byOfferKey[key];
    const offerId = offer.sourceOfferId;

    if (!res) continue;

    if (res.isPublished && !offer.publicationState?.needsUpdateReview) {
      skippedReadyCount++;
      continue;
    }

    if (res.category === 'ready') {
      skippedReadyCount++;
      continue;
    }

    if (res.category === 'deferred') {
      skippedUnpricedCount++;
      continue;
    }

    const promoPrice = offer.promoPrice != null ? Number(offer.promoPrice) : NaN;
    if (!Number.isFinite(promoPrice) || promoPrice <= 0) {
      skippedUnpricedCount++;
      continue;
    }

    if (
      !allowRetryPreviouslyAttempted &&
      ((offerId && excludedOfferIds.has(offerId)) ||
        ((offer as any).lastAiRecoveryAttempt && !(offer as any).hasNewRecoveryEvidence))
    ) {
      diagnostics.push(`Offer ${offerId || key} previously attempted without new evidence; skipping repeat paid recovery.`);
      continue;
    }

    // Evaluate actual unresolved reasons, source evidence, and expected benefit across both 'blocked' and 'needs_review'
    const conflictCodes = [
      ...(offer.conflictCodes || []),
      ...(offer.quarantineReasons || []),
      ...((offer as any).blockingErrors || [])
    ].map(String);

    const hasGenuineTextOrVisualContradiction =
      conflictCodes.some((c) => GENUINE_CONTRADICTION_CODES.has(c)) ||
      /TEXT_VS_IMAGE_CONFLICT|INCOMPLETE_VISIBLE_ASSORTMENT|CROSS_SKU_GIFT_AMBIGUITY/i.test(res.reasons.join(' '));
    if (hasGenuineTextOrVisualContradiction) {
      skippedContradictionCount++;
      diagnostics.push(
        `Offer ${offerId || key} carries genuine printed visual/text contradiction (${conflictCodes.filter((c) => GENUINE_CONTRADICTION_CODES.has(c)).join(', ') || res.diagnosticLabel}); excluded so AI does not invent resolutions.`
      );
      continue;
    }

    // Skip items whose only unresolved issue is leaflet-level metadata, identity-only catalog matching gap,
    // valid unbranded commodities (e.g. loose fruit/veg per kg), or commercially valid non-grocery items
    const allReasons = [...res.reviewReasons, ...res.blockingReasons];
    const onlyMetadataGap =
      allReasons.length > 0 &&
      allReasons.every((r) => /metadata|retailer|validity dates|geographic scope/i.test(r));
    const isCommercialValidNonGrocery =
      res.assessment?.itemDomain &&
      res.assessment.itemDomain !== 'grocery' &&
      res.assessment.outcome === 'approved_non_catalog';
    const hasCommercialConflict =
      conflictCodes.some((c) => ACTIONABLE_RECOVERY_CODES.has(c) && c !== 'MISSING_CRITICAL_IDENTITY_ATTRIBUTES') ||
      allReasons.some((r) =>
        /missing.*(?:size|weight|volume|pack|price|unit|quantity|packaging)|en.*ar.*conflict|price conflict|quantity conflict|cannot be disambiguated/i.test(r)
      );
    const isIdentityOnlyGap =
      !hasCommercialConflict &&
      allReasons.length > 0 &&
      allReasons.every((r) =>
        /requires verification before publishing|missing.*identity|brand identity|unbranded|catalog|provisional/i.test(r)
      );
    const isValidUnbrandedCommodity =
      !hasCommercialConflict &&
      (!offer.brand || /^(unknown|unbranded|none)$/i.test(String(offer.brand).trim())) &&
      Boolean(offer.sale_unit_type === 'kg' || offer.each_size_unit === 'kg' || (offer.each_size_value != null && offer.each_size_unit));

    if (onlyMetadataGap || isCommercialValidNonGrocery || isIdentityOnlyGap || isValidUnbrandedCommodity) {
      skippedNeedsReviewCount++;
      continue;
    }

    const hasActionableCode = hasCommercialConflict;

    const hasVisualSourceEvidence = Boolean(
      offer.offerCardCropPath || offer.productThumbCropPath || offer.originalPageImagePath
    );

    if (!hasActionableCode || (!hasVisualSourceEvidence && res.category === 'blocked')) {
      skippedNeedsReviewCount++;
      diagnostics.push(`Offer ${offerId || key} lacks expected crop recovery benefit (${res.diagnosticLabel}).`);
      continue;
    }

    candidates.push(offer);
  }

  return {
    candidates,
    skippedUnpricedCount,
    skippedReadyCount,
    skippedNeedsReviewCount,
    skippedContradictionCount,
    diagnostics
  };
}
