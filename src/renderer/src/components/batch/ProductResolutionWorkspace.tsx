import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MatchingRunManifest } from '../../../../shared/types/catalogMatching'
import type { UnifiedBatchOffer } from '../../../../shared/types/batchExtraction'
import type { WprResolutionSessionState } from '../../../../shared/types/productResolutionV2'

export interface ProductResolutionWorkspaceProps {
  batchId: string
  offers: UnifiedBatchOffer[]
  targetDatabaseContext: 'PRODUCTION_UI' | 'DEVELOPMENT_TEST'
  externalSession?: WprResolutionSessionState | null
  hasLegacyManifest?: boolean
  canGenerateExport?: boolean
  canExportSupplemental?: boolean
  unexportedOffersCount?: number
  exportBlockedReason?: string | null
  canContinueToStep4?: boolean
  step4BlockedReason?: string | null
  onSessionUpdated?: (session: WprResolutionSessionState | null) => void
  onManifestUpdated?: (manifest: MatchingRunManifest | null) => void
  onBatchUpdated?: () => Promise<void> | void
  onContinueToPublication?: () => void
}

interface ImportFeedbackItem {
  fileName: string
  outcome: 'accepted' | 'idempotent_replay' | 'rejected'
  resBatchId: string | null
  errors: string[]
  warnings: string[]
}

const STATUS_BADGE_MAP: Record<string, string> = {
  exported: 'bg-amber-950/70 border-amber-700 text-amber-200',
  imported: 'bg-sky-950/70 border-sky-700 text-sky-200',
  reconciled: 'bg-emerald-950/70 border-emerald-700 text-emerald-200',
  rejected: 'bg-rose-950/70 border-rose-700 text-rose-200',
  superseded: 'bg-slate-800 border-slate-600 text-slate-400'
}

