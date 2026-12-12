import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, copyFileSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { basename, dirname, join } from 'path';
import type {
  BatchExtractionCostSummary,
  GeminiBudgetCategory,
  GeminiCostCategoryBreakdown,
  GeminiUsageLedgerEntry,
  GeminiUsageOutcome,
  GeminiUsageStageCategory,
  PerLeafletBudgetStatus,
  PerLeafletCostSummary,
  PerOfferCostAllocation,
  PerPageCostSummary
} from '../../shared/types/costAccounting';
import {
  LEAFLET_AI_CAP_USD,
  DEFAULT_AUXILIARY_AI_CAP_USD,
  DEFAULT_MATCHING_AI_CAP_USD
} from '../../shared/types/costAccounting';
import type { BatchManifest } from '../../shared/types/batchExtraction';
import { calculateGeminiCost, getModelPricing, type GeminiTokenUsageInput } from '../../shared/utils/geminiPricingAndCostEstimator';
import { computeDocumentIdFromFingerprint } from '../../shared/utils/sourceIdentityAndDuplicateUtils';
import { resolveOperationalRootDir, assertSafeOperationalWritePath } from '../config/operationalPaths';

export { LEAFLET_AI_CAP_USD };

export interface PersistedAuxiliaryReservation {
  reservationId: string;
  estimatedCostUsd: number;
  operationName: string;
  leafletId?: string | null;
  documentId?: string | null;
  fileFingerprint?: string | null;
  allocatedFromRequestId?: string | null;
  reservationGroupId?: string | null;
  pageNumber?: number | null;
  isPrimaryB1?: boolean;
  budgetCategory?: GeminiBudgetCategory;
  createdAt: string;
}

export interface DocumentSpendingIndexRecord {
  documentKey: string;
  documentId?: string | null;
  fileFingerprint?: string | null;
  entries: GeminiUsageLedgerEntry[];
  pendingReservations: PersistedAuxiliaryReservation[];
  preventedRequestsCount: number;
  lastStopReason?: string | null;
  updatedAt: string;
}

export interface PersistedDocumentSpendingIndexFile {
  schemaVersion: 'wifran.document_spending_index/1.0';
  updatedAt: string;
  indexedBatchIds?: string[];
  corruptDocErrors?: Record<string, string>;
  documents: Record<string, DocumentSpendingIndexRecord>;
}

export interface ProportionalParticipantWeight {
  leafletId: string;
  documentId?: string | null;
  fileFingerprint?: string | null;
  offerCount: number;
}

export function allocateProportionalUsd<T extends ProportionalParticipantWeight>(
  totalUsd: number,
  participants: T[]
): Array<T & { allocatedUsd: number }> {
  if (!participants || participants.length === 0) return [];
  const totalUnits = Math.max(0, Math.round(Math.max(0, totalUsd) * 1e8));
  const sorted = [...participants].sort((a, b) => a.leafletId.localeCompare(b.leafletId));
  const totalWeight = sorted.reduce((acc, p) => acc + Math.max(0, p.offerCount), 0);
  if (totalWeight <= 0) {
    const equalShares = allocateProportionalInt(totalUnits, sorted.map(() => 1));
    return sorted.map((p, idx) => ({ ...p, allocatedUsd: equalShares[idx] / 1e8 }));
  }
  const allocUnits = allocateProportionalInt(
    totalUnits,
    sorted.map((p) => Math.max(0, p.offerCount))
  );
  return sorted.map((p, idx) => ({
    ...p,
    allocatedUsd: Number((allocUnits[idx] / 1e8).toFixed(8))
  }));
}

export function allocateProportionalInt(total: number, weights: number[]): number[] {
  if (weights.length === 0) return [];
  const safeTotal = Math.max(0, Math.round(total));
  const totalWeight = weights.reduce((acc, w) => acc + Math.max(0, w), 0);
  if (totalWeight <= 0) {
    const base = Math.floor(safeTotal / weights.length);
    let rem = safeTotal - base * weights.length;
    return weights.map(() => {
      const add = rem > 0 ? 1 : 0;
      if (rem > 0) rem -= 1;
      return base + add;
    });
  }
  const exacts = weights.map((w) => (safeTotal * Math.max(0, w)) / totalWeight);
  const floors = exacts.map((v) => Math.floor(v));
  let remainder = safeTotal - floors.reduce((a, b) => a + b, 0);
  const byRemainderDesc = exacts
    .map((v, idx) => ({ idx, frac: v - floors[idx] }))
    .sort((a, b) => b.frac - a.frac || a.idx - b.idx);
  for (let i = 0; i < byRemainderDesc.length && remainder > 0; i++) {
    floors[byRemainderDesc[i].idx] += 1;
    remainder -= 1;
  }
  return floors;
}

export function extractPhysicalArchiveRef(requestId: string): {
  isArchiveMirror: boolean;
  sha64: string | null;
  sha8: string | null;
  isFallback: boolean;
} {
  const archMatch = requestId.match(/:archive:([0-9a-f]{64})(?:[^0-9a-f]|$)/i);
  if (archMatch) {
    const sha64 = archMatch[1].toLowerCase();
    return {
      isArchiveMirror: true,
      sha64,
      sha8: sha64.slice(0, 8),
      isFallback: requestId.toLowerCase().includes('fallback')
    };
  }
  const liveMatch = requestId.match(/:([0-9a-f]{8})$/i);
  return {
    isArchiveMirror: false,
    sha64: null,
    sha8: liveMatch ? liveMatch[1].toLowerCase() : null,
    isFallback: requestId.toLowerCase().includes('fallback')
  };
}

export function deduplicatePhysicalLedgerEntries(rawEntries: GeminiUsageLedgerEntry[]): {
  entries: GeminiUsageLedgerEntry[];
  dedupedArchiveMirrorsCount: number;
} {
  const pickRicherEntry = (a: GeminiUsageLedgerEntry, b: GeminiUsageLedgerEntry): GeminiUsageLedgerEntry => {
    const score = (e: GeminiUsageLedgerEntry): number =>
      (e.requestId.includes(':archive:') || e.requestId.startsWith('historical_archive_') ? 0 : 100) +
      (typeof e.measuredCostUsd === 'number' ? 10 : 0) +
      (e.documentId ? 4 : 0) +
      (e.fileFingerprint ? 4 : 0) +
      (e.retryOfRequestId ? 2 : 0) +
      (e.recoveryParentRequestId ? 2 : 0) +
      (e.logicalOperationId ? 1 : 0);
    return score(b) > score(a) ? b : a;
  };

  const byExactRequestId = new Map<string, GeminiUsageLedgerEntry>();
  for (const entry of rawEntries) {
    const prev = byExactRequestId.get(entry.requestId);
    byExactRequestId.set(entry.requestId, prev ? pickRicherEntry(prev, entry) : entry);
  }

  const uniqueIdEntries = Array.from(byExactRequestId.values());
  const liveEntries: GeminiUsageLedgerEntry[] = [];
  const archiveEntries: GeminiUsageLedgerEntry[] = [];
  for (const e of uniqueIdEntries) {
    const ref = extractPhysicalArchiveRef(e.requestId);
    if (ref.isArchiveMirror && ref.sha8) {
      archiveEntries.push(e);
    } else {
      liveEntries.push(e);
    }
  }

  let dedupedArchiveMirrorsCount = 0;
  const pairedLiveIndices = new Set<number>();
  const unmatchedArchiveEntries: GeminiUsageLedgerEntry[] = [];
  for (const arch of archiveEntries) {
    const archRef = extractPhysicalArchiveRef(arch.requestId);
    let matchedIdx = -1;
    for (let idx = 0; idx < liveEntries.length; idx++) {
      if (pairedLiveIndices.has(idx)) continue;
      const live = liveEntries[idx];
      const liveRef = extractPhysicalArchiveRef(live.requestId);
      if (!liveRef.sha8 || liveRef.sha8 !== archRef.sha8) continue;
      if ((live.leafletId || null) !== (arch.leafletId || null)) continue;
      if ((live.pageNumber ?? null) !== (arch.pageNumber ?? null)) continue;
      if (live.stageCategory !== arch.stageCategory) continue;
      const liveSucceeded = live.outcome === 'success';
      const archSucceeded = arch.outcome === 'success';
      if (liveSucceeded !== archSucceeded) continue;
      if (
        typeof live.promptTokens === 'number' &&
        typeof arch.promptTokens === 'number' &&
        (live.promptTokens !== arch.promptTokens ||
          live.responseTokens !== arch.responseTokens ||
          (live.thinkingTokens ?? 0) !== (arch.thinkingTokens ?? 0))
      ) {
        continue;
      }
      const tLive = Date.parse(live.startedAt);
      const tArch = Date.parse(arch.startedAt);
      if (Number.isFinite(tLive) && Number.isFinite(tArch) && Math.abs(tLive - tArch) > 180_000) {
        continue;
      }
      matchedIdx = idx;
      break;
    }
    if (matchedIdx >= 0) {
      pairedLiveIndices.add(matchedIdx);
      const target = liveEntries[matchedIdx];
      if (typeof target.measuredCostUsd !== 'number' && typeof arch.measuredCostUsd === 'number') {
        target.measuredCostUsd = arch.measuredCostUsd;
      }
      if (!target.documentId && arch.documentId) target.documentId = arch.documentId;
      if (!target.fileFingerprint && arch.fileFingerprint) target.fileFingerprint = arch.fileFingerprint;
      dedupedArchiveMirrorsCount += 1;
    } else {
      unmatchedArchiveEntries.push(arch);
    }
  }

  const sorted = [...liveEntries, ...unmatchedArchiveEntries].sort((a, b) => {
    const timeCmp = String(a.startedAt).localeCompare(String(b.startedAt));
    return timeCmp !== 0 ? timeCmp : a.requestId.localeCompare(b.requestId);
  });
  return { entries: sorted, dedupedArchiveMirrorsCount };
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
  authorizedAuxiliaryBudgetUsd?: number | null;
  authorizedMatchingBudgetUsd?: number | null;
  budgetAdjustments?: Array<{
    adjustedAt: string;
    operatorId?: string | null;
    reason?: string | null;
    previousAuxiliaryUsd: number;
    newAuxiliaryUsd: number;
    previousMatchingUsd: number;
    newMatchingUsd: number;
    overallCapUsd: number | null;
  }>;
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

let ledgerAtomicWriteSeq = 0;

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${++ledgerAtomicWriteSeq}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      renameSync(tmpPath, filePath);
      return;
    } catch (err: any) {
      const code = err?.code || '';
      if (attempt < 3 && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
        const until = Date.now() + 20 * (attempt + 1);
        while (Date.now() < until) { /* brief Windows rename retry */ }
        continue;
      }
      break;
    }
  }
  copyFileSync(tmpPath, filePath);
  try {
    unlinkSync(tmpPath);
  } catch {
    // ignore temp cleanup errors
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
  documentId?: string | null;
  fileFingerprint?: string | null;
  allocatedFromRequestId?: string | null;
  allocationRepresentedOffers?: number;
  allocationTotalOffers?: number;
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
      errorClassification: input.errorClassification ?? null,
      ...(input.documentId !== undefined ? { documentId: input.documentId } : {}),
      ...(input.fileFingerprint !== undefined ? { fileFingerprint: input.fileFingerprint } : {}),
      ...(input.allocatedFromRequestId !== undefined ? { allocatedFromRequestId: input.allocatedFromRequestId } : {}),
      ...(input.allocationRepresentedOffers !== undefined ? { allocationRepresentedOffers: input.allocationRepresentedOffers } : {}),
      ...(input.allocationTotalOffers !== undefined ? { allocationTotalOffers: input.allocationTotalOffers } : {})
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
    errorClassification: input.errorClassification ?? null,
    ...(input.documentId !== undefined ? { documentId: input.documentId } : {}),
    ...(input.fileFingerprint !== undefined ? { fileFingerprint: input.fileFingerprint } : {}),
    ...(input.allocatedFromRequestId !== undefined ? { allocatedFromRequestId: input.allocatedFromRequestId } : {}),
    ...(input.allocationRepresentedOffers !== undefined ? { allocationRepresentedOffers: input.allocationRepresentedOffers } : {}),
    ...(input.allocationTotalOffers !== undefined ? { allocationTotalOffers: input.allocationTotalOffers } : {})
  };
}

export class GeminiCostLedgerService {
  private readonly activeIntegrityHoldsByPath = new Map<
    string,
    { reason: string; activatedAt: string; failedRequestIds?: string[] }
  >();

  constructor(private readonly batchesBaseDir?: string) {
    if (batchesBaseDir) {
      assertSafeOperationalWritePath(batchesBaseDir, 'cost-ledger-dir');
    }
  }

