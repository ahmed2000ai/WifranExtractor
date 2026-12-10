/**
 * Catalog Matching Orchestrator
 * Milestone: WIFRAN-EXTRACTOR-CATALOG-MATCH-001
 *
 * Coordinates intelligent catalog matching for multi-leaflet batches:
 * 1. Preflight token & cost estimation
 * 2. Persistent verified-match cache & deterministic local matching ($0 cost)
 * 3. Cross-leaflet identity deduplication
 * 4. Brand-level dynamic batching & Gemini evaluation (MEDIUM thinking, Flex PayGo)
 * 5. Temporary product grouping & cross-request reconciliation
 * 6. Durable local persistence (matching-proposals.json)
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, statSync } from 'fs'
import { basename, dirname, join } from 'path'
import { createHash } from 'crypto'
import { SupabaseClient } from '@supabase/supabase-js'
import {
  MatchingRunManifest,
  MatchingProposal,
  MatchingTotals,
  MatchingPreflightEstimate,
  BrandGroupSummary,
  CompactCatalogCandidate,
  TemporaryProductGroup,
  ConsumerProductImageApproval,
  NormalizedIdentityAttributes,
  OperatorDecisionStatus,
  NonCatalogEligibilityCategory,
  MatchingRequestRecord,
  MatchingRequestAttempt,
  MatchingProgressEvent,
  MatchingRunPhase,
  MatchingRunStatus,
  RequestExecutionStatus,
  RetryFailedPreflightSummary
} from '../../shared/types/catalogMatching'
import { UnifiedBatchOffer } from '../../shared/types/batchExtraction'
import { BrandGroupingService, BrandGroup, DeduplicatedIdentityItem } from '../db/brandGroupingService'
import { VerifiedMatchCacheService } from '../db/verifiedMatchCacheService'
import { mergeWorRecoveryIntoManifest } from '../resolution/worRecoveryImportService'
import { GeminiMatchingService, classifyMatchingError } from '../ocr/geminiMatchingService'
import { getModelPricing, calculateGeminiCost } from '../ocr/geminiPricingTable'
import {
  GeminiCostLedgerService,
  buildLedgerEntryFromProviderCall,
  estimateConservativeGeminiRequestCostUsd,
  type ProportionalParticipantWeight
} from '../ocr/geminiCostLedgerService'
import { arePackConfigsStrictlyCompatible } from '../../shared/utils/sizeCompatibility'
import { TemporaryProductRegistry } from '../db/temporaryProductRegistry'
import { evaluateIdentitySufficiency } from '../db/productIdentityPolicy'
import { MatchingEvidenceOverlayService } from '../db/matchingEvidenceOverlayService'

export type MatchingProgressListener =
  | ((statusText: string, percent: number, details?: MatchingProgressEvent) => void)

export interface ExecuteMatchingRunParams {
  batchId: string
  offers: UnifiedBatchOffer[]
  supabase: SupabaseClient
  databaseContext?: 'PRODUCTION_UI' | 'DEVELOPMENT_TEST'
  progressCallback?: MatchingProgressListener
  mode?: 'full' | 'resume' | 'retry_failed_only'
  approvedMaxBudgetUsd?: number | null
  flexTimeoutMs?: number
  targetRequestKeys?: string[]
  retryAuthorization?: {
    approvedByOperator: boolean
    approvedMaxBudgetUsd: number
    acknowledgedUncertainBillingWarning?: boolean
  }
}

interface ActiveRunControl {
  runId: string
  startedAtMs: number
  pauseRequested: boolean
  cancelRequested: boolean
  abortController: AbortController
}

interface PlannedRequestEntry {
  requestKey: string
  brandKey: string
  brandName: string
  group: BrandGroup
  candidates: CompactCatalogCandidate[]
  candidateMap: Map<string, CompactCatalogCandidate>
  totalBrandProducts?: number
  retrievalCompleteness?: BrandGroupSummary['retrievalCompleteness']
  fallbackActions?: string[]
  chunkItems: DeduplicatedIdentityItem[]
  chunkSize: number
  chunkIndex: number
  totalChunksInBrand: number
}

export class CatalogMatchingOrchestrator {
  private brandGroupingService: BrandGroupingService
  private cacheService: VerifiedMatchCacheService
  private devCacheService: VerifiedMatchCacheService
  private geminiMatchingService: GeminiMatchingService
  private activeRuns: Map<string, ActiveRunControl> = new Map()

  constructor(
    cacheService?: VerifiedMatchCacheService,
    geminiMatchingService?: GeminiMatchingService,
    brandGroupingService?: BrandGroupingService,
    evidenceOverlay?: MatchingEvidenceOverlayService,
    private customBatchesBaseDir?: string
  ) {
    this.brandGroupingService = brandGroupingService || new BrandGroupingService(evidenceOverlay)
    this.cacheService = cacheService || new VerifiedMatchCacheService(undefined, 'production')
    this.devCacheService = cacheService || new VerifiedMatchCacheService(undefined, 'development')
    this.geminiMatchingService = geminiMatchingService || new GeminiMatchingService()
  }

  public getMatchingDir(batchId: string): string {
    const base =
      this.customBatchesBaseDir ||
      join(
        process.cwd(),
        process.env.WIFRAN_OFFLINE_UAT === '1' || process.env.WIFRAN_DEV_UAT_HARNESS === '1'
          ? 'workspaces_uat/batches'
          : 'Extracts/batches'
      )
    return join(base, batchId, 'catalog-matching')
  }

  public getManifestPath(batchId: string): string {
    return join(this.getMatchingDir(batchId), 'matching-proposals.json')
  }

  public getLegacyWprManifestPath(batchId: string): string {
    const base =
      this.customBatchesBaseDir ||
      join(
        process.cwd(),
        process.env.WIFRAN_OFFLINE_UAT === '1' || process.env.WIFRAN_DEV_UAT_HARNESS === '1'
          ? 'workspaces_uat/batches'
          : 'Extracts/batches'
      )
    return join(base, batchId, 'catalog-matching-manifest.json')
  }

  public getRequestArtifactDir(batchId: string): string {
    return join(this.getMatchingDir(batchId), 'requests')
  }

  public isRunActive(batchId: string): boolean {
    return this.activeRuns.has(batchId)
  }

  public requestPause(batchId: string): { accepted: boolean; message: string } {
    const control = this.activeRuns.get(batchId)
    if (!control) {
      return { accepted: false, message: `No active matching run found for batch ${batchId}.` }
    }
    control.pauseRequested = true
    return {
      accepted: true,
      message: 'Pause scheduled after the current Gemini request completes and its checkpoint is saved.'
    }
  }

  public requestCancel(batchId: string): { accepted: boolean; message: string } {
    const control = this.activeRuns.get(batchId)
    if (!control) {
      return { accepted: false, message: `No active matching run found for batch ${batchId}.` }
    }
    control.cancelRequested = true
    control.abortController.abort()
    return {
      accepted: true,
      message:
        'Cancellation signal sent. Local pipeline will stop cleanly; any in-flight Vertex AI Flex request will be marked outcome_unknown because provider billing/execution cannot be guaranteed stopped.'
    }
  }

  public loadManifest(batchId: string): MatchingRunManifest | null {
    const primaryPath = this.getManifestPath(batchId)
    const fallbackWprPath = this.getLegacyWprManifestPath(batchId)
    const path = existsSync(primaryPath)
      ? primaryPath
      : existsSync(fallbackWprPath)
        ? fallbackWprPath
        : primaryPath
    if (!existsSync(path)) return null
    try {
      const raw = readFileSync(path, 'utf8')
      const parsed = JSON.parse(raw) as MatchingRunManifest
      return this.recoverInterruptedManifest(parsed, !this.activeRuns.has(batchId))
    } catch (err) {
      console.warn(`[CatalogMatching] Failed to load manifest for batch ${batchId}`, err)
      return null
    }
  }

  /**
   * Read-only merged view of the persisted catalog matching manifest overlaid with
   * approved WPR/WOR v1.0 recovery proposals and temporary catalog definitions.
   * Never mutates matching-proposals.json or wpr-v2 artifacts.
   */
  public loadEffectiveManifestForRead(batchId: string): MatchingRunManifest | null {
    const manifest = this.loadManifest(batchId)
    if (!manifest) return null
    return mergeWorRecoveryIntoManifest(dirname(this.getMatchingDir(batchId)), manifest)
  }

  /**
   * Transitions stale 'in_progress' requests left behind by a crash/restart into
   * 'outcome_unknown' for operator review without auto-retrying or inventing usage.
   */
  public recoverInterruptedManifest(
    manifest: MatchingRunManifest,
    persistRecoveredState: boolean = true
  ): MatchingRunManifest {
    if (!manifest.requests || this.activeRuns.has(manifest.batchId)) {
      return manifest
    }

    let mutated = false
    const now = new Date().toISOString()
    const recoveryNotes: string[] = [...(manifest.lastRecoveryNotes || [])]

    for (const reqRecord of Object.values(manifest.requests)) {
      if (reqRecord.executionStatus === 'in_progress') {
        mutated = true
        const warningMsg =
          'Process terminated or restarted while this Flex request was in flight without a recorded response. Provider execution and billing state are unknown; manual review is required before retrying.'
        reqRecord.executionStatus = 'outcome_unknown'
        reqRecord.validated = false
        reqRecord.finishedAt = reqRecord.finishedAt || now
        reqRecord.uncertainBillingWarning = warningMsg
        reqRecord.error = {
          code: 'INTERRUPTED_IN_FLIGHT',
          message: warningMsg,
          isSystemic: false,
          isUncertainOutcome: true,
          httpStatus: null
        }

        const attemptNumber = reqRecord.attemptCount || reqRecord.attempts.length + 1
        reqRecord.attemptCount = attemptNumber
        const hasAttemptEntry = reqRecord.attempts.some((a) => a.attemptNumber === attemptNumber)
        if (!hasAttemptEntry) {
          reqRecord.attempts.push({
            attemptNumber,
            runId: reqRecord.runId,
            startedAt: reqRecord.startedAt || now,
            finishedAt: now,
            executionStatus: 'outcome_unknown',
            errorCode: 'INTERRUPTED_IN_FLIGHT',
            errorMessage: warningMsg,
            httpStatus: null,
            isUncertainOutcome: true,
            latencyMs: null,
            usageMetadata: null,
            observedCostUsd: 0,
            uncertainBillingWarning: warningMsg
          })
        }

        recoveryNotes.push(
          `Recovered interrupted request ${reqRecord.requestKey} (${reqRecord.brandKey}) -> outcome_unknown at ${now}.`
        )
      }
    }

    if (manifest.status === 'running') {
      mutated = true
      const reqList = Object.values(manifest.requests)
      const hasFailedOrUncertain = reqList.some(
        (r) => r.executionStatus === 'failed' || r.executionStatus === 'outcome_unknown'
      )
      const hasCompleted = reqList.some((r) => r.executionStatus === 'completed')
      manifest.status = hasFailedOrUncertain
        ? hasCompleted
          ? 'completed_with_failures'
          : 'failed'
        : hasCompleted
          ? 'paused'
          : 'failed'
      manifest.stoppedReason = manifest.stoppedReason || 'PROCESS_INTERRUPTED_RECOVERY'
    }

    if (mutated) {
      manifest.lastRecoveryNotes = recoveryNotes
      manifest.updatedAt = now
      this.syncRequestCounters(manifest.totals, manifest.requests)
      if (persistRecoveredState) {
        this.saveManifestAtomic(manifest)
      }
    }

    return manifest
  }

  private atomicWriteJson(targetPath: string, payload: unknown): void {
    const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`
    writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8')
    let lastErr: unknown
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        renameSync(tmpPath, targetPath)
        return
      } catch (err: any) {
        lastErr = err
        if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') {
          throw err
        }
      }
    }
    throw lastErr
  }

  public static buildProposalProductKey(
    batchOfferKey: string,
    proposal?: Pick<MatchingProposal, 'decision' | 'matchedProductId' | 'temporaryId'> | null
  ): string {
    if (proposal?.decision === 'existing' && proposal.matchedProductId) {
      return `product:${proposal.matchedProductId}`
    }
    if (proposal?.decision === 'temporary' && proposal.temporaryId) {
      return `temp:${proposal.temporaryId}`
    }
    return `offer:${batchOfferKey}`
  }

  private syncConsumerImageApprovals(manifest: MatchingRunManifest): void {
    manifest.consumerImageApprovals = manifest.consumerImageApprovals || {}
    const nowIso = new Date().toISOString()

    // First pass: invalidate stale approvals whose bound product changed
    for (const [key, proposal] of Object.entries(manifest.proposals || {})) {
      const existing = manifest.consumerImageApprovals[key]
      if (!existing) continue
      const currentProductKey = CatalogMatchingOrchestrator.buildProposalProductKey(key, proposal)
      if (
        (existing.status === 'approved_generated_crop' || existing.status === 'reuse_existing_catalog_image') &&
        existing.approvedForProductKey !== currentProductKey
      ) {
        manifest.consumerImageApprovals[key] = {
          ...existing,
          status: 'invalidated_identity_changed',
          sourceType: null,
          approvedLocalPath: null,
          existingCatalogImageUrl: null,
          invalidationReason: `Product identity changed (${existing.approvedForProductKey} -> ${currentProductKey}); image re-approval required.`,
          updatedAt: nowIso
        }
      }
    }

    // Collect already-approved images per product/temp key within this batch for same-product reuse
    const reusableByProductKey = new Map<string, ConsumerProductImageApproval>()
    for (const approval of Object.values(manifest.consumerImageApprovals)) {
      if (
        (approval.status === 'approved_generated_crop' && approval.approvedLocalPath && existsSync(approval.approvedLocalPath)) ||
        (approval.status === 'reuse_existing_catalog_image' && approval.existingCatalogImageUrl)
      ) {
        if (
          approval.approvedForProductKey.startsWith('product:') ||
          approval.approvedForProductKey.startsWith('temp:')
        ) {
          if (!reusableByProductKey.has(approval.approvedForProductKey)) {
            reusableByProductKey.set(approval.approvedForProductKey, approval)
          }
        }
      }
    }

    // Second pass: auto-inherit existing catalog image or same-batch verified product image when unreviewed
    for (const [key, proposal] of Object.entries(manifest.proposals || {})) {
      const currentProductKey = CatalogMatchingOrchestrator.buildProposalProductKey(key, proposal)
      const existing = manifest.consumerImageApprovals[key]

      if (proposal.decision === 'existing' && proposal.matchedProductId && proposal.matchedProduct?.imageUrl) {
        if (
          !existing ||
          existing.status === 'unreviewed' ||
          (existing.status === 'invalidated_identity_changed' && existing.approvedForProductKey !== currentProductKey)
        ) {
          const rec: ConsumerProductImageApproval = {
            batchOfferKey: key,
            status: 'reuse_existing_catalog_image',
            sourceType: 'existing_catalog_image',
            approvedLocalPath: null,
            existingCatalogImageUrl: proposal.matchedProduct.imageUrl,
            approvedForProductKey: currentProductKey,
            approvedForProductLabel: proposal.matchedProduct.nameEn || proposal.matchedProduct.nameAr || null,
            rightsBasis: 'existing_verified_catalog_image',
            verifiedBy: 'catalog_reuse',
            verifiedAt: nowIso,
            invalidationReason: null,
            updatedAt: nowIso
          }
          manifest.consumerImageApprovals[key] = rec
          reusableByProductKey.set(currentProductKey, rec)
          continue
        }
      }

      if (
        (!existing || existing.status === 'unreviewed') &&
        (currentProductKey.startsWith('product:') || currentProductKey.startsWith('temp:')) &&
        reusableByProductKey.has(currentProductKey)
      ) {
        const source = reusableByProductKey.get(currentProductKey)!
        manifest.consumerImageApprovals[key] = {
          batchOfferKey: key,
          status: source.status,
          sourceType: source.sourceType,
          approvedLocalPath: source.approvedLocalPath,
          existingCatalogImageUrl: source.existingCatalogImageUrl ?? null,
          approvedForProductKey: currentProductKey,
          approvedForProductLabel: source.approvedForProductLabel ?? null,
          rightsBasis: source.rightsBasis || 'staged_product_image_reuse',
          verifiedBy: source.verifiedBy || 'staged_reuse',
          verifiedAt: source.verifiedAt || nowIso,
          invalidationReason: null,
          updatedAt: nowIso
        }
      }
    }
  }

  public saveManifestAtomic(manifest: MatchingRunManifest): void {
    this.syncConsumerImageApprovals(manifest)
    const dir = this.getMatchingDir(manifest.batchId)
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
    }
    this.atomicWriteJson(this.getManifestPath(manifest.batchId), manifest)
    const legacyWprPath = this.getLegacyWprManifestPath(manifest.batchId)
    if ((manifest as any).wprSessionId || existsSync(legacyWprPath)) {
      this.atomicWriteJson(legacyWprPath, manifest)
    }
  }

  private saveRequestArtifactAtomic(
    batchId: string,
    requestKey: string,
    artifact: Record<string, unknown>
  ): string {
    const reqDir = this.getRequestArtifactDir(batchId)
    if (!existsSync(reqDir)) {
      mkdirSync(reqDir, { recursive: true })
    }
    const filename = `${requestKey}.json`
    this.atomicWriteJson(join(reqDir, filename), artifact)
    return `requests/${filename}`
  }

  private buildDeterministicRequestKey(
    batchId: string,
    brandKey: string,
    chunkIndex: number,
    identityKeys: string[]
  ): string {
    const digest = createHash('sha256')
      .update(`${batchId}|${brandKey}|${chunkIndex}|${identityKeys.join(',')}`)
      .digest('hex')
      .slice(0, 10)
    const safeBrand = brandKey.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24)
    return `req_${safeBrand}_c${chunkIndex}_${digest}`
  }

  /**
   * Candidate-token-aware dynamic chunk sizing to preserve Gemini reasoning headroom.
   * If brand candidate catalog > 25 items, chunk size is 20. Otherwise, 40.
   */
  public determineChunkSize(candidateCount: number): number {
    return candidateCount > 25 ? 20 : 40
  }

  public estimateSingleRequestCostUsd(
    itemCount: number,
    candidateCount: number = 0,
    model: string = 'gemini-4-hydrogen'
  ): {
    inputTokens: number
    outputTokens: number
    thinkingTokens: number
    minCostUsd: number
    maxCostUsd: number
  } {
    const items = Math.max(1, itemCount)
    const cands = Math.max(0, candidateCount)
    const inputTokens = Math.max(1200, 900 + cands * 90 + items * 75)
    const outputTokens = Math.min(8192, 512 + items * 220)
    const thinkingTokens = Math.min(3072, 600 + items * 200 + cands * 20)
    const minCalc = calculateGeminiCost(
      { promptTokenCount: inputTokens, candidatesTokenCount: outputTokens, thoughtsTokenCount: 0 },
      model,
      'flex'
    )
    const conservativeMaxCostUsd = estimateConservativeGeminiRequestCostUsd({
      modelId: model,
      stageCategory: 'catalog_matching',
      requestPurpose: 'catalog_matching_chunk',
      thinkingLevel: 'MEDIUM',
      maxOutputTokens: outputTokens,
      estimatedInputTokens: inputTokens,
      candidateCount: cands,
      itemCount: items,
      tierConfirmedAsFlex: false
    })
    return {
      inputTokens,
      outputTokens,
      thinkingTokens,
      minCostUsd: Number(minCalc.totalCostUsd.toFixed(6)),
      maxCostUsd: Number(conservativeMaxCostUsd.toFixed(6))
    }
  }

  /**
   * Generates a preflight estimate of brand groups, tokens, requests, and cost.
   */
  public generatePreflightEstimate(offers: UnifiedBatchOffer[]): MatchingPreflightEstimate {
    const brandGroups = this.brandGroupingService.groupOffersByBrand(offers)
    const totalIdentities = brandGroups.reduce((acc, g) => acc + g.uniqueIdentities.length, 0)

    let approxRequests = 0
    let estimatedInputTokens = 0
    let estimatedOutputTokens = 0
    let estimatedThinkingTokens = 0

    for (const group of brandGroups) {
      const itemCount = group.uniqueIdentities.length
      const requestsForGroup = Math.ceil(itemCount / 40) || 1
      approxRequests += requestsForGroup
      estimatedInputTokens += requestsForGroup * 1300 + itemCount * 40
      estimatedOutputTokens += itemCount * 15
      estimatedThinkingTokens += requestsForGroup * 300
    }

    const rates = getModelPricing('gemini-4-hydrogen', 'flex')
    const minCost = (estimatedInputTokens * rates.inputPerMillion + estimatedOutputTokens * rates.outputPerMillion) / 1000000
    const maxCost = minCost + (estimatedThinkingTokens * rates.thinkingPerMillion) / 1000000

    return {
      totalOffers: offers.length,
      unresolvedUniqueIdentities: totalIdentities,
      brandGroupCount: brandGroups.length,
      approxGeminiRequests: approxRequests,
      estimatedInputTokens,
      estimatedOutputTokens,
      estimatedThinkingTokens,
      estimatedCostUsd: {
        min: Number(minCost.toFixed(4)),
        max: Number(maxCost.toFixed(4))
      },
      executionTier: 'flex',
      model: 'gemini-4-hydrogen',
      thinkingLevel: 'MEDIUM',
      modelLocation: 'global',
      budgetCapDisclaimer:
        'Local estimated spend cap stops before dispatching additional requests if projected spend exceeds your limit. It is NOT a guaranteed Google/Vertex AI billing ceiling for in-flight or timed-out requests.'
    }
  }

  /**
   * Summarizes eligible failed/uncertain/cancelled requests for explicit Retry Failed Only authorization.
   */
  public getRetryFailedPreflightSummary(batchId: string): RetryFailedPreflightSummary {
    const manifest = this.loadManifest(batchId)
    const empty: RetryFailedPreflightSummary = {
      eligibleCount: 0,
      failedCount: 0,
      uncertainCount: 0,
      cancelledCount: 0,
      completedExcludedCount: 0,
      estimatedRetryInputTokens: 0,
      estimatedRetryOutputTokens: 0,
      estimatedRetryThinkingTokens: 0,
      estimatedRetryCostUsd: { min: 0, max: 0 },
      hasUncertainPreviousAttempts: false,
      uncertainBillingWarning: null,
      failedRequests: []
    }
    if (!manifest?.requests) return empty

    const allReqs = Object.values(manifest.requests)
    const eligible = allReqs.filter(
      (r) =>
        r.executionStatus === 'failed' ||
        r.executionStatus === 'outcome_unknown' ||
        r.executionStatus === 'cancelled'
    )
    const completedExcludedCount = allReqs.filter(
      (r) => r.executionStatus === 'completed' && r.validated
    ).length

    let minSum = 0
    let maxSum = 0
    let estInput = 0
    let estOutput = 0
    let estThinking = 0
    let hasUncertain = false

    const failedRequests = eligible.map((r) => {
      const est = this.estimateSingleRequestCostUsd(r.identityKeys.length)
      estInput += est.inputTokens
      estOutput += est.outputTokens
      estThinking += est.thinkingTokens
      minSum += est.minCostUsd
      maxSum += est.maxCostUsd
      if (r.executionStatus === 'outcome_unknown' || r.error?.isUncertainOutcome || r.uncertainBillingWarning) {
        hasUncertain = true
      }
      return {
        requestKey: r.requestKey,
        brandKey: r.brandKey,
        brandName: r.brandName,
        chunkIndex: r.chunkIndex,
        itemCount: r.identityKeys.length,
        executionStatus: r.executionStatus,
        errorCode: r.error?.code || null,
        errorMessage: r.error?.message || null,
        attemptCount: r.attemptCount,
        uncertainBillingWarning: r.uncertainBillingWarning || null
      }
    })

    return {
      eligibleCount: eligible.length,
      failedCount: eligible.filter((r) => r.executionStatus === 'failed').length,
      uncertainCount: eligible.filter((r) => r.executionStatus === 'outcome_unknown').length,
      cancelledCount: eligible.filter((r) => r.executionStatus === 'cancelled').length,
      completedExcludedCount,
      estimatedRetryInputTokens: estInput,
      estimatedRetryOutputTokens: estOutput,
      estimatedRetryThinkingTokens: estThinking,
      estimatedRetryCostUsd: {
        min: Number(minSum.toFixed(4)),
        max: Number(maxSum.toFixed(4))
      },
      hasUncertainPreviousAttempts: hasUncertain,
      uncertainBillingWarning: hasUncertain
        ? 'One or more failed requests timed out (e.g. 504 DEADLINE_EXCEEDED) or aborted in flight without usageMetadata. Vertex AI may still have processed or billed prior attempts; retrying issues new paid Flex requests.'
        : null,
      failedRequests
    }
  }

  /**
   * Explicitly authorized Retry Failed Only entrypoint.
   * Excludes already-completed & validated requests and preserves completed temp groups & operator decisions.
   */
  public async retryFailedOnly(params: {
    batchId: string
    offers: UnifiedBatchOffer[]
    supabase: SupabaseClient
    databaseContext?: 'PRODUCTION_UI' | 'DEVELOPMENT_TEST'
    approvedByOperator: boolean
    approvedMaxBudgetUsd?: number | null
    targetRequestKeys?: string[]
    flexTimeoutMs?: number
    progressCallback?: MatchingProgressListener
  }): Promise<MatchingRunManifest> {
    if (!params.approvedByOperator) {
      throw new Error(
        'RETRY_AUTHORIZATION_REQUIRED: Retry Failed Only requires explicit operator action (approvedByOperator=true).'
      )
    }

    const existing = this.loadManifest(params.batchId)
    if (!existing) {
      throw new Error(`MANIFEST_NOT_FOUND: No matching manifest exists for batch ${params.batchId}.`)
    }

    return this.executeMatchingRun({
      batchId: params.batchId,
      offers: params.offers,
      supabase: params.supabase,
      databaseContext: params.databaseContext || existing.matchingDatabaseContext,
      progressCallback: params.progressCallback,
      mode: 'retry_failed_only',
      approvedMaxBudgetUsd: params.approvedMaxBudgetUsd ?? null,
      flexTimeoutMs: params.flexTimeoutMs,
      targetRequestKeys: params.targetRequestKeys,
      retryAuthorization: {
        approvedByOperator: true,
        approvedMaxBudgetUsd: params.approvedMaxBudgetUsd ?? 0
      }
    })
  }

  private syncRequestCounters(
    totals: MatchingTotals,
    requests: Record<string, MatchingRequestRecord>
  ): void {
    const reqList = Object.values(requests)
    totals.completedRequestsCount = reqList.filter((r) => r.executionStatus === 'completed').length
    totals.failedRequestsCount = reqList.filter((r) => r.executionStatus === 'failed').length
    totals.uncertainRequestsCount = reqList.filter((r) => r.executionStatus === 'outcome_unknown').length
    totals.cancelledRequestsCount = reqList.filter((r) => r.executionStatus === 'cancelled').length
    totals.pendingRequestsCount = reqList.filter(
      (r) => r.executionStatus === 'pending' || r.executionStatus === 'in_progress'
    ).length
  }

  private recomputeProposalDecisionTotals(
    totals: MatchingTotals,
    proposals: Record<string, MatchingProposal>,
    requests: Record<string, MatchingRequestRecord>
  ): void {
    const propList = Object.values(proposals)
    totals.proposedExistingCount = propList.filter((p) => p.decision === 'existing').length
    totals.proposedTemporaryCount = propList.filter((p) => p.decision === 'temporary').length
    totals.unresolvedCount = propList.filter((p) => p.decision === 'unresolved').length
    totals.validationWarningsCount = propList.reduce(
      (acc, p) =>
        acc + (p.validationIssues || []).filter((i) => i.severity === 'warning' || i.severity === 'error').length,
      0
    )
    this.syncRequestCounters(totals, requests)
  }

  private emitRichProgress(
    callback: MatchingProgressListener | undefined,
    params: {
      batchId: string
      runId: string
      phase: MatchingRunPhase
      statusText: string
      requests: Record<string, MatchingRequestRecord>
      currentBrand: string | null
      currentRequestKey: string | null
      currentChunkIndex: number | null
      totalChunksInBrand: number | null
      currentRequestElapsedMs: number
      totalElapsedMs: number
      cumulativeObservedCostUsd: number
      approvedMaxBudgetUsd: number | null
      runObservedCostUsd: number
      estimatedNextRequestCostUsd: number | null
      control: ActiveRunControl
      overridePercent?: number
    }
  ): void {
    if (!callback) return
    const reqList = Object.values(params.requests)
    const totalRequests = reqList.length
    const completedRequests = reqList.filter((r) => r.executionStatus === 'completed').length
    const failedRequests = reqList.filter((r) => r.executionStatus === 'failed').length
    const uncertainRequests = reqList.filter((r) => r.executionStatus === 'outcome_unknown').length
    const cancelledRequests = reqList.filter((r) => r.executionStatus === 'cancelled').length
    const pendingRequests = reqList.filter(
      (r) => r.executionStatus === 'pending' || r.executionStatus === 'in_progress'
    ).length

    const computedPercent =
      params.overridePercent !== undefined
        ? params.overridePercent
        : totalRequests > 0
          ? Math.min(99, Math.max(5, Math.round((completedRequests / totalRequests) * 100)))
          : 100

    const remainingEstimatedBudgetUsd =
      typeof params.approvedMaxBudgetUsd === 'number'
        ? Number(Math.max(0, params.approvedMaxBudgetUsd - params.runObservedCostUsd).toFixed(6))
        : null

    const details: MatchingProgressEvent = {
      batchId: params.batchId,
      runId: params.runId,
      statusText: params.statusText,
      percent: computedPercent,
      phase: params.phase,
      totalRequests,
      completedRequests,
      failedRequests,
      uncertainRequests,
      cancelledRequests,
      pendingRequests,
      currentBrand: params.currentBrand,
      currentRequestKey: params.currentRequestKey,
      currentChunkIndex: params.currentChunkIndex,
      totalChunksInBrand: params.totalChunksInBrand,
      currentRequestElapsedMs: params.currentRequestElapsedMs,
      totalElapsedMs: params.totalElapsedMs,
      cumulativeObservedCostUsd: Number(params.cumulativeObservedCostUsd.toFixed(6)),
      approvedMaxBudgetUsd: params.approvedMaxBudgetUsd,
      remainingEstimatedBudgetUsd,
      estimatedNextRequestCostUsd: params.estimatedNextRequestCostUsd,
      pauseRequested: params.control.pauseRequested,
      cancelRequested: params.control.cancelRequested
    }

    callback(params.statusText, computedPercent, details)
  }

  private resolveLocalZeroCostItems(params: {
    group: BrandGroup
    candidates: CompactCatalogCandidate[]
    candidateMap: Map<string, CompactCatalogCandidate>
    items: DeduplicatedIdentityItem[]
    proposals: Record<string, MatchingProposal>
    totals: MatchingTotals
    tempRegistry: TemporaryProductRegistry
    supabase: SupabaseClient
    databaseContext?: 'PRODUCTION_UI' | 'DEVELOPMENT_TEST'
  }): Promise<DeduplicatedIdentityItem[]> {
    return (async () => {
      const itemsForGemini: DeduplicatedIdentityItem[] = []
      const { group, candidates, candidateMap, items, proposals, totals, tempRegistry, supabase, databaseContext } = params

      for (const item of items) {
        if (item.memberOffers.every((o) => Boolean(proposals[o.batchOfferKey]))) {
          const itemSuff = evaluateIdentitySufficiency(
            item.normalizedAttrs,
            item.memberOffers[0],
            item.normalizedAttrs.evidenceAnnotation
          )
          const activeCacheSvc =
            databaseContext === 'DEVELOPMENT_TEST' ? this.devCacheService : this.cacheService
          let needsDeterministicRefresh = false

          for (const o of item.memberOffers) {
            const existingProp = proposals[o.batchOfferKey]
            if (!existingProp) continue
            if (existingProp.decision === 'existing') {
              const cand =
                (existingProp.matchedProductId
                  ? candidateMap.get(String(existingProp.matchedProductId))
                  : undefined) || existingProp.matchedProduct
              const candIncompatible = cand
                ? !arePackConfigsStrictlyCompatible({
                    sizeValue1: item.normalizedAttrs.eachSizeValue,
                    sizeUnit1: item.normalizedAttrs.eachSizeUnit,
                    packCount1: item.normalizedAttrs.manufacturerPackCount ?? item.normalizedAttrs.innerPackCount ?? 1,
                    sizeValue2: cand.sizeValue,
                    sizeUnit2: cand.sizeUnit,
                    packCount2: cand.packCount
                  }).isCompatible
                : false
              if (!itemSuff.isSufficient || candIncompatible) {
                delete proposals[o.batchOfferKey]
                needsDeterministicRefresh = true
              }
            } else if (
              existingProp.operatorDecision === 'proposed' &&
              itemSuff.isSufficient &&
              (candidates.length > 0 ||
                (existingProp.decision === 'unresolved' && existingProp.matchMethod !== 'gemini_medium'))
            ) {
              const exactNow =
                candidates.length > 0
                  ? this.findDeterministicCatalogCandidate(item.normalizedAttrs, candidates)
                  : null
              const cachedNow = activeCacheSvc.lookupVerifiedMatch(item.normalizedAttrs)
              const cachedCandidateAvailable = Boolean(cachedNow && candidateMap.has(cachedNow.approvedProductId))
              const staleUnresolvedDeterministic =
                existingProp.decision === 'unresolved' &&
                existingProp.matchMethod !== 'gemini_medium' &&
                candidates.length === 0
              if (exactNow || cachedCandidateAvailable || staleUnresolvedDeterministic) {
                if (existingProp.temporaryId) {
                  tempRegistry.detachOffer(existingProp.temporaryId, o.batchOfferKey)
                }
                delete proposals[o.batchOfferKey]
                needsDeterministicRefresh = true
              }
            }
          }

          if (!needsDeterministicRefresh) {
            continue
          }
        }

        const sufficiency = evaluateIdentitySufficiency(
          item.normalizedAttrs,
          item.memberOffers[0],
          item.normalizedAttrs.evidenceAnnotation
        )

        if (!sufficiency.isSufficient) {
          for (const offer of item.memberOffers) {
            proposals[offer.batchOfferKey] = {
              batchOfferKey: offer.batchOfferKey,
              sourceOfferId: offer.sourceOfferId,
              sourcePage: offer.sourcePage,
              leafletId: offer.leafletId,
              supermarketName: offer.supermarketName,
              decision: 'unresolved',
              matchedProductId: null,
              matchedProduct: null,
              temporaryId: null,
              confidence: 'low',
              matchMethod: 'deterministic',
              validationIssues: sufficiency.reasons.map((msg, idx) => {
                const code = sufficiency.codes[idx] || 'INSUFFICIENT_IDENTITY'
                const isInfoBrandNotice =
                  (code === 'UNKNOWN_BRAND' || code === 'UNBRANDED_COMMODITY') &&
                  !item.normalizedAttrs.hasBrandConflict &&
                  !sufficiency.codes.includes('CONFLICTING_BRAND_EVIDENCE')
                return {
                  severity: (isInfoBrandNotice ? 'info' : 'warning') as 'info' | 'warning',
                  code,
                  message: msg
                }
              }),
              evidenceAnnotation: item.normalizedAttrs.evidenceAnnotation || null,
              operatorDecision: 'proposed',
              updatedAt: new Date().toISOString()
            }
          }
          continue
        }

        const activeCacheService =
          databaseContext === 'DEVELOPMENT_TEST' ? this.devCacheService : this.cacheService
        const cachedMatch = activeCacheService.lookupVerifiedMatch(item.normalizedAttrs)
        if (cachedMatch) {
          totals.cacheMatchesCount += item.memberOffers.length
          const matchedCand = candidateMap.get(cachedMatch.approvedProductId) || null
          for (const offer of item.memberOffers) {
            proposals[offer.batchOfferKey] = {
              batchOfferKey: offer.batchOfferKey,
              sourceOfferId: offer.sourceOfferId,
              sourcePage: offer.sourcePage,
              leafletId: offer.leafletId,
              supermarketName: offer.supermarketName,
              decision: 'existing',
              matchedProductId: cachedMatch.approvedProductId,
              matchedProduct: matchedCand,
              ...(databaseContext ? { matchedDatabaseContext: databaseContext } : {}),
              temporaryId: null,
              confidence: 'high',
              matchMethod: 'persistent_cache',
              validationIssues: [],
              operatorDecision: 'proposed',
              updatedAt: new Date().toISOString()
            }
          }
          continue
        }

        const exactDeterministicMatch = this.findDeterministicCatalogCandidate(item.normalizedAttrs, candidates)

        if (exactDeterministicMatch) {
          totals.deterministicMatchesCount += item.memberOffers.length
          for (const offer of item.memberOffers) {
            proposals[offer.batchOfferKey] = {
              batchOfferKey: offer.batchOfferKey,
              sourceOfferId: offer.sourceOfferId,
              sourcePage: offer.sourcePage,
              leafletId: offer.leafletId,
              supermarketName: offer.supermarketName,
              decision: 'existing',
              matchedProductId: exactDeterministicMatch.id,
              matchedProduct: exactDeterministicMatch,
              ...(databaseContext ? { matchedDatabaseContext: databaseContext } : {}),
              temporaryId: null,
              confidence: 'high',
              matchMethod: 'deterministic',
              validationIssues: [],
              operatorDecision: 'proposed',
              updatedAt: new Date().toISOString()
            }
          }
          continue
        }

        if (candidates.length === 0) {
          const absence = await this.brandGroupingService.verifyAbsenceInBrandCatalog(supabase, group, item)
          if (absence.foundCandidate) {
            candidateMap.set(String(absence.foundCandidate.id), absence.foundCandidate)
            for (const offer of item.memberOffers) {
              proposals[offer.batchOfferKey] = {
                batchOfferKey: offer.batchOfferKey,
                sourceOfferId: offer.sourceOfferId,
                sourcePage: offer.sourcePage,
                leafletId: offer.leafletId,
                supermarketName: offer.supermarketName,
                decision: 'existing',
                matchedProductId: String(absence.foundCandidate.id),
                matchedProduct: absence.foundCandidate,
                ...(databaseContext ? { matchedDatabaseContext: databaseContext } : {}),
                temporaryId: null,
                confidence: 'high',
                matchMethod: 'deterministic',
                validationIssues: [],
                operatorDecision: 'proposed',
                updatedAt: new Date().toISOString()
              }
            }
          } else if (absence.isExhaustivelyAbsent) {
            const zeroCandMap = new Map<string, string>()
            for (const offer of item.memberOffers) {
              const recon = tempRegistry.reconcileTemporaryOffer({
                requestTempRef: `local_${offer.sourceOfferId}`,
                requestScopedMap: zeroCandMap,
                attrs: item.normalizedAttrs,
                sourceOffer: offer
              })
              proposals[offer.batchOfferKey] = {
                batchOfferKey: offer.batchOfferKey,
                sourceOfferId: offer.sourceOfferId,
                sourcePage: offer.sourcePage,
                leafletId: offer.leafletId,
                supermarketName: offer.supermarketName,
                decision: 'temporary',
                matchedProductId: null,
                matchedProduct: null,
                temporaryId: recon.temporaryId,
                confidence: 'medium',
                matchMethod: 'deterministic',
                validationIssues: [
                  {
                    severity: 'info',
                    code: 'COVERAGE_EXHAUSTIVELY_ABSENT',
                    message: `Zero-candidate catalog absence proven (${absence.searchDiagnostics.join(', ')}) with sufficient identity.`
                  }
                ],
                operatorDecision: 'proposed',
                updatedAt: new Date().toISOString()
              }
            }
          } else {
            for (const offer of item.memberOffers) {
              proposals[offer.batchOfferKey] = {
                batchOfferKey: offer.batchOfferKey,
                sourceOfferId: offer.sourceOfferId,
                sourcePage: offer.sourcePage,
                leafletId: offer.leafletId,
                supermarketName: offer.supermarketName,
                decision: 'unresolved',
                matchedProductId: null,
                matchedProduct: null,
                temporaryId: null,
                confidence: 'low',
                matchMethod: 'deterministic',
                validationIssues: [
                  {
                    severity: 'warning',
                    code: 'UNRESOLVED_COVERAGE_INCONCLUSIVE',
                    message: `Catalog absence could not be verified (${absence.coverage}).`
                  }
                ],
                operatorDecision: 'proposed',
                updatedAt: new Date().toISOString()
              }
            }
          }
          continue
        }

        itemsForGemini.push(item)
      }

      return itemsForGemini
    })()
  }

  /**
   * Executes the catalog matching pipeline with per-request failure isolation,
   * durable checkpoints, pause/cancel handling, spend-cap gating, and safe retry support.
   */
  public async executeMatchingRun(params: ExecuteMatchingRunParams): Promise<MatchingRunManifest> {
    const existingManifestPre = this.loadManifest(params.batchId)
    const {
      batchId,
      offers,
      supabase,
      databaseContext = existingManifestPre?.matchingDatabaseContext,
      progressCallback,
      mode = 'full',
      approvedMaxBudgetUsd = null,
      flexTimeoutMs = Number(process.env.GEMINI_MATCHING_FLEX_TIMEOUT_MS) ||
        Number(process.env.GEMINI_FLEX_TIMEOUT_MS) ||
        600_000,
      targetRequestKeys,
      retryAuthorization
    } = params

    if (this.activeRuns.has(batchId)) {
      throw new Error(`MATCHING_RUN_ALREADY_ACTIVE: A matching run is already active for batch ${batchId}.`)
    }

    if (mode === 'retry_failed_only') {
      if (!retryAuthorization?.approvedByOperator) {
        throw new Error(
          'RETRY_AUTHORIZATION_REQUIRED: Retry Failed Only requires explicit operator confirmation.'
        )
      }
    }

    const runId = `run_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    const runStartedIso = new Date().toISOString()
    const startedAtMs = Date.now()

    const control: ActiveRunControl = {
      runId,
      startedAtMs,
      pauseRequested: false,
      cancelRequested: false,
      abortController: new AbortController()
    }
    this.activeRuns.set(batchId, control)

    const existingManifest = this.loadManifest(batchId)
    const proposals: Record<string, MatchingProposal> = { ...(existingManifest?.proposals || {}) }
    const tempRegistry = new TemporaryProductRegistry(batchId, existingManifest?.temporaryProducts)
    if (mode === 'full') {
      const currentOfferKeys = new Set(offers.map((o) => o.batchOfferKey))
      for (const staleKey of Object.keys(proposals)) {
        if (!currentOfferKeys.has(staleKey)) {
          const staleProp = proposals[staleKey]
          if (staleProp?.temporaryId) {
            tempRegistry.detachOffer(staleProp.temporaryId, staleKey)
          }
          delete proposals[staleKey]
        }
      }
    }
    const consumerImageApprovals: Record<string, any> = {
      ...(existingManifest?.consumerImageApprovals || {})
    }
    const nonCatalogApprovals: Record<string, any> = {
      ...(existingManifest?.nonCatalogApprovals || {})
    }
    const refreshedInvalidatedKeys = this.refreshSavedMatchingState({
      offers,
      proposals,
      tempRegistry,
      consumerImageApprovals,
      nonCatalogApprovals
    })
    const requestRecords: Record<string, MatchingRequestRecord> = {}
    if (existingManifest?.requests) {
      for (const [key, rec] of Object.entries(existingManifest.requests)) {
        requestRecords[key] = { ...rec, attempts: [...(rec.attempts || [])] }
      }
    }
    const requestOrder: string[] = [...(existingManifest?.requestOrder || [])]
    const benchmarkMetrics: Record<number, any> = { ...(existingManifest?.benchmarkMetrics || {}) }
    const runHistory = [...(existingManifest?.runHistory || [])]
    runHistory.push({
      runId,
      mode,
      startedAt: runStartedIso,
      finishedAt: null,
      status: 'running',
      approvedMaxBudgetUsd,
      operatorAuthorizedRetry: mode === 'retry_failed_only' ? Boolean(retryAuthorization?.approvedByOperator) : undefined
    })

    const totals: MatchingTotals = {
      totalExtractedOffers: offers.length,
      uniqueIdentitiesCount: 0,
      cacheMatchesCount: existingManifest?.totals?.cacheMatchesCount || 0,
      deterministicMatchesCount: existingManifest?.totals?.deterministicMatchesCount || 0,
      geminiEvaluatedCount: existingManifest?.totals?.geminiEvaluatedCount || 0,
      proposedExistingCount: 0,
      proposedTemporaryCount: 0,
      unresolvedCount: 0,
      validationWarningsCount: existingManifest?.totals?.validationWarningsCount || 0,
      actualCostUsd: existingManifest?.totals?.actualCostUsd || 0,
      estimatedCostUsd: existingManifest?.totals?.estimatedCostUsd || 0,
      geminiRequestsCount: existingManifest?.totals?.geminiRequestsCount || 0,
      inputTokens: existingManifest?.totals?.inputTokens || 0,
      outputTokens: existingManifest?.totals?.outputTokens || 0,
      thinkingTokens: existingManifest?.totals?.thinkingTokens || 0
    }

    const brandSummaries: Record<string, BrandGroupSummary> = { ...(existingManifest?.brandSummaries || {}) }
    let runObservedCostUsd = 0
    let stopReason: string | null = null
    let manifestError: string | null = null
    let runStopState: 'completed' | 'paused' | 'cancelled' | 'failed' = 'completed'

    const saveCurrentManifest = (status: MatchingRunStatus): MatchingRunManifest => {
      this.recomputeProposalDecisionTotals(totals, proposals, requestRecords)
      const createdAt = existingManifest?.createdAt || runStartedIso
      const currentRunHistoryEntry = runHistory[runHistory.length - 1]
      if (currentRunHistoryEntry) {
        currentRunHistoryEntry.status = status
        if (status !== 'running') {
          currentRunHistoryEntry.finishedAt = new Date().toISOString()
          currentRunHistoryEntry.stopReason = stopReason
        }
      }
      const snapshot: MatchingRunManifest = {
        schemaVersion: '1.0',
        batchId,
        runId,
        createdAt,
        updatedAt: new Date().toISOString(),
        status,
        matchingDatabaseContext: databaseContext,
        model: 'gemini-4-hydrogen',
        thinkingLevel: 'MEDIUM',
        executionMode: 'flex',
        totals: { ...totals },
        proposals,
        temporaryProducts: tempRegistry.getGroups(),
        brandSummaries,
        benchmarkMetrics,
        requests: requestRecords,
        requestOrder,
        runHistory,
        ...(Object.keys(nonCatalogApprovals).length > 0 ? { nonCatalogApprovals } : {}),
        ...(Object.keys(consumerImageApprovals).length > 0 ? { consumerImageApprovals } : {}),
        approvedMaxBudgetUsd,
        totalElapsedMs: Date.now() - startedAtMs,
        stoppedReason: stopReason,
        lastRecoveryNotes: existingManifest?.lastRecoveryNotes,
        error: manifestError
      }
      this.saveManifestAtomic(snapshot)
      return snapshot
    }

    try {
      this.emitRichProgress(progressCallback, {
        batchId,
        runId,
        phase: 'Preparing candidates',
        statusText: 'Grouping offers by brand and preparing catalog candidates...',
        requests: requestRecords,
        currentBrand: null,
        currentRequestKey: null,
        currentChunkIndex: null,
        totalChunksInBrand: null,
        currentRequestElapsedMs: 0,
        totalElapsedMs: Date.now() - startedAtMs,
        cumulativeObservedCostUsd: totals.actualCostUsd,
        approvedMaxBudgetUsd,
        runObservedCostUsd,
        estimatedNextRequestCostUsd: null,
        control,
        overridePercent: 5
      })

      if (supabase) {
        await this.brandGroupingService.prefetchCatalogIndex(supabase)
      }

      const brandGroups = this.brandGroupingService.groupOffersByBrand(offers)
      totals.uniqueIdentitiesCount = brandGroups.reduce((acc, g) => acc + g.uniqueIdentities.length, 0)

      const plannedQueue: PlannedRequestEntry[] = []

      for (const group of brandGroups) {
        if (control.cancelRequested) {
          runStopState = 'cancelled'
          stopReason = 'OPERATOR_CANCELLED_DURING_PREP'
          break
        }
        if (control.pauseRequested) {
          runStopState = 'paused'
          stopReason = 'OPERATOR_PAUSED_DURING_PREP'
          break
        }

        const retrievalResult = await this.brandGroupingService.retrieveBrandCandidates(
          supabase,
          group,
          50
        )
        const candidates = retrievalResult.candidates
        group.candidates = candidates
        ;(group as any).totalBrandProducts = retrievalResult.totalBrandProducts
        ;(group as any).retrievalCompleteness = retrievalResult.retrievalCompleteness

        const candidateMap = new Map<string, CompactCatalogCandidate>()
        candidates.forEach((c) => candidateMap.set(String(c.id), c))

        const identityByKey = new Map<string, DeduplicatedIdentityItem>()
        const identityByOfferKey = new Map<string, DeduplicatedIdentityItem>()
        for (const item of group.uniqueIdentities) {
          identityByKey.set(item.identityKey, item)
          for (const mo of item.memberOffers) {
            identityByOfferKey.set(mo.batchOfferKey, item)
          }
        }

        // Check existing persisted request records for this brand so completed chunks never shift or repeat
        const existingBrandRequests = requestOrder
          .map((k) => requestRecords[k])
          .filter((r): r is MatchingRequestRecord => Boolean(r && r.brandKey === group.brandKey))

        const coveredIdentityKeys = new Set<string>()
        for (const reqRec of existingBrandRequests) {
          const isCompletedAndValid = reqRec.executionStatus === 'completed' && reqRec.validated
          for (const ik of reqRec.identityKeys) {
            const matchedItem = identityByKey.get(ik)
            if (!matchedItem) continue
            const hasInvalidatedMember = matchedItem.memberOffers.some(
              (o) => refreshedInvalidatedKeys.has(o.batchOfferKey) || !proposals[o.batchOfferKey]
            )
            // If candidates are now available for a previously zero-candidate/temporary item, re-evaluate locally first
            const hasStaleZeroCandTemporary =
              candidates.length > 0 &&
              matchedItem.memberOffers.some((o) => proposals[o.batchOfferKey]?.decision === 'temporary')
            if (!hasInvalidatedMember && !hasStaleZeroCandTemporary) {
              coveredIdentityKeys.add(ik)
            }
          }

          const isRetryCandidate =
            reqRec.executionStatus === 'failed' ||
            reqRec.executionStatus === 'outcome_unknown' ||
            reqRec.executionStatus === 'cancelled'
          const matchesTargetFilter =
            !targetRequestKeys || targetRequestKeys.includes(reqRec.requestKey)

          const shouldQueue =
            mode === 'retry_failed_only'
              ? !isCompletedAndValid && isRetryCandidate && matchesTargetFilter
              : !isCompletedAndValid && reqRec.executionStatus === 'pending'

          if (shouldQueue) {
            const chunkItems = reqRec.identityKeys
              .map((ik) => identityByKey.get(ik))
              .filter((x): x is DeduplicatedIdentityItem => Boolean(x))
            if (chunkItems.length > 0) {
              plannedQueue.push({
                requestKey: reqRec.requestKey,
                brandKey: group.brandKey,
                brandName: group.brandNameEn || group.brandKey,
                group,
                candidates,
                candidateMap,
                totalBrandProducts: retrievalResult.totalBrandProducts,
                retrievalCompleteness: retrievalResult.retrievalCompleteness,
                fallbackActions: retrievalResult.fallbackActions,
                chunkItems,
                chunkSize: reqRec.chunkSize,
                chunkIndex: reqRec.chunkIndex,
                totalChunksInBrand: reqRec.totalChunksInBrand
              })
            }
          }
        }

        // Also detach any stale 'temporary' / 'unresolved' proposal from before bilingual brand retrieval found new candidates
        if (candidates.length > 0) {
          for (const offer of offers.filter((o) => {
            const a = this.brandGroupingService.extractNormalizedAttributes(o)
            return a.brandKey === group.brandKey
          })) {
            const prop = proposals[offer.batchOfferKey]
            if (
              prop &&
              (prop.decision === 'temporary' || prop.decision === 'unresolved') &&
              prop.operatorDecision === 'proposed' &&
              prop.validationIssues?.some((v) =>
                /0 existing product|zero candidates|exhaustively absent|COVERAGE_EXHAUSTIVELY_ABSENT/i.test(
                  `${v.code} ${v.message}`
                )
              )
            ) {
              if (prop.temporaryId) {
                tempRegistry.detachOffer(prop.temporaryId, offer.batchOfferKey)
              }
              delete proposals[offer.batchOfferKey]
              const itemForOffer = identityByOfferKey.get(offer.batchOfferKey)
              if (itemForOffer) {
                coveredIdentityKeys.delete(itemForOffer.identityKey)
              }
            }
          }
        }

        // Resolve any items not yet covered by existing request records
        const remainingUncoveredItems = group.uniqueIdentities.filter(
          (item) => !coveredIdentityKeys.has(item.identityKey)
        )

        const newItemsForGemini = await this.resolveLocalZeroCostItems({
          group,
          candidates,
          candidateMap,
          items: remainingUncoveredItems,
          proposals,
          totals,
          tempRegistry,
          supabase,
          databaseContext
        })

        if (newItemsForGemini.length > 0) {
          const chunkSize = this.determineChunkSize(candidates.length)
          const startChunkIndex = existingBrandRequests.length
          const newChunkCount = Math.ceil(newItemsForGemini.length / chunkSize)
          const totalChunksInBrand = startChunkIndex + newChunkCount

          for (const existingReq of existingBrandRequests) {
            existingReq.totalChunksInBrand = totalChunksInBrand
          }

          for (let i = 0; i < newItemsForGemini.length; i += chunkSize) {
            const chunkItems = newItemsForGemini.slice(i, i + chunkSize)
            const chunkIndex = startChunkIndex + Math.floor(i / chunkSize) + 1
            const identityKeys = chunkItems.map((it) => it.identityKey)
            const sourceOfferKeys = chunkItems.flatMap((it) => it.memberOffers.map((o) => o.batchOfferKey))
            const sourceIds = chunkItems.map((_, idx) => String(idx + 1))
            const requestKey = this.buildDeterministicRequestKey(
              batchId,
              group.brandKey,
              chunkIndex,
              identityKeys
            )
            const estCost = this.estimateSingleRequestCostUsd(chunkItems.length, candidates.length)

            const newRecord: MatchingRequestRecord = {
              requestKey,
              batchId,
              runId,
              brandKey: group.brandKey,
              brandName: group.brandNameEn || group.brandKey,
              chunkIndex,
              totalChunksInBrand,
              chunkSize,
              identityKeys,
              sourceOfferKeys,
              sourceIds,
              requestConfig: {
                model: 'gemini-4-hydrogen',
                thinkingLevel: 'MEDIUM',
                executionTier: 'flex',
                location: 'global',
                timeoutMs: flexTimeoutMs
              },
              executionStatus: 'pending',
              attemptCount: 0,
              attempts: [],
              startedAt: null,
              finishedAt: null,
              error: null,
              usageMetadata: null,
              estimatedCostUsd: estCost.maxCostUsd,
              responseArtifactRef: null,
              validated: false
            }

            requestRecords[requestKey] = newRecord
            if (!requestOrder.includes(requestKey)) {
              requestOrder.push(requestKey)
            }

            if (mode !== 'retry_failed_only') {
              plannedQueue.push({
                requestKey,
                brandKey: group.brandKey,
                brandName: group.brandNameEn || group.brandKey,
                group,
                candidates,
                candidateMap,
                totalBrandProducts: retrievalResult.totalBrandProducts,
                retrievalCompleteness: retrievalResult.retrievalCompleteness,
                fallbackActions: retrievalResult.fallbackActions,
                chunkItems,
                chunkSize,
                chunkIndex,
                totalChunksInBrand
              })
            }
          }
        }

        // Initialize/refresh brand summary cleanly
        const offersForBrand = offers.filter((o) => {
          const attrs = this.brandGroupingService.extractNormalizedAttributes(o)
          return attrs.brandKey === group.brandKey
        })
        brandSummaries[group.brandKey] = {
          brandKey: group.brandKey,
          brandNameAr: group.brandNameAr,
          brandNameEn: group.brandNameEn,
          brandStatus: group.brandStatus,
          totalOffers: offersForBrand.length,
          uniqueIdentitiesCount: group.uniqueIdentities.length,
          candidateCount: candidates.length,
          totalCatalogProductsInBrand: retrievalResult.totalBrandProducts,
          retrievalCompleteness: retrievalResult.retrievalCompleteness,
          fallbackActions: retrievalResult.fallbackActions,
          matchedExistingCount: offersForBrand.filter((o) => proposals[o.batchOfferKey]?.decision === 'existing').length,
          temporaryGroupCount: Object.values(tempRegistry.getGroups()).filter((g) => g.brandKey === group.brandKey).length,
          unresolvedCount: offersForBrand.filter((o) => proposals[o.batchOfferKey]?.decision === 'unresolved').length
        }
      }

      totals.estimatedCostUsd = Number(
        Object.values(requestRecords)
          .reduce((acc, r) => acc + (r.estimatedCostUsd || 0), 0)
          .toFixed(6)
      )

      // Persist planned checkpoint before any Gemini dispatch
      if (runStopState === 'completed' && plannedQueue.length > 0) {
        saveCurrentManifest('running')
      }

      // Sequential single-concurrency dispatch loop (concurrency = 1)
      for (const entry of plannedQueue) {
        if (control.cancelRequested || control.abortController.signal.aborted) {
          runStopState = 'cancelled'
          stopReason = stopReason || 'OPERATOR_CANCELLED'
          break
        }
        if (control.pauseRequested) {
          runStopState = 'paused'
          stopReason = 'OPERATOR_PAUSED_AFTER_REQUEST'
          break
        }

        const reqRecord = requestRecords[entry.requestKey]
        const ledgerSvcForBudget = new GeminiCostLedgerService(this.customBatchesBaseDir)
        const manifestMetaMap = ledgerSvcForBudget.loadManifestLeafletMetaMap(batchId)
        const buildParticipantsFromItems = (
          chunkItems: DeduplicatedIdentityItem[]
        ): ProportionalParticipantWeight[] => {
          const counts = new Map<string, number>()
          for (const item of chunkItems) {
            for (const mo of item.memberOffers) {
              const lid = mo.leafletId || 'batch'
              counts.set(lid, (counts.get(lid) || 0) + 1)
            }
          }
          return Array.from(counts.entries())
            .sort((a, b) => a[0].localeCompare(b[0]))
            .map(([leafletId, offerCount]) => {
              const meta = manifestMetaMap.get(leafletId)
              return {
                leafletId,
                documentId: meta?.documentId ?? null,
                fileFingerprint: meta?.fileFingerprint ?? null,
                offerCount
              }
            })
        }

        let workingChunkItems = entry.chunkItems
        let nextEst = this.estimateSingleRequestCostUsd(workingChunkItems.length, entry.candidates.length)
        let activeMultiReserve: ReturnType<GeminiCostLedgerService['reserveMultiLeafletBudget']> | null = null
        let participants = buildParticipantsFromItems(workingChunkItems)
        const excludedBudgetReasons: string[] = []

        // Enforce single $2.50 per-leaflet cap via deterministic proportional allocation;
        // if any participant cannot cover its share, exclude unaffordable leaflets and rebuild for the rest.
        while (workingChunkItems.length > 0 && participants.length > 0) {
          nextEst = this.estimateSingleRequestCostUsd(workingChunkItems.length, entry.candidates.length)
          const multiRes = ledgerSvcForBudget.reserveMultiLeafletBudget({
            batchId,
            totalEstimatedCostUsd: nextEst.maxCostUsd,
            operationName: `catalog_matching:${entry.brandKey}:${entry.requestKey}`,
            participants,
            allocatedFromRequestId: entry.requestKey
          })
          if (multiRes.allowed) {
            activeMultiReserve = multiRes
            break
          }
          const blockedSet = new Set(multiRes.unaffordableLeafletIds)
          if (blockedSet.size === 0) break
          for (const lid of multiRes.unaffordableLeafletIds) {
            if (multiRes.blockedReasons[lid]) {
              excludedBudgetReasons.push(multiRes.blockedReasons[lid])
            }
          }
          const rebuiltItems: DeduplicatedIdentityItem[] = []
          for (const item of workingChunkItems) {
            const eligibleMembers = item.memberOffers.filter((mo) => !blockedSet.has(mo.leafletId || 'batch'))
            if (eligibleMembers.length > 0) {
              rebuiltItems.push({ ...item, memberOffers: eligibleMembers })
            }
          }
          workingChunkItems = rebuiltItems
          participants = buildParticipantsFromItems(workingChunkItems)
        }

        if (!activeMultiReserve?.allowed || workingChunkItems.length === 0) {
          const capReason =
            excludedBudgetReasons.join(' | ') ||
            `LEAFLET_AI_CAP_EXCEEDED: Participating leaflet(s) exhausted the $2.50 AI spending allowance.`
          reqRecord.executionStatus = 'cancelled'
          reqRecord.validated = false
          reqRecord.finishedAt = new Date().toISOString()
          reqRecord.error = {
            code: 'LEAFLET_AI_CAP_EXCEEDED',
            message: capReason,
            isSystemic: false,
            isUncertainOutcome: false,
            httpStatus: null
          }
          saveCurrentManifest('running')
          this.emitRichProgress(progressCallback, {
            batchId,
            runId,
            phase: 'Saving checkpoint',
            statusText: capReason,
            requests: requestRecords,
            currentBrand: entry.brandName,
            currentRequestKey: entry.requestKey,
            currentChunkIndex: entry.chunkIndex,
            totalChunksInBrand: entry.totalChunksInBrand,
            currentRequestElapsedMs: 0,
            totalElapsedMs: Date.now() - startedAtMs,
            cumulativeObservedCostUsd: totals.actualCostUsd,
            approvedMaxBudgetUsd,
            runObservedCostUsd,
            estimatedNextRequestCostUsd: nextEst.maxCostUsd,
            control
          })
          continue
        }

        const primaryAllocation = activeMultiReserve.allocations[0]
        const primaryReserveId = primaryAllocation?.reservationId ?? null

        // Durable pre-dispatch checkpoint: mark request in_progress BEFORE wire call
        const reqStartedAtIso = new Date().toISOString()
        const reqStartedMs = Date.now()
        reqRecord.executionStatus = 'in_progress'
        reqRecord.validated = false
        reqRecord.runId = runId
        reqRecord.startedAt = reqStartedAtIso
        reqRecord.finishedAt = null
        reqRecord.attemptCount = (reqRecord.attemptCount || 0) + 1
        reqRecord.error = excludedBudgetReasons.length > 0
          ? {
              code: 'PARTIAL_LEAFLET_AI_CAP_EXCEEDED',
              message: excludedBudgetReasons.join(' | '),
              isSystemic: false,
              isUncertainOutcome: false,
              httpStatus: null
            }
          : null
        saveCurrentManifest('running')

        this.emitRichProgress(progressCallback, {
          batchId,
          runId,
          phase: 'Waiting for Gemini / Flex processing',
          statusText: `Waiting for Gemini / Flex processing (${entry.brandName}, request ${entry.chunkIndex}/${entry.totalChunksInBrand})...`,
          requests: requestRecords,
          currentBrand: entry.brandName,
          currentRequestKey: entry.requestKey,
          currentChunkIndex: entry.chunkIndex,
          totalChunksInBrand: entry.totalChunksInBrand,
          currentRequestElapsedMs: 0,
          totalElapsedMs: Date.now() - startedAtMs,
          cumulativeObservedCostUsd: totals.actualCostUsd,
          approvedMaxBudgetUsd,
          runObservedCostUsd,
          estimatedNextRequestCostUsd: nextEst.maxCostUsd,
          control
        })

        try {
          const firstMemberReq = workingChunkItems[0]?.memberOffers[0]
          const evalResult = await this.geminiMatchingService.evaluateBatch({
            brandKey: entry.brandKey,
            brandName: entry.brandName,
            candidates: entry.candidates,
            items: workingChunkItems,
            flexTimeoutMs,
            abortSignal: control.abortController.signal,
            batchId,
            explicitLedgerPath: ledgerSvcForBudget.resolveLedgerPath(batchId),
            preReservedAttempt1Id: primaryReserveId,
            participants,
            preReservedAllocations: activeMultiReserve.allocations,
            requestKey: entry.requestKey,
            runId,
            leafletId: firstMemberReq?.leafletId || 'batch',
            pageNumber: firstMemberReq?.sourcePage ?? null,
            sourceOfferId: firstMemberReq?.sourceOfferId ?? null,
            sourceAnchor: `matching:${entry.brandKey}:${entry.requestKey}`,
            overallEstCostUsd: nextEst.maxCostUsd
          })

          this.emitRichProgress(progressCallback, {
            batchId,
            runId,
            phase: 'Validating response',
            statusText: `Validating response for ${entry.brandName} (chunk ${entry.chunkIndex}/${entry.totalChunksInBrand})...`,
            requests: requestRecords,
            currentBrand: entry.brandName,
            currentRequestKey: entry.requestKey,
            currentChunkIndex: entry.chunkIndex,
            totalChunksInBrand: entry.totalChunksInBrand,
            currentRequestElapsedMs: Date.now() - reqStartedMs,
            totalElapsedMs: Date.now() - startedAtMs,
            cumulativeObservedCostUsd: totals.actualCostUsd,
            approvedMaxBudgetUsd,
            runObservedCostUsd,
            estimatedNextRequestCostUsd: nextEst.maxCostUsd,
            control
          })

          // Accumulate observed provider usage
          totals.geminiRequestsCount++
          totals.inputTokens += evalResult.usage.inputTokens
          totals.outputTokens += evalResult.usage.outputTokens
          totals.thinkingTokens += evalResult.usage.thinkingTokens
          totals.actualCostUsd = Number((totals.actualCostUsd + evalResult.usage.actualCostUsd).toFixed(8))
          runObservedCostUsd = Number((runObservedCostUsd + evalResult.usage.actualCostUsd).toFixed(8))
          totals.geminiEvaluatedCount += workingChunkItems.reduce((acc, c) => acc + c.memberOffers.length, 0)

          if (!benchmarkMetrics[entry.chunkSize]) {
            benchmarkMetrics[entry.chunkSize] = {
              chunkSize: entry.chunkSize,
              requestCount: 0,
              itemCount: 0,
              inputTokens: 0,
              outputTokens: 0,
              thinkingTokens: 0,
              actualCostUsd: 0,
              costPerIdentityUsd: 0,
              avgThinkingTokensPerItem: 0
            }
          }
          const bm = benchmarkMetrics[entry.chunkSize]
          bm.requestCount++
          bm.itemCount += workingChunkItems.length
          bm.inputTokens += evalResult.usage.inputTokens
          bm.outputTokens += evalResult.usage.outputTokens
          bm.thinkingTokens += evalResult.usage.thinkingTokens
          bm.actualCostUsd += evalResult.usage.actualCostUsd
          bm.costPerIdentityUsd = bm.itemCount > 0 ? Number((bm.actualCostUsd / bm.itemCount).toFixed(6)) : 0
          bm.avgThinkingTokensPerItem = bm.itemCount > 0 ? Math.round(bm.thinkingTokens / bm.itemCount) : 0

          // Per-request temporary reference scope guarantees "t1" in Req A never leaks to "t1" in Req B
          const requestScopedTempMap: Map<string, string> = new Map()

          for (const matchResult of evalResult.matches) {
            const { item, matchedProductId, temporaryRef, validationIssues, rawModelSourceId } = matchResult
            const itemSufficiency = evaluateIdentitySufficiency(
              item.normalizedAttrs,
              item.memberOffers[0],
              item.normalizedAttrs.evidenceAnnotation
            )

            for (const offer of item.memberOffers) {
              if (matchedProductId && itemSufficiency.isSufficient) {
                const matchedCand = entry.candidateMap.get(matchedProductId) || null
                proposals[offer.batchOfferKey] = {
                  batchOfferKey: offer.batchOfferKey,
                  sourceOfferId: offer.sourceOfferId,
                  sourcePage: offer.sourcePage,
                  leafletId: offer.leafletId,
                  supermarketName: offer.supermarketName,
                  decision: 'existing',
                  matchedProductId,
                  matchedProduct: matchedCand,
                  ...(databaseContext ? { matchedDatabaseContext: databaseContext } : {}),
                  temporaryId: null,
                  confidence: validationIssues.length === 0 ? 'high' : 'medium',
                  matchMethod: 'gemini_medium',
                  rawModelSourceId: rawModelSourceId || null,
                  evidenceAnnotation: item.normalizedAttrs.evidenceAnnotation || null,
                  validationIssues: validationIssues.map((msg) => ({
                    severity: 'warning',
                    code: 'VALIDATION_WARNING',
                    message: msg
                  })),
                  operatorDecision: 'proposed',
                  updatedAt: new Date().toISOString()
                }
              } else if (temporaryRef && itemSufficiency.isSufficient) {
                const absence = await this.brandGroupingService.verifyAbsenceInBrandCatalog(
                  supabase,
                  entry.group,
                  item
                )

                if (absence.foundCandidate) {
                  entry.candidateMap.set(String(absence.foundCandidate.id), absence.foundCandidate)
                  proposals[offer.batchOfferKey] = {
                    batchOfferKey: offer.batchOfferKey,
                    sourceOfferId: offer.sourceOfferId,
                    sourcePage: offer.sourcePage,
                    leafletId: offer.leafletId,
                    supermarketName: offer.supermarketName,
                    decision: 'existing',
                    matchedProductId: String(absence.foundCandidate.id),
                    matchedProduct: absence.foundCandidate,
                    ...(databaseContext ? { matchedDatabaseContext: databaseContext } : {}),
                    temporaryId: null,
                    confidence: 'high',
                    matchMethod: 'deterministic',
                    validationIssues: [
                      {
                        severity: 'info',
                        code: 'RECOVERED_BY_TARGETED_SEARCH',
                        message: `Product recovered and matched outside initial shortlist via targeted secondary query (${absence.searchDiagnostics.join(', ')}).`
                      }
                    ],
                    operatorDecision: 'proposed',
                    updatedAt: new Date().toISOString()
                  }
                } else if (absence.isExhaustivelyAbsent) {
                  const reconResult = tempRegistry.reconcileTemporaryOffer({
                    requestTempRef: temporaryRef,
                    requestScopedMap: requestScopedTempMap,
                    attrs: item.normalizedAttrs,
                    sourceOffer: offer
                  })

                  proposals[offer.batchOfferKey] = {
                    batchOfferKey: offer.batchOfferKey,
                    sourceOfferId: offer.sourceOfferId,
                    sourcePage: offer.sourcePage,
                    leafletId: offer.leafletId,
                    supermarketName: offer.supermarketName,
                    decision: 'temporary',
                    matchedProductId: null,
                    matchedProduct: null,
                    temporaryId: reconResult.temporaryId,
                    confidence: 'medium',
                    matchMethod: 'gemini_medium',
                    validationIssues: [
                      ...validationIssues.map((msg) => ({
                        severity: 'info' as const,
                        code: 'TEMPORARY_GROUP',
                        message: msg
                      })),
                      {
                        severity: 'info' as const,
                        code: 'COVERAGE_EXHAUSTIVELY_ABSENT',
                        message: `Verified complete brand catalog coverage: ${absence.searchDiagnostics.join(', ')}`
                      }
                    ],
                    operatorDecision: 'proposed',
                    updatedAt: new Date().toISOString()
                  }
                } else {
                  proposals[offer.batchOfferKey] = {
                    batchOfferKey: offer.batchOfferKey,
                    sourceOfferId: offer.sourceOfferId,
                    sourcePage: offer.sourcePage,
                    leafletId: offer.leafletId,
                    supermarketName: offer.supermarketName,
                    decision: 'unresolved',
                    matchedProductId: null,
                    matchedProduct: null,
                    temporaryId: null,
                    confidence: 'low',
                    matchMethod: 'gemini_medium',
                    validationIssues: [
                      {
                        severity: 'warning',
                        code: 'UNRESOLVED_COVERAGE_INCONCLUSIVE',
                        message: `Existing-product identity cannot be safely ruled out (${absence.coverage} coverage: ${absence.searchDiagnostics.join(', ')}). Requires operator review.`
                      }
                    ],
                    operatorDecision: 'proposed',
                    updatedAt: new Date().toISOString()
                  }
                }
              } else {
                proposals[offer.batchOfferKey] = {
                  batchOfferKey: offer.batchOfferKey,
                  sourceOfferId: offer.sourceOfferId,
                  sourcePage: offer.sourcePage,
                  leafletId: offer.leafletId,
                  supermarketName: offer.supermarketName,
                  decision: 'unresolved',
                  matchedProductId: null,
                  matchedProduct: null,
                  temporaryId: null,
                  confidence: 'low',
                  matchMethod: 'gemini_medium',
                  validationIssues: validationIssues.map((msg) => ({
                    severity: 'warning',
                    code: 'UNRESOLVED',
                    message: msg
                  })),
                  rawModelSourceId: rawModelSourceId || null,
                  evidenceAnnotation: item.normalizedAttrs.evidenceAnnotation || null,
                  operatorDecision: 'proposed',
                  updatedAt: new Date().toISOString()
                }
              }
            }
            totals.geminiEvaluatedCount += item.memberOffers.length
          }

          // Save durable response artifact before committing completed request checkpoint
          const artifactRef = this.saveRequestArtifactAtomic(batchId, entry.requestKey, {
            requestKey: entry.requestKey,
            runId,
            attemptNumber: reqRecord.attemptCount,
            brandKey: entry.brandKey,
            chunkIndex: entry.chunkIndex,
            savedAt: new Date().toISOString(),
            usage: evalResult.usage,
            latencyMs: evalResult.latencyMs ?? Date.now() - reqStartedMs,
            sourcePromptMapping: evalResult.sourcePromptMapping,
            requestDiagnostics: evalResult.requestDiagnostics,
            unrecognizedEntries: evalResult.unrecognizedEntries,
            rawParsedResponse: evalResult.rawParsedResponse
          })

          const finishedIso = new Date().toISOString()
          const usageSnapshot = {
            inputTokens: evalResult.usage.inputTokens,
            outputTokens: evalResult.usage.outputTokens,
            thinkingTokens: evalResult.usage.thinkingTokens,
            cachedTokens: evalResult.usage.cachedTokens || 0,
            totalTokens:
              evalResult.usage.totalTokens ||
              evalResult.usage.inputTokens + evalResult.usage.outputTokens + evalResult.usage.thinkingTokens,
            metadataMissing: Boolean(evalResult.usage.metadataMissing)
          }

          reqRecord.executionStatus = 'completed'
          reqRecord.validated = true
          reqRecord.finishedAt = finishedIso
          reqRecord.error = null
          reqRecord.uncertainBillingWarning = null
          reqRecord.usageMetadata = usageSnapshot
          reqRecord.estimatedCostUsd = evalResult.usage.actualCostUsd
          reqRecord.responseArtifactRef = artifactRef
          reqRecord.validationDiagnostics = evalResult.requestDiagnostics
          reqRecord.attempts.push({
            attemptNumber: reqRecord.attemptCount,
            runId,
            startedAt: reqStartedAtIso,
            finishedAt: finishedIso,
            executionStatus: 'completed',
            errorCode: null,
            errorMessage: null,
            httpStatus: 200,
            isUncertainOutcome: false,
            latencyMs: evalResult.latencyMs ?? Date.now() - reqStartedMs,
            usageMetadata: usageSnapshot,
            observedCostUsd: evalResult.usage.actualCostUsd,
            uncertainBillingWarning: null
          })

          const alreadySettledByMatchingService = Boolean(
            evalResult.recordedAttemptRequestIds && evalResult.recordedAttemptRequestIds.length > 0
          )
          if (!alreadySettledByMatchingService) {
            try {
              const firstMember = entry.chunkItems[0]?.memberOffers[0]
              const ledgerSvc = new GeminiCostLedgerService(this.customBatchesBaseDir)
              const hasTokens =
                !evalResult.usage.metadataMissing &&
                (evalResult.usage.inputTokens > 0 ||
                  evalResult.usage.outputTokens > 0 ||
                  evalResult.usage.thinkingTokens > 0 ||
                  typeof evalResult.usage.totalTokens === 'number')
              ledgerSvc.recordEntry(
                buildLedgerEntryFromProviderCall({
                  requestId: `${batchId}:match:${entry.requestKey}:a${reqRecord.attemptCount}:${runId}`,
                  batchId,
                  runId,
                  leafletId: firstMember?.leafletId || 'batch',
                  pageNumber: firstMember?.sourcePage ?? null,
                  sourceOfferId: firstMember?.sourceOfferId ?? null,
                  sourceAnchor: `matching:${entry.brandKey}:${entry.requestKey}`,
                  stageCategory: 'catalog_matching',
                  requestPurpose: 'catalog_matching_chunk',
                  modelId: evalResult.usage.modelId || 'gemini-4-hydrogen',
                  apiProvider: evalResult.usage.apiProvider || (process.env.WIFRAN_OFFLINE_UAT === '1' ? 'mock' : 'gemini_developer'),
                  requestedTier: evalResult.usage.executionTier || 'flex',
                  startedAt: reqStartedAtIso,
                  completedAt: finishedIso,
                  durationMs: evalResult.latencyMs ?? Date.now() - reqStartedMs,
                  outcome: 'success',
                  finishReason: evalResult.usage.finishReason ?? 'STOP',
                  cacheHit: false,
                  usageReported: hasTokens,
                  usage: hasTokens
                    ? {
                        promptTokenCount: evalResult.usage.inputTokens,
                        candidatesTokenCount: evalResult.usage.outputTokens,
                        thoughtsTokenCount: evalResult.usage.thinkingTokens,
                        cachedContentTokenCount: evalResult.usage.cachedTokens || 0,
                        totalTokenCount: evalResult.usage.totalTokens
                      }
                    : undefined,
                  rawUsageMetadata: evalResult.usage.rawUsageMetadata ?? null,
                  retryOfRequestId:
                    reqRecord.attemptCount > 1
                      ? `${batchId}:match:${entry.requestKey}:a${reqRecord.attemptCount - 1}`
                      : null
                }),
                undefined,
                {
                  resolveReservationId: activeMultiReserve?.allocations?.[0]?.reservationId ?? null,
                  reservedEstimatedCostUsd: nextEst.maxCostUsd
                }
              )
            } catch {
              // Preserve pinned reservation if settlement persistence fails
            }
          }

          // Refresh brand summary & save checkpoint cleanly before advancing to next request
          const offersForBrand = offers.filter((o) => {
            const attrs = this.brandGroupingService.extractNormalizedAttributes(o)
            return attrs.brandKey === entry.brandKey
          })
          brandSummaries[entry.brandKey] = {
            ...brandSummaries[entry.brandKey],
            matchedExistingCount: offersForBrand.filter((o) => proposals[o.batchOfferKey]?.decision === 'existing').length,
            temporaryGroupCount: Object.values(tempRegistry.getGroups()).filter((g) => g.brandKey === entry.brandKey).length,
            unresolvedCount: offersForBrand.filter((o) => proposals[o.batchOfferKey]?.decision === 'unresolved').length
          }

          this.emitRichProgress(progressCallback, {
            batchId,
            runId,
            phase: 'Saving checkpoint',
            statusText: `Saved checkpoint for ${entry.brandName} (${entry.chunkIndex}/${entry.totalChunksInBrand}).`,
            requests: requestRecords,
            currentBrand: entry.brandName,
            currentRequestKey: entry.requestKey,
            currentChunkIndex: entry.chunkIndex,
            totalChunksInBrand: entry.totalChunksInBrand,
            currentRequestElapsedMs: Date.now() - reqStartedMs,
            totalElapsedMs: Date.now() - startedAtMs,
            cumulativeObservedCostUsd: totals.actualCostUsd,
            approvedMaxBudgetUsd,
            runObservedCostUsd,
            estimatedNextRequestCostUsd: null,
            control
          })

          saveCurrentManifest('running')

          // If pause was requested while this request was executing, finish safely before the next request
          if (control.pauseRequested) {
            runStopState = 'paused'
            stopReason = 'OPERATOR_PAUSED_AFTER_REQUEST'
            break
          }
        } catch (err: unknown) {
          const classified = classifyMatchingError(err)
          const errUsage = (err as any)?.usage
          const errHasTokens = Boolean(
            errUsage &&
              !errUsage.metadataMissing &&
              (errUsage.inputTokens > 0 ||
                errUsage.outputTokens > 0 ||
                errUsage.thinkingTokens > 0 ||
                typeof errUsage.totalTokens === 'number')
          )
          const errCostUsd = errHasTokens && typeof errUsage?.actualCostUsd === 'number' ? errUsage.actualCostUsd : 0
          const finishedIso = new Date().toISOString()
          const latencyMs = (err as any)?.latencyMs ?? Date.now() - reqStartedMs
          const attemptStatus: Exclude<RequestExecutionStatus, 'pending' | 'in_progress'> =
            classified.isCancelled && !classified.isUncertainOutcome
              ? 'cancelled'
              : classified.isUncertainOutcome
                ? 'outcome_unknown'
                : 'failed'

          const billingWarning = classified.isUncertainOutcome
            ? `Request interrupted with ${classified.code} without response usageMetadata. Vertex AI may still have processed or billed this request.`
            : null

          const errUsageSnapshot = errHasTokens
            ? {
                inputTokens: errUsage.inputTokens || 0,
                outputTokens: errUsage.outputTokens || 0,
                thinkingTokens: errUsage.thinkingTokens || 0,
                cachedTokens: errUsage.cachedTokens || 0,
                totalTokens:
                  errUsage.totalTokens ??
                  (errUsage.inputTokens || 0) + (errUsage.outputTokens || 0) + (errUsage.thinkingTokens || 0),
                metadataMissing: false
              }
            : null

          if (errHasTokens) {
            totals.geminiRequestsCount++
            totals.inputTokens += errUsageSnapshot!.inputTokens
            totals.outputTokens += errUsageSnapshot!.outputTokens
            totals.thinkingTokens += errUsageSnapshot!.thinkingTokens
            totals.actualCostUsd = Number((totals.actualCostUsd + errCostUsd).toFixed(8))
            runObservedCostUsd = Number((runObservedCostUsd + errCostUsd).toFixed(8))
          }

          const attemptEntry: MatchingRequestAttempt = {
            attemptNumber: reqRecord.attemptCount,
            runId,
            startedAt: reqStartedAtIso,
            finishedAt: finishedIso,
            executionStatus: attemptStatus,
            errorCode: classified.code,
            errorMessage: classified.message,
            httpStatus: classified.httpStatus,
            isUncertainOutcome: classified.isUncertainOutcome,
            latencyMs,
            usageMetadata: errUsageSnapshot,
            observedCostUsd: errCostUsd,
            uncertainBillingWarning: billingWarning
          }

          // IMPORTANT: Never create fake semantic 'unresolved' proposals on failure! Leave proposals untouched.
          reqRecord.executionStatus = attemptStatus
          reqRecord.validated = false
          reqRecord.finishedAt = finishedIso
          reqRecord.uncertainBillingWarning = billingWarning
          if (errUsageSnapshot) {
            reqRecord.usageMetadata = errUsageSnapshot
            reqRecord.estimatedCostUsd = errCostUsd
          }
          reqRecord.error = {
            code: classified.code,
            message: classified.message,
            isSystemic: classified.isSystemic,
            isUncertainOutcome: classified.isUncertainOutcome,
            httpStatus: classified.httpStatus
          }
          reqRecord.attempts.push(attemptEntry)

          const errObj = err as any
          const alreadySettledErrByMatchingService = Boolean(
            errObj?.recordedAttemptRequestIds && errObj.recordedAttemptRequestIds.length > 0
          )
          if (!alreadySettledErrByMatchingService && !errObj?.settlementFailed && !errObj?.physicalAttemptDispatched) {
            try {
              const firstMember = workingChunkItems[0]?.memberOffers[0]
              const ledgerSvc = new GeminiCostLedgerService(this.customBatchesBaseDir)
              const activeResIds = (activeMultiReserve?.allocations || [])
                .map((a) => a.reservationId)
                .filter((id): id is string => Boolean(id))
              if (activeResIds.length > 1) {
                ledgerSvc.releaseMultiLeafletReservations(batchId, activeResIds.slice(1))
              }
              ledgerSvc.recordEntry(
                buildLedgerEntryFromProviderCall({
                  requestId: `${batchId}:match:${entry.requestKey}:a${reqRecord.attemptCount}:${runId}`,
                  batchId,
                  runId,
                  leafletId: firstMember?.leafletId || 'batch',
                  pageNumber: firstMember?.sourcePage ?? null,
                  sourceOfferId: firstMember?.sourceOfferId ?? null,
                  sourceAnchor: `matching:${entry.brandKey}:${entry.requestKey}`,
                  stageCategory: 'catalog_matching',
                  requestPurpose: 'catalog_matching_chunk',
                  modelId: errUsage?.modelId || 'gemini-4-hydrogen',
                  apiProvider: errUsage?.apiProvider || (process.env.WIFRAN_OFFLINE_UAT === '1' ? 'mock' : 'gemini_developer'),
                  requestedTier: errUsage?.executionTier || 'flex',
                  startedAt: reqStartedAtIso,
                  completedAt: finishedIso,
                  durationMs: latencyMs,
                  outcome:
                    attemptStatus === 'outcome_unknown'
                      ? 'outcome_unknown'
                      : attemptStatus === 'cancelled'
                        ? 'cancelled'
                        : 'failed',
                  finishReason: errUsage?.finishReason ?? null,
                  cacheHit: false,
                  usageReported: errHasTokens,
                  usage: errHasTokens
                    ? {
                        promptTokenCount: errUsageSnapshot!.inputTokens,
                        candidatesTokenCount: errUsageSnapshot!.outputTokens,
                        thoughtsTokenCount: errUsageSnapshot!.thinkingTokens,
                        cachedContentTokenCount: errUsageSnapshot!.cachedTokens,
                        totalTokenCount: errUsageSnapshot!.totalTokens
                      }
                    : undefined,
                  rawUsageMetadata: errUsage?.rawUsageMetadata ?? null,
                  retryOfRequestId:
                    reqRecord.attemptCount > 1
                      ? `${batchId}:match:${entry.requestKey}:a${reqRecord.attemptCount - 1}`
                      : null,
                  errorMessage: classified.message
                }),
                undefined,
                {
                  resolveReservationId: activeResIds[0] ?? null,
                  reservedEstimatedCostUsd: nextEst.maxCostUsd
                }
              )
            } catch {
              // Preserve pinned reservation if settlement persistence fails
            }
          }

          saveCurrentManifest('running')

          if (classified.isCancelled) {
            runStopState = 'cancelled'
            stopReason = classified.code
            break
          }
          if (classified.isSystemic) {
            runStopState = 'failed'
            stopReason = classified.code
            manifestError = classified.message
            break
          }
          // Isolated transient/504 failure: isolate to this request ONLY and continue remaining requests
        }
      }

      // Finalize manifest status accurately without masking failures
      const allReqs = Object.values(requestRecords)
      const hasAnyFailedOrUncertain = allReqs.some(
        (r) => r.executionStatus === 'failed' || r.executionStatus === 'outcome_unknown'
      )
      const hasAnyCompleted = allReqs.some((r) => r.executionStatus === 'completed')
      const hasBudgetCapStop =
        Boolean(stopReason && /BUDGET|CAP/i.test(stopReason)) ||
        allReqs.some((r) => Boolean(r.error?.code && /BUDGET|CAP/i.test(r.error.code)))
      const hasUnresolvedRemaining = Object.values(proposals).some(
        (p) => p.decision === 'unresolved' && p.operatorDecision === 'proposed'
      )

      let finalStatus: MatchingRunStatus
      let finalPhase: MatchingRunPhase
      if (runStopState === 'paused') {
        finalStatus = 'paused'
        finalPhase = 'Paused'
      } else if (runStopState === 'cancelled') {
        finalStatus = 'cancelled'
        finalPhase = 'Cancelled'
      } else if (runStopState === 'failed') {
        finalStatus = 'failed'
        finalPhase = 'Failed'
      } else if (hasBudgetCapStop && hasUnresolvedRemaining) {
        finalStatus = 'stopped_budget_cap'
        finalPhase = 'Completed'
      } else if (hasAnyFailedOrUncertain) {
        finalStatus = hasAnyCompleted ? 'completed_with_failures' : 'failed'
        finalPhase = 'Failed'
      } else if (totals.geminiRequestsCount === 0 && hasUnresolvedRemaining) {
        finalStatus = 'completed_deterministic_only'
        finalPhase = 'Completed'
      } else if (hasUnresolvedRemaining) {
        finalStatus = 'completed_with_warnings'
        finalPhase = 'Completed'
      } else {
        finalStatus = 'completed'
        finalPhase = 'Completed'
      }

      // Synchronize confirmed retailer metadata, temporary group retailers, and deterministic
      // revalidation of unresolved proposals before finalizing the saved manifest.
      const reconciledTempGroups = tempRegistry.getGroups()
      this.applyDeterministicProposalReconciliation({
        proposals,
        temporaryProducts: reconciledTempGroups,
        offers,
        nowIso: new Date().toISOString(),
        refreshUnreviewedRunTimestamp: mode === 'full'
      })
      for (const [tid, grp] of Object.entries(reconciledTempGroups)) {
        const liveGrp = tempRegistry.getGroup(tid)
        if (liveGrp) {
          liveGrp.retailers = [...(grp.retailers || [])]
          liveGrp.updatedAt = grp.updatedAt
        }
      }

      const finalManifest = saveCurrentManifest(finalStatus)

      this.emitRichProgress(progressCallback, {
        batchId,
        runId,
        phase: finalPhase,
        statusText:
          finalStatus === 'completed'
            ? 'Catalog matching complete.'
            : `Catalog matching ${finalStatus}${stopReason ? ` (${stopReason})` : ''}.`,
        requests: requestRecords,
        currentBrand: null,
        currentRequestKey: null,
        currentChunkIndex: null,
        totalChunksInBrand: null,
        currentRequestElapsedMs: 0,
        totalElapsedMs: Date.now() - startedAtMs,
        cumulativeObservedCostUsd: finalManifest.totals.actualCostUsd,
        approvedMaxBudgetUsd,
        runObservedCostUsd,
        estimatedNextRequestCostUsd: null,
        control,
        overridePercent: 100
      })

      return finalManifest
    } catch (unexpectedErr: unknown) {
      const classified = classifyMatchingError(unexpectedErr)
      manifestError = classified.message
      stopReason = classified.code
      const errStatus: MatchingRunStatus = classified.isCancelled ? 'cancelled' : 'failed'
      const saved = saveCurrentManifest(errStatus)
      this.emitRichProgress(progressCallback, {
        batchId,
        runId,
        phase: classified.isCancelled ? 'Cancelled' : 'Failed',
        statusText: `Matching ${errStatus}: ${classified.message}`,
        requests: requestRecords,
        currentBrand: null,
        currentRequestKey: null,
        currentChunkIndex: null,
        totalChunksInBrand: null,
        currentRequestElapsedMs: 0,
        totalElapsedMs: Date.now() - startedAtMs,
        cumulativeObservedCostUsd: saved.totals.actualCostUsd,
        approvedMaxBudgetUsd,
        runObservedCostUsd,
        estimatedNextRequestCostUsd: null,
        control,
        overridePercent: 100
      })
      throw unexpectedErr
    } finally {
      this.activeRuns.delete(batchId)
      this.brandGroupingService.clearPrefetchedCatalogIndex()
    }
  }

  /**
   * Applies an operator review decision locally without re-running Gemini.
   */
  public applyOperatorDecision(params: {
    batchId: string
    batchOfferKey?: string
    temporaryId?: string
    decision: OperatorDecisionStatus
    linkedPermanentProductId?: string
    operatorNotes?: string
    targetType?: 'catalog' | 'non_catalog'
    nonCatalogCategory?: NonCatalogEligibilityCategory | null
  }): MatchingRunManifest {
    const manifest = this.loadManifest(params.batchId)
    if (!manifest) {
      throw new Error(`Manifest not found for batch ${params.batchId}`)
    }

    if (params.targetType === 'non_catalog' && params.batchOfferKey) {
      // Explicit non-catalog operator approval stays strictly separated from catalog product identity approval
      manifest.nonCatalogApprovals = manifest.nonCatalogApprovals || {}
      manifest.nonCatalogApprovals[params.batchOfferKey] = {
        batchOfferKey: params.batchOfferKey,
        decision: params.decision === 'approved' ? 'approved' : 'rejected',
        category: params.nonCatalogCategory ?? null,
        operatorNotes: params.operatorNotes,
        updatedAt: new Date().toISOString()
      }
    } else if (params.batchOfferKey && manifest.proposals[params.batchOfferKey]) {
      const proposal = manifest.proposals[params.batchOfferKey]
      proposal.operatorDecision = params.decision
      if (params.operatorNotes) proposal.operatorNotes = params.operatorNotes
      if (params.linkedPermanentProductId) {
        proposal.matchedProductId = params.linkedPermanentProductId
        proposal.decision = 'existing'
      } else if (params.decision === 'rejected') {
        proposal.decision = 'unresolved'
      }
      proposal.updatedAt = new Date().toISOString()
    }

    if (params.targetType !== 'non_catalog' && params.temporaryId && manifest.temporaryProducts[params.temporaryId]) {
      const tempGroup = manifest.temporaryProducts[params.temporaryId]
      tempGroup.operatorDecision = params.decision
      if (params.linkedPermanentProductId) {
        tempGroup.linkedPermanentProductId = params.linkedPermanentProductId
      }
      tempGroup.updatedAt = new Date().toISOString()
    }

    manifest.updatedAt = new Date().toISOString()
    this.saveManifestAtomic(manifest)
    return manifest
  }

  /**
   * Explicitly records or revokes operator approval for using a product-only crop or existing
   * catalog image for public consumer display (`public.product_images`).
   * Rejects private evidence crops (`offer_card_crop.webp`) and unverified/assortment scopes.
   */
  public applyConsumerProductImageDecision(params: {
    batchId: string
    batchOfferKey: string
    decision: 'approve_generated_crop' | 'reuse_existing_catalog_image' | 'reject'
    productThumbCropPath?: string | null
    existingCatalogImageUrl?: string | null
    imageSubjectScope?: string | null
    boundProductKey?: string | null
    boundProductLabel?: string | null
    rightsBasis?: string | null
    verifiedBy?: string | null
  }): MatchingRunManifest {
    const manifest = this.loadManifest(params.batchId)
    if (!manifest) {
      throw new Error(`Manifest not found for batch ${params.batchId}`)
    }
    const proposal = manifest.proposals?.[params.batchOfferKey] ?? null
    const resolvedProductKey =
      params.boundProductKey ||
      CatalogMatchingOrchestrator.buildProposalProductKey(params.batchOfferKey, proposal)
    const nowIso = new Date().toISOString()
    manifest.consumerImageApprovals = manifest.consumerImageApprovals || {}

    if (params.decision === 'reject') {
      manifest.consumerImageApprovals[params.batchOfferKey] = {
        batchOfferKey: params.batchOfferKey,
        status: 'rejected',
        sourceType: null,
        approvedLocalPath: null,
        existingCatalogImageUrl: null,
        approvedForProductKey: resolvedProductKey,
        approvedForProductLabel: params.boundProductLabel ?? null,
        rightsBasis: null,
        verifiedBy: params.verifiedBy || 'operator',
        verifiedAt: nowIso,
        invalidationReason: 'Operator kept product crop private / declined consumer display.',
        updatedAt: nowIso
      }
      manifest.updatedAt = nowIso
      this.saveManifestAtomic(manifest)
      return manifest
    }

    if (params.decision === 'reuse_existing_catalog_image') {
      const url = (params.existingCatalogImageUrl || proposal?.matchedProduct?.imageUrl || '').trim()
      if (!url) {
        throw new Error('Cannot reuse existing catalog product image: matched product has no existing image URL.')
      }
      manifest.consumerImageApprovals[params.batchOfferKey] = {
        batchOfferKey: params.batchOfferKey,
        status: 'reuse_existing_catalog_image',
        sourceType: 'existing_catalog_image',
        approvedLocalPath: null,
        existingCatalogImageUrl: url,
        approvedForProductKey: resolvedProductKey,
        approvedForProductLabel:
          params.boundProductLabel ||
          proposal?.matchedProduct?.nameEn ||
          proposal?.matchedProduct?.nameAr ||
          null,
        rightsBasis: params.rightsBasis || 'existing_verified_catalog_image',
        verifiedBy: params.verifiedBy || 'operator',
        verifiedAt: nowIso,
        invalidationReason: null,
        updatedAt: nowIso
      }
      manifest.updatedAt = nowIso
      this.saveManifestAtomic(manifest)
      return manifest
    }

    // approve_generated_crop: strict safety barriers against promoting private evidence or assortment crops
    const cropPath = (params.productThumbCropPath || '').trim()
    if (!cropPath || !existsSync(cropPath) || statSync(cropPath).size <= 0) {
      throw new Error('Cannot approve consumer product image: product-only crop file is missing or empty.')
    }
    const lowerBase = basename(cropPath).toLowerCase()
    if (lowerBase.includes('offer_card_crop')) {
      throw new Error('SECURITY_BLOCK: Private leaflet offer_card_crop.webp cannot be promoted as a consumer product image.')
    }
    if (params.imageSubjectScope && params.imageSubjectScope !== 'product_package') {
      throw new Error(
        `IMAGE_SCOPE_BLOCK: Only single-product 'product_package' crops can be approved for consumer display (got '${params.imageSubjectScope}').`
      )
    }

    manifest.consumerImageApprovals[params.batchOfferKey] = {
      batchOfferKey: params.batchOfferKey,
      status: 'approved_generated_crop',
      sourceType: 'product_thumb_crop',
      approvedLocalPath: cropPath,
      existingCatalogImageUrl: proposal?.matchedProduct?.imageUrl ?? params.existingCatalogImageUrl ?? null,
      approvedForProductKey: resolvedProductKey,
      approvedForProductLabel: params.boundProductLabel ?? null,
      rightsBasis: params.rightsBasis || 'operator_verified_leaflet_product_crop',
      verifiedBy: params.verifiedBy || 'operator',
      verifiedAt: nowIso,
      invalidationReason: null,
      updatedAt: nowIso
    }
    manifest.updatedAt = nowIso
    this.saveManifestAtomic(manifest)
    return manifest
  }

  /**
   * Shared deterministic catalog lookup with strict pack/size, fat-content, and variant safeguards.
   */
  private applyDeterministicProposalReconciliation(params: {
    proposals: Record<string, MatchingProposal>
    temporaryProducts: Record<string, TemporaryProductGroup>
    offers: UnifiedBatchOffer[]
    nowIso: string
    refreshUnreviewedRunTimestamp?: boolean
  }): boolean {
    const { proposals, temporaryProducts, offers, nowIso, refreshUnreviewedRunTimestamp = false } = params
    const offersByKey = new Map(offers.map((o) => [o.batchOfferKey, o]))
    const SUFFICIENCY_MANAGED_CODES = new Set([
      'UNKNOWN_BRAND',
      'UNBRANDED_COMMODITY',
      'CONFLICTING_BRAND_EVIDENCE',
      'MULTI_BRAND_ASSORTMENT',
      'EVIDENCE_OVERLAY_ASSORTMENT',
      'STRUCTURED_ASSORTMENT_STATUS',
      'TEXT_ASSORTMENT_KEYWORD',
      'MULTI_OPTION_SLASH_TITLE',
      'PACKAGING_SEMANTICS_AMBIGUOUS',
      'MISSING_PRODUCT_IDENTITY',
      'MISSING_UNIT_SIZE',
      'AMBIGUOUS_UNSPECIFIED_MARINADE_OR_FLAVOR'
    ])

    let changed = false

    for (const [key, prop] of Object.entries(proposals)) {
      if (!prop) continue
      const offer = offersByKey.get(key)
      if (!offer) continue

      let proposalChanged = false
      let nextProp = prop

      const offerRetailer = typeof offer.supermarketName === 'string' ? offer.supermarketName.trim() : ''
      if (offerRetailer && offerRetailer !== (nextProp.supermarketName || '').trim()) {
        nextProp = {
          ...nextProp,
          supermarketName: offerRetailer
        }
        proposalChanged = true
      }

      if (nextProp.decision === 'existing') {
        const attrs = this.brandGroupingService.extractNormalizedAttributes(offer)
        const sufficiency = evaluateIdentitySufficiency(attrs, offer, attrs.evidenceAnnotation)
        const mp = nextProp.matchedProduct
        const packCompat = mp
          ? arePackConfigsStrictlyCompatible({
              sizeValue1: attrs.eachSizeValue,
              sizeUnit1: attrs.eachSizeUnit,
              packCount1: attrs.manufacturerPackCount ?? attrs.innerPackCount ?? 1,
              sizeValue2: mp.sizeValue,
              sizeUnit2: mp.sizeUnit,
              packCount2: mp.packCount
            })
          : { isCompatible: true, reason: '' }
        if (!sufficiency.isSufficient || !packCompat.isCompatible) {
          const invalidReason = !sufficiency.isSufficient
            ? `Prior catalog match invalidated: identity is insufficient (${sufficiency.codes.join(', ')}).`
            : `Prior catalog match #${nextProp.matchedProductId} invalidated: ${packCompat.reason || 'pack/size mismatch'}.`
          nextProp = {
            ...nextProp,
            decision: 'unresolved',
            matchedProductId: null,
            matchedProduct: null,
            operatorDecision: 'proposed',
            validationIssues: [
              {
                severity: 'warning',
                code: 'PRIOR_MATCH_INVALIDATED_ON_REVALIDATION',
                message: invalidReason
              }
            ]
          }
          proposalChanged = true
        }
      }

      if (nextProp.decision === 'unresolved') {
        const attrs = this.brandGroupingService.extractNormalizedAttributes(offer)
        const sufficiency = evaluateIdentitySufficiency(attrs, offer, attrs.evidenceAnnotation)

        const preservedNonSufficiencyIssues = (nextProp.validationIssues || []).filter(
          (iss) => !SUFFICIENCY_MANAGED_CODES.has(iss.code)
        )
        const nextSufficiencyIssues = sufficiency.reasons.map((msg, idx) => {
          const code = sufficiency.codes[idx] || 'INSUFFICIENT_IDENTITY'
          const isInfoBrandNotice =
            (code === 'UNKNOWN_BRAND' || code === 'UNBRANDED_COMMODITY') &&
            !attrs.hasBrandConflict &&
            !sufficiency.codes.includes('CONFLICTING_BRAND_EVIDENCE')
          return {
            severity: (isInfoBrandNotice ? 'info' : 'warning') as 'info' | 'warning',
            code,
            message: msg
          }
        })

        const mergedIssues = [...nextSufficiencyIssues, ...preservedNonSufficiencyIssues]
        const prevSig = JSON.stringify(nextProp.validationIssues || [])
        const nextSig = JSON.stringify(mergedIssues)
        if (prevSig !== nextSig) {
          nextProp = {
            ...nextProp,
            validationIssues: mergedIssues
          }
          proposalChanged = true
        }
      }

      if (proposalChanged || (refreshUnreviewedRunTimestamp && nextProp.operatorDecision === 'proposed')) {
        proposals[key] = {
          ...nextProp,
          updatedAt: nowIso
        }
        changed = true
      }
    }

    for (const tempGroup of Object.values(temporaryProducts)) {
      if (!tempGroup) continue
      const currentRetailers = Array.isArray(tempGroup.retailers) ? tempGroup.retailers.filter(Boolean) : []
      const mergedRetailers = new Set(currentRetailers)
      for (const offerKey of tempGroup.sourceOfferKeys || []) {
        const offer = offersByKey.get(offerKey)
        const offerRetailer = typeof offer?.supermarketName === 'string' ? offer.supermarketName.trim() : ''
        if (offerRetailer) {
          mergedRetailers.add(offerRetailer)
        }
      }
      const nextRetailers = Array.from(mergedRetailers)
      if (nextRetailers.length !== currentRetailers.length || nextRetailers.some((r, idx) => r !== currentRetailers[idx])) {
        tempGroup.retailers = nextRetailers
        tempGroup.updatedAt = nowIso
        changed = true
      }
    }

    return changed
  }

  /**
   * Revalidates saved matching proposals deterministically against the current policy,
   * retailer metadata, and normalized offers (zero Gemini calls), clearing stale false-positive
   * issues, syncing retailer metadata and warning counts while preserving operator decisions
   * and historical cost/identity records.
   */
  public revalidateSavedManifestProposals(
    manifest: MatchingRunManifest | null,
    offers: UnifiedBatchOffer[]
  ): MatchingRunManifest | null {
    if (!manifest || !manifest.proposals || !Array.isArray(offers) || offers.length === 0) {
      return manifest
    }
    if ((manifest as any).wprSessionId) {
      // WPR v2.0 reconciled manifests preserve their validated proposals & temporaryProducts untouched
      return manifest
    }
    const nextProposals: Record<string, MatchingProposal> = { ...manifest.proposals }
    const nextTemporaryProducts: Record<string, TemporaryProductGroup> = {}
    for (const [tid, grp] of Object.entries(manifest.temporaryProducts || {})) {
      nextTemporaryProducts[tid] = { ...grp, retailers: [...(grp.retailers || [])] }
    }

    const changed = this.applyDeterministicProposalReconciliation({
      proposals: nextProposals,
      temporaryProducts: nextTemporaryProducts,
      offers,
      nowIso: new Date().toISOString()
    })

    const nextTotals: MatchingTotals = { ...manifest.totals }
    this.recomputeProposalDecisionTotals(nextTotals, nextProposals, manifest.requests || {})
    const warningsChanged = nextTotals.validationWarningsCount !== (manifest.totals?.validationWarningsCount ?? 0)

    if (!changed && !warningsChanged) return manifest
    return {
      ...manifest,
      totals: nextTotals,
      proposals: nextProposals,
      temporaryProducts: nextTemporaryProducts
    }
  }

  private findDeterministicCatalogCandidate(
    attrs: NormalizedIdentityAttributes,
    candidates: CompactCatalogCandidate[]
  ): CompactCatalogCandidate | null {
    // Prevent unsafe exact-SKU auto-linking when brand identity is unknown, unbranded, or multi-brand
    if (
      attrs.brandStatus === 'unknown' ||
      attrs.brandStatus === 'unbranded' ||
      attrs.brandStatus === 'multi_brand' ||
      attrs.brandKey === 'unknown_brand' ||
      attrs.brandKey === 'unbranded_commodity'
    ) {
      return null
    }
    const tempChecker = new TemporaryProductRegistry('det_check')
    for (const cand of candidates) {
      const rawCandBrand = cand.brand || (cand as any).brandName || null
      const candBrand = this.brandGroupingService.normalizeBrand({
        brandRaw: rawCandBrand,
        brandEn: rawCandBrand,
        titleEn: cand.nameEn || null,
        titleAr: cand.nameAr || null
      })
      const candFat = (() => {
        const text = `${cand.nameEn || ''} ${cand.nameAr || ''} ${cand.variant || ''}`.toLowerCase()
        if (text.includes('full cream') || text.includes('full fat') || text.includes('كامل الدسم')) return 'Full Fat'
        if (text.includes('low fat') || text.includes('قليل الدسم')) return 'Low Fat'
        if (text.includes('skimmed') || text.includes('zero fat') || text.includes('خالي الدسم')) return 'Zero Fat'
        return null
      })()
      const candAsTemp: TemporaryProductGroup = {
        temporaryId: String(cand.id),
        brandKey: candBrand.brandKey,
        brandNameAr: candBrand.brandNameAr || (candBrand.brandKey === attrs.brandKey ? attrs.brandNameAr : null),
        brandNameEn:
          candBrand.brandNameEn || rawCandBrand || (candBrand.brandKey === attrs.brandKey ? attrs.brandNameEn : null),
        productNameAr: cand.nameAr || '',
        productNameEn: cand.nameEn || '',
        variantOrFlavor: cand.variant || null,
        fatContent: candFat,
        productForm: null,
        eachSizeValue: cand.sizeValue,
        eachSizeUnit: cand.sizeUnit,
        innerPackCount: cand.packCount ?? 1,
        saleUnitType: null,
        sampleThumbCropPath: null,
        validationWarnings: [],
        sourceOfferKeys: [],
        retailers: [],
        operatorDecision: 'proposed',
        createdAt: '',
        updatedAt: ''
      }
      if (tempChecker.areIdentitiesEquivalent(attrs, candAsTemp)) {
        return cand
      }
    }
    return null
  }

  /**
   * Audits and refreshes saved proposals, temporary groups, and consumer image approvals
   * against the current identity differentiation policy without erasing historical request
   * records or API cost ledgers (§2.2).
   */
  public refreshSavedMatchingState(params: {
    offers: UnifiedBatchOffer[]
    proposals: Record<string, MatchingProposal>
    tempRegistry: TemporaryProductRegistry
    consumerImageApprovals?: Record<string, any>
    nonCatalogApprovals?: Record<string, any>
  }): Set<string> {
    const { offers, proposals, tempRegistry, consumerImageApprovals, nonCatalogApprovals } = params
    const invalidatedOfferKeys = new Set<string>()
    const offerByKey = new Map(offers.map((o) => [o.batchOfferKey, o]))
    const attrsByKey = new Map<string, NormalizedIdentityAttributes>()
    for (const o of offers) {
      attrsByKey.set(o.batchOfferKey, this.brandGroupingService.extractNormalizedAttributes(o))
    }

    const invalidateOfferKey = (offerKey: string) => {
      invalidatedOfferKeys.add(offerKey)
      if (nonCatalogApprovals?.[offerKey]) {
        delete nonCatalogApprovals[offerKey]
      }
      if (consumerImageApprovals?.[offerKey] && consumerImageApprovals[offerKey].status !== 'unreviewed') {
        const prev = consumerImageApprovals[offerKey]
        consumerImageApprovals[offerKey] = {
          ...prev,
          status: 'invalidated_identity_changed',
          sourceType: null,
          updatedAt: new Date().toISOString()
        }
      }
    }

    // 1. Audit loaded TemporaryProductGroups for incompatible member collapses (e.g. Regular vs Organic Rahma oil)
    const loadedGroups = tempRegistry.getGroups()
    for (const [tid, grp] of Object.entries(loadedGroups)) {
      const validMembers = (grp.sourceOfferKeys || []).filter((k) => offerByKey.has(k))
      if (validMembers.length === 0) continue

      const anchorKey = validMembers[0]
      const anchorOffer = offerByKey.get(anchorKey)!
      const anchorAttrs = attrsByKey.get(anchorKey)!
      const anchorFreshFp = tempRegistry.buildCanonicalIdentityFingerprint(anchorAttrs)

      // Rebuild clean anchor group from actual anchor offer evidence for pairwise identity checks
      const cleanAnchorGroup: TemporaryProductGroup = {
        ...grp,
        brandKey: anchorAttrs.brandKey,
        brandNameAr: anchorAttrs.brandNameAr,
        brandNameEn: anchorAttrs.brandNameEn,
        productNameAr: anchorAttrs.productNameAr,
        productNameEn: anchorAttrs.productNameEn,
        variantOrFlavor: anchorAttrs.variantOrFlavor,
        fatContent: anchorAttrs.fatContent,
        productForm: anchorAttrs.productForm,
        eachSizeValue: anchorAttrs.eachSizeValue,
        eachSizeUnit: anchorAttrs.eachSizeUnit,
        innerPackCount: anchorAttrs.manufacturerPackCount ?? anchorAttrs.innerPackCount ?? 1,
        canonicalFingerprint: anchorFreshFp
      }

      const incompatibleMembers: string[] = []
      for (let i = 1; i < validMembers.length; i++) {
        const memberKey = validMembers[i]
        const memberOffer = offerByKey.get(memberKey)!
        const memberAttrs = attrsByKey.get(memberKey)!
        const suff = evaluateIdentitySufficiency(memberAttrs, memberOffer, memberAttrs.evidenceAnnotation)
        if (!suff.isSufficient || !tempRegistry.areIdentitiesEquivalent(memberAttrs, cleanAnchorGroup)) {
          incompatibleMembers.push(memberKey)
        }
      }

      const anchorSuff = evaluateIdentitySufficiency(anchorAttrs, anchorOffer, anchorAttrs.evidenceAnnotation)
      if (!anchorSuff.isSufficient || incompatibleMembers.length > 0) {
        // Mixed or insufficient group detected: detach incompatible members and sync anchor group
        const mixedHadApproval = grp.operatorDecision === 'approved'
        for (const badKey of incompatibleMembers) {
          tempRegistry.detachOffer(tid, badKey)
          delete proposals[badKey]
          invalidateOfferKey(badKey)
        }
        if (!anchorSuff.isSufficient || mixedHadApproval) {
          // If an operator previously approved a collapsed multi-SKU group, reset approval cleanly
          tempRegistry.detachOffer(tid, anchorKey)
          delete proposals[anchorKey]
          invalidateOfferKey(anchorKey)
        } else {
          // Update remaining single/homogeneous group in registry with corrected canonical fingerprint
          const survivingGroup = tempRegistry.getGroup(tid)
          if (survivingGroup) {
            survivingGroup.productNameEn = anchorAttrs.productNameEn
            survivingGroup.productNameAr = anchorAttrs.productNameAr
            survivingGroup.variantOrFlavor = anchorAttrs.variantOrFlavor
            survivingGroup.fatContent = anchorAttrs.fatContent
            survivingGroup.canonicalFingerprint = anchorFreshFp
            survivingGroup.updatedAt = new Date().toISOString()
          }
        }
      } else if (grp.canonicalFingerprint !== anchorFreshFp) {
        const liveGrp = tempRegistry.getGroup(tid)
        if (liveGrp) {
          liveGrp.canonicalFingerprint = anchorFreshFp
          liveGrp.updatedAt = new Date().toISOString()
        }
      }
    }

    // 2. Audit existing catalog matches and image approvals against corrected identity & assortment safeguards
    for (const [offerKey, prop] of Object.entries(proposals)) {
      const offer = offerByKey.get(offerKey)
      const attrs = attrsByKey.get(offerKey)
      if (!offer || !attrs) continue

      // Representative assortment visuals must never retain approved product_primary status
      if (
        offer.imageSubjectScope === 'representative_assortment' &&
        consumerImageApprovals?.[offerKey] &&
        (consumerImageApprovals[offerKey].sourceType === 'product_primary' ||
          consumerImageApprovals[offerKey].targetBucket === 'product-images')
      ) {
        consumerImageApprovals[offerKey] = {
          ...consumerImageApprovals[offerKey],
          status: 'invalidated_identity_changed',
          sourceType: 'offer_display',
          updatedAt: new Date().toISOString()
        }
      }

      if (prop.decision === 'existing' && prop.matchedProduct) {
        const cand = prop.matchedProduct
        const suff = evaluateIdentitySufficiency(attrs, offer, attrs.evidenceAnnotation)
        const packCompat = arePackConfigsStrictlyCompatible({
          sizeValue1: attrs.eachSizeValue,
          sizeUnit1: attrs.eachSizeUnit,
          packCount1: attrs.manufacturerPackCount ?? attrs.innerPackCount ?? 1,
          sizeValue2: cand.sizeValue,
          sizeUnit2: cand.sizeUnit,
          packCount2: cand.packCount
        })
        const rawCandBrand = cand.brand || (cand as any).brandName || null
        const candBrand = this.brandGroupingService.normalizeBrand({
          brandRaw: rawCandBrand,
          brandEn: rawCandBrand,
          titleEn: cand.nameEn || null,
          titleAr: cand.nameAr || null
        })
        const candFat = (() => {
          const text = `${cand.nameEn || ''} ${cand.nameAr || ''} ${cand.variant || ''}`.toLowerCase()
          if (text.includes('full cream') || text.includes('full fat') || text.includes('كامل الدسم')) return 'Full Fat'
          if (text.includes('low fat') || text.includes('قليل الدسم')) return 'Low Fat'
          if (text.includes('skimmed') || text.includes('zero fat') || text.includes('خالي الدسم')) return 'Zero Fat'
          return null
        })()
        const candAsTemp: TemporaryProductGroup = {
          temporaryId: String(cand.id),
          brandKey: candBrand.brandKey,
          brandNameAr: candBrand.brandNameAr,
          brandNameEn: candBrand.brandNameEn || rawCandBrand || null,
          productNameAr: cand.nameAr || '',
          productNameEn: cand.nameEn || '',
          variantOrFlavor: cand.variant || null,
          fatContent: candFat,
          productForm: null,
          eachSizeValue: cand.sizeValue,
          eachSizeUnit: cand.sizeUnit,
          innerPackCount: cand.packCount ?? 1,
          saleUnitType: null,
          sampleThumbCropPath: null,
          validationWarnings: [],
          sourceOfferKeys: [],
          retailers: [],
          operatorDecision: 'proposed',
          createdAt: '',
          updatedAt: ''
        }
        const identityCompatible = tempRegistry.areIdentitiesEquivalent(attrs, candAsTemp)

        // Material identity contradictions (brand mismatch, incompatible pack/size, conflicting variant/fat/type/organic/sub-brand tokens)
        // must NEVER remain linked even if a stale operatorDecision === 'approved' was previously recorded.
        if (!suff.isSufficient || !packCompat.isCompatible || !identityCompatible) {
          delete proposals[offerKey]
          invalidateOfferKey(offerKey)
        }
      }
    }

    return invalidatedOfferKeys
  }

  /**
   * Reconciles catalog matching after an operator edits offer fields.
   * - Non-identity edits (e.g. price/promo-note only) preserve existing product identity and clear stale non-catalog approval if facts changed.
   * - Identity edits (title, brand, size, unit, variant, pack count, assortment) invalidate any prior approval/link and re-run zero-cost deterministic reconciliation.
   *   Never executes paid Gemini calls without renewed operator authorization.
   */
  public async rematchUpdatedOffer(params: {
    batchId: string
    updatedOffer: UnifiedBatchOffer
    allBatchOffers?: UnifiedBatchOffer[]
    supabase?: SupabaseClient | null
    databaseContext?: 'PRODUCTION_UI' | 'DEVELOPMENT_TEST'
    identityFieldChanged: boolean
    priceOrFactChanged?: boolean
  }): Promise<{
    manifest: MatchingRunManifest | null
    outcome: 'reconciled_existing' | 'reconciled_temporary' | 'needs_review' | 'metadata_only_preserved' | 'not_run'
    message: string
  }> {
    const manifest = this.loadManifest(params.batchId)
    if (!manifest) {
      return {
        manifest: null,
        outcome: 'not_run',
        message: 'No matching manifest exists yet for this batch.'
      }
    }

    const offer = params.updatedOffer
    const key = offer.batchOfferKey
    const nowIso = new Date().toISOString()

    if (!params.identityFieldChanged) {
      if (params.priceOrFactChanged && manifest.nonCatalogApprovals?.[key]) {
        delete manifest.nonCatalogApprovals[key]
        manifest.updatedAt = nowIso
        this.saveManifestAtomic(manifest)
      }
      return {
        manifest,
        outcome: 'metadata_only_preserved',
        message: 'Price/metadata edit preserved existing catalog identity.'
      }
    }

    // 1. Invalidate any prior non-catalog approval, consumer image approval, and stale temporary group membership
    if (manifest.nonCatalogApprovals?.[key]) {
      delete manifest.nonCatalogApprovals[key]
    }
    if (manifest.consumerImageApprovals?.[key] && manifest.consumerImageApprovals[key].status !== 'unreviewed') {
      const priorApproval = manifest.consumerImageApprovals[key]
      if (priorApproval.rightsBasis === 'generated_product_crop') {
        delete manifest.consumerImageApprovals[key]
      } else {
        manifest.consumerImageApprovals[key] = {
          ...priorApproval,
          status: 'invalidated_identity_changed',
          sourceType: null,
          approvedLocalPath: null,
          existingCatalogImageUrl: null,
          invalidationReason: 'Product identity fields changed after image approval; re-approval required.',
          updatedAt: nowIso
        }
      }
    }
    const prevProp = manifest.proposals[key]
    const priorTempGroupSnapshot =
      prevProp?.decision === 'temporary' && prevProp?.temporaryId && manifest.temporaryProducts[prevProp.temporaryId]
        ? { ...manifest.temporaryProducts[prevProp.temporaryId] }
        : null
    if (prevProp?.temporaryId && manifest.temporaryProducts[prevProp.temporaryId]) {
      const prevGroup = manifest.temporaryProducts[prevProp.temporaryId]
      prevGroup.sourceOfferKeys = prevGroup.sourceOfferKeys.filter((k) => k !== key)
      prevGroup.operatorDecision = 'proposed'
      prevGroup.updatedAt = nowIso
      if (prevGroup.sourceOfferKeys.length === 0) {
        delete manifest.temporaryProducts[prevProp.temporaryId]
      }
    }

    const dbContext = params.databaseContext || manifest.matchingDatabaseContext || 'PRODUCTION_UI'
    const grouped = this.brandGroupingService.groupOffersByBrand([offer])
    const brandGroup = grouped[0]
    const item = brandGroup?.uniqueIdentities?.[0]

    if (!item) {
      manifest.proposals[key] = {
        batchOfferKey: key,
        sourceOfferId: offer.sourceOfferId,
        sourcePage: offer.sourcePage,
        leafletId: offer.leafletId,
        supermarketName: offer.supermarketName,
        decision: 'unresolved',
        matchedProductId: null,
        matchedProduct: null,
        temporaryId: null,
        confidence: 'low',
        matchMethod: 'deterministic',
        validationIssues: [
          {
            severity: 'warning',
            code: 'REMATCH_IDENTITY_MISSING',
            message: 'Edited offer could not form a normalized product identity; review required.'
          }
        ],
        operatorDecision: 'proposed',
        updatedAt: nowIso
      }
      this.recomputeProposalDecisionTotals(manifest.totals, manifest.proposals, manifest.requests || {})
      manifest.updatedAt = nowIso
      this.saveManifestAtomic(manifest)
      return {
        manifest,
        outcome: 'needs_review',
        message: 'Prior approval cleared; identity could not be normalized cleanly (Needs Review).'
      }
    }

    const sufficiency = evaluateIdentitySufficiency(
      item.normalizedAttrs,
      offer,
      item.normalizedAttrs.evidenceAnnotation
    )

    if (!sufficiency.isSufficient) {
      manifest.proposals[key] = {
        batchOfferKey: key,
        sourceOfferId: offer.sourceOfferId,
        sourcePage: offer.sourcePage,
        leafletId: offer.leafletId,
        supermarketName: offer.supermarketName,
        decision: 'unresolved',
        matchedProductId: null,
        matchedProduct: null,
        temporaryId: null,
        confidence: 'low',
        matchMethod: 'deterministic',
        validationIssues: sufficiency.reasons.map((msg, idx) => {
          const code = sufficiency.codes[idx] || 'INSUFFICIENT_IDENTITY'
          const isInfoBrandNotice =
            (code === 'UNKNOWN_BRAND' || code === 'UNBRANDED_COMMODITY') &&
            !item.normalizedAttrs.hasBrandConflict &&
            !sufficiency.codes.includes('CONFLICTING_BRAND_EVIDENCE')
          return {
            severity: (isInfoBrandNotice ? 'info' : 'warning') as 'info' | 'warning',
            code,
            message: msg
          }
        }),
        evidenceAnnotation: item.normalizedAttrs.evidenceAnnotation || null,
        operatorDecision: 'proposed',
        updatedAt: nowIso
      }
      this.recomputeProposalDecisionTotals(manifest.totals, manifest.proposals, manifest.requests || {})
      manifest.updatedAt = nowIso
      this.saveManifestAtomic(manifest)
      return {
        manifest,
        outcome: 'needs_review',
        message: 'Prior match invalidated; edited attributes remain ambiguous or insufficient (Needs Review).'
      }
    }

    // Gather known candidates from manifest cache + optional read-only Supabase lookup
    const candidatePoolMap = new Map<string, CompactCatalogCandidate>()
    for (const p of Object.values(manifest.proposals || {})) {
      if (p.matchedProduct?.id) {
        candidatePoolMap.set(String(p.matchedProduct.id), p.matchedProduct)
      }
    }
    let dbLookedUpEmpty = false
    if (params.supabase) {
      try {
        const res = await this.brandGroupingService.retrieveBrandCandidates(params.supabase, brandGroup, 50)
        for (const c of res.candidates) {
          candidatePoolMap.set(String(c.id), c)
        }
        if (res.candidates.length === 0) {
          dbLookedUpEmpty = true
        }
      } catch {
        // Offline / DB error falls back cleanly to local staged candidates + deterministic checks
      }
    }
    const candidatePool = Array.from(candidatePoolMap.values())

    const isExplicitAssortedRematch =
      offer.assortment_status === 'unsplit_assortment' ||
      offer.assortment_status === 'assorted' ||
      /assorted|متنوع/i.test(`${offer.titleEn} ${offer.titleAr}`)

    // 2. Persistent cache check (never link assortment offers to a single catalog SKU)
    const activeCacheService = dbContext === 'DEVELOPMENT_TEST' ? this.devCacheService : this.cacheService
    const cachedMatch = isExplicitAssortedRematch ? null : activeCacheService.lookupVerifiedMatch(item.normalizedAttrs)
    if (cachedMatch) {
      const matchedCand = candidatePoolMap.get(cachedMatch.approvedProductId) || null
      const packOk = matchedCand
        ? arePackConfigsStrictlyCompatible({
            sizeValue1: item.normalizedAttrs.eachSizeValue,
            sizeUnit1: item.normalizedAttrs.eachSizeUnit,
            packCount1: item.normalizedAttrs.manufacturerPackCount ?? item.normalizedAttrs.innerPackCount ?? 1,
            sizeValue2: matchedCand.sizeValue,
            sizeUnit2: matchedCand.sizeUnit,
            packCount2: matchedCand.packCount
          }).isCompatible
        : true
      if (packOk) {
        manifest.proposals[key] = {
          batchOfferKey: key,
          sourceOfferId: offer.sourceOfferId,
          sourcePage: offer.sourcePage,
          leafletId: offer.leafletId,
          supermarketName: offer.supermarketName,
          decision: 'existing',
          matchedProductId: cachedMatch.approvedProductId,
          matchedProduct: matchedCand,
          matchedDatabaseContext: dbContext,
          temporaryId: null,
          confidence: 'high',
          matchMethod: 'persistent_cache',
          validationIssues: [],
          operatorDecision: 'proposed',
          updatedAt: nowIso
        }
        this.recomputeProposalDecisionTotals(manifest.totals, manifest.proposals, manifest.requests || {})
        manifest.updatedAt = nowIso
        this.saveManifestAtomic(manifest)
        return {
          manifest,
          outcome: 'reconciled_existing',
          message: `Re-matched cleanly via verified cache to Catalog #${cachedMatch.approvedProductId} (awaiting fresh operator approval).`
        }
      }
    }

    // 3. Deterministic exact match against known catalog candidates (skipped for assortment offers)
    const detMatch = isExplicitAssortedRematch
      ? null
      : this.findDeterministicCatalogCandidate(item.normalizedAttrs, candidatePool)
    if (detMatch) {
      manifest.proposals[key] = {
        batchOfferKey: key,
        sourceOfferId: offer.sourceOfferId,
        sourcePage: offer.sourcePage,
        leafletId: offer.leafletId,
        supermarketName: offer.supermarketName,
        decision: 'existing',
        matchedProductId: detMatch.id,
        matchedProduct: detMatch,
        matchedDatabaseContext: dbContext,
        temporaryId: null,
        confidence: 'high',
        matchMethod: 'deterministic',
        validationIssues: [],
        operatorDecision: 'proposed',
        updatedAt: nowIso
      }
      this.recomputeProposalDecisionTotals(manifest.totals, manifest.proposals, manifest.requests || {})
      manifest.updatedAt = nowIso
      this.saveManifestAtomic(manifest)
      return {
        manifest,
        outcome: 'reconciled_existing',
        message: `Re-matched deterministically to Catalog #${detMatch.id} (prior approval cleared; confirm updated link).`
      }
    }

    // 4. Temporary product registry reconciliation when absent in catalog or matching another provisional group
    const tempRegistry = new TemporaryProductRegistry(params.batchId, manifest.temporaryProducts)
    let matchedOrAbsenceTemporary = false
    if (dbLookedUpEmpty && params.supabase) {
      const absence = await this.brandGroupingService.verifyAbsenceInBrandCatalog(params.supabase, brandGroup, item)
      matchedOrAbsenceTemporary = absence.isExhaustivelyAbsent
    }
    if (!matchedOrAbsenceTemporary) {
      // Check if an existing provisional group in this batch has equivalent identity
      for (const existingGroup of Object.values(manifest.temporaryProducts || {})) {
        if (tempRegistry.areIdentitiesEquivalent(item.normalizedAttrs, existingGroup)) {
          matchedOrAbsenceTemporary = true
          break
        }
      }
    }
    if (
      !matchedOrAbsenceTemporary &&
      priorTempGroupSnapshot &&
      tempRegistry.areIdentitiesEquivalent(item.normalizedAttrs, priorTempGroupSnapshot)
    ) {
      // Typo/conflict fix on an unambiguous offer whose canonical normalized identity still matches
      // its previously matched/absent provisional group should remain provisional Ready offline.
      matchedOrAbsenceTemporary = true
    }

    const isExplicitAssorted =
      offer.assortment_status === 'unsplit_assortment' ||
      offer.assortment_status === 'assorted' ||
      /assorted|متنوع/i.test(`${offer.titleEn} ${offer.titleAr}`)

    if (!matchedOrAbsenceTemporary && (isExplicitAssorted || sufficiency.isSufficient)) {
      matchedOrAbsenceTemporary = true
    }

    if (matchedOrAbsenceTemporary) {
      const recon = tempRegistry.reconcileTemporaryOffer({
        requestTempRef: `rematch_${offer.sourceOfferId}`,
        requestScopedMap: new Map(),
        attrs: item.normalizedAttrs,
        sourceOffer: offer
      })
      manifest.temporaryProducts = tempRegistry.getGroups()
      if (manifest.temporaryProducts[recon.temporaryId]) {
        manifest.temporaryProducts[recon.temporaryId].operatorDecision = 'proposed'
      }
      manifest.proposals[key] = {
        batchOfferKey: key,
        sourceOfferId: offer.sourceOfferId,
        sourcePage: offer.sourcePage,
        leafletId: offer.leafletId,
        supermarketName: offer.supermarketName,
        decision: 'temporary',
        matchedProductId: null,
        matchedProduct: null,
        temporaryId: recon.temporaryId,
        confidence: 'medium',
        matchMethod: 'deterministic',
        validationIssues: [],
        operatorDecision: 'proposed',
        updatedAt: nowIso
      }
      if (
        offer.productThumbCropPath &&
        manifest.consumerImageApprovals?.[key]?.status !== 'invalidated_identity_changed'
      ) {
        manifest.consumerImageApprovals = manifest.consumerImageApprovals || {}
        manifest.consumerImageApprovals[key] = {
          batchOfferKey: key,
          status: 'approved_generated_crop',
          sourceType: 'product_thumb_crop',
          approvedLocalPath: offer.productThumbCropPath,
          existingCatalogImageUrl: null,
          approvedForProductKey: `temp:${recon.temporaryId}`,
          approvedForProductLabel: offer.titleEn || offer.titleAr || null,
          rightsBasis: 'generated_product_crop',
          verifiedBy: 'system_auto_selected',
          invalidationReason: null,
          updatedAt: nowIso
        }
      }
      this.recomputeProposalDecisionTotals(manifest.totals, manifest.proposals, manifest.requests || {})
      manifest.updatedAt = nowIso
      this.saveManifestAtomic(manifest)
      return {
        manifest,
        outcome: 'reconciled_temporary',
        message: `Reconciled updated identity into provisional product group ${recon.temporaryId} (Ready when valid).`
      }
    }

    // 5. No safe zero-cost deterministic match -> fail closed to unresolved (Needs Review) without spending unauthorized API budget
    manifest.proposals[key] = {
      batchOfferKey: key,
      sourceOfferId: offer.sourceOfferId,
      sourcePage: offer.sourcePage,
      leafletId: offer.leafletId,
      supermarketName: offer.supermarketName,
      decision: 'unresolved',
      matchedProductId: null,
      matchedProduct: null,
      temporaryId: null,
      confidence: 'low',
      matchMethod: 'deterministic',
      validationIssues: [
        {
          severity: 'warning',
          code: 'REMATCH_REQUIRES_REVIEW',
          message:
            'Identity-defining field edited; prior catalog link invalidated and deterministic re-matching requires review or renewed AI authorization.'
        }
      ],
      operatorDecision: 'proposed',
      updatedAt: nowIso
    }
    this.recomputeProposalDecisionTotals(manifest.totals, manifest.proposals, manifest.requests || {})
    manifest.updatedAt = nowIso
    this.saveManifestAtomic(manifest)
    return {
      manifest,
      outcome: 'needs_review',
      message: 'Prior match invalidated after identity edit; marked Needs Review (no unauthorized paid API calls made).'
    }
  }

  /**
   * Explicit zero-cost deterministic-only matching refresh for Step 3.
   * Re-runs local cache, deterministic identity matching, bilingual brand candidate retrieval,
   * and temporary grouping without dispatching any Gemini API requests ($0.0000 API spend).
   */
  public async refreshDeterministicOnly(params: {
    batchId: string
    offers: UnifiedBatchOffer[]
    supabase?: SupabaseClient | null
    databaseContext?: 'PRODUCTION_UI' | 'DEVELOPMENT_TEST'
    dryRun?: boolean
  }): Promise<MatchingRunManifest> {
    const { batchId, offers, supabase, databaseContext, dryRun = false } = params
    const existing = this.loadManifest(batchId)
    const nowIso = new Date().toISOString()

    const tempRegistry = new TemporaryProductRegistry(
      batchId,
      existing?.temporaryProducts
    )
    const proposals: Record<string, MatchingProposal> = existing ? { ...(existing.proposals || {}) } : {}
    const totals: MatchingTotals = existing?.totals
      ? { ...existing.totals }
      : {
          totalExtractedOffers: offers.length,
          uniqueIdentitiesCount: offers.length,
          cacheMatchesCount: 0,
          deterministicMatchesCount: 0,
          geminiEvaluatedCount: 0,
          proposedExistingCount: 0,
          proposedTemporaryCount: 0,
          unresolvedCount: 0,
          validationWarningsCount: 0,
          actualCostUsd: 0,
          estimatedCostUsd: 0,
          geminiRequestsCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          thinkingTokens: 0
        }

    if (existing) {
      this.refreshSavedMatchingState({
        offers,
        proposals,
        tempRegistry,
        consumerImageApprovals: existing.consumerImageApprovals,
        nonCatalogApprovals: existing.nonCatalogApprovals
      })
    }

    const activeCacheService =
      databaseContext === 'DEVELOPMENT_TEST' ? this.devCacheService : this.cacheService
    const groups = this.brandGroupingService.groupOffersByBrand(offers)

    if (supabase) {
      await this.brandGroupingService.prefetchCatalogIndex(supabase, { databaseContext })
    }

    try {
      if (!supabase) {
      // Offline / DB-unavailable deterministic pass: never assume catalog absence without DB lookup,
      // but evaluate verified cache, identity sufficiency, and deterministic proposal reconciliation
      // across all offers so zero-cost recovery covers the entire batch cleanly.
      totals.uniqueIdentitiesCount = groups.reduce((acc, g) => acc + g.uniqueIdentities.length, 0)
      for (const group of groups) {
        for (const item of group.uniqueIdentities) {
          const allProposed = item.memberOffers.every((o) => Boolean(proposals[o.batchOfferKey]))
          if (allProposed) {
            const firstKey = item.memberOffers[0]?.batchOfferKey
            const firstProp = firstKey ? proposals[firstKey] : null
            if (firstProp?.decision !== 'unresolved' || firstProp?.operatorDecision !== 'proposed') {
              continue
            }
          }

          const sufficiency = evaluateIdentitySufficiency(
            item.normalizedAttrs,
            item.memberOffers[0],
            item.normalizedAttrs.evidenceAnnotation
          )
          if (!sufficiency.isSufficient) {
            for (const off of item.memberOffers) {
              if (proposals[off.batchOfferKey]?.operatorDecision && proposals[off.batchOfferKey].operatorDecision !== 'proposed') {
                continue
              }
              proposals[off.batchOfferKey] = {
                batchOfferKey: off.batchOfferKey,
                sourceOfferId: off.sourceOfferId,
                sourcePage: off.sourcePage,
                leafletId: off.leafletId,
                supermarketName: off.supermarketName,
                decision: 'unresolved',
                matchedProductId: null,
                matchedProduct: null,
                temporaryId: null,
                confidence: 'low',
                matchMethod: 'deterministic',
                validationIssues: sufficiency.reasons.map((msg, idx) => ({
                  severity: ((sufficiency.codes[idx] === 'UNKNOWN_BRAND' || sufficiency.codes[idx] === 'UNBRANDED_COMMODITY') &&
                    !item.normalizedAttrs.hasBrandConflict &&
                    !sufficiency.codes.includes('CONFLICTING_BRAND_EVIDENCE')
                    ? 'info'
                    : 'warning') as 'info' | 'warning',
                  code: sufficiency.codes[idx] || 'INSUFFICIENT_IDENTITY',
                  message: msg
                })),
                evidenceAnnotation: item.normalizedAttrs.evidenceAnnotation || null,
                operatorDecision: 'proposed',
                updatedAt: nowIso
              }
            }
            continue
          }

          const cachedMatch = activeCacheService.lookupVerifiedMatch(item.normalizedAttrs)
          if (cachedMatch) {
            totals.cacheMatchesCount += item.memberOffers.length
            for (const off of item.memberOffers) {
              if (proposals[off.batchOfferKey]?.operatorDecision && proposals[off.batchOfferKey].operatorDecision !== 'proposed') {
                continue
              }
              proposals[off.batchOfferKey] = {
                batchOfferKey: off.batchOfferKey,
                sourceOfferId: off.sourceOfferId,
                sourcePage: off.sourcePage,
                leafletId: off.leafletId,
                supermarketName: off.supermarketName,
                decision: 'existing',
                matchedProductId: cachedMatch.approvedProductId,
                matchedProduct: null,
                ...(databaseContext ? { matchedDatabaseContext: databaseContext } : {}),
                temporaryId: null,
                confidence: 'high',
                matchMethod: 'persistent_cache',
                validationIssues: [],
                operatorDecision: 'proposed',
                updatedAt: nowIso
              }
            }
            continue
          }

          for (const off of item.memberOffers) {
            if (!proposals[off.batchOfferKey]) {
              proposals[off.batchOfferKey] = {
                batchOfferKey: off.batchOfferKey,
                sourceOfferId: off.sourceOfferId,
                sourcePage: off.sourcePage,
                leafletId: off.leafletId,
                supermarketName: off.supermarketName,
                decision: 'unresolved',
                matchedProductId: null,
                matchedProduct: null,
                temporaryId: null,
                confidence: 'low',
                matchMethod: 'deterministic',
                validationIssues: [
                  {
                    severity: 'info',
                    code: 'DETERMINISTIC_UNRESOLVED_CANDIDATES_EXIST',
                    message: 'Requires catalog candidate check or AI matching review.'
                  }
                ],
                operatorDecision: 'proposed',
                updatedAt: nowIso
              }
            }
          }
        }
      }
    } else {
      for (const group of groups) {
        const retrieval = await this.brandGroupingService.retrieveBrandCandidates(supabase, group)
        const candidateMap = new Map(retrieval.candidates.map((c) => [String(c.id), c]))
        const unresolvedOrUnapproved = group.uniqueIdentities.filter((item) =>
          item.memberOffers.some((o) => !proposals[o.batchOfferKey] || proposals[o.batchOfferKey].decision === 'unresolved')
        )
        if (unresolvedOrUnapproved.length > 0) {
          const remaining = await this.resolveLocalZeroCostItems({
            group,
            candidates: retrieval.candidates,
            candidateMap,
            items: unresolvedOrUnapproved,
            proposals,
            totals,
            tempRegistry,
            supabase,
            databaseContext
          })
          for (const unresItem of remaining) {
            for (const off of unresItem.memberOffers) {
              if (!proposals[off.batchOfferKey]) {
                proposals[off.batchOfferKey] = {
                  batchOfferKey: off.batchOfferKey,
                  sourceOfferId: off.sourceOfferId,
                  sourcePage: off.sourcePage,
                  leafletId: off.leafletId,
                  supermarketName: off.supermarketName,
                  decision: 'unresolved',
                  matchedProductId: null,
                  matchedProduct: null,
                  temporaryId: null,
                  confidence: 'low',
                  matchMethod: 'deterministic',
                  validationIssues: [
                    {
                      severity: 'info',
                      code: 'DETERMINISTIC_UNRESOLVED_CANDIDATES_EXIST',
                      message: 'Brand has existing catalog candidates requiring manual review or AI matching.'
                    }
                  ],
                  operatorDecision: 'proposed',
                  updatedAt: nowIso
                }
              }
            }
          }
        }
      }
    }

    const tempGroups = tempRegistry.getGroups()
    const offerMapByKey = new Map(offers.map((o) => [o.batchOfferKey, o]))
    for (const grp of Object.values(tempGroups)) {
      if (grp.operatorDecision === 'approved' || grp.operatorDecision === 'rejected') continue
      const memberKeys = Object.entries(proposals)
        .filter(([, p]) => p.decision === 'temporary' && p.temporaryId === grp.temporaryId)
        .map(([k]) => k)
      if (memberKeys.length === 0) continue
      const memberOffers = memberKeys.map((k) => offerMapByKey.get(k)).filter(Boolean) as UnifiedBatchOffer[]
      if (memberOffers.length === 0) continue
      const firstAttrs = this.brandGroupingService.extractNormalizedAttributes(memberOffers[0])
      const allAgreeOnPack = memberOffers.every((mo) => {
        const a = this.brandGroupingService.extractNormalizedAttributes(mo)
        return (
          a.eachSizeValue === firstAttrs.eachSizeValue &&
          a.eachSizeUnit === firstAttrs.eachSizeUnit &&
          a.innerPackCount === firstAttrs.innerPackCount
        )
      })
      if (allAgreeOnPack) {
        grp.eachSizeValue = firstAttrs.eachSizeValue
        grp.eachSizeUnit = firstAttrs.eachSizeUnit
        grp.innerPackCount = firstAttrs.innerPackCount
        if (firstAttrs.saleUnitType) {
          grp.saleUnitType = firstAttrs.saleUnitType
        }
        grp.brandKey = firstAttrs.brandKey
        grp.brandNameEn = firstAttrs.brandNameEn
        grp.brandNameAr = firstAttrs.brandNameAr
      }
    }
    this.applyDeterministicProposalReconciliation({
      proposals,
      temporaryProducts: tempGroups,
      offers,
      nowIso
    })
    this.recomputeProposalDecisionTotals(totals, proposals, existing?.requests || {})

    const detStatus: MatchingRunStatus =
      totals.unresolvedCount > 0 && totals.geminiRequestsCount === 0
        ? 'completed_deterministic_only'
        : existing?.status && existing.status !== 'completed_deterministic_only'
          ? existing.status
          : 'completed'

    const nextManifest: MatchingRunManifest = {
      schemaVersion: '1.0',
      batchId,
      runId: existing?.runId || `det_${Date.now()}`,
      createdAt: existing?.createdAt || nowIso,
      updatedAt: nowIso,
      status: detStatus,
      matchingDatabaseContext: databaseContext || existing?.matchingDatabaseContext || 'PRODUCTION_UI',
      model: existing?.model || 'gemini-4-hydrogen',
      thinkingLevel: existing?.thinkingLevel || 'MEDIUM',
      executionMode: existing?.executionMode || 'flex',
      brandSummaries: existing?.brandSummaries || {},
      totals,
      proposals,
      temporaryProducts: tempGroups,
      requests: existing?.requests || {},
      requestOrder: existing?.requestOrder || [],
      runHistory: existing?.runHistory || [],
      approvedMaxBudgetUsd: existing?.approvedMaxBudgetUsd ?? null,
      stoppedReason: existing?.stoppedReason ?? null,
      error: existing?.error ?? null,
      consumerImageApprovals: existing?.consumerImageApprovals || {},
      nonCatalogApprovals: existing?.nonCatalogApprovals || {}
    }

    if (!dryRun) {
      this.saveManifestAtomic(nextManifest)
    }
    return nextManifest
    } finally {
      this.brandGroupingService.clearPrefetchedCatalogIndex()
    }
  }

  /**
   * Computes conservative zero-spend authorization estimate for any remaining unresolved offers
   * that would require paid Gemini AI review (without dispatching any API calls).
   */
  public estimatePaidMatchingRequirement(params: {
    offers: UnifiedBatchOffer[]
    manifest: MatchingRunManifest | null
    availableMatchingBudgetUsd: number
  }): {
    unresolvedOffersRequiringAiCount: number
    estimatedRequestCount: number
    estimatedCostMinUsd: number
    estimatedCostMaxUsd: number
    availableMatchingBudgetUsd: number
    additionalAuthorizationRequiredMinUsd: number
    additionalAuthorizationRequiredMaxUsd: number
  } {
    const unresolvedOffers = params.offers.filter((offer) => {
      const prop = params.manifest?.proposals?.[offer.batchOfferKey]
      const approval = params.manifest?.nonCatalogApprovals?.[offer.batchOfferKey]
      if (approval?.decision === 'approved') return false
      if (!prop) return true
      return prop.decision === 'unresolved' && prop.operatorDecision === 'proposed'
    })
    if (unresolvedOffers.length === 0) {
      return {
        unresolvedOffersRequiringAiCount: 0,
        estimatedRequestCount: 0,
        estimatedCostMinUsd: 0,
        estimatedCostMaxUsd: 0,
        availableMatchingBudgetUsd: Number(Math.max(0, params.availableMatchingBudgetUsd).toFixed(4)),
        additionalAuthorizationRequiredMinUsd: 0,
        additionalAuthorizationRequiredMaxUsd: 0
      }
    }

    const groups = this.brandGroupingService.groupOffersByBrand(unresolvedOffers)
    let minSum = 0
    let maxSum = 0
    let requestCount = 0
    for (const g of groups) {
      const n = g.uniqueIdentities.length
      if (n === 0) continue
      const chunks = Math.ceil(n / 30)
      for (let c = 0; c < chunks; c++) {
        const chunkItems = Math.min(30, n - c * 30)
        const est = this.estimateSingleRequestCostUsd(chunkItems, 12, 'gemini-4-hydrogen')
        minSum += est.minCostUsd
        maxSum += est.maxCostUsd
        requestCount += 1
      }
    }
    const avail = Math.max(0, params.availableMatchingBudgetUsd)
    return {
      unresolvedOffersRequiringAiCount: unresolvedOffers.length,
      estimatedRequestCount: requestCount,
      estimatedCostMinUsd: Number(minSum.toFixed(4)),
      estimatedCostMaxUsd: Number(maxSum.toFixed(4)),
      availableMatchingBudgetUsd: Number(avail.toFixed(4)),
      additionalAuthorizationRequiredMinUsd: Number(Math.max(0, minSum - avail).toFixed(4)),
      additionalAuthorizationRequiredMaxUsd: Number(Math.max(0, maxSum - avail).toFixed(4))
    }
  }
}
