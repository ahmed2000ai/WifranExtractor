import React, { useCallback, useEffect, useState } from 'react';
import type {
  WorExportResult,
  WorImportPreviewResult,
  WorRecoveryOverlayState,
  WorRecoverySessionState
} from '../../../../shared/types/offerRecoveryV1';
import type { WorkflowWorStageStatus } from '../../../../shared/utils/batchWorkflowState';

interface Props {
  batchId: string;
  recoveryPendingCount: number;
  excludedCount: number;
  targetDatabaseContext: 'PRODUCTION_UI' | 'DEVELOPMENT_TEST';
  wprComplete?: boolean;
  worStageStatus?: WorkflowWorStageStatus;
  worStatusMessage?: string;
  hasStaleWorExport?: boolean;
  onOverlayUpdated?: (overlay: WorRecoveryOverlayState | null) => void;
  onBatchUpdated: () => Promise<void> | void;
}

export const OfferRecoveryWorkspace: React.FC<Props> = ({
  batchId,
  recoveryPendingCount,
  excludedCount,
  targetDatabaseContext,
  wprComplete = false,
  worStatusMessage: upstreamStatusMessage,
  hasStaleWorExport = false,
  onOverlayUpdated,
  onBatchUpdated
}) => {
  const [session, setSession] = useState<WorRecoverySessionState | null>(null);
  const [overlay, setOverlay] = useState<WorRecoveryOverlayState | null>(null);
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [previewState, setPreviewState] = useState<{
    fileName: string;
    rawJsonText: string;
    preview: WorImportPreviewResult;
  } | null>(null);
  const [statusMessage, setStatusMessage] = useState<{
    kind: 'success' | 'error' | 'info';
    text: string;
  } | null>(null);

  const loadState = useCallback(async () => {
    const api = window.wifranExtractor?.offerRecovery;
    if (!api) return;
    try {
      const [sess, ov] = await Promise.all([api.getSession(batchId), api.getOverlay(batchId)]);
      setSession(sess ?? null);
      setOverlay(ov ?? null);
      onOverlayUpdated?.(ov ?? null);
    } catch {
      // ignore initial read failures cleanly
    }
  }, [batchId, onOverlayUpdated]);

  useEffect(() => {
    loadState();
  }, [loadState]);

  if (!window.wifranExtractor?.offerRecovery) {
    return null;
  }

  const latestAcceptedImport =
    session?.imports?.slice().reverse().find((i) => i.outcome === 'accepted') ?? null;

  if (!wprComplete) {
    return (
      <div
        data-testid="wor-locked-pending-wpr"
        className="px-4 py-3 rounded-xl bg-slate-900/75 border border-slate-700/80 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-300"
      >
        <div className="space-y-0.5">
          <div>
            <strong className="font-semibold text-white">🩺 Wifran Offer Recovery (WOR v1.1):</strong>{' '}
            {upstreamStatusMessage || 'Available after product resolution is complete.'}
          </div>
          {hasStaleWorExport && (
            <div className="text-[11px] text-amber-300">
              A previous preliminary WOR snapshot was invalidated because WPR state is incomplete or changed.
            </div>
          )}
        </div>
        <span className="font-mono text-[10px] px-2 py-0.5 rounded bg-slate-800 border border-slate-600 text-slate-300">
          Pending WPR
        </span>
      </div>
    );
  }

  if (recoveryPendingCount === 0 && !latestAcceptedImport && !previewState) {
    return (
      <div
        data-testid="wor-auto-skipped-banner"
        className="px-4 py-2.5 rounded-xl bg-emerald-950/35 border border-emerald-800/70 flex flex-wrap items-center justify-between gap-2 text-xs text-emerald-200"
      >
        <div>
          <strong className="font-semibold">✓ Offer Recovery (WOR v1.1):</strong> Automatically skipped — zero remaining recovery candidates after product resolution.
          {excludedCount > 0 ? ` (${excludedCount} confirmed non-item advertisement(s) accounted for and excluded.)` : ''}
        </div>
        <span className="font-mono text-[10px] px-2 py-0.5 rounded bg-emerald-950 border border-emerald-700/70 text-emerald-300">
          WOR Skipped
        </span>
      </div>
    );
  }

  const handleExportZip = async () => {
    const api = window.wifranExtractor?.offerRecovery;
    if (!api || !wprComplete) return;
    setExporting(true);
    setStatusMessage(null);
    try {
      const res: WorExportResult & { savedPath?: string | null; canceledSave?: boolean } =
        await api.exportPackage({
          batchId,
          databaseContext: targetDatabaseContext,
          saveWithDialog: true
        });
      setSession(res.session);
      if (res.skippedNoCandidates) {
        setStatusMessage({ kind: 'info', text: res.message });
      } else if (res.savedPath) {
        setStatusMessage({
          kind: 'success',
          text: `Exported ${res.exportRecord?.candidateCount ?? 0} recovery candidate(s) (${res.exportRecord?.excludedNonItemCount ?? 0} confirmed non-items excluded) -> ${res.savedPath}`
        });
      } else {
        setStatusMessage({
          kind: 'success',
          text: `${res.message} (Saved locally; click Save ZIP anytime to copy.)`
        });
      }
    } catch (err: any) {
      setStatusMessage({
        kind: 'error',
        text: err?.message || 'Failed to export WOR v1.0 ZIP package.'
      });
    } finally {
      setExporting(false);
    }
  };

  const handleSaveLatestZip = async () => {
    const api = window.wifranExtractor?.offerRecovery;
    if (!api) return;
    try {
      const res = await api.downloadZip({ batchId, recoveryId: session?.activeRecoveryId ?? undefined });
      if (!res.canceled && res.savedPath) {
        setStatusMessage({ kind: 'success', text: `Saved WOR Input ZIP to ${res.savedPath}` });
      }
    } catch (err: any) {
      setStatusMessage({ kind: 'error', text: err?.message || 'Failed to save WOR ZIP.' });
    }
  };

  const handleSelectAndPreview = async () => {
    const api = window.wifranExtractor?.offerRecovery;
    if (!api) return;
    setStatusMessage(null);
    try {
      const picked = await api.previewImport({
        batchId,
        databaseContext: targetDatabaseContext
      });
      if (picked.canceled || !picked.rawJsonText || !picked.preview) return;
      setPreviewState({
        fileName: picked.fileName || 'wor-output.json',
        rawJsonText: picked.rawJsonText,
        preview: picked.preview
      });
      if (!picked.preview.valid) {
        setStatusMessage({
          kind: 'error',
          text: `WOR output rejected during validation (${picked.preview.errors.length} error(s)).`
        });
      }
    } catch (err: any) {
      setStatusMessage({
        kind: 'error',
        text: err?.message || 'Failed to inspect WOR output JSON.'
      });
    }
  };

  const handleConfirmImport = async () => {
    const api = window.wifranExtractor?.offerRecovery;
    if (!api || !previewState) return;
    setImporting(true);
    setStatusMessage(null);
    try {
      const res = await api.importResult({
        batchId,
        rawJsonText: previewState.rawJsonText,
        fileName: previewState.fileName,
        databaseContext: targetDatabaseContext
      });
      if (res.session) setSession(res.session);
      if (res.overlay) {
        setOverlay(res.overlay);
        onOverlayUpdated?.(res.overlay);
      }
      if (res.outcome === 'rejected') {
        setStatusMessage({
          kind: 'error',
          text: `Import rejected: ${res.errors.join(' | ')}`
        });
      } else {
        setPreviewState(null);
        setStatusMessage({
          kind: 'success',
          text:
            res.outcome === 'idempotent_replay'
              ? `WOR result "${res.recoveryId}" was already imported cleanly (idempotent replay).`
              : `WOR result imported (${res.counts.keepCount} kept, ${res.counts.correctCount} corrected, ${res.counts.splitParentsCount} split -> ${res.counts.splitChildrenCreatedCount} offers, ${res.counts.promotionOnlyCount ?? 0} promotion-only, ${res.counts.excludeCount} excluded, ${res.counts.reviewCount} needing review). Local state updated only — Production publish remains manual in Step 4.`
        });
        await onBatchUpdated();
      }
    } catch (err: any) {
      setStatusMessage({
        kind: 'error',
        text: err?.message || 'Failed to import WOR output JSON.'
      });
    } finally {
      setImporting(false);
    }
  };

  const activeExport =
    session?.exports?.find((e) => e.recoveryId === session.activeRecoveryId && e.status !== 'superseded') ||
    session?.exports?.slice().reverse().find((e) => e.status !== 'superseded') ||
    null;

  return (
    <div
      data-testid="wor-recovery-workspace"
      className="bg-slate-900/90 border border-indigo-800/70 rounded-xl p-4 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold text-white flex items-center gap-2">
            <span>🩺 Wifran Offer Recovery v1.1 (WOR)</span>
            <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-indigo-950 border border-indigo-700 text-indigo-200">
              {recoveryPendingCount} Pending · {excludedCount} Excluded
            </span>
          </h3>
          <p className="text-xs text-slate-400 mt-0.5">
            Export unresolved/deferred offers for offline WOR skill recovery, then preview and apply the recovery JSON locally before Step 4 publication.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {recoveryPendingCount > 0 && (
            <button
              type="button"
              disabled={exporting}
              onClick={handleExportZip}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white"
            >
              {exporting ? 'Exporting ZIP...' : `📦 Export WOR Input ZIP (${recoveryPendingCount})`}
            </button>
          )}
          {activeExport && (
            <button
              type="button"
              onClick={handleSaveLatestZip}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200"
            >
              💾 Save WOR ZIP
            </button>
          )}
          {session && (
            <button
              type="button"
              disabled={importing}
              onClick={handleSelectAndPreview}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-700 hover:bg-emerald-600 disabled:opacity-40 text-white"
            >
              📥 Import WOR JSON
            </button>
          )}
        </div>
      </div>

      {statusMessage && (
        <div
          className={`p-2.5 rounded-lg border text-xs ${
            statusMessage.kind === 'error'
              ? 'bg-rose-950/50 border-rose-700 text-rose-200'
              : statusMessage.kind === 'success'
                ? 'bg-emerald-950/50 border-emerald-700 text-emerald-200'
                : 'bg-slate-950/70 border-slate-700 text-slate-300'
          }`}
        >
          {statusMessage.text}
        </div>
      )}

      {previewState && (
        <div className="bg-slate-950/90 border border-slate-700 rounded-lg p-3 space-y-2.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <strong className="text-white">Import Preview: {previewState.fileName}</strong>{' '}
              <span className="font-mono text-slate-400">({previewState.preview.recoveryId || 'unknown'})</span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setPreviewState(null)}
                className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!previewState.preview.valid || importing}
                onClick={handleConfirmImport}
                className="px-3 py-1 rounded bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-[11px] font-semibold"
              >
                {importing ? 'Applying Overlay...' : '✓ Apply WOR Recovery Overlay'}
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 md:grid-cols-6 gap-2 text-[11px]">
            <div className="bg-slate-900 p-2 rounded border border-slate-800">
              <span className="text-slate-400">Decisions:</span>{' '}
              <strong className="text-white font-mono">{previewState.preview.counts.decisionsTotal}</strong>
            </div>
            <div className="bg-slate-900 p-2 rounded border border-slate-800">
              <span className="text-slate-400">Keep/Correct:</span>{' '}
              <strong className="text-emerald-300 font-mono">
                {previewState.preview.counts.keepCount + previewState.preview.counts.correctCount}
              </strong>
            </div>
            <div className="bg-slate-900 p-2 rounded border border-slate-800">
              <span className="text-slate-400">Split:</span>{' '}
              <strong className="text-cyan-300 font-mono">
                {previewState.preview.counts.splitParentsCount}→{previewState.preview.counts.splitChildrenCreatedCount}
              </strong>
            </div>
            <div className="bg-slate-900 p-2 rounded border border-slate-800">
              <span className="text-slate-400">Exclude:</span>{' '}
              <strong className="text-slate-300 font-mono">{previewState.preview.counts.excludeCount}</strong>
            </div>
            <div className="bg-slate-900 p-2 rounded border border-slate-800">
              <span className="text-slate-400">Promotion Only:</span>{' '}
              <strong className="text-violet-300 font-mono">{previewState.preview.counts.promotionOnlyCount ?? 0}</strong>
            </div>
            <div className="bg-slate-900 p-2 rounded border border-slate-800">
              <span className="text-slate-400">Needs Review:</span>{' '}
              <strong className="text-amber-300 font-mono">{previewState.preview.counts.reviewCount}</strong>
            </div>
            <div className="bg-slate-900 p-2 rounded border border-slate-800">
              <span className="text-slate-400">New Products:</span>{' '}
              <strong className="text-indigo-300 font-mono">{previewState.preview.counts.newProductsAcceptedCount}</strong>
            </div>
          </div>

          {previewState.preview.errors.length > 0 && (
            <ul className="text-rose-300 text-[11px] list-disc pl-4 space-y-0.5 max-h-36 overflow-y-auto">
              {previewState.preview.errors.map((e, i) => (
                <li key={i}>{e}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {(activeExport || latestAcceptedImport || overlay) && (
        <details open={false} className="text-xs bg-slate-950/60 border border-slate-800 rounded-lg p-2.5">
          <summary className="cursor-pointer select-none font-semibold text-slate-300">
            Technical WOR Session &amp; Snapshot Details
          </summary>
          <div className="mt-2 space-y-1 text-[11px] text-slate-400 font-mono">
            {activeExport && (
              <div>
                Active Export: {activeExport.recoveryId} · Archive SHA-256: {activeExport.inputArchiveSha256.slice(0, 16)}… · Epoch gen {activeExport.snapshot.reset_generation} ({activeExport.snapshot.catalog_epoch_id})
              </div>
            )}
            {latestAcceptedImport && (
              <div>
                Last Accepted Import: {latestAcceptedImport.importOperationId} · Result SHA-256: {latestAcceptedImport.resultSha256.slice(0, 16)}…
              </div>
            )}
          </div>
        </details>
      )}
    </div>
  );
};
