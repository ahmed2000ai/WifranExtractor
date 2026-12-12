import React, { useState, useEffect, useMemo, useRef } from 'react'
import { useEscapeToClose } from '../../hooks/useEscapeToClose'
import type {
  MatchingRunManifest,
  PublicationPerformanceSummary
} from '../../../../shared/types/catalogMatching'
import { assessOfferPublicationOutcome } from '../../../../shared/utils/nonCatalogPublicationPolicy'
import {
  classifyOfferReviewTriage,
  isOfferMetadataAccepted,
  summarizeBatchReviewTriage
} from '../../../../shared/utils/reviewTriageClassifier'
import {
  buildCrossRetailerGroups,
  type CrossRetailerProductGroup
} from '../../../../shared/utils/crossRetailerGrouping'
import type { BatchManifest, UnifiedBatchOffer } from '../../../../shared/types/batchExtraction'
import type { BatchExtractionCostSummary } from '../../../../shared/types/costAccounting'
import type { WorRecoveryOverlayState, WorRecoverySessionState } from '../../../../shared/types/offerRecoveryV1'
import type { WprResolutionSessionState } from '../../../../shared/types/productResolutionV2'
import { computeBatchWorkflowState } from '../../../../shared/utils/batchWorkflowState'
import { BatchWorkflowStepper } from './BatchWorkflowStepper'
import { AuthoritativeBatchSummary } from './AuthoritativeBatchSummary'
import { ExtractionCostSummaryCard } from './ExtractionCostSummaryCard'
import { LiveActivityTraceDrawer } from './LiveActivityTraceDrawer'

export interface Step3PublishAuthorizationSignal {
  nonce: number
  targetContext: 'PRODUCTION_UI' | 'DEVELOPMENT_TEST'
  authorizedReadyOfferKeys: string[]
}

const SAFE_WPR_UPDATE_FIELDS = new Set([
  'catalog_match_status',
  'product_id',
  'approved_taxonomy_id',
  'association_quality',
  'resolution_scope',
  'resolution_coverage',
  'exact_identity_candidate',
  'resolution_batch_id',
  'source_identity_correction',
  'category_id'
])

export function isSafeWprIdentityOnlyUpdate(entry: any): boolean {
  if (!entry || entry.classification !== 'update_candidate') return false
  if (entry.isPotentialCrossProductCollision || entry.isAmbiguousIdentity) return false
  const diffs: Array<{ field?: string; before?: unknown; after?: unknown }> = Array.isArray(entry.fieldDiffs)
    ? entry.fieldDiffs
    : []
  if (diffs.length === 0) return false
  const hasUnitPriceField = diffs.some((d) => d.field === 'unit_price' || d.field === 'unit_price_unit')
  if (hasUnitPriceField) {
    const unitPriceVal = diffs.find((d) => d.field === 'unit_price')
    const unitPriceUnit = diffs.find((d) => d.field === 'unit_price_unit')
    const unitPriceBackfillValid =
      (!unitPriceVal ||
        ((unitPriceVal.before === null || unitPriceVal.before === undefined) &&
          typeof unitPriceVal.after === 'number' &&
          Number.isFinite(unitPriceVal.after) &&
          unitPriceVal.after > 0)) &&
      (!unitPriceUnit ||
        ((unitPriceUnit.before === null || unitPriceUnit.before === undefined) &&
          typeof unitPriceUnit.after === 'string' &&
          unitPriceUnit.after.trim().length > 0))
    if (!unitPriceBackfillValid) return false
  }
  return diffs.every((d) =>
    Boolean(d.field && (SAFE_WPR_UPDATE_FIELDS.has(d.field) || d.field === 'unit_price' || d.field === 'unit_price_unit'))
  )
}

export function formatWprDiffFieldLabel(field?: string | null): string {
  switch (field) {
    case 'unit_price':
      return 'Unit Price (commercial change)'
    case 'unit_price_unit':
      return 'Unit Price Basis Unit'
    case 'promo_price':
    case 'promoPrice':
      return 'Promotional Price'
    case 'original_price':
    case 'originalPrice':
      return 'Original Price'
    case 'catalog_match_status':
      return 'Catalog Identity Status'
    case 'product_id':
      return 'Linked Catalog Product'
    case 'approved_taxonomy_id':
    case 'category_id':
      return 'Taxonomy Category'
    case 'association_quality':
      return 'Association Confidence Quality'
    case 'resolution_scope':
      return 'Resolution Scope'
    case 'resolution_coverage':
      return 'Resolution Coverage'
    case 'exact_identity_candidate':
      return 'Exact Product Comparison Flag'
    case 'resolution_batch_id':
      return 'Resolution Batch Reference'
    case 'source_identity_correction':
      return 'Source Identity Correction'
    default:
      return field || 'Field update'
  }
}

interface ProductMatchingReviewProps {
  batchId: string
  offers: UnifiedBatchOffer[]
  costSummary?: BatchExtractionCostSummary | null
  onBack: () => void
  onBatchUpdated?: () => Promise<void> | void
  autoPublishAuthorization?: Step3PublishAuthorizationSignal | null
  onAutoPublishConsumed?: () => void
}

