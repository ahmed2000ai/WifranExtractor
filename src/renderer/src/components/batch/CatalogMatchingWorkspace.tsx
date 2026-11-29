import React, { useState, useEffect, useMemo } from 'react'
import { useEscapeToClose } from '../../hooks/useEscapeToClose'
import type {
  MatchingRunManifest,
  MatchingProgressEvent,
  RetryFailedPreflightSummary,
  OperatorDecisionStatus,
  NonCatalogEligibilityCategory
} from '../../../../shared/types/catalogMatching'
import { assessOfferPublicationOutcome } from '../../../../shared/utils/nonCatalogPublicationPolicy'
import {
  buildCrossRetailerGroups,
  type CrossRetailerOfferRow,
  type CrossRetailerProductGroup
} from '../../../../shared/utils/crossRetailerGrouping'
import type { UnifiedBatchOffer } from '../../../../shared/types/batchExtraction'

interface CatalogMatchingWorkspaceProps {
  batchId: string
  offers: UnifiedBatchOffer[]
  targetDatabaseContext: 'PRODUCTION_UI' | 'DEVELOPMENT_TEST'
  externalManifest?: MatchingRunManifest | null
  onManifestUpdated?: (manifest: MatchingRunManifest | null) => void
  onBatchUpdated?: () => Promise<void> | void
}

function formatDurationMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000))
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return mins > 0 ? `${mins}m ${secs}s (${(ms / 1000).toFixed(1)}s)` : `${(ms / 1000).toFixed(1)}s`
}

