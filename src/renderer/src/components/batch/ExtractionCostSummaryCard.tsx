import React from 'react';
import type { BatchExtractionCostSummary } from '../../../../shared/types/costAccounting';
import type { BatchManifest } from '../../../../shared/types/batchExtraction';

interface ExtractionCostSummaryCardProps {
  costSummary: BatchExtractionCostSummary | null | undefined;
  batchStatus?: string;
  manifest?: BatchManifest | null;
  compact?: boolean;
  className?: string;
}

function formatUsd4(val: number): string {
  return `$${val.toFixed(4)} USD`;
}

export const ExtractionCostSummaryCard: React.FC<ExtractionCostSummaryCardProps> = ({
  costSummary,
  batchStatus,
  manifest,
  compact = false,
  className = ''
}) => {
  if (!costSummary) {
    return null;
  }

  const {
    totalMeasuredCostUsd,
    categoryBreakdown,
    failedAndRetriedInformational,
    pagesAttempted,
    pagesCompleted,
    offersExtracted,
    totalApiCalls,
    cacheHitCallsCount,
    failedOrRetriedApiCalls,
    unknownCostRequestsCount,
    hasUnconfirmedCosts,
    totalInputTokens,
    totalOutputTokens,
    totalThinkingTokens,
    totalCachedInputTokens,
    avgCostPerExtractedOfferUsd,
    avgCostPerCompletedPageUsd,
    priorSessionsCostUsd,
    latestSessionCostUsd,
    maxAuthorizedSpendingUsd,
    overallBudgetRemainingUsd,
    overallBudgetReservedOrUncertainUsd = 0,
    overallPreventedRequestsCount = 0,
    overallBudgetExhausted = false,
    auxiliaryAiBudgetUsd = 0.10,
    auxiliaryAiSpentUsd = 0,
    auxiliaryAiReservedOrUncertainUsd = 0,
    auxiliaryAiRemainingUsd = Math.max(0, 0.10 - (auxiliaryAiSpentUsd || 0) - (auxiliaryAiReservedOrUncertainUsd || 0)),
    auxiliaryAiPreventedRequestsCount = 0,
    auxiliaryAiBudgetExhausted = false,
    auxiliaryAiLedgerIntegrityValid = true,
    matchingAiBudgetUsd = 0.50,
    matchingAiSpentUsd = categoryBreakdown?.catalog_matching || 0,
    matchingAiReservedOrUncertainUsd = 0,
    matchingAiRemainingUsd = Math.max(0, 0.50 - (matchingAiSpentUsd || 0) - (matchingAiReservedOrUncertainUsd || 0)),
    matchingAiPreventedRequestsCount = 0,
    matchingAiBudgetExhausted = false,
    lastCapStopReason = null,
    perLeaflet,
    perPage = [],
    measurementNote
  } = costSummary;

  const overallBudgetUsd = maxAuthorizedSpendingUsd ?? null;
  const overallMeasuredUsd = totalMeasuredCostUsd;
  const overallReservedOrUncertainUsd = overallBudgetReservedOrUncertainUsd || 0;
  const overallRemainingUsd =
    overallBudgetRemainingUsd !== undefined
      ? overallBudgetRemainingUsd
      : overallBudgetUsd != null
        ? Math.max(0, overallBudgetUsd - overallMeasuredUsd - overallReservedOrUncertainUsd)
        : null;
  const isFailedOrCancelled =
    batchStatus === 'failed' || batchStatus === 'cancelled' || batchStatus === 'completed_with_errors';

  const effectiveModel =
    costSummary.actualModel ||
    manifest?.b1ModelSelection?.model ||
    costSummary.b1Model ||
    manifest?.model ||
    'gemini-3.8-flash';
  const effectiveThinking =
    manifest?.b1ModelSelection?.thinkingLevel ||
    costSummary.thinkingLevel ||
    (effectiveModel.includes('hydrogen') ? 'MEDIUM' : 'HIGH');
  const requestedTier = (
    costSummary.requestedTier ||
    manifest?.executionMode ||
    'flex'
  ).toUpperCase();
  const hasVerifiedActualTier = Boolean(costSummary.actualTier);
  const verifiedActualTier = costSummary.actualTier ? costSummary.actualTier.toUpperCase() : null;
  const inferredPerPageProvider = perPage.find(
    (p) => p.provider === 'vertex_ai' || p.provider === 'gemini_developer'
  )?.provider;
  const effectiveActualProvider =
    costSummary.actualProvider ||
    (costSummary.fallbackActivated || perPage.some((p) => p.fallbackActivated)
      ? 'fallback_used'
      : inferredPerPageProvider || null);
  const verifiedProviderLabel =
    effectiveActualProvider === 'vertex_ai'
      ? 'Vertex AI'
      : effectiveActualProvider === 'fallback_used'
        ? 'Vertex AI → Developer API'
        : 'Developer API';
  const b1PromptLabel = costSummary.b1PromptVersion || 'Unavailable';
  const b1SchemaLabel = costSummary.b1SchemaVersion || 'Unavailable';
  const b2CostTotal =
    typeof categoryBreakdown.b2_routine_crop === 'number'
      ? categoryBreakdown.b2_routine_crop
      : categoryBreakdown.b2_selective_crop || 0;
  const b2PromptLabel =
    costSummary.b2PromptVersion ||
    (b2CostTotal > 0 ? 'Unavailable' : 'Not executed (policy disabled)');
  const effectiveDpi =
    costSummary.renderDpi ||
    manifest?.renderDpi ||
    (manifest?.leaflets?.[0]?.renderDpi) ||
    200;
  const dimensions =
    costSummary.transmittedImageDimensions ||
    manifest?.transmittedImageDimensions ||
    (manifest?.leaflets?.[0]?.renderedPageDimensions
      ? {
          width: manifest.leaflets[0].renderedPageDimensions.width,
          height: manifest.leaflets[0].renderedPageDimensions.height
        }
      : null);
  const dimensionsLabel = dimensions
    ? `${dimensions.width} × ${dimensions.height} px`
    : effectiveDpi === 400
      ? '~3305 × 4677 px (A4 @ 400 DPI)'
      : '~1654 × 2339 px (A4 @ 200 DPI)';

  return (
    <section
      aria-label="Extraction Cost Summary"
      className={`rounded-xl border ${
        hasUnconfirmedCosts
          ? 'border-amber-700/80 bg-amber-950/20'
          : isFailedOrCancelled
            ? 'border-rose-800/70 bg-slate-950/90'
            : 'border-cyan-800/70 bg-slate-950/90'
      } p-4 space-y-3.5 text-xs shadow-lg ${className}`}
    >
      {/* Header + Hero Total Cost */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
        <div>
          <h3 className="text-[11px] font-bold uppercase tracking-wider text-cyan-300">
            EXTRACTION COST SUMMARY
          </h3>
          <p className="text-[11px] text-slate-400 mt-0.5">
            {totalApiCalls === 0
              ? 'No paid Gemini API requests recorded ($0.0000).'
              : cacheHitCallsCount === totalApiCalls
                ? `All ${cacheHitCallsCount} lookup(s) served from local cache ($0.0000 API spend).`
                : `Measured across ${totalApiCalls} Gemini request(s) (${pagesCompleted}/${pagesAttempted} pages completed, ${offersExtracted} offers).`}
          </p>
        </div>

        <div className="text-right bg-slate-900/90 border border-cyan-700/60 rounded-lg px-4 py-2">
          <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">
            TOTAL GEMINI API COST{hasUnconfirmedCosts ? ' (MEASURED SUBTOTAL)' : ''}
          </div>
          <div className="text-lg font-extrabold font-mono text-cyan-300">
            TOTAL GEMINI API COST: {formatUsd4(totalMeasuredCostUsd)}
          </div>
          <div className="text-[11px] font-mono text-cyan-200 mt-0.5">
            Measured Gemini API Cost: {formatUsd4(totalMeasuredCostUsd)}
          </div>
          {unknownCostRequestsCount > 0 && (
            <div className="text-[11px] font-semibold text-amber-400 mt-0.5">
              +{unknownCostRequestsCount} request(s) with unconfirmed billing
            </div>
          )}
          {avgCostPerCompletedPageUsd != null && (
            <div className="text-[10px] font-mono text-slate-400 mt-0.5">
              Avg / Page: <span className="text-cyan-200 font-semibold">{formatUsd4(avgCostPerCompletedPageUsd)}</span>
            </div>
          )}
        </div>
      </div>

      {/* Engine, Resolution & Dimensions Strip */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-[11px] bg-slate-900/80 border border-slate-800 rounded-lg p-2.5">
        <div>
          <div className="text-[10px] uppercase font-semibold text-slate-400">Model &amp; Thinking</div>
          <div className="font-mono font-bold text-indigo-300 mt-0.5 truncate" title={`${effectiveModel} (${effectiveThinking})`}>
            {effectiveModel} <span className="text-[10px] text-indigo-200">({effectiveThinking})</span>
          </div>
        </div>
        <div>
          <div className="text-[10px] uppercase font-semibold text-slate-400">Actual Service Tier</div>
          <div className="font-mono font-bold mt-0.5">
            {hasVerifiedActualTier ? (
              <span className="text-emerald-300">
                {verifiedProviderLabel} {verifiedActualTier}
                {verifiedActualTier === 'FLEX' && (
                  <span className="text-[10px] text-emerald-400 ml-1">✓ Verified</span>
                )}
              </span>
            ) : (
              <span className="text-slate-400 font-medium">
                Unknown / Not Yet Verified{' '}
                <span className="text-[10px] text-slate-500 font-normal">
                  (Requested: {requestedTier})
                </span>
              </span>
            )}
          </div>
        </div>
        <div>
          <div className="text-[10px] uppercase font-semibold text-slate-400">Page Resolution</div>
          <div className="font-mono font-bold text-cyan-300 mt-0.5">
            {effectiveDpi} DPI <span className="text-[10px] text-cyan-200">({effectiveDpi === 400 ? 'High-Res' : 'Standard'})</span>
          </div>
        </div>
        <div>
          <div className="text-[10px] uppercase font-semibold text-slate-400">Transmitted Dimensions</div>
          <div className="font-mono font-bold text-amber-200 mt-0.5">
            {dimensionsLabel}
          </div>
        </div>
      </div>

      {/* Read-Only Prompt & Schema Contract Strip */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-[11px] bg-slate-900/60 border border-slate-800/80 rounded-lg px-2.5 py-2">
        <div className="truncate" title={b1PromptLabel}>
          <span className="text-[10px] uppercase font-semibold text-slate-400 mr-1.5">B1 Prompt:</span>
          <span className="font-mono text-slate-200">{b1PromptLabel}</span>
        </div>
        <div className="truncate" title={b1SchemaLabel}>
          <span className="text-[10px] uppercase font-semibold text-slate-400 mr-1.5">B1 Schema:</span>
          <span className="font-mono text-slate-200">{b1SchemaLabel}</span>
        </div>
        <div className="truncate" title={b2PromptLabel}>
          <span className="text-[10px] uppercase font-semibold text-slate-400 mr-1.5">B2 Crop Prompt:</span>
          <span className="font-mono text-slate-300">{b2PromptLabel}</span>
        </div>
      </div>

      {/* Unconfirmed Cost Warning */}
      {hasUnconfirmedCosts && (
        <div className="p-2.5 rounded-lg bg-amber-950/60 border border-amber-700/80 text-amber-200 text-[11px]">
          ⚠ <strong>{unknownCostRequestsCount} request(s)</strong> terminated without API-reported token metadata (
          <code className="font-mono">unavailable_unknown</code>). These are NOT treated as $0.0000; check Google Cloud
          Billing for final charges.
        </div>
      )}

      {costSummary.pricingAssumptionNote && (
        <div className="p-2 rounded-lg bg-slate-900/80 border border-slate-700 text-slate-300 text-[11px]">
          ℹ {costSummary.pricingAssumptionNote}
        </div>
      )}

      {/* Key Operational Metrics */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5">
        <div className="bg-slate-900/75 border border-slate-800 rounded-lg px-3 py-2">
          <div className="text-[10px] text-slate-400">Pages Attempted / Completed</div>
          <div className="font-mono font-bold text-slate-100 mt-0.5">
            {pagesAttempted} / {pagesCompleted}
          </div>
        </div>
        <div className="bg-slate-900/75 border border-slate-800 rounded-lg px-3 py-2">
          <div className="text-[10px] text-slate-400">Offers Extracted</div>
          <div className="font-mono font-bold text-amber-300 mt-0.5">{offersExtracted}</div>
        </div>
        <div className="bg-slate-900/75 border border-slate-800 rounded-lg px-3 py-2">
          <div className="text-[10px] text-slate-400">API Calls (Cache / Failed)</div>
          <div className="font-mono font-bold text-slate-100 mt-0.5">
            {totalApiCalls} <span className="text-[10px] text-slate-400">({cacheHitCallsCount} cache · {failedOrRetriedApiCalls} failed)</span>
          </div>
        </div>
        <div className="bg-slate-900/75 border border-slate-800 rounded-lg px-3 py-2">
          <div className="text-[10px] text-slate-400">Avg Cost / Offer &amp; Page</div>
          <div className="font-mono font-bold text-cyan-200 mt-0.5">
            {avgCostPerExtractedOfferUsd != null ? `$${avgCostPerExtractedOfferUsd.toFixed(4)}/offer` : 'N/A (0 offers)'}
            {' · '}
            {avgCostPerCompletedPageUsd != null ? `$${avgCostPerCompletedPageUsd.toFixed(4)}/page` : 'N/A (0 pages)'}
          </div>
        </div>
      </div>

      {/* Token & Session Scope Row */}
      <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-900/60 border border-slate-800 rounded-lg px-3 py-2 text-[11px] font-mono text-slate-300">
        <div>
          Tokens: In <strong className="text-white">{totalInputTokens.toLocaleString()}</strong> · Out{' '}
          <strong className="text-white">{totalOutputTokens.toLocaleString()}</strong> · Thinking{' '}
          <strong className="text-indigo-300">{totalThinkingTokens.toLocaleString()}</strong>
          {totalCachedInputTokens > 0 && (
            <>
              {' '}
              · Cached <strong className="text-emerald-300">{totalCachedInputTokens.toLocaleString()}</strong>
            </>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {priorSessionsCostUsd > 0 && (
            <span>
              Prior: <strong className="text-slate-200">{formatUsd4(priorSessionsCostUsd)}</strong> · Latest:{' '}
              <strong className="text-cyan-300">{formatUsd4(latestSessionCostUsd)}</strong>
            </span>
          )}
          {typeof maxAuthorizedSpendingUsd === 'number' && maxAuthorizedSpendingUsd > 0 && (
            <span>
              Max Authorized Cap: <strong className="text-amber-300">{formatUsd4(maxAuthorizedSpendingUsd)}</strong>
            </span>
          )}
        </div>
      </div>

      {/* Measured B1 Cost Per Page Breakdown Table */}
      {!compact && perPage.length > 0 && (
        <div className="overflow-hidden border border-slate-800 rounded-lg">
          <div className="bg-slate-900 px-3 py-1.5 border-b border-slate-800 flex items-center justify-between">
            <span className="text-[11px] font-semibold text-slate-300">
              Measured B1 &amp; Stage Cost per Page (Tier-Specific Rates)
            </span>
            <span className="text-[10px] text-slate-400 font-mono">
              {perPage.length} page(s) recorded
            </span>
          </div>
          <table className="w-full text-left text-[11px]">
            <thead className="bg-slate-950/80 text-slate-400 border-b border-slate-800">
              <tr>
                <th className="py-1 px-3">Page</th>
                <th className="py-1 px-3 text-right">Offers</th>
                <th className="py-1 px-3 text-right">Calls (Retries / Ops)</th>
                <th className="py-1 px-3 text-right">B1 Extraction</th>
                <th className="py-1 px-3 text-right">B2 / Meta / Recov</th>
                <th className="py-1 px-3 text-right">Total Measured</th>
                <th className="py-1 px-3 text-right">Elapsed</th>
                <th className="py-1 px-3 text-center">Provider</th>
                <th className="py-1 px-3 text-center">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 bg-slate-950/40 text-slate-200 font-mono">
              {perPage.map((pg) => {
                const opsNotes: string[] = [];
                if (pg.retryAttempts && pg.retryAttempts > 0) {
                  opsNotes.push(`${pg.retryAttempts} ${pg.retryAttempts === 1 ? 'retry' : 'retries'}`);
                } else if (pg.failedOrRetriedCallsCount > 0 && pg.apiCallsCount === 1) {
                  opsNotes.push('failed');
                }
                if ((pg.metadataCallsCount ?? 0) > 0) opsNotes.push(`${pg.metadataCallsCount} MV`);
                if ((pg.b2CallsCount ?? 0) > 0) opsNotes.push(`${pg.b2CallsCount} B2`);
                if ((pg.recoveryCallsCount ?? 0) > 0) opsNotes.push(`${pg.recoveryCallsCount} Recov`);
                const nonB1Cost = (pg.b2CostUsd || 0) + (pg.recoveryCostUsd || 0) + (pg.otherCostUsd || 0);
                return (
                <tr key={`${pg.leafletId}-p${pg.pageNumber}`} className="hover:bg-slate-800/30">
                  <td className="py-1 px-3 font-sans font-medium text-slate-300">
                    Page {pg.pageNumber}
                  </td>
                  <td className="py-1 px-3 text-right text-amber-300 font-semibold">
                    {pg.offersExtracted ?? 0}
                  </td>
                  <td className="py-1 px-3 text-right text-slate-300 text-[10px]">
                    {pg.apiCallsCount} {opsNotes.length > 0 ? `(${opsNotes.join(' · ')})` : '(0 retries)'}
                  </td>
                  <td className="py-1 px-3 text-right text-indigo-300">
                    {formatUsd4(pg.b1CostUsd)}
                  </td>
                  <td className="py-1 px-3 text-right text-slate-300">
                    {formatUsd4(nonB1Cost)}
                    {(pg.metadataCostUsd || 0) > 0 || (pg.recoveryCostUsd || 0) > 0 ? (
                      <div className="text-[9px] text-slate-400">
                        {(pg.metadataCostUsd || 0) > 0 ? `MV $${(pg.metadataCostUsd || 0).toFixed(4)}` : ''}
                        {(pg.metadataCostUsd || 0) > 0 && (pg.recoveryCostUsd || 0) > 0 ? ' · ' : ''}
                        {(pg.recoveryCostUsd || 0) > 0 ? `Recov $${(pg.recoveryCostUsd || 0).toFixed(4)}` : ''}
                      </div>
                    ) : null}
                  </td>
                  <td className="py-1 px-3 text-right font-bold text-cyan-300">
                    {formatUsd4(pg.measuredCostUsd)}
                  </td>
                  <td className="py-1 px-3 text-right text-slate-400 text-[10px]">
                    {pg.elapsedTimeMs ? `${(pg.elapsedTimeMs / 1000).toFixed(1)}s` : '—'}
                  </td>
                  <td className="py-1 px-3 text-center font-sans">
                    {pg.fallbackActivated ? (
                      <span className="text-[10px] text-amber-300 font-semibold" title="Vertex AI Flex → Gemini Developer API Flex failover">
                        Vertex → Dev
                      </span>
                    ) : pg.provider === 'vertex_ai' ? (
                      <span className="text-[10px] text-purple-300">Vertex AI</span>
                    ) : pg.provider === 'gemini_developer' ? (
                      <span className="text-[10px] text-blue-300">Dev API</span>
                    ) : pg.provider === 'cache' ? (
                      <span className="text-[10px] text-slate-400">Cache</span>
                    ) : (
                      <span className="text-[10px] text-slate-500">—</span>
                    )}
                  </td>
                  <td className="py-1 px-3 text-center font-sans">
                    {pg.status === 'completed' || pg.completed ? (
                      <span className="text-[10px] text-emerald-400 font-semibold">✓ Completed</span>
                    ) : pg.status === 'deadline_exceeded' ? (
                      <span
                        className="text-[10px] text-amber-400 font-semibold"
                        title="Provider deadline exceeded (HTTP 504). Work preserved; recoverable with operator authorization."
                      >
                        ⏱ Deadline Exceeded
                      </span>
                    ) : pg.status === 'capacity_unavailable' ? (
                      <span
                        className="text-[10px] text-amber-400 font-semibold"
                        title="Model capacity unavailable. Work preserved; retryable."
                      >
                        ⚠ Capacity Unavailable
                      </span>
                    ) : pg.status === 'failed' ? (
                      <span className="text-[10px] text-rose-400 font-semibold">✕ Failed</span>
                    ) : pg.status === 'in_progress' ? (
                      <span className="text-[10px] text-indigo-400 font-semibold">In Progress</span>
                    ) : pg.status === 'queued' ? (
                      <span className="text-[10px] text-slate-500 font-medium">Queued</span>
                    ) : (
                      <span className="text-[10px] text-slate-400 font-medium">Pending</span>
                    )}
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Mutually Exclusive 5-Category Reconciliation Table */}
      {!compact && (
        <div className="overflow-hidden border border-slate-800 rounded-lg">
          <table className="w-full text-left text-[11px]">
            <thead className="bg-slate-900 text-slate-400 border-b border-slate-800">
              <tr>
                <th className="py-1.5 px-3 font-semibold">Stage Category (Mutually Exclusive)</th>
                <th className="py-1.5 px-3 font-semibold text-right">Measured Cost (USD)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 bg-slate-950/60 text-slate-200">
              <tr>
                <td className="py-1.5 px-3">B1 — Full-page extraction</td>
                <td className="py-1.5 px-3 text-right font-mono">{formatUsd4(categoryBreakdown.b1_full_page)}</td>
              </tr>
              <tr>
                <td className="py-1.5 px-3">
                  B2 — Selective crop analysis
                  {(categoryBreakdown.hydrogen_high_recovery ?? 0) > 0 && (
                    <div className="text-[10px] text-slate-400 pl-2 mt-0.5 space-y-0.5 font-sans">
                      <div>• Routine crops: <span className="font-mono text-slate-300">{formatUsd4(categoryBreakdown.b2_routine_crop || 0)}</span></div>
                      <div>• Hydrogen HIGH recovery: <span className="font-mono text-indigo-300">{formatUsd4(categoryBreakdown.hydrogen_high_recovery || 0)}</span></div>
                    </div>
                  )}
                </td>
                <td className="py-1.5 px-3 text-right font-mono align-top">{formatUsd4(categoryBreakdown.b2_selective_crop)}</td>
              </tr>
              <tr>
                <td className="py-1.5 px-3">AI catalog matching</td>
                <td className="py-1.5 px-3 text-right font-mono">{formatUsd4(categoryBreakdown.catalog_matching)}</td>
              </tr>
              <tr>
                <td className="py-1.5 px-3">Metadata discovery</td>
                <td className="py-1.5 px-3 text-right font-mono">{formatUsd4(categoryBreakdown.metadata_discovery)}</td>
              </tr>
              <tr>
                <td className="py-1.5 px-3">Other Gemini operations</td>
                <td className="py-1.5 px-3 text-right font-mono">{formatUsd4(categoryBreakdown.other_gemini)}</td>
              </tr>
            </tbody>
            <tfoot className="bg-slate-900/90 border-t border-cyan-800/70 font-bold text-cyan-300">
              <tr>
                <td className="py-2 px-3">TOTAL GEMINI API COST</td>
                <td className="py-2 px-3 text-right font-mono">{formatUsd4(totalMeasuredCostUsd)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}

      {/* Three Independent Non-Additive Budget Cap Strips */}
      <div className="space-y-2.5">
        {/* Overall Batch Authorized Cap */}
        <div className="rounded-lg border border-indigo-800/70 bg-slate-900/80 px-3 py-2.5 text-[11px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="font-semibold uppercase tracking-wide text-indigo-200">
                Overall Batch Spending Cap
              </span>
              <span
                className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                  overallBudgetExhausted
                    ? 'bg-rose-950/80 text-rose-300 border border-rose-700/70'
                    : overallBudgetUsd != null
                      ? 'bg-emerald-950/70 text-emerald-300 border border-emerald-700/60'
                      : 'bg-slate-800 text-slate-300 border border-slate-700'
                }`}
              >
                {overallBudgetUsd == null ? 'Uncapped / Legacy' : overallBudgetExhausted ? 'Cap Reached' : 'Within Overall Cap'}
              </span>
            </div>
            <span className="text-[10px] text-slate-400">
              Governs ALL stages combined (Primary B1 + Auxiliary AI + Product Matching)
            </span>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-2 mt-2 font-mono">
            <div>
              <div className="text-[10px] font-sans text-slate-400">Authorized Cap</div>
              <div className="font-bold text-slate-100">
                {overallBudgetUsd != null ? formatUsd4(overallBudgetUsd) : '—'}
              </div>
            </div>
            <div>
              <div className="text-[10px] font-sans text-slate-400">Total Measured</div>
              <div className="font-bold text-cyan-300">{formatUsd4(overallMeasuredUsd)}</div>
            </div>
            <div>
              <div className="text-[10px] font-sans text-slate-400">Reserved / Uncertain</div>
              <div className="font-bold text-orange-300">{formatUsd4(overallReservedOrUncertainUsd)}</div>
            </div>
            <div>
              <div className="text-[10px] font-sans text-slate-400">Overall Remaining</div>
              <div className={`font-bold ${overallBudgetExhausted ? 'text-rose-300' : 'text-emerald-300'}`}>
                {overallRemainingUsd != null ? formatUsd4(overallRemainingUsd) : '—'}
              </div>
            </div>
            <div>
              <div className="text-[10px] font-sans text-slate-400">Prevented by Cap</div>
              <div className="font-bold text-slate-200">{overallPreventedRequestsCount} request(s)</div>
            </div>
          </div>
        </div>

        {/* Auxiliary AI Budget Cap Strip (Subset of Total Gemini API Cost — Non-Additive) */}
        <div className="rounded-lg border border-slate-800 bg-slate-900/70 px-3 py-2.5 text-[11px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="font-semibold uppercase tracking-wide text-slate-300">
                Auxiliary AI Budget (Subset of Total API Cost)
              </span>
              <span
                className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                  auxiliaryAiBudgetExhausted
                    ? 'bg-rose-950/80 text-rose-300 border border-rose-700/70'
                    : 'bg-emerald-950/70 text-emerald-300 border border-emerald-700/60'
                }`}
              >
                {auxiliaryAiBudgetExhausted ? 'Exhausted' : 'Within Cap'}
              </span>
            </div>
            <span className="text-[10px] text-slate-400">
              Excludes primary B1 page extraction (attempt 1) &amp; product matching; includes retries, B2/recovery &amp; metadata vision
            </span>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-2 mt-2 font-mono">
            <div>
              <div className="text-[10px] font-sans text-slate-400">Auxiliary AI Budget</div>
              <div className="font-bold text-slate-200">{formatUsd4(auxiliaryAiBudgetUsd)}</div>
            </div>
            <div>
              <div className="text-[10px] font-sans text-slate-400">Measured Expenditure</div>
              <div className="font-bold text-amber-300">{formatUsd4(auxiliaryAiSpentUsd)}</div>
            </div>
            <div>
              <div className="text-[10px] font-sans text-slate-400">Reserved / Uncertain</div>
              <div className="font-bold text-orange-300">{formatUsd4(auxiliaryAiReservedOrUncertainUsd)}</div>
            </div>
            <div>
              <div className="text-[10px] font-sans text-slate-400">Remaining Allowance</div>
              <div className={`font-bold ${auxiliaryAiBudgetExhausted ? 'text-rose-300' : 'text-emerald-300'}`}>
                {formatUsd4(auxiliaryAiRemainingUsd)}
              </div>
            </div>
            <div>
              <div className="text-[10px] font-sans text-slate-400">Prevented by Cap</div>
              <div className="font-bold text-slate-200">{auxiliaryAiPreventedRequestsCount} request(s)</div>
            </div>
          </div>
        </div>

        {/* Product Matching Budget Cap Strip (Independent Subset of Total API Cost — Non-Additive) */}
        <div className="rounded-lg border border-cyan-900/60 bg-slate-900/70 px-3 py-2.5 text-[11px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="font-semibold uppercase tracking-wide text-cyan-200">
                Product Matching Budget (Separate $0.50 Sub-Cap)
              </span>
              <span
                className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                  matchingAiBudgetExhausted
                    ? 'bg-rose-950/80 text-rose-300 border border-rose-700/70'
                    : 'bg-emerald-950/70 text-emerald-300 border border-emerald-700/60'
                }`}
              >
                {matchingAiBudgetExhausted ? 'Exhausted' : 'Within Cap'}
              </span>
            </div>
            <span className="text-[10px] text-slate-400">
              Covers AI product matching, retries &amp; fallbacks; independent from Auxiliary AI cap
            </span>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-2 mt-2 font-mono">
            <div>
              <div className="text-[10px] font-sans text-slate-400">Product Matching Cap</div>
              <div className="font-bold text-slate-200">{formatUsd4(matchingAiBudgetUsd)}</div>
            </div>
            <div>
              <div className="text-[10px] font-sans text-slate-400">Measured Expenditure</div>
              <div className="font-bold text-cyan-300">{formatUsd4(matchingAiSpentUsd)}</div>
            </div>
            <div>
              <div className="text-[10px] font-sans text-slate-400">Reserved / Uncertain</div>
              <div className="font-bold text-orange-300">{formatUsd4(matchingAiReservedOrUncertainUsd)}</div>
            </div>
            <div>
              <div className="text-[10px] font-sans text-slate-400">Remaining Allowance</div>
              <div className={`font-bold ${matchingAiBudgetExhausted ? 'text-rose-300' : 'text-emerald-300'}`}>
                {formatUsd4(matchingAiRemainingUsd)}
              </div>
            </div>
            <div>
              <div className="text-[10px] font-sans text-slate-400">Prevented by Cap</div>
              <div className="font-bold text-slate-200">{matchingAiPreventedRequestsCount} request(s)</div>
            </div>
          </div>
        </div>

        {lastCapStopReason && (
          <div className="px-3 py-2 rounded-lg bg-amber-950/50 border border-amber-700/70 text-[11px] text-amber-200 font-mono">
            Latest Cap Stop Reason: {lastCapStopReason}
          </div>
        )}
        {!auxiliaryAiLedgerIntegrityValid && (
          <div className="mt-1 text-[10px] text-rose-300 font-semibold">
            ⚠ Cost ledger integrity check failed — supplementary AI dispatches are blocked to prevent uncounted spend.
          </div>
        )}
      </div>

      {/* Non-additive Failed / Retried Informational Drill-Down */}
      {failedAndRetriedInformational.callsCount > 0 && (
        <div className="px-3 py-2 rounded-lg bg-rose-950/30 border border-rose-800/60 text-[11px] text-rose-200 flex flex-wrap items-center justify-between gap-2">
          <span>
            Informational subset (already included in category totals above — non-additive):{' '}
            <strong>{failedAndRetriedInformational.callsCount}</strong> failed/retried API call(s)
          </span>
          <span className="font-mono font-semibold">
            {formatUsd4(failedAndRetriedInformational.measuredCostUsd)}
            {failedAndRetriedInformational.unknownCostCallsCount > 0
              ? ` (+${failedAndRetriedInformational.unknownCostCallsCount} unconfirmed)`
              : ''}
          </span>
        </div>
      )}

      {/* Per-Leaflet Breakdown */}
      {!compact && perLeaflet.length > 0 && (
        <div className="overflow-hidden border border-slate-800 rounded-lg">
          <table className="w-full text-left text-[11px]">
            <thead className="bg-slate-900 text-slate-400 border-b border-slate-800">
              <tr>
                <th className="py-1.5 px-3 font-semibold">Leaflet</th>
                <th className="py-1.5 px-3 font-semibold text-right">Pages</th>
                <th className="py-1.5 px-3 font-semibold text-right">Offers</th>
                <th className="py-1.5 px-3 font-semibold text-right">Calls (Fail)</th>
                <th className="py-1.5 px-3 font-semibold text-right">Measured Cost</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70 bg-slate-950/60 text-slate-300">
              {perLeaflet.map((lf) => (
                <tr key={lf.leafletId}>
                  <td className="py-1.5 px-3 truncate max-w-xs" title={lf.fileName}>
                    {lf.fileName || lf.leafletId}
                  </td>
                  <td className="py-1.5 px-3 text-right font-mono">
                    {lf.pagesCompleted}/{lf.pagesAttempted}
                  </td>
                  <td className="py-1.5 px-3 text-right font-mono">{lf.offersExtracted}</td>
                  <td className="py-1.5 px-3 text-right font-mono">
                    {lf.apiCallsCount} ({lf.failedOrRetriedCallsCount})
                  </td>
                  <td className="py-1.5 px-3 text-right font-mono text-cyan-300">
                    {formatUsd4(lf.measuredCostUsd)}
                    {lf.unknownCostCallsCount > 0 ? ` (+${lf.unknownCostCallsCount} unconfirmed)` : ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <p className="text-[10px] text-slate-500">{measurementNote}</p>
    </section>
  );
};
