import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, copyFileSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import type {
  BatchExtractionCostSummary,
  GeminiBudgetCategory,
  GeminiCostCategoryBreakdown,
  GeminiUsageLedgerEntry,
  GeminiUsageOutcome,
  GeminiUsageStageCategory,
  PerLeafletCostSummary,
  PerOfferCostAllocation,
  PerPageCostSummary
} from '../../shared/types/costAccounting';
import {
  DEFAULT_AUXILIARY_AI_CAP_USD,
  DEFAULT_MATCHING_AI_CAP_USD
} from '../../shared/types/costAccounting';
import type { BatchManifest } from '../../shared/types/batchExtraction';
import { calculateGeminiCost, getModelPricing, type GeminiTokenUsageInput } from '../../shared/utils/geminiPricingAndCostEstimator';

export interface PersistedAuxiliaryReservation {
  reservationId: string;
  estimatedCostUsd: number;
  operationName: string;
  leafletId?: string | null;
  pageNumber?: number | null;
  isPrimaryB1?: boolean;
  budgetCategory?: GeminiBudgetCategory;
  createdAt: string;
}

export interface PersistedGeminiCostLedgerFile {
  schemaVersion: 'wifran.gemini_cost_ledger/1.0';
  batchId: string;
  latestRunId: string | null;
  updatedAt: string;
  auxiliaryPreventedRequestsCount?: number;
  matchingPreventedRequestsCount?: number;
  overallPreventedRequestsCount?: number;
  lastCapStopReason?: string | null;
  pendingReservations?: PersistedAuxiliaryReservation[];
  ledgerIntegrityValid?: boolean;
  ledgerIntegrityError?: string | null;
  entries: GeminiUsageLedgerEntry[];
}

export function isMatchingUsageEntry(
  entry: Pick<GeminiUsageLedgerEntry, 'stageCategory' | 'requestPurpose'>
): boolean {
  if (entry.stageCategory === 'catalog_matching') return true;
  const purpose = (entry.requestPurpose || '').toLowerCase();
  return (
    purpose === 'catalog_matching_chunk' ||
    purpose === 'catalog_matching' ||
    purpose.startsWith('catalog_matching') ||
    purpose.startsWith('matching_')
  );
}

export function classifyLedgerEntryBudgetCategory(
  entry: Pick<
    GeminiUsageLedgerEntry,
    | 'stageCategory'
    | 'requestPurpose'
    | 'attemptNumber'
    | 'retryOfRequestId'
    | 'recoveryParentRequestId'
    | 'requestId'
    | 'fallbackActivated'
    | 'cacheHit'
  >,
  primaryB1Ids?: ReadonlySet<string>
): GeminiBudgetCategory | 'cache_zero' {
  if (entry.cacheHit) return 'cache_zero';
  if (isMatchingUsageEntry(entry)) return 'matching';
  const isPrimary = primaryB1Ids
    ? primaryB1Ids.has(entry.requestId)
    : isSingleEntryEligibleAsFirstPrimaryB1(entry);
  return isPrimary ? 'primary_b1' : 'auxiliary';
}

function resolveReservationBudgetCategory(r: PersistedAuxiliaryReservation): GeminiBudgetCategory {
  if (r.budgetCategory === 'primary_b1' || r.budgetCategory === 'auxiliary' || r.budgetCategory === 'matching') {
    return r.budgetCategory;
  }
  const op = (r.operationName || '').toLowerCase();
  if (op.startsWith('catalog_matching') || op.startsWith('matching')) {
    return 'matching';
  }
  if (r.isPrimaryB1) {
    return 'primary_b1';
  }
  return 'auxiliary';
}

export function isSingleEntryEligibleAsFirstPrimaryB1(
  entry: Pick<
    GeminiUsageLedgerEntry,
    | 'stageCategory'
    | 'requestPurpose'
    | 'attemptNumber'
    | 'retryOfRequestId'
    | 'recoveryParentRequestId'
    | 'requestId'
    | 'fallbackActivated'
    | 'cacheHit'
  >
): boolean {
  if (entry.cacheHit) return false;
  if (entry.stageCategory !== 'b1_full_page') return false;
  if (entry.retryOfRequestId || entry.recoveryParentRequestId || entry.fallbackActivated) return false;
  if (typeof entry.attemptNumber === 'number' && entry.attemptNumber > 1) return false;
  if (entry.requestPurpose && entry.requestPurpose !== 'b1_full_page') return false;
  if (
    entry.requestId.includes(':retry:') ||
    entry.requestId.includes(':recovery:') ||
    entry.requestId.includes(':split')
  ) {
    return false;
  }
  return true;
}

/**
 * Returns the set of requestIds that qualify as the single excluded primary B1
 * extraction attempt (first chargeable primary B1 call per leaflet/page in batch).
 */
export function computePrimaryB1RequestIds(
  entries: ReadonlyArray<
    Pick<
      GeminiUsageLedgerEntry,
      | 'requestId'
      | 'leafletId'
      | 'pageNumber'
      | 'stageCategory'
      | 'requestPurpose'
      | 'attemptNumber'
      | 'retryOfRequestId'
      | 'recoveryParentRequestId'
      | 'fallbackActivated'
      | 'cacheHit'
    >
  >
): Set<string> {
  const primaryIds = new Set<string>();
  const seenPages = new Set<string>();
  for (const e of entries) {
    if (!isSingleEntryEligibleAsFirstPrimaryB1(e)) continue;
    const pageKey = `${e.leafletId || 'unknown'}::${e.pageNumber ?? 'unknown'}`;
    if (seenPages.has(pageKey)) continue;
    seenPages.add(pageKey);
    primaryIds.add(e.requestId);
  }
  return primaryIds;
}

export function isPrimaryB1ExtractionEntry(
  entry: Pick<
    GeminiUsageLedgerEntry,
    | 'stageCategory'
    | 'requestPurpose'
    | 'attemptNumber'
    | 'retryOfRequestId'
    | 'recoveryParentRequestId'
    | 'requestId'
    | 'fallbackActivated'
    | 'cacheHit'
    | 'leafletId'
    | 'pageNumber'
  >,
  allEntries?: ReadonlyArray<GeminiUsageLedgerEntry>
): boolean {
  if (allEntries) {
    return computePrimaryB1RequestIds(allEntries).has(entry.requestId);
  }
  return isSingleEntryEligibleAsFirstPrimaryB1(entry);
}

export function estimateConservativeGeminiRequestCostUsd(params: {
  modelId?: string | null;
  stageCategory: GeminiUsageStageCategory;
  requestPurpose?: string | null;
  thinkingLevel?: 'LOW' | 'MEDIUM' | 'HIGH' | string | null;
  maxOutputTokens?: number | null;
  estimatedInputTokens?: number | null;
  promptCharLength?: number;
  imageByteLength?: number;
  candidateCount?: number;
  itemCount?: number;
  tierConfirmedAsFlex?: boolean;
}): number {
  const modelId = params.modelId || 'gemini-3.8-flash';
  // Conservatively use standard pricing unless Flex discount is guaranteed
  const tierForEstimate = params.tierConfirmedAsFlex ? 'flex' : 'standard';
  const pricing = getModelPricing(modelId, tierForEstimate);
  const purpose = (params.requestPurpose || '').toLowerCase();
  const thinking = String(params.thinkingLevel || 'MEDIUM').toUpperCase();

  let inputTokens =
    typeof params.estimatedInputTokens === 'number' && params.estimatedInputTokens > 0
      ? params.estimatedInputTokens
      : 0;
  if (inputTokens <= 0) {
    const promptTokens = Math.ceil((params.promptCharLength || 1200) / 3);
    const imgTokens =
      params.imageByteLength && params.imageByteLength > 0
        ? Math.min(8000, Math.max(1200, Math.round(params.imageByteLength / 250)))
        : params.stageCategory === 'metadata_discovery' ||
            params.stageCategory === 'b2_selective_crop' ||
            params.stageCategory === 'b1_full_page' ||
            purpose === 'page_context_verify'
          ? 1600
          : 0;
    const candTokens = (params.candidateCount || 0) * 90;
    const itemTokens = (params.itemCount || 0) * 75;
    inputTokens = Math.max(800, promptTokens + imgTokens + candTokens + itemTokens);
  }

  let outputCap =
    typeof params.maxOutputTokens === 'number' && params.maxOutputTokens > 0
      ? params.maxOutputTokens
      : 2048;
  let thinkingEst = 1024;
  if (params.stageCategory === 'b1_full_page') {
    if (!(typeof params.maxOutputTokens === 'number' && params.maxOutputTokens > 0)) {
      outputCap = 65536;
    }
    // In Gemini, maxOutputTokens governs combined output + thinking tokens.
    // Reserve for the full permitted outputCap without understating potential exposure.
    thinkingEst = 0;
  } else if (params.stageCategory === 'b2_selective_crop') {
    if (purpose === 'hydrogen_high_conflict_resolution') {
      if (!(typeof params.maxOutputTokens === 'number' && params.maxOutputTokens > 0)) {
        outputCap = 4096;
      }
      thinkingEst = 2500;
    } else {
      if (!(typeof params.maxOutputTokens === 'number' && params.maxOutputTokens > 0)) {
        outputCap = 16384;
      }
      thinkingEst = thinking === 'HIGH' ? 4096 : 1536;
    }
  } else if (params.stageCategory === 'metadata_discovery') {
    if (!(typeof params.maxOutputTokens === 'number' && params.maxOutputTokens > 0)) {
      outputCap = 2048;
    }
    thinkingEst = thinking === 'HIGH' ? 2048 : thinking === 'LOW' ? 128 : 512;
  } else if (params.stageCategory === 'catalog_matching') {
    const items = Math.max(1, params.itemCount || 1);
    const cands = params.candidateCount || 0;
    if (!(typeof params.maxOutputTokens === 'number' && params.maxOutputTokens > 0)) {
      outputCap = Math.min(4096, Math.max(2048, items * 128 + 1536));
    }
    thinkingEst = thinking === 'HIGH' ? 4096 : Math.min(3072, 600 + items * 200 + cands * 20);
  } else if (purpose === 'page_context_verify') {
    if (!(typeof params.maxOutputTokens === 'number' && params.maxOutputTokens > 0)) {
      outputCap = 4096;
    }
    thinkingEst = thinking === 'HIGH' ? 2048 : 1024;
  }

  // Note: Local token/cost calculations are policy estimates, not guaranteed Google invoice amounts.
  // For b1_full_page, bill outputCap at max(outputPerMillion, thinkingPerMillion) so combined output + thinking cannot understate cost.
  const effectivePricing =
    params.stageCategory === 'b1_full_page' && pricing.thinkingPerMillion > pricing.outputPerMillion
      ? {
          promptTokenCount: inputTokens,
          candidatesTokenCount: 0,
          thoughtsTokenCount: outputCap
        }
      : {
          promptTokenCount: inputTokens,
          candidatesTokenCount: outputCap,
          thoughtsTokenCount: thinkingEst
        };
  const calc = calculateGeminiCost(
    effectivePricing,
    modelId,
    tierForEstimate,
    pricing.effectiveDate
  );
  return round8(calc?.totalCostUsd ?? 0.015);
}

export const MIN_SAFE_B1_FULL_OR_RETRY_OUTPUT_TOKENS = 16_384;
export const MIN_SAFE_B1_SPLIT_HALF_OUTPUT_TOKENS = 12_288;
export const MIN_SAFE_B2_CROP_OUTPUT_TOKENS = 8_192;
export const MIN_SAFE_PAGE_CONTEXT_OUTPUT_TOKENS = 2_048;

/**
 * Aligns actual dispatched `maxOutputTokens` (up to the 65,536 model safety ceiling) with the
 * conservative financial exposure that fits within remaining authorized budget, accounting for
 * input tokens and combined output+thinking generation tokens.
 */