  public resolveLedgerPath(batchId: string, explicitLedgerPath?: string): string {
    if (explicitLedgerPath) {
      assertSafeOperationalWritePath(explicitLedgerPath, 'cost-ledger-file');
      return explicitLedgerPath;
    }
    const base =
      this.batchesBaseDir ||
      resolveOperationalRootDir('batches');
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
            ...(typeof parsed.authorizedAuxiliaryBudgetUsd === 'number'
              ? { authorizedAuxiliaryBudgetUsd: parsed.authorizedAuxiliaryBudgetUsd }
              : {}),
            ...(typeof parsed.authorizedMatchingBudgetUsd === 'number'
              ? { authorizedMatchingBudgetUsd: parsed.authorizedMatchingBudgetUsd }
              : {}),
            ...(Array.isArray(parsed.budgetAdjustments)
              ? { budgetAdjustments: parsed.budgetAdjustments }
              : {}),
            ...(typeof (parsed as any).releasedReservationsUsd === 'number'
              ? { releasedReservationsUsd: (parsed as any).releasedReservationsUsd }
              : {}),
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

  private isBatchScopedLedgerPath(batchId: string, explicitLedgerPath?: string): boolean {
    if (!explicitLedgerPath) return true;
    if (basename(explicitLedgerPath) !== 'gemini-cost-ledger.json') return false;
    const parentDir = dirname(explicitLedgerPath);
    return (
      (Boolean(batchId) && batchId !== 'standalone' && basename(parentDir) === batchId) ||
      existsSync(join(parentDir, 'batch-manifest.json'))
    );
  }

  private resolveDocumentIndexPath(batchId: string, explicitLedgerPath?: string): string {
    if (explicitLedgerPath) {
      if (this.isBatchScopedLedgerPath(batchId, explicitLedgerPath)) {
        return join(dirname(dirname(explicitLedgerPath)), '.wifran-document-spending-index.json');
      }
      return join(dirname(explicitLedgerPath), '.wifran-document-spending-index.json');
    }
    if (this.batchesBaseDir) {
      return join(this.batchesBaseDir, '.wifran-document-spending-index.json');
    }
    return join(dirname(dirname(this.resolveLedgerPath(batchId))), '.wifran-document-spending-index.json');
  }

  private scanBatchesRootIntoIndex(
    batchesRoot: string,
    targetIndex: PersistedDocumentSpendingIndexFile,
    skipBatchIds?: Set<string>
  ): { mergedCount: number; integrityError: string | null } {
    if (!existsSync(batchesRoot)) {
      return { mergedCount: 0, integrityError: null };
    }
    let dirEntries: Array<{ name: string; isDirectory: () => boolean }> = [];
    try {
      dirEntries = readdirSync(batchesRoot, { withFileTypes: true });
    } catch (err: any) {
      return {
        mergedCount: 0,
        integrityError: `DOCUMENT_INDEX_RECONSTRUCTION_FAILED: Unable to scan batches directory ${batchesRoot}: ${err?.message || String(err)}`
      };
    }

    const indexedSet = new Set(targetIndex.indexedBatchIds || []);
    let mergedCount = 0;

    for (const dirent of dirEntries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!dirent.isDirectory()) continue;
      const candidateBatchId = dirent.name;
      if (skipBatchIds?.has(candidateBatchId)) continue;
      const candidateLedgerPath = join(batchesRoot, candidateBatchId, 'gemini-cost-ledger.json');
      if (!existsSync(candidateLedgerPath)) continue;

      const batchLedger = this.loadLedger(candidateBatchId, candidateLedgerPath);
      if (batchLedger.ledgerIntegrityValid === false) {
        // Check if this is a pre-entries legacy `{ records: [...] }` ledger (valid JSON)
        let handledLegacyRecords = false;
        try {
          const rawLegacy = JSON.parse(readFileSync(candidateLedgerPath, 'utf8'));
          if (rawLegacy && Array.isArray(rawLegacy.records) && !Array.isArray(rawLegacy.entries)) {
            const synthEntries: GeminiUsageLedgerEntry[] = rawLegacy.records.map((rec: any, rIdx: number) => ({
              requestId: `legacy_rec_${candidateBatchId}_${rIdx}`,
              batchId: candidateBatchId,
              runId: 'legacy_records',
              leafletId: rec?.leafletId || 'unknown',
              stageCategory: 'b1_full_page',
              requestPurpose: 'b1_full_page',
              modelId: 'gemini-3.8-flash',
              apiProvider: 'vertex_ai',
              requestedTier: 'flex',
              startedAt: rec?.timestamp || rawLegacy.updatedAt || '2026-01-01T00:00:00.000Z',
              completedAt: rec?.timestamp || rawLegacy.updatedAt || '2026-01-01T00:00:00.000Z',
              durationMs: 0,
              outcome: 'success',
              promptTokens: 0,
              responseTokens: 0,
              thinkingTokens: 0,
              cachedInputTokens: 0,
              totalTokens: 0,
              pricingEffectiveDate: null,
              ratesApplied: null,
              usageStatus: 'reported',
              measuredCostUsd: typeof rec?.costUsd === 'number' ? rec.costUsd : 0,
              cacheHit: false
            }));
            this.mergeLedgerIntoDocumentIndexObject(
              targetIndex,
              candidateBatchId,
              {
                ...batchLedger,
                ledgerIntegrityValid: true,
                ledgerIntegrityError: null,
                entries: synthEntries,
                pendingReservations: []
              },
              candidateLedgerPath
            );
            handledLegacyRecords = true;
          }
        } catch {
          // Not valid legacy JSON; treat as corrupt below
        }

        if (!handledLegacyRecords) {
          const errMsg =
            batchLedger.ledgerIntegrityError ||
            `DOCUMENT_INDEX_RECONSTRUCTION_FAILED: Corrupt or held ledger at ${candidateLedgerPath}.`;
          const metaMap = this.loadManifestLeafletMetaMap(candidateBatchId, candidateLedgerPath);
          if (metaMap.size > 0) {
            targetIndex.corruptDocErrors = targetIndex.corruptDocErrors || {};
            for (const [lid, meta] of metaMap.entries()) {
              const resKey = this.resolveStableDocumentKey({
                batchId: candidateBatchId,
                leafletId: lid,
                documentId: meta.documentId,
                fileFingerprint: meta.fileFingerprint,
                explicitLedgerPath: candidateLedgerPath,
                manifestMap: metaMap
              });
              targetIndex.corruptDocErrors[resKey.docKey] = errMsg;
            }
          } else {
            return { mergedCount, integrityError: errMsg };
          }
        }
      } else {
        this.mergeLedgerIntoDocumentIndexObject(targetIndex, candidateBatchId, batchLedger, candidateLedgerPath);
      }

      if (!indexedSet.has(candidateBatchId)) {
        indexedSet.add(candidateBatchId);
        mergedCount++;
      }
    }

    targetIndex.indexedBatchIds = Array.from(indexedSet).sort();
    return { mergedCount, integrityError: null };
  }

  private loadDocumentSpendingIndex(
    batchId: string,
    explicitLedgerPath?: string
  ): {
    index: PersistedDocumentSpendingIndexFile | null;
    integrityValid: boolean;
    integrityError: string | null;
  } {
    const idxPath = this.resolveDocumentIndexPath(batchId, explicitLedgerPath);
    const isBatchScoped = this.isBatchScopedLedgerPath(batchId, explicitLedgerPath);
    const batchesRoot = isBatchScoped ? dirname(idxPath) : null;

    if (existsSync(idxPath)) {
      try {
        const raw = readFileSync(idxPath, 'utf8');
        const parsed = JSON.parse(raw) as PersistedDocumentSpendingIndexFile;
        if (parsed && typeof parsed.documents === 'object' && parsed.documents !== null && !Array.isArray(parsed.documents)) {
          if (batchesRoot) {
            const alreadyIndexed = new Set(parsed.indexedBatchIds || []);
            const scanRes = this.scanBatchesRootIntoIndex(batchesRoot, parsed, alreadyIndexed);
            if (scanRes.integrityError) {
              return { index: null, integrityValid: false, integrityError: scanRes.integrityError };
            }
            if (scanRes.mergedCount > 0) {
              try {
                this.saveDocumentSpendingIndex(batchId, parsed, explicitLedgerPath);
              } catch (saveErr: any) {
                return {
                  index: null,
                  integrityValid: false,
                  integrityError: `DOCUMENT_INDEX_SYNC_FAILED: Unable to persist historical backfill to ${idxPath}: ${saveErr?.message || String(saveErr)}`
                };
              }
            }
          }
          return { index: parsed, integrityValid: true, integrityError: null };
        }
        throw new Error(`Invalid document spending index structure at ${idxPath}.`);
      } catch (readOrParseErr: any) {
        // Index is corrupted or unreadable: never silently return an empty index.
        // Deterministically reconstruct from available historical ledgers if possible; otherwise fail closed.
        if (batchesRoot && existsSync(batchesRoot)) {
          const rebuilt: PersistedDocumentSpendingIndexFile = {
            schemaVersion: 'wifran.document_spending_index/1.0',
            updatedAt: new Date().toISOString(),
            indexedBatchIds: [],
            documents: {}
          };
          const scanRes = this.scanBatchesRootIntoIndex(batchesRoot, rebuilt);
          if (scanRes.integrityError) {
            return {
              index: null,
              integrityValid: false,
              integrityError: `DOCUMENT_INDEX_CORRUPT: Failed to read ${idxPath} (${readOrParseErr?.message || String(readOrParseErr)}); reconstruction blocked: ${scanRes.integrityError}`
            };
          }
          try {
            this.saveDocumentSpendingIndex(batchId, rebuilt, explicitLedgerPath);
            return { index: rebuilt, integrityValid: true, integrityError: null };
          } catch (saveErr: any) {
            return {
              index: null,
              integrityValid: false,
              integrityError: `DOCUMENT_INDEX_CORRUPT: Reconstructed index could not be persisted to ${idxPath}: ${saveErr?.message || String(saveErr)}`
            };
          }
        }
        return {
          index: null,
          integrityValid: false,
          integrityError: `DOCUMENT_INDEX_CORRUPT: Document spending index at ${idxPath} is corrupted or unreadable (${readOrParseErr?.message || String(readOrParseErr)}).`
        };
      }
    }

    const freshIndex: PersistedDocumentSpendingIndexFile = {
      schemaVersion: 'wifran.document_spending_index/1.0',
      updatedAt: new Date().toISOString(),
      indexedBatchIds: [],
      documents: {}
    };
    if (batchesRoot && existsSync(batchesRoot)) {
      const scanRes = this.scanBatchesRootIntoIndex(batchesRoot, freshIndex);
      if (scanRes.integrityError) {
        return { index: null, integrityValid: false, integrityError: scanRes.integrityError };
      }
      if (scanRes.mergedCount > 0) {
        try {
          this.saveDocumentSpendingIndex(batchId, freshIndex, explicitLedgerPath);
        } catch (saveErr: any) {
          return {
            index: null,
            integrityValid: false,
            integrityError: `DOCUMENT_INDEX_SYNC_FAILED: Unable to persist initial reconstructed index at ${idxPath}: ${saveErr?.message || String(saveErr)}`
          };
        }
      }
    }
    return { index: freshIndex, integrityValid: true, integrityError: null };
  }

  private saveDocumentSpendingIndex(
    batchId: string,
    index: PersistedDocumentSpendingIndexFile,
    explicitLedgerPath?: string
  ): void {
    const idxPath = this.resolveDocumentIndexPath(batchId, explicitLedgerPath);
    index.updatedAt = new Date().toISOString();
    writeJsonAtomic(idxPath, index);
  }

  public loadManifestLeafletMetaMap(
    batchId: string,
    explicitLedgerPath?: string
  ): Map<string, { documentId?: string | null; fileFingerprint?: string | null; fileName?: string | null }> {
    const map = new Map<string, { documentId?: string | null; fileFingerprint?: string | null; fileName?: string | null }>();
    try {
      const ledgerDir = dirname(this.resolveLedgerPath(batchId, explicitLedgerPath));
      const manifestPath = join(ledgerDir, 'batch-manifest.json');
      if (!existsSync(manifestPath)) return map;
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<BatchManifest>;
      for (const l of manifest?.leaflets || []) {
        map.set(l.leafletId, {
          documentId: l.documentId ?? (l.fileFingerprint ? computeDocumentIdFromFingerprint(l.fileFingerprint, l.fileName || '') : null),
          fileFingerprint: l.fileFingerprint ?? null,
          fileName: l.fileName ?? null
        });
      }
    } catch {
      // Optional enrichment only
    }
    return map;
  }

  private resolveStableDocumentKey(params: {
    batchId: string;
    leafletId?: string | null;
    documentId?: string | null;
    fileFingerprint?: string | null;
    explicitLedgerPath?: string;
    manifestMap?: Map<string, { documentId?: string | null; fileFingerprint?: string | null; fileName?: string | null }>;
  }): { docKey: string; documentId: string | null; fileFingerprint: string | null; isBatchLocalFallback: boolean } {
    const map = params.manifestMap || this.loadManifestLeafletMetaMap(params.batchId, params.explicitLedgerPath);
    const meta = params.leafletId ? map.get(params.leafletId) : undefined;
    const fp = params.fileFingerprint ?? meta?.fileFingerprint ?? null;
    const explicitDocId = params.documentId ?? meta?.documentId ?? null;
    const derivedDocId = explicitDocId || (fp ? computeDocumentIdFromFingerprint(fp, meta?.fileName || '') : null);
    if (derivedDocId) {
      return {
        docKey: derivedDocId,
        documentId: derivedDocId,
        fileFingerprint: fp,
        isBatchLocalFallback: false
      };
    }
    const localKey = `batch_leaflet:${params.batchId}:${params.leafletId || 'unknown'}`;
    return {
      docKey: localKey,
      documentId: null,
      fileFingerprint: null,
      isBatchLocalFallback: true
    };
  }

  private findMatchingDocIndexRecord(
    index: PersistedDocumentSpendingIndexFile,
    resolved: { docKey: string; documentId: string | null; fileFingerprint: string | null; isBatchLocalFallback: boolean }
  ): DocumentSpendingIndexRecord | null {
    if (index.documents[resolved.docKey]) {
      return index.documents[resolved.docKey];
    }
    if (!resolved.isBatchLocalFallback && resolved.fileFingerprint) {
      for (const rec of Object.values(index.documents)) {
        if (rec.fileFingerprint && rec.fileFingerprint === resolved.fileFingerprint) {
          return rec;
        }
      }
    }
    return null;
  }

