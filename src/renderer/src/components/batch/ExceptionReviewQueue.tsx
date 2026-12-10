import React, { useState } from 'react';
import type { UnifiedBatchOffer } from '../../../../shared/types/batchExtraction';
import { WOR_SUPPORTED_ENUMS, type WorRecoveryOverlayState } from '../../../../shared/types/offerRecoveryV1';
import type { OfferReviewTriageResult } from '../../../../shared/utils/reviewTriageClassifier';

interface ExceptionItem {
  offer: UnifiedBatchOffer;
  triage: OfferReviewTriageResult;
}

interface Props {
  exceptions: ExceptionItem[];
  overlay: WorRecoveryOverlayState | null;
  getLocalImageUrl: (filePath: string | null) => string | null;
  onApplyAction: (params: {
    batchOfferKey: string;
    action: 'approve' | 'correct' | 'defer' | 'discard';
    patch?: Record<string, any>;
  }) => Promise<void>;
}

interface DraftEdits {
  titleEn: string;
  titleAr: string;
  promoPrice: string;
  originalPrice: string;
  price_basis: string;
  each_size_value: string;
  each_size_unit: string;
  inner_pack_count: string;
  unit_price_policy: 'derive' | 'suppress';
}

export const ExceptionReviewQueue: React.FC<Props> = ({
  exceptions,
  overlay,
  getLocalImageUrl,
  onApplyAction
}) => {
  const [editsByKey, setEditsByKey] = useState<Record<string, DraftEdits>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  if (exceptions.length === 0) {
    return (
      <div
        data-testid="exception-queue-empty"
        className="p-6 rounded-xl bg-emerald-950/30 border border-emerald-800/70 text-center space-y-1"
      >
        <p className="text-sm font-semibold text-emerald-300">✓ Zero unresolved exceptions require operator review</p>
        <p className="text-xs text-slate-400">
          All non-excluded, non-deferred offers are resolved and ready for Step 4 guarded publication.
        </p>
      </div>
    );
  }

  const getDraft = (offer: UnifiedBatchOffer): DraftEdits => {
    const existing = editsByKey[offer.batchOfferKey];
    if (existing) return existing;
    const suggested = overlay?.sourceDecisions?.[offer.batchOfferKey]?.appliedOffer?.commercial;
    return {
      titleEn: suggested?.title_en ?? offer.titleEn ?? '',
      titleAr: suggested?.title_ar ?? offer.titleAr ?? '',
      promoPrice:
        suggested?.offer_price != null
          ? String(suggested.offer_price)
          : offer.promoPrice != null
            ? String(offer.promoPrice)
            : '',
      originalPrice:
        suggested?.original_price != null
          ? String(suggested.original_price)
          : offer.originalPrice != null
            ? String(offer.originalPrice)
            : '',
      price_basis: suggested?.price_basis ?? offer.price_basis ?? 'each',
      each_size_value:
        suggested?.each_size_value != null
          ? String(suggested.each_size_value)
          : offer.each_size_value != null
            ? String(offer.each_size_value)
            : '',
      each_size_unit: suggested?.each_size_unit ?? offer.each_size_unit ?? '',
      inner_pack_count:
        suggested?.inner_pack_count != null
          ? String(suggested.inner_pack_count)
          : offer.inner_pack_count != null
            ? String(offer.inner_pack_count)
            : '',
      unit_price_policy:
        suggested?.unit_price_policy ?? (offer.recoverySuppressUnitPrice ? 'suppress' : 'derive')
    };
  };

  const updateDraft = (offer: UnifiedBatchOffer, patch: Partial<DraftEdits>) => {
    setEditsByKey((prev) => ({
      ...prev,
      [offer.batchOfferKey]: {
        ...getDraft(offer),
        ...patch
      }
    }));
  };

  const triggerAction = async (
    offer: UnifiedBatchOffer,
    action: 'approve' | 'correct' | 'defer' | 'discard'
  ) => {
    setBusyKey(offer.batchOfferKey);
    setErrorMsg(null);
    try {
      const draft = getDraft(offer);
      const promoNum = draft.promoPrice.trim() ? Number(draft.promoPrice) : null;
      const origNum = draft.originalPrice.trim() ? Number(draft.originalPrice) : null;
      const sizeNum = draft.each_size_value.trim() ? Number(draft.each_size_value) : null;
      const packNum = draft.inner_pack_count.trim() ? parseInt(draft.inner_pack_count, 10) : null;

      await onApplyAction({
        batchOfferKey: offer.batchOfferKey,
        action,
        patch:
          action === 'approve' || action === 'correct'
            ? {
                titleEn: draft.titleEn,
                titleAr: draft.titleAr,
                promoPrice: promoNum,
                originalPrice: origNum,
                price_basis: draft.price_basis,
                each_size_value: sizeNum,
                each_size_unit: draft.each_size_unit || null,
                inner_pack_count: packNum,
                unit_price_policy: draft.unit_price_policy
              }
            : undefined
      });
    } catch (err: any) {
      setErrorMsg(err?.message || `Failed to apply action "${action}".`);
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div data-testid="exception-review-queue" className="space-y-3">
      {errorMsg && (
        <div className="p-2.5 rounded-lg bg-rose-950/60 border border-rose-700 text-xs text-rose-200">
          {errorMsg}
        </div>
      )}

      {exceptions.map(({ offer, triage }) => {
        const draft = getDraft(offer);
        const cropUrl = getLocalImageUrl(offer.offerCardCropPath || offer.originalPageImagePath || null);
        const decOverlay = overlay?.sourceDecisions?.[offer.batchOfferKey];
        const issueText =
          offer.recoveryReviewQuestion ||
          triage.reasons.join(' • ') ||
          offer.recoveryOverlayReason ||
          'Requires verification before publication.';

        return (
          <div
            key={offer.batchOfferKey}
            data-testid={`exception-card-${offer.sourceOfferId}`}
            className="bg-slate-900/90 border border-amber-800/60 rounded-xl p-4 grid grid-cols-1 md:grid-cols-[180px_1fr] gap-4"
          >
            {/* Full-offer source evidence crop */}
            <div className="bg-slate-950 border border-slate-800 rounded-lg p-2 flex flex-col items-center justify-center">
              {cropUrl ? (
                <img
                  src={cropUrl}
                  alt={offer.titleEn || offer.sourceOfferId}
                  className="max-h-40 w-full object-contain rounded"
                />
              ) : (
                <span className="text-[11px] text-slate-500">No source crop available</span>
              )}
              <span className="text-[10px] font-mono text-slate-400 mt-1.5">
                {offer.supermarketName || offer.supermarketId} · p.{offer.sourcePage} · {offer.sourceOfferId}
              </span>
            </div>

            {/* Concise Issue, Suggestion & Actions */}
            <div className="space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <span className="inline-block px-2 py-0.5 rounded bg-amber-950 border border-amber-700 text-amber-200 text-[11px] font-semibold">
                    {issueText}
                  </span>
                  {decOverlay?.reason && decOverlay.reason !== issueText && (
                    <p className="text-xs text-cyan-300 mt-1">
                      Suggested fix: {decOverlay.reason}
                    </p>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
                <label className="space-y-1">
                  <span className="text-[11px] text-slate-400">Title (EN)</span>
                  <input
                    type="text"
                    aria-label={`Title EN ${offer.sourceOfferId}`}
                    value={draft.titleEn}
                    onChange={(e) => updateDraft(offer, { titleEn: e.target.value })}
                    className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-white"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-slate-400">Title (AR)</span>
                  <input
                    type="text"
                    aria-label={`Title AR ${offer.sourceOfferId}`}
                    dir="rtl"
                    value={draft.titleAr}
                    onChange={(e) => updateDraft(offer, { titleAr: e.target.value })}
                    className="w-full px-2.5 py-1.5 rounded bg-slate-950 border border-slate-700 text-white"
                  />
                </label>
              </div>

              <div className="grid grid-cols-2 md:grid-cols-6 gap-2 text-xs">
                <label className="space-y-1">
                  <span className="text-[11px] text-slate-400">Offer Price</span>
                  <input
                    type="number"
                    step="0.01"
                    aria-label={`Offer Price ${offer.sourceOfferId}`}
                    value={draft.promoPrice}
                    onChange={(e) => updateDraft(offer, { promoPrice: e.target.value })}
                    className="w-full px-2 py-1 rounded bg-slate-950 border border-slate-700 text-emerald-300 font-mono"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-slate-400">Original Price</span>
                  <input
                    type="number"
                    step="0.01"
                    value={draft.originalPrice}
                    onChange={(e) => updateDraft(offer, { originalPrice: e.target.value })}
                    className="w-full px-2 py-1 rounded bg-slate-950 border border-slate-700 text-slate-200 font-mono"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-slate-400">Price Basis</span>
                  <select
                    value={draft.price_basis}
                    onChange={(e) => updateDraft(offer, { price_basis: e.target.value })}
                    className="w-full px-2 py-1 rounded bg-slate-950 border border-slate-700 text-slate-200"
                  >
                    {WOR_SUPPORTED_ENUMS.price_basis.map((b) => (
                      <option key={b} value={b}>
                        {b}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-slate-400">Each Size</span>
                  <input
                    type="number"
                    step="0.001"
                    value={draft.each_size_value}
                    onChange={(e) => updateDraft(offer, { each_size_value: e.target.value })}
                    className="w-full px-2 py-1 rounded bg-slate-950 border border-slate-700 text-slate-200 font-mono"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-slate-400">Unit</span>
                  <select
                    value={draft.each_size_unit}
                    onChange={(e) => updateDraft(offer, { each_size_unit: e.target.value })}
                    className="w-full px-2 py-1 rounded bg-slate-950 border border-slate-700 text-slate-200"
                  >
                    <option value="">(none)</option>
                    {WOR_SUPPORTED_ENUMS.measurement_unit.map((u) => (
                      <option key={u} value={u}>
                        {u}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-slate-400">Unit Price Policy</span>
                  <select
                    value={draft.unit_price_policy}
                    onChange={(e) =>
                      updateDraft(offer, { unit_price_policy: e.target.value as 'derive' | 'suppress' })
                    }
                    className="w-full px-2 py-1 rounded bg-slate-950 border border-slate-700 text-slate-200"
                  >
                    <option value="derive">Derive</option>
                    <option value="suppress">Suppress</option>
                  </select>
                </label>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  disabled={busyKey === offer.batchOfferKey}
                  onClick={() => triggerAction(offer, 'approve')}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-700 hover:bg-emerald-600 disabled:opacity-40 text-white"
                >
                  Approve
                </button>
                <button
                  type="button"
                  disabled={busyKey === offer.batchOfferKey}
                  onClick={() => triggerAction(offer, 'correct')}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white"
                >
                  Correct
                </button>
                <button
                  type="button"
                  disabled={busyKey === offer.batchOfferKey}
                  onClick={() => triggerAction(offer, 'defer')}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-700 hover:bg-slate-600 disabled:opacity-40 text-slate-100"
                >
                  Defer
                </button>
                <button
                  type="button"
                  disabled={busyKey === offer.batchOfferKey}
                  onClick={() => triggerAction(offer, 'discard')}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-rose-800 hover:bg-rose-700 disabled:opacity-40 text-rose-100"
                >
                  Discard
                </button>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
};