export function computeBudgetFittedMaxOutputTokens(params: {
  desiredMaxOutputTokens: number;
  minSafeOutputTokens: number;
  remainingBudgetUsd: number | null | undefined;
  modelId?: string | null;
  stageCategory?: GeminiUsageStageCategory;
  requestPurpose?: string | null;
  thinkingLevel?: 'LOW' | 'MEDIUM' | 'HIGH' | string | null;
  estimatedInputTokens?: number | null;
  promptCharLength?: number;
  imageByteLength?: number;
  tierConfirmedAsFlex?: boolean;
}): {
  allowed: boolean;
  maxOutputTokens: number;
  estimatedCostUsd: number;
  inputCostUsd: number;
  maxAffordableOutputTokens: number;
  reason?: string;
} {
  const modelId = params.modelId || 'gemini-3.8-flash';
  const stageCategory = params.stageCategory ?? 'b1_full_page';
  const desired = Math.max(1, Math.min(65_536, Math.round(params.desiredMaxOutputTokens)));
  const minSafe = Math.max(1, Math.min(desired, Math.round(params.minSafeOutputTokens)));
  const tierForEstimate = params.tierConfirmedAsFlex ? 'flex' : 'standard';
  const pricing = getModelPricing(modelId, tierForEstimate);

  const promptTokens =
    typeof params.estimatedInputTokens === 'number' && params.estimatedInputTokens > 0
      ? params.estimatedInputTokens
      : Math.max(
          800,
          Math.ceil((params.promptCharLength || 1200) / 3) +
            (params.imageByteLength && params.imageByteLength > 0
              ? Math.min(8000, Math.max(1200, Math.round(params.imageByteLength / 250)))
              : 1600)
        );
  const inputCostUsd = round8((promptTokens * pricing.inputPerMillion) / 1_000_000);
  const genRatePerToken = Math.max(pricing.outputPerMillion, pricing.thinkingPerMillion) / 1_000_000;

  if (typeof params.remainingBudgetUsd !== 'number' || !Number.isFinite(params.remainingBudgetUsd)) {
    const estCost = estimateConservativeGeminiRequestCostUsd({
      modelId,
      stageCategory,
      requestPurpose: params.requestPurpose,
      thinkingLevel: params.thinkingLevel,
      maxOutputTokens: desired,
      estimatedInputTokens: promptTokens,
      tierConfirmedAsFlex: params.tierConfirmedAsFlex
    });
    return {
      allowed: true,
      maxOutputTokens: desired,
      estimatedCostUsd: estCost,
      inputCostUsd,
      maxAffordableOutputTokens: desired
    };
  }

  const remaining = Math.max(0, round8(params.remainingBudgetUsd));
  const availableForGenUsd = Math.max(0, remaining - inputCostUsd - 1e-7);
  const maxAffordableOutputTokens =
    genRatePerToken > 0 ? Math.max(0, Math.floor(availableForGenUsd / genRatePerToken)) : desired;
  const fittedTokens = Math.min(desired, maxAffordableOutputTokens);

  if (fittedTokens < minSafe) {
    const minSafeCost = estimateConservativeGeminiRequestCostUsd({
      modelId,
      stageCategory,
      requestPurpose: params.requestPurpose,
      thinkingLevel: params.thinkingLevel,
      maxOutputTokens: minSafe,
      estimatedInputTokens: promptTokens,
      tierConfirmedAsFlex: params.tierConfirmedAsFlex
    });
    return {
      allowed: false,
      maxOutputTokens: 0,
      estimatedCostUsd: minSafeCost,
      inputCostUsd,
      maxAffordableOutputTokens,
      reason: `Remaining authorized budget ($${remaining.toFixed(4)}) conservatively covers at most ${maxAffordableOutputTokens} output+thinking tokens (after $${inputCostUsd.toFixed(4)} input), below safe minimum ${minSafe} tokens (est $${minSafeCost.toFixed(4)}).`
    };
  }

  // Note: for non-b1 stages with separate thinkingEst, adjust if estimatedCostUsd > remaining
  let finalTokens = fittedTokens;
  let estCost = estimateConservativeGeminiRequestCostUsd({
    modelId,
    stageCategory,
    requestPurpose: params.requestPurpose,
    thinkingLevel: params.thinkingLevel,
    maxOutputTokens: finalTokens,
    estimatedInputTokens: promptTokens,
    tierConfirmedAsFlex: params.tierConfirmedAsFlex
  });
  if (estCost > remaining + 1e-9 && genRatePerToken > 0) {
    const excessTokens = Math.ceil((estCost - remaining + 1e-7) / genRatePerToken);
    finalTokens = Math.max(0, finalTokens - excessTokens);
    if (finalTokens < minSafe) {
      return {
        allowed: false,
        maxOutputTokens: 0,
        estimatedCostUsd: estCost,
        inputCostUsd,
        maxAffordableOutputTokens: finalTokens,
        reason: `Remaining authorized budget ($${remaining.toFixed(4)}) is insufficient for safe minimum ${minSafe} tokens (conservative est $${estCost.toFixed(4)}).`
      };
    }
    estCost = estimateConservativeGeminiRequestCostUsd({
      modelId,
      stageCategory,
      requestPurpose: params.requestPurpose,
      thinkingLevel: params.thinkingLevel,
      maxOutputTokens: finalTokens,
      estimatedInputTokens: promptTokens,
      tierConfirmedAsFlex: params.tierConfirmedAsFlex
    });
  }

  return {
    allowed: true,
    maxOutputTokens: finalTokens,
    estimatedCostUsd: estCost,
    inputCostUsd,
    maxAffordableOutputTokens
  };
}

export function estimateUncertainEntryExposureUsd(entry: GeminiUsageLedgerEntry): number {
  if (entry.cacheHit || entry.usageStatus === 'measured') return 0;
  if (typeof entry.reservedEstimatedCostUsd === 'number' && entry.reservedEstimatedCostUsd > 0) {
    return round8(entry.reservedEstimatedCostUsd);
  }
  return estimateConservativeGeminiRequestCostUsd({
    modelId: entry.modelId,
    stageCategory: entry.stageCategory,
    requestPurpose: entry.requestPurpose,
    tierConfirmedAsFlex: entry.actualTier?.toLowerCase() === 'flex'
  });
}

function emptyBreakdown(): GeminiCostCategoryBreakdown {
  return {
    b1_full_page: 0,
    b2_selective_crop: 0,
    catalog_matching: 0,
    metadata_discovery: 0,
    other_gemini: 0
  };
}

function round8(value: number): number {
  return Number(value.toFixed(8));
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
  try {
    renameSync(tmpPath, filePath);
  } catch {
    copyFileSync(tmpPath, filePath);
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup errors
    }
  }
}

export function buildLedgerEntryFromProviderCall(input: {
  requestId: string;
  batchId: string;
  runId: string;
  leafletId: string;
  pageNumber?: number | null;
  sourceOfferId?: string | null;
  sourceAnchor?: string | null;
  stageCategory: GeminiUsageStageCategory;
  requestPurpose: string;
  modelId: string;
  modelVersion?: string | null;
  promptVersion?: string | null;
  schemaVersion?: string | null;
  apiProvider: 'vertex_ai' | 'gemini_developer' | 'mock' | 'cache';
  requestedTier: 'flex' | 'standard' | 'batch';
  actualTier?: string | null;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  outcome: GeminiUsageOutcome;
  finishReason?: string | null;
  cacheHit: boolean;
  usageReported: boolean;
  usage?: GeminiTokenUsageInput;
  rawUsageMetadata?: Record<string, unknown> | null;
  retryOfRequestId?: string | null;
  recoveryParentRequestId?: string | null;
  errorMessage?: string | null;
  fallbackActivated?: boolean;
  attemptNumber?: number;
  logicalOperationId?: string | null;
  errorClassification?: string | null;
  asOfDate?: string;
}): GeminiUsageLedgerEntry {
  const rawActualTier = input.actualTier ? String(input.actualTier).trim() : null;
  const rawActualLower = rawActualTier?.toLowerCase() ?? '';
  const requestedEffectiveTier: 'flex' | 'standard' = input.requestedTier === 'standard' ? 'standard' : 'flex';
  const confirmedFlex = rawActualLower === 'flex' || rawActualLower === 'on_demand_flex';
  const confirmedStandard = rawActualLower === 'standard' || rawActualLower === 'on_demand_standard';
  const tierMismatch = Boolean(
    rawActualTier &&
      ((requestedEffectiveTier === 'flex' && !confirmedFlex) ||
        (requestedEffectiveTier === 'standard' && !confirmedStandard))
  );
  const pricingAssumedTier: 'flex' | 'standard' = confirmedStandard
    ? 'standard'
    : confirmedFlex
      ? 'flex'
      : requestedEffectiveTier;
  const tierVerificationStatus: GeminiUsageLedgerEntry['tierVerificationStatus'] = tierMismatch
    ? 'confirmed_mismatch'
    : confirmedFlex || confirmedStandard
      ? 'confirmed'
      : 'unconfirmed_assumed';
  const asOfDate = input.asOfDate || input.completedAt.slice(0, 10);
  const pricingTier = getModelPricing(input.modelId, pricingAssumedTier, asOfDate);

  if (input.cacheHit || input.outcome === 'cache_hit') {
    return {
      requestId: input.requestId,
      batchId: input.batchId,
      runId: input.runId,
      leafletId: input.leafletId,
      pageNumber: input.pageNumber ?? null,
      sourceOfferId: input.sourceOfferId ?? null,
      sourceAnchor: input.sourceAnchor ?? null,
      stageCategory: input.stageCategory,
      requestPurpose: input.requestPurpose,
      modelId: input.modelId,
      modelVersion: input.modelVersion ?? input.modelId,
      promptVersion: input.promptVersion ?? null,
      schemaVersion: input.schemaVersion ?? null,
      apiProvider: 'cache',
      requestedTier: input.requestedTier,
      actualTier: input.actualTier ?? 'cache_hit',
      pricingAssumedTier: null,
      tierVerificationStatus: 'cache',
      startedAt: input.startedAt,
      completedAt: input.completedAt,
      durationMs: Math.max(0, input.durationMs),
      outcome: 'cache_hit',
      finishReason: input.finishReason ?? null,
      promptTokens: 0,
      responseTokens: 0,
      thinkingTokens: 0,
      cachedInputTokens: 0,
      totalTokens: 0,
      pricingEffectiveDate: pricingTier.effectiveDate,
      ratesApplied: null,
      usageStatus: 'cache_hit_zero',
      measuredCostUsd: 0,
      cacheHit: true,
      retryOfRequestId: input.retryOfRequestId ?? null,
      recoveryParentRequestId: input.recoveryParentRequestId ?? null,
      errorMessage: input.errorMessage ?? null,
      rawUsageMetadata: null
    };
  }

  const hasValidUsage =
    input.usageReported &&
    input.usage !== undefined &&
    input.usage.promptTokenCount !== undefined &&
    input.usage.promptTokenCount !== null;

  if (!hasValidUsage) {
    return {
      requestId: input.requestId,
      batchId: input.batchId,
      runId: input.runId,
      leafletId: input.leafletId,
      pageNumber: input.pageNumber ?? null,
      sourceOfferId: input.sourceOfferId ?? null,
      sourceAnchor: input.sourceAnchor ?? null,
      stageCategory: input.stageCategory,
      requestPurpose: input.requestPurpose,
      modelId: input.modelId,
      modelVersion: input.modelVersion ?? input.modelId,
      promptVersion: input.promptVersion ?? null,
      schemaVersion: input.schemaVersion ?? null,
      apiProvider: input.apiProvider,
      requestedTier: input.requestedTier,
      actualTier: input.actualTier ?? null,
      pricingAssumedTier,
      tierVerificationStatus,
      startedAt: input.startedAt,
      completedAt: input.completedAt,
      durationMs: Math.max(0, input.durationMs),
      outcome: input.outcome,
      finishReason: input.finishReason ?? null,
      promptTokens: 0,
      responseTokens: 0,
      thinkingTokens: 0,
      cachedInputTokens: 0,
      totalTokens: 0,
      pricingEffectiveDate: pricingTier.effectiveDate,
      ratesApplied: {
        inputPerMillion: pricingTier.inputPerMillion,
        outputPerMillion: pricingTier.outputPerMillion,
        thinkingPerMillion: pricingTier.thinkingPerMillion,
        cachedInputPerMillion: pricingTier.cachedInputPerMillion
      },
      usageStatus: 'unavailable_unknown',
      measuredCostUsd: null,
      cacheHit: false,
      retryOfRequestId: input.retryOfRequestId ?? null,
      recoveryParentRequestId: input.recoveryParentRequestId ?? null,
      errorMessage: input.errorMessage ?? null,
      rawUsageMetadata: input.rawUsageMetadata ?? null,
      fallbackActivated: Boolean(input.fallbackActivated),
      attemptNumber: input.attemptNumber,
      logicalOperationId: input.logicalOperationId ?? null,
      errorClassification: input.errorClassification ?? null
    };
  }

  const promptTokens = Math.max(0, input.usage!.promptTokenCount || 0);
  const rawRespTokens = Math.max(0, input.usage!.candidatesTokenCount || 0);
  const thinkingTokens = Math.max(0, input.usage!.thoughtsTokenCount ?? input.usage!.thinkingTokenCount ?? 0);
  const cachedInputTokens = Math.min(promptTokens, Math.max(0, input.usage!.cachedContentTokenCount || 0));
  const rawTotal = input.usage!.totalTokenCount;
  const visibleResponseTokens =
    typeof rawTotal === 'number' &&
    rawTotal > 0 &&
    thinkingTokens > 0 &&
    rawRespTokens >= thinkingTokens &&
    rawTotal === promptTokens + rawRespTokens
      ? Math.max(0, rawRespTokens - thinkingTokens)
      : rawRespTokens;
  const totalTokens =
    typeof rawTotal === 'number' && rawTotal > 0
      ? rawTotal
      : promptTokens + visibleResponseTokens + thinkingTokens;

  const costCalc = calculateGeminiCost(input.usage!, input.modelId, pricingAssumedTier, asOfDate);

  return {
    requestId: input.requestId,
    batchId: input.batchId,
    runId: input.runId,
    leafletId: input.leafletId,
    pageNumber: input.pageNumber ?? null,
    sourceOfferId: input.sourceOfferId ?? null,
    sourceAnchor: input.sourceAnchor ?? null,
    stageCategory: input.stageCategory,
    requestPurpose: input.requestPurpose,
    modelId: input.modelId,
    modelVersion: input.modelVersion ?? input.modelId,
    promptVersion: input.promptVersion ?? null,
    schemaVersion: input.schemaVersion ?? null,
    apiProvider: input.apiProvider,
    requestedTier: input.requestedTier,
    actualTier: input.actualTier ?? (input.rawUsageMetadata?.trafficType ? String(input.rawUsageMetadata.trafficType) : null),
    pricingAssumedTier,
    tierVerificationStatus,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
    durationMs: Math.max(0, input.durationMs),
    outcome: input.outcome,
    finishReason: input.finishReason ?? null,
    promptTokens,
    responseTokens: visibleResponseTokens,
    thinkingTokens,
    cachedInputTokens,
    totalTokens,
    pricingEffectiveDate: costCalc.effectiveDate,
    ratesApplied: {
      inputPerMillion: pricingTier.inputPerMillion,
      outputPerMillion: pricingTier.outputPerMillion,
      thinkingPerMillion: pricingTier.thinkingPerMillion,
      cachedInputPerMillion: pricingTier.cachedInputPerMillion
    },
    usageStatus: 'measured',
    measuredCostUsd: costCalc.totalCostUsd,
    cacheHit: false,
    retryOfRequestId: input.retryOfRequestId ?? null,
    recoveryParentRequestId: input.recoveryParentRequestId ?? null,
    errorMessage: input.errorMessage ?? null,
    rawUsageMetadata: input.rawUsageMetadata ?? null,
    fallbackActivated: Boolean(input.fallbackActivated),
    attemptNumber: input.attemptNumber,
    logicalOperationId: input.logicalOperationId ?? null,
    errorClassification: input.errorClassification ?? null
  };
}

