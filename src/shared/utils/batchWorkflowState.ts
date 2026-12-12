import type { BatchManifest, UnifiedBatchOffer } from '../types/batchExtraction'
import type { MatchingRunManifest } from '../types/catalogMatching'
import type {
  WorExportRecord,
  WorImportRecord,
  WorRecoveryOverlayState,
  WorRecoverySessionState
} from '../types/offerRecoveryV1'
import type { WprResolutionSessionState } from '../types/productResolutionV2'
import type { BatchReviewTriageSummary } from './reviewTriageClassifier'

export type WorkflowWorStageStatus =
  | 'locked_pending_wpr'
  | 'not_required'
  | 'required_ready_for_export'
  | 'exported_awaiting_import'
  | 'completed'

export interface BatchWorkflowState {
  currentAllowedStep: 1 | 2 | 3 | 4
  extraction: {
    isRunning: boolean
    isCancelled: boolean
    hasFailedOrSkippedPages: boolean
    failedPagesCount: number
    unpersistedPagesCount: number
    incompleteLeafletsCount: number
    isComplete: boolean
    hasPersistedWprBatches: boolean
    hasIncompleteExtractionWarning: boolean
    canEnterStep3: boolean
    canExportWpr: boolean
    canExportSupplementalWpr: boolean
    blockingReasons: string[]
  }
  wpr: {
    hasSession: boolean
    activeBatchesCount: number
    validatedBatchesCount: number
    outstandingBatchesCount: number
    outstandingOffersCount: number
    unexportedOffersCount: number
    allBatchesValidated: boolean
    idSetCoverageVerified: boolean
    reconciliationComplete: boolean
    reconciliationFailed: boolean
    isComplete: boolean
    sessionDigest: string | null
    blockingReasons: string[]
  }
  wor: {
    canEvaluateCandidates: boolean
    candidateCount: number | null
    stageStatus: WorkflowWorStageStatus
    statusMessage: string
    activeExport: WorExportRecord | null
    latestAcceptedImport: WorImportRecord | null
    hasStaleExport: boolean
    blockingReasons: string[]
  }
  publication: {
    canEnterStep4: boolean
    canPublish: boolean
    blockingReasons: string[]
  }
}

function getLeafletTargetPageCount(leaflet: BatchManifest['leaflets'][number]): number {
  if (Array.isArray(leaflet.pagesToProcess) && leaflet.pagesToProcess.length > 0) {
    return leaflet.pagesToProcess.length
  }
  return Number(leaflet.pageCount || 0)
}

export function computeWprSessionDigest(params: {
  wprSession: WprResolutionSessionState | null | undefined
  matchingManifest?: MatchingRunManifest | null
}): string | null {
  const { wprSession } = params
  if (!wprSession) return null
  const activeBatches = (wprSession.batches || [])
    .filter((b) => b.status !== 'superseded')
    .map((b) => ({
      id: b.resBatchId,
      v: b.batchVersion,
      s: b.status,
      inSha: b.inputArchiveSha256,
      resSha: b.importedResultSha256 || null
    }))
    .sort((a, b) => a.id.localeCompare(b.id))

  return JSON.stringify({
    sid: wprSession.extractionSessionId,
    rg: wprSession.resetGeneration ?? null,
    eid: wprSession.catalogEpochId ?? null,
    recAt: wprSession.reconciliation?.reconciledAt ?? null,
    recCnt: wprSession.reconciliation?.totalReconciledOffers ?? null,
    batches: activeBatches
  })
}