export const CatalogMatchingWorkspace: React.FC<CatalogMatchingWorkspaceProps> = ({
  batchId,
  offers,
  targetDatabaseContext,
  externalManifest,
  onManifestUpdated,
  onBatchUpdated
}) => {
  const [manifest, setManifest] = useState<MatchingRunManifest | null>(externalManifest ?? null)
  const [retrySummary, setRetrySummary] = useState<RetryFailedPreflightSummary | null>(null)
  const [isMatching, setIsMatching] = useState<boolean>(false)
  const [isRefreshingDeterministic, setIsRefreshingDeterministic] = useState<boolean>(false)
  const [progressText, setProgressText] = useState<string>('')
  const [progressPercent, setProgressPercent] = useState<number>(0)
  const [liveProgress, setLiveProgress] = useState<MatchingProgressEvent | null>(null)
  const [runStartClientMs, setRunStartClientMs] = useState<number | null>(null)
  const [reqStartClientMs, setReqStartClientMs] = useState<number | null>(null)
  const [elapsedTickMs, setElapsedTickMs] = useState<number>(0)
  const [reqElapsedTickMs, setReqElapsedTickMs] = useState<number>(0)
  const [controlFeedback, setControlFeedback] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<'existing' | 'temporary' | 'unresolved' | 'cross_retailer'>('existing')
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

  useEffect(() => {
    if (externalManifest !== undefined) {
      setManifest(externalManifest)
      if (externalManifest?.status === 'running') {
        setIsMatching(true)
      }
    }
  }, [externalManifest])

  const syncManifestState = (next: MatchingRunManifest | null) => {
    setManifest(next)
    onManifestUpdated?.(next)
  }

  const refreshStatusAndSummaries = async () => {
    try {
      const [currentManifest, currentRetry] = await Promise.all([
        window.wifranExtractor.matching.getStatus?.(batchId) ?? Promise.resolve(null),
        window.wifranExtractor.matching.getRetryFailedSummary?.(batchId) ?? Promise.resolve(null)
      ])
      syncManifestState(currentManifest)
      setRetrySummary(currentRetry)
      if (currentManifest?.status === 'running') {
        setIsMatching(true)
      } else {
        setIsMatching(false)
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to load matching status.')
    }
  }

  useEffect(() => {
    let unmounted = false
    void refreshStatusAndSummaries()

    const unsubProgress = window.wifranExtractor.matching.onProgress?.((data) => {
      if (unmounted || data.batchId !== batchId) return
      setProgressText(data.statusText)
      setProgressPercent(data.percent)
      setLiveProgress(data)
      if (
        data.phase === 'Completed' ||
        data.phase === 'Paused' ||
        data.phase === 'Cancelled' ||
        data.phase === 'Failed'
      ) {
        setIsMatching(false)
        setReqStartClientMs(null)
        setReqElapsedTickMs(data.currentRequestElapsedMs || 0)
        void refreshStatusAndSummaries()
        void onBatchUpdated?.()
      } else {
        setIsMatching(true)
        if (data.phase === 'Waiting for Gemini / Flex processing') {
          setReqStartClientMs(Date.now() - (data.currentRequestElapsedMs || 0))
        } else if (data.phase === 'Saving checkpoint') {
          setReqStartClientMs(null)
          setReqElapsedTickMs(data.currentRequestElapsedMs || 0)
        }
      }
    })

    return () => {
      unmounted = true
      unsubProgress?.()
    }
  }, [batchId])

  useEffect(() => {
    if (!isMatching || runStartClientMs === null) return
    const intervalId = setInterval(() => {
      const now = Date.now()
      setElapsedTickMs(now - runStartClientMs)
      if (reqStartClientMs !== null) {
        setReqElapsedTickMs(now - reqStartClientMs)
      }
    }, 1000)
    return () => clearInterval(intervalId)
  }, [isMatching, runStartClientMs, reqStartClientMs])

  const handleDeterministicRefresh = async () => {
    if (!window.wifranExtractor.matching.refreshDeterministic) return
    setIsRefreshingDeterministic(true)
    setError(null)
    setControlFeedback(null)
    try {
      const updated = await window.wifranExtractor.matching.refreshDeterministic(batchId)
      syncManifestState(updated)
      setControlFeedback('Refreshed catalog candidates & deterministic matches cleanly ($0.0000 AI cost).')
      await onBatchUpdated?.()
    } catch (err: any) {
      setError(`Deterministic refresh failed: ${err?.message || String(err)}`)
    } finally {
      setIsRefreshingDeterministic(false)
    }
  }

  const handleResumePendingMatching = async () => {
    setIsMatching(true)
    setError(null)
    setControlFeedback(null)
    setRunStartClientMs(Date.now())
    setElapsedTickMs(0)
    setReqElapsedTickMs(0)
    setProgressText('Resuming pending matching requests using Step 1 batch budget & $0.50 matching cap...')
    setProgressPercent(5)
    try {
      const result = await window.wifranExtractor.matching.start({
        batchId,
        mode: 'resume',
        approvedByOperator: true,
        targetDatabaseContext
      })
      syncManifestState(result)
      const latestRetry = await window.wifranExtractor.matching.getRetryFailedSummary?.(batchId).catch(() => null)
      setRetrySummary(latestRetry ?? null)
      await onBatchUpdated?.()
    } catch (err: any) {
      setError(`Resume matching stopped: ${err?.message || String(err)}`)
      await refreshStatusAndSummaries()
    } finally {
      setIsMatching(false)
      setReqStartClientMs(null)
    }
  }

  const handleRetryFailedMatching = async () => {
    setIsMatching(true)
    setError(null)
    setControlFeedback(null)
    setRunStartClientMs(Date.now())
    setElapsedTickMs(0)
    setReqElapsedTickMs(0)
    setProgressText('Retrying failed/uncertain matching requests within batch overall & $0.50 matching cap...')
    setProgressPercent(5)
    try {
      const result = await window.wifranExtractor.matching.retryFailedOnly({
        batchId,
        approvedByOperator: true,
        targetDatabaseContext
      })
      syncManifestState(result)
      const latestRetry = await window.wifranExtractor.matching.getRetryFailedSummary?.(batchId).catch(() => null)
      setRetrySummary(latestRetry ?? null)
      await onBatchUpdated?.()
    } catch (err: any) {
      setError(`Retry failed matching stopped: ${err?.message || String(err)}`)
      await refreshStatusAndSummaries()
    } finally {
      setIsMatching(false)
      setReqStartClientMs(null)
    }
  }

  const handlePauseAfterCurrent = async () => {
    try {
      const res = await window.wifranExtractor.matching.pause?.(batchId)
      if (res?.message) setControlFeedback(res.message)
    } catch (err: any) {
      setError(`Pause failed: ${err?.message || String(err)}`)
    }
  }

  const handleCancelCurrentOperation = async () => {
    try {
      const res = await window.wifranExtractor.matching.cancel?.(batchId)
      if (res?.message) setControlFeedback(res.message)
    } catch (err: any) {
      setError(`Cancel failed: ${err?.message || String(err)}`)
    }
  }

  const handleDecision = async (params: {
    batchOfferKey?: string
    temporaryId?: string
    decision: OperatorDecisionStatus
    linkedPermanentProductId?: string
    targetType?: 'catalog' | 'non_catalog'
    nonCatalogCategory?: NonCatalogEligibilityCategory | null
    operatorNotes?: string
  }) => {
    try {
      const updated = await window.wifranExtractor.matching.saveDecision({
        batchId,
        ...params
      })
      syncManifestState(updated)
      await onBatchUpdated?.()
    } catch (err: any) {
      setError(`Failed to save decision: ${err?.message || String(err)}`)
    }
  }

  const handleGroupOfferDecisions = async (
    rows: CrossRetailerOfferRow[],
    decision: OperatorDecisionStatus
  ) => {
    for (const row of rows) {
      await handleDecision({ batchOfferKey: row.batchOfferKey, decision })
    }
  }

  const getLocalImageUrl = (filePath?: string | null) => {
    if (!filePath) return null
    return `local-file://get?path=${encodeURIComponent(filePath)}`
  }

  const proposals = manifest ? Object.values(manifest.proposals) : []
  const existingMatches = proposals.filter((p) => p.decision === 'existing')
  const temporaryGroups = manifest ? Object.values(manifest.temporaryProducts) : []
  const unresolvedMatches = proposals.filter((p) => p.decision === 'unresolved')
  const groupedView = useMemo(() => buildCrossRetailerGroups(offers, manifest), [offers, manifest])

  const requestRecords = manifest?.requests ? Object.values(manifest.requests) : []
  const failedOrUncertainRequests = requestRecords.filter(
    (r) =>
      r.executionStatus === 'failed' ||
      r.executionStatus === 'outcome_unknown' ||
      r.executionStatus === 'cancelled'
  )
  const pendingRequestsCount = requestRecords.filter((r) => r.executionStatus === 'pending').length

  const renderCrossRetailerGroupCard = (group: CrossRetailerProductGroup) => {
    const isCatalog = group.groupType === 'verified_catalog'
    return (
      <div
        key={group.groupKey}
        className={`p-3.5 bg-slate-950/85 border rounded-xl space-y-2.5 ${
          isCatalog ? 'border-slate-800' : 'border-indigo-950'
        }`}
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              {isCatalog ? (
                <span className="font-mono text-xs px-2 py-0.5 bg-emerald-950 border border-emerald-800 text-emerald-300 rounded font-semibold">
                  Catalog #{group.matchedProductId}
                </span>
              ) : (
                <span className="font-mono text-xs px-2 py-0.5 bg-indigo-950 border border-indigo-800 text-indigo-300 rounded font-semibold">
                  Provisional: {group.temporaryId}
                </span>
              )}
              <span className="text-[11px] px-2 py-0.5 bg-sky-950/70 border border-sky-800/80 text-sky-300 rounded font-medium">
                {group.retailerCount} retailer{group.retailerCount === 1 ? '' : 's'} • {group.retailerRows.length} offer{group.retailerRows.length === 1 ? '' : 's'}
              </span>
            </div>
            <h4 className="text-sm font-bold text-white">{group.productTitleEn || group.productTitleAr}</h4>
            <p className="text-[11px] text-slate-400">
              {group.brandName || 'No brand'} • {group.sizeLabel || 'Size N/A'} • Pack {group.packCount ?? 1}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() =>
                isCatalog
                  ? handleGroupOfferDecisions(group.retailerRows, 'approved')
                  : handleDecision({ temporaryId: group.temporaryId!, decision: 'approved' })
              }
              className={`px-2.5 py-1 text-xs font-semibold rounded transition-colors ${
                group.operatorDecision === 'approved'
                  ? 'bg-emerald-600 text-white'
                  : 'bg-slate-800 hover:bg-slate-700 text-slate-200'
              }`}
            >
              {group.operatorDecision === 'approved' ? '✓ Approved' : isCatalog ? 'Approve All' : 'Mark Verified'}
            </button>
            <button
              type="button"
              onClick={() =>
                isCatalog
                  ? handleGroupOfferDecisions(group.retailerRows, 'rejected')
                  : handleDecision({ temporaryId: group.temporaryId!, decision: 'rejected' })
              }
              className={`px-2.5 py-1 text-xs font-semibold rounded transition-colors ${
                group.operatorDecision === 'rejected'
                  ? 'bg-rose-700 text-white'
                  : 'bg-slate-800 hover:bg-rose-950 hover:text-rose-300 text-slate-400'
              }`}
            >
              Reject
            </button>
          </div>
        </div>

        <div className="overflow-x-auto border border-slate-800/80 rounded-lg">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-900/90 text-[10px] uppercase tracking-wider text-slate-400 border-b border-slate-800">
              <tr>
                <th className="px-3 py-1.5">Retailer</th>
                <th className="px-3 py-1.5">Price</th>
                <th className="px-3 py-1.5">Validity Dates</th>
                <th className="px-3 py-1.5">Page / Source</th>
                <th className="px-3 py-1.5 text-right">Evidence</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {group.retailerRows.map((row) => (
                <tr key={row.batchOfferKey} className="hover:bg-slate-900/50">
                  <td className="px-3 py-1.5 font-semibold text-slate-200">{row.supermarketName}</td>
                  <td className="px-3 py-1.5 font-mono text-emerald-300 font-semibold">
                    {row.promoPrice != null ? `${row.promoPrice} ${row.currency || 'SAR'}` : 'N/A'}
                  </td>
                  <td className="px-3 py-1.5 font-mono text-[11px] text-slate-300">
                    {row.offerStartDate || '?'} → {row.offerEndDate || '?'}
                  </td>
                  <td className="px-3 py-1.5 font-mono text-[11px] text-slate-400">
                    p.{row.sourcePage} • {row.sourceOfferId}
                  </td>
                  <td className="px-3 py-1.5 text-right">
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
                        className="px-2 py-0.5 text-[10px] bg-slate-800 hover:bg-slate-700 text-sky-300 rounded border border-slate-700"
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

  return (
    <div className="bg-slate-950/70 border border-slate-800 rounded-xl p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <span>🔍</span> Step 3B — Automatic Product Matching &amp; Catalog Reconciliation
            </h3>
            {manifest && (
              <span className="font-mono text-[10px] px-2 py-0.5 bg-slate-900 border border-slate-700 text-slate-300 rounded">
                Status: {manifest.status}
              </span>
            )}
          </div>
          <p className="text-[11px] text-slate-400 mt-0.5">
            Automatic matching runs directly under your Step 1 Overall Cap &amp; $0.50 Matching Sub-Cap. Commercially safe non-catalog offers do not require per-item approval clicks.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={isMatching || isRefreshingDeterministic}
            onClick={() => void handleDeterministicRefresh()}
            className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-emerald-300 border border-emerald-800/70 text-xs font-semibold rounded-lg"
          >
            {isRefreshingDeterministic ? '⏳ Refreshing...' : '↻ Refresh Deterministic Matches ($0)'}
          </button>

          {retrySummary && retrySummary.eligibleCount > 0 && !isMatching && (
            <button
              type="button"
              onClick={() => void handleRetryFailedMatching()}
              className="px-3 py-1.5 bg-amber-600 hover:bg-amber-500 text-white text-xs font-semibold rounded-lg"
            >
              ↻ Retry Failed Only ({retrySummary.eligibleCount})
            </button>
          )}

          {manifest && pendingRequestsCount > 0 && !isMatching && (
            <button
              type="button"
              onClick={() => void handleResumePendingMatching()}
              className="px-3 py-1.5 bg-cyan-700 hover:bg-cyan-600 text-white text-xs font-semibold rounded-lg"
            >
              ▶ Resume Pending Matching ({pendingRequestsCount})
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="p-2.5 bg-rose-950/60 border border-rose-800 rounded-lg text-rose-200 text-xs">
          {error}
        </div>
      )}

      {controlFeedback && (
        <div className="p-2.5 bg-amber-950/50 border border-amber-800 rounded-lg text-amber-200 text-xs">
          {controlFeedback}
        </div>
      )}

      {manifest?.stoppedReason && !isMatching && (
        <div className="p-2.5 bg-amber-950/40 border border-amber-800/70 rounded-lg text-amber-200 text-xs font-mono">
          Matching Stop Reason: {manifest.stoppedReason}
        </div>
      )}

      {/* Live Matching Progress */}
      {isMatching && (
        <div className="p-3.5 bg-slate-900 border border-indigo-700/70 rounded-xl space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-xs font-bold text-indigo-200 flex items-center gap-2">
                <span className="inline-block animate-pulse text-indigo-400">●</span>
                <span>Phase: {liveProgress?.phase || 'Preparing candidates'}</span>
              </div>
              <div className="text-[11px] text-slate-400 mt-0.5">
                {progressText || 'Matching in progress...'}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handlePauseAfterCurrent()}
                disabled={Boolean(liveProgress?.pauseRequested)}
                className="px-2.5 py-1 bg-amber-700 hover:bg-amber-600 disabled:opacity-50 text-white text-[11px] font-semibold rounded-lg"
              >
                {liveProgress?.pauseRequested ? 'Pausing after current...' : '⏸ Pause'}
              </button>
              <button
                type="button"
                onClick={() => void handleCancelCurrentOperation()}
                className="px-2.5 py-1 bg-rose-700 hover:bg-rose-600 text-white text-[11px] font-semibold rounded-lg"
              >
                ⏹ Cancel
              </button>
            </div>
          </div>

          <div className="w-full bg-slate-800 h-2 rounded-full overflow-hidden">
            <div className="bg-indigo-500 h-full transition-all duration-300" style={{ width: `${progressPercent}%` }} />
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-[11px]">
            <div className="bg-slate-950 p-2 rounded border border-slate-800">
              <span className="text-[10px] text-slate-500">Requests</span>
              <p className="font-mono text-white">
                {liveProgress?.completedRequests ?? 0}/{liveProgress?.totalRequests ?? 0} ({progressPercent}%)
              </p>
            </div>
            <div className="bg-slate-950 p-2 rounded border border-slate-800">
              <span className="text-[10px] text-slate-500">Current Brand / Chunk</span>
              <p className="font-mono text-cyan-300 truncate">
                {liveProgress?.currentBrand || '—'}{' '}
                {liveProgress?.currentChunkIndex ? `(#${liveProgress.currentChunkIndex}/${liveProgress.totalChunksInBrand || '?'})` : ''}
              </p>
            </div>
            <div className="bg-slate-950 p-2 rounded border border-slate-800">
              <span className="text-[10px] text-slate-500">Elapsed</span>
              <p className="font-mono text-white">
                {formatDurationMs(runStartClientMs ? elapsedTickMs : liveProgress?.totalElapsedMs || 0)}
                {reqStartClientMs ? ` (req ${formatDurationMs(reqElapsedTickMs)})` : ''}
              </p>
            </div>
            <div className="bg-slate-950 p-2 rounded border border-slate-800">
              <span className="text-[10px] text-slate-500">Run Spend</span>
              <p className="font-mono text-emerald-300">
                ${(liveProgress?.cumulativeObservedCostUsd ?? 0).toFixed(4)}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Isolated Request Failures Banner */}
      {failedOrUncertainRequests.length > 0 && !isMatching && (
        <div className="p-3 bg-rose-950/30 border border-rose-800/70 rounded-lg space-y-1.5 text-[11px]">
          <div className="font-bold text-rose-200">
            Execution Failures / Uncertain Outcomes ({failedOrUncertainRequests.length} Request(s))
          </div>
          {failedOrUncertainRequests.map((req) => (
            <div key={req.requestKey} className="bg-slate-950/80 p-2 rounded border border-slate-800 flex justify-between gap-2">
              <div>
                <span className="font-mono text-amber-300">{req.brandName} (#{req.chunkIndex})</span>{' '}
                <span className="px-1.5 py-0.5 rounded bg-rose-950 text-rose-300 font-mono text-[10px]">
                  {req.executionStatus}
                </span>{' '}
                <span className="text-slate-300">{req.error?.message || 'Execution did not complete.'}</span>
              </div>
              <span className="font-mono text-slate-400 shrink-0">{req.sourceOfferKeys.length} offers</span>
            </div>
          ))}
        </div>
      )}

      {/* Matching KPIs */}
      {manifest && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-6 gap-2.5">
            <div className="bg-slate-900 border border-slate-800 p-2.5 rounded-lg text-center">
              <span className="text-[10px] text-slate-400">Matched Offers</span>
              <p className="text-sm font-bold text-white mt-0.5">{manifest.totals.totalExtractedOffers}</p>
            </div>
            <div className="bg-slate-900 border border-slate-800 p-2.5 rounded-lg text-center">
              <span className="text-[10px] text-slate-400">Cache / Exact ($0)</span>
              <p className="text-sm font-bold text-emerald-400 mt-0.5">
                {manifest.totals.cacheMatchesCount + manifest.totals.deterministicMatchesCount}
              </p>
            </div>
            <div className="bg-slate-900 border border-slate-800 p-2.5 rounded-lg text-center">
              <span className="text-[10px] text-slate-400">Existing Matches</span>
              <p className="text-sm font-bold text-cyan-400 mt-0.5">{existingMatches.length}</p>
            </div>
            <div className="bg-slate-900 border border-slate-800 p-2.5 rounded-lg text-center">
              <span className="text-[10px] text-slate-400">New Product Groups</span>
              <p className="text-sm font-bold text-indigo-400 mt-0.5">{temporaryGroups.length}</p>
            </div>
            <div className="bg-slate-900 border border-slate-800 p-2.5 rounded-lg text-center">
              <span className="text-[10px] text-slate-400">Unresolved Identities</span>
              <p className="text-sm font-bold text-amber-400 mt-0.5">{unresolvedMatches.length}</p>
            </div>
            <div className="bg-slate-900 border border-slate-800 p-2.5 rounded-lg text-center">
              <span className="text-[10px] text-slate-400">Matching Stage Cost</span>
              <p className={`text-sm font-bold mt-0.5 font-mono ${manifest.totals.actualCostUsd === 0 ? 'text-emerald-300' : 'text-cyan-300'}`}>
                ${manifest.totals.actualCostUsd.toFixed(4)}
              </p>
            </div>
          </div>

          {!isMatching && manifest.status === 'completed' && manifest.totals.geminiRequestsCount === 0 && (
            <div className="p-2.5 bg-emerald-950/35 border border-emerald-800/70 rounded-lg text-xs text-emerald-200 flex items-center justify-between gap-2">
              <span>
                Deterministic matching complete — 0 Gemini AI calls required ($0.0000 cost).
              </span>
              <span className="font-mono text-[10px] px-2 py-0.5 bg-emerald-950 border border-emerald-700/80 text-emerald-300 rounded">
                $0 AI Cost
              </span>
            </div>
          )}

          {/* 4 Reconciliation Sub-Tabs */}
          <div className="flex flex-wrap items-center gap-2 border-b border-slate-800 pb-2">
            {(
              [
                ['existing', `Existing Matches (${existingMatches.length})`],
                ['temporary', `New Product Groups (${temporaryGroups.length})`],
                ['unresolved', `Unresolved Identities (${unresolvedMatches.length})`],
                ['cross_retailer', `Cross-Retailer Associations (${groupedView.verifiedGroups.length + groupedView.provisionalGroups.length})`]
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setActiveTab(key)}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-all ${
                  activeTab === key ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-white hover:bg-slate-800'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {activeTab === 'existing' && (
            <div className="space-y-2.5">
              {existingMatches.length === 0 ? (
                <p className="text-xs text-slate-500 italic py-4 text-center">No existing catalog matches found.</p>
              ) : (
                existingMatches.map((p) => {
                  const offer = offers.find((o) => o.batchOfferKey === p.batchOfferKey)
                  const cand = p.matchedProduct
                  return (
                    <div
                      key={p.batchOfferKey}
                      className="p-3 bg-slate-900 border border-slate-800 rounded-lg flex flex-wrap items-center justify-between gap-3"
                    >
                      <div className="flex-1 min-w-[220px]">
                        <div className="text-xs font-bold text-white">{offer?.titleAr || offer?.titleEn}</div>
                        <div className="text-[11px] text-slate-400">{offer?.titleEn}</div>
                        <div className="text-[10px] text-amber-300 mt-0.5">
                          {offer?.brand || 'No brand'} • {offer?.each_size_value} {offer?.each_size_unit} • {offer?.supermarketName}
                        </div>
                      </div>
                      <div className="flex-1 min-w-[200px] border-l border-slate-800 pl-3">
                        <div className="text-xs font-bold text-cyan-300">
                          {cand?.nameEn || cand?.nameAr || `Product #${p.matchedProductId}`} (#{p.matchedProductId})
                        </div>
                        <div className="text-[10px] text-emerald-400">
                          {p.matchMethod} ({p.confidence})
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void handleDecision({ batchOfferKey: p.batchOfferKey, decision: 'approved' })}
                          className={`px-2.5 py-1 text-[11px] font-semibold rounded ${
                            p.operatorDecision === 'approved' ? 'bg-emerald-600 text-white' : 'bg-slate-800 hover:bg-slate-700 text-slate-300'
                          }`}
                        >
                          Approve
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDecision({ batchOfferKey: p.batchOfferKey, decision: 'rejected' })}
                          className={`px-2.5 py-1 text-[11px] font-semibold rounded ${
                            p.operatorDecision === 'rejected' ? 'bg-rose-700 text-white' : 'bg-slate-800 hover:bg-rose-950 hover:text-rose-300 text-slate-300'
                          }`}
                        >
                          Reject
                        </button>
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          )}

          {activeTab === 'temporary' && (
            <div className="space-y-2.5">
              {temporaryGroups.length === 0 ? (
                <p className="text-xs text-slate-500 italic py-4 text-center">No new provisional product groups identified.</p>
              ) : (
                temporaryGroups.map((grp) => (
                  <div key={grp.temporaryId} className="p-3 bg-slate-900 border border-indigo-950 rounded-lg space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-[11px] px-2 py-0.5 bg-indigo-950 border border-indigo-800 text-indigo-300 rounded font-semibold">
                          {grp.temporaryId}
                        </span>
                        <span className="text-xs font-bold text-white">{grp.productNameEn || grp.productNameAr}</span>
                        <span className="text-[11px] text-amber-400">({grp.brandNameEn || grp.brandKey})</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void handleDecision({ temporaryId: grp.temporaryId, decision: 'approved' })}
                          className={`px-2.5 py-1 text-[11px] font-semibold rounded ${
                            grp.operatorDecision === 'approved' ? 'bg-emerald-600 text-white' : 'bg-slate-800 hover:bg-slate-700 text-slate-200'
                          }`}
                        >
                          {grp.operatorDecision === 'approved' ? '✓ Operator Verified' : 'Mark Operator-Verified'}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDecision({ temporaryId: grp.temporaryId, decision: 'rejected' })}
                          className="px-2.5 py-1 text-[11px] font-semibold rounded bg-slate-800 hover:bg-rose-950 hover:text-rose-300 text-slate-400"
                        >
                          Reject
                        </button>
                      </div>
                    </div>
                    <div className="text-[11px] text-slate-400">
                      {grp.eachSizeValue || 'N/A'} {grp.eachSizeUnit || ''} (Pack {grp.innerPackCount || 1}) • {grp.retailers.join(', ') || 'N/A'} • {grp.sourceOfferKeys.length} offer(s)
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {activeTab === 'unresolved' && (
            <div className="space-y-2.5">
              {unresolvedMatches.length === 0 ? (
                <p className="text-xs text-slate-500 italic py-4 text-center">Zero unresolved identities.</p>
              ) : (
                unresolvedMatches.map((p) => {
                  const offer = offers.find((o) => o.batchOfferKey === p.batchOfferKey)
                  const approval = manifest.nonCatalogApprovals?.[p.batchOfferKey]
                  const assessment = assessOfferPublicationOutcome({
                    offer: offer || { batchOfferKey: p.batchOfferKey },
                    proposal: p,
                    temporaryProducts: manifest.temporaryProducts,
                    approval
                  })
                  return (
                    <div
                      key={p.batchOfferKey}
                      className="p-3 bg-slate-900 border border-amber-950 rounded-lg flex items-start justify-between gap-3 flex-wrap"
                    >
                      <div className="space-y-1 flex-1 min-w-[240px]">
                        <div className="text-xs font-bold text-white">{offer?.titleEn || offer?.titleAr || p.batchOfferKey}</div>
                        <div className="text-[11px] text-slate-300">
                          Identity: <span className="font-mono text-amber-300">{assessment.catalogMatchStatus}</span> • {assessment.unresolvedReason}
                        </div>
                        <span
                          className={`inline-block px-2 py-0.5 text-[10px] rounded font-semibold border ${
                            assessment.isSafeForNonCatalogPublication
                              ? 'bg-sky-950 text-sky-300 border-sky-800'
                              : 'bg-rose-950 text-rose-300 border-rose-800'
                          }`}
                        >
                          {assessment.outcome === 'approved_non_catalog'
                            ? `Approved Non-Catalog (${assessment.category || 'grocery'})`
                            : assessment.isSafeForNonCatalogPublication
                              ? `Publish-Eligible Non-Catalog (${assessment.category || 'grocery'})`
                              : 'Blocked — Corrections Required'}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        {assessment.isEligibleForNonCatalogPublication && (
                          <button
                            type="button"
                            onClick={() =>
                              void handleDecision({
                                batchOfferKey: p.batchOfferKey,
                                decision: 'approved',
                                targetType: 'non_catalog',
                                nonCatalogCategory: assessment.category
                              })
                            }
                            className={`px-2.5 py-1 text-[10px] rounded font-semibold ${
                              approval?.decision === 'approved'
                                ? 'bg-emerald-600 text-white'
                                : 'bg-emerald-950 hover:bg-emerald-800 text-emerald-300 border border-emerald-800'
                            }`}
                          >
                            {approval?.decision === 'approved' ? '✓ Non-Catalog Confirmed' : 'Confirm Non-Catalog'}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            void handleDecision({
                              batchOfferKey: p.batchOfferKey,
                              decision: 'rejected',
                              targetType: 'non_catalog',
                              nonCatalogCategory: assessment.category
                            })
                          }
                          className="px-2.5 py-1 text-[10px] rounded font-semibold bg-slate-800 hover:bg-rose-950 hover:text-rose-300 text-slate-300"
                        >
                          Defer Offer
                        </button>
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          )}

          {activeTab === 'cross_retailer' && (
            <div className="space-y-3">
              {[...groupedView.verifiedGroups, ...groupedView.provisionalGroups].length === 0 ? (
                <p className="text-xs text-slate-500 italic py-4 text-center">No cross-retailer product groups built yet.</p>
              ) : (
                [...groupedView.verifiedGroups, ...groupedView.provisionalGroups].map((grp) => renderCrossRetailerGroupCard(grp))
              )}
            </div>
          )}
        </>
      )}

      {inspectCropOffer && (
        <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4" onClick={() => setInspectCropOffer(null)}>
          <div className="bg-slate-900 border border-slate-700 rounded-xl p-4 max-w-2xl w-full space-y-3" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <div className="text-xs font-bold text-white">
                {inspectCropOffer.retailer} • p.{inspectCropOffer.sourcePage} • {inspectCropOffer.title}
              </div>
              <button type="button" onClick={() => setInspectCropOffer(null)} className="text-xs text-slate-400 hover:text-white">
                ✕ Close
              </button>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {inspectCropOffer.productThumbCropPath && (
                <img
                  src={getLocalImageUrl(inspectCropOffer.productThumbCropPath) || ''}
                  alt="Product thumb"
                  className="max-h-72 object-contain bg-slate-950 rounded border border-slate-800 mx-auto"
                />
              )}
              {inspectCropOffer.offerCardCropPath && (
                <img
                  src={getLocalImageUrl(inspectCropOffer.offerCardCropPath) || ''}
                  alt="Offer card"
                  className="max-h-72 object-contain bg-slate-950 rounded border border-slate-800 mx-auto"
                />
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