export class GeminiCostLedgerService {
  private readonly activeIntegrityHoldsByPath = new Map<
    string,
    { reason: string; activatedAt: string; failedRequestIds?: string[] }
  >();

  constructor(private readonly batchesBaseDir?: string) {}

  public resolveLedgerPath(batchId: string, explicitLedgerPath?: string): string {
    if (explicitLedgerPath) return explicitLedgerPath;
    const base =
      this.batchesBaseDir ||
      join(
        process.cwd(),
        process.env.WIFRAN_OFFLINE_UAT === '1' || process.env.WIFRAN_DEV_UAT_HARNESS === '1'
          ? 'workspaces_uat/batches'
          : 'Extracts/batches'
      );
    return join(base, batchId, 'gemini-cost-ledger.json');
  }

  public resolveIntegrityHoldPath(batchId: string, explicitLedgerPath?: string): string {
    return `${this.resolveLedgerPath(batchId, explicitLedgerPath)}.integrity_hold.json`;
  }

  /**
   * Activates a durable batch-level financial integrity hold so every subsequent chargeable API
   * request (even $0.001) is blocked across restarts until financial integrity is explicitly restored.
   */
  public activateFinancialIntegrityHold(
    batchId: string,
    reason: string,
    explicitLedgerPath?: string,
    failedRequestIds?: string[]
  ): void {
    const ledgerPath = this.resolveLedgerPath(batchId, explicitLedgerPath);
    const holdPath = this.resolveIntegrityHoldPath(batchId, explicitLedgerPath);
    const activatedAt = new Date().toISOString();
    const holdReason = reason.startsWith('FINANCIAL_INTEGRITY_HOLD:')
      ? reason
      : `FINANCIAL_INTEGRITY_HOLD: ${reason}`;

    this.activeIntegrityHoldsByPath.set(ledgerPath, {
      reason: holdReason,
      activatedAt,
      failedRequestIds
    });

    try {
      writeJsonAtomic(holdPath, {
        schemaVersion: 'wifran.financial_integrity_hold/1.0',
        holdActive: true,
        batchId,
        reason: holdReason,
        failedRequestIds: failedRequestIds || [],
        activatedAt
      });
    } catch {
      // In-memory hold remains active if sidecar write fails (e.g. disk full / read-only)
    }

    try {
      if (existsSync(ledgerPath)) {
        const parsed = JSON.parse(readFileSync(ledgerPath, 'utf8')) as PersistedGeminiCostLedgerFile;
        if (parsed && Array.isArray(parsed.entries)) {
          parsed.ledgerIntegrityValid = false;
          parsed.ledgerIntegrityError = holdReason;
          parsed.lastCapStopReason = holdReason;
          parsed.updatedAt = activatedAt;
          writeJsonAtomic(ledgerPath, parsed);
        }
      }
    } catch {
      // Hold sidecar and memory map remain authoritative
    }
  }

  /**
   * Explicitly clears a financial integrity hold after settlement/ledger reconciliation.
   */
  public clearFinancialIntegrityHold(batchId: string, explicitLedgerPath?: string): void {
    const ledgerPath = this.resolveLedgerPath(batchId, explicitLedgerPath);
    const holdPath = this.resolveIntegrityHoldPath(batchId, explicitLedgerPath);
    this.activeIntegrityHoldsByPath.delete(ledgerPath);
    try {
      if (existsSync(holdPath)) {
        unlinkSync(holdPath);
      }
    } catch {
      // Ignore missing hold file
    }
    try {
      if (existsSync(ledgerPath)) {
        const parsed = JSON.parse(readFileSync(ledgerPath, 'utf8')) as PersistedGeminiCostLedgerFile;
        if (parsed && Array.isArray(parsed.entries)) {
          parsed.ledgerIntegrityValid = true;
          parsed.ledgerIntegrityError = null;
          parsed.updatedAt = new Date().toISOString();
          writeJsonAtomic(ledgerPath, parsed);
        }
      }
    } catch {
      // Ignore if ledger file is still corrupt
    }
  }