export function countUnexportedWprOffers(params: {
  currentOffers?: UnifiedBatchOffer[] | null
  wprSession?: WprResolutionSessionState | null
}): number {
  const { currentOffers, wprSession } = params
  if (!Array.isArray(currentOffers) || currentOffers.length === 0 || !wprSession) return 0
  const activeBatches = (wprSession.batches || []).filter((b) => b.status !== 'superseded')
  if (activeBatches.length === 0) return 0
  const coveredKeys = new Set<string>()
  for (const b of activeBatches) {
    for (const key of Object.keys(b.uniqueIdByOfferKey || {})) {
      coveredKeys.add(key)
    }
    for (const key of Object.values(b.offerKeyByUniqueId || {})) {
      if (key) coveredKeys.add(key)
    }
  }
  const excludedKeys = new Set<string>(
    (wprSession.excludedOffers || []).map((e) => e.batchOfferKey)
  )
  let unexportedCount = 0
  for (const off of currentOffers) {
    if (!off || !off.batchOfferKey) continue
    if (coveredKeys.has(off.batchOfferKey) || excludedKeys.has(off.batchOfferKey)) continue
    if (off.publicationState?.state === 'published') continue
    if (!off.titleAr && !off.titleEn) continue
    const cropPath = off.offerCardCropPath || (off as any).croppedEvidenceLocalPath || null
    if (!cropPath) continue
    unexportedCount++
  }
  return unexportedCount
}

