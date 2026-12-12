import React from 'react'
import type { BatchReviewTriageSummary } from '../../../../shared/utils/reviewTriageClassifier'

interface AuthoritativeBatchSummaryProps {
  summary: BatchReviewTriageSummary
  testId?: string
  wprComplete?: boolean
}

/**
 * Single authoritative effective-record accounting view shared across Steps 3 and 4.
 * Separates Ready, Recovery Pending, Needs Review / Item Issues, Promotion Only,
 * Published, Excluded / Duplicates (with breakdown), and explicitly Deferred items.
 */
export const AuthoritativeBatchSummary: React.FC<AuthoritativeBatchSummaryProps> = ({
  summary,
  testId,
  wprComplete = true
}) => {
  const reviewAndIssueCount = summary.needsReviewCount + summary.blockedCount
  const showRecoveryPending = !wprComplete || summary.recoveryPendingCount > 0
  const showNeedsReview = reviewAndIssueCount > 0
  const showPromotionOnly = summary.promotionOnlyCount > 0
  const showPublished = summary.publishedCount > 0
  const showExcluded = summary.excludedCount > 0
  const showDeferred = summary.postponedDeferredCount > 0

  const excludedBreakdownParts: string[] = []
  if (summary.excludedNonItemCount > 0) {
    excludedBreakdownParts.push(`${summary.excludedNonItemCount} Non-Item`)
  }
  if (summary.supersededDuplicateCount > 0) {
    excludedBreakdownParts.push(`${summary.supersededDuplicateCount} Duplicate`)
  }
  const otherExcluded =
    summary.excludedCount - summary.excludedNonItemCount - summary.supersededDuplicateCount
  if (otherExcluded > 0) {
    excludedBreakdownParts.push(`${otherExcluded} Other`)
  }

  return (
    <div
      data-testid={testId}
      className="flex flex-wrap items-stretch gap-3"
    >
      <div className="flex-1 min-w-[130px] bg-slate-950/70 border border-slate-800 p-3 rounded-lg text-center">
        <span className="text-[11px] text-slate-400">Total Effective</span>
        <p className="text-base font-bold text-white mt-0.5">
          {summary.resultingOffersCount}
        </p>
        <span className="text-[10px] text-slate-500">
          {summary.totalExtractedRecordsCount} extracted
        </span>
      </div>

      <div className="flex-1 min-w-[130px] bg-slate-950/70 border border-emerald-900/60 p-3 rounded-lg text-center">
        <span className="text-[11px] text-slate-400">Ready to Publish</span>
        <p className="text-base font-bold text-emerald-400 mt-0.5">
          {summary.readyCount}
        </p>
      </div>

      {showRecoveryPending && (
        <div className="flex-1 min-w-[130px] bg-slate-950/70 border border-indigo-900/60 p-3 rounded-lg text-center">
          <span className="text-[11px] text-slate-400">Recovery Pending</span>
          <p className={`font-bold mt-0.5 ${wprComplete ? 'text-base text-indigo-300' : 'text-xs text-slate-400'}`}>
            {wprComplete ? summary.recoveryPendingCount : 'After WPR'}
          </p>
        </div>
      )}

      {showNeedsReview && (
        <div className="flex-1 min-w-[130px] bg-slate-950/70 border border-amber-900/60 p-3 rounded-lg text-center">
          <span className="text-[11px] text-slate-400">Needs Review</span>
          <p className="text-base font-bold text-amber-300 mt-0.5">
            {reviewAndIssueCount}
          </p>
          {summary.blockedCount > 0 && (
            <span className="text-[10px] text-amber-400/80">
              {summary.needsReviewCount} Review · {summary.blockedCount} Validation
            </span>
          )}
        </div>
      )}

      {showPromotionOnly && (
        <div className="flex-1 min-w-[130px] bg-slate-950/70 border border-slate-800 p-3 rounded-lg text-center">
          <span className="text-[11px] text-slate-400">Promotion Only</span>
          <p className="text-base font-bold text-sky-300 mt-0.5">
            {summary.promotionOnlyCount}
          </p>
          <span className="text-[10px] text-slate-500">
            No comparable SKU price
          </span>
        </div>
      )}

      {showPublished && (
        <div className="flex-1 min-w-[130px] bg-slate-950/70 border border-cyan-900/60 p-3 rounded-lg text-center">
          <span className="text-[11px] text-slate-400">Published</span>
          <p className="text-base font-bold text-cyan-400 mt-0.5">
            {summary.publishedCount}
          </p>
        </div>
      )}

      {showExcluded && (
        <div className="flex-1 min-w-[140px] bg-slate-950/70 border border-slate-800 p-3 rounded-lg text-center">
          <span className="text-[11px] text-slate-400">Excluded / Duplicates</span>
          <p className="text-base font-bold text-slate-300 mt-0.5">
            {summary.excludedCount}
          </p>
          {excludedBreakdownParts.length > 0 && (
            <span className="text-[10px] text-slate-500">
              {excludedBreakdownParts.join(' · ')}
            </span>
          )}
        </div>
      )}

      {showDeferred && (
        <div className="flex-1 min-w-[130px] bg-slate-950/70 border border-slate-800 p-3 rounded-lg text-center">
          <span className="text-[11px] text-slate-400">Deferred</span>
          <p className="text-base font-bold text-slate-300 mt-0.5">
            {summary.postponedDeferredCount}
          </p>
        </div>
      )}
    </div>
  )
}