export const ProductResolutionWorkspace: React.FC<ProductResolutionWorkspaceProps> = ({
  batchId,
  offers,
  targetDatabaseContext,
  externalSession,
  hasLegacyManifest = false,
  canGenerateExport = true,
  canExportSupplemental = false,
  unexportedOffersCount = 0,
  exportBlockedReason = null,
  canContinueToStep4,
  step4BlockedReason = null,
  onSessionUpdated,
  onManifestUpdated,
  onBatchUpdated,
  onContinueToPublication
}) => {
  const [session, setSession] = useState<WprResolutionSessionState | null>(externalSession ?? null)
  const [loadingSession, setLoadingSession] = useState<boolean>(false)
  const [exporting, setExporting] = useState<boolean>(false)
  const [importing, setImporting] = useState<boolean>(false)
  const [reconciling, setReconciling] = useState<boolean>(false)
  const [downloadingId, setDownloadingId] = useState<string | null>(null)
  const [allowConflictReplacement, setAllowConflictReplacement] = useState<boolean>(false)
  const [isDragOver, setIsDragOver] = useState<boolean>(false)
  const [showExcludedDetails, setShowExcludedDetails] = useState<boolean>(false)
  const [error, setError] = useState<string | null>(null)
  const [actionBanner, setActionBanner] = useState<string | null>(null)
  const [importResults, setImportResults] = useState<ImportFeedbackItem[]>([])
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const api = window.wifranExtractor?.productResolution

  useEffect(() => {
    if (externalSession !== undefined) {
      setSession(externalSession)
    }
  }, [externalSession])

  const syncSession = useCallback(
    (next: WprResolutionSessionState | null) => {
      setSession(next)
      onSessionUpdated?.(next)
    },
    [onSessionUpdated]
  )

  useEffect(() => {
    let cancelled = false
    const runInit = async () => {
      if (!api?.getSession) return
      setLoadingSession(true)
      try {
        const loaded = await api.getSession(batchId)
        if (cancelled) return
        if (loaded) {
          syncSession(loaded)
        }
      } catch (err: any) {
        if (!cancelled) {
          setError(err?.message || 'Failed to initialize Product Resolution v2.0 session.')
        }
      } finally {
        if (!cancelled) setLoadingSession(false)
      }
    }
    void runInit()
    return () => {
      cancelled = true
    }
  }, [api, batchId, hasLegacyManifest, offers.length, syncSession, targetDatabaseContext])

  const runReconcile = useCallback(async () => {
    if (!api?.reconcile) return
    setReconciling(true)
    setError(null)
    try {
      const res = await api.reconcile({
        batchId,
        databaseContext: targetDatabaseContext
      })
      syncSession(res.session)
      onManifestUpdated?.(res.matchingManifest)
      setActionBanner(
        `Reconciled ${res.reconciliation.totalReconciledOffers} offers (${res.reconciliation.publicationReadyOffersCount} publication-ready, ${res.reconciliation.exceptionalReviewOffersCount} exceptional review).`
      )
      await onBatchUpdated?.()
    } catch (err: any) {
      setError(err?.message || 'Reconciliation failed.')
    } finally {
      setReconciling(false)
    }
  }, [api, batchId, targetDatabaseContext, syncSession, onManifestUpdated, onBatchUpdated])

  const handleExport = async (
    regenerate = false,
    allowOfflineEmptyCatalog = false,
    supplemental = false
  ) => {
    if (!api?.exportBatches) return
    if (!canGenerateExport && !(supplemental && canExportSupplemental)) {
      setError(
        exportBlockedReason
          ? `WPR export is blocked until extraction completes: ${exportBlockedReason}`
          : 'WPR export is blocked until extraction completes.'
      )
      return
    }
    setExporting(true)
    setError(null)
    setActionBanner(null)
    try {
      const next = await api.exportBatches({
        batchId,
        regenerate,
        supplemental,
        excludeAlreadyPublished: true,
        databaseContext: targetDatabaseContext,
        ...(allowOfflineEmptyCatalog ? { allowOfflineEmptyCatalog: true } : {})
      })
      syncSession(next)
      const activeCount = next.batches.filter((b) => b.status !== 'superseded').length
      setActionBanner(
        `${allowOfflineEmptyCatalog ? 'Exported Isolated Offline Test ' : supplemental ? 'Exported Supplemental ' : regenerate ? 'Regenerated ' : 'Exported '}${activeCount} resolution batch ZIP(s) covering ${next.completenessGate.totalExportedOffers} eligible offers.`
      )
    } catch (err: any) {
      setError(err?.message || 'Failed to export Product Resolver v2.0 input ZIP(s).')
    } finally {
      setExporting(false)
    }
  }

  const handleDownloadBatchZip = async (resBatchId: string) => {
    if (!api?.downloadBatchZip) return
    setDownloadingId(resBatchId)
    setError(null)
    try {
      const res = await api.downloadBatchZip({ batchId, resBatchId })
      if (!res.canceled && res.savedPath) {
        setActionBanner(`Saved batch ZIP ${resBatchId} to ${res.savedPath}`)
      }
    } catch (err: any) {
      setError(err?.message || `Failed to save ZIP for ${resBatchId}.`)
    } finally {
      setDownloadingId(null)
    }
  }

  const handleDownloadAllZips = async () => {
    if (!api?.downloadAllZips) return
    setDownloadingId('__ALL__')
    setError(null)
    try {
      const res = await api.downloadAllZips({ batchId })
      if (!res.canceled && res.savedPaths.length > 0) {
        setActionBanner(`Saved ${res.savedPaths.length} input ZIP file(s).`)
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to export ZIP files.')
    } finally {
      setDownloadingId(null)
    }
  }

  const processFileList = async (files: Array<{ fileName: string; rawJsonText: string }>) => {
    if (!api?.importJsonFiles || files.length === 0) return
    setImporting(true)
    setError(null)
    setActionBanner(null)
    try {
      const res = await api.importJsonFiles({
        batchId,
        files,
        allowConflictReplacement,
        databaseContext: targetDatabaseContext
      })
      setImportResults(res.results)
      syncSession(res.session)

      const acceptedCount = res.results.filter((r) => r.outcome === 'accepted').length
      const replayCount = res.results.filter((r) => r.outcome === 'idempotent_replay').length
      const rejectedCount = res.results.filter((r) => r.outcome === 'rejected').length
      setActionBanner(
        `Processed ${res.results.length} JSON file(s): ${acceptedCount} accepted, ${replayCount} unchanged replay, ${rejectedCount} rejected.`
      )

      if (res.session?.completenessGate.allBatchesValidated) {
        await runReconcile()
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to import resolution JSON file(s).')
    } finally {
      setImporting(false)
    }
  }

  const handleSelectFilesDialog = async () => {
    if (api?.selectAndImportJsonFiles) {
      setImporting(true)
      setError(null)
      setActionBanner(null)
      try {
        const res = await api.selectAndImportJsonFiles({
          batchId,
          allowConflictReplacement,
          databaseContext: targetDatabaseContext
        })
        if (!res.canceled) {
          setImportResults(res.results)
          syncSession(res.session)
          if (res.session?.completenessGate.allBatchesValidated) {
            await runReconcile()
          }
        }
      } catch (err: any) {
        setError(err?.message || 'Failed to select and import JSON files.')
      } finally {
        setImporting(false)
      }
      return
    }
    fileInputRef.current?.click()
  }

  const handleBrowserFileInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = Array.from(e.target.files || [])
    e.target.value = ''
    if (fileList.length === 0) return
    const loaded = await Promise.all(
      fileList.map(async (f) => ({
        fileName: f.name,
        rawJsonText: await f.text()
      }))
    )
    await processFileList(loaded)
  }

  const handleDropFiles = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.stopPropagation()
    setIsDragOver(false)
    const dropped = Array.from(e.dataTransfer?.files || [])
    if (dropped.length === 0) return
    const loaded = await Promise.all(
      dropped.map(async (f) => ({
        fileName: f.name,
        rawJsonText: await f.text()
      }))
    )
    await processFileList(loaded)
  }

  const activeBatches = useMemo(
    () => (session?.batches || []).filter((b) => b.status !== 'superseded'),
    [session]
  )

  const uniqueLeafletsCount = useMemo(() => {
    const ids = new Set<string>()
    for (const b of activeBatches) {
      for (const l of b.sourceLeaflets || []) {
        ids.add(`${l.batch_id}:${l.leaflet_id}`)
      }
    }
    return ids.size
  }, [activeBatches])

  if (!api) {
    return (
      <div className="bg-slate-950/70 border border-slate-800 rounded-xl p-4 text-xs text-slate-400">
        Product Resolver v2.0 IPC bridge is unavailable in this environment.
      </div>
    )
  }

  const gate = session?.completenessGate

  return (
    <section
      aria-label="Product Resolution v2.0 Workspace"
      className="bg-slate-950/75 border border-indigo-900/60 rounded-xl p-4 space-y-4"
    >
      {/* Header & Main Export Actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <span>🧩</span> Step 3B — Product Resolver v2.0 Batch Export &amp; Multi-File Import
            </h3>
            <span className="font-mono text-[10px] px-2 py-0.5 bg-indigo-950/80 border border-indigo-700 text-indigo-200 rounded">
              wifran.product_resolution.output/2.0 · Taxonomy v1.0 · $0 AI API
            </span>
            {session && (
              <span
                className={`font-mono text-[10px] px-2 py-0.5 border rounded ${
                  session.isolatedOfflineTestOnly || session.catalogSourceMode === 'explicit_offline_test'
                    ? 'bg-rose-950/80 border-rose-700 text-rose-200'
                    : 'bg-emerald-950/70 border-emerald-700 text-emerald-200'
                }`}
              >
                Catalog: {session.catalogProductCount ?? activeBatches[0]?.catalogProductCount ?? 0} products ·{' '}
                {session.catalogBrandCount ?? activeBatches[0]?.catalogBrandCount ?? 0} brands (
                {session.isolatedOfflineTestOnly ? 'ISOLATED OFFLINE TEST' : 'LIVE DB'})
              </span>
            )}
          </div>
          <p className="text-[11px] text-slate-400 mt-0.5">
            Export deterministic ZIP packages (up to 800 offers/batch across leaflets) for the external ChatGPT Product Resolver v2.0 Skill, then drop returned JSON files in any order.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canExportSupplemental && (
            <button
              type="button"
              disabled={exporting || loadingSession || offers.length === 0}
              onClick={() => void handleExport(false, false, true)}
              className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-xs font-semibold rounded-lg"
            >
              {exporting
                ? '⏳ Exporting Supplemental ZIP...'
                : `📦 Export Supplemental WPR (${unexportedOffersCount} new)`}
            </button>
          )}
          <button
            type="button"
            disabled={exporting || loadingSession || offers.length === 0 || !canGenerateExport}
            title={!canGenerateExport ? exportBlockedReason || 'WPR export locked until extraction completes' : undefined}
            onClick={() => void handleExport(false)}
            className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs font-semibold rounded-lg"
          >
            {exporting
              ? '⏳ Exporting ZIP(s)...'
              : activeBatches.length > 0
                ? '📦 Ensure / Refresh Active Batches'
                : `📦 Export Resolution Batches (${offers.length} offers)`}
          </button>

          {targetDatabaseContext === 'DEVELOPMENT_TEST' && (
            <button
              type="button"
              disabled={exporting || loadingSession || offers.length === 0 || !canGenerateExport}
              title={
                !canGenerateExport
                  ? exportBlockedReason || 'WPR export locked until extraction completes'
                  : 'DEV-only explicit isolated offline test export using synthetic/empty catalog (blocked from live publication)'
              }
              onClick={() => void handleExport(true, true)}
              className="px-3 py-1.5 bg-rose-950 hover:bg-rose-900 disabled:opacity-40 text-rose-100 border border-rose-700 text-xs font-semibold rounded-lg"
            >
              🧪 Isolated Offline Test Export
            </button>
          )}

          {activeBatches.length > 0 && (
            <>
              <button
                type="button"
                disabled={exporting || !canGenerateExport}
                title={
                  !canGenerateExport
                    ? exportBlockedReason || 'WPR regeneration locked until extraction completes'
                    : 'Explicitly creates a new versioned batch partition (e.g. after metadata/crop fixes)'
                }
                onClick={() => void handleExport(true)}
                className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-amber-200 border border-amber-800/70 text-xs font-semibold rounded-lg"
              >
                ↻ Regenerate New Version
              </button>
              <button
                type="button"
                disabled={downloadingId !== null}
                onClick={() => void handleDownloadAllZips()}
                className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-cyan-200 border border-cyan-800/70 text-xs font-semibold rounded-lg"
              >
                {downloadingId === '__ALL__' ? 'Saving...' : `⬇ Download All ZIPs (${activeBatches.length})`}
              </button>
            </>
          )}
        </div>
      </div>

      {session?.isolatedOfflineTestOnly && (
        <div
          role="alert"
          className="p-2.5 bg-rose-950/75 border border-rose-700 rounded-lg text-rose-100 text-xs font-medium"
        >
          ⚠️ Isolated Offline Test Export ({session.catalogSourceMode}) — Synthetic/empty catalog used for offline testing only. Live/Production publication is strictly blocked for this session.
        </div>
      )}

      {error && (
        <div role="alert" className="p-2.5 bg-rose-950/70 border border-rose-700 rounded-lg text-rose-200 text-xs">
          {error}
        </div>
      )}

      {actionBanner && (
        <div className="p-2.5 bg-emerald-950/50 border border-emerald-700/70 rounded-lg text-emerald-200 text-xs">
          {actionBanner}
        </div>
      )}

      {/* Session Progress & Completeness Counters (collapsed so primary Step 3 uses authoritative summary) */}
      {session && gate && (
        <details open={!gate.canContinueToPublication} className="bg-slate-950/70 border border-slate-800 rounded-lg p-3 text-xs">
          <summary className="cursor-pointer select-none font-semibold text-slate-300 flex flex-wrap items-center justify-between gap-2">
            <span>📊 Advanced: WPR v2.0 Session &amp; Validation Counters</span>
            <span className="font-mono text-[11px] text-emerald-300">
              {gate.validatedOffersCount}/{gate.totalExportedOffers} Validated · {gate.outstandingOffersCount} Outstanding
            </span>
          </summary>
          <div className="mt-2.5 grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2 text-center">
            <div className="bg-slate-900/80 border border-slate-800 rounded-lg p-2">
              <div className="text-[10px] text-slate-400">Extracted / Eligible</div>
              <div className="text-sm font-bold text-white mt-0.5">
                {gate.totalExtractedOffers} / {gate.totalEligibleOffers}
              </div>
            </div>
            <div className="bg-slate-900/80 border border-slate-800 rounded-lg p-2">
              <div className="text-[10px] text-slate-400">Leaflets / Batches</div>
              <div className="text-sm font-bold text-indigo-300 mt-0.5">
                {uniqueLeafletsCount} / {gate.totalBatchesCount}
              </div>
            </div>
            <div className="bg-slate-900/80 border border-slate-800 rounded-lg p-2">
              <div className="text-[10px] text-slate-400">Validated Offers</div>
              <div className="text-sm font-bold text-emerald-300 mt-0.5">
                {gate.validatedOffersCount} / {gate.totalExportedOffers}
              </div>
            </div>
            <div className="bg-slate-900/80 border border-slate-800 rounded-lg p-2">
              <div className="text-[10px] text-slate-400">Outstanding</div>
              <div
                className={`text-sm font-bold mt-0.5 ${
                  gate.outstandingOffersCount > 0 ? 'text-amber-300' : 'text-emerald-400'
                }`}
              >
                {gate.outstandingOffersCount} offers · {gate.outstandingBatchesCount} batch
              </div>
            </div>
            <div className="bg-slate-900/80 border border-slate-800 rounded-lg p-2">
              <div className="text-[10px] text-slate-400">Product-Bearing</div>
              <div className="text-sm font-bold text-sky-300 mt-0.5">{gate.productBearingOffersCount}</div>
            </div>
            <div className="bg-slate-900/80 border border-slate-800 rounded-lg p-2">
              <div className="text-[10px] text-slate-400">Non-Item / Unident.</div>
              <div className="text-sm font-bold text-slate-300 mt-0.5">
                {gate.nonItemPromotionsCount} / {gate.unidentifiedOffersCount}
              </div>
            </div>
            <div className="bg-slate-900/80 border border-slate-800 rounded-lg p-2">
              <div className="text-[10px] text-slate-400">Publication-Ready</div>
              <div className="text-sm font-bold text-emerald-400 mt-0.5">{gate.publicationReadyOffersCount}</div>
            </div>
            <div className="bg-slate-900/80 border border-slate-800 rounded-lg p-2">
              <div className="text-[10px] text-slate-400">Needs Review (WPR)</div>
              <div className="text-sm font-bold text-amber-300 mt-0.5">{gate.exceptionalReviewOffersCount}</div>
            </div>
          </div>
        </details>
      )}

      {/* Excluded Offers Disposition */}
      {session && session.excludedOffers.length > 0 && (
        <div className="bg-slate-900/70 border border-slate-800 rounded-lg p-2.5 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-slate-300">
              Excluded from export (already published or non-exportable):{' '}
              <strong className="text-white">{session.excludedOffers.length}</strong> offer(s)
            </span>
            <button
              type="button"
              onClick={() => setShowExcludedDetails((prev) => !prev)}
              className="text-indigo-300 hover:text-indigo-200 underline text-[11px]"
            >
              {showExcludedDetails ? 'Hide details' : 'Show details'}
            </button>
          </div>
          {showExcludedDetails && (
            <ul className="mt-2 space-y-1 text-[11px] text-slate-400 max-h-44 overflow-y-auto">
              {session.excludedOffers.map((ex) => (
                <li key={ex.offerUniqueId} className="font-mono">
                  {ex.batchOfferKey} (p.{ex.pageNumber}, {ex.leafletId}) — {ex.reason}
                  {(ex.titleAr || ex.titleEn) && (
                    <span className="text-slate-300"> · [{ex.titleEn || ex.titleAr}]</span>
                  )}
                  {ex.recoverableForReexport && (
                    <span className="text-amber-300"> · [Recoverable on re-export after title fix]</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Resolution Batch Partition List */}
      {activeBatches.length > 0 && (
        <div className="overflow-x-auto border border-slate-800 rounded-lg">
          <table className="w-full text-left text-xs border-collapse">
            <thead className="bg-slate-900/90 text-slate-400 text-[11px]">
              <tr>
                <th className="p-2.5">Batch ID</th>
                <th className="p-2.5">Batch # / Ver</th>
                <th className="p-2.5">Leaflets</th>
                <th className="p-2.5">Offers</th>
                <th className="p-2.5">ZIP SHA-256</th>
                <th className="p-2.5">Status</th>
                <th className="p-2.5">Imported Output</th>
                <th className="p-2.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {activeBatches.map((b) => (
                <tr key={b.resBatchId} className="bg-slate-950/60 hover:bg-slate-900/50">
                  <td className="p-2.5 font-mono text-indigo-200">{b.resBatchId}</td>
                  <td className="p-2.5 text-slate-300">
                    {b.batchIndex}/{b.totalBatches} (v{b.batchVersion})
                  </td>
                  <td className="p-2.5 text-slate-300">{(b.sourceLeaflets || []).length}</td>
                  <td className="p-2.5 font-semibold text-white">{b.offerCount}</td>
                  <td className="p-2.5 font-mono text-[11px] text-slate-400" title={b.inputArchiveSha256 || ''}>
                    {(b.inputArchiveSha256 || '').slice(0, 12)}…
                  </td>
                  <td className="p-2.5">
                    <span
                      className={`inline-block px-2 py-0.5 rounded border text-[10px] font-semibold uppercase ${
                        STATUS_BADGE_MAP[b.status] || 'bg-slate-800 border-slate-700 text-slate-300'
                      }`}
                    >
                      {b.status}
                    </span>
                  </td>
                  <td className="p-2.5 text-[11px] text-slate-300">
                    {b.importedFileName ? (
                      <span className="font-mono">{b.importedFileName}</span>
                    ) : (
                      <span className="text-slate-500">Awaiting JSON import</span>
                    )}
                  </td>
                  <td className="p-2.5 text-right">
                    <button
                      type="button"
                      disabled={downloadingId !== null}
                      onClick={() => void handleDownloadBatchZip(b.resBatchId)}
                      className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-cyan-200 border border-cyan-800/60 rounded text-[11px] font-semibold"
                    >
                      {downloadingId === b.resBatchId ? 'Saving...' : '⬇ Download ZIP'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Multi-File JSON Import Zone */}
      <div
        onDragOver={(e) => {
          e.preventDefault()
          setIsDragOver(true)
        }}
        onDragLeave={() => setIsDragOver(false)}
        onDrop={(e) => void handleDropFiles(e)}
        data-testid="wpr-json-dropzone"
        className={`rounded-xl border-2 border-dashed p-4 transition-colors ${
          isDragOver
            ? 'border-indigo-400 bg-indigo-950/40'
            : 'border-slate-700 bg-slate-900/50 hover:border-slate-600'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="text-xs font-semibold text-white">
              📥 Import Consolidated Product Resolver v2.0 Output JSON Files (Any Order)
            </div>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Drag and drop one or multiple final <code>wifran.product_resolution.output/2.0</code> JSON files here — matched automatically by JSON <code>batch_id</code>, never filename. Checkpoint drafts are rejected.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={allowConflictReplacement}
                onChange={(e) => setAllowConflictReplacement(e.target.checked)}
                className="rounded border-slate-600 bg-slate-950"
              />
              Allow conflict replacement
            </label>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              multiple
              data-testid="wpr-json-file-input"
              onChange={(e) => void handleBrowserFileInputChange(e)}
              className="hidden"
            />
            <button
              type="button"
              disabled={importing || activeBatches.length === 0}
              onClick={() => void handleSelectFilesDialog()}
              className="px-3 py-1.5 bg-sky-700 hover:bg-sky-600 disabled:opacity-40 text-white text-xs font-semibold rounded-lg"
            >
              {importing ? '⏳ Validating JSON...' : '📂 Select Output JSON Files'}
            </button>
          </div>
        </div>

        {importResults.length > 0 && (
          <div className="mt-3 space-y-1.5">
            {importResults.map((res, idx) => (
              <div
                key={`${res.fileName}-${idx}`}
                className={`p-2 rounded border text-[11px] ${
                  res.outcome === 'rejected'
                    ? 'bg-rose-950/60 border-rose-800 text-rose-200'
                    : res.outcome === 'idempotent_replay'
                      ? 'bg-slate-900 border-slate-700 text-slate-300'
                      : 'bg-emerald-950/50 border-emerald-800 text-emerald-200'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2 font-mono">
                  <span>
                    {res.fileName} {res.resBatchId ? `→ ${res.resBatchId}` : ''}
                  </span>
                  <span className="uppercase font-bold">{res.outcome}</span>
                </div>
                {res.errors.length > 0 && (
                  <ul className="list-disc ml-4 mt-1 text-rose-200">
                    {res.errors.map((errMsg, i) => (
                      <li key={i}>{errMsg}</li>
                    ))}
                  </ul>
                )}
                {res.warnings.length > 0 && (
                  <ul className="list-disc ml-4 mt-1 text-amber-200">
                    {res.warnings.map((wMsg, i) => (
                      <li key={i}>{wMsg}</li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Reconciliation Summary & Publication Gate Controls */}
      {session && gate && (
        <div className="bg-slate-900/70 border border-slate-800 rounded-xl p-3 space-y-2.5">
          {!canGenerateExport && (
            <div className="text-[11px] text-amber-300 bg-amber-950/40 border border-amber-800/60 rounded p-2">
              ⚠ WPR ZIP export/regeneration is locked until extraction completes cleanly
              {exportBlockedReason ? `: ${exportBlockedReason}` : '.'}
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-0.5">
              <div className="text-xs font-bold text-white">
                {gate.canContinueToPublication && (canContinueToStep4 ?? true)
                  ? '✅ All Product Resolution batches validated & reconciled'
                  : gate.canContinueToPublication && canContinueToStep4 === false
                    ? '⏳ Complete Wifran Offer Recovery (WOR) below before Step 4 Publication'
                    : '⛔ Publication Blocked Until All Resolution Batches Complete'}
              </div>
              {session.reconciliation ? (
                <div className="text-[11px] text-slate-300">
                  Cross-batch merged products:{' '}
                  <strong>{session.reconciliation.newProductsMergedAcrossBatchesCount}</strong> · Deduplicated against live catalog:{' '}
                  <strong>{session.reconciliation.newProductsDeduplicatedAgainstDbCount}</strong> · New products (supported/provisional):{' '}
                  <strong>
                    {session.reconciliation.supportedNewProductsCount}/{session.reconciliation.provisionalNewProductsCount}
                  </strong>{' '}
                  · Brands (reused/staged):{' '}
                  <strong>
                    {session.reconciliation.reusedBrandsCount}/{session.reconciliation.newBrandsStagedCount}
                  </strong>{' '}
                  · Category proposals: <strong>{session.reconciliation.categoryAssignmentsCount}</strong>
                </div>
              ) : (
                <div className="text-[11px] text-slate-400">
                  {gate.blockingReasons.join(' • ') || 'Import all resolution batch JSON outputs to run reconciliation.'}
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {gate.allBatchesValidated && (
                <button
                  type="button"
                  disabled={reconciling}
                  onClick={() => void runReconcile()}
                  className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-indigo-200 border border-indigo-700/70 text-xs font-semibold rounded-lg"
                >
                  {reconciling ? '⏳ Reconciling...' : '🔄 Re-run Catalog Reconciliation'}
                </button>
              )}

              {onContinueToPublication && (
                <button
                  type="button"
                  disabled={!gate.canContinueToPublication || canContinueToStep4 === false}
                  title={canContinueToStep4 === false ? step4BlockedReason || 'Complete WOR before Step 4' : undefined}
                  onClick={onContinueToPublication}
                  className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-xs font-bold rounded-lg"
                >
                  Continue to Step 4 Publication Review →
                </button>
              )}
            </div>
          </div>

          {((!gate.canContinueToPublication && gate.blockingReasons.length > 0) ||
            (canContinueToStep4 === false && step4BlockedReason)) && (
            <div className="text-[11px] text-amber-300 bg-amber-950/40 border border-amber-800/60 rounded p-2">
              Blocking reasons:{' '}
              {[...gate.blockingReasons, ...(canContinueToStep4 === false && step4BlockedReason ? [step4BlockedReason] : [])].join(' | ')}
            </div>
          )}
        </div>
      )}
    </section>
  )
}