export function computeBatchWorkflowState(params: {
  batchManifest?: BatchManifest | null
  wprSession?: WprResolutionSessionState | null
  worSession?: WorRecoverySessionState | null
  worOverlay?: WorRecoveryOverlayState | null
  matchingManifest?: MatchingRunManifest | null
  triageSummary?: BatchReviewTriageSummary | null
  currentOffers?: UnifiedBatchOffer[] | null
  hasLegacyManifest?: boolean
}): BatchWorkflowState {
  const {
    batchManifest = null,
    wprSession = null,
    worSession = null,
    worOverlay = null,
    matchingManifest = null,
    triageSummary = null,
    currentOffers = null
  } = params

  // -------------------------------------------------------------------------
  // 1. Extraction Gate (Steps 2 -> 3 & WPR Export)
  // -------------------------------------------------------------------------
  const stages = batchManifest?.processingStages
  const statusStr = batchManifest ? String(batchManifest.status) : ''
  const isRunning = Boolean(
    batchManifest &&
      (statusStr === 'extracting' ||
        statusStr === 'validating' ||
        statusStr === 'queued' ||
        statusStr === 'processing' ||
        stages?.extraction === 'running' ||
        stages?.metadata === 'running' ||
        stages?.crops === 'running')
  )
  const isCancelled = batchManifest?.status === 'cancelled'
  const activeLeaflets = (batchManifest?.leaflets || []).filter(
    (l) => l.transferStatus !== 'transferred'
  )

  let failedPagesCount = 0
  let unpersistedPagesCount = 0
  let incompleteLeafletsCount = 0
  for (const leaflet of activeLeaflets) {
    const failedArr = Array.isArray(leaflet.failedPageNumbers) ? leaflet.failedPageNumbers : []
    const skippedArr = Array.isArray((leaflet as any).skippedPages)
      ? (leaflet as any).skippedPages
      : Array.isArray((leaflet as any).skippedPageNumbers)
        ? (leaflet as any).skippedPageNumbers
        : []
    const unpersistedArr = Array.isArray((leaflet as any).unpersistedPageNumbers)
      ? (leaflet as any).unpersistedPageNumbers
      : []
    const leafletFailedCount = failedArr.length + skippedArr.length
    failedPagesCount += leafletFailedCount
    unpersistedPagesCount += unpersistedArr.length

    const targetPages = getLeafletTargetPageCount(leaflet)
    const processed = Number(leaflet.pagesProcessed || 0)
    const leafletIncomplete =
      leaflet.status !== 'completed' ||
      (leaflet.extractionStatus !== undefined && leaflet.extractionStatus !== 'completed') ||
      leafletFailedCount > 0 ||
      unpersistedArr.length > 0 ||
      targetPages <= 0 ||
      processed < targetPages

    if (leafletIncomplete) {
      incompleteLeafletsCount++
    }
  }

  const isExtractionComplete = Boolean(
    batchManifest &&
      !isRunning &&
      !isCancelled &&
      batchManifest.status === 'completed' &&
      activeLeaflets.length > 0 &&
      incompleteLeafletsCount === 0 &&
      failedPagesCount === 0 &&
      unpersistedPagesCount === 0
  )

  const activeWprBatches = (wprSession?.batches || []).filter((b) => b.status !== 'superseded')
  const hasPersistedWprBatches = activeWprBatches.length > 0

  const extractionBlockingReasons: string[] = []
  if (!batchManifest) {
    extractionBlockingReasons.push('EXTRACTION_MANIFEST_MISSING')
  } else if (isRunning) {
    extractionBlockingReasons.push('EXTRACTION_STILL_RUNNING')
  } else if (isCancelled) {
    extractionBlockingReasons.push('EXTRACTION_CANCELLED')
  } else if (!isExtractionComplete) {
    if (failedPagesCount > 0) {
      extractionBlockingReasons.push(`EXTRACTION_FAILED_PAGES:${failedPagesCount}`)
    }
    if (unpersistedPagesCount > 0) {
      extractionBlockingReasons.push(`EXTRACTION_UNPERSISTED_PAGES:${unpersistedPagesCount}`)
    }
    if (incompleteLeafletsCount > 0) {
      extractionBlockingReasons.push(`EXTRACTION_INCOMPLETE_LEAFLETS:${incompleteLeafletsCount}`)
    }
    if (extractionBlockingReasons.length === 0) {
      extractionBlockingReasons.push(`EXTRACTION_STATUS_${String(batchManifest.status).toUpperCase()}`)
    }
  }

  // Preserved incomplete batches with prior WPR exports remain inspectable in Step 3
  // with an explicit Incomplete Extraction warning, while downstream WPR export, WOR package
  // generation, and Step 4 publication remain strictly locked until extraction completes.
  const canEnterStep3 = Boolean(
    batchManifest && !isRunning && (isExtractionComplete || (hasPersistedWprBatches && !isCancelled))
  )
  const unexportedOffersCount = countUnexportedWprOffers({ currentOffers, wprSession })
  const canExportWpr = Boolean(batchManifest && !isRunning && isExtractionComplete && !hasPersistedWprBatches)
  const canExportSupplementalWpr = Boolean(
    batchManifest && !isRunning && isExtractionComplete && hasPersistedWprBatches && unexportedOffersCount > 0
  )
  const hasIncompleteExtractionWarning = Boolean(
    batchManifest && !isRunning && !isExtractionComplete && hasPersistedWprBatches
  )

  // -------------------------------------------------------------------------
  // 2. WPR v2.0 Gate
  // -------------------------------------------------------------------------
  const hasSession = Boolean(wprSession)
  const validatedBatchesCount = activeWprBatches.filter(
    (b) => b.status === 'imported' || b.status === 'reconciled'
  ).length
  const allBatchesValidated = Boolean(
    wprSession &&
      activeWprBatches.length > 0 &&
      validatedBatchesCount === activeWprBatches.length &&
      wprSession.completenessGate?.allBatchesValidated === true
  )
  const idSetCoverageVerified = Boolean(wprSession?.completenessGate?.idSetCoverageVerified === true)
  const outstandingBatchesCount = wprSession
    ? Number(
        wprSession.completenessGate?.outstandingBatchesCount ??
          Math.max(0, activeWprBatches.length - validatedBatchesCount)
      )
    : 0
  const outstandingOffersCount = wprSession
    ? Number(wprSession.completenessGate?.outstandingOffersCount ?? 0)
    : 0
  const matchingReconciledOk = !matchingManifest || (matchingManifest.status === 'completed' && !matchingManifest.error)
  const reconciliationComplete = Boolean(
    wprSession &&
      wprSession.completenessGate?.reconciliationComplete === true &&
      wprSession.reconciliation != null &&
      matchingReconciledOk
  )
  const reconciliationFailed = Boolean(
    (matchingManifest && matchingManifest.status === 'failed') ||
      (allBatchesValidated && !reconciliationComplete && Boolean(matchingManifest?.error))
  )

  const wprBlockingReasons: string[] = []
  if (!wprSession) {
    wprBlockingReasons.push('WPR_SESSION_NOT_STARTED')
  } else {
    if (wprSession.staleEpochReason) {
      wprBlockingReasons.push(`WPR_STALE_EPOCH:${wprSession.staleEpochReason}`)
    }
    if (activeWprBatches.length === 0) {
      wprBlockingReasons.push('WPR_NO_ACTIVE_BATCHES')
    }
    if (!allBatchesValidated || outstandingBatchesCount > 0) {
      wprBlockingReasons.push(`OUTSTANDING_WPR_BATCHES:${outstandingBatchesCount}_OF_${activeWprBatches.length}`)
    }
    if (outstandingOffersCount > 0) {
      wprBlockingReasons.push(`OUTSTANDING_WPR_OFFERS:${outstandingOffersCount}`)
    }
    if (!idSetCoverageVerified) {
      wprBlockingReasons.push('WPR_ID_SET_COVERAGE_UNVERIFIED')
    }
    if (reconciliationFailed) {
      wprBlockingReasons.push('WPR_RECONCILIATION_FAILED')
    } else if (!reconciliationComplete) {
      wprBlockingReasons.push('WPR_RECONCILIATION_INCOMPLETE')
    }
    if (unexportedOffersCount > 0) {
      wprBlockingReasons.push(`WPR_SUPPLEMENTAL_EXPORT_REQUIRED:${unexportedOffersCount}`)
    }
  }

  const isWprComplete = Boolean(
    hasSession &&
      !wprSession?.staleEpochReason &&
      allBatchesValidated &&
      idSetCoverageVerified &&
      outstandingBatchesCount === 0 &&
      outstandingOffersCount === 0 &&
      unexportedOffersCount === 0 &&
      reconciliationComplete &&
      wprBlockingReasons.length === 0
  )

  const wprSessionDigest = computeWprSessionDigest({ wprSession, matchingManifest })

  // -------------------------------------------------------------------------
  // 3. WOR Stage Gate (NEVER calculate/surface candidates or ZIP before extraction & WPR complete)
  // -------------------------------------------------------------------------
  const canEvaluateCandidates = Boolean((!batchManifest || isExtractionComplete) && isWprComplete)
  const rawActiveExport =
    worSession?.exports?.find((e) => e.recoveryId === worSession.activeRecoveryId && e.status !== 'superseded') ||
    [...(worSession?.exports || [])].reverse().find((e) => e.status !== 'superseded') ||
    null

  let hasStaleExport = false
  let activeExport: WorExportRecord | null = null
  if (rawActiveExport) {
    const expWprDigest = (rawActiveExport as any).wprSessionDigest ?? null
    const exportPreWpr = !isWprComplete || (wprSessionDigest != null && expWprDigest != null && expWprDigest !== wprSessionDigest) || (wprSessionDigest != null && expWprDigest == null && Boolean(rawActiveExport.protocolVersion === '1.1'))
    if (exportPreWpr) {
      hasStaleExport = true
    } else {
      activeExport = rawActiveExport
    }
  }

  const latestAcceptedImport: WorImportRecord | null = activeExport
    ? [...(worSession?.imports || [])]
        .reverse()
        .find((im) => im.outcome === 'accepted' && im.recoveryId === activeExport!.recoveryId) ?? null
    : null

  const candidateCount = canEvaluateCandidates && triageSummary ? triageSummary.recoveryPendingCount : null

  let stageStatus: WorkflowWorStageStatus = 'locked_pending_wpr'
  const worBlockingReasons: string[] = []

  if (!canEvaluateCandidates) {
    stageStatus = 'locked_pending_wpr'
    if (batchManifest && !isExtractionComplete) {
      worBlockingReasons.push('EXTRACTION_INCOMPLETE_MUST_RECOVER_FAILED_PAGES')
    } else {
      worBlockingReasons.push('WOR_LOCKED_UNTIL_WPR_COMPLETE')
    }
  } else if (candidateCount === 0 && !latestAcceptedImport && !worOverlay?.activeRecoveryId) {
    stageStatus = 'not_required'
  } else if (candidateCount === 0 && (latestAcceptedImport || worOverlay?.activeRecoveryId)) {
    stageStatus = 'completed'
  } else if (activeExport && !latestAcceptedImport) {
    stageStatus = 'exported_awaiting_import'
    worBlockingReasons.push(`WOR_IMPORT_PENDING:${candidateCount ?? activeExport.candidateCount}`)
  } else {
    stageStatus = 'required_ready_for_export'
    worBlockingReasons.push(`WOR_RECOVERY_REQUIRED:${candidateCount ?? 0}`)
  }

  const statusMessage =
    stageStatus === 'locked_pending_wpr'
      ? batchManifest && !isExtractionComplete
        ? 'Available after failed extraction pages are recovered and product resolution is complete.'
        : 'Available after product resolution is complete.'
      : stageStatus === 'not_required'
        ? 'WOR automatically skipped — zero remaining recovery candidates after product resolution.'
        : stageStatus === 'completed'
          ? 'WOR recovery complete and validated.'
          : stageStatus === 'exported_awaiting_import'
            ? `WOR package exported (${activeExport?.recoveryId}); awaiting recovery JSON import.`
            : `${candidateCount ?? 0} recovery candidate(s) identified after product resolution; export WOR Input ZIP to resolve.`

  // -------------------------------------------------------------------------
  // 4. Publication Gate (Step 4) — requires COMPLETE extraction + COMPLETE WPR + WOR done
  // -------------------------------------------------------------------------
  const pubBlockingReasons: string[] = []
  if (batchManifest && !isExtractionComplete) {
    pubBlockingReasons.push(...extractionBlockingReasons)
  }
  if (!isWprComplete) {
    pubBlockingReasons.push(...wprBlockingReasons)
  }
  if (canEvaluateCandidates && stageStatus !== 'not_required' && stageStatus !== 'completed') {
    pubBlockingReasons.push(...worBlockingReasons)
  }

  const canEnterStep4 = Boolean(
    (!batchManifest || isExtractionComplete) &&
      canEnterStep3 &&
      isWprComplete &&
      canEvaluateCandidates &&
      (stageStatus === 'not_required' || stageStatus === 'completed')
  )
  const canPublish = canEnterStep4 && Boolean((triageSummary?.readyCount ?? 0) > 0)

  const currentAllowedStep: 1 | 2 | 3 | 4 = canEnterStep4 ? 4 : canEnterStep3 ? 3 : batchManifest ? 2 : 1

  return {
    currentAllowedStep,
    extraction: {
      isRunning,
      isCancelled,
      hasFailedOrSkippedPages: failedPagesCount > 0,
      failedPagesCount,
      unpersistedPagesCount,
      incompleteLeafletsCount,
      isComplete: isExtractionComplete,
      hasPersistedWprBatches,
      hasIncompleteExtractionWarning,
      canEnterStep3,
      canExportWpr,
      canExportSupplementalWpr,
      blockingReasons: extractionBlockingReasons
    },
    wpr: {
      hasSession,
      activeBatchesCount: activeWprBatches.length,
      validatedBatchesCount,
      outstandingBatchesCount,
      outstandingOffersCount,
      unexportedOffersCount,
      allBatchesValidated,
      idSetCoverageVerified,
      reconciliationComplete,
      reconciliationFailed,
      isComplete: isWprComplete,
      sessionDigest: wprSessionDigest,
      blockingReasons: wprBlockingReasons
    },
    wor: {
      canEvaluateCandidates,
      candidateCount,
      stageStatus,
      statusMessage,
      activeExport,
      latestAcceptedImport,
      hasStaleExport,
      blockingReasons: worBlockingReasons
    },
    publication: {
      canEnterStep4,
      canPublish,
      blockingReasons: pubBlockingReasons
    }
  }
}
