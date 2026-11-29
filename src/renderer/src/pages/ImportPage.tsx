import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { PageHeader } from '../components/PageHeader'
import { useReferenceData } from '../hooks/useReferenceData'
import { useAppHealth } from '../hooks/useAppHealth'
import { MultiPdfSelector, evaluateSelectedFilePages } from '../components/batch/MultiPdfSelector'
import { BatchProgressDashboard } from '../components/batch/BatchProgressDashboard'
import { UnifiedBatchPreview } from '../components/batch/UnifiedBatchPreview'
import type { SelectedPdfFile } from '../../../shared/types/importForm'
import type { BatchManifest, ExtractionPipelineMode } from '../../../shared/types/batchExtraction'
import {
  mergeSupermarketCatalogLists,
  type PendingSupermarketCatalogEntry
} from '../../../shared/utils/supermarketCandidateUtils'
import { resolveB1ModelConfig } from '../../../shared/utils/b1ModelSelection'

export interface ImportPageProps {
  /** Incremented ONLY when the operator explicitly clicks/switches to the Import tab. */
  resetTrigger?: number
}

export function ImportPage({ resetTrigger }: ImportPageProps = {}): JSX.Element {
  const [batchFiles, setBatchFiles] = useState<SelectedPdfFile[]>([])
  const [batchPipelineMode, setBatchPipelineMode] = useState<ExtractionPipelineMode>('hybrid_v3')
  const [geminiInferenceMode] = useState<'standard' | 'flex'>('flex')
  const [targetDatabaseContext, setTargetDatabaseContext] = useState<'PRODUCTION_UI' | 'DEVELOPMENT_TEST'>('PRODUCTION_UI')
  const [activeBatchId, setActiveBatchId] = useState<string | null>(null)
  const [batchView, setBatchView] = useState<'selector' | 'progress' | 'preview'>('selector')
  const [previewInitialStep, setPreviewInitialStep] = useState<3 | 4>(3)
  const [isBatchExtracting, setIsBatchExtracting] = useState<boolean>(false)
  const [availableBatches, setAvailableBatches] = useState<BatchManifest[]>([])
  const [pendingCatalogSupermarkets] = useState<PendingSupermarketCatalogEntry[]>([])
  const [selectorResetNonce, setSelectorResetNonce] = useState<number>(0)
  const [batchResumeNonce, setBatchResumeNonce] = useState<number>(0)
  const lastResetTriggerRef = useRef<number | undefined>(resetTrigger)
  const extractionAttemptTokenRef = useRef<number>(0)
  const newlyAuthorizedBatchIdRef = useRef<string | null>(null)

  const { data } = useReferenceData()
  const { health } = useAppHealth()

  useEffect(() => {
    if (health?.databaseEnvironment?.context === 'DEVELOPMENT_TEST') {
      setTargetDatabaseContext('DEVELOPMENT_TEST')
    } else {
      setTargetDatabaseContext('PRODUCTION_UI')
    }
  }, [health?.databaseEnvironment?.context])

  const effectiveSupermarkets = useMemo(
    () => mergeSupermarketCatalogLists<any>(data?.supermarkets || [], pendingCatalogSupermarkets),
    [data?.supermarkets, pendingCatalogSupermarkets]
  )

  const loadBatchesList = useCallback(async () => {
    try {
      if (window.wifranExtractor?.batch?.list) {
        const list = await window.wifranExtractor.batch.list()
        setAvailableBatches(list)
      }
    } catch {
      // Non-fatal
    }
  }, [])

  useEffect(() => {
    void loadBatchesList()
  }, [loadBatchesList])

  const resetToFreshSelector = useCallback(() => {
    extractionAttemptTokenRef.current += 1
    newlyAuthorizedBatchIdRef.current = null
    setBatchFiles([])
    setActiveBatchId(null)
    setBatchView('selector')
    setPreviewInitialStep(3)
    setIsBatchExtracting(false)
    setSelectorResetNonce((prev) => prev + 1)
    void window.wifranExtractor?.batch?.setActiveSession?.({
      schemaVersion: 'wifran.workflow.session/1.0',
      activeBatchId: null,
      activeStep: 1,
      selectedLeafletIds: [],
      updatedAt: new Date().toISOString()
    })
    void loadBatchesList()
  }, [loadBatchesList])

  // Reset to fresh PDF/file selection ONLY when operator explicitly clicks/navigates to Import tab
  useEffect(() => {
    if (resetTrigger !== undefined && resetTrigger !== lastResetTriggerRef.current) {
      lastResetTriggerRef.current = resetTrigger
      resetToFreshSelector()
    }
  }, [resetTrigger, resetToFreshSelector])

  const handleStartBatchExtraction = async (startOpts?: {
    approvedMaxBudgetUsd?: number
    targetDatabaseContext?: 'PRODUCTION_UI' | 'DEVELOPMENT_TEST'
    forceReextract?: boolean
    b1ModelSelection?: import('../../../shared/utils/b1ModelSelection').B1ModelConfig
    renderDpi?: 200 | 400
  }) => {
    if (batchFiles.length === 0) return
    const evaluated = batchFiles.map((f) => ({
      file: f,
      evalSel: evaluateSelectedFilePages(f, batchPipelineMode)
    }))
    const invalid = evaluated.find((e) => e.evalSel.error || e.evalSel.selectedPages.length === 0)
    if (invalid) {
      alert(`Invalid page selection for ${invalid.file.name}: ${invalid.evalSel.error || 'No pages selected.'}`)
      return
    }

    const effectiveDbCtx = startOpts?.targetDatabaseContext ?? targetDatabaseContext
    const attemptToken = ++extractionAttemptTokenRef.current
    setIsBatchExtracting(true)
    try {
      // Mandatory extraction preflight verification
      const preflight = await window.wifranExtractor.batch.validatePreflight({
        files: evaluated.map(({ file: f, evalSel }) => ({
          path: f.path,
          name: f.name,
          sizeBytes: f.sizeBytes,
          contentFingerprint: f.contentFingerprint,
          pageCount: f.pageCount,
          pagesToProcess: evalSel.selectedPages,
          mtimeMs: f.mtimeMs
        })),
        extractionPipelineMode: batchPipelineMode,
        modelId: startOpts?.b1ModelSelection?.model || 'gemini-3.8-flash',
        tier: startOpts?.b1ModelSelection?.tier || 'flex',
        renderDpi: startOpts?.renderDpi ?? 400,
        approvedMaxBudgetUsd: startOpts?.approvedMaxBudgetUsd ?? null,
        forceReextract: Boolean(startOpts?.forceReextract)
      })

      if (!preflight.ok || !preflight.canExecute) {
        alert(
          `Extraction Preflight Blocked:\n${preflight.error?.message || preflight.reauthorizationReason || 'Preflight verification failed.'}`
        )
        if (extractionAttemptTokenRef.current === attemptToken) {
          setIsBatchExtracting(false)
        }
        return
      }

      if (preflight.requiresOperatorReauthorization) {
        const confirmAuth = window.confirm(
          `Scope/Budget Update:\n${preflight.reauthorizationReason}\n\nProceed with spending cap $${preflight.maxAuthorizedCapUsd.toFixed(4)} USD?`
        )
        if (!confirmAuth) {
          if (extractionAttemptTokenRef.current === attemptToken) {
            setIsBatchExtracting(false)
          }
          return
        }
      }

      const manifest = await window.wifranExtractor.batch.create({
        files: evaluated.map(({ file: f, evalSel }) => ({
          path: f.path,
          name: f.name,
          sizeBytes: f.sizeBytes,
          contentFingerprint: f.contentFingerprint,
          pageCount: f.pageCount,
          mtimeMs: f.mtimeMs,
          pageSelectionMode: evalSel.mode,
          ...(evalSel.mode === 'specific' ? { pageSelectionInput: f.pageSelectionInput, pagesToProcess: evalSel.selectedPages } : {})
        })),
        executionMode: geminiInferenceMode,
        extractionPipelineMode: batchPipelineMode,
        model: resolveB1ModelConfig(startOpts?.b1ModelSelection).model,
        b1ModelOptionKey: startOpts?.b1ModelSelection?.key,
        b1ModelSelection: startOpts?.b1ModelSelection,
        renderDpi: startOpts?.renderDpi ?? 400,
        approvedMaxBudgetUsd: startOpts?.approvedMaxBudgetUsd ?? null,
        autoRunCatalogMatching: true,
        targetDatabaseContext: effectiveDbCtx
      })

      void window.wifranExtractor?.batch?.setActiveSession?.({
        schemaVersion: 'wifran.workflow.session/1.0',
        activeBatchId: manifest.batchId,
        activeStep: 2,
        selectedLeafletIds: [],
        updatedAt: new Date().toISOString()
      })
      setActiveBatchId(manifest.batchId)
      newlyAuthorizedBatchIdRef.current = manifest.batchId
      setBatchResumeNonce((prev) => prev + 1)
      setBatchView('progress')
      void window.wifranExtractor.batch.start({
        batchId: manifest.batchId,
        autoRunCatalogMatching: true,
        forceReextract: Boolean(startOpts?.forceReextract),
        targetDatabaseContext: effectiveDbCtx,
        ...(batchPipelineMode === 'hybrid_v3'
          ? {
              hybridV3ExplicitAuthorization: true,
              hybridV3FeatureEnabled: true,
              hybridV3ExplicitLiveAuthorization: true,
              approvedMaxBudgetUsd: startOpts?.approvedMaxBudgetUsd ?? null
            }
          : {
              approvedMaxBudgetUsd: startOpts?.approvedMaxBudgetUsd ?? null
            })
      }).finally(() => {
        if (extractionAttemptTokenRef.current === attemptToken) {
          setIsBatchExtracting(false)
        }
        void loadBatchesList()
      })
    } catch (err: any) {
      console.error('Failed to start batch extraction:', err)
      alert(`Batch creation error: ${err.message}`)
      if (extractionAttemptTokenRef.current === attemptToken) {
        setIsBatchExtracting(false)
      }
    }
  }

  return (
    <div className="page-container">
      <div className="flex items-center justify-between mb-4">
        <PageHeader
          title="Batch Leaflets"
          description="Select multiple supermarket PDF leaflets, extract all offers via Gemini Flex PayGo, and review in a unified batch workspace."
        />
      </div>

      <div className="space-y-6">
        {batchView === 'selector' && (
          <div className="space-y-6">
            <MultiPdfSelector
              key={selectorResetNonce}
              selectedFiles={batchFiles}
              onFilesChange={setBatchFiles}
              onStartExtraction={handleStartBatchExtraction}
              isExtracting={isBatchExtracting}
              extractionPipelineMode={batchPipelineMode}
              onExtractionPipelineModeChange={setBatchPipelineMode}
              targetDatabaseContext={targetDatabaseContext}
              onTargetDatabaseContextChange={setTargetDatabaseContext}
            />

            {availableBatches.length > 0 && (
              <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-xl">
                <h3 className="text-sm font-semibold text-white mb-3 flex items-center gap-2">
                  <span>🗄️</span> Recent Batch Extractions
                </h3>
                <div className="overflow-hidden border border-slate-800 rounded-lg">
                  <table className="w-full text-left text-xs text-slate-300">
                    <thead className="bg-slate-950 text-slate-400 border-b border-slate-800">
                      <tr>
                        <th className="py-2.5 px-3 font-semibold">Batch ID</th>
                        <th className="py-2.5 px-3 font-semibold">PDF File(s)</th>
                        <th className="py-2.5 px-3 font-semibold">Created</th>
                        <th className="py-2.5 px-3 font-semibold">Leaflets</th>
                        <th className="py-2.5 px-3 font-semibold">Offers</th>
                        <th className="py-2.5 px-3 font-semibold">Status</th>
                        <th className="py-2.5 px-3 font-semibold text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60 bg-slate-900/60">
                      {availableBatches.map((b) => {
                        const pdfFileNames = (b.leaflets || []).map((l) => l.fileName).filter(Boolean)
                        return (
                        <tr key={b.batchId} className="hover:bg-slate-800/30 transition-colors">
                          <td className="py-2.5 px-3 font-mono text-indigo-300 font-medium">
                            {b.batchId}
                          </td>
                          <td className="py-2.5 px-3 text-slate-200 max-w-[260px]" title={pdfFileNames.join('\n')}>
                            {pdfFileNames.length > 0 ? (
                              <div className="flex flex-col gap-0.5">
                                {pdfFileNames.map((name, idx) => (
                                  <span key={`${b.batchId}-pdf-${idx}`} className="truncate">
                                    {name}
                                  </span>
                                ))}
                              </div>
                            ) : (
                              <span className="text-slate-500">—</span>
                            )}
                          </td>
                          <td className="py-2.5 px-3 text-slate-400">
                            {new Date(b.createdAt).toLocaleString()}
                          </td>
                          <td className="py-2.5 px-3 text-slate-300">
                            {b.totals.totalPdfs} ({b.totals.completedPdfs} completed)
                          </td>
                          <td className="py-2.5 px-3 text-amber-300 font-bold">
                            {b.totals.totalOffers}
                            {b.publishedOffers && Object.keys(b.publishedOffers).length > 0 && (
                              <span className="ml-1.5 text-[10px] font-normal text-emerald-300">
                                ({Object.keys(b.publishedOffers).length} published / {Math.max(0, b.totals.totalOffers - Object.keys(b.publishedOffers).length)} remaining)
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 px-3">
                            <span className={`px-2 py-0.5 rounded text-[10px] font-semibold ${
                              b.status === 'completed'
                                ? 'bg-emerald-950 text-emerald-300 border border-emerald-800'
                                : b.status === 'partially_published'
                                  ? 'bg-cyan-950 text-cyan-300 border border-cyan-800'
                                  : b.status === 'extracting'
                                    ? 'bg-indigo-950 text-indigo-300 border border-indigo-800 animate-pulse'
                                    : b.status === 'cancelled'
                                      ? 'bg-amber-950 text-amber-300 border border-amber-800'
                                      : 'bg-slate-800 text-slate-300'
                            }`}>
                              {b.status === 'partially_published' ? 'Partially Published' : b.status}
                            </span>
                          </td>
                          <td className="py-2.5 px-3 text-right">
                            <button
                              type="button"
                              onClick={async () => {
                                const freshManifest =
                                  (await window.wifranExtractor?.batch?.getManifest?.(b.batchId).catch(() => null)) ?? b
                                if (freshManifest && freshManifest !== b) {
                                  setAvailableBatches((prev) =>
                                    prev.map((item) => (item.batchId === b.batchId ? freshManifest : item))
                                  )
                                }
                                const effectiveStatus = freshManifest?.status ?? b.status
                                const nextStep: 2 | 3 =
                                  effectiveStatus === 'created' ||
                                  effectiveStatus === 'extracting' ||
                                  effectiveStatus === 'validating'
                                    ? 2
                                    : 3
                                const nextView = nextStep === 2 ? 'progress' : 'preview'
                                await window.wifranExtractor?.batch?.setActiveSession?.({
                                  schemaVersion: 'wifran.workflow.session/1.0',
                                  activeBatchId: b.batchId,
                                  activeStep: nextStep,
                                  selectedLeafletIds: [],
                                  updatedAt: new Date().toISOString()
                                })
                                setActiveBatchId(b.batchId)
                                newlyAuthorizedBatchIdRef.current = null
                                setBatchResumeNonce((prev) => prev + 1)
                                setBatchView(nextView)
                                if (nextStep === 3) setPreviewInitialStep(3)
                              }}
                              className="px-2.5 py-1 bg-indigo-600 hover:bg-indigo-500 text-white rounded text-xs transition-colors font-medium"
                            >
                              {b.status === 'created'
                                ? 'Setup & Start'
                                : b.status === 'extracting' || b.status === 'validating'
                                  ? 'View Queue'
                                  : b.status === 'partially_published'
                                    ? 'Reopen Deferred & Publish'
                                    : 'Review & Verify'}
                            </button>
                          </td>
                        </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}

        {batchView === 'progress' && activeBatchId && (
          <BatchProgressDashboard
            key={`${activeBatchId}:${batchResumeNonce}`}
            batchId={activeBatchId}
            catalogSupermarkets={effectiveSupermarkets}
            catalogRegions={data?.regions || []}
            catalogCities={data?.cities || []}
            autoAdvanceToStep3OnReady={newlyAuthorizedBatchIdRef.current === activeBatchId}
            onAutoAdvanceToStep3={() => {
              if (!activeBatchId) return
              newlyAuthorizedBatchIdRef.current = null
              void window.wifranExtractor?.batch?.setActiveSession?.({
                schemaVersion: 'wifran.workflow.session/1.0',
                activeBatchId,
                activeStep: 3,
                selectedLeafletIds: [],
                updatedAt: new Date().toISOString()
              })
              setPreviewInitialStep(3)
              setBatchView('preview')
            }}
            onOpenUnifiedPreview={async () => {
              newlyAuthorizedBatchIdRef.current = null
              await window.wifranExtractor?.batch?.setActiveSession?.({
                schemaVersion: 'wifran.workflow.session/1.0',
                activeBatchId,
                activeStep: 3,
                selectedLeafletIds: [],
                updatedAt: new Date().toISOString()
              })
              setPreviewInitialStep(3)
              setBatchView('preview')
            }}
            onBackToSelector={async () => {
              newlyAuthorizedBatchIdRef.current = null
              await window.wifranExtractor?.batch?.setActiveSession?.({
                schemaVersion: 'wifran.workflow.session/1.0',
                activeBatchId: null,
                activeStep: 1,
                selectedLeafletIds: [],
                updatedAt: new Date().toISOString()
              })
              setActiveBatchId(null)
              setBatchView('selector')
              void loadBatchesList()
            }}
            onSwitchBatch={async (newBatchId) => {
              newlyAuthorizedBatchIdRef.current = null
              await window.wifranExtractor?.batch?.setActiveSession?.({
                schemaVersion: 'wifran.workflow.session/1.0',
                activeBatchId: newBatchId,
                activeStep: 2,
                selectedLeafletIds: [],
                updatedAt: new Date().toISOString()
              })
              setActiveBatchId(newBatchId)
              setBatchResumeNonce((prev) => prev + 1)
              setBatchView('progress')
            }}
          />
        )}

        {batchView === 'preview' && activeBatchId && (
          <UnifiedBatchPreview
            key={`${activeBatchId}:${batchResumeNonce}`}
            batchId={activeBatchId}
            catalogSupermarkets={effectiveSupermarkets}
            catalogRegions={data?.regions || []}
            catalogCities={data?.cities || []}
            initialStep={previewInitialStep}
            onStepChange={(step) => {
              setPreviewInitialStep(step)
              if (activeBatchId) {
                void window.wifranExtractor?.batch?.setActiveSession?.({
                  schemaVersion: 'wifran.workflow.session/1.0',
                  activeBatchId,
                  activeStep: step,
                  selectedLeafletIds: [],
                  updatedAt: new Date().toISOString()
                })
              }
            }}
            onBack={async () => {
              await window.wifranExtractor?.batch?.setActiveSession?.({
                schemaVersion: 'wifran.workflow.session/1.0',
                activeBatchId,
                activeStep: 2,
                selectedLeafletIds: [],
                updatedAt: new Date().toISOString()
              })
              setBatchView('progress')
            }}
          />
        )}
      </div>
    </div>
  )
}