  private mergeLedgerIntoDocumentIndexObject(
    index: PersistedDocumentSpendingIndexFile,
    batchId: string,
    ledger: PersistedGeminiCostLedgerFile,
    explicitLedgerPath?: string,
    options?: { removedReservationIds?: string[]; preventedDocKey?: string; preventedReason?: string }
  ): boolean {
    const manifestMap = this.loadManifestLeafletMetaMap(batchId, explicitLedgerPath);
    const groupedEntries = new Map<
      string,
      {
        resolved: ReturnType<GeminiCostLedgerService['resolveStableDocumentKey']>;
        entries: GeminiUsageLedgerEntry[];
        reservations: PersistedAuxiliaryReservation[];
      }
    >();

    const ensureBucket = (
      leafletId?: string | null,
      documentId?: string | null,
      fileFingerprint?: string | null
    ) => {
      const resolved = this.resolveStableDocumentKey({
        batchId,
        leafletId,
        documentId,
        fileFingerprint,
        explicitLedgerPath,
        manifestMap
      });
      let b = groupedEntries.get(resolved.docKey);
      if (!b) {
        b = { resolved, entries: [], reservations: [] };
        groupedEntries.set(resolved.docKey, b);
      }
      return b;
    };

    for (const e of ledger.entries || []) {
      const b = ensureBucket(e.leafletId, e.documentId, e.fileFingerprint);
      b.entries.push({
        ...e,
        ...(b.resolved.documentId && !e.documentId ? { documentId: b.resolved.documentId } : {}),
        ...(b.resolved.fileFingerprint && !e.fileFingerprint ? { fileFingerprint: b.resolved.fileFingerprint } : {})
      });
    }
    for (const r of ledger.pendingReservations || []) {
      const b = ensureBucket(r.leafletId, r.documentId, r.fileFingerprint);
      b.reservations.push({
        ...r,
        ...(b.resolved.documentId && !r.documentId ? { documentId: b.resolved.documentId } : {}),
        ...(b.resolved.fileFingerprint && !r.fileFingerprint ? { fileFingerprint: b.resolved.fileFingerprint } : {})
      });
    }
    for (const [lid, meta] of manifestMap.entries()) {
      ensureBucket(lid, meta.documentId, meta.fileFingerprint);
    }

    const removedSet = new Set(options?.removedReservationIds || []);
    let changed = false;
    for (const [docKey, bucket] of groupedEntries.entries()) {
      if (bucket.resolved.isBatchLocalFallback && bucket.entries.length === 0 && bucket.reservations.length === 0) {
        continue;
      }
      const existingRec: DocumentSpendingIndexRecord = index.documents[docKey] || {
        documentKey: docKey,
        documentId: bucket.resolved.documentId,
        fileFingerprint: bucket.resolved.fileFingerprint,
        entries: [],
        pendingReservations: [],
        preventedRequestsCount: 0,
        lastStopReason: null,
        updatedAt: new Date().toISOString()
      };
      const mergedEntries = deduplicatePhysicalLedgerEntries([...existingRec.entries, ...bucket.entries]).entries;
      const settledReqIds = new Set(mergedEntries.map((e) => e.requestId));
      const resById = new Map<string, PersistedAuxiliaryReservation>();
      const currentBatchResIds = new Set(bucket.reservations.map((r) => r.reservationId));
      for (const r of existingRec.pendingReservations || []) {
        if (removedSet.has(r.reservationId)) continue;
        if (settledReqIds.has(r.reservationId)) continue;
        resById.set(r.reservationId, r);
      }
      for (const r of bucket.reservations) {
        if (!removedSet.has(r.reservationId)) {
          resById.set(r.reservationId, r);
        }
      }
      for (const rId of Array.from(resById.keys())) {
        const rVal = resById.get(rId)!;
        if ((rVal as any)._batchId === batchId && !currentBatchResIds.has(rId)) {
          resById.delete(rId);
        }
      }
      for (const r of bucket.reservations) {
        (resById.get(r.reservationId) as any)._batchId = batchId;
      }

      const nextPrevCount =
        options?.preventedDocKey === docKey
          ? (existingRec.preventedRequestsCount || 0) + 1
          : (existingRec.preventedRequestsCount || 0);
      const nextStopReason =
        options?.preventedDocKey === docKey && options.preventedReason
          ? options.preventedReason
          : existingRec.lastStopReason ?? null;

      index.documents[docKey] = {
        documentKey: docKey,
        documentId: bucket.resolved.documentId ?? existingRec.documentId ?? null,
        fileFingerprint: bucket.resolved.fileFingerprint ?? existingRec.fileFingerprint ?? null,
        entries: mergedEntries,
        pendingReservations: Array.from(resById.values()),
        preventedRequestsCount: nextPrevCount,
        lastStopReason: nextStopReason,
        updatedAt: new Date().toISOString()
      };
      changed = true;
    }

    if (removedSet.size > 0) {
      for (const rec of Object.values(index.documents)) {
        const before = rec.pendingReservations.length;
        rec.pendingReservations = rec.pendingReservations.filter((r) => !removedSet.has(r.reservationId));
        if (rec.pendingReservations.length !== before) {
          rec.updatedAt = new Date().toISOString();
          changed = true;
        }
      }
    }

    if (this.isBatchScopedLedgerPath(batchId, explicitLedgerPath)) {
      const indexedSet = new Set(index.indexedBatchIds || []);
      if (!indexedSet.has(batchId)) {
        indexedSet.add(batchId);
        index.indexedBatchIds = Array.from(indexedSet).sort();
        changed = true;
      }
    }

    return changed;
  }

  private syncBatchLedgerToDocumentIndex(
    batchId: string,
    ledger: PersistedGeminiCostLedgerFile,
    explicitLedgerPath?: string,
    options?: { removedReservationIds?: string[]; preventedDocKey?: string; preventedReason?: string }
  ): void {
    const idxLoad = this.loadDocumentSpendingIndex(batchId, explicitLedgerPath);
    if (!idxLoad.integrityValid || !idxLoad.index) {
      throw new Error(
        idxLoad.integrityError ||
          `DOCUMENT_INDEX_SYNC_FAILED: Authoritative document spending index is unavailable for ${batchId}.`
      );
    }
    const index = idxLoad.index;
    const changed = this.mergeLedgerIntoDocumentIndexObject(index, batchId, ledger, explicitLedgerPath, options);
    if (changed) {
      try {
        this.saveDocumentSpendingIndex(batchId, index, explicitLedgerPath);
      } catch (saveErr: any) {
        throw new Error(
          `DOCUMENT_INDEX_SYNC_FAILED: Failed to persist authoritative document spending index for ${batchId}: ${saveErr?.message || String(saveErr)}`
        );
      }
    }
  }

  /**
   * Computes a single leaflet's authoritative $2.50 lifetime budget status
   * across restarts, batch splits, re-imports, page changes, and provider changes.
   * Deduplicates physical requests and never double-counts reservations vs settled entries.
   */
  private resolveEffectiveCapUsd(ledger: PersistedGeminiCostLedgerFile): number {
    const explicitCap = Number((ledger as any)?.authorizedCapUsd);
    if (Number.isFinite(explicitCap) && explicitCap > 0) {
      return explicitCap;
    }
    if (
      Array.isArray(ledger.entries) &&
      ledger.entries.length > 0 &&
      typeof ledger.lastCapStopReason === 'string' &&
      ledger.lastCapStopReason.includes('$2.50')
    ) {
      return 2.5;
    }
    return LEAFLET_AI_CAP_USD;
  }

  public getLeafletBudgetStatus(params: {
    batchId: string;
    leafletId?: string | null;
    documentId?: string | null;
    fileFingerprint?: string | null;
    explicitLedgerPath?: string;
    manifestMap?: Map<string, { documentId?: string | null; fileFingerprint?: string | null; fileName?: string | null }>;
  }): PerLeafletBudgetStatus {
    const ledger = this.loadLedger(params.batchId, params.explicitLedgerPath);
    const manifestMap = params.manifestMap || this.loadManifestLeafletMetaMap(params.batchId, params.explicitLedgerPath);
    const resolved = this.resolveStableDocumentKey({
      batchId: params.batchId,
      leafletId: params.leafletId,
      documentId: params.documentId,
      fileFingerprint: params.fileFingerprint,
      explicitLedgerPath: params.explicitLedgerPath,
      manifestMap
    });
    const idxLoad = this.loadDocumentSpendingIndex(params.batchId, params.explicitLedgerPath);
    const docCorruptErr =
      idxLoad.integrityValid && idxLoad.index?.corruptDocErrors?.[resolved.docKey]
        ? idxLoad.index.corruptDocErrors[resolved.docKey]
        : null;
    const ledgerIntegrityValid = ledger.ledgerIntegrityValid !== false && idxLoad.integrityValid && !docCorruptErr;
    const ledgerIntegrityError = ledger.ledgerIntegrityError ?? idxLoad.integrityError ?? docCorruptErr ?? null;
    const indexedRec =
      idxLoad.integrityValid && idxLoad.index
        ? this.findMatchingDocIndexRecord(idxLoad.index, resolved)
        : null;

    const entryBelongsToLeaflet = (e: GeminiUsageLedgerEntry): boolean => {
      if (e.cacheHit || e.usageStatus === 'cache_hit_zero') return false;
      if (!resolved.isBatchLocalFallback) {
        const eDoc =
          e.documentId ||
          (e.fileFingerprint ? computeDocumentIdFromFingerprint(e.fileFingerprint, '') : null) ||
          (e.leafletId ? manifestMap.get(e.leafletId)?.documentId ?? null : null);
        if (eDoc && eDoc === resolved.docKey) return true;
        if (resolved.fileFingerprint && e.fileFingerprint && e.fileFingerprint === resolved.fileFingerprint) return true;
      }
      if (params.leafletId) {
        return (e.leafletId || 'unknown') === params.leafletId;
      }
      return true;
    };

    const resBelongsToLeaflet = (r: PersistedAuxiliaryReservation): boolean => {
      if (!resolved.isBatchLocalFallback) {
        const rDoc =
          r.documentId ||
          (r.fileFingerprint ? computeDocumentIdFromFingerprint(r.fileFingerprint, '') : null) ||
          (r.leafletId ? manifestMap.get(r.leafletId)?.documentId ?? null : null);
        if (rDoc && rDoc === resolved.docKey) return true;
        if (resolved.fileFingerprint && r.fileFingerprint && r.fileFingerprint === resolved.fileFingerprint) return true;
      }
      if (params.leafletId) {
        return (r.leafletId || 'unknown') === params.leafletId;
      }
      return true;
    };

    const combinedEntriesRaw: GeminiUsageLedgerEntry[] = [
      ...(ledger.entries || []).filter(entryBelongsToLeaflet),
      ...(indexedRec?.entries || [])
    ];
    const physicalEntries = deduplicatePhysicalLedgerEntries(combinedEntriesRaw).entries;

    const activeResMap = new Map<string, PersistedAuxiliaryReservation>();
    for (const r of [...(indexedRec?.pendingReservations || []), ...(ledger.pendingReservations || []).filter(resBelongsToLeaflet)]) {
      if ((r as any)._batchId === params.batchId && !(ledger.pendingReservations || []).some((lr) => lr.reservationId === r.reservationId)) {
        continue;
      }
      activeResMap.set(r.reservationId, r);
    }

    let measuredUsd = 0;
    let measuredSuccessfulUsd = 0;
    let measuredFailedUsd = 0;
    let uncertainExposureUsd = 0;
    for (const e of physicalEntries) {
      if (e.cacheHit) continue;
      if (typeof e.measuredCostUsd === 'number') {
        measuredUsd += e.measuredCostUsd;
        if (e.outcome === 'success' || e.outcome === 'truncated_max_tokens') {
          measuredSuccessfulUsd += e.measuredCostUsd;
        } else {
          measuredFailedUsd += e.measuredCostUsd;
        }
      } else if (e.usageStatus === 'unavailable_unknown' || e.measuredCostUsd == null) {
        uncertainExposureUsd += estimateUncertainEntryExposureUsd(e);
      }
    }

    let reservedUsd = 0;
    for (const r of activeResMap.values()) {
      reservedUsd += r.estimatedCostUsd;
    }

    measuredUsd = round8(measuredUsd);
    measuredSuccessfulUsd = round8(measuredSuccessfulUsd);
    measuredFailedUsd = round8(measuredFailedUsd);
    const releasedReservationsUsd = round8(Number((ledger as any).releasedReservationsUsd || 0));
    uncertainExposureUsd = round8(uncertainExposureUsd);
    reservedUsd = round8(reservedUsd);
    const effectiveCapUsd = this.resolveEffectiveCapUsd(ledger);
    const totalExposureUsd = round8(measuredUsd + reservedUsd + uncertainExposureUsd);
    const remainingUsd = ledgerIntegrityValid ? Math.max(0, round8(effectiveCapUsd - totalExposureUsd)) : 0;

    return {
      leafletId: params.leafletId ?? null,
      documentId: resolved.documentId,
      fileFingerprint: resolved.fileFingerprint,
      capUsd: effectiveCapUsd,
      measuredUsd,
      measuredSuccessfulUsd,
      measuredFailedUsd,
      releasedReservationsUsd,
      reservedUsd,
      uncertainExposureUsd,
      totalExposureUsd,
      remainingUsd,
      exhausted: !ledgerIntegrityValid || remainingUsd <= 0,
      preventedRequestsCount: Math.max(
        indexedRec?.preventedRequestsCount ?? 0,
        (ledger.auxiliaryPreventedRequestsCount ?? 0) +
          (ledger.matchingPreventedRequestsCount ?? 0) +
          (ledger.overallPreventedRequestsCount ?? 0)
      ),
      ledgerIntegrityValid,
      ledgerIntegrityError,
      lastStopReason: indexedRec?.lastStopReason ?? ledger.lastCapStopReason ?? null
    };
  }