  public loadLedger(batchId: string, explicitLedgerPath?: string): PersistedGeminiCostLedgerFile {
    const filePath = this.resolveLedgerPath(batchId, explicitLedgerPath);
    const holdPath = this.resolveIntegrityHoldPath(batchId, explicitLedgerPath);

    let persistedHoldError: string | null = this.activeIntegrityHoldsByPath.get(filePath)?.reason ?? null;
    if (!persistedHoldError && existsSync(holdPath)) {
      try {
        const holdJson = JSON.parse(readFileSync(holdPath, 'utf8'));
        if (holdJson?.holdActive !== false) {
          persistedHoldError =
            typeof holdJson?.reason === 'string' && holdJson.reason.trim()
              ? holdJson.reason
              : `FINANCIAL_INTEGRITY_HOLD: Durable integrity hold active at ${holdPath}.`;
        }
      } catch (holdReadErr: any) {
        persistedHoldError = `FINANCIAL_INTEGRITY_HOLD: Corrupted integrity hold marker ${holdPath}: ${holdReadErr?.message || String(holdReadErr)}`;
      }
    }

    if (existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as PersistedGeminiCostLedgerFile;
        if (parsed && Array.isArray(parsed.entries)) {
          const isValid = !persistedHoldError && parsed.ledgerIntegrityValid !== false;
          const integrityErr = persistedHoldError ?? (isValid ? null : parsed.ledgerIntegrityError ?? 'Ledger integrity hold active.');
          return {
            schemaVersion: 'wifran.gemini_cost_ledger/1.0',
            batchId: parsed.batchId || batchId,
            latestRunId: parsed.latestRunId ?? null,
            updatedAt: parsed.updatedAt || new Date().toISOString(),
            auxiliaryPreventedRequestsCount:
              typeof parsed.auxiliaryPreventedRequestsCount === 'number' ? parsed.auxiliaryPreventedRequestsCount : 0,
            matchingPreventedRequestsCount:
              typeof parsed.matchingPreventedRequestsCount === 'number' ? parsed.matchingPreventedRequestsCount : 0,
            overallPreventedRequestsCount:
              typeof parsed.overallPreventedRequestsCount === 'number' ? parsed.overallPreventedRequestsCount : 0,
            lastCapStopReason: typeof parsed.lastCapStopReason === 'string' ? parsed.lastCapStopReason : integrityErr,
            pendingReservations: Array.isArray(parsed.pendingReservations) ? parsed.pendingReservations : [],
            ledgerIntegrityValid: isValid,
            ledgerIntegrityError: integrityErr,
            entries: parsed.entries
          };
        }
        return {
          schemaVersion: 'wifran.gemini_cost_ledger/1.0',
          batchId,
          latestRunId: null,
          updatedAt: new Date().toISOString(),
          auxiliaryPreventedRequestsCount: 0,
          pendingReservations: [],
          ledgerIntegrityValid: false,
          ledgerIntegrityError: persistedHoldError ?? `Cost ledger file ${filePath} has invalid structure (missing entries array).`,
          entries: []
        };
      } catch (err: any) {
        return {
          schemaVersion: 'wifran.gemini_cost_ledger/1.0',
          batchId,
          latestRunId: null,
          updatedAt: new Date().toISOString(),
          auxiliaryPreventedRequestsCount: 0,
          pendingReservations: [],
          ledgerIntegrityValid: false,
          ledgerIntegrityError:
            persistedHoldError ??
            `Cost ledger file ${filePath} is unreadable or corrupted: ${err?.message || String(err)}`,
          entries: []
        };
      }
    }
    return {
      schemaVersion: 'wifran.gemini_cost_ledger/1.0',
      batchId,
      latestRunId: null,
      updatedAt: new Date().toISOString(),
      auxiliaryPreventedRequestsCount: 0,
      pendingReservations: [],
      ledgerIntegrityValid: !persistedHoldError,
      ledgerIntegrityError: persistedHoldError,
      entries: []
    };
  }

  public isNextB1AttemptAuxiliary(
    batchId: string,
    leafletId: string,
    pageNumber?: number | null,
    explicitLedgerPath?: string,
    excludeReservationId?: string | null
  ): boolean {
    const ledger = this.loadLedger(batchId, explicitLedgerPath);
    if (ledger.ledgerIntegrityValid === false) return true;
    const targetPage = pageNumber ?? 'unknown';
    const hasExistingPrimaryEntry = ledger.entries.some(
      (e) =>
        !e.cacheHit &&
        e.stageCategory === 'b1_full_page' &&
        (e.leafletId || 'unknown') === (leafletId || 'unknown') &&
        (e.pageNumber ?? 'unknown') === targetPage &&
        isSingleEntryEligibleAsFirstPrimaryB1(e)
    );
    if (hasExistingPrimaryEntry) return true;
    const hasPendingPrimaryRes = (ledger.pendingReservations || []).some(
      (r) =>
        r.isPrimaryB1 &&
        (!excludeReservationId || r.reservationId !== excludeReservationId) &&
        (r.leafletId || 'unknown') === (leafletId || 'unknown') &&
        (r.pageNumber ?? 'unknown') === targetPage
    );
    return hasPendingPrimaryRes;
  }

  public getAuxiliaryBudgetStatus(
    batchId: string,
    options?: {
      auxiliaryCapUsd?: number;
      matchingCapUsd?: number;
      overallCapUsd?: number | null;
      explicitLedgerPath?: string;
    }
  ): {
    auxiliaryBudgetUsd: number;
    auxiliarySpentUsd: number;
    auxiliaryReservedUsd: number;
    auxiliaryUncertainExposureUsd: number;
    auxiliaryTotalExposureUsd: number;
    auxiliaryRemainingUsd: number;
    auxiliaryPreventedRequestsCount: number;
    auxiliaryBudgetExhausted: boolean;
    matchingBudgetUsd: number;
    matchingSpentUsd: number;
    matchingReservedUsd: number;
    matchingUncertainExposureUsd: number;
    matchingTotalExposureUsd: number;
    matchingRemainingUsd: number;
    matchingPreventedRequestsCount: number;
    matchingBudgetExhausted: boolean;
    ledgerIntegrityValid: boolean;
    ledgerIntegrityError: string | null;
    totalSpentUsd: number;
    totalUncertainExposureUsd: number;
    totalReservedUsd: number;
    totalExposureUsd: number;
    overallRemainingUsd: number | null;
    overallBudgetExhausted: boolean;
    overallPreventedRequestsCount: number;
    lastCapStopReason: string | null;
  } {
    const ledger = this.loadLedger(batchId, options?.explicitLedgerPath);
    const ledgerIntegrityValid = ledger.ledgerIntegrityValid !== false;
    const ledgerIntegrityError = ledger.ledgerIntegrityError ?? null;
    const auxiliaryBudgetUsd = options?.auxiliaryCapUsd ?? DEFAULT_AUXILIARY_AI_CAP_USD;
    const matchingBudgetUsd = options?.matchingCapUsd ?? DEFAULT_MATCHING_AI_CAP_USD;
    const primaryIds = computePrimaryB1RequestIds(ledger.entries);

    let auxiliarySpentUsd = 0;
    let auxiliaryUncertainExposureUsd = 0;
    let matchingSpentUsd = 0;
    let matchingUncertainExposureUsd = 0;
    let totalSpentUsd = 0;
    let totalUncertainExposureUsd = 0;
    for (const e of ledger.entries) {
      if (e.cacheHit) continue;
      const bucket = classifyLedgerEntryBudgetCategory(e, primaryIds);
      if (typeof e.measuredCostUsd === 'number') {
        totalSpentUsd += e.measuredCostUsd;
        if (bucket === 'auxiliary') {
          auxiliarySpentUsd += e.measuredCostUsd;
        } else if (bucket === 'matching') {
          matchingSpentUsd += e.measuredCostUsd;
        }
      } else if (e.usageStatus === 'unavailable_unknown' || e.measuredCostUsd == null) {
        const exp = estimateUncertainEntryExposureUsd(e);
        totalUncertainExposureUsd += exp;
        if (bucket === 'auxiliary') {
          auxiliaryUncertainExposureUsd += exp;
        } else if (bucket === 'matching') {
          matchingUncertainExposureUsd += exp;
        }
      }
    }

    let auxiliaryReservedUsd = 0;
    let matchingReservedUsd = 0;
    let totalReservedUsd = 0;
    for (const r of ledger.pendingReservations || []) {
      const rBucket = resolveReservationBudgetCategory(r);
      totalReservedUsd += r.estimatedCostUsd;
      if (rBucket === 'auxiliary') {
        auxiliaryReservedUsd += r.estimatedCostUsd;
      } else if (rBucket === 'matching') {
        matchingReservedUsd += r.estimatedCostUsd;
      }
    }

    auxiliarySpentUsd = round8(auxiliarySpentUsd);
    auxiliaryReservedUsd = round8(auxiliaryReservedUsd);
    auxiliaryUncertainExposureUsd = round8(auxiliaryUncertainExposureUsd);
    matchingSpentUsd = round8(matchingSpentUsd);
    matchingReservedUsd = round8(matchingReservedUsd);
    matchingUncertainExposureUsd = round8(matchingUncertainExposureUsd);
    totalSpentUsd = round8(totalSpentUsd);
    totalUncertainExposureUsd = round8(totalUncertainExposureUsd);
    totalReservedUsd = round8(totalReservedUsd);

    const auxiliaryTotalExposureUsd = round8(auxiliarySpentUsd + auxiliaryReservedUsd + auxiliaryUncertainExposureUsd);
    const auxiliaryRemainingUsd = ledgerIntegrityValid
      ? Math.max(0, round8(auxiliaryBudgetUsd - auxiliaryTotalExposureUsd))
      : 0;
    const matchingTotalExposureUsd = round8(matchingSpentUsd + matchingReservedUsd + matchingUncertainExposureUsd);
    const matchingRemainingUsd = ledgerIntegrityValid
      ? Math.max(0, round8(matchingBudgetUsd - matchingTotalExposureUsd))
      : 0;
    const totalExposureUsd = round8(totalSpentUsd + totalUncertainExposureUsd + totalReservedUsd);
    const overallCap = options?.overallCapUsd;
    const overallRemainingUsd =
      typeof overallCap === 'number' && Number.isFinite(overallCap) && overallCap > 0
        ? ledgerIntegrityValid
          ? Math.max(0, round8(overallCap - totalExposureUsd))
          : 0
        : null;
    const auxiliaryPreventedRequestsCount = ledger.auxiliaryPreventedRequestsCount ?? 0;
    const matchingPreventedRequestsCount = ledger.matchingPreventedRequestsCount ?? 0;
    const overallPreventedRequestsCount = ledger.overallPreventedRequestsCount ?? 0;
    return {
      auxiliaryBudgetUsd,
      auxiliarySpentUsd,
      auxiliaryReservedUsd,
      auxiliaryUncertainExposureUsd,
      auxiliaryTotalExposureUsd,
      auxiliaryRemainingUsd,
      auxiliaryPreventedRequestsCount,
      auxiliaryBudgetExhausted: !ledgerIntegrityValid || auxiliaryRemainingUsd <= 0,
      matchingBudgetUsd,
      matchingSpentUsd,
      matchingReservedUsd,
      matchingUncertainExposureUsd,
      matchingTotalExposureUsd,
      matchingRemainingUsd,
      matchingPreventedRequestsCount,
      matchingBudgetExhausted: !ledgerIntegrityValid || matchingRemainingUsd <= 0,
      ledgerIntegrityValid,
      ledgerIntegrityError,
      totalSpentUsd,
      totalUncertainExposureUsd,
      totalReservedUsd,
      totalExposureUsd,
      overallRemainingUsd,
      overallBudgetExhausted: !ledgerIntegrityValid || (overallRemainingUsd !== null && overallRemainingUsd <= 0),
      overallPreventedRequestsCount,
      lastCapStopReason: ledger.lastCapStopReason ?? null
    };
  }

  public recordAuxiliaryPreventedRequest(
    batchId: string,
    explicitLedgerPath?: string,
    blockedBy: 'auxiliary_cap' | 'matching_cap' | 'overall_cap' = 'auxiliary_cap',
    reason?: string
  ): number {
    const ledger = this.loadLedger(batchId, explicitLedgerPath);
    if (ledger.ledgerIntegrityValid === false) {
      return ledger.auxiliaryPreventedRequestsCount ?? 0;
    }
    if (blockedBy === 'matching_cap') {
      ledger.matchingPreventedRequestsCount = (ledger.matchingPreventedRequestsCount ?? 0) + 1;
    } else if (blockedBy === 'overall_cap') {
      ledger.overallPreventedRequestsCount = (ledger.overallPreventedRequestsCount ?? 0) + 1;
    } else {
      ledger.auxiliaryPreventedRequestsCount = (ledger.auxiliaryPreventedRequestsCount ?? 0) + 1;
    }
    if (reason) {
      ledger.lastCapStopReason = reason;
    }
    ledger.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.resolveLedgerPath(batchId, explicitLedgerPath), ledger);
    return blockedBy === 'matching_cap'
      ? ledger.matchingPreventedRequestsCount!
      : blockedBy === 'overall_cap'
        ? ledger.overallPreventedRequestsCount!
        : ledger.auxiliaryPreventedRequestsCount!;
  }

  public reserveAuxiliaryBudget(params: {
    batchId: string;
    estimatedCostUsd: number;
    operationName: string;
    leafletId?: string | null;
    pageNumber?: number | null;
    isPrimaryB1?: boolean;
    budgetCategory?: GeminiBudgetCategory;
    auxiliaryCapUsd?: number;
    matchingCapUsd?: number;
    overallCapUsd?: number | null;
    explicitLedgerPath?: string;
  }): {
    allowed: boolean;
    reservationId?: string;
    blockedBy?: 'auxiliary_cap' | 'matching_cap' | 'overall_cap' | 'ledger_corrupt';
    reason?: string;
    budgetCategory: GeminiBudgetCategory;
    auxiliarySpentUsd: number;
    auxiliaryReservedUsd: number;
    auxiliaryRemainingUsd: number;
    matchingSpentUsd: number;
    matchingReservedUsd: number;
    matchingRemainingUsd: number;
    overallRemainingUsd: number | null;
  } {
    const est = Math.max(0, round8(params.estimatedCostUsd));
    const opLower = (params.operationName || '').toLowerCase();
    // Enforce purpose-based classification: matching operations cannot evade the matching cap
    // by passing isPrimaryB1 or generic category flags.
    const budgetCategory: GeminiBudgetCategory =
      params.budgetCategory === 'matching' ||
      opLower.startsWith('catalog_matching') ||
      opLower.startsWith('matching:')
        ? 'matching'
        : params.isPrimaryB1 && !opLower.includes('retry') && !opLower.includes('fallback') && !opLower.includes('split')
          ? 'primary_b1'
          : 'auxiliary';

    const status = this.getAuxiliaryBudgetStatus(params.batchId, {
      auxiliaryCapUsd: params.auxiliaryCapUsd,
      matchingCapUsd: params.matchingCapUsd,
      overallCapUsd: params.overallCapUsd,
      explicitLedgerPath: params.explicitLedgerPath
    });

    if (!status.ledgerIntegrityValid) {
      const reason =
        status.ledgerIntegrityError ||
        'AUXILIARY_LEDGER_INTEGRITY_ERROR: Cannot establish cost accounting integrity; refusing chargeable dispatch.';
      return {
        allowed: false,
        blockedBy: 'ledger_corrupt',
        reason,
        budgetCategory,
        auxiliarySpentUsd: status.auxiliarySpentUsd,
        auxiliaryReservedUsd: status.auxiliaryReservedUsd,
        auxiliaryRemainingUsd: 0,
        matchingSpentUsd: status.matchingSpentUsd,
        matchingReservedUsd: status.matchingReservedUsd,
        matchingRemainingUsd: 0,
        overallRemainingUsd: 0
      };
    }

    // §3.1 Overall batch authorization applies to EVERY chargeable category including Primary B1.
    if (status.overallRemainingUsd !== null && est > status.overallRemainingUsd + 1e-9) {
      const reason = `OVERALL_BUDGET_CAP_REACHED: Remaining overall batch budget ($${status.overallRemainingUsd.toFixed(4)}) is below conservative reservation ($${est.toFixed(4)}) for ${params.operationName}.`;
      this.recordAuxiliaryPreventedRequest(params.batchId, params.explicitLedgerPath, 'overall_cap', reason);
      return {
        allowed: false,
        blockedBy: 'overall_cap',
        reason,
        budgetCategory,
        auxiliarySpentUsd: status.auxiliarySpentUsd,
        auxiliaryReservedUsd: status.auxiliaryReservedUsd,
        auxiliaryRemainingUsd: status.auxiliaryRemainingUsd,
        matchingSpentUsd: status.matchingSpentUsd,
        matchingReservedUsd: status.matchingReservedUsd,
        matchingRemainingUsd: status.matchingRemainingUsd,
        overallRemainingUsd: status.overallRemainingUsd
      };
    }

    if (budgetCategory === 'auxiliary' && (est > status.auxiliaryRemainingUsd + 1e-9 || status.auxiliaryBudgetExhausted)) {
      const reason = `AUXILIARY_AI_CAP_EXCEEDED: Per-batch auxiliary AI budget ($${status.auxiliaryBudgetUsd.toFixed(4)}) reached (spent $${status.auxiliarySpentUsd.toFixed(4)}, reserved/uncertain $${(status.auxiliaryReservedUsd + status.auxiliaryUncertainExposureUsd).toFixed(4)}, est $${est.toFixed(4)} for ${params.operationName}).`;
      this.recordAuxiliaryPreventedRequest(params.batchId, params.explicitLedgerPath, 'auxiliary_cap', reason);
      return {
        allowed: false,
        blockedBy: 'auxiliary_cap',
        reason,
        budgetCategory,
        auxiliarySpentUsd: status.auxiliarySpentUsd,
        auxiliaryReservedUsd: status.auxiliaryReservedUsd,
        auxiliaryRemainingUsd: status.auxiliaryRemainingUsd,
        matchingSpentUsd: status.matchingSpentUsd,
        matchingReservedUsd: status.matchingReservedUsd,
        matchingRemainingUsd: status.matchingRemainingUsd,
        overallRemainingUsd: status.overallRemainingUsd
      };
    }

    if (budgetCategory === 'matching' && (est > status.matchingRemainingUsd + 1e-9 || status.matchingBudgetExhausted)) {
      const reason = `PRODUCT_MATCHING_CAP_EXCEEDED: Per-batch AI product matching budget ($${status.matchingBudgetUsd.toFixed(4)}) reached (spent $${status.matchingSpentUsd.toFixed(4)}, reserved/uncertain $${(status.matchingReservedUsd + status.matchingUncertainExposureUsd).toFixed(4)}, est $${est.toFixed(4)} for ${params.operationName}).`;
      this.recordAuxiliaryPreventedRequest(params.batchId, params.explicitLedgerPath, 'matching_cap', reason);
      return {
        allowed: false,
        blockedBy: 'matching_cap',
        reason,
        budgetCategory,
        auxiliarySpentUsd: status.auxiliarySpentUsd,
        auxiliaryReservedUsd: status.auxiliaryReservedUsd,
        auxiliaryRemainingUsd: status.auxiliaryRemainingUsd,
        matchingSpentUsd: status.matchingSpentUsd,
        matchingReservedUsd: status.matchingReservedUsd,
        matchingRemainingUsd: status.matchingRemainingUsd,
        overallRemainingUsd: status.overallRemainingUsd
      };
    }

    const prefix = budgetCategory === 'matching' ? 'matchres' : budgetCategory === 'primary_b1' ? 'b1res' : 'auxres';
    const reservationId = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const ledger = this.loadLedger(params.batchId, params.explicitLedgerPath);
    ledger.pendingReservations = ledger.pendingReservations || [];
    ledger.pendingReservations.push({
      reservationId,
      estimatedCostUsd: est,
      operationName: params.operationName,
      leafletId: params.leafletId ?? null,
      pageNumber: params.pageNumber ?? null,
      isPrimaryB1: budgetCategory === 'primary_b1',
      budgetCategory,
      createdAt: new Date().toISOString()
    });
    ledger.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.resolveLedgerPath(params.batchId, params.explicitLedgerPath), ledger);

    return {
      allowed: true,
      reservationId,
      budgetCategory,
      auxiliarySpentUsd: status.auxiliarySpentUsd,
      auxiliaryReservedUsd: round8(status.auxiliaryReservedUsd + (budgetCategory === 'auxiliary' ? est : 0)),
      auxiliaryRemainingUsd:
        budgetCategory === 'auxiliary'
          ? Math.max(0, round8(status.auxiliaryRemainingUsd - est))
          : status.auxiliaryRemainingUsd,
      matchingSpentUsd: status.matchingSpentUsd,
      matchingReservedUsd: round8(status.matchingReservedUsd + (budgetCategory === 'matching' ? est : 0)),
      matchingRemainingUsd:
        budgetCategory === 'matching'
          ? Math.max(0, round8(status.matchingRemainingUsd - est))
          : status.matchingRemainingUsd,
      overallRemainingUsd:
        status.overallRemainingUsd !== null ? Math.max(0, round8(status.overallRemainingUsd - est)) : null
    };
  }

  public releaseAuxiliaryReservation(batchId: string, reservationId?: string | null, explicitLedgerPath?: string): void {
    if (!reservationId) return;
    const ledger = this.loadLedger(batchId, explicitLedgerPath);
    if (ledger.ledgerIntegrityValid === false) return;
    const prevLen = (ledger.pendingReservations || []).length;
    ledger.pendingReservations = (ledger.pendingReservations || []).filter((r) => r.reservationId !== reservationId);
    if (ledger.pendingReservations.length !== prevLen) {
      ledger.updatedAt = new Date().toISOString();
      writeJsonAtomic(this.resolveLedgerPath(batchId, explicitLedgerPath), ledger);
    }
  }

  public setLatestRunId(batchId: string, runId: string, explicitLedgerPath?: string): void {
    const ledger = this.loadLedger(batchId, explicitLedgerPath);
    if (ledger.ledgerIntegrityValid === false) return;
    ledger.latestRunId = runId;
    ledger.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.resolveLedgerPath(batchId, explicitLedgerPath), ledger);
  }

  /**
   * Idempotently inserts or updates a ledger entry by `requestId` so retries/resumes/reopens
   * never double count the same API invocation, and atomically reconciles any matching reservation.
   */
  public recordEntry(
    entry: GeminiUsageLedgerEntry,
    explicitLedgerPath?: string,
    options?: { resolveReservationId?: string | null; reservedEstimatedCostUsd?: number | null }
  ): PersistedGeminiCostLedgerFile {
    return this.recordEntries([entry], explicitLedgerPath, {
      resolveReservationId: options?.resolveReservationId,
      reservedEstimatedCostUsd: options?.reservedEstimatedCostUsd
    });
  }

  public recordEntries(
    entries: GeminiUsageLedgerEntry[],
    explicitLedgerPath?: string,
    options?: { updateLatestRunId?: boolean; resolveReservationId?: string | null; reservedEstimatedCostUsd?: number | null }
  ): PersistedGeminiCostLedgerFile {
    if (entries.length === 0) {
      return this.loadLedger('unknown', explicitLedgerPath);
    }
    const batchId = entries[0].batchId;
    const ledger = this.loadLedger(batchId, explicitLedgerPath);
    if (ledger.ledgerIntegrityValid === false) {
      // Preserve corrupt ledger intact for forensics rather than overwriting
      return ledger;
    }
    let fallbackReservedEst = options?.reservedEstimatedCostUsd ?? null;
    if (options?.resolveReservationId && Array.isArray(ledger.pendingReservations)) {
      const matched = ledger.pendingReservations.find((r) => r.reservationId === options.resolveReservationId);
      if (matched && fallbackReservedEst == null) {
        fallbackReservedEst = matched.estimatedCostUsd;
      }
      ledger.pendingReservations = ledger.pendingReservations.filter(
        (r) => r.reservationId !== options.resolveReservationId
      );
    }
    const byId = new Map<string, GeminiUsageLedgerEntry>();
    for (const existing of ledger.entries) {
      byId.set(existing.requestId, existing);
    }
    for (const next of entries) {
      const existing = byId.get(next.requestId);
      const resolvedReservedEst =
        next.reservedEstimatedCostUsd ??
        existing?.reservedEstimatedCostUsd ??
        (next.usageStatus === 'unavailable_unknown' && typeof fallbackReservedEst === 'number'
          ? fallbackReservedEst
          : undefined);
      if (existing?.usageStatus === 'measured' && next.usageStatus !== 'measured') {
        byId.set(next.requestId, {
          ...existing,
          ...(resolvedReservedEst != null ? { reservedEstimatedCostUsd: resolvedReservedEst } : {})
        });
      } else {
        const enrichedNext: GeminiUsageLedgerEntry =
          resolvedReservedEst != null
            ? { ...next, reservedEstimatedCostUsd: resolvedReservedEst }
            : next;
        byId.set(next.requestId, enrichedNext);
      }
      const isSubOperationRunId =
        next.runId.startsWith('vision_') ||
        next.runId.includes(':recovery:') ||
        next.runId.includes(':matching:');
      if (next.runId && (options?.updateLatestRunId ?? true) && !isSubOperationRunId) {
        ledger.latestRunId = next.runId;
      }
    }
    ledger.entries = Array.from(byId.values());
    ledger.updatedAt = new Date().toISOString();
    try {
      writeJsonAtomic(this.resolveLedgerPath(batchId, explicitLedgerPath), ledger);
    } catch (writeErr: any) {
      const holdReason = `Settlement persistence failed for ${batchId} (${entries.map((e) => e.requestId).join(', ')}): ${writeErr?.message || String(writeErr)}`;
      this.activateFinancialIntegrityHold(
        batchId,
        holdReason,
        explicitLedgerPath,
        entries.map((e) => e.requestId)
      );
      if (writeErr && typeof writeErr === 'object') {
        writeErr.settlementFailed = true;
        writeErr.physicalAttemptDispatched = true;
      }
      throw writeErr;
    }
    return ledger;
  }

  /**
   * Idempotently reconciles historical unledgered Gemini API responses from preserved
   * archives (e.g. pre-ledger MAX_TOKENS attempts) into gemini-cost-ledger.json.
   *
   * Safeguards:
   * 1. Preserves archive files strictly read-only: NEVER mutates or deletes original files.
   * 2. Deterministic requestIds ensure idempotence: repeated reopens/resumes never double-count.
   * 3. Accurately calculates Gemini Flex/Standard cost using token metadata recorded in raw response.
   */
  public reconcileHistoricalArchives(
    batchId: string,
    leaflets: Array<{
      leafletId: string;
      workspacePath?: string;
      model?: string;
      executionMode?: 'flex' | 'standard';
      pagesToProcess?: number[];
    }>,
    explicitLedgerPath?: string
  ): { reconciledCount: number; ledger: PersistedGeminiCostLedgerFile } {
    const ledger = this.loadLedger(batchId, explicitLedgerPath);
    const existingRequestIds = new Set(ledger.entries.map((e) => e.requestId));
    const newEntries: GeminiUsageLedgerEntry[] = [];

    for (const leaflet of leaflets || []) {
      if (!leaflet.workspacePath || !existsSync(leaflet.workspacePath)) continue;
      const archiveDir = join(leaflet.workspacePath, 'hybrid_v3_archive');
      if (!existsSync(archiveDir)) continue;

      let files: string[] = [];
      try {
        files = readdirSync(archiveDir);
      } catch {
        continue;
      }

      for (const fileName of files) {
        if (!fileName.endsWith('.raw.json')) continue;
        const filePath = join(archiveDir, fileName);
        try {
          const raw = JSON.parse(readFileSync(filePath, 'utf8'));
          const usageMeta = raw.usageMetadataRaw;
          if (
            !usageMeta ||
            typeof usageMeta !== 'object' ||
            typeof usageMeta.promptTokenCount !== 'number'
          ) {
            continue;
          }

          const fileBase = fileName.replace(/\.raw\.json$/, '');
          const deterministicRequestId = `${batchId}:${leaflet.leafletId}:archive:${fileBase}`;

          if (existingRequestIds.has(deterministicRequestId)) {
            continue;
          }

          // Batch page boundary guard: if the leaflet targets specific pages, do NOT reconcile unselected pages
          const rawPageNum = typeof raw.pageNumber === 'number' && Number.isFinite(raw.pageNumber) ? raw.pageNumber : null;
          if (
            rawPageNum !== null &&
            Array.isArray(leaflet.pagesToProcess) &&
            leaflet.pagesToProcess.length > 0 &&
            !leaflet.pagesToProcess.includes(rawPageNum)
          ) {
            continue;
          }

          const rawStageCategory: GeminiUsageStageCategory =
            raw.stageCategory ||
            (raw.requestKind === 'card_crop'
              ? 'b2_selective_crop'
              : raw.requestKind === 'page_context'
                ? 'other_gemini'
                : 'b1_full_page');
          const rawFinish = raw.finishReason ? String(raw.finishReason) : null;
          const expectedOutcome: GeminiUsageOutcome =
            rawFinish === 'MAX_TOKENS'
              ? 'truncated_max_tokens'
              : rawFinish && rawFinish !== 'STOP'
                ? 'failed'
                : 'success';

          // Check if an existing entry already covers this exact invocation to prevent duplication
          const isAlreadyCovered = ledger.entries.some((e) => {
            if (e.leafletId !== leaflet.leafletId) return false;
            if (e.stageCategory !== rawStageCategory) return false;
            if (rawPageNum !== null && e.pageNumber != null && e.pageNumber !== rawPageNum) return false;
            if (e.promptTokens !== usageMeta.promptTokenCount) return false;
            const rawThoughts = usageMeta.thoughtsTokenCount ?? usageMeta.thinkingTokenCount ?? 0;
            if (typeof e.thinkingTokens === 'number' && e.thinkingTokens !== rawThoughts) return false;
            const rawCand = usageMeta.candidatesTokenCount || 0;
            const respMatch =
              e.responseTokens === rawCand ||
              e.responseTokens === Math.max(0, rawCand - rawThoughts);
            if (!respMatch) return false;
            const outcomeMatch =
              e.outcome === expectedOutcome ||
              (expectedOutcome === 'truncated_max_tokens' && e.outcome === 'failed');
            return outcomeMatch;
          });
          if (isAlreadyCovered) {
            continue;
          }

          // Determine page number if available from raw archive or checkpoints
          let pageNumber: number | null = rawPageNum;
          if (pageNumber === null) {
            const checkpointDir = join(leaflet.workspacePath, 'hybrid_v3_checkpoints');
            if (existsSync(checkpointDir)) {
              try {
                const cpFiles = readdirSync(checkpointDir).filter((f) => f.endsWith('.checkpoint.json'));
                if (cpFiles.length === 1) {
                  const match = cpFiles[0].match(/page_(\d+)\.checkpoint\.json/);
                  if (match) pageNumber = Number(match[1]);
                }
              } catch {
                // Non-fatal
              }
            }
          }

          const model = raw.model || leaflet.model || 'gemini-3.8-flash';
          const rawRequestedTier = raw.requestedTier || raw.tier;
          const tier: 'flex' | 'standard' =
            rawRequestedTier === 'standard' || usageMeta.trafficType === 'ON_DEMAND_STANDARD'
              ? 'standard'
              : 'flex';
          const actualTier =
            raw.actualTier ??
            (usageMeta.trafficType === 'ON_DEMAND_FLEX'
              ? 'flex'
              : usageMeta.trafficType
                ? String(usageMeta.trafficType)
                : null);
          const isFailed = Boolean(rawFinish && rawFinish !== 'STOP') || Boolean(raw.errorMessage);
          const outcome: GeminiUsageOutcome = isFailed ? 'failed' : 'success';
          const stageCategory: GeminiUsageStageCategory = rawStageCategory;
          const requestPurpose =
            rawFinish === 'MAX_TOKENS'
              ? 'b1_full_page_max_tokens'
              : raw.requestPurpose ||
                (stageCategory === 'b1_full_page'
                  ? 'b1_full_page'
                  : stageCategory === 'b2_selective_crop'
                    ? 'b2_selective_crop'
                    : 'page_context_verify');

          let startedAt: string;
          let completedAt: string;
          try {
            const st = statSync(filePath);
            completedAt = st.mtime.toISOString();
            const dur = typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs > 0
              ? raw.durationMs
              : 60000;
            startedAt = new Date(st.mtimeMs - dur).toISOString();
          } catch {
            completedAt = new Date().toISOString();
            startedAt = completedAt;
          }

          const resolvedProvider: 'vertex_ai' | 'gemini_developer' | 'mock' =
            raw.apiProvider === 'gemini_developer' || raw.apiProvider === 'mock' || raw.apiProvider === 'vertex_ai'
              ? raw.apiProvider
              : 'vertex_ai';

          const entry = buildLedgerEntryFromProviderCall({
            requestId: deterministicRequestId,
            batchId,
            runId: `historical_archive_${leaflet.leafletId}`,
            leafletId: leaflet.leafletId,
            pageNumber,
            sourceOfferId: raw.sourceOfferId ?? null,
            sourceAnchor:
              stageCategory === 'b2_selective_crop' && raw.sourceOfferId
                ? `crop:${raw.sourceOfferId}`
                : pageNumber != null
                  ? `page:${pageNumber}`
                  : null,
            stageCategory,
            requestPurpose,
            modelId: model,
            modelVersion: model,
            promptVersion: typeof raw.promptVersion === 'string' && raw.promptVersion.trim() ? raw.promptVersion.trim() : null,
            schemaVersion: typeof raw.schemaVersion === 'string' && raw.schemaVersion.trim() ? raw.schemaVersion.trim() : null,
            apiProvider: resolvedProvider,
            requestedTier: tier,
            actualTier,
            startedAt,
            completedAt,
            durationMs:
              typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
                ? raw.durationMs
                : 60000,
            outcome,
            finishReason: rawFinish || (isFailed ? 'FAILED' : 'STOP'),
            cacheHit: false,
            usageReported: true,
            usage: {
              promptTokenCount: usageMeta.promptTokenCount,
              candidatesTokenCount: usageMeta.candidatesTokenCount,
              thoughtsTokenCount: usageMeta.thoughtsTokenCount ?? usageMeta.thinkingTokenCount,
              totalTokenCount: usageMeta.totalTokenCount,
              cachedContentTokenCount: usageMeta.cachedContentTokenCount
            },
            rawUsageMetadata: usageMeta,
            fallbackActivated: Boolean(raw.isFallback),
            errorMessage:
              raw.errorMessage ||
              (rawFinish === 'MAX_TOKENS'
                ? 'Model finished with non-STOP finishReason=MAX_TOKENS; refusing partial/truncated JSON.'
                : null)
          });

          newEntries.push(entry);
          existingRequestIds.add(deterministicRequestId);
        } catch {
          // Non-fatal error reading single archive file
        }
      }
    }

    if (newEntries.length > 0) {
      const updatedLedger = this.recordEntries(newEntries, explicitLedgerPath, { updateLatestRunId: false });
      return { reconciledCount: newEntries.length, ledger: updatedLedger };
    }

    return { reconciledCount: 0, ledger };
  }

  public computeCostSummary(params: {
    batchId: string;
    entries?: GeminiUsageLedgerEntry[];
    manifest?: BatchManifest | null;
    offers?: Array<{ batchOfferKey: string; sourceOfferId: string; leafletId: string; sourcePage: number }>;
    explicitLedgerPath?: string;
    latestRunIdOverride?: string | null;
  }): BatchExtractionCostSummary {
    const ledger = this.loadLedger(params.batchId, params.explicitLedgerPath);
    const entries = params.entries && params.entries.length > 0 ? params.entries : ledger.entries;
    const isSubStepRunId = (rid: string | null | undefined): boolean =>
      Boolean(rid && (rid.startsWith('vision_') || rid.includes(':recovery:') || rid.includes(':matching:')));
    let latestRunId = params.latestRunIdOverride ?? ledger.latestRunId;
    if (isSubStepRunId(latestRunId)) {
      const latestBatchSessionEntry = [...entries]
        .reverse()
        .find((e) => !e.cacheHit && !e.runId.startsWith('historical_archive_') && !isSubStepRunId(e.runId));
      if (latestBatchSessionEntry) {
        latestRunId = latestBatchSessionEntry.runId;
      }
    }
    const latestSessionStartMs = (() => {
      if (!latestRunId) return null;
      const sessionTimes = entries
        .filter((e) => e.runId === latestRunId && e.startedAt)
        .map((e) => Date.parse(e.startedAt))
        .filter((ms) => Number.isFinite(ms));
      return sessionTimes.length > 0 ? Math.min(...sessionTimes) : null;
    })();

    const categoryBreakdown = emptyBreakdown();
    let totalMeasuredCostUsd = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalThinkingTokens = 0;
    let totalCachedInputTokens = 0;
    let totalApiCalls = 0;
    let cacheHitCallsCount = 0;
    let failedOrRetriedApiCalls = 0;
    let failedAndRetriedMeasuredUsd = 0;
    let failedAndRetriedUnknownCount = 0;
    let unknownCostRequestsCount = 0;
    let priorSessionsCostUsd = 0;
    let latestSessionCostUsd = 0;

    const perLeafletMap = new Map<string, PerLeafletCostSummary>();
    for (const l of params.manifest?.leaflets || []) {
      perLeafletMap.set(l.leafletId, {
        leafletId: l.leafletId,
        fileName: l.fileName,
        pagesAttempted: 0,
        pagesCompleted: l.pagesProcessed || 0,
        offersExtracted: l.offersCount || 0,
        apiCallsCount: 0,
        failedOrRetriedCallsCount: 0,
        unknownCostCallsCount: 0,
        measuredCostUsd: 0,
        priorSessionsCostUsd: 0,
        latestSessionCostUsd: 0,
        categoryBreakdown: emptyBreakdown()
      });
    }

    const pageAttemptSetByLeaflet = new Map<string, Set<number>>();
    const perPageMap = new Map<string, PerPageCostSummary>();

    const getOrCreateLeaflet = (leafletId: string): PerLeafletCostSummary => {
      let row = perLeafletMap.get(leafletId);
      if (!row) {
        row = {
          leafletId,
          fileName: leafletId === 'batch' ? 'Batch-Level (Matching / Shared)' : leafletId,
          pagesAttempted: 0,
          pagesCompleted: 0,
          offersExtracted: 0,
          apiCallsCount: 0,
          failedOrRetriedCallsCount: 0,
          unknownCostCallsCount: 0,
          measuredCostUsd: 0,
          priorSessionsCostUsd: 0,
          latestSessionCostUsd: 0,
          categoryBreakdown: emptyBreakdown()
        };
        perLeafletMap.set(leafletId, row);
      }
      return row;
    };

    const getOrCreatePage = (leafletId: string, pageNumber: number): PerPageCostSummary => {
      const key = `${leafletId}::${pageNumber}`;
      let p = perPageMap.get(key);
      if (!p) {
        p = {
          leafletId,
          pageNumber,
          completed: false,
          offersExtracted: 0,
          apiCallsCount: 0,
          failedOrRetriedCallsCount: 0,
          unknownCostCallsCount: 0,
          measuredCostUsd: 0,
          b1CostUsd: 0,
          b2CostUsd: 0,
          recoveryCostUsd: 0,
          otherCostUsd: 0,
          metadataCostUsd: 0,
          metadataCallsCount: 0,
          b2CallsCount: 0,
          recoveryCallsCount: 0,
          fallbackAttempts: 0
        };
        perPageMap.set(key, p);
      }
      return p;
    };

    const effectiveEntryDurationMs = (e: GeminiUsageLedgerEntry): number => {
      const recorded = typeof e.durationMs === 'number' && Number.isFinite(e.durationMs) ? e.durationMs : 0;
      if (
        (recorded === 1000 || recorded <= 0) &&
        e.startedAt &&
        e.completedAt
      ) {
        const sMs = Date.parse(e.startedAt);
        const cMs = Date.parse(e.completedAt);
        if (Number.isFinite(sMs) && Number.isFinite(cMs) && cMs - sMs > 2000) {
          return cMs - sMs;
        }
      }
      return recorded;
    };

    const perPageRetryCounters = new Map<
      string,
      { b1OriginalOrRetryCalls: number; explicitRetries: number; fallbackAttempts: number }
    >();
    const bumpPageRetryCounters = (leafletId: string, pageNumber: number, e: GeminiUsageLedgerEntry) => {
      const pk = `${leafletId}::${pageNumber}`;
      const c = perPageRetryCounters.get(pk) || {
        b1OriginalOrRetryCalls: 0,
        explicitRetries: 0,
        fallbackAttempts: 0
      };
      const isRecoveryEntry =
        Boolean(e.recoveryParentRequestId) ||
        e.requestPurpose === 'hydrogen_high_conflict_resolution' ||
        e.requestPurpose === 'b1_max_tokens_split_half' ||
        e.requestId.includes(':recovery:');

      if (e.stageCategory === 'b1_full_page' && !isRecoveryEntry) {
        c.b1OriginalOrRetryCalls++;
      }
      if (e.fallbackActivated && e.stageCategory === 'b1_full_page' && !isRecoveryEntry) {
        c.fallbackAttempts++;
      }
      if (
        Boolean(e.retryOfRequestId) ||
        (e.stageCategory === 'b1_full_page' &&
          !isRecoveryEntry &&
          ((typeof e.attemptNumber === 'number' && e.attemptNumber > 1) || Boolean(e.fallbackActivated)))
      ) {
        c.explicitRetries++;
      }
      perPageRetryCounters.set(pk, c);
    };

    // Count completed pages and offers by page when available
    const offersByPageKey = new Map<string, Array<{ batchOfferKey: string; sourceOfferId: string; leafletId: string; sourcePage: number }>>();
    if (params.offers && params.offers.length > 0) {
      for (const off of params.offers) {
        const pk = `${off.leafletId}::${off.sourcePage}`;
        const arr = offersByPageKey.get(pk) || [];
        arr.push(off);
        offersByPageKey.set(pk, arr);
        const pg = getOrCreatePage(off.leafletId, off.sourcePage);
        pg.completed = true;
        pg.offersExtracted = arr.length;
        pg.status = 'completed';
      }
    } else if (params.manifest?.leaflets) {
      for (const leaflet of params.manifest.leaflets) {
        if (!leaflet.workspacePath || !existsSync(leaflet.workspacePath)) continue;

        // 1. Read staged-draft.json if present to count active extracted offers per page
        const draftPath = join(leaflet.workspacePath, 'staged-draft.json');
        const draftOffersByPage = new Map<number, number>();
        if (existsSync(draftPath)) {
          try {
            const draft = JSON.parse(readFileSync(draftPath, 'utf8'));
            if (Array.isArray(draft.items)) {
              for (const it of draft.items) {
                const pn = typeof it.pageNumber === 'number' ? it.pageNumber : 1;
                draftOffersByPage.set(pn, (draftOffersByPage.get(pn) || 0) + 1);
              }
            }
          } catch {
            // Non-fatal
          }
        }

        // 2. Read leaflet_v3_progress.json
        const progressPath = join(leaflet.workspacePath, 'hybrid_v3_checkpoints', 'leaflet_v3_progress.json');
        let completedPageList: number[] = [];
        let failedPageMap: Record<number, { attempts?: number; lastError?: string; category?: string }> = {};
        if (existsSync(progressPath)) {
          try {
            const prog = JSON.parse(readFileSync(progressPath, 'utf8'));
            if (Array.isArray(prog.completedPages)) completedPageList = prog.completedPages;
            if (prog.failedPages && typeof prog.failedPages === 'object') failedPageMap = prog.failedPages;
          } catch {
            // Non-fatal
          }
        }

        // 3. Inspect target pages or known pages
        const allPages = new Set<number>([
          ...(leaflet.pagesToProcess || []),
          ...completedPageList,
          ...Object.keys(failedPageMap).map((k) => Number.parseInt(k, 10))
        ]);

        for (const p of allPages) {
          if (!Number.isFinite(p) || p <= 0) continue;
          const pg = getOrCreatePage(leaflet.leafletId, p);
          const resultJsonPath = join(leaflet.workspacePath, 'results', `page_${p}.v3.json`);

          if (completedPageList.includes(p) || existsSync(resultJsonPath)) {
            pg.completed = true;
            pg.offersExtracted = draftOffersByPage.get(p) || 0;
            pg.status = 'completed';
          } else if (failedPageMap[p]) {
            pg.completed = false;
            pg.offersExtracted = 0;
            const fail = failedPageMap[p];
            pg.status =
              fail.category === 'capacity_unavailable' ||
              fail.lastError?.includes('503') ||
              fail.lastError?.includes('high demand') ||
              fail.lastError?.includes('UNAVAILABLE')
                ? 'capacity_unavailable'
                : fail.category === 'deadline_exceeded' ||
                  fail.lastError?.includes('504') ||
                  fail.lastError?.includes('DEADLINE_EXCEEDED') ||
                  fail.lastError?.includes('Deadline Exceeded')
                  ? 'deadline_exceeded'
                  : 'failed';
          } else {
            pg.completed = false;
            pg.offersExtracted = 0;
            pg.status = 'not_attempted';
          }
        }
      }
    }

    for (const e of entries) {
      const lSum = getOrCreateLeaflet(e.leafletId || 'batch');
      const isExtractionPageEntry =
        e.stageCategory === 'b1_full_page' || e.stageCategory === 'b2_selective_crop';
      const hasKnownExtractionPage =
        typeof e.pageNumber === 'number' &&
        Number.isFinite(e.pageNumber) &&
        e.leafletId !== 'batch' &&
        (isExtractionPageEntry || perPageMap.has(`${e.leafletId}::${e.pageNumber}`));

      if (typeof e.pageNumber === 'number' && Number.isFinite(e.pageNumber) && isExtractionPageEntry) {
        const s = pageAttemptSetByLeaflet.get(lSum.leafletId) || new Set<number>();
        s.add(e.pageNumber);
        pageAttemptSetByLeaflet.set(lSum.leafletId, s);
      }

      if (e.cacheHit || e.usageStatus === 'cache_hit_zero') {
        cacheHitCallsCount++;
        continue;
      }

      totalApiCalls++;
      lSum.apiCallsCount++;
      totalInputTokens += e.promptTokens || 0;
      totalOutputTokens += e.responseTokens || 0;
      totalThinkingTokens += e.thinkingTokens || 0;
      totalCachedInputTokens += e.cachedInputTokens || 0;

      const isFailedOrRetried =
        e.outcome !== 'success' || Boolean(e.retryOfRequestId) || Boolean(e.recoveryParentRequestId);
      if (isFailedOrRetried) {
        failedOrRetriedApiCalls++;
        lSum.failedOrRetriedCallsCount++;
      }

      const isUnknown = e.usageStatus === 'unavailable_unknown' || e.measuredCostUsd === null;
      const costVal = isUnknown ? 0 : (e.measuredCostUsd || 0);

      if (isUnknown) {
        unknownCostRequestsCount++;
        lSum.unknownCostCallsCount++;
        if (isFailedOrRetried) failedAndRetriedUnknownCount++;
      } else {
        totalMeasuredCostUsd = round8(totalMeasuredCostUsd + costVal);
        categoryBreakdown[e.stageCategory] = round8(categoryBreakdown[e.stageCategory] + costVal);
        if (e.stageCategory === 'b2_selective_crop') {
          const isRecovery =
            e.requestPurpose === 'hydrogen_high_conflict_resolution' ||
            Boolean(e.recoveryParentRequestId) ||
            e.requestId.includes(':recovery:');
          if (isRecovery) {
            categoryBreakdown.hydrogen_high_recovery = round8(
              (categoryBreakdown.hydrogen_high_recovery || 0) + costVal
            );
          } else {
            categoryBreakdown.b2_routine_crop = round8(
              (categoryBreakdown.b2_routine_crop || 0) + costVal
            );
          }
        }
        lSum.measuredCostUsd = round8(lSum.measuredCostUsd + costVal);
        lSum.categoryBreakdown[e.stageCategory] = round8(lSum.categoryBreakdown[e.stageCategory] + costVal);
        const isHistoricalArchive = e.runId.startsWith('historical_archive_') || Boolean(e.requestId.includes(':archive:'));
        const entryStartMs = e.startedAt ? Date.parse(e.startedAt) : NaN;
        const belongsToLatestSubStep =
          isSubStepRunId(e.runId) &&
          latestSessionStartMs !== null &&
          Number.isFinite(entryStartMs) &&
          entryStartMs >= latestSessionStartMs;
        if (!isHistoricalArchive && latestRunId && (e.runId === latestRunId || belongsToLatestSubStep)) {
          latestSessionCostUsd = round8(latestSessionCostUsd + costVal);
          lSum.latestSessionCostUsd = round8(lSum.latestSessionCostUsd + costVal);
        } else {
          priorSessionsCostUsd = round8(priorSessionsCostUsd + costVal);
          lSum.priorSessionsCostUsd = round8(lSum.priorSessionsCostUsd + costVal);
        }
        if (isFailedOrRetried) {
          failedAndRetriedMeasuredUsd = round8(failedAndRetriedMeasuredUsd + costVal);
        }
      }

      if (hasKnownExtractionPage && typeof e.pageNumber === 'number') {
        const pg = getOrCreatePage(e.leafletId, e.pageNumber);
        pg.apiCallsCount++;
        pg.elapsedTimeMs = (pg.elapsedTimeMs || 0) + effectiveEntryDurationMs(e);
        if (e.fallbackActivated && isExtractionPageEntry) {
          pg.fallbackActivated = true;
        }
        bumpPageRetryCounters(e.leafletId, e.pageNumber, e);
        if (e.stageCategory === 'b1_full_page') {
          if (e.outcome === 'success') {
            pg.provider = e.apiProvider;
          } else if (!pg.provider) {
            pg.provider = e.apiProvider;
          }
        } else if (!pg.provider) {
          pg.provider = e.apiProvider;
        }
        if (isFailedOrRetried && isExtractionPageEntry) {
          pg.failedOrRetriedCallsCount++;
        } else if (isFailedOrRetried && !isExtractionPageEntry && !pg.completed) {
          pg.failedOrRetriedCallsCount++;
        }
        if (e.stageCategory === 'metadata_discovery') {
          pg.metadataCallsCount = (pg.metadataCallsCount || 0) + 1;
        } else if (e.stageCategory === 'b2_selective_crop') {
          const isRecoveryCall =
            e.requestPurpose === 'hydrogen_high_conflict_resolution' ||
            Boolean(e.recoveryParentRequestId) ||
            e.requestId.includes(':recovery:');
          if (isRecoveryCall) {
            pg.recoveryCallsCount = (pg.recoveryCallsCount || 0) + 1;
          } else {
            pg.b2CallsCount = (pg.b2CallsCount || 0) + 1;
          }
        }
        if (isUnknown) pg.unknownCostCallsCount++;
        else {
          pg.measuredCostUsd = round8(pg.measuredCostUsd + costVal);
          if (e.stageCategory === 'b1_full_page') {
            if (e.recoveryParentRequestId || e.requestPurpose === 'b1_max_tokens_split_half') {
              pg.recoveryCostUsd = round8(pg.recoveryCostUsd + costVal);
            } else {
              pg.b1CostUsd = round8(pg.b1CostUsd + costVal);
            }
          } else if (e.stageCategory === 'b2_selective_crop') {
            const isRecovery =
              e.requestPurpose === 'hydrogen_high_conflict_resolution' ||
              Boolean(e.recoveryParentRequestId) ||
              e.requestId.includes(':recovery:');
            if (isRecovery) {
              pg.recoveryCostUsd = round8(pg.recoveryCostUsd + costVal);
            } else {
              pg.b2CostUsd = round8(pg.b2CostUsd + costVal);
            }
          } else if (e.stageCategory === 'metadata_discovery') {
            pg.metadataCostUsd = round8((pg.metadataCostUsd || 0) + costVal);
            pg.otherCostUsd = round8(pg.otherCostUsd + costVal);
          } else {
            pg.otherCostUsd = round8(pg.otherCostUsd + costVal);
          }
        }

        if (!pg.status || pg.status === 'not_attempted') {
          if (pg.completed) {
            pg.status = 'completed';
          } else if (pg.unknownCostCallsCount > 0 || pg.failedOrRetriedCallsCount > 0) {
            const isDeadline =
              e.errorMessage?.includes('504') ||
              e.errorMessage?.includes('DEADLINE_EXCEEDED') ||
              e.errorMessage?.includes('Deadline Exceeded');
            const isCap =
              e.errorMessage?.includes('503') ||
              e.errorMessage?.includes('high demand') ||
              e.errorMessage?.includes('UNAVAILABLE') ||
              e.errorMessage?.includes('RESOURCE_EXHAUSTED');
            pg.status = isDeadline ? 'deadline_exceeded' : isCap ? 'capacity_unavailable' : 'failed';
          } else {
            pg.status = 'in_progress';
          }
        }
      }
    }

    // Final pass: derive accurate B1 retry attempts from explicit retry evidence & B1 attempts only
    // (never conflating separate Metadata Vision, B2 crops, or Hydrogen recovery calls as retries)
    for (const pg of perPageMap.values()) {
      const counters = perPageRetryCounters.get(`${pg.leafletId}::${pg.pageNumber}`);
      if (counters) {
        pg.retryAttempts = Math.max(
          counters.explicitRetries,
          Math.max(0, counters.b1OriginalOrRetryCalls - 1)
        );
        pg.fallbackAttempts = counters.fallbackAttempts;
      } else {
        pg.retryAttempts = 0;
        pg.fallbackAttempts = 0;
      }
      if (pg.apiCallsCount === 0 && (!pg.status || !pg.completed)) {
        pg.status = pg.status || 'not_attempted';
      }
    }

    for (const [lid, pageSet] of pageAttemptSetByLeaflet.entries()) {
      const lSum = getOrCreateLeaflet(lid);
      lSum.pagesAttempted = Math.max(pageSet.size, lSum.pagesCompleted);
    }

    const pagesAttempted = Array.from(perLeafletMap.values()).reduce(
      (sum, l) => sum + (l.leafletId === 'batch' ? 0 : l.pagesAttempted),
      0
    );
    const pagesCompleted =
      params.manifest?.totals?.pagesProcessed ??
      Array.from(perPageMap.values()).filter((p) => p.completed).length;
    const offersExtracted =
      (params.offers && params.offers.length > 0 ? params.offers.length : params.manifest?.totals?.totalOffers) ?? 0;

    // Allocate measurable costs to extracted offers; keep failed/shared unattributable spend explicit
    const perOfferAllocations: PerOfferCostAllocation[] = [];
    let allocatedOfferTotal = 0;

    if (params.offers && params.offers.length > 0) {
      const directCostByOffer = new Map<string, number>();
      const sharedPageCostByPage = new Map<string, number>();

      for (const e of entries) {
        if (e.cacheHit || e.usageStatus !== 'measured' || e.measuredCostUsd == null) continue;
        if (e.sourceOfferId && (e.stageCategory === 'b2_selective_crop' || e.stageCategory === 'catalog_matching')) {
          const prev = directCostByOffer.get(e.sourceOfferId) || 0;
          directCostByOffer.set(e.sourceOfferId, round8(prev + e.measuredCostUsd));
        } else if (typeof e.pageNumber === 'number' && e.leafletId !== 'batch') {
          const pk = `${e.leafletId}::${e.pageNumber}`;
          if (offersByPageKey.has(pk)) {
            const prev = sharedPageCostByPage.get(pk) || 0;
            sharedPageCostByPage.set(pk, round8(prev + e.measuredCostUsd));
          }
        }
      }

      for (const off of params.offers) {
        const pk = `${off.leafletId}::${off.sourcePage}`;
        const pageOfferCount = offersByPageKey.get(pk)?.length || 1;
        const pageShared = sharedPageCostByPage.get(pk) || 0;
        const allocatedPageCostUsd = round8(pageShared / pageOfferCount);
        const directOfferCostUsd = round8(directCostByOffer.get(off.sourceOfferId) || 0);
        const totalAllocatedCostUsd = round8(allocatedPageCostUsd + directOfferCostUsd);
        allocatedOfferTotal = round8(allocatedOfferTotal + totalAllocatedCostUsd);
        perOfferAllocations.push({
          batchOfferKey: off.batchOfferKey,
          sourceOfferId: off.sourceOfferId,
          leafletId: off.leafletId,
          pageNumber: off.sourcePage,
          allocatedPageCostUsd,
          directOfferCostUsd,
          totalAllocatedCostUsd
        });
      }
    }

    const unallocatedSharedOrFailedCostUsd = round8(Math.max(0, totalMeasuredCostUsd - allocatedOfferTotal));

    const avgCostPerExtractedOfferUsd =
      offersExtracted > 0 ? round8(totalMeasuredCostUsd / offersExtracted) : null;
    const avgCostPerCompletedPageUsd =
      pagesCompleted > 0 ? round8(totalMeasuredCostUsd / pagesCompleted) : null;

    // Read-only historical raw archive version recovery helper: recovers promptVersion / schemaVersion ONLY
    // when uniquely & reliably matched to an existing ledger invocation's `.raw.json` evidence.
    // Never mutates raw archives, never creates new cost entries, and never substitutes current defaults.
    const resolveMatchedArchiveTelemetry = (targetEntry: GeminiUsageLedgerEntry | undefined): {
      promptVersion: string | null;
      schemaVersion: string | null;
      model: string | null;
      apiProvider: 'vertex_ai' | 'gemini_developer' | 'mock' | null;
    } => {
      if (!targetEntry || !params.manifest?.leaflets) {
        return { promptVersion: null, schemaVersion: null, model: null, apiProvider: null };
      }
      const leaflet = params.manifest.leaflets.find((l) => l.leafletId === targetEntry.leafletId);
      if (!leaflet?.workspacePath || !existsSync(leaflet.workspacePath)) {
        return { promptVersion: null, schemaVersion: null, model: null, apiProvider: null };
      }
      const archiveDir = join(leaflet.workspacePath, 'hybrid_v3_archive');
      if (!existsSync(archiveDir)) {
        return { promptVersion: null, schemaVersion: null, model: null, apiProvider: null };
      }
      let files: string[] = [];
      try {
        files = readdirSync(archiveDir).filter((f) => f.endsWith('.raw.json'));
      } catch {
        return { promptVersion: null, schemaVersion: null, model: null, apiProvider: null };
      }
      const reqIdTail = targetEntry.requestId.split(':').pop() || '';
      const matchedRecords: Array<{
        promptVersion: string | null;
        schemaVersion: string | null;
        model: string | null;
        apiProvider: 'vertex_ai' | 'gemini_developer' | 'mock' | null;
        exactHashMatch: boolean;
      }> = [];

      for (const f of files) {
        try {
          const raw = JSON.parse(readFileSync(join(archiveDir, f), 'utf8'));
          const meta = raw?.usageMetadataRaw;
          const rawStage: GeminiUsageStageCategory =
            raw?.stageCategory ||
            (raw?.requestKind === 'card_crop'
              ? 'b2_selective_crop'
              : raw?.requestKind === 'page_context'
                ? 'other_gemini'
                : 'b1_full_page');
          if (rawStage !== targetEntry.stageCategory) continue;
          if (typeof raw?.pageNumber === 'number' && targetEntry.pageNumber != null && raw.pageNumber !== targetEntry.pageNumber) {
            continue;
          }
          const cacheKeyPrefix = f.split('_')[0] || '';
          const exactHashMatch = Boolean(reqIdTail && cacheKeyPrefix && cacheKeyPrefix.startsWith(reqIdTail));
          const tokenMatch =
            meta &&
            typeof meta.promptTokenCount === 'number' &&
            meta.promptTokenCount === targetEntry.promptTokens &&
            (meta.candidatesTokenCount === targetEntry.responseTokens ||
              Math.max(0, (meta.candidatesTokenCount || 0) - (meta.thoughtsTokenCount || 0)) === targetEntry.responseTokens);

          if (exactHashMatch || tokenMatch) {
            matchedRecords.push({
              promptVersion: typeof raw.promptVersion === 'string' && raw.promptVersion.trim() ? raw.promptVersion.trim() : null,
              schemaVersion: typeof raw.schemaVersion === 'string' && raw.schemaVersion.trim() ? raw.schemaVersion.trim() : null,
              model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : null,
              apiProvider:
                raw.apiProvider === 'vertex_ai' || raw.apiProvider === 'gemini_developer' || raw.apiProvider === 'mock'
                  ? raw.apiProvider
                  : null,
              exactHashMatch
            });
          }
        } catch {
          // ignore unreadable archive
        }
      }
      const chosen = matchedRecords.find((m) => m.exactHashMatch) || (matchedRecords.length === 1 ? matchedRecords[0] : null);
      return chosen
        ? {
            promptVersion: chosen.promptVersion,
            schemaVersion: chosen.schemaVersion,
            model: chosen.model,
            apiProvider: chosen.apiProvider
          }
        : { promptVersion: null, schemaVersion: null, model: null, apiProvider: null };
    };

    const b1Entries = entries.filter((e) => e.stageCategory === 'b1_full_page');
    const nonCacheB1Entries = b1Entries.filter((e) => !e.cacheHit && e.apiProvider !== 'cache');
    const firstB1Entry = nonCacheB1Entries[0] || b1Entries[0];
    const nonCacheAnyEntries = entries.filter((e) => !e.cacheHit && e.apiProvider !== 'cache');
    const firstB1ArchiveMeta = resolveMatchedArchiveTelemetry(firstB1Entry);

    const b1Model = firstB1Entry?.modelId || firstB1ArchiveMeta.model || params.manifest?.b1ModelSelection?.model || params.manifest?.model || 'gemini-3.8-flash';
    // Initial actualTier state must remain null (Unknown / Not Yet Verified) until a genuine provider response confirms it
    const actualTier =
      firstB1Entry?.actualTier ||
      (firstB1Entry?.rawUsageMetadata as any)?.serviceTier ||
      (firstB1Entry?.rawUsageMetadata as any)?.trafficType ||
      nonCacheAnyEntries[0]?.actualTier ||
      null;
    const unconfirmedTierEntriesCount = nonCacheAnyEntries.filter(
      (e) =>
        !e.actualTier &&
        !(e.rawUsageMetadata as any)?.trafficType &&
        !(e.rawUsageMetadata as any)?.serviceTier
    ).length;
    const hasUnconfirmedTier = unconfirmedTierEntriesCount > 0;
    const pricingAssumptionNote = hasUnconfirmedTier
      ? `${unconfirmedTierEntriesCount} API call(s) lacked provider-confirmed serviceTier/trafficType telemetry and were priced using requested tier rates; actual Google billing may differ.`
      : null;

    const b1FallbackUsed = b1Entries.some((e) => Boolean(e.fallbackActivated));
    const actualProvider: BatchExtractionCostSummary['actualProvider'] = b1FallbackUsed
      ? 'fallback_used'
      : (firstB1Entry?.apiProvider as any) || firstB1ArchiveMeta.apiProvider || (nonCacheAnyEntries[0]?.apiProvider as any) || null;
    // Never substitute manifest.schemaVersion ("1.0") or hardcoded current prompt defaults for unavailable B1 telemetry
    const manifestB1Prompt =
      typeof (params.manifest as any)?.b1PromptVersion === 'string'
        ? (params.manifest as any).b1PromptVersion
        : null;
    const manifestB1Schema =
      typeof (params.manifest as any)?.b1SchemaVersion === 'string'
        ? (params.manifest as any).b1SchemaVersion
        : null;
    const b1PromptVersion =
      firstB1Entry?.promptVersion ||
      nonCacheB1Entries.find((e) => Boolean(e.promptVersion))?.promptVersion ||
      firstB1ArchiveMeta.promptVersion ||
      manifestB1Prompt ||
      null;
    const b1SchemaVersion =
      firstB1Entry?.schemaVersion ||
      nonCacheB1Entries.find((e) => Boolean(e.schemaVersion))?.schemaVersion ||
      firstB1ArchiveMeta.schemaVersion ||
      manifestB1Schema ||
      null;
    const firstB2RoutineEntry = entries.find(
      (e) =>
        e.stageCategory === 'b2_selective_crop' &&
        e.requestPurpose !== 'hydrogen_high_conflict_resolution' &&
        !e.requestId.includes(':recovery:')
    );
    const b2ArchiveMeta = !firstB2RoutineEntry?.promptVersion ? resolveMatchedArchiveTelemetry(firstB2RoutineEntry) : null;
    const b2PromptVersion =
      entries.find((e) => e.stageCategory === 'b2_selective_crop' && e.requestPurpose !== 'hydrogen_high_conflict_resolution' && e.promptVersion)?.promptVersion ??
      b2ArchiveMeta?.promptVersion ??
      null;
    const thinkingLevel = params.manifest?.b1ModelSelection?.thinkingLevel || 'MEDIUM';
    const renderDpi = params.manifest?.renderDpi || params.manifest?.leaflets?.[0]?.renderDpi || 400;
    const transmittedImageDimensions = params.manifest?.transmittedImageDimensions ||
      (params.manifest?.leaflets?.[0]?.renderedPageDimensions ? {
        width: params.manifest.leaflets[0].renderedPageDimensions.width,
        height: params.manifest.leaflets[0].renderedPageDimensions.height
      } : null);

    const overallCapUsd = params.manifest?.approvedScope?.approvedMaxBudgetUsd ?? null;
    const budgetStatus = this.getAuxiliaryBudgetStatus(params.batchId, {
      overallCapUsd,
      explicitLedgerPath: params.explicitLedgerPath
    });
    const auxiliaryReservedOrUncertainUsd = round8(
      budgetStatus.auxiliaryReservedUsd + budgetStatus.auxiliaryUncertainExposureUsd
    );
    const matchingReservedOrUncertainUsd = round8(
      budgetStatus.matchingReservedUsd + budgetStatus.matchingUncertainExposureUsd
    );
    const overallReservedOrUncertainUsd = round8(
      budgetStatus.totalReservedUsd + budgetStatus.totalUncertainExposureUsd
    );

    return {
      schemaVersion: 'wifran.gemini_cost_summary/1.0',
      batchId: params.batchId,
      latestRunId,
      totalMeasuredCostUsd,
      categoryBreakdown,
      failedAndRetriedInformational: {
        callsCount: failedOrRetriedApiCalls,
        measuredCostUsd: failedAndRetriedMeasuredUsd,
        unknownCostCallsCount: failedAndRetriedUnknownCount
      },
      pagesAttempted,
      pagesCompleted,
      offersExtracted,
      totalApiCalls,
      cacheHitCallsCount,
      failedOrRetriedApiCalls,
      unknownCostRequestsCount,
      hasUnconfirmedCosts: unknownCostRequestsCount > 0,
      totalInputTokens,
      totalOutputTokens,
      totalThinkingTokens,
      totalCachedInputTokens,
      avgCostPerExtractedOfferUsd,
      avgCostPerCompletedPageUsd,
      priorSessionsCostUsd,
      latestSessionCostUsd,
      maxAuthorizedSpendingUsd: overallCapUsd,
      overallBudgetRemainingUsd: budgetStatus.overallRemainingUsd,
      overallBudgetReservedOrUncertainUsd: overallReservedOrUncertainUsd,
      overallPreventedRequestsCount: budgetStatus.overallPreventedRequestsCount,
      overallBudgetExhausted: budgetStatus.overallBudgetExhausted,
      auxiliaryAiBudgetUsd: budgetStatus.auxiliaryBudgetUsd,
      auxiliaryAiSpentUsd: budgetStatus.auxiliarySpentUsd,
      auxiliaryAiReservedOrUncertainUsd: auxiliaryReservedOrUncertainUsd,
      auxiliaryAiRemainingUsd: budgetStatus.auxiliaryRemainingUsd,
      auxiliaryAiPreventedRequestsCount: budgetStatus.auxiliaryPreventedRequestsCount,
      auxiliaryAiBudgetExhausted: budgetStatus.auxiliaryBudgetExhausted,
      auxiliaryAiLedgerIntegrityValid: budgetStatus.ledgerIntegrityValid,
      auxiliaryAiLedgerIntegrityError: budgetStatus.ledgerIntegrityError,
      matchingAiBudgetUsd: budgetStatus.matchingBudgetUsd,
      matchingAiSpentUsd: budgetStatus.matchingSpentUsd,
      matchingAiReservedOrUncertainUsd: matchingReservedOrUncertainUsd,
      matchingAiRemainingUsd: budgetStatus.matchingRemainingUsd,
      matchingAiPreventedRequestsCount: budgetStatus.matchingPreventedRequestsCount,
      matchingAiBudgetExhausted: budgetStatus.matchingBudgetExhausted,
      lastCapStopReason: budgetStatus.lastCapStopReason,
      unallocatedSharedOrFailedCostUsd,
      perLeaflet: Array.from(perLeafletMap.values()).filter(
        (l) => l.apiCallsCount > 0 || params.manifest?.leaflets.some((ml) => ml.leafletId === l.leafletId)
      ),
      perPage: Array.from(perPageMap.values()).sort((a, b) =>
        a.leafletId.localeCompare(b.leafletId) || a.pageNumber - b.pageNumber
      ),
      ...(perOfferAllocations.length > 0 ? { perOfferAllocations } : {}),
      b1Model,
      actualModel: b1Model,
      thinkingLevel,
      requestedTier: params.manifest?.executionMode || 'flex',
      actualTier,
      hasUnconfirmedTier,
      pricingAssumptionNote,
      actualProvider,
      fallbackActivated: b1FallbackUsed,
      b1PromptVersion,
      b1SchemaVersion,
      b2PromptVersion,
      renderDpi,
      transmittedImageDimensions,
      measurementNote:
        unknownCostRequestsCount > 0
          ? `Measured subtotal from reported usage (${unknownCostRequestsCount} request(s) returned unavailable token metadata). Calculated locally from API-reported usage; final Google billing may differ.`
          : 'Calculated locally from API-reported token usage and applicable pricing schedule; final Google billing may differ.',
      updatedAt: new Date().toISOString()
    };
  }
}

export const sharedGeminiCostLedgerService = new GeminiCostLedgerService();