export const ProductMatchingReview: React.FC<ProductMatchingReviewProps> = ({
  batchId,
  offers,
  costSummary: propCostSummary,
  onBack,
  onBatchUpdated,
  autoPublishAuthorization = null,
  onAutoPublishConsumed
}) => {
  const [manifest, setManifest] = useState<MatchingRunManifest | null>(null)
  const [batchManifest, setBatchManifest] = useState<BatchManifest | null>(null)
  const [wprSession, setWprSession] = useState<WprResolutionSessionState | null>(null)
  const [worSession, setWorSession] = useState<WorRecoverySessionState | null>(null)
  const [worOverlay, setWorOverlay] = useState<WorRecoveryOverlayState | null>(null)
  const [batchCostSummary, setBatchCostSummary] = useState<BatchExtractionCostSummary | null>(
    propCostSummary ?? null
  )
  const [batchStatus, setBatchStatus] = useState<string | undefined>(undefined)
  const [isLoading, setIsLoading] = useState<boolean>(true)
  const [activeTab, setActiveTab] = useState<'existing' | 'temporary' | 'unresolved'>('existing')
  const [viewMode, setViewMode] = useState<'grouped' | 'offers'>('grouped')
  const [inspectCropOffer, setInspectCropOffer] = useState<{
    title: string
    retailer: string
    sourcePage: number
    sourceOfferId: string
    offerCardCropPath: string | null
    productThumbCropPath: string | null
    originalPageImagePath: string | null
  } | null>(null)
  useEscapeToClose(Boolean(inspectCropOffer), () => setInspectCropOffer(null))
  const [error, setError] = useState<string | null>(null)
  const [publishStatus, setPublishStatus] = useState<string | null>(null)
  const [publishTarget, setPublishTarget] = useState<'PRODUCTION_UI' | 'DEVELOPMENT_TEST'>('PRODUCTION_UI')
  const [allowExpiredForDevTest, setAllowExpiredForDevTest] = useState<boolean>(false)
  const [preflightResult, setPreflightResult] = useState<any | null>(null)
  const [isPreflightingPublish, setIsPreflightingPublish] = useState<boolean>(false)
  const [isPublishing, setIsPublishing] = useState<boolean>(false)
  const [pubProgressState, setPubProgressState] = useState<{
    stage: string
    statusText: string
    percent: number
    completedCount?: number
    totalCount?: number
    elapsedMs?: number
    stageElapsedMs?: number
    currentItemLabel?: string | null
    currentPageNumber?: number | null
    backendConfirmedAt?: string | null
    outcomeClassification?: string | null
    cleanupStatus?: string | null
  } | null>(null)
  const [publishElapsedSec, setPublishElapsedSec] = useState<number>(0)
  const [stageElapsedSec, setStageElapsedSec] = useState<number>(0)
  const [showLiveTraceDrawer, setShowLiveTraceDrawer] = useState<boolean>(false)
  const [preflightProgressStep, setPreflightProgressStep] = useState<string | null>(null)
  const [deselectedReadyOfferKeys, setDeselectedReadyOfferKeys] = useState<Record<string, boolean>>({})
  const [showReadySubsetSelector, setShowReadySubsetSelector] = useState<boolean>(false)
  const [approvedUpdateSourceIds, setApprovedUpdateSourceIds] = useState<Record<string, boolean>>({})
  const [overrideConflictSourceIds, setOverrideConflictSourceIds] = useState<Record<string, boolean>>({})
  const [readyAuthSnapshot, setReadyAuthSnapshot] = useState<{
    batchId: string
    targetContext: 'PRODUCTION_UI' | 'DEVELOPMENT_TEST'
    targetProjectRef: string
    confirmationToken: string | null
    scopeDigest: string | null
    selectedOfferKeys: string[]
    selectedOffersCount: number
    preflight: any
    scopeFingerprint: string
  } | null>(null)
  const [pendingPublishConfirmation, setPendingPublishConfirmation] = useState<{
    batchId: string
    targetContext: 'PRODUCTION_UI' | 'DEVELOPMENT_TEST'
    targetProjectRef: string
    confirmationToken: string | null
    scopeDigest: string | null
    selectedOfferKeys: string[]
    selectedOffersCount: number
    preflight: any
    scopeFingerprint: string
  } | null>(null)
  const [publicationOutcome, setPublicationOutcome] = useState<{
    status: 'committed' | 'noop' | 'partial_or_conflicted' | 'failed' | 'unknown_outcome'
    transactionOutcome?: 'confirmed_commit' | 'confirmed_rollback' | 'unknown_outcome' | 'confirmed_not_started'
    cleanupStatus?: string | null
    unresolvedCleanupObligations?: Array<{ bucket: string; objectPaths: string[]; error: string }>
    reconciledAfterLostAck?: boolean
    targetContext: 'PRODUCTION_UI' | 'DEVELOPMENT_TEST'
    targetProjectRef?: string | null
    publishOperationId?: string | null
    offersInserted: number
    offersUpdated: number
    offersSkipped: number
    productsCreated: number
    existingProductLinksReused: number
    nonCatalogPublished: number
    deferredOffersRetained: number
    failedOrConflictedCount: number
    errors?: string[]
    performanceSummary?: PublicationPerformanceSummary | null
  } | null>(null)
  const publishInFlightRef = useRef<boolean>(false)
  const totalRunStartedAtRef = useRef<number | null>(null)
  const stageStartedAtRef = useRef<number | null>(null)
  const currentStageRef = useRef<string | null>(null)
  const consumedAutoPublishNonceRef = useRef<number | null>(null)

  const refreshStatusAndSummaries = async () => {
    const [currentManifest, currentBatchSummary] = await Promise.all([
      window.wifranExtractor.matching.getStatus(batchId),
      window.wifranExtractor.batch?.getSummary?.(batchId).catch(() => null) ?? Promise.resolve(null)
    ])
    setManifest(currentManifest)
    if (currentBatchSummary) {
      if (currentBatchSummary.costSummary) setBatchCostSummary(currentBatchSummary.costSummary)
      setBatchStatus(currentBatchSummary.status)
    }
  }

  // Strictly read-only initialization: zero paid Gemini API dispatches from Step 4.
  useEffect(() => {
    const isWorking = isPreflightingPublish || isPublishing
    if (!isWorking) {
      totalRunStartedAtRef.current = null
      stageStartedAtRef.current = null
      return
    }
    if (!totalRunStartedAtRef.current) {
      totalRunStartedAtRef.current = Date.now()
      setPublishElapsedSec(0)
    }
    if (!stageStartedAtRef.current) {
      stageStartedAtRef.current = Date.now()
      setStageElapsedSec(0)
    }
    const timer = setInterval(() => {
      const now = Date.now()
      if (totalRunStartedAtRef.current) {
        setPublishElapsedSec(Math.floor((now - totalRunStartedAtRef.current) / 1000))
      }
      if (stageStartedAtRef.current) {
        setStageElapsedSec(Math.floor((now - stageStartedAtRef.current) / 1000))
      }
    }, 1000)
    return () => clearInterval(timer)
  }, [isPreflightingPublish, isPublishing])

  useEffect(() => {
    let unmounted = false

    const loadData = async () => {
      setIsLoading(true)
      try {
        const [currentManifest, currentBatchSummary, bManifest, wSess, rSess, rOv] = await Promise.all([
          window.wifranExtractor.matching.getStatus(batchId),
          window.wifranExtractor.batch?.getSummary?.(batchId).catch(() => null) ?? Promise.resolve(null),
          window.wifranExtractor.batch?.getManifest?.(batchId).catch(() => null) ?? Promise.resolve(null),
          window.wifranExtractor.productResolution?.getSession?.(batchId).catch(() => null) ?? Promise.resolve(null),
          window.wifranExtractor.offerRecovery?.getSession?.(batchId).catch(() => null) ?? Promise.resolve(null),
          window.wifranExtractor.offerRecovery?.getOverlay?.(batchId).catch(() => null) ?? Promise.resolve(null)
        ])
        if (!unmounted) {
          setManifest(currentManifest)
          setBatchManifest(bManifest)
          setWprSession(wSess)
          setWorSession(rSess)
          setWorOverlay(rOv)
          if (currentBatchSummary) {
            if (currentBatchSummary.costSummary) setBatchCostSummary(currentBatchSummary.costSummary)
            setBatchStatus(currentBatchSummary.status)
          }
          if (autoPublishAuthorization?.targetContext) {
            setPublishTarget(autoPublishAuthorization.targetContext)
          } else if (currentManifest?.matchingDatabaseContext) {
            setPublishTarget(currentManifest.matchingDatabaseContext)
          }
        }
      } catch (err: any) {
        if (!unmounted) setError(err?.message || 'Failed to load Step 4 pre-publication state.')
      } finally {
        if (!unmounted) setIsLoading(false)
      }
    }

    void loadData()

    const unsubPubProgress = window.wifranExtractor.matching.onPublicationProgress?.((pubData) => {
      if (pubData.batchId === batchId) {
        if (pubData.stage !== currentStageRef.current) {
          currentStageRef.current = pubData.stage
          stageStartedAtRef.current = Date.now()
          setStageElapsedSec(0)
        }
        setPubProgressState({
          stage: pubData.stage,
          statusText: pubData.statusText,
          percent: pubData.percent,
          completedCount: pubData.completedCount,
          totalCount: pubData.totalCount,
          elapsedMs: pubData.elapsedMs,
          stageElapsedMs: pubData.stageElapsedMs,
          currentItemLabel: pubData.currentItemLabel ?? null,
          currentPageNumber: pubData.currentPageNumber ?? null,
          backendConfirmedAt: pubData.backendConfirmedAt ?? new Date().toISOString(),
          outcomeClassification: pubData.outcomeClassification ?? null,
          cleanupStatus: pubData.cleanupStatus ?? null
        })
        setPublishStatus(pubData.statusText)
      }
    })

    return () => {
      unmounted = true
      unsubPubProgress?.()
    }
  }, [batchId])

  useEffect(() => {
    if (autoPublishAuthorization?.targetContext) {
      setPublishTarget(autoPublishAuthorization.targetContext)
    }
  }, [autoPublishAuthorization?.targetContext])

  const eligibleReadyOffers = useMemo(() => {
    return offers.filter((offer) => {
      const proposal = manifest?.proposals?.[offer.batchOfferKey]
      const approval = manifest?.nonCatalogApprovals?.[offer.batchOfferKey]
      const publishedState =
        offer.publicationState || (manifest as any)?.publishedOffers?.[offer.batchOfferKey]
      if (publishedState?.state === 'published' && !publishedState.needsUpdateReview) {
        return false
      }
      const triage = classifyOfferReviewTriage({
        offer,
        proposal,
        temporaryProducts: manifest?.temporaryProducts,
        approval,
        targetDatabaseContext: publishTarget
      })
      return triage.category === 'ready'
    })
  }, [offers, manifest, publishTarget])

  const selectedReadyOfferKeys = useMemo(
    () =>
      eligibleReadyOffers
        .map((o) => o.batchOfferKey)
        .filter((k) => !deselectedReadyOfferKeys[k]),
    [eligibleReadyOffers, deselectedReadyOfferKeys]
  )

  const currentSelectionScopeFingerprint = useMemo(
    () =>
      JSON.stringify({
        batchId,
        publishTarget,
        allowExpiredForDevTest,
        selectedReadyOfferKeys: [...selectedReadyOfferKeys].sort(),
        approvedUpdates: Object.keys(approvedUpdateSourceIds).filter((k) => approvedUpdateSourceIds[k]).sort(),
        overrideConflicts: Object.keys(overrideConflictSourceIds).filter((k) => overrideConflictSourceIds[k]).sort(),
        manifestUpdatedAt: manifest?.updatedAt || null,
        offerStatuses: offers.map((o) => `${o.batchOfferKey}:${o.status}:${o.publicationState?.state || ''}`).sort()
      }),
    [
      batchId,
      publishTarget,
      allowExpiredForDevTest,
      selectedReadyOfferKeys,
      approvedUpdateSourceIds,
      overrideConflictSourceIds,
      manifest?.updatedAt,
      offers
    ]
  )

  useEffect(() => {
    if (
      readyAuthSnapshot &&
      readyAuthSnapshot.scopeFingerprint !== currentSelectionScopeFingerprint
    ) {
      const staleReadyToken = readyAuthSnapshot.confirmationToken
      setReadyAuthSnapshot(null)
      if (staleReadyToken) {
        window.wifranExtractor.matching.cancelPublishConfirmation?.({ confirmationToken: staleReadyToken }).catch(() => undefined)
      }
    }
    if (
      pendingPublishConfirmation &&
      pendingPublishConfirmation.scopeFingerprint !== currentSelectionScopeFingerprint
    ) {
      const staleToken = pendingPublishConfirmation.confirmationToken
      setPendingPublishConfirmation(null)
      setPublishStatus(
        'Stale publication confirmation invalidated because target database, offer selection, or review state changed. Refreshing preflight...'
      )
      if (staleToken && staleToken !== readyAuthSnapshot?.confirmationToken) {
        window.wifranExtractor.matching.cancelPublishConfirmation?.({ confirmationToken: staleToken }).catch(() => undefined)
      }
    }
  }, [readyAuthSnapshot, pendingPublishConfirmation, currentSelectionScopeFingerprint])

  const buildPublishPayloadBase = () => {
    const selectedUpdates = Object.keys(approvedUpdateSourceIds).filter((k) => approvedUpdateSourceIds[k])
    const selectedConflictOverrides = Object.keys(overrideConflictSourceIds).filter((k) => overrideConflictSourceIds[k])
    const partialFilter =
      offers.length > 0 && eligibleReadyOffers.length > 0
        ? { selectedOfferKeys: selectedReadyOfferKeys }
        : {}
    return {
      batchId,
      operatorId: 'operator_ui',
      targetContext: publishTarget,
      allowExpiredForDevTest: publishTarget === 'DEVELOPMENT_TEST' && allowExpiredForDevTest,
      enforceUpdateApproval: true,
      approvedUpdateSourceIds: selectedUpdates,
      overrideConflictSourceIds: selectedConflictOverrides,
      ...partialFilter
    }
  }

  const commitAuthorizedPublish = async (snapshot: {
    batchId: string
    targetContext: 'PRODUCTION_UI' | 'DEVELOPMENT_TEST'
    targetProjectRef: string
    confirmationToken: string | null
    scopeDigest: string | null
    selectedOfferKeys: string[]
    selectedOffersCount: number
    preflight: any
    scopeFingerprint: string
  }) => {
    setReadyAuthSnapshot(null)
    setIsPublishing(true)
    currentStageRef.current = 'storage_staging'
    stageStartedAtRef.current = Date.now()
    setStageElapsedSec(0)
    setPublishStatus(`Publishing authorized offers to ${snapshot.targetContext}...`)
    try {
      const response = await window.wifranExtractor.matching.publishApproved({
        ...buildPublishPayloadBase(),
        targetContext: snapshot.targetContext,
        ...(snapshot.selectedOfferKeys.length > 0 ? { selectedOfferKeys: snapshot.selectedOfferKeys } : {}),
        preflightOnly: false,
        confirmationToken: snapshot.confirmationToken ?? undefined,
        operatorAuthorizedProductionPublish: snapshot.targetContext === 'PRODUCTION_UI',
        operatorAuthorizedDevPublish: snapshot.targetContext === 'DEVELOPMENT_TEST'
      })

      if (response.preflight) {
        setPreflightResult(response.preflight)
      }

      const r = response.result ?? response.publishResult
      if (response.success && r) {
        const inserted = r.insertedOffersCount ?? r.publishedOffersCount ?? 0
        const updated = r.updatedOffersCount ?? 0
        const noopCount = Math.max(
          r.unchangedNoopCount ?? 0,
          r.alreadyPublishedBatchOfferKeys?.length ?? 0
        )
        const skipped = noopCount + (r.skippedDuplicatesCount ?? 0)
        const productsCreated = r.createdProductsCount ?? 0
        const reusedLinks =
          r.reusedProductsCount ??
          Math.max(0, (snapshot.preflight?.existingProductMatchesCount ?? 0) - (r.conflictsCount ?? 0))
        const nonCatalogPub = r.publishedNonCatalogOffersCount ?? 0
        const deferredRetained = r.deferredBatchOfferKeys?.length ?? snapshot.preflight?.deferredOffersCount ?? 0
        const failedConflicted = (r.conflictsCount ?? 0) + (Array.isArray(r.errors) ? r.errors.length : 0)
        const opStatus: 'committed' | 'noop' | 'partial_or_conflicted' | 'failed' = r.noop
          ? 'noop'
          : failedConflicted > 0 || r.success === false
            ? 'partial_or_conflicted'
            : 'committed'

        setPendingPublishConfirmation(null)
        setPublicationOutcome({
          status: opStatus,
          transactionOutcome: r.transactionOutcome || 'confirmed_commit',
          cleanupStatus: r.cleanupStatus ?? null,
          unresolvedCleanupObligations: r.unresolvedCleanupObligations,
          reconciledAfterLostAck: Boolean(r.reconciledAfterLostAck),
          targetContext: snapshot.targetContext,
          targetProjectRef: response.targetProjectRef ?? snapshot.targetProjectRef,
          publishOperationId: r.publishOperationId ?? null,
          offersInserted: inserted,
          offersUpdated: updated,
          offersSkipped: skipped,
          productsCreated,
          existingProductLinksReused: reusedLinks,
          nonCatalogPublished: nonCatalogPub,
          deferredOffersRetained: deferredRetained,
          failedOrConflictedCount: failedConflicted,
          errors: r.errors,
          performanceSummary: r.performanceSummary ?? null
        })
        setPublishStatus(
          r.noop
            ? `No-op publish for ${snapshot.targetContext} (Op ${r.publishOperationId || 'n/a'}): 0 new writes, ${r.unchangedNoopCount || 0} unchanged already published.`
            : `Confirmed Commit to ${snapshot.targetContext} (Op ${r.publishOperationId || 'n/a'}): inserted ${inserted}, updated ${updated}, unchanged/enriched ${noopCount}, created ${productsCreated} product(s), deferred ${deferredRetained} offer(s).`
        )
        if (onBatchUpdated) {
          await onBatchUpdated()
        }
        await refreshStatusAndSummaries().catch(() => undefined)
      } else {
        setPendingPublishConfirmation(null)
        const blocking = response.preflight?.blockingReasons || (response.message ? [response.message] : ['Publication blocked.'])
        const isUnknown = blocking.some((m: string) => /PUBLICATION_OUTCOME_UNKNOWN|UNRESOLVED_ATTEMPT/i.test(String(m)))
        setPublicationOutcome({
          status: isUnknown ? 'unknown_outcome' : 'failed',
          transactionOutcome: isUnknown ? 'unknown_outcome' : 'confirmed_rollback',
          targetContext: snapshot.targetContext,
          targetProjectRef: response.targetProjectRef ?? snapshot.targetProjectRef,
          publishOperationId: null,
          offersInserted: 0,
          offersUpdated: 0,
          offersSkipped: 0,
          productsCreated: 0,
          existingProductLinksReused: 0,
          nonCatalogPublished: 0,
          deferredOffersRetained: snapshot.preflight?.deferredOffersCount ?? 0,
          failedOrConflictedCount: blocking.length,
          errors: blocking
        })
        setPublishStatus(
          isUnknown
            ? `UNKNOWN TRANSACTION OUTCOME (${snapshot.targetContext}) — staged assets preserved; do not retry until reconciled: ${blocking.join(' | ')}`
            : `Publication blocked / rolled back (${snapshot.targetContext}): ${blocking.join(' | ')}`
        )
      }
    } catch (err: any) {
      setPendingPublishConfirmation(null)
      const msg = err?.message || String(err)
      const isUnknown = /PUBLICATION_OUTCOME_UNKNOWN|PUBLICATION_UNRESOLVED_ATTEMPT_BLOCKED/i.test(msg)
      const txOut =
        err?.transactionOutcome ||
        (isUnknown ? 'unknown_outcome' : /Pre-transaction failure/i.test(msg) ? 'confirmed_not_started' : 'confirmed_rollback')
      setPublicationOutcome({
        status: isUnknown ? 'unknown_outcome' : 'failed',
        transactionOutcome: txOut,
        cleanupStatus: err?.cleanupStatus ?? (isUnknown ? 'preserved_unknown_outcome' : null),
        unresolvedCleanupObligations: err?.unresolvedCleanupObligations,
        targetContext: snapshot.targetContext,
        targetProjectRef: snapshot.targetProjectRef,
        publishOperationId: err?.publishOperationId ?? null,
        offersInserted: 0,
        offersUpdated: 0,
        offersSkipped: 0,
        productsCreated: 0,
        existingProductLinksReused: 0,
        nonCatalogPublished: 0,
        deferredOffersRetained: snapshot.preflight?.deferredOffersCount ?? 0,
        failedOrConflictedCount: 1,
        errors: [msg]
      })
      setPublishStatus(
        isUnknown
          ? `UNKNOWN TRANSACTION OUTCOME (no automatic retry performed): ${msg}`
          : `Confirmed rollback / failure (zero uncommitted offers published): ${msg}`
      )
    } finally {
      setIsPublishing(false)
      publishInFlightRef.current = false
    }
  }

  const lastAttemptedPreflightScopeRef = useRef<string | null>(null)
  const isWprSessionManifest = Boolean(
    manifest && ((manifest as any).wprSessionId || manifest.model === 'product_resolver_v2.0')
  )

  const publicationTriage = useMemo(
    () =>
      summarizeBatchReviewTriage({
        offers,
        manifest,
        targetDatabaseContext: publishTarget
      }),
    [offers, manifest, publishTarget]
  )

  const workflowState = useMemo(
    () =>
      computeBatchWorkflowState({
        batchManifest,
        wprSession,
        worSession,
        worOverlay,
        matchingManifest: manifest,
        triageSummary: publicationTriage,
        currentOffers: offers
      }),
    [batchManifest, wprSession, worSession, worOverlay, manifest, publicationTriage, offers]
  )
  const step4UpstreamBlocked = Boolean(
    window.wifranExtractor?.productResolution && !workflowState.publication.canEnterStep4
  )

  const runPreflightAndMaybePublish = async (opts?: {
    isStep3SingleAction?: boolean
    preflightOnlyView?: boolean
    targetContextOverride?: 'PRODUCTION_UI' | 'DEVELOPMENT_TEST'
    authorizedOfferKeysOverride?: string[]
  }) => {
    if (step4UpstreamBlocked) {
      setError(
        `Publication blocked: upstream workflow stages incomplete (${workflowState.publication.blockingReasons.join(', ')}).`
      )
      return
    }
    if (publishInFlightRef.current || isPreflightingPublish || isPublishing) return
    const targetCtx = opts?.targetContextOverride || publishTarget
    const scopedKeys = opts?.authorizedOfferKeysOverride || selectedReadyOfferKeys
    const authorizedSet = opts?.authorizedOfferKeysOverride ? new Set(opts.authorizedOfferKeysOverride) : null
    const basePayload = buildPublishPayloadBase()
    const payloadSelectedKeys =
      scopedKeys.length > 0
        ? scopedKeys
        : Array.isArray((basePayload as any).selectedOfferKeys)
          ? ((basePayload as any).selectedOfferKeys as string[])
          : []
    const runScopeFingerprint = currentSelectionScopeFingerprint
    lastAttemptedPreflightScopeRef.current = runScopeFingerprint

    publishInFlightRef.current = true
    totalRunStartedAtRef.current = Date.now()
    stageStartedAtRef.current = Date.now()
    currentStageRef.current = 'preflight'
    setPublishElapsedSec(0)
    setStageElapsedSec(0)
    setIsPreflightingPublish(true)
    setReadyAuthSnapshot(null)
    setPendingPublishConfirmation(null)
    setPublicationOutcome(null)
    setPubProgressState({
      stage: 'preflight',
      statusText: `Running read-only database & compatibility preflight (${targetCtx})...`,
      percent: 5,
      backendConfirmedAt: null
    })
    setPublishStatus(`Running automatic read-only preflight on ${targetCtx} (awaiting backend)...`)
    setPreflightProgressStep('Checking target database, migration parity & catalog compatibility (awaiting backend)...')

    let handedOffToCommit = false
    try {
      const result = await window.wifranExtractor.matching.publishApproved({
        ...basePayload,
        targetContext: targetCtx,
        ...(payloadSelectedKeys.length > 0 ? { selectedOfferKeys: payloadSelectedKeys } : {}),
        preflightOnly: true
      })

      let nextApprovedUpdates = { ...approvedUpdateSourceIds }
      let newlyAutoAuthorized = false
      if (result.preflight) {
        setPreflightResult({
          ...result.preflight,
          targetContext: targetCtx,
          targetProjectRef:
            result.targetProjectRef ??
            result.preflight?.schemaReport?.projectRef ??
            null
        })
        if (
          isWprSessionManifest &&
          Array.isArray(result.preflight?.reconciliationSummary?.entries)
        ) {
          for (const entry of result.preflight.reconciliationSummary.entries) {
            if (isSafeWprIdentityOnlyUpdate(entry) && nextApprovedUpdates[entry.sourceOfferId] === undefined) {
              nextApprovedUpdates[entry.sourceOfferId] = true
              newlyAutoAuthorized = true
            }
          }
          if (newlyAutoAuthorized) {
            setApprovedUpdateSourceIds(nextApprovedUpdates)
          }
        }
      }

      const preflightObj = result.preflight
      const preflightPassed = Boolean(
        result.success && (preflightObj?.ready ?? preflightObj?.preflightReady ?? true)
      )

      if (!preflightPassed) {
        if (!opts?.preflightOnlyView) {
          setPubProgressState({
            stage: 'failed',
            statusText: `Preflight BLOCKED (${targetCtx}) — zero database writes performed.`,
            percent: 0,
            outcomeClassification: 'confirmed_rollback',
            backendConfirmedAt: new Date().toISOString()
          })
          setPublicationOutcome({
            status: 'failed',
            transactionOutcome: 'confirmed_not_started',
            targetContext: targetCtx,
            targetProjectRef: result.targetProjectRef ?? null,
            publishOperationId: null,
            offersInserted: 0,
            offersUpdated: 0,
            offersSkipped: 0,
            productsCreated: 0,
            existingProductLinksReused: 0,
            nonCatalogPublished: 0,
            deferredOffersRetained: preflightObj?.deferredOffersCount ?? 0,
            failedOrConflictedCount: preflightObj?.blockingReasons?.length || 1,
            errors: preflightObj?.blockingReasons || [result.message || 'Publication prerequisites not met.']
          })
        } else {
          setPubProgressState(null)
        }
        setPublishStatus(
          `Preflight BLOCKED (${targetCtx}): ${preflightObj?.blockingReasons?.join(' | ') || result.message || 'Publication prerequisites not met.'}`
        )
        return
      }

      const resolvedProjectRef =
        result.targetProjectRef ||
        preflightObj?.schemaReport?.projectRef ||
        (targetCtx === 'PRODUCTION_UI' ? 'swratbmclahjyekouned (Production)' : 'DEVELOPMENT_TEST')

      const preflightEligible: string[] = Array.isArray(preflightObj?.eligibleOfferKeys)
        ? preflightObj.eligibleOfferKeys
        : scopedKeys

      // Never silently expand authorized Step 3 scope
      const scopeExpandedBeyondAuth = Boolean(
        authorizedSet && preflightEligible.some((k) => !authorizedSet.has(k))
      )
      const unapprovedUpdates =
        (preflightObj?.reconciliationSummary?.updateCandidateCount ?? 0) > 0 &&
        !preflightObj?.reconciliationSummary?.entries?.every(
          (e: any) => e.classification !== 'update_candidate' || nextApprovedUpdates[e.sourceOfferId]
        )
      const unapprovedConflicts =
        (preflightObj?.reconciliationSummary?.duplicateConflictCount ?? 0) > 0 &&
        !preflightObj?.reconciliationSummary?.entries?.every(
          (e: any) => e.classification !== 'duplicate_conflict' || overrideConflictSourceIds[e.sourceOfferId]
        )
      const requiresMaterialOperatorDecision =
        scopeExpandedBeyondAuth || unapprovedUpdates || unapprovedConflicts

      const selectedCount =
        offers.length > 0 && scopedKeys.length > 0
          ? preflightEligible.length
          : (preflightObj?.totalOffersToPublish ??
            preflightObj?.reconciliationSummary?.newCount ??
            publicationTriage.readyCount)

      const authSnapshot = {
        batchId,
        targetContext: targetCtx,
        targetProjectRef: resolvedProjectRef,
        confirmationToken: result.confirmationToken ?? null,
        scopeDigest: result.scopeDigest ?? null,
        selectedOfferKeys: payloadSelectedKeys,
        selectedOffersCount: selectedCount,
        preflight: preflightObj,
        scopeFingerprint: runScopeFingerprint
      }

      if (newlyAutoAuthorized && opts?.preflightOnlyView) {
        // State updated with newly auto-authorized WPR updates; invalidate temporary token so
        // the scope-change effect immediately runs 1 synchronized preflight with the settled approvals.
        lastAttemptedPreflightScopeRef.current = null
        if (authSnapshot.confirmationToken) {
          window.wifranExtractor.matching
            .cancelPublishConfirmation?.({ confirmationToken: authSnapshot.confirmationToken })
            .catch(() => undefined)
        }
        setPubProgressState(null)
        setPublishStatus(`Synchronizing preflight authorization with auto-authorized WPR updates (${targetCtx})...`)
        return
      }

      setPubProgressState(null)
      setReadyAuthSnapshot(authSnapshot)

      if (opts?.preflightOnlyView) {
        // Navigation to Step 4 runs read-only preflight only and never triggers publication without explicit operator authorization
        setPublishStatus(
          requiresMaterialOperatorDecision
            ? `Read-only preflight PASSED for ${targetCtx} (${resolvedProjectRef}) with material exceptions requiring explicit review before publishing.`
            : `Read-only preflight PASSED for ${targetCtx} (${resolvedProjectRef}). Ready for one-click publication.`
        )
        return
      }

      if ((isWprSessionManifest || opts?.isStep3SingleAction) && !requiresMaterialOperatorDecision && authSnapshot.confirmationToken) {
        handedOffToCommit = true
        setIsPreflightingPublish(false)
        setPreflightProgressStep(null)
        await commitAuthorizedPublish(authSnapshot)
        return
      }

      setPendingPublishConfirmation(authSnapshot)
      setPublishStatus(
        requiresMaterialOperatorDecision
          ? `Preflight detected material changes (${targetCtx}) requiring explicit approval before commit.`
          : `Read-only preflight PASSED for ${targetCtx}. Review Confirm Publication summary before executing.`
      )
    } catch (err: any) {
      setPubProgressState(null)
      setPublishStatus(`Publication preflight error: ${err.message}`)
    } finally {
      setPreflightProgressStep(null)
      setIsPreflightingPublish(false)
      if (!handedOffToCommit) {
        publishInFlightRef.current = false
      }
    }
  }

  const handleInitiatePublish = () => {
    if (publishInFlightRef.current || isPreflightingPublish || isPublishing) return
    if (
      isWprSessionManifest &&
      readyAuthSnapshot &&
      readyAuthSnapshot.scopeFingerprint === currentSelectionScopeFingerprint &&
      readyAuthSnapshot.confirmationToken
    ) {
      const pfEntries = Array.isArray(readyAuthSnapshot.preflight?.reconciliationSummary?.entries)
        ? readyAuthSnapshot.preflight.reconciliationSummary.entries
        : []
      const hasPendingManualUpdates = pfEntries.some(
        (e: any) => e.classification === 'update_candidate' && !approvedUpdateSourceIds[e.sourceOfferId]
      )
      const hasPendingConflicts = pfEntries.some(
        (e: any) => e.classification === 'duplicate_conflict' && !overrideConflictSourceIds[e.sourceOfferId]
      )
      if (hasPendingManualUpdates || hasPendingConflicts) {
        setPublishStatus('Please review and approve the genuine exceptions below before publishing.')
        return
      }
      publishInFlightRef.current = true
      void commitAuthorizedPublish(readyAuthSnapshot)
      return
    }
    void runPreflightAndMaybePublish({ isStep3SingleAction: false })
  }

  const handleCancelConfirmation = () => {
    const token = pendingPublishConfirmation?.confirmationToken ?? null
    setPendingPublishConfirmation(null)
    setPublishStatus('Publication cancelled before confirmation. Zero database or storage mutations performed.')
    if (token) {
      window.wifranExtractor.matching.cancelPublishConfirmation?.({ confirmationToken: token }).catch(() => undefined)
    }
  }

  const handleConfirmAndPublish = async () => {
    if (!pendingPublishConfirmation || publishInFlightRef.current || isPublishing || isPreflightingPublish) return
    if (pendingPublishConfirmation.scopeFingerprint !== currentSelectionScopeFingerprint) {
      handleCancelConfirmation()
      setPublishStatus('Stale confirmation invalidated due to state change. Please click Publish Ready Offers again.')
      return
    }
    publishInFlightRef.current = true
    await commitAuthorizedPublish(pendingPublishConfirmation)
  }

  const getLocalImageUrl = (filePath?: string | null) => {
    if (!filePath) return null
    return `local-file://get?path=${encodeURIComponent(filePath)}`
  }

  const groupedView = useMemo(() => buildCrossRetailerGroups(offers, manifest), [offers, manifest])

  const renderCrossRetailerGroupCard = (group: CrossRetailerProductGroup) => {
    const isCatalog = group.groupType === 'verified_catalog'
    return (
      <div
        key={group.groupKey}
        className={`p-4 bg-slate-950/85 border rounded-xl space-y-3 ${
          isCatalog ? 'border-slate-800' : 'border-indigo-950'
        }`}
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              {isCatalog ? (
                <span className="font-mono text-xs px-2.5 py-0.5 bg-emerald-950 border border-emerald-800 text-emerald-300 rounded font-semibold">
                  Catalog #{group.matchedProductId}
                </span>
              ) : (
                <span className="font-mono text-xs px-2.5 py-0.5 bg-indigo-950 border border-indigo-800 text-indigo-300 rounded font-semibold">
                  Provisional: {group.temporaryId}
                </span>
              )}
              {group.matchedDatabaseContext && (
                <span className="font-mono text-[10px] px-2 py-0.5 bg-slate-900 border border-slate-700 text-slate-300 rounded">
                  DB: {group.matchedDatabaseContext}
                </span>
              )}
              <span className="text-[11px] px-2 py-0.5 bg-sky-950/70 border border-sky-800/80 text-sky-300 rounded font-medium">
                {group.retailerCount} retailer{group.retailerCount === 1 ? '' : 's'} • {group.retailerRows.length} offer{group.retailerRows.length === 1 ? '' : 's'}
              </span>
              <span className="text-[10px] px-2 py-0.5 bg-slate-900 border border-slate-700 text-slate-300 rounded font-mono">
                Decision: {group.operatorDecision}
              </span>
            </div>
            <h4 className="text-sm font-bold text-white">{group.productTitleEn || group.productTitleAr}</h4>
            {group.productTitleAr && group.productTitleEn && (
              <p className="text-xs text-slate-400">{group.productTitleAr}</p>
            )}
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-300">
              <span className="text-amber-400 font-semibold">{group.brandName || 'No brand'}</span>
              {group.sizeLabel && (
                <>
                  <span className="text-slate-600">•</span>
                  <span>{group.sizeLabel}</span>
                </>
              )}
              {group.packCount && group.packCount > 1 && (
                <>
                  <span className="text-slate-600">•</span>
                  <span>Pack of {group.packCount}</span>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="overflow-x-auto border border-slate-800/80 rounded-lg">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-900/90 text-[10px] uppercase tracking-wider text-slate-400 border-b border-slate-800">
              <tr>
                <th className="px-3 py-2">Retailer</th>
                <th className="px-3 py-2">Promo / Original</th>
                <th className="px-3 py-2">Validity Dates</th>
                <th className="px-3 py-2">Scope</th>
                <th className="px-3 py-2">Page / Source ID</th>
                <th className="px-3 py-2 text-right">Evidence</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {group.retailerRows.map((row) => (
                <tr key={row.batchOfferKey} className="hover:bg-slate-900/50">
                  <td className="px-3 py-2 font-semibold text-slate-200">{row.supermarketName}</td>
                  <td className="px-3 py-2 font-mono">
                    <span className="text-emerald-300 font-semibold">
                      {row.promoPrice != null ? `${row.promoPrice} ${row.currency || 'SAR'}` : 'N/A'}
                    </span>
                    {row.originalPrice != null && (
                      <span className="text-slate-500 line-through ml-1.5 text-[11px]">
                        {row.originalPrice}
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-slate-300 font-mono text-[11px]">
                    {row.offerStartDate || '?'} → {row.offerEndDate || '?'}
                  </td>
                  <td className="px-3 py-2 text-slate-300">
                    {row.locationLabel || row.locationScope || 'Unscoped'}
                  </td>
                  <td className="px-3 py-2 font-mono text-[11px] text-slate-400">
                    p.{row.sourcePage} • {row.sourceOfferId}
                  </td>
                  <td className="px-3 py-2 text-right">
                    {(row.offerCardCropPath || row.productThumbCropPath || row.originalPageImagePath) && (
                      <button
                        type="button"
                        onClick={() =>
                          setInspectCropOffer({
                            title: row.titleEn || row.titleAr || group.productTitleEn,
                            retailer: row.supermarketName,
                            sourcePage: row.sourcePage,
                            sourceOfferId: row.sourceOfferId,
                            offerCardCropPath: row.offerCardCropPath,
                            productThumbCropPath: row.productThumbCropPath,
                            originalPageImagePath: row.originalPageImagePath
                          })
                        }
                        className="px-2 py-0.5 text-[11px] bg-slate-800 hover:bg-slate-700 text-sky-300 rounded border border-slate-700"
                      >
                        View Crop
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    )
  }

  const hasUnverifiedLeafletMetadata = offers.some((o) => !isOfferMetadataAccepted(o))

  const initialPreflightRequestedRef = useRef<boolean>(false)

  useEffect(() => {
    if (
      !autoPublishAuthorization ||
      isLoading ||
      !manifest ||
      consumedAutoPublishNonceRef.current === autoPublishAuthorization.nonce
    ) {
      return
    }
    consumedAutoPublishNonceRef.current = autoPublishAuthorization.nonce
    initialPreflightRequestedRef.current = true
    onAutoPublishConsumed?.()

    if (hasUnverifiedLeafletMetadata) {
      setPublishStatus(
        'Preflight BLOCKED: One or more leaflets have unverified metadata (retailer, dates, or geographic scope). Return to Step 3 to verify metadata first.'
      )
      return
    }
    const eligibleSet = new Set(eligibleReadyOffers.map((o) => o.batchOfferKey))
    const scopedAuthorizedKeys = autoPublishAuthorization.authorizedReadyOfferKeys.filter((k) =>
      eligibleSet.has(k)
    )
    if (scopedAuthorizedKeys.length === 0) {
      setPublishStatus(
        `No eligible Ready offers remain in authorized scope (${autoPublishAuthorization.targetContext}).`
      )
      return
    }
    lastAttemptedPreflightScopeRef.current = currentSelectionScopeFingerprint
    if (step4UpstreamBlocked) return
    void runPreflightAndMaybePublish({
      isStep3SingleAction: !isWprSessionManifest,
      preflightOnlyView: isWprSessionManifest,
      targetContextOverride: autoPublishAuthorization.targetContext,
      authorizedOfferKeysOverride: scopedAuthorizedKeys
    })
  }, [autoPublishAuthorization, isLoading, manifest, hasUnverifiedLeafletMetadata, eligibleReadyOffers, step4UpstreamBlocked])

  // Also run read-only preflight automatically when entering Step 4 directly via stepper,
  // and refresh read-only preflight automatically for WPR sessions whenever selection, approvals, or target DB change.
  useEffect(() => {
    if (
      step4UpstreamBlocked ||
      autoPublishAuthorization ||
      isLoading ||
      !manifest ||
      isPreflightingPublish ||
      isPublishing ||
      hasUnverifiedLeafletMetadata ||
      eligibleReadyOffers.length === 0
    ) {
      return
    }
    const shouldRunInitial =
      isWprSessionManifest && !initialPreflightRequestedRef.current && !preflightResult
    const shouldAutoRefreshWpr =
      isWprSessionManifest &&
      !publicationOutcome &&
      !pendingPublishConfirmation &&
      lastAttemptedPreflightScopeRef.current !== currentSelectionScopeFingerprint
    if (!shouldRunInitial && !shouldAutoRefreshWpr) {
      return
    }
    initialPreflightRequestedRef.current = true
    lastAttemptedPreflightScopeRef.current = currentSelectionScopeFingerprint
    void runPreflightAndMaybePublish({
      preflightOnlyView: true,
      targetContextOverride: publishTarget,
      authorizedOfferKeysOverride: selectedReadyOfferKeys
    })
  }, [
    autoPublishAuthorization,
    isLoading,
    manifest,
    preflightResult,
    isPreflightingPublish,
    isPublishing,
    hasUnverifiedLeafletMetadata,
    eligibleReadyOffers.length,
    isWprSessionManifest,
    publicationOutcome,
    pendingPublishConfirmation,
    currentSelectionScopeFingerprint,
    publishTarget,
    selectedReadyOfferKeys,
    step4UpstreamBlocked
  ])

  if (isLoading) {
    return (
      <div className="bg-slate-900 border border-slate-800 rounded-xl p-12 text-center text-slate-300">
        <span className="inline-block animate-spin text-2xl mb-2">⏳</span>
        <p className="text-sm">Loading Step 4 pre-publication review...</p>
      </div>
    )
  }

  const proposalsList = manifest ? Object.values(manifest.proposals) : []
  const existingMatches = proposalsList.filter((p) => p.decision === 'existing')
  const temporaryGroups = manifest ? Object.values(manifest.temporaryProducts) : []
  const unresolvedMatches = proposalsList.filter((p) => p.decision === 'unresolved')
  const requestRecords = manifest?.requests ? Object.values(manifest.requests) : []
  const incompleteMatchingCount = requestRecords.filter(
    (r) =>
      r.executionStatus === 'pending' ||
      r.executionStatus === 'failed' ||
      r.executionStatus === 'outcome_unknown' ||
      r.executionStatus === 'cancelled'
  ).length

  return (
    <div className="bg-slate-900 border border-slate-800 rounded-xl p-6 shadow-xl space-y-6">
      <BatchWorkflowStepper
        currentStep={4}
        onStepClick={(step) => {
          if (step <= 3 && !isPublishing) onBack()
        }}
      />

      {/* Header — Pure Pre-Publication Review & Authorization */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <div className="flex items-center gap-3">
            <h2 className="text-xl font-bold text-white flex items-center gap-2">
              <span>🚀</span> Step 4 — Pre-Publication Review &amp; Publication
            </h2>
            <span className="font-mono text-xs px-2.5 py-0.5 bg-slate-800 border border-slate-700 text-indigo-300 rounded-full">
              {batchId}
            </span>
            {manifest && (
              <span className="font-mono text-[11px] px-2 py-0.5 bg-slate-800 border border-slate-700 text-slate-300 rounded">
                Matching Status: {manifest.status}
              </span>
            )}
          </div>
          <p className="text-xs text-slate-400 mt-1">
            Final read-only preflight, DB reconciliation, and guarded publication authorization (zero paid AI calls on this screen).
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => setShowLiveTraceDrawer(true)}
            className="px-3 py-2 bg-slate-800 hover:bg-slate-700 text-sky-300 text-xs font-semibold rounded-lg border border-slate-700 transition-all"
          >
            📋 Live Activity Trace
          </button>
          <button
            type="button"
            disabled={isPublishing}
            onClick={onBack}
            className="px-4 py-2 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 text-xs font-semibold rounded-lg transition-all"
          >
            ← Back to Step 3: Matching &amp; Review
          </button>
        </div>
      </div>

      {step4UpstreamBlocked && (
        <div
          data-testid="step4-upstream-blocked-banner"
          className="p-3 bg-rose-950/60 border border-rose-700 rounded-lg text-rose-200 text-xs flex flex-wrap items-center justify-between gap-2"
        >
          <span>
            <strong>⛔ Step 4 Publication Blocked:</strong> Complete upstream WPR/WOR workflow stages before publishing (
            {workflowState.publication.blockingReasons.join(', ')}).
          </span>
          <button
            type="button"
            onClick={onBack}
            className="px-3 py-1 bg-rose-700 hover:bg-rose-600 text-white rounded text-[11px] font-semibold"
          >
            Return to Step 3
          </button>
        </div>
      )}

      {error && (
        <div className="p-3 bg-rose-950/60 border border-rose-800 rounded-lg text-rose-200 text-xs">
          {error}
        </div>
      )}

      {incompleteMatchingCount > 0 && (
        <div className="p-3 bg-amber-950/40 border border-amber-800/70 rounded-lg text-xs text-amber-200 flex flex-wrap items-center justify-between gap-2">
          <span>
            {incompleteMatchingCount} matching request(s) remain incomplete/failed. Return to Step 3 Matching &amp; Review if you want to resume or retry matching first.
          </span>
          <button
            type="button"
            onClick={onBack}
            className="px-3 py-1 bg-amber-700 hover:bg-amber-600 text-white rounded text-[11px] font-semibold"
          >
            Return to Step 3 Matching
          </button>
        </div>
      )}

      {/* Authoritative Single Batch Summary */}
      {manifest && (() => {
        const isWprManifest = Boolean((manifest as any)?.wprSessionId || manifest.model === 'product_resolver_v2.0')
        const primaryNewOfferCount = proposalsList.filter((p) => p.decision === 'temporary').length
        return (
          <div className="space-y-3">
            <AuthoritativeBatchSummary summary={publicationTriage} testId="step4-authoritative-summary" />

            <details open={false} className="rounded-xl border border-slate-800 bg-slate-950/60 p-3 text-xs">
              <summary className="cursor-pointer select-none font-semibold text-slate-300 flex flex-wrap items-center justify-between gap-2">
                <span>📊 Advanced: Matching Statistics, Catalog Counts &amp; Technical Details</span>
                <span className="font-mono text-[11px] text-emerald-300">
                  {existingMatches.length} Existing Links · {temporaryGroups.length} Provisional Definitions · ${manifest.totals.actualCostUsd.toFixed(4)} Matching Cost
                </span>
              </summary>
              <div className="mt-3 space-y-3">
                <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
                  <div className="bg-slate-950/70 border border-slate-800 p-3 rounded-lg text-center">
                    <span className="text-[11px] text-slate-400">Total Offers</span>
                    <p className="text-base font-bold text-white mt-0.5">{manifest.totals.totalExtractedOffers}</p>
                  </div>
                  <div className="bg-slate-950/70 border border-slate-800 p-3 rounded-lg text-center">
                    <span className="text-[11px] text-slate-400">
                      {isWprManifest ? 'WPR Validated' : 'Cache / Exact Matches'}
                    </span>
                    <p className="text-base font-bold text-emerald-400 mt-0.5">
                      {isWprManifest
                        ? `${manifest.totals.totalExtractedOffers} ($0)`
                        : `${manifest.totals.cacheMatchesCount + manifest.totals.deterministicMatchesCount} ($0)`}
                    </p>
                  </div>
                  <div className="bg-slate-950/70 border border-slate-800 p-3 rounded-lg text-center">
                    <span className="text-[11px] text-slate-400">Catalog Matches</span>
                    <p className="text-base font-bold text-cyan-400 mt-0.5">{existingMatches.length}</p>
                  </div>
                  <div className="bg-slate-950/70 border border-slate-800 p-3 rounded-lg text-center">
                    <span className="text-[11px] text-slate-400">
                      {isWprManifest ? 'Proposed New Products' : 'New Product Groups'}
                    </span>
                    <p className="text-base font-bold text-indigo-400 mt-0.5">{temporaryGroups.length}</p>
                  </div>
                  <div className="bg-slate-950/70 border border-slate-800 p-3 rounded-lg text-center">
                    <span className="text-[11px] text-slate-400">Unresolved</span>
                    <p className="text-base font-bold text-amber-400 mt-0.5">{unresolvedMatches.length}</p>
                  </div>
                  <div className="bg-slate-950/70 border border-slate-800 p-3 rounded-lg text-center">
                    <span className="text-[11px] text-slate-400">Matching Stage Cost</span>
                    <p
                      className={`text-base font-bold mt-0.5 ${
                        manifest.totals.actualCostUsd === 0 ? 'text-emerald-300' : 'text-cyan-300'
                      }`}
                    >
                      ${manifest.totals.actualCostUsd.toFixed(4)}
                    </p>
                  </div>
                </div>

                {manifest.status === 'completed' && manifest.totals.geminiRequestsCount === 0 && (
                  <div className="p-3 bg-emerald-950/35 border border-emerald-800/70 rounded-xl flex flex-wrap items-center justify-between gap-2 text-xs text-emerald-200">
                    <div>
                      <strong className="font-semibold">
                        {isWprManifest
                          ? 'Product Resolver v2.0 reconciliation complete — 0 Gemini AI calls required ($0.0000 cost).'
                          : 'Deterministic matching complete — 0 Gemini AI calls required ($0.0000 cost).'}
                      </strong>{' '}
                      <span className="text-emerald-100/85">
                        {isWprManifest
                          ? `${existingMatches.length} existing catalog offer link(s), ${temporaryGroups.length} proposed new product definition(s) (${primaryNewOfferCount} primary offer(s)), and ${unresolvedMatches.length} unresolved item(s) reconciled from imported WPR v2.0 results.`
                          : `${existingMatches.length} existing catalog link(s), ${temporaryGroups.length} provisional new product group(s), and ${unresolvedMatches.length} unresolved item(s) evaluated locally from verified catalog queries and current batch rules.`}
                      </span>
                    </div>
                    <span className="font-mono text-[10px] px-2 py-0.5 bg-emerald-950 border border-emerald-700/80 text-emerald-300 rounded">
                      $0 AI Cost
                    </span>
                  </div>
                )}
              </div>
            </details>
          </div>
        )
      })()}

      {(propCostSummary || batchCostSummary) &&
        (isWprSessionManifest ? (
          <details className="rounded-xl border border-slate-800 bg-slate-950/60 p-3 text-xs">
            <summary className="cursor-pointer select-none font-semibold text-slate-300 flex flex-wrap items-center justify-between gap-2">
              <span>💰 Extraction Cost &amp; Usage Breakdown (Optional Details)</span>
              <span className="font-mono text-[11px] text-emerald-300">
                Step 4 AI Spend: $0.0000 · Total Measured History: $
                {(propCostSummary || batchCostSummary)?.totalMeasuredCostUsd?.toFixed(4) ?? '0.0000'} USD
              </span>
            </summary>
            <div className="mt-3">
              <ExtractionCostSummaryCard
                costSummary={propCostSummary || batchCostSummary}
                batchStatus={batchStatus}
              />
            </div>
          </details>
        ) : (
          <ExtractionCostSummaryCard
            costSummary={propCostSummary || batchCostSummary}
            batchStatus={batchStatus}
          />
        ))}

      {/* Publication Controls, Readiness Breakdown & Read-Only Reconciliation */}
      {manifest && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2">
            <div className="flex flex-wrap items-center gap-2">
              {manifest.matchingDatabaseContext && (
                <span className="font-mono text-[10px] px-2 py-1 bg-slate-950 border border-slate-700 text-slate-300 rounded">
                  Matched DB: {manifest.matchingDatabaseContext}
                </span>
              )}
              {preflightResult && (
                <span className="text-xs text-slate-300">
                  Authorized Ready Scope:{' '}
                  <strong className="font-mono text-emerald-300">
                    {preflightResult.readyOffersToPublishCount ?? selectedReadyOfferKeys.length}
                  </strong>
                  {publicationTriage.promotionOnlyCount > 0 || publicationTriage.excludedCount > 0 ? (
                    <span className="text-slate-400">
                      {' '}· Excluded from Comparison:{' '}
                      {[
                        publicationTriage.promotionOnlyCount > 0
                          ? `${publicationTriage.promotionOnlyCount} Promotion Only`
                          : null,
                        publicationTriage.excludedNonItemCount > 0
                          ? `${publicationTriage.excludedNonItemCount} Non-Items`
                          : null,
                        publicationTriage.supersededDuplicateCount > 0
                          ? `${publicationTriage.supersededDuplicateCount} Duplicate`
                          : null
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  ) : null}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs">
              <select
                aria-label="Publication Target Database"
                value={publishTarget}
                onChange={(e) => {
                  const val = e.target.value as 'PRODUCTION_UI' | 'DEVELOPMENT_TEST'
                  setPublishTarget(val)
                  setPreflightResult(null)
                  setPublicationOutcome(null)
                  if (val !== 'DEVELOPMENT_TEST') {
                    setAllowExpiredForDevTest(false)
                  }
                }}
                className="bg-slate-950 border border-slate-700 rounded px-2 py-1 text-xs text-slate-200"
              >
                <option value="PRODUCTION_UI">PRODUCTION_UI (Schema-Gated Live DB)</option>
                <option value="DEVELOPMENT_TEST">DEVELOPMENT_TEST (Guarded UAT DB)</option>
              </select>
              {publishTarget === 'DEVELOPMENT_TEST' && (
                <label className="flex items-center gap-1 text-[11px] text-slate-300">
                  <input
                    type="checkbox"
                    checked={allowExpiredForDevTest}
                    onChange={(e) => setAllowExpiredForDevTest(e.target.checked)}
                  />
                  Allow Historical Dates (UAT)
                </label>
              )}
              {eligibleReadyOffers.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShowReadySubsetSelector((prev) => !prev)}
                  className="px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px] font-semibold rounded-lg border border-slate-700"
                >
                  Select Ready Subset ({selectedReadyOfferKeys.length}/{eligibleReadyOffers.length})
                </button>
              )}
              {(() => {
                const selectedCount =
                  offers.length > 0 ? selectedReadyOfferKeys.length : publicationTriage.readyCount
                const extraDeselectedCount =
                  offers.length > 0 ? Math.max(0, eligibleReadyOffers.length - selectedReadyOfferKeys.length) : 0
                const effectiveReadyCount =
                  preflightResult &&
                  typeof preflightResult.readyOffersToPublishCount === 'number' &&
                  extraDeselectedCount === 0
                    ? preflightResult.readyOffersToPublishCount
                    : selectedCount
                const deliberatelyDeferredCount =
                  publicationTriage.postponedDeferredCount + extraDeselectedCount
                const hasApprovedOverridesOrUpdates =
                  Object.values(approvedUpdateSourceIds).some(Boolean) ||
                  Object.values(overrideConflictSourceIds).some(Boolean)
                const pfEntries = Array.isArray(preflightResult?.reconciliationSummary?.entries)
                  ? preflightResult.reconciliationSummary.entries
                  : []
                const pfPassed = Boolean(
                  preflightResult && (preflightResult.ready ?? preflightResult.preflightReady ?? false)
                )
                const hasPendingManualExceptions = pfEntries.some(
                  (e: any) =>
                    (e.classification === 'update_candidate' && !approvedUpdateSourceIds[e.sourceOfferId]) ||
                    (e.classification === 'duplicate_conflict' && !overrideConflictSourceIds[e.sourceOfferId])
                )
                const isWprAuthSynchronized =
                  !isWprSessionManifest ||
                  Boolean(
                    readyAuthSnapshot &&
                      readyAuthSnapshot.scopeFingerprint === currentSelectionScopeFingerprint &&
                      readyAuthSnapshot.confirmationToken &&
                      pfPassed &&
                      !hasPendingManualExceptions
                  )
                return (
                  <button
                    type="button"
                    onClick={() => void handleInitiatePublish()}
                    disabled={
                      step4UpstreamBlocked ||
                      isPreflightingPublish ||
                      isPublishing ||
                      hasUnverifiedLeafletMetadata ||
                      (effectiveReadyCount === 0 && !hasApprovedOverridesOrUpdates) ||
                      !isWprAuthSynchronized
                    }
                    className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-xs font-semibold rounded-lg shadow transition-all flex items-center gap-1.5"
                  >
                    {isPreflightingPublish
                      ? '⏳ Checking Readiness...'
                      : isPublishing
                        ? '⏳ Publishing...'
                        : isWprSessionManifest
                          ? `🚀 Publish to ${publishTarget === 'PRODUCTION_UI' ? 'Production' : 'Dev Test'} (${effectiveReadyCount} Ready Offers${deliberatelyDeferredCount > 0 ? ` — ${deliberatelyDeferredCount} Deferred` : ''})`
                          : `🚀 Publish ${effectiveReadyCount} Ready Offers${deliberatelyDeferredCount > 0 ? ` — ${deliberatelyDeferredCount} Deferred` : ''} (${publishTarget === 'PRODUCTION_UI' ? 'Prod' : 'Dev Test'})`}
                  </button>
                )
              })()}
            </div>
          </div>

          {showReadySubsetSelector && eligibleReadyOffers.length > 0 && (
            <div className="p-3 bg-slate-950/80 border border-slate-800 rounded-lg space-y-2 text-[11px]">
              <div className="flex items-center justify-between gap-2">
                <strong className="text-slate-200">
                  Selective Publication Scope ({selectedReadyOfferKeys.length} of {eligibleReadyOffers.length} Ready Offers Selected)
                </strong>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setDeselectedReadyOfferKeys({})}
                    className="px-2 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded"
                  >
                    Select All Ready
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const next: Record<string, boolean> = {}
                      eligibleReadyOffers.forEach((o) => {
                        next[o.batchOfferKey] = true
                      })
                      setDeselectedReadyOfferKeys(next)
                    }}
                    className="px-2 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded"
                  >
                    Clear Selection
                  </button>
                </div>
              </div>
              <div className="text-slate-400">Ctrl+F to find a title, page, or exact source offer ID in this list.</div>
              <div data-wifran-find-scope="ready-subset" className="max-h-72 overflow-y-auto grid grid-cols-1 md:grid-cols-2 gap-1.5">
                {eligibleReadyOffers.map((off) => {
                  const checked = !deselectedReadyOfferKeys[off.batchOfferKey]
                  return (
                    <label
                      key={off.batchOfferKey}
                      className="flex items-center gap-2 p-1.5 rounded bg-slate-900 border border-slate-800 cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) =>
                          setDeselectedReadyOfferKeys((prev) => ({
                            ...prev,
                            [off.batchOfferKey]: !e.target.checked
                          }))
                        }
                      />
                      <span className="min-w-0 flex-1 text-slate-200 break-words">
                        <span className="block">{off.titleEn || off.titleAr || off.sourceOfferId} ({off.promoPrice ?? 'N/A'} SAR)</span>
                        {off.titleEn && off.titleAr && <span className="block text-slate-400" dir="rtl">{off.titleAr}</span>}
                        <span className="block text-[10px] text-cyan-300">Page {off.sourcePage} · <span className="font-mono">{off.sourceOfferId}</span></span>
                      </span>
                    </label>
                  )
                })}
              </div>
            </div>
          )}

          {hasUnverifiedLeafletMetadata && (
            <div className="p-2.5 bg-amber-950/60 border border-amber-700/80 rounded-lg text-xs text-amber-200">
              ⚠ Step 4 Publication Blocked: One or more leaflets still have unverified metadata (retailer, validity dates, or geographic scope). Return to Step 3 Matching &amp; Review first.
            </div>
          )}

          {publishTarget === 'DEVELOPMENT_TEST' &&
            manifest.matchingDatabaseContext &&
            manifest.matchingDatabaseContext !== 'DEVELOPMENT_TEST' && (
              <div className="p-3 bg-amber-950/50 border border-amber-700/80 rounded-lg text-xs text-amber-200">
                CATALOG_ENVIRONMENT_MISMATCH: Matching results were generated against{' '}
                <span className="font-mono font-semibold">{manifest.matchingDatabaseContext}</span>, while publication
                target is <span className="font-mono font-semibold">DEVELOPMENT_TEST</span>. Return to Step 3 to refresh
                matching under Target Reference DB set to DEVELOPMENT_TEST before publishing.
              </div>
            )}

          {isPreflightingPublish && (
            <div className="p-3 bg-indigo-950/40 border border-indigo-700/80 rounded-lg text-xs text-indigo-200 space-y-1">
              <div className="flex items-center justify-between gap-2 font-semibold">
                <span>⏳ Indeterminate Preflight Check (No database writes)</span>
                <span className="font-mono text-[11px] text-indigo-300">Elapsed: {publishElapsedSec}s</span>
              </div>
              <div className="text-[11px] text-indigo-300">
                {preflightProgressStep || 'Awaiting backend read-only database compatibility & reconciliation...'}
              </div>
            </div>
          )}

          {pendingPublishConfirmation && (
            <div
              role="dialog"
              aria-label="Confirm Publication"
              className={`p-4 rounded-xl border-2 space-y-3 ${
                pendingPublishConfirmation.targetContext === 'PRODUCTION_UI'
                  ? 'bg-slate-950 border-amber-500'
                  : 'bg-slate-950 border-cyan-600'
              }`}
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h3 className="text-sm font-bold text-white">Confirm Publication</h3>
                  <p className="text-[11px] text-slate-300 mt-0.5">
                    {pendingPublishConfirmation.targetContext === 'PRODUCTION_UI'
                      ? 'You are about to write to the live Production database and upload approved product images. Confirming authorizes only this single scoped operation.'
                      : 'Review the read-only preflight summary before writing to the Development Test database.'}
                  </p>
                </div>
                <span
                  className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                    pendingPublishConfirmation.targetContext === 'PRODUCTION_UI'
                      ? 'bg-rose-950 border border-rose-700 text-rose-200'
                      : 'bg-cyan-950 border border-cyan-700 text-cyan-200'
                  }`}
                >
                  {pendingPublishConfirmation.targetContext === 'PRODUCTION_UI' ? 'PRODUCTION TARGET' : 'DEV TEST TARGET'}
                </span>
              </div>

              <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-[11px] bg-slate-900/90 border border-slate-800 rounded-lg p-3">
                <div>
                  <span className="text-slate-400">Target database:</span>{' '}
                  <strong className="text-white">
                    {pendingPublishConfirmation.targetContext === 'PRODUCTION_UI' ? 'Production' : 'Development Test'}
                  </strong>
                </div>
                <div className="truncate" title={pendingPublishConfirmation.targetProjectRef}>
                  <span className="text-slate-400">Target project:</span>{' '}
                  <strong className="font-mono text-cyan-300">{pendingPublishConfirmation.targetProjectRef}</strong>
                </div>
                <div>
                  <span className="text-slate-400">Selected offers:</span>{' '}
                  <strong className="font-mono text-white">{pendingPublishConfirmation.selectedOffersCount}</strong>
                </div>
                <div>
                  <span className="text-slate-400">New offers:</span>{' '}
                  <strong className="font-mono text-emerald-300">
                    {pendingPublishConfirmation.preflight?.reconciliationSummary?.newCount ??
                      pendingPublishConfirmation.preflight?.totalOffersToPublish ??
                      pendingPublishConfirmation.selectedOffersCount}
                  </strong>
                </div>
                <div>
                  <span className="text-slate-400">Existing offers to update:</span>{' '}
                  <strong className="font-mono text-amber-300">
                    {pendingPublishConfirmation.preflight?.reconciliationSummary?.updateCandidateCount ?? 0}
                  </strong>
                </div>
                <div>
                  <span className="text-slate-400">Already published/skipped offers:</span>{' '}
                  <strong className="font-mono text-slate-300">
                    {pendingPublishConfirmation.preflight?.alreadyPublishedOffersCount ??
                      pendingPublishConfirmation.preflight?.reconciliationSummary?.alreadyPublishedCount ??
                      0}
                  </strong>
                </div>
                <div>
                  <span className="text-slate-400">Existing catalog product matches:</span>{' '}
                  <strong className="font-mono text-cyan-300">
                    {pendingPublishConfirmation.preflight?.existingProductMatchesCount ?? 0}
                  </strong>
                </div>
                <div>
                  <span className="text-slate-400">New provisional products:</span>{' '}
                  <strong className="font-mono text-indigo-300">
                    {pendingPublishConfirmation.preflight?.newProductsToCreateCount ?? 0}
                  </strong>
                </div>
                <div>
                  <span className="text-slate-400">Non-catalog offers:</span>{' '}
                  <strong className="font-mono text-sky-300">
                    {pendingPublishConfirmation.preflight?.approvedNonCatalogCount ?? 0}
                  </strong>
                </div>
                <div>
                  <span className="text-slate-400">Non-Comparable (Promotion Only / Excluded):</span>{' '}
                  <strong className="font-mono text-sky-300">
                    {publicationTriage.promotionOnlyCount + publicationTriage.excludedCount}
                  </strong>
                </div>
                <div>
                  <span className="text-slate-400">Deliberately Deferred:</span>{' '}
                  <strong className="font-mono text-amber-300">
                    {publicationTriage.postponedDeferredCount}
                  </strong>
                </div>
                <div>
                  <span className="text-slate-400">Item Validation Exceptions:</span>{' '}
                  <strong className="font-mono text-rose-300">
                    {publicationTriage.blockedCount + publicationTriage.needsReviewCount}
                  </strong>
                </div>
                <div>
                  <span className="text-slate-400">Conflicts:</span>{' '}
                  <strong className="font-mono text-rose-300">
                    {pendingPublishConfirmation.preflight?.reconciliationSummary?.duplicateConflictCount ?? 0}
                  </strong>
                </div>
              </div>

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={isPublishing}
                  onClick={handleCancelConfirmation}
                  className="px-3.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold rounded-lg border border-slate-700"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={isPublishing}
                  onClick={() => void handleConfirmAndPublish()}
                  className="px-4 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-xs font-bold rounded-lg shadow"
                >
                  {isPublishing ? 'Publishing...' : 'Confirm & Publish'}
                </button>
              </div>
            </div>
          )}

          {(isPublishing || pubProgressState) && (() => {
            const isFailedOutcome = publicationOutcome?.status === 'failed'
            const isUnknownOutcome =
              publicationOutcome?.status === 'unknown_outcome' ||
              pubProgressState?.stage === 'unknown_outcome'
            const isConfirmedSuccess =
              !isPublishing &&
              !isPreflightingPublish &&
              (publicationOutcome?.status === 'committed' || publicationOutcome?.status === 'noop')
            const icon = isPublishing || isPreflightingPublish
              ? '⏳'
              : isUnknownOutcome
                ? '⚠'
                : isFailedOutcome || pubProgressState?.stage === 'failed'
                  ? '✕'
                  : isConfirmedSuccess
                    ? '✓'
                    : 'ℹ'
            return (
              <div className="p-3.5 bg-slate-950/90 border border-indigo-800/80 rounded-xl space-y-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <strong className="text-indigo-200 flex items-center gap-2">
                    <span>{icon}</span>
                    <span>
                      {pubProgressState?.statusText ||
                        `Publishing to ${publishTarget}...`}
                    </span>
                  </strong>
                  <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-slate-300">
                    <span>Stage: {pubProgressState?.stage || 'working'} ({stageElapsedSec}s)</span>
                    <span>Total: {publishElapsedSec}s</span>
                    {pubProgressState?.totalCount != null && pubProgressState.totalCount > 0 && (
                      <span>
                        {pubProgressState.completedCount ?? 0}/{pubProgressState.totalCount}
                      </span>
                    )}
                    <span>{pubProgressState?.percent ?? (isPublishing ? 10 : 100)}%</span>
                  </div>
                </div>
                {(pubProgressState?.currentItemLabel || pubProgressState?.backendConfirmedAt) && (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400 font-mono">
                    <span>
                      {pubProgressState.currentItemLabel
                        ? `Current Item: ${pubProgressState.currentItemLabel}${pubProgressState.currentPageNumber != null ? ` (p.${pubProgressState.currentPageNumber})` : ''}`
                        : pubProgressState.stage === 'completed'
                          ? 'Publication completed'
                          : pubProgressState.stage === 'failed'
                            ? 'Publication failed'
                            : pubProgressState.stage === 'unknown_outcome'
                              ? 'Outcome unresolved — check reconciliation'
                              : 'Awaiting backend item cursor...'}
                    </span>
                    <span>
                      Last Backend Confirmation:{' '}
                      {pubProgressState.backendConfirmedAt
                        ? new Date(pubProgressState.backendConfirmedAt).toLocaleTimeString()
                        : 'None yet (UI timer active)'}
                    </span>
                  </div>
                )}
                <div className="w-full h-2 bg-slate-800 rounded-full overflow-hidden">
                  <div
                    className={`h-full transition-all duration-300 ${
                      isFailedOutcome || pubProgressState?.stage === 'failed'
                        ? 'bg-rose-500'
                        : isUnknownOutcome
                          ? 'bg-amber-500'
                          : 'bg-indigo-500'
                    }`}
                    style={{ width: `${Math.min(100, Math.max(4, pubProgressState?.percent ?? 8))}%` }}
                  />
                </div>
                {isPublishing && (
                  <p className="text-[11px] text-amber-300/90">
                    ⚠️ Publication commit in progress — navigation and cancellation are locked until database transaction &amp; rollback guards settle cleanly.
                  </p>
                )}
              </div>
            )
          })()}

          {publicationOutcome && (
            <div
              className={`p-3.5 rounded-xl border text-xs space-y-2 ${
                publicationOutcome.status === 'failed'
                  ? 'bg-rose-950/40 border-rose-700/80 text-rose-200'
                  : publicationOutcome.status === 'unknown_outcome' || publicationOutcome.status === 'partial_or_conflicted'
                    ? 'bg-amber-950/40 border-amber-700/80 text-amber-200'
                    : 'bg-emerald-950/35 border-emerald-700/80 text-emerald-200'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <strong>
                  Publication Outcome ({publicationOutcome.targetContext}) — Status: {publicationOutcome.status}
                  {publicationOutcome.transactionOutcome ? ` · ${publicationOutcome.transactionOutcome}` : ''}
                  {publicationOutcome.reconciledAfterLostAck ? ' (Reconciled via Journal)' : ''}
                  {publicationOutcome.publishOperationId ? ` · Op ${publicationOutcome.publishOperationId}` : ''}
                </strong>
                {publicationOutcome.targetProjectRef && (
                  <span className="font-mono text-[10px]">Project: {publicationOutcome.targetProjectRef}</span>
                )}
              </div>
              {publicationOutcome.cleanupStatus && (
                <div className="text-[11px] font-mono text-slate-300">
                  Cleanup / Asset Status: {publicationOutcome.cleanupStatus}
                  {publicationOutcome.unresolvedCleanupObligations && publicationOutcome.unresolvedCleanupObligations.length > 0
                    ? ` (${publicationOutcome.unresolvedCleanupObligations.length} unresolved cleanup obligation(s))`
                    : ''}
                </div>
              )}
              <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-[11px] font-mono">
                <span>Offers inserted: {publicationOutcome.offersInserted}</span>
                <span>Offers updated: {publicationOutcome.offersUpdated}</span>
                <span>Offers skipped: {publicationOutcome.offersSkipped}</span>
                <span>Products created: {publicationOutcome.productsCreated}</span>
                <span>Existing product links reused: {publicationOutcome.existingProductLinksReused}</span>
                <span>Non-catalog offers published: {publicationOutcome.nonCatalogPublished}</span>
                <span>Deferred offers retained: {publicationOutcome.deferredOffersRetained}</span>
                <span>Failed or conflicted offers: {publicationOutcome.failedOrConflictedCount}</span>
              </div>
              {publicationOutcome.performanceSummary && (() => {
                const ps = publicationOutcome.performanceSummary!
                const fmtSec = (ms?: number) => (ms != null ? `${(ms / 1000).toFixed(2)}s` : '—')
                return (
                  <div className="pt-2 border-t border-slate-700/60 space-y-1">
                    <div className="text-[11px] font-semibold text-slate-300">
                      Publication Performance Summary
                      {ps.examinedOffersCount != null && ps.authorizedOffersCount != null
                        ? ` (Examined: ${ps.examinedOffersCount} · Authorized: ${ps.authorizedOffersCount})`
                        : ''}
                    </div>
                    <div className="grid grid-cols-2 md:grid-cols-5 gap-2 text-[11px] font-mono text-slate-300">
                      <span>Total: {fmtSec(ps.totalDurationMs)}</span>
                      <span>Preflight: {fmtSec(ps.preflightDurationMs)}</span>
                      <span>Image Staging: {fmtSec(ps.storageStagingDurationMs)}</span>
                      <span>Product Prep: {fmtSec(ps.productPrepDurationMs)}</span>
                      <span>Offer TX: {fmtSec(ps.offerTxDurationMs)}</span>
                      <span>Commit/Finalization: {fmtSec(ps.commitFinalizationDurationMs ?? ps.finalizationDurationMs)}</span>
                      <span>Images Up/Reuse: {ps.imagesUploaded ?? ps.storageUploadCount ?? 0}/{ps.imagesReused ?? ps.storageDedupReuseCount ?? 0}</span>
                      <span>SQL Round Trips: {ps.totalSqlRoundTrips ?? '—'}</span>
                      <span>Avg/Offer: {ps.avgMsPerOffer != null ? `${ps.avgMsPerOffer}ms` : '—'}</span>
                      <span>Throughput: {ps.offersPerMinute != null ? `${ps.offersPerMinute}/min` : '—'}</span>
                    </div>
                  </div>
                )
              })()}
              {publicationOutcome.errors && publicationOutcome.errors.length > 0 && (
                <div className="text-[11px] text-rose-300">
                  Errors/Conflicts: {publicationOutcome.errors.join(' | ')}
                </div>
              )}
              {publicationOutcome.status === 'failed' && isWprSessionManifest && (
                <div className="pt-1">
                  <button
                    type="button"
                    disabled={isPreflightingPublish || isPublishing}
                    onClick={() => {
                      lastAttemptedPreflightScopeRef.current = null
                      setPublicationOutcome(null)
                      void runPreflightAndMaybePublish({
                        preflightOnlyView: true,
                        targetContextOverride: publishTarget,
                        authorizedOfferKeysOverride: selectedReadyOfferKeys
                      })
                    }}
                    className="px-3 py-1 bg-slate-800 hover:bg-slate-700 text-slate-100 text-[11px] font-semibold rounded border border-slate-600"
                  >
                    🔄 Re-check Preflight
                  </button>
                </div>
              )}
            </div>
          )}

          {publishStatus && (() => {
            const isBlockedOrError = /\b(?:blocked|error|failed)\b/i.test(publishStatus)
            const isWarningOrCancelled = !isBlockedOrError && /\b(?:cancelled|stale|invalidated)\b/i.test(publishStatus)
            const statusClasses = isBlockedOrError
              ? 'bg-rose-950/60 border-rose-700/90 text-rose-200'
              : isWarningOrCancelled
                ? 'bg-amber-950/40 border-amber-700/80 text-amber-200'
                : 'bg-slate-950 border-emerald-800/80 text-emerald-200'
            return (
              <div
                role={isBlockedOrError ? 'alert' : 'status'}
                className={`p-3 border rounded-lg text-xs ${statusClasses}`}
              >
                {publishStatus}
              </div>
            )
          })()}

          {preflightResult && !pendingPublishConfirmation && (() => {
            const pfPassed = Boolean(preflightResult.ready ?? preflightResult.preflightReady ?? false)
            const pfTargetCtx = preflightResult.targetContext || publishTarget
            const pfProjectRef =
              preflightResult.targetProjectRef ||
              preflightResult.schemaReport?.projectRef ||
              (pfTargetCtx === 'PRODUCTION_UI' ? 'swratbmclahjyekouned' : 'DEVELOPMENT_TEST')
            const pfBlockingReasons: string[] = Array.isArray(preflightResult.blockingReasons)
              ? preflightResult.blockingReasons
              : []
            const pfEntries: any[] = Array.isArray(preflightResult.reconciliationSummary?.entries)
              ? preflightResult.reconciliationSummary.entries
              : []
            const manualExceptions = pfEntries.filter(
              (e) =>
                e.classification === 'duplicate_conflict' ||
                (e.classification === 'update_candidate' && !isSafeWprIdentityOnlyUpdate(e))
            )
            const pendingManualExceptionsCount = manualExceptions.filter((e) =>
              e.classification === 'duplicate_conflict'
                ? !overrideConflictSourceIds[e.sourceOfferId]
                : !approvedUpdateSourceIds[e.sourceOfferId]
            ).length
            const autoAuthorizedUpdatesCount = pfEntries.filter(
              (e) => e.classification === 'update_candidate' && isSafeWprIdentityOnlyUpdate(e)
            ).length

            const activeTempGroups = Object.values(manifest?.temporaryProducts || {}).filter(
              (tg: any) => tg?.operatorDecision !== 'rejected'
            ) as any[]
            const wprSupportedNewCount = activeTempGroups.filter(
              (tg) => tg.wprIdentityQuality === 'supported'
            ).length
            const wprProvisionalNewCount = activeTempGroups.filter(
              (tg) => tg.wprIdentityQuality === 'provisional'
            ).length
            const hasWprQualitySplit = wprSupportedNewCount + wprProvisionalNewCount > 0

            let totalAssociationLinks = 0
            const distinctExistingProdIds = new Set<string>()
            for (const prop of proposalsList) {
              const wr = (prop as any)?.wprResolution
              if (!wr || wr.autoExcludedNonItem || wr.status === 'non_item') continue
              const memberLinks = Array.isArray(wr.memberLinks) ? wr.memberLinks : []
              totalAssociationLinks += memberLinks.length
              for (const ml of memberLinks) {
                if (ml?.targetKind === 'existing' && ml?.existingProductId) {
                  distinctExistingProdIds.add(String(ml.existingProductId))
                }
              }
              if (memberLinks.length === 0 && prop.decision === 'existing' && prop.matchedProductId) {
                distinctExistingProdIds.add(String(prop.matchedProductId))
              }
            }

            const newOffersCount =
              preflightResult.reconciliationSummary?.newCount ??
              preflightResult.totalOffersToPublish ??
              publicationTriage.readyToPublishCount
            const updateOffersCount = preflightResult.reconciliationSummary?.updateCandidateCount ?? 0
            const enrichmentOnlyCount =
              preflightResult.alreadyPublishedOffersCount ??
              preflightResult.reconciliationSummary?.alreadyPublishedCount ??
              0

            return (
              <div
                aria-label="Database Preflight Summary"
                className={`p-3.5 rounded-xl border text-xs space-y-2.5 ${
                  pfPassed
                    ? 'bg-slate-950/90 border-emerald-700/80 text-slate-200'
                    : 'bg-rose-950/35 border-rose-700/80 text-rose-200'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong className={pfPassed ? 'text-emerald-300' : 'text-rose-300'}>
                      {pfPassed
                        ? '✓ Database Preflight Passed (Read-Only)'
                        : '✕ Database Preflight Blocked (Zero Writes)'}
                    </strong>
                    <span className="font-mono text-[11px] px-2 py-0.5 rounded bg-slate-900 border border-slate-700 text-cyan-300">
                      Target DB: {pfTargetCtx === 'PRODUCTION_UI' ? 'Production' : 'Development Test'} ({pfProjectRef})
                    </span>
                  </div>
                  <span className="font-mono text-[10px] text-slate-400">
                    Schema Check: {pfPassed ? 'Compatible' : 'Action Required'}
                  </span>
                </div>

                {isWprSessionManifest ? (
                  <details open={false} className="bg-slate-900/60 border border-slate-800 rounded-lg p-2.5">
                    <summary className="cursor-pointer select-none text-[11px] font-semibold text-slate-300 flex flex-wrap items-center justify-between gap-2">
                      <span>📋 Advanced Catalog &amp; Publication Breakdown</span>
                      <span className="font-mono text-slate-400">
                        New Offers: {newOffersCount} · Blocking Operations: {pfBlockingReasons.length}
                      </span>
                    </summary>
                    <div className="mt-2 grid grid-cols-2 md:grid-cols-4 gap-2 text-[11px] bg-slate-900/80 border border-slate-800 rounded-lg p-2.5">
                      <div>
                        <span className="text-slate-400">New Offers:</span>{' '}
                        <strong className="font-mono text-emerald-300">{newOffersCount}</strong>
                      </div>
                      <div>
                        <span className="text-slate-400">Existing Offer Updates:</span>{' '}
                        <strong className="font-mono text-amber-300">{updateOffersCount}</strong>
                        {updateOffersCount > 0 && (
                          <span className="text-[10px] text-slate-400 ml-1">
                            ({autoAuthorizedUpdatesCount} auto)
                          </span>
                        )}
                      </div>
                      <div>
                        <span className="text-slate-400">Catalog Enrichment Only:</span>{' '}
                        <strong className="font-mono text-cyan-300">{enrichmentOnlyCount}</strong>
                      </div>
                      <div>
                        <span className="text-slate-400">Genuine Exceptions:</span>{' '}
                        <strong
                          className={`font-mono ${pendingManualExceptionsCount > 0 ? 'text-amber-300' : 'text-emerald-300'}`}
                        >
                          {manualExceptions.length}
                        </strong>
                      </div>
                      <div>
                        <span className="text-slate-400">New Supported Products:</span>{' '}
                        <strong className="font-mono text-indigo-300">
                          {hasWprQualitySplit ? wprSupportedNewCount : (preflightResult.newProductsToCreateCount ?? 0)}
                        </strong>
                      </div>
                      <div>
                        <span className="text-slate-400">New Provisional Products:</span>{' '}
                        <strong className="font-mono text-sky-300">
                          {hasWprQualitySplit ? wprProvisionalNewCount : 0}
                        </strong>
                      </div>
                      <div>
                        <span className="text-slate-400">Product Associations:</span>{' '}
                        <strong className="font-mono text-cyan-300">
                          {totalAssociationLinks > 0
                            ? totalAssociationLinks
                            : (preflightResult.existingProductMatchesCount ?? 0)}
                        </strong>
                        {distinctExistingProdIds.size > 0 && (
                          <span className="text-[10px] text-slate-400 ml-1">
                            ({distinctExistingProdIds.size} existing products)
                          </span>
                        )}
                      </div>
                      <div>
                        <span className="text-slate-400">Blocking Issues:</span>{' '}
                        <strong className={`font-mono ${pfBlockingReasons.length > 0 ? 'text-rose-300' : 'text-emerald-300'}`}>
                          {pfBlockingReasons.length}
                        </strong>
                      </div>
                    </div>
                  </details>
                ) : (
                  <div className="grid grid-cols-2 md:grid-cols-6 gap-2 text-[11px] bg-slate-900/80 border border-slate-800 rounded-lg p-2.5">
                    <div>
                      <span className="text-slate-400">Offers to Publish:</span>{' '}
                      <strong className="font-mono text-emerald-300">
                        {preflightResult.totalOffersToPublish ?? preflightResult.reconciliationSummary?.newCount ?? publicationTriage.readyToPublishCount}
                      </strong>
                    </div>
                    <div>
                      <span className="text-slate-400">Catalog Matches:</span>{' '}
                      <strong className="font-mono text-cyan-300">
                        {preflightResult.existingProductMatchesCount ?? 0}
                      </strong>
                    </div>
                    <div>
                      <span className="text-slate-400">New Products:</span>{' '}
                      <strong className="font-mono text-indigo-300">
                        {preflightResult.newProductsToCreateCount ?? 0}
                      </strong>
                    </div>
                    <div>
                      <span className="text-slate-400">Already Published:</span>{' '}
                      <strong className="font-mono text-slate-300">
                        {preflightResult.alreadyPublishedOffersCount ?? preflightResult.reconciliationSummary?.alreadyPublishedCount ?? 0}
                      </strong>
                    </div>
                    <div>
                      <span className="text-slate-400">Deferred / Held:</span>{' '}
                      <strong className="font-mono text-amber-300">
                        {preflightResult.deferredOffersCount ?? publicationTriage.deferredCount}
                      </strong>
                    </div>
                    <div>
                      <span className="text-slate-400">Blocking Issues:</span>{' '}
                      <strong className={`font-mono ${pfBlockingReasons.length > 0 ? 'text-rose-300' : 'text-emerald-300'}`}>
                        {pfBlockingReasons.length}
                      </strong>
                    </div>
                  </div>
                )}

                {pfBlockingReasons.length > 0 && (
                  <ul className="list-disc pl-5 space-y-1 text-[11px] text-rose-200">
                    {pfBlockingReasons.map((reason, idx) => (
                      <li key={idx}>{reason}</li>
                    ))}
                  </ul>
                )}
              </div>
            )
          })()}

          {preflightResult?.reconciliationSummary && (() => {
            const recEntries: any[] = Array.isArray(preflightResult.reconciliationSummary.entries)
              ? preflightResult.reconciliationSummary.entries
              : []
            const manualReviewEntries = recEntries.filter(
              (e) =>
                e.classification === 'duplicate_conflict' ||
                (e.classification === 'update_candidate' && !isSafeWprIdentityOnlyUpdate(e))
            )
            const autoAuthorizedEntries = recEntries.filter(
              (e) => e.classification === 'update_candidate' && isSafeWprIdentityOnlyUpdate(e)
            )
            const renderReconciliationEntryCard = (entry: any, isAutoSafe: boolean) => {
              const matchedOffer = offers.find(
                (o) =>
                  o.sourceOfferId === entry.sourceOfferId ||
                  (entry.batchOfferKey && o.batchOfferKey === entry.batchOfferKey)
              )
              const cropUrl = getLocalImageUrl(
                matchedOffer?.offerCardCropPath || matchedOffer?.productThumbCropPath
              )
              const primaryTitle =
                matchedOffer?.titleEn || matchedOffer?.titleAr || entry.sourceOfferId
              const secondaryTitle =
                matchedOffer?.titleEn && matchedOffer?.titleAr ? matchedOffer.titleAr : null
              const leafletLabel =
                matchedOffer?.sourceFileName || matchedOffer?.leafletId || 'Unknown leaflet'
              const diffs: any[] = Array.isArray(entry.fieldDiffs) ? entry.fieldDiffs : []
              const formatDiffVal = (val: unknown) =>
                val === null || val === undefined || val === '' ? 'Not set' : String(val)

              return (
                <div
                  key={entry.sourceOfferId}
                  className={`p-3 rounded-lg border space-y-2 text-[11px] ${
                    isAutoSafe
                      ? 'bg-slate-900/70 border-slate-800'
                      : entry.classification === 'duplicate_conflict'
                        ? 'bg-rose-950/25 border-rose-800/80'
                        : 'bg-amber-950/25 border-amber-700/80'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3 flex-wrap">
                    <div className="flex items-start gap-3 flex-1 min-w-[220px]">
                      <div className="w-12 h-12 bg-slate-950 border border-slate-800 rounded overflow-hidden flex items-center justify-center shrink-0">
                        {cropUrl ? (
                          <img src={cropUrl} alt="" className="w-full h-full object-contain" />
                        ) : (
                          <span className="text-[9px] text-slate-600">No Crop</span>
                        )}
                      </div>
                      <div className="space-y-0.5 min-w-0">
                        <div className="text-xs font-semibold text-white">{primaryTitle}</div>
                        {secondaryTitle && (
                          <div className="text-[11px] text-slate-300">{secondaryTitle}</div>
                        )}
                        <div className="text-[10px] text-slate-400">
                          {matchedOffer?.supermarketName || 'Retailer'} • {leafletLabel} • Page{' '}
                          {matchedOffer?.sourcePage ?? '—'}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 flex-wrap">
                      {(matchedOffer?.offerCardCropPath || matchedOffer?.productThumbCropPath) && (
                        <button
                          type="button"
                          onClick={() =>
                            setInspectCropOffer({
                              title: matchedOffer.titleAr || matchedOffer.titleEn || entry.sourceOfferId,
                              retailer: matchedOffer.supermarketName || 'Unknown',
                              sourcePage: matchedOffer.sourcePage || 1,
                              sourceOfferId: matchedOffer.sourceOfferId,
                              offerCardCropPath: matchedOffer.offerCardCropPath || null,
                              productThumbCropPath: matchedOffer.productThumbCropPath || null,
                              originalPageImagePath: matchedOffer.originalPageImagePath || null
                            })
                          }
                          className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded border border-slate-700 text-[10px] font-semibold"
                        >
                          View Crop
                        </button>
                      )}
                      {entry.classification === 'update_candidate' ? (
                        <label
                          className={`flex items-center gap-1.5 cursor-pointer font-semibold ${
                            isAutoSafe ? 'text-emerald-300' : 'text-amber-300'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={Boolean(approvedUpdateSourceIds[entry.sourceOfferId])}
                            onChange={(e) => {
                              if (publicationOutcome?.status === 'failed') {
                                setPublicationOutcome(null)
                              }
                              setApprovedUpdateSourceIds((prev) => ({
                                ...prev,
                                [entry.sourceOfferId]: e.target.checked
                              }))
                            }}
                          />
                          <span>
                            {isAutoSafe
                              ? 'Auto-Authorized Safe WPR Update'
                              : 'Approve Update (Commercial / Review Required)'}
                          </span>
                        </label>
                      ) : (
                        <label className="flex items-center gap-1.5 text-rose-300 cursor-pointer font-semibold">
                          <input
                            type="checkbox"
                            checked={Boolean(overrideConflictSourceIds[entry.sourceOfferId])}
                            onChange={(e) => {
                              if (publicationOutcome?.status === 'failed') {
                                setPublicationOutcome(null)
                              }
                              setOverrideConflictSourceIds((prev) => ({
                                ...prev,
                                [entry.sourceOfferId]: e.target.checked
                              }))
                            }}
                          />
                          <span>Override Logical Conflict</span>
                        </label>
                      )}
                    </div>
                  </div>

                  {entry.reason && <div className="text-slate-300">{entry.reason}</div>}

                  {diffs.length > 0 && (
                    <div className="space-y-1 bg-slate-950/60 border border-slate-800/80 rounded p-2">
                      {diffs.map((d: any, idx: number) =>
                        isWprSessionManifest ? (
                          <div key={idx} className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                            <span className="text-slate-300 font-medium">
                              {formatWprDiffFieldLabel(d.field)}
                            </span>
                            <span className="font-mono text-slate-200">
                              {formatDiffVal(d.before)} →{' '}
                              <span className={isAutoSafe ? 'text-emerald-300' : 'text-amber-300'}>
                                {formatDiffVal(d.after)}
                              </span>
                            </span>
                          </div>
                        ) : (
                          <div key={idx} className="text-[10px] font-mono text-slate-300">
                            {`${d.field}: ${formatDiffVal(d.before)} → ${formatDiffVal(d.after)}`}
                          </div>
                        )
                      )}
                    </div>
                  )}

                  <details className="text-[10px] text-slate-400">
                    <summary className="cursor-pointer select-none hover:text-slate-200">
                      Technical IDs &amp; Raw Classification
                    </summary>
                    <div className="mt-1 font-mono text-slate-400 break-all space-y-0.5 pl-2 border-l border-slate-800">
                      <div>Classification: {entry.classification}</div>
                      <div>Source Offer ID: {entry.sourceOfferId}</div>
                      {entry.existingOfferId && <div>Existing DB Offer ID: {entry.existingOfferId}</div>}
                    </div>
                  </details>
                </div>
              )
            }

            return (
              <div className="p-3 bg-slate-950/85 border border-cyan-800/70 rounded-lg text-xs space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <strong className="text-cyan-200">
                    🗄️ Pre-Publication Database Reconciliation ({isWprSessionManifest ? (publishTarget === 'PRODUCTION_UI' ? 'Production' : 'Development Test') : publishTarget})
                  </strong>
                  <div className="flex flex-wrap gap-2 font-mono text-[11px]">
                    <span className="text-emerald-300">
                      New: {preflightResult.reconciliationSummary.newCount}
                    </span>
                    <span className="text-cyan-300">
                      {isWprSessionManifest ? 'Enrichment Only' : 'Already Published (No-Op)'}:{' '}
                      {preflightResult.reconciliationSummary.alreadyPublishedCount}
                    </span>
                    <span className="text-amber-300">
                      Updates: {preflightResult.reconciliationSummary.updateCandidateCount}
                    </span>
                    <span className="text-rose-300">
                      Conflicts: {preflightResult.reconciliationSummary.duplicateConflictCount}
                    </span>
                  </div>
                </div>

                {manualReviewEntries.length > 0 && (
                  <div className="space-y-2">
                    <div className="text-[11px] font-semibold text-amber-300">
                      ⚠ Genuine Exceptions Requiring Review ({manualReviewEntries.length})
                    </div>
                    {manualReviewEntries.map((entry) => renderReconciliationEntryCard(entry, false))}
                  </div>
                )}

                {manualReviewEntries.length === 0 && isWprSessionManifest && (
                  <div className="text-[11px] text-emerald-300">
                    ✓ Zero manual exceptions or conflicts require review before publishing.
                  </div>
                )}

                {autoAuthorizedEntries.length > 0 && (
                  <details className="rounded-lg border border-slate-800 bg-slate-900/50 p-2.5">
                    <summary className="cursor-pointer select-none text-[11px] font-semibold text-emerald-300">
                      ✓ {autoAuthorizedEntries.length} Auto-Authorized Safe Update(s) — identity, taxonomy, associations &amp; missing unit-price backfill (click to inspect)
                    </summary>
                    <div className="mt-2 space-y-2">
                      {autoAuthorizedEntries.map((entry) => renderReconciliationEntryCard(entry, true))}
                    </div>
                  </details>
                )}
              </div>
            )
          })()}

          {/* COLLAPSED ADVANCED: CATALOG & MATCHING INSPECTOR */}
          <details open={false} className="rounded-xl border border-slate-800 bg-slate-950/60 p-3 space-y-3">
            <summary className="cursor-pointer select-none text-xs font-semibold text-slate-300 flex flex-wrap items-center justify-between gap-2">
              <span>🔬 Advanced: Catalog Matching &amp; Group Inspector</span>
              <span className="font-mono text-[11px] text-slate-400">
                {existingMatches.length} Existing · {temporaryGroups.length} Provisional · {unresolvedMatches.length} Unresolved
              </span>
            </summary>
            <div className="mt-3 space-y-3">
              <div className="flex flex-wrap items-center gap-2 border-b border-slate-800 pb-2">
                <button
                  type="button"
                  onClick={() => setActiveTab('existing')}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-all ${
                    activeTab === 'existing'
                      ? 'bg-indigo-600 text-white'
                      : 'text-slate-400 hover:text-white hover:bg-slate-800'
                  }`}
                >
                  Existing Matches ({viewMode === 'grouped' ? groupedView.verifiedGroups.length : existingMatches.length})
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('temporary')}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-all ${
                    activeTab === 'temporary'
                      ? 'bg-indigo-600 text-white'
                      : 'text-slate-400 hover:text-white hover:bg-slate-800'
                  }`}
                >
                  New Product Groups ({viewMode === 'grouped' ? groupedView.provisionalGroups.length : temporaryGroups.length})
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('unresolved')}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-all ${
                    activeTab === 'unresolved'
                      ? 'bg-indigo-600 text-white'
                      : 'text-slate-400 hover:text-white hover:bg-slate-800'
                  }`}
                >
                  Unresolved ({unresolvedMatches.length})
                </button>
                <div className="inline-flex rounded-md border border-slate-700 bg-slate-950 p-0.5 ml-2">
                  <button
                    type="button"
                    onClick={() => setViewMode('grouped')}
                    className={`px-2 py-1 text-[11px] font-semibold rounded ${
                      viewMode === 'grouped' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    Grouped Cross-Retailer
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewMode('offers')}
                    className={`px-2 py-1 text-[11px] font-semibold rounded ${
                      viewMode === 'offers' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    Offer-Level
                  </button>
                </div>
              </div>

          {/* TAB 1: READ-ONLY EXISTING MATCHES */}
          {activeTab === 'existing' && (
            <div className="space-y-3">
              {viewMode === 'grouped' ? (
                groupedView.verifiedGroups.length === 0 ? (
                  <p className="text-xs text-slate-500 italic py-6 text-center">No existing catalog matches found.</p>
                ) : (
                  groupedView.verifiedGroups.map((grp) => renderCrossRetailerGroupCard(grp))
                )
              ) : existingMatches.length === 0 ? (
                <p className="text-xs text-slate-500 italic py-6 text-center">No existing catalog matches found.</p>
              ) : (
                existingMatches.map((p) => {
                  const offer = offers.find((o) => o.batchOfferKey === p.batchOfferKey)
                  const cand = p.matchedProduct
                  return (
                    <div
                      key={p.batchOfferKey}
                      className="p-3 bg-slate-950/80 border border-slate-800 rounded-lg flex items-center justify-between gap-4"
                    >
                      <div className="flex items-center gap-3 w-1/2">
                        <div className="w-12 h-12 bg-slate-900 border border-slate-800 rounded overflow-hidden flex items-center justify-center shrink-0">
                          {offer?.productThumbCropPath ? (
                            <img
                              src={getLocalImageUrl(offer.productThumbCropPath)!}
                              alt=""
                              className="w-full h-full object-contain"
                            />
                          ) : (
                            <span className="text-[9px] text-slate-600">No Img</span>
                          )}
                        </div>
                        <div>
                          <div className="text-xs font-bold text-white">{offer?.titleAr}</div>
                          <div className="text-[11px] text-slate-400 truncate">{offer?.titleEn}</div>
                          <div className="flex items-center gap-2 mt-1 text-[10px]">
                            <span className="text-amber-400 font-semibold">{offer?.brand || 'No brand'}</span>
                            <span className="text-slate-500">•</span>
                            <span className="text-slate-300">
                              {offer?.each_size_value} {offer?.each_size_unit}
                            </span>
                            <span className="text-slate-500">•</span>
                            <span className="text-indigo-400 font-mono">{offer?.supermarketName}</span>
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-3 w-2/5 border-l border-slate-800 pl-4">
                        <div className="w-12 h-12 bg-slate-900 border border-slate-800 rounded overflow-hidden flex items-center justify-center shrink-0">
                          {cand?.imageUrl ? (
                            <img src={cand.imageUrl} alt="" className="w-full h-full object-contain" />
                          ) : (
                            <span className="text-[9px] text-slate-600">Catalog</span>
                          )}
                        </div>
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-bold text-cyan-300">
                              {cand?.nameEn || cand?.nameAr || `Product #${p.matchedProductId}`}
                            </span>
                            <span className="font-mono text-[10px] px-1.5 py-0.2 bg-cyan-950 border border-cyan-800 text-cyan-300 rounded">
                              ID: {p.matchedProductId}
                            </span>
                          </div>
                          <div className="text-[10px] text-slate-400 mt-0.5">
                            {cand?.brand} | {cand?.sizeValue} {cand?.sizeUnit} | Pack {cand?.packCount || 1}
                          </div>
                          <div className="text-[9px] text-emerald-400 mt-0.5">
                            Method: {p.matchMethod} ({p.confidence} confidence) • {p.operatorDecision}
                          </div>
                        </div>
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          )}

          {/* TAB 2: READ-ONLY NEW PROVISIONAL GROUPS */}
          {activeTab === 'temporary' && (
            <div className="space-y-3">
              {viewMode === 'grouped' ? (
                groupedView.provisionalGroups.length === 0 ? (
                  <p className="text-xs text-slate-500 italic py-6 text-center">No new temporary products identified.</p>
                ) : (
                  groupedView.provisionalGroups.map((grp) => renderCrossRetailerGroupCard(grp))
                )
              ) : temporaryGroups.length === 0 ? (
                <p className="text-xs text-slate-500 italic py-6 text-center">No new temporary products identified.</p>
              ) : (
                temporaryGroups.map((grp) => (
                  <div
                    key={grp.temporaryId}
                    className="p-4 bg-slate-950/80 border border-indigo-950 rounded-xl space-y-3"
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-xs px-2.5 py-0.5 bg-indigo-950 border border-indigo-800 text-indigo-300 rounded font-semibold">
                          {grp.temporaryId}
                        </span>
                        <h4 className="text-sm font-bold text-white">
                          {grp.productNameEn || grp.productNameAr}
                        </h4>
                        <span className="text-xs text-amber-400 font-semibold">({grp.brandNameEn || grp.brandKey})</span>
                      </div>
                      <span className="font-mono text-[10px] px-2 py-0.5 bg-slate-900 border border-slate-700 text-slate-300 rounded">
                        Decision: {grp.operatorDecision}
                      </span>
                    </div>

                    <div className="grid grid-cols-4 gap-2 text-xs bg-slate-900/60 p-2.5 rounded-lg border border-slate-800">
                      <div>
                        <span className="text-[10px] text-slate-500">Size / Pack:</span>
                        <p className="text-white font-medium">
                          {grp.eachSizeValue || 'N/A'} {grp.eachSizeUnit || ''} (Pack: {grp.innerPackCount || 1})
                        </p>
                      </div>
                      <div>
                        <span className="text-[10px] text-slate-500">Fat Content / Variant:</span>
                        <p className="text-white font-medium">{grp.fatContent || grp.variantOrFlavor || 'Standard'}</p>
                      </div>
                      <div>
                        <span className="text-[10px] text-slate-500">Retailers Represented:</span>
                        <p className="text-indigo-300 font-medium">{grp.retailers.join(', ') || 'N/A'}</p>
                      </div>
                      <div>
                        <span className="text-[10px] text-slate-500">Member Offers:</span>
                        <p className="text-amber-400 font-bold">{grp.sourceOfferKeys.length} offers</p>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {/* TAB 3: READ-ONLY UNRESOLVED / NON-CATALOG SUMMARY */}
          {activeTab === 'unresolved' && (
            <div className="space-y-3">
              {unresolvedMatches.length === 0 ? (
                <p className="text-xs text-slate-500 italic py-6 text-center">Zero unresolved products.</p>
              ) : (
                unresolvedMatches.map((p) => {
                  const offer = offers.find((o) => o.batchOfferKey === p.batchOfferKey)
                  const approval = manifest?.nonCatalogApprovals?.[p.batchOfferKey]
                  const assessment = assessOfferPublicationOutcome({
                    offer: offer || { batchOfferKey: p.batchOfferKey },
                    proposal: p,
                    temporaryProducts: manifest?.temporaryProducts,
                    approval
                  })
                  const promoLabel = [
                    offer?.promoPrice != null ? `${offer.promoPrice} SAR` : 'Price missing',
                    offer?.originalPrice != null ? `(was ${offer.originalPrice})` : null,
                    offer?.promotion_mechanic || offer?.promoNotes || null,
                    offer?.offerStartDate && offer?.offerEndDate
                      ? `${offer.offerStartDate} → ${offer.offerEndDate}`
                      : 'Dates missing',
                    offer?.locationScope || 'national'
                  ]
                    .filter(Boolean)
                    .join(' • ')

                  return (
                    <div
                      key={p.batchOfferKey}
                      className="p-3 bg-slate-950/80 border border-amber-950 rounded-lg flex items-start justify-between gap-4 flex-wrap"
                    >
                      <div className="space-y-1 flex-1 min-w-[260px]">
                        <div className="text-xs font-bold text-white">{offer?.titleAr || '(No Arabic title)'}</div>
                        <div className="text-[11px] text-slate-400">{offer?.titleEn || '(No English title)'}</div>
                        <div className="text-[10px] text-cyan-300 font-mono">{promoLabel}</div>
                        <div className="text-[10px] text-slate-300">
                          Identity: <span className="font-mono text-amber-300">{assessment.catalogMatchStatus}</span> •{' '}
                          {assessment.unresolvedReason}
                        </div>
                        <div className="flex items-center gap-2 flex-wrap pt-0.5">
                          <span
                            className={`px-2 py-0.5 text-[10px] rounded font-semibold border ${
                              assessment.outcome === 'approved_non_catalog'
                                ? 'bg-emerald-950 text-emerald-300 border-emerald-800'
                                : assessment.isSafeForNonCatalogPublication
                                  ? 'bg-sky-950 text-sky-300 border-sky-800'
                                  : 'bg-rose-950 text-rose-300 border-rose-800'
                            }`}
                          >
                            {assessment.outcome === 'approved_non_catalog'
                              ? `Approved Non-Catalog (${assessment.category || 'grocery'})`
                              : assessment.isSafeForNonCatalogPublication
                                ? `Safe for Non-Catalog (${assessment.category || 'grocery'})`
                                : 'Blocked — Corrections Required'}
                          </span>
                        </div>
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          )}
            </div>
          </details>
        </div>
      )}

      {inspectCropOffer && (
        <div className="fixed inset-0 bg-black/80 flex items-center justify-center z-50 p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-xl max-w-3xl w-full p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <div>
                <h3 className="text-sm font-bold text-white">{inspectCropOffer.title}</h3>
                <p className="text-xs text-slate-400">
                  {inspectCropOffer.retailer} • Page {inspectCropOffer.sourcePage} •{' '}
                  <span className="font-mono">{inspectCropOffer.sourceOfferId}</span>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setInspectCropOffer(null)}
                className="px-3 py-1 bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 rounded border border-slate-700"
              >
                Close
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="bg-slate-950 border border-slate-800 rounded-lg p-3 space-y-2">
                <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
                  Offer Card Evidence Crop
                </span>
                <div className="h-56 flex items-center justify-center bg-black/40 rounded overflow-hidden">
                  {getLocalImageUrl(inspectCropOffer.offerCardCropPath) ? (
                    <img
                      src={getLocalImageUrl(inspectCropOffer.offerCardCropPath)!}
                      alt="Offer Card Crop"
                      className="max-h-full max-w-full object-contain"
                    />
                  ) : (
                    <span className="text-xs text-slate-500 italic">No offer card crop</span>
                  )}
                </div>
              </div>

              <div className="bg-slate-950 border border-slate-800 rounded-lg p-3 space-y-2">
                <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
                  Product Thumbnail Crop
                </span>
                <div className="h-56 flex items-center justify-center bg-black/40 rounded overflow-hidden">
                  {getLocalImageUrl(inspectCropOffer.productThumbCropPath) ? (
                    <img
                      src={getLocalImageUrl(inspectCropOffer.productThumbCropPath)!}
                      alt="Product Thumb Crop"
                      className="max-h-full max-w-full object-contain"
                    />
                  ) : (
                    <span className="text-xs text-slate-500 italic">No product thumbnail</span>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
      <LiveActivityTraceDrawer
        isOpen={showLiveTraceDrawer}
        onClose={() => setShowLiveTraceDrawer(false)}
        batchId={batchId}
        isRunning={isPublishing || isPreflightingPublish}
      />
    </div>
  )
}