  /**
   * Reserves budget against the single authoritative $2.50 per-leaflet AI cap.
   */
  public reserveLeafletBudget(params: {
    batchId: string;
    estimatedCostUsd: number;
    operationName: string;
    leafletId?: string | null;
    documentId?: string | null;
    fileFingerprint?: string | null;
    pageNumber?: number | null;
    isPrimaryB1?: boolean;
    budgetCategory?: GeminiBudgetCategory;
    explicitLedgerPath?: string;
  }): {
    allowed: boolean;
    reservationId?: string;
    blockedBy?: 'leaflet_cap' | 'ledger_corrupt';
    reason?: string;
    status: PerLeafletBudgetStatus;
  } {
    const est = Math.max(0, round8(params.estimatedCostUsd));
    const manifestMap = this.loadManifestLeafletMetaMap(params.batchId, params.explicitLedgerPath);
    const status = this.getLeafletBudgetStatus({
      batchId: params.batchId,
      leafletId: params.leafletId,
      documentId: params.documentId,
      fileFingerprint: params.fileFingerprint,
      explicitLedgerPath: params.explicitLedgerPath,
      manifestMap
    });

    if (!status.ledgerIntegrityValid) {
      return {
        allowed: false,
        blockedBy: 'ledger_corrupt',
        reason:
          status.ledgerIntegrityError ||
          'FINANCIAL_INTEGRITY_HOLD: Cannot establish cost accounting integrity; refusing chargeable dispatch.',
        status
      };
    }

    if (est > status.remainingUsd + 1e-9 || status.exhausted) {
      const targetLabel = params.leafletId || status.documentId || 'leaflet';
      const reason = `LEAFLET_AI_CAP_EXCEEDED: Per-leaflet AI spending limit ($${status.capUsd.toFixed(2)}) reached for ${targetLabel} (measured $${status.measuredUsd.toFixed(4)}, reserved/uncertain $${(status.reservedUsd + status.uncertainExposureUsd).toFixed(4)}, remaining $${status.remainingUsd.toFixed(4)}, est $${est.toFixed(4)} for ${params.operationName}).`;
      const ledger = this.loadLedger(params.batchId, params.explicitLedgerPath);
      ledger.overallPreventedRequestsCount = (ledger.overallPreventedRequestsCount ?? 0) + 1;
      ledger.lastCapStopReason = reason;
      ledger.updatedAt = new Date().toISOString();
      writeJsonAtomic(this.resolveLedgerPath(params.batchId, params.explicitLedgerPath), ledger);
      const docKey = this.resolveStableDocumentKey({
        batchId: params.batchId,
        leafletId: params.leafletId,
        documentId: params.documentId,
        fileFingerprint: params.fileFingerprint,
        explicitLedgerPath: params.explicitLedgerPath,
        manifestMap
      }).docKey;
      this.syncBatchLedgerToDocumentIndex(params.batchId, ledger, params.explicitLedgerPath, {
        preventedDocKey: docKey,
        preventedReason: reason
      });
      return {
        allowed: false,
        blockedBy: 'leaflet_cap',
        reason,
        status
      };
    }

    const opLower = (params.operationName || '').toLowerCase();
    const budgetCategory: GeminiBudgetCategory =
      params.budgetCategory === 'matching' || opLower.startsWith('catalog_matching') || opLower.startsWith('matching:')
        ? 'matching'
        : params.isPrimaryB1 && !opLower.includes('retry') && !opLower.includes('fallback') && !opLower.includes('split')
          ? 'primary_b1'
          : 'auxiliary';
    const prefix = budgetCategory === 'matching' ? 'matchres' : budgetCategory === 'primary_b1' ? 'b1res' : 'auxres';
    const reservationId = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const ledger = this.loadLedger(params.batchId, params.explicitLedgerPath);
    ledger.pendingReservations = ledger.pendingReservations || [];
    ledger.pendingReservations.push({
      reservationId,
      estimatedCostUsd: est,
      operationName: params.operationName,
      leafletId: params.leafletId ?? null,
      documentId: status.documentId ?? params.documentId ?? null,
      fileFingerprint: status.fileFingerprint ?? params.fileFingerprint ?? null,
      pageNumber: params.pageNumber ?? null,
      isPrimaryB1: budgetCategory === 'primary_b1',
      budgetCategory,
      createdAt: new Date().toISOString()
    });
    ledger.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.resolveLedgerPath(params.batchId, params.explicitLedgerPath), ledger);
    try {
      this.syncBatchLedgerToDocumentIndex(params.batchId, ledger, params.explicitLedgerPath);
    } catch (syncErr: any) {
      const syncMsg = syncErr?.message || String(syncErr);
      try {
        ledger.pendingReservations = (ledger.pendingReservations || []).filter(
          (r) => r.reservationId !== reservationId
        );
        ledger.updatedAt = new Date().toISOString();
        writeJsonAtomic(this.resolveLedgerPath(params.batchId, params.explicitLedgerPath), ledger);
      } catch {
        // Best-effort rollback before integrity hold
      }
      this.activateFinancialIntegrityHold(
        params.batchId,
        syncMsg,
        params.explicitLedgerPath
      );
      return {
        allowed: false,
        blockedBy: 'ledger_corrupt',
        reason: syncMsg,
        status: {
          ...status,
          remainingUsd: 0,
          exhausted: true,
          ledgerIntegrityValid: false,
          ledgerIntegrityError: syncMsg
        }
      };
    }

    return {
      allowed: true,
      reservationId,
      status: {
        ...status,
        reservedUsd: round8(status.reservedUsd + est),
        totalExposureUsd: round8(status.totalExposureUsd + est),
        remainingUsd: Math.max(0, round8(status.remainingUsd - est)),
        exhausted: Math.max(0, round8(status.remainingUsd - est)) <= 0
      }
    };
  }

  /**
   * Atomically reserves proportional matching cost shares across multiple participating leaflets.
   * Never creates partial reservations: if any leaflet cannot fund its proportional share,
   * returns the unaffordable leafletIds so the caller can exclude them and rebuild the request.
   */
  public reserveMultiLeafletBudget(params: {
    batchId: string;
    totalEstimatedCostUsd: number;
    operationName: string;
    participants: ProportionalParticipantWeight[];
    allocatedFromRequestId?: string | null;
    explicitLedgerPath?: string;
  }): {
    allowed: boolean;
    reservationGroupId?: string;
    allocations: Array<ProportionalParticipantWeight & { allocatedUsd: number; reservationId?: string }>;
    unaffordableLeafletIds: string[];
    blockedReasons: Record<string, string>;
  } {
    const manifestMap = this.loadManifestLeafletMetaMap(params.batchId, params.explicitLedgerPath);
    const allocatedShares = allocateProportionalUsd(params.totalEstimatedCostUsd, params.participants);
    const unaffordableLeafletIds: string[] = [];
    const blockedReasons: Record<string, string> = {};

    for (const share of allocatedShares) {
      const st = this.getLeafletBudgetStatus({
        batchId: params.batchId,
        leafletId: share.leafletId,
        documentId: share.documentId,
        fileFingerprint: share.fileFingerprint,
        explicitLedgerPath: params.explicitLedgerPath,
        manifestMap
      });
      if (!st.ledgerIntegrityValid) {
        unaffordableLeafletIds.push(share.leafletId);
        blockedReasons[share.leafletId] =
          st.ledgerIntegrityError || 'FINANCIAL_INTEGRITY_HOLD: Ledger integrity invalid.';
      } else if (share.allocatedUsd > st.remainingUsd + 1e-9 || st.exhausted) {
        unaffordableLeafletIds.push(share.leafletId);
        blockedReasons[share.leafletId] =
          `LEAFLET_AI_CAP_EXCEEDED: Leaflet ${share.leafletId} remaining $${st.remainingUsd.toFixed(4)} is below allocated matching share $${share.allocatedUsd.toFixed(4)} (cap $${LEAFLET_AI_CAP_USD.toFixed(2)}).`;
      }
    }

    if (unaffordableLeafletIds.length > 0) {
      return {
        allowed: false,
        allocations: allocatedShares,
        unaffordableLeafletIds,
        blockedReasons
      };
    }

    const reservationGroupId = `matchgrp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const ledger = this.loadLedger(params.batchId, params.explicitLedgerPath);
    ledger.pendingReservations = ledger.pendingReservations || [];
    const nowIso = new Date().toISOString();

    const reservedAllocations = allocatedShares.map((share, idx) => {
      const reservationId = `${reservationGroupId}_p${idx}`;
      const resolved = this.resolveStableDocumentKey({
        batchId: params.batchId,
        leafletId: share.leafletId,
        documentId: share.documentId,
        fileFingerprint: share.fileFingerprint,
        explicitLedgerPath: params.explicitLedgerPath,
        manifestMap
      });
      ledger.pendingReservations!.push({
        reservationId,
        estimatedCostUsd: share.allocatedUsd,
        operationName: params.operationName,
        leafletId: share.leafletId,
        documentId: resolved.documentId,
        fileFingerprint: resolved.fileFingerprint,
        allocatedFromRequestId: params.allocatedFromRequestId ?? null,
        reservationGroupId,
        isPrimaryB1: false,
        budgetCategory: 'matching',
        createdAt: nowIso
      });
      return {
        ...share,
        documentId: resolved.documentId,
        fileFingerprint: resolved.fileFingerprint,
        reservationId
      };
    });

    ledger.updatedAt = nowIso;
    writeJsonAtomic(this.resolveLedgerPath(params.batchId, params.explicitLedgerPath), ledger);
    try {
      this.syncBatchLedgerToDocumentIndex(params.batchId, ledger, params.explicitLedgerPath);
    } catch (syncErr: any) {
      const syncMsg = syncErr?.message || String(syncErr);
      const addedResIds = new Set(reservedAllocations.map((a) => a.reservationId).filter(Boolean));
      try {
        ledger.pendingReservations = (ledger.pendingReservations || []).filter(
          (r) => !addedResIds.has(r.reservationId)
        );
        ledger.updatedAt = new Date().toISOString();
        writeJsonAtomic(this.resolveLedgerPath(params.batchId, params.explicitLedgerPath), ledger);
      } catch {
        // Best-effort rollback before integrity hold
      }
      this.activateFinancialIntegrityHold(params.batchId, syncMsg, params.explicitLedgerPath);
      const blockedReasons: Record<string, string> = {};
      for (const p of params.participants) {
        blockedReasons[p.leafletId] = syncMsg;
      }
      return {
        allowed: false,
        allocations: allocatedShares,
        unaffordableLeafletIds: params.participants.map((p) => p.leafletId),
        blockedReasons
      };
    }

    return {
      allowed: true,
      reservationGroupId,
      allocations: reservedAllocations,
      unaffordableLeafletIds: [],
      blockedReasons: {}
    };
  }

  public releaseMultiLeafletReservations(
    batchId: string,
    reservationIds: Array<string | null | undefined>,
    explicitLedgerPath?: string
  ): void {
    const validIds = new Set(reservationIds.filter((id): id is string => Boolean(id)));
    if (validIds.size === 0) return;
    const ledger = this.loadLedger(batchId, explicitLedgerPath);
    if (ledger.ledgerIntegrityValid === false) return;
    const prevLen = (ledger.pendingReservations || []).length;
    const removedRes = (ledger.pendingReservations || []).filter((r) => validIds.has(r.reservationId));
    ledger.pendingReservations = (ledger.pendingReservations || []).filter((r) => !validIds.has(r.reservationId));
    if (ledger.pendingReservations.length !== prevLen) {
      const releasedDelta = removedRes.reduce((s, r) => s + (r.estimatedCostUsd || 0), 0);
      (ledger as any).releasedReservationsUsd = round8(Number((ledger as any).releasedReservationsUsd || 0) + releasedDelta);
      ledger.updatedAt = new Date().toISOString();
      writeJsonAtomic(this.resolveLedgerPath(batchId, explicitLedgerPath), ledger);
    }
    this.syncBatchLedgerToDocumentIndex(batchId, ledger, explicitLedgerPath, {
      removedReservationIds: Array.from(validIds)
    });
  }

  /**
   * Unified budget status under the permanent single $2.50 per-leaflet AI spending policy.
   * Obsolete auxiliaryCapUsd / matchingCapUsd / overallCapUsd parameters are accepted for
   * signature compatibility but are no longer enforced.
   */
  public getAuxiliaryBudgetStatus(
    batchId: string,
    options?: {
      leafletId?: string | null;
      documentId?: string | null;
      fileFingerprint?: string | null;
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
    leafletBudget?: PerLeafletBudgetStatus;
  } {
    const ledger = this.loadLedger(batchId, options?.explicitLedgerPath);
    const ledgerIntegrityValid = ledger.ledgerIntegrityValid !== false;
    const ledgerIntegrityError = ledger.ledgerIntegrityError ?? null;
    const leafletStatus = this.getLeafletBudgetStatus({
      batchId,
      leafletId: options?.leafletId,
      documentId: options?.documentId,
      fileFingerprint: options?.fileFingerprint,
      explicitLedgerPath: options?.explicitLedgerPath
    });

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
        if (bucket === 'auxiliary') auxiliarySpentUsd += e.measuredCostUsd;
        else if (bucket === 'matching') matchingSpentUsd += e.measuredCostUsd;
      } else if (e.usageStatus === 'unavailable_unknown' || e.measuredCostUsd == null) {
        const exp = estimateUncertainEntryExposureUsd(e);
        totalUncertainExposureUsd += exp;
        if (bucket === 'auxiliary') auxiliaryUncertainExposureUsd += exp;
        else if (bucket === 'matching') matchingUncertainExposureUsd += exp;
      }
    }

    let auxiliaryReservedUsd = 0;
    let matchingReservedUsd = 0;
    let totalReservedUsd = 0;
    for (const r of ledger.pendingReservations || []) {
      const rBucket = resolveReservationBudgetCategory(r);
      totalReservedUsd += r.estimatedCostUsd;
      if (rBucket === 'auxiliary') auxiliaryReservedUsd += r.estimatedCostUsd;
      else if (rBucket === 'matching') matchingReservedUsd += r.estimatedCostUsd;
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
    const matchingTotalExposureUsd = round8(matchingSpentUsd + matchingReservedUsd + matchingUncertainExposureUsd);
    const totalExposureUsd = round8(totalSpentUsd + totalUncertainExposureUsd + totalReservedUsd);
    const remainingUsd = leafletStatus.remainingUsd;
    const exhausted = leafletStatus.exhausted;

    return {
      auxiliaryBudgetUsd: LEAFLET_AI_CAP_USD,
      auxiliarySpentUsd,
      auxiliaryReservedUsd,
      auxiliaryUncertainExposureUsd,
      auxiliaryTotalExposureUsd,
      auxiliaryRemainingUsd: remainingUsd,
      auxiliaryPreventedRequestsCount: ledger.auxiliaryPreventedRequestsCount ?? 0,
      auxiliaryBudgetExhausted: exhausted,
      matchingBudgetUsd: LEAFLET_AI_CAP_USD,
      matchingSpentUsd,
      matchingReservedUsd,
      matchingUncertainExposureUsd,
      matchingTotalExposureUsd,
      matchingRemainingUsd: remainingUsd,
      matchingPreventedRequestsCount: ledger.matchingPreventedRequestsCount ?? 0,
      matchingBudgetExhausted: exhausted,
      ledgerIntegrityValid,
      ledgerIntegrityError,
      totalSpentUsd,
      totalUncertainExposureUsd,
      totalReservedUsd,
      totalExposureUsd,
      overallRemainingUsd: remainingUsd,
      overallBudgetExhausted: exhausted,
      overallPreventedRequestsCount: ledger.overallPreventedRequestsCount ?? 0,
      lastCapStopReason: leafletStatus.lastStopReason ?? ledger.lastCapStopReason ?? null,
      leafletBudget: leafletStatus
    };
  }

  public recordAuxiliaryPreventedRequest(
    batchId: string,
    explicitLedgerPath?: string,
    blockedBy: 'leaflet_cap' | 'auxiliary_cap' | 'matching_cap' | 'overall_cap' = 'leaflet_cap',
    reason?: string
  ): number {
    const ledger = this.loadLedger(batchId, explicitLedgerPath);
    if (ledger.ledgerIntegrityValid === false) {
      return ledger.overallPreventedRequestsCount ?? 0;
    }
    ledger.overallPreventedRequestsCount = (ledger.overallPreventedRequestsCount ?? 0) + 1;
    if (reason) {
      ledger.lastCapStopReason = reason;
    }
    ledger.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.resolveLedgerPath(batchId, explicitLedgerPath), ledger);
    void blockedBy;
    return ledger.overallPreventedRequestsCount;
  }

  /**
   * Unified budget reservation delegating exclusively to the single $2.50 per-leaflet cap.
   * Obsolete sub-cap and batch-cap arguments are ignored.
   */
  public reserveAuxiliaryBudget(params: {
    batchId: string;
    estimatedCostUsd: number;
    operationName: string;
    leafletId?: string | null;
    documentId?: string | null;
    fileFingerprint?: string | null;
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
    blockedBy?: 'leaflet_cap' | 'auxiliary_cap' | 'matching_cap' | 'overall_cap' | 'ledger_corrupt';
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
    const opLower = (params.operationName || '').toLowerCase();
    const budgetCategory: GeminiBudgetCategory =
      params.budgetCategory === 'matching' ||
      opLower.startsWith('catalog_matching') ||
      opLower.startsWith('matching:')
        ? 'matching'
        : params.isPrimaryB1 && !opLower.includes('retry') && !opLower.includes('fallback') && !opLower.includes('split')
          ? 'primary_b1'
          : 'auxiliary';

    const res = this.reserveLeafletBudget({
      batchId: params.batchId,
      estimatedCostUsd: params.estimatedCostUsd,
      operationName: params.operationName,
      leafletId: params.leafletId,
      documentId: params.documentId,
      fileFingerprint: params.fileFingerprint,
      pageNumber: params.pageNumber,
      isPrimaryB1: params.isPrimaryB1,
      budgetCategory,
      explicitLedgerPath: params.explicitLedgerPath
    });

    return {
      allowed: res.allowed,
      reservationId: res.reservationId,
      ...(res.blockedBy ? { blockedBy: res.blockedBy } : {}),
      ...(res.reason ? { reason: res.reason } : {}),
      budgetCategory,
      auxiliarySpentUsd: res.status.measuredUsd,
      auxiliaryReservedUsd: res.status.reservedUsd,
      auxiliaryRemainingUsd: res.status.remainingUsd,
      matchingSpentUsd: res.status.measuredUsd,
      matchingReservedUsd: res.status.reservedUsd,
      matchingRemainingUsd: res.status.remainingUsd,
      overallRemainingUsd: res.status.remainingUsd
    };
  }

  public releaseAuxiliaryReservation(batchId: string, reservationId?: string | null, explicitLedgerPath?: string): void {
    if (!reservationId) return;
    const ledger = this.loadLedger(batchId, explicitLedgerPath);
    if (ledger.ledgerIntegrityValid === false) return;
    const prevLen = (ledger.pendingReservations || []).length;
    const removedRes = (ledger.pendingReservations || []).filter((r) => r.reservationId === reservationId);
    ledger.pendingReservations = (ledger.pendingReservations || []).filter((r) => r.reservationId !== reservationId);
    if (ledger.pendingReservations.length !== prevLen) {
      const releasedDelta = removedRes.reduce((s, r) => s + (r.estimatedCostUsd || 0), 0);
      (ledger as any).releasedReservationsUsd = round8(Number((ledger as any).releasedReservationsUsd || 0) + releasedDelta);
      ledger.updatedAt = new Date().toISOString();
      writeJsonAtomic(this.resolveLedgerPath(batchId, explicitLedgerPath), ledger);
    }
    this.syncBatchLedgerToDocumentIndex(batchId, ledger, explicitLedgerPath, {
      removedReservationIds: [reservationId]
    });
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
    try {
      this.syncBatchLedgerToDocumentIndex(
        batchId,
        ledger,
        explicitLedgerPath,
        options?.resolveReservationId ? { removedReservationIds: [options.resolveReservationId] } : undefined
      );
    } catch (syncErr: any) {
      this.activateFinancialIntegrityHold(
        batchId,
        syncErr?.message || String(syncErr),
        explicitLedgerPath,
        entries.map((e) => e.requestId)
      );
      throw syncErr;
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
      if ((leaflet as any).transferStatus === 'transferred') continue;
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

    const countedPhysicalRequests = new Set<string>();
    const countedPhysicalFailedOrRetried = new Set<string>();
    const countedPhysicalUnknown = new Set<string>();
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

      const physicalKey = e.allocatedFromRequestId || e.requestId;
      const isFirstPhysicalOccurrence = !countedPhysicalRequests.has(physicalKey);
      if (isFirstPhysicalOccurrence) {
        countedPhysicalRequests.add(physicalKey);
        totalApiCalls++;
        totalInputTokens += e.promptTokens || 0;
        totalOutputTokens += e.responseTokens || 0;
        totalThinkingTokens += e.thinkingTokens || 0;
        totalCachedInputTokens += e.cachedInputTokens || 0;
      }
      lSum.apiCallsCount++;

      const isFailedOrRetried =
        e.outcome !== 'success' || Boolean(e.retryOfRequestId) || Boolean(e.recoveryParentRequestId);
      if (isFailedOrRetried) {
        if (!countedPhysicalFailedOrRetried.has(physicalKey)) {
          countedPhysicalFailedOrRetried.add(physicalKey);
          failedOrRetriedApiCalls++;
        }
        lSum.failedOrRetriedCallsCount++;
      }

      const isUnknown = e.usageStatus === 'unavailable_unknown' || e.measuredCostUsd === null;
      const costVal = isUnknown ? 0 : (e.measuredCostUsd || 0);

      if (isUnknown) {
        if (!countedPhysicalUnknown.has(physicalKey)) {
          countedPhysicalUnknown.add(physicalKey);
          unknownCostRequestsCount++;
          if (isFailedOrRetried) failedAndRetriedUnknownCount++;
        }
        lSum.unknownCostCallsCount++;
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
    const auxiliaryCapUsd = params.manifest?.approvedScope?.authorizedAuxiliaryBudgetUsd ?? undefined;
    const matchingCapUsd = params.manifest?.approvedScope?.authorizedMatchingBudgetUsd ?? undefined;
    const budgetStatus = this.getAuxiliaryBudgetStatus(params.batchId, {
      auxiliaryCapUsd,
      matchingCapUsd,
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

    const manifestLeafletById = new Map((params.manifest?.leaflets || []).map((ml) => [ml.leafletId, ml]));
    const manifestMetaMap = this.loadManifestLeafletMetaMap(params.batchId, params.explicitLedgerPath);
    const activeLeafletRows = Array.from(perLeafletMap.values()).filter(
      (l) => l.apiCallsCount > 0 || manifestLeafletById.has(l.leafletId)
    );
    const perLeafletBudgets: PerLeafletBudgetStatus[] = activeLeafletRows.map((l) => {
      const ml = manifestLeafletById.get(l.leafletId);
      const st = this.getLeafletBudgetStatus({
        batchId: params.batchId,
        leafletId: l.leafletId,
        documentId: ml?.documentId ?? null,
        fileFingerprint: ml?.fileFingerprint ?? null,
        explicitLedgerPath: params.explicitLedgerPath,
        manifestMap: manifestMetaMap
      });
      l.capUsd = st.capUsd;
      l.documentId = st.documentId;
      l.fileFingerprint = st.fileFingerprint;
      l.reservedUsd = st.reservedUsd;
      l.uncertainExposureUsd = st.uncertainExposureUsd;
      l.totalExposureUsd = st.totalExposureUsd;
      l.remainingUsd = st.remainingUsd;
      l.exhausted = st.exhausted;
      return st;
    });

    const effectiveBatchCapUsd =
      perLeafletBudgets[0]?.capUsd ??
      this.resolveEffectiveCapUsd(this.loadLedger(params.batchId, params.explicitLedgerPath));

    return {
      schemaVersion: 'wifran.gemini_cost_summary/1.0',
      batchId: params.batchId,
      latestRunId,
      totalMeasuredCostUsd,
      leafletCapUsd: effectiveBatchCapUsd,
      perLeafletBudgets,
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
      perLeaflet: activeLeafletRows,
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

  /**
   * Explicitly adjusts auxiliary and/or matching AI sub-caps for large batches
   * ONLY when approved by operator and strictly bounded within overall batch authorization.
   * Never resets spent/reserved/uncertain exposure or bypasses overallSpendingLimit.
   */
  public setAuthorizedSubCaps(params: {
    batchId: string;
    approvedByOperator: boolean;
    auxiliaryCapUsd?: number | null;
    matchingCapUsd?: number | null;
    overallCapUsd?: number | null;
    operatorId?: string | null;
    reason?: string | null;
    explicitLedgerPath?: string;
  }): {
    ledger: PersistedGeminiCostLedgerFile;
    previousAuxiliaryUsd: number;
    newAuxiliaryUsd: number;
    previousMatchingUsd: number;
    newMatchingUsd: number;
  } {
    if (params.approvedByOperator !== true) {
      throw new Error(
        'BUDGET_ADJUSTMENT_AUTH_REQUIRED: Adjusting auxiliary or matching allowances requires explicit operator approval.'
      );
    }

    const ledgerPath = this.resolveLedgerPath(params.batchId, params.explicitLedgerPath);
    const ledger = this.loadLedger(params.batchId, ledgerPath);
    if (ledger.ledgerIntegrityValid === false) {
      throw new Error(
        ledger.ledgerIntegrityError ||
          'FINANCIAL_INTEGRITY_HOLD: Cannot adjust budget allowances while financial integrity hold is active.'
      );
    }

    const currentStatus = this.getAuxiliaryBudgetStatus(params.batchId, {
      overallCapUsd: params.overallCapUsd ?? null,
      explicitLedgerPath: ledgerPath
    });
    const previousAuxiliaryUsd = currentStatus.auxiliaryBudgetUsd;
    const previousMatchingUsd = currentStatus.matchingBudgetUsd;

    const newAuxiliaryUsd =
      typeof params.auxiliaryCapUsd === 'number'
        ? round8(params.auxiliaryCapUsd)
        : previousAuxiliaryUsd;
    const newMatchingUsd =
      typeof params.matchingCapUsd === 'number'
        ? round8(params.matchingCapUsd)
        : previousMatchingUsd;

    if (!Number.isFinite(newAuxiliaryUsd) || newAuxiliaryUsd < 0) {
      throw new Error('INVALID_AUXILIARY_CAP: Auxiliary AI allowance must be a non-negative finite USD amount.');
    }
    if (!Number.isFinite(newMatchingUsd) || newMatchingUsd < 0) {
      throw new Error('INVALID_MATCHING_CAP: Matching AI allowance must be a non-negative finite USD amount.');
    }

    const overallCap =
      typeof params.overallCapUsd === 'number' &&
      Number.isFinite(params.overallCapUsd) &&
      params.overallCapUsd >= 0
        ? params.overallCapUsd
        : null;
    if (overallCap !== null) {
      const primaryExposureUsd = Math.max(
        0,
        round8(
          currentStatus.totalExposureUsd -
            currentStatus.auxiliaryTotalExposureUsd -
            currentStatus.matchingTotalExposureUsd
        )
      );
      const worstCaseAuthorizedUsd = round8(
        primaryExposureUsd +
          Math.max(newAuxiliaryUsd, currentStatus.auxiliaryTotalExposureUsd) +
          Math.max(newMatchingUsd, currentStatus.matchingTotalExposureUsd)
      );
      if (worstCaseAuthorizedUsd > overallCap + 1e-9) {
        throw new Error(
          `OVERALL_BUDGET_CAP_EXCEEDED: Adjusted sub-caps (primary $${primaryExposureUsd.toFixed(4)} + aux $${newAuxiliaryUsd.toFixed(4)} + matching $${newMatchingUsd.toFixed(4)} = $${worstCaseAuthorizedUsd.toFixed(4)}) exceed overall batch authorization ($${overallCap.toFixed(4)}).`
        );
      }
    }

    const adjustedAt = new Date().toISOString();
    ledger.authorizedAuxiliaryBudgetUsd = newAuxiliaryUsd;
    ledger.authorizedMatchingBudgetUsd = newMatchingUsd;
    ledger.budgetAdjustments = ledger.budgetAdjustments || [];
    ledger.budgetAdjustments.push({
      adjustedAt,
      operatorId: params.operatorId ?? 'operator',
      reason: params.reason ?? null,
      previousAuxiliaryUsd,
      newAuxiliaryUsd,
      previousMatchingUsd,
      newMatchingUsd,
      overallCapUsd: overallCap
    });
    ledger.updatedAt = adjustedAt;
    writeJsonAtomic(ledgerPath, ledger);

    return {
      ledger,
      previousAuxiliaryUsd,
      newAuxiliaryUsd,
      previousMatchingUsd,
      newMatchingUsd
    };
  }

  /**
   * Transfers entries (measured, failed, uncertain, retry/recovery lineage) and pending
   * reservations for selected leaflets from a parent batch ledger into a child split batch
   * ledger cleanly, preventing duplicate accounting and preserving unresolved exposure.
   */
  public transferLedgerForSplit(params: {
    parentBatchId: string;
    childBatchId: string;
    selectedLeafletIds: string[];
    transferredAt?: string;
    childShareRatio?: number;
    parentExplicitLedgerPath?: string;
    childExplicitLedgerPath?: string;
  }): {
    transferredEntriesCount: number;
    remainingEntriesCount: number;
    transferredReservationsCount: number;
    remainingReservationsCount: number;
    parentAuxiliaryBudgetUsd: number;
    childAuxiliaryBudgetUsd: number;
    parentMatchingBudgetUsd: number;
    childMatchingBudgetUsd: number;
  } {
    const selectedSet = new Set(params.selectedLeafletIds || []);
    const parentPath = this.resolveLedgerPath(params.parentBatchId, params.parentExplicitLedgerPath);
    const childPath = this.resolveLedgerPath(params.childBatchId, params.childExplicitLedgerPath);
    const parentLedger = this.loadLedger(params.parentBatchId, parentPath);
    if (parentLedger.ledgerIntegrityValid === false) {
      throw new Error(
        parentLedger.ledgerIntegrityError ||
          'FINANCIAL_INTEGRITY_HOLD: Cannot transfer ledger for split while financial integrity hold is active.'
      );
    }
    const existingChild = this.loadLedger(params.childBatchId, childPath);
    const nowIso = params.transferredAt || new Date().toISOString();

    // Collect entries owned by selected leaflets plus any linked retry/recovery lineage
    const transferredReqIds = new Set<string>(
      parentLedger.entries
        .filter((e) => e.leafletId && selectedSet.has(e.leafletId))
        .map((e) => e.requestId)
    );
    let addedLineage = true;
    while (addedLineage) {
      addedLineage = false;
      for (const e of parentLedger.entries) {
        if (transferredReqIds.has(e.requestId)) continue;
        if (
          (e.retryOfRequestId && transferredReqIds.has(e.retryOfRequestId)) ||
          (e.recoveryParentRequestId && transferredReqIds.has(e.recoveryParentRequestId))
        ) {
          transferredReqIds.add(e.requestId);
          addedLineage = true;
        }
      }
    }

    const transferredEntries: GeminiUsageLedgerEntry[] = [];
    const remainingEntries: GeminiUsageLedgerEntry[] = [];
    for (const e of parentLedger.entries) {
      if (transferredReqIds.has(e.requestId)) {
        transferredEntries.push({
          ...JSON.parse(JSON.stringify(e)),
          batchId: params.childBatchId,
          transferredFromBatchId: e.transferredFromBatchId || params.parentBatchId
        });
      } else {
        remainingEntries.push(e);
      }
    }

    // Deduplicate entries when merging into child (preserving lineage + failed/unknown records)
    const childEntriesById = new Map<string, GeminiUsageLedgerEntry>();
    for (const existing of existingChild.entries || []) {
      childEntriesById.set(existing.requestId, existing);
    }
    for (const moved of transferredEntries) {
      if (!childEntriesById.has(moved.requestId)) {
        childEntriesById.set(moved.requestId, moved);
      }
    }
    const mergedChildEntries = Array.from(childEntriesById.values());

    // Partition pendingReservations without dropping unresolved exposure
    const transferredReservations: PersistedAuxiliaryReservation[] = [];
    const remainingReservations: PersistedAuxiliaryReservation[] = [];
    for (const r of parentLedger.pendingReservations || []) {
      if (r.leafletId && selectedSet.has(r.leafletId)) {
        transferredReservations.push(JSON.parse(JSON.stringify(r)));
      } else {
        remainingReservations.push(r);
      }
    }
    const existingChildResIds = new Set((existingChild.pendingReservations || []).map((r) => r.reservationId));
    const mergedChildReservations = [
      ...(existingChild.pendingReservations || []),
      ...transferredReservations.filter((r) => !existingChildResIds.has(r.reservationId))
    ];

    // Partition auxiliary & matching sub-caps strictly without duplicating or reverting exhausted $0.00 caps to defaults
    const preSplitAuxCap =
      typeof parentLedger.authorizedAuxiliaryBudgetUsd === 'number' &&
      Number.isFinite(parentLedger.authorizedAuxiliaryBudgetUsd) &&
      parentLedger.authorizedAuxiliaryBudgetUsd >= 0
        ? parentLedger.authorizedAuxiliaryBudgetUsd
        : DEFAULT_AUXILIARY_AI_CAP_USD;
    const preSplitMatchCap =
      typeof parentLedger.authorizedMatchingBudgetUsd === 'number' &&
      Number.isFinite(parentLedger.authorizedMatchingBudgetUsd) &&
      parentLedger.authorizedMatchingBudgetUsd >= 0
        ? parentLedger.authorizedMatchingBudgetUsd
        : DEFAULT_MATCHING_AI_CAP_USD;

    const computeSliceBucketExposure = (
      entriesList: GeminiUsageLedgerEntry[],
      reservationsList: PersistedAuxiliaryReservation[]
    ): { auxExposure: number; matchExposure: number; hadAuxExposure: boolean } => {
      const pIds = computePrimaryB1RequestIds(entriesList);
      let aux = 0;
      let match = 0;
      let hadAux = false;
      for (const e of entriesList) {
        if (e.cacheHit) continue;
        const cat = classifyLedgerEntryBudgetCategory(e, pIds);
        const exp =
          typeof e.measuredCostUsd === 'number'
            ? e.measuredCostUsd
            : e.usageStatus === 'unavailable_unknown'
              ? (e.reservedEstimatedCostUsd ?? 0)
              : 0;
        if (cat === 'auxiliary') {
          aux += exp;
          if (e.usageStatus === 'unavailable_unknown' || exp > 0) hadAux = true;
        } else if (cat === 'matching') {
          match += exp;
        }
        if (e.usageStatus === 'unavailable_unknown') {
          hadAux = true;
        }
      }
      for (const r of reservationsList) {
        const rb = resolveReservationBudgetCategory(r);
        if (rb === 'auxiliary') {
          aux += r.estimatedCostUsd;
          hadAux = true;
        } else if (rb === 'matching') {
          match += r.estimatedCostUsd;
        }
      }
      return { auxExposure: round8(aux), matchExposure: round8(match), hadAuxExposure: hadAux };
    };

    const childSlice = computeSliceBucketExposure(mergedChildEntries, mergedChildReservations);
    const parentSlice = computeSliceBucketExposure(remainingEntries, remainingReservations);
    const shareRatio =
      typeof params.childShareRatio === 'number' && Number.isFinite(params.childShareRatio)
        ? Math.min(1, Math.max(0, params.childShareRatio))
        : 0.5;

    const partitionCap = (totalCap: number, childExp: number, parentExp: number): { childCap: number; parentCap: number } => {
      const remainingPool = Math.max(0, round8(totalCap - (childExp + parentExp)));
      const childCap = Number(Math.min(totalCap, childExp + remainingPool * shareRatio).toFixed(4));
      const parentCap = Number(Math.max(0, totalCap - childCap).toFixed(4));
      return { childCap, parentCap };
    };

    const auxPartition = partitionCap(preSplitAuxCap, childSlice.auxExposure, parentSlice.auxExposure);
    const matchPartition = partitionCap(preSplitMatchCap, childSlice.matchExposure, parentSlice.matchExposure);

    const transferredHadAuxOrUnknown = childSlice.hadAuxExposure;
    const remainingHasAuxExposure = parentSlice.hadAuxExposure;

    const parentAuxPrev = parentLedger.auxiliaryPreventedRequestsCount ?? 0;
    const parentMatchPrev = parentLedger.matchingPreventedRequestsCount ?? 0;
    const parentOverallPrev = parentLedger.overallPreventedRequestsCount ?? 0;

    // Move prevented counts & stop reason to child when transferred leaflets owned the auxiliary exposure
    const moveAuxPreventedToChild = transferredHadAuxOrUnknown && !remainingHasAuxExposure && parentAuxPrev > 0;

    const nextChildLedger: PersistedGeminiCostLedgerFile = {
      schemaVersion: 'wifran.gemini_cost_ledger/1.0',
      batchId: params.childBatchId,
      latestRunId: existingChild.latestRunId ?? parentLedger.latestRunId ?? null,
      updatedAt: nowIso,
      auxiliaryPreventedRequestsCount: Math.max(
        existingChild.auxiliaryPreventedRequestsCount ?? 0,
        transferredHadAuxOrUnknown ? parentAuxPrev : 0
      ),
      matchingPreventedRequestsCount: existingChild.matchingPreventedRequestsCount ?? 0,
      overallPreventedRequestsCount: Math.max(
        existingChild.overallPreventedRequestsCount ?? 0,
        parentOverallPrev
      ),
      lastCapStopReason:
        existingChild.lastCapStopReason ??
        (transferredHadAuxOrUnknown ? parentLedger.lastCapStopReason ?? null : null),
      pendingReservations: mergedChildReservations,
      ledgerIntegrityValid: existingChild.ledgerIntegrityValid ?? true,
      ledgerIntegrityError: existingChild.ledgerIntegrityError ?? null,
      authorizedAuxiliaryBudgetUsd: auxPartition.childCap,
      authorizedMatchingBudgetUsd: matchPartition.childCap,
      entries: mergedChildEntries
    };

    const nextParentLedger: PersistedGeminiCostLedgerFile = {
      ...parentLedger,
      updatedAt: nowIso,
      entries: remainingEntries,
      pendingReservations: remainingReservations,
      auxiliaryPreventedRequestsCount: moveAuxPreventedToChild ? 0 : parentAuxPrev,
      matchingPreventedRequestsCount: parentMatchPrev,
      overallPreventedRequestsCount: parentOverallPrev,
      lastCapStopReason: moveAuxPreventedToChild ? null : (parentLedger.lastCapStopReason ?? null),
      authorizedAuxiliaryBudgetUsd: auxPartition.parentCap,
      authorizedMatchingBudgetUsd: matchPartition.parentCap
    };

    writeJsonAtomic(childPath, nextChildLedger);
    writeJsonAtomic(parentPath, nextParentLedger);
    this.syncBatchLedgerToDocumentIndex(params.parentBatchId, nextParentLedger, params.parentExplicitLedgerPath);
    this.syncBatchLedgerToDocumentIndex(params.childBatchId, nextChildLedger, params.childExplicitLedgerPath);

    return {
      transferredEntriesCount: transferredEntries.length,
      remainingEntriesCount: remainingEntries.length,
      transferredReservationsCount: transferredReservations.length,
      remainingReservationsCount: remainingReservations.length,
      parentAuxiliaryBudgetUsd: auxPartition.parentCap,
      childAuxiliaryBudgetUsd: auxPartition.childCap,
      parentMatchingBudgetUsd: matchPartition.parentCap,
      childMatchingBudgetUsd: matchPartition.childCap
    };
  }

  /**
   * Idempotent, deterministic reconciliation procedure for an already-split batch pair
   * (parent + child). Deduplicates archive mirrors against their exact live physical request
   * hashes, routes transferred-leaflet entries & archives strictly to child, preserves all
   * pending reservations, failures, uncertain exposure and retry lineage without ever dropping
   * distinct physical requests that happen to share token counts, and partitions aggregate
   * overall/auxiliary/matching authorizations strictly without exceeding original caps.
   */
  public reconcileSplitBatchLedgers(params: {
    parentBatchId: string;
    childBatchId: string;
    transferredLeafletIds: string[];
    transferredWorkspaceDirs?: Array<{ leafletId: string; workspacePath: string }>;
    overallAuthorizedBudgetUsd?: number | null;
    parentOverallBudgetUsd?: number;
    childOverallBudgetUsd?: number;
    parentAuxiliaryBudgetUsd?: number;
    childAuxiliaryBudgetUsd?: number;
    parentMatchingBudgetUsd?: number;
    childMatchingBudgetUsd?: number;
    childRemainingPageShareRatio?: number;
    childTotalPageShareRatio?: number;
    reconciledAt?: string;
    parentExplicitLedgerPath?: string;
    childExplicitLedgerPath?: string;
  }): {
    parentBatchId: string;
    childBatchId: string;
    parentEntriesCount: number;
    childEntriesCount: number;
    parentPendingReservationsCount: number;
    childPendingReservationsCount: number;
    parentMeasuredUsd: number;
    parentUncertainUsd: number;
    parentReservedUsd: number;
    childMeasuredUsd: number;
    childUncertainUsd: number;
    childReservedUsd: number;
    dedupedArchiveMirrorsCount: number;
    recoveredMissingArchiveEntriesCount: number;
    parentOverallBudgetUsd: number | null;
    childOverallBudgetUsd: number | null;
    parentAuxiliaryBudgetUsd: number;
    childAuxiliaryBudgetUsd: number;
    parentMatchingBudgetUsd: number;
    childMatchingBudgetUsd: number;
  } {
    const selectedSet = new Set(params.transferredLeafletIds || []);
    const parentPath = this.resolveLedgerPath(params.parentBatchId, params.parentExplicitLedgerPath);
    const childPath = this.resolveLedgerPath(params.childBatchId, params.childExplicitLedgerPath);
    const parentLedger = this.loadLedger(params.parentBatchId, parentPath);
    const existingChild = this.loadLedger(params.childBatchId, childPath);
    const nowIso = params.reconciledAt || new Date().toISOString();

    const collectTransferredRequestIds = (entries: GeminiUsageLedgerEntry[]): Set<string> => {
      const ids = new Set<string>(
        entries.filter((e) => e.leafletId && selectedSet.has(e.leafletId)).map((e) => e.requestId)
      );
      let changed = true;
      while (changed) {
        changed = false;
        for (const e of entries) {
          if (ids.has(e.requestId)) continue;
          if (
            (e.retryOfRequestId && ids.has(e.retryOfRequestId)) ||
            (e.recoveryParentRequestId && ids.has(e.recoveryParentRequestId))
          ) {
            ids.add(e.requestId);
            changed = true;
          }
        }
      }
      return ids;
    };

    const parentTransferredIds = collectTransferredRequestIds(parentLedger.entries || []);
    const combinedChildPoolRaw: GeminiUsageLedgerEntry[] = [];
    const combinedParentPoolRaw: GeminiUsageLedgerEntry[] = [];

    for (const e of parentLedger.entries || []) {
      if (parentTransferredIds.has(e.requestId)) {
        combinedChildPoolRaw.push({
          ...JSON.parse(JSON.stringify(e)),
          batchId: params.childBatchId,
          transferredFromBatchId: e.transferredFromBatchId || params.parentBatchId
        });
      } else {
        combinedParentPoolRaw.push(JSON.parse(JSON.stringify(e)));
      }
    }
    for (const e of existingChild.entries || []) {
      if (e.leafletId && !selectedSet.has(e.leafletId)) {
        combinedParentPoolRaw.push({
          ...JSON.parse(JSON.stringify(e)),
          batchId: params.parentBatchId
        });
      } else {
        combinedChildPoolRaw.push({
          ...JSON.parse(JSON.stringify(e)),
          batchId: params.childBatchId,
          transferredFromBatchId: e.transferredFromBatchId || params.parentBatchId
        });
      }
    }

    const extractArchiveRef = (
      requestId: string
    ): { isArchiveMirror: boolean; sha64: string | null; sha8: string | null; isFallback: boolean } => {
      const archMatch = requestId.match(/:archive:([0-9a-f]{64})(?:[^0-9a-f]|$)/i);
      if (archMatch) {
        const sha64 = archMatch[1].toLowerCase();
        return {
          isArchiveMirror: true,
          sha64,
          sha8: sha64.slice(0, 8),
          isFallback: requestId.toLowerCase().includes('fallback')
        };
      }
      const liveMatch = requestId.match(/:([0-9a-f]{8})$/i);
      return {
        isArchiveMirror: false,
        sha64: null,
        sha8: liveMatch ? liveMatch[1].toLowerCase() : null,
        isFallback: requestId.toLowerCase().includes('fallback')
      };
    };

    const pickRicherEntry = (a: GeminiUsageLedgerEntry, b: GeminiUsageLedgerEntry): GeminiUsageLedgerEntry => {
      const score = (e: GeminiUsageLedgerEntry): number =>
        (e.requestId.includes(':archive:') || e.requestId.startsWith('historical_archive_') ? 0 : 100) +
        (typeof e.measuredCostUsd === 'number' ? 10 : 0) +
        (e.retryOfRequestId ? 2 : 0) +
        (e.recoveryParentRequestId ? 2 : 0) +
        (e.logicalOperationId ? 1 : 0);
      return score(b) > score(a) ? b : a;
    };

    let dedupedArchiveMirrorsCount = 0;
    let recoveredMissingArchiveEntriesCount = 0;

    const dedupPool = (rawEntries: GeminiUsageLedgerEntry[]): GeminiUsageLedgerEntry[] => {
      const byExactRequestId = new Map<string, GeminiUsageLedgerEntry>();
      for (const entry of rawEntries) {
        const prev = byExactRequestId.get(entry.requestId);
        byExactRequestId.set(entry.requestId, prev ? pickRicherEntry(prev, entry) : entry);
      }

      const uniqueIdEntries = Array.from(byExactRequestId.values());
      const liveEntries: GeminiUsageLedgerEntry[] = [];
      const archiveEntries: GeminiUsageLedgerEntry[] = [];
      for (const e of uniqueIdEntries) {
        const ref = extractArchiveRef(e.requestId);
        if (ref.isArchiveMirror && ref.sha8) {
          archiveEntries.push(e);
        } else {
          liveEntries.push(e);
        }
      }

      // Pair archive mirrors 1-to-1 with live physical entries sharing exact sha8 + page + stage + outcome.
      // Never collapse distinct live attempts or repeated requests with different hashes/timestamps.
      const pairedLiveIndices = new Set<number>();
      const unmatchedArchiveEntries: GeminiUsageLedgerEntry[] = [];
      for (const arch of archiveEntries) {
        const archRef = extractArchiveRef(arch.requestId);
        let matchedIdx = -1;
        for (let idx = 0; idx < liveEntries.length; idx++) {
          if (pairedLiveIndices.has(idx)) continue;
          const live = liveEntries[idx];
          const liveRef = extractArchiveRef(live.requestId);
          if (!liveRef.sha8 || liveRef.sha8 !== archRef.sha8) continue;
          if ((live.leafletId || null) !== (arch.leafletId || null)) continue;
          if ((live.pageNumber ?? null) !== (arch.pageNumber ?? null)) continue;
          if (live.stageCategory !== arch.stageCategory) continue;
          const liveSucceeded = live.outcome === 'success';
          const archSucceeded = arch.outcome === 'success';
          if (liveSucceeded !== archSucceeded) continue;
          if (
            typeof live.promptTokens === 'number' &&
            typeof arch.promptTokens === 'number' &&
            (live.promptTokens !== arch.promptTokens ||
              live.responseTokens !== arch.responseTokens ||
              (live.thinkingTokens ?? 0) !== (arch.thinkingTokens ?? 0))
          ) {
            continue;
          }
          const tLive = Date.parse(live.startedAt);
          const tArch = Date.parse(arch.startedAt);
          if (Number.isFinite(tLive) && Number.isFinite(tArch) && Math.abs(tLive - tArch) > 180_000) {
            continue;
          }
          matchedIdx = idx;
          break;
        }
        if (matchedIdx >= 0) {
          pairedLiveIndices.add(matchedIdx);
          const target = liveEntries[matchedIdx];
          if (typeof target.measuredCostUsd !== 'number' && typeof arch.measuredCostUsd === 'number') {
            target.measuredCostUsd = arch.measuredCostUsd;
          }
          dedupedArchiveMirrorsCount += 1;
        } else {
          unmatchedArchiveEntries.push(arch);
        }
      }

      return [...liveEntries, ...unmatchedArchiveEntries].sort((a, b) => {
        const timeCmp = String(a.startedAt).localeCompare(String(b.startedAt));
        return timeCmp !== 0 ? timeCmp : a.requestId.localeCompare(b.requestId);
      });
    };

    const nextParentEntries = dedupPool(combinedParentPoolRaw);
    const nextChildEntries = dedupPool(combinedChildPoolRaw);

    // Cross-check transferred workspace archives to ensure zero unrecorded physical provider calls
    for (const ws of params.transferredWorkspaceDirs || []) {
      const archiveDir = join(ws.workspacePath, 'hybrid_v3_archive');
      if (!existsSync(archiveDir)) continue;
      let files: string[] = [];
      try {
        files = readdirSync(archiveDir).filter((f) => f.endsWith('.raw.json')).sort();
      } catch {
        continue;
      }
      for (const fileName of files) {
        const shaMatch = fileName.match(/^([0-9a-f]{64})_/i);
        if (!shaMatch) continue;
        const sha64 = shaMatch[1].toLowerCase();
        const sha8 = sha64.slice(0, 8);
        const isErrorFile = fileName.endsWith('_error.raw.json');
        const isFallbackFile = fileName.includes('_fallback_error.raw.json');
        let raw: Record<string, any> | null = null;
        try {
          raw = JSON.parse(readFileSync(join(archiveDir, fileName), 'utf8'));
        } catch {
          continue;
        }
        if (!raw) continue;
        const rawPageNum = typeof raw.pageNumber === 'number' && Number.isFinite(raw.pageNumber) ? raw.pageNumber : null;
        const rawStageCategory: GeminiUsageStageCategory =
          raw.stageCategory ||
          (raw.requestKind === 'card_crop'
            ? 'b2_selective_crop'
            : raw.requestKind === 'page_context'
              ? 'other_gemini'
              : 'b1_full_page');
        const fileSucceeded = !isErrorFile && (!raw.finishReason || raw.finishReason === 'STOP');

        const alreadyCovered = nextChildEntries.some((e) => {
          const ref = extractArchiveRef(e.requestId);
          if (ref.isArchiveMirror && ref.sha64 === sha64 && ref.isFallback === isFallbackFile) return true;
          if (!ref.isArchiveMirror && ref.sha8 === sha8) {
            if ((e.leafletId || ws.leafletId) !== ws.leafletId) return false;
            if (rawPageNum !== null && e.pageNumber != null && e.pageNumber !== rawPageNum) return false;
            const eSucceeded = e.outcome === 'success';
            if (eSucceeded !== fileSucceeded) return false;
            if (!eSucceeded && Boolean(e.fallbackActivated) !== isFallbackFile) return false;
            return true;
          }
          return false;
        });
        if (alreadyCovered) continue;

        const usageMeta = raw.usageMetadataRaw || null;
        const model = String(raw.model || 'gemini-3.8-flash');
        const requestedTier: 'flex' | 'standard' =
          (raw.requestedTier || raw.tier) === 'standard' || usageMeta?.trafficType === 'ON_DEMAND_STANDARD'
            ? 'standard'
            : 'flex';
        const actualTier =
          raw.actualTier ??
          (usageMeta?.trafficType === 'ON_DEMAND_FLEX' ? 'flex' : usageMeta?.trafficType ? String(usageMeta.trafficType) : null);
        const durationMs = typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) ? raw.durationMs : 0;
        const fileStats = statSync(join(archiveDir, fileName));
        const completedAtIso = new Date(fileStats.mtimeMs).toISOString();
        const startedAtIso = new Date(Math.max(0, fileStats.mtimeMs - durationMs)).toISOString();

        const resolvedProvider: 'vertex_ai' | 'gemini_developer' | 'mock' =
          raw.apiProvider === 'gemini_developer' || raw.apiProvider === 'mock' || raw.apiProvider === 'vertex_ai'
            ? raw.apiProvider
            : 'vertex_ai';
        const outcome: GeminiUsageOutcome = isErrorFile
          ? 'failed'
          : raw.finishReason === 'MAX_TOKENS'
            ? 'truncated_max_tokens'
            : 'success';
        const hasUsage = Boolean(usageMeta && typeof usageMeta.promptTokenCount === 'number');
        const recoveredId = `historical_archive_${ws.leafletId}:${ws.leafletId}:archive:${sha64}${isFallbackFile ? ':fallback' : ''}`;
        const builtEntry = buildLedgerEntryFromProviderCall({
          requestId: recoveredId,
          batchId: params.childBatchId,
          runId: existingChild.latestRunId ?? parentLedger.latestRunId ?? `reconciled_${params.childBatchId}`,
          leafletId: ws.leafletId,
          pageNumber: rawPageNum,
          sourceOfferId: raw.sourceOfferId ?? null,
          sourceAnchor: rawPageNum != null ? `page:${rawPageNum}` : null,
          stageCategory: rawStageCategory,
          requestPurpose: isErrorFile
            ? 'b1_full_page_failed'
            : raw.finishReason === 'MAX_TOKENS'
              ? 'b1_full_page_max_tokens'
              : (raw.requestPurpose || 'b1_full_page'),
          modelId: model,
          modelVersion: model,
          apiProvider: resolvedProvider,
          requestedTier,
          actualTier,
          startedAt: startedAtIso,
          completedAt: completedAtIso,
          durationMs,
          outcome,
          finishReason: raw.finishReason ? String(raw.finishReason) : (isErrorFile ? 'FAILED' : 'STOP'),
          cacheHit: false,
          usageReported: hasUsage,
          ...(hasUsage
            ? {
                usage: {
                  promptTokenCount: usageMeta.promptTokenCount,
                  thoughtsTokenCount: usageMeta.thoughtsTokenCount ?? usageMeta.thinkingTokenCount ?? 0,
                  candidatesTokenCount: usageMeta.candidatesTokenCount || 0,
                  totalTokenCount: usageMeta.totalTokenCount,
                  cachedContentTokenCount: usageMeta.cachedContentTokenCount || 0
                },
                rawUsageMetadata: usageMeta
              }
            : {}),
          errorMessage: raw.errorMessage ? String(raw.errorMessage).slice(0, 240) : raw.errorCode ? String(raw.errorCode) : null,
          fallbackActivated: Boolean(raw.isFallback ?? isFallbackFile),
          attemptNumber: isFallbackFile ? 2 : 1
        });
        builtEntry.transferredFromBatchId = params.parentBatchId;
        nextChildEntries.push(builtEntry);
        recoveredMissingArchiveEntriesCount += 1;
      }
    }

    nextChildEntries.sort((a, b) => {
      const timeCmp = String(a.startedAt).localeCompare(String(b.startedAt));
      return timeCmp !== 0 ? timeCmp : a.requestId.localeCompare(b.requestId);
    });

    // Partition pendingReservations without dropping or duplicating any reservation
    const childResById = new Map<string, PersistedAuxiliaryReservation>();
    const parentResById = new Map<string, PersistedAuxiliaryReservation>();
    for (const r of [...(parentLedger.pendingReservations || []), ...(existingChild.pendingReservations || [])]) {
      if (r.leafletId && selectedSet.has(r.leafletId)) {
        childResById.set(r.reservationId, JSON.parse(JSON.stringify(r)));
      } else {
        parentResById.set(r.reservationId, JSON.parse(JSON.stringify(r)));
      }
    }
    const nextChildReservations = Array.from(childResById.values()).sort((a, b) => a.reservationId.localeCompare(b.reservationId));
    const nextParentReservations = Array.from(parentResById.values()).sort((a, b) => a.reservationId.localeCompare(b.reservationId));

    const summarizeSlice = (
      entries: GeminiUsageLedgerEntry[],
      reservations: PersistedAuxiliaryReservation[]
    ): {
      measuredUsd: number;
      uncertainUsd: number;
      reservedUsd: number;
      totalExposureUsd: number;
      auxExposureUsd: number;
      matchExposureUsd: number;
      hadAuxOrUnknown: boolean;
    } => {
      const pIds = computePrimaryB1RequestIds(entries);
      let measuredUsd = 0;
      let uncertainUsd = 0;
      let auxExposureUsd = 0;
      let matchExposureUsd = 0;
      let hadAuxOrUnknown = false;
      for (const e of entries) {
        if (e.cacheHit) continue;
        const cat = classifyLedgerEntryBudgetCategory(e, pIds);
        const exp =
          typeof e.measuredCostUsd === 'number'
            ? e.measuredCostUsd
            : e.usageStatus === 'unavailable_unknown'
              ? (e.reservedEstimatedCostUsd ?? 0)
              : 0;
        if (typeof e.measuredCostUsd === 'number') {
          measuredUsd += e.measuredCostUsd;
        } else if (e.usageStatus === 'unavailable_unknown') {
          uncertainUsd += e.reservedEstimatedCostUsd ?? 0;
          hadAuxOrUnknown = true;
        }
        if (cat === 'auxiliary') {
          auxExposureUsd += exp;
          if (e.usageStatus === 'unavailable_unknown' || exp > 0) hadAuxOrUnknown = true;
        } else if (cat === 'matching') {
          matchExposureUsd += exp;
        }
      }
      let reservedUsd = 0;
      for (const r of reservations) {
        reservedUsd += r.estimatedCostUsd;
        const rb = resolveReservationBudgetCategory(r);
        if (rb === 'auxiliary') {
          auxExposureUsd += r.estimatedCostUsd;
          hadAuxOrUnknown = true;
        } else if (rb === 'matching') {
          matchExposureUsd += r.estimatedCostUsd;
        }
      }
      return {
        measuredUsd: round8(measuredUsd),
        uncertainUsd: round8(uncertainUsd),
        reservedUsd: round8(reservedUsd),
        totalExposureUsd: round8(measuredUsd + uncertainUsd + reservedUsd),
        auxExposureUsd: round8(auxExposureUsd),
        matchExposureUsd: round8(matchExposureUsd),
        hadAuxOrUnknown
      };
    };

    const parentTotals = summarizeSlice(nextParentEntries, nextParentReservations);
    const childTotals = summarizeSlice(nextChildEntries, nextChildReservations);

    const familyAuxPoolUsd =
      typeof params.parentAuxiliaryBudgetUsd === 'number' && typeof params.childAuxiliaryBudgetUsd === 'number'
        ? round8(params.parentAuxiliaryBudgetUsd + params.childAuxiliaryBudgetUsd)
        : DEFAULT_AUXILIARY_AI_CAP_USD;
    const familyMatchPoolUsd =
      typeof params.parentMatchingBudgetUsd === 'number' && typeof params.childMatchingBudgetUsd === 'number'
        ? round8(params.parentMatchingBudgetUsd + params.childMatchingBudgetUsd)
        : DEFAULT_MATCHING_AI_CAP_USD;

    const remainingPageRatio =
      typeof params.childRemainingPageShareRatio === 'number' && Number.isFinite(params.childRemainingPageShareRatio)
        ? Math.min(1, Math.max(0, params.childRemainingPageShareRatio))
        : 0;
    const totalPageRatio =
      typeof params.childTotalPageShareRatio === 'number' && Number.isFinite(params.childTotalPageShareRatio)
        ? Math.min(1, Math.max(0, params.childTotalPageShareRatio))
        : 0.5;

    let childAuxiliaryBudgetUsd: number;
    let parentAuxiliaryBudgetUsd: number;
    if (typeof params.childAuxiliaryBudgetUsd === 'number' && typeof params.parentAuxiliaryBudgetUsd === 'number') {
      childAuxiliaryBudgetUsd = Number(Math.max(0, params.childAuxiliaryBudgetUsd).toFixed(4));
      parentAuxiliaryBudgetUsd = Number(Math.max(0, params.parentAuxiliaryBudgetUsd).toFixed(4));
    } else {
      const auxRemPool = Math.max(0, round8(familyAuxPoolUsd - (childTotals.auxExposureUsd + parentTotals.auxExposureUsd)));
      childAuxiliaryBudgetUsd = Number(
        Math.min(familyAuxPoolUsd, childTotals.auxExposureUsd + auxRemPool * totalPageRatio).toFixed(4)
      );
      parentAuxiliaryBudgetUsd = Number(Math.max(0, familyAuxPoolUsd - childAuxiliaryBudgetUsd).toFixed(4));
    }

    let childMatchingBudgetUsd: number;
    let parentMatchingBudgetUsd: number;
    if (typeof params.childMatchingBudgetUsd === 'number' && typeof params.parentMatchingBudgetUsd === 'number') {
      childMatchingBudgetUsd = Number(Math.max(0, params.childMatchingBudgetUsd).toFixed(4));
      parentMatchingBudgetUsd = Number(Math.max(0, params.parentMatchingBudgetUsd).toFixed(4));
    } else {
      const matchRemPool = Math.max(
        0,
        round8(familyMatchPoolUsd - (childTotals.matchExposureUsd + parentTotals.matchExposureUsd))
      );
      childMatchingBudgetUsd = Number(
        Math.min(familyMatchPoolUsd, childTotals.matchExposureUsd + matchRemPool * totalPageRatio).toFixed(4)
      );
      parentMatchingBudgetUsd = Number(Math.max(0, familyMatchPoolUsd - childMatchingBudgetUsd).toFixed(4));
    }

    let childOverallBudgetUsd: number | null = null;
    let parentOverallBudgetUsd: number | null = null;
    if (
      typeof params.overallAuthorizedBudgetUsd === 'number' &&
      Number.isFinite(params.overallAuthorizedBudgetUsd) &&
      params.overallAuthorizedBudgetUsd >= 0
    ) {
      const overallCap = params.overallAuthorizedBudgetUsd;
      if (typeof params.childOverallBudgetUsd === 'number' && typeof params.parentOverallBudgetUsd === 'number') {
        childOverallBudgetUsd = Number(Math.min(overallCap, Math.max(0, params.childOverallBudgetUsd)).toFixed(4));
        parentOverallBudgetUsd = Number(Math.max(0, overallCap - childOverallBudgetUsd).toFixed(4));
      } else {
        const overallRemPool = Math.max(
          0,
          round8(overallCap - (childTotals.totalExposureUsd + parentTotals.totalExposureUsd))
        );
        childOverallBudgetUsd = Number(
          Math.min(overallCap, childTotals.totalExposureUsd + overallRemPool * remainingPageRatio).toFixed(4)
        );
        parentOverallBudgetUsd = Number(Math.max(0, overallCap - childOverallBudgetUsd).toFixed(4));
      }
    }

    // Prevented counters attributed cleanly & idempotently to owning split member
    const combinedAuxPrev =
      childTotals.hadAuxOrUnknown && !parentTotals.hadAuxOrUnknown
        ? Math.max(parentLedger.auxiliaryPreventedRequestsCount ?? 0, existingChild.auxiliaryPreventedRequestsCount ?? 0)
        : (existingChild.auxiliaryPreventedRequestsCount ?? 0);
    const parentAuxPrev =
      childTotals.hadAuxOrUnknown && !parentTotals.hadAuxOrUnknown
        ? 0
        : (parentLedger.auxiliaryPreventedRequestsCount ?? 0);

    const isObsoleteSubCapStop = (msg: string | null | undefined): boolean =>
      Boolean(
        msg &&
          (/AUXILIARY_AI_CAP_EXCEEDED|PRODUCT_MATCHING_CAP_EXCEEDED|OVERALL_BUDGET_CAP_REACHED|ESTIMATED_SPEND_CAP_REACHED|SPENDING_CAP_EXCEEDED/.test(
            msg
          ) &&
            !msg.includes('LEAFLET_AI_CAP_EXCEEDED'))
      );

    const nextChildLedger: PersistedGeminiCostLedgerFile = {
      schemaVersion: 'wifran.gemini_cost_ledger/1.0',
      batchId: params.childBatchId,
      latestRunId: existingChild.latestRunId ?? parentLedger.latestRunId ?? null,
      updatedAt: nowIso,
      auxiliaryPreventedRequestsCount: combinedAuxPrev,
      matchingPreventedRequestsCount: existingChild.matchingPreventedRequestsCount ?? 0,
      overallPreventedRequestsCount: Math.max(
        existingChild.overallPreventedRequestsCount ?? 0,
        parentLedger.overallPreventedRequestsCount ?? 0
      ),
      lastCapStopReason: isObsoleteSubCapStop(existingChild.lastCapStopReason ?? parentLedger.lastCapStopReason)
        ? null
        : (existingChild.lastCapStopReason ?? null),
      pendingReservations: nextChildReservations,
      ledgerIntegrityValid: true,
      ledgerIntegrityError: null,
      authorizedAuxiliaryBudgetUsd: childAuxiliaryBudgetUsd,
      authorizedMatchingBudgetUsd: childMatchingBudgetUsd,
      entries: nextChildEntries
    };

    const nextParentLedger: PersistedGeminiCostLedgerFile = {
      schemaVersion: 'wifran.gemini_cost_ledger/1.0',
      batchId: params.parentBatchId,
      latestRunId: parentLedger.latestRunId ?? null,
      updatedAt: nowIso,
      auxiliaryPreventedRequestsCount: parentAuxPrev,
      matchingPreventedRequestsCount: parentLedger.matchingPreventedRequestsCount ?? 0,
      overallPreventedRequestsCount: parentLedger.overallPreventedRequestsCount ?? 0,
      lastCapStopReason: isObsoleteSubCapStop(parentLedger.lastCapStopReason)
        ? null
        : (parentLedger.lastCapStopReason ?? null),
      pendingReservations: nextParentReservations,
      ledgerIntegrityValid: true,
      ledgerIntegrityError: null,
      authorizedAuxiliaryBudgetUsd: parentAuxiliaryBudgetUsd,
      authorizedMatchingBudgetUsd: parentMatchingBudgetUsd,
      entries: nextParentEntries
    };

    writeJsonAtomic(childPath, nextChildLedger);
    writeJsonAtomic(parentPath, nextParentLedger);
    this.syncBatchLedgerToDocumentIndex(params.parentBatchId, nextParentLedger, params.parentExplicitLedgerPath);
    this.syncBatchLedgerToDocumentIndex(params.childBatchId, nextChildLedger, params.childExplicitLedgerPath);

    this.activeIntegrityHoldsByPath.delete(parentPath);
    this.activeIntegrityHoldsByPath.delete(childPath);
    for (const holdFile of [
      this.resolveIntegrityHoldPath(params.parentBatchId, parentPath),
      this.resolveIntegrityHoldPath(params.childBatchId, childPath)
    ]) {
      try {
        if (existsSync(holdFile)) unlinkSync(holdFile);
      } catch {
        // Non-fatal sidecar cleanup
      }
    }

    return {
      parentBatchId: params.parentBatchId,
      childBatchId: params.childBatchId,
      parentEntriesCount: nextParentEntries.length,
      childEntriesCount: nextChildEntries.length,
      parentPendingReservationsCount: nextParentReservations.length,
      childPendingReservationsCount: nextChildReservations.length,
      parentMeasuredUsd: parentTotals.measuredUsd,
      parentUncertainUsd: parentTotals.uncertainUsd,
      parentReservedUsd: parentTotals.reservedUsd,
      childMeasuredUsd: childTotals.measuredUsd,
      childUncertainUsd: childTotals.uncertainUsd,
      childReservedUsd: childTotals.reservedUsd,
      dedupedArchiveMirrorsCount,
      recoveredMissingArchiveEntriesCount,
      parentOverallBudgetUsd,
      childOverallBudgetUsd,
      parentAuxiliaryBudgetUsd,
      childAuxiliaryBudgetUsd,
      parentMatchingBudgetUsd,
      childMatchingBudgetUsd
    };
  }
}

export const sharedGeminiCostLedgerService = new GeminiCostLedgerService();
