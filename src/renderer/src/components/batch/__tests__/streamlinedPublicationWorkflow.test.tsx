/**
 * @vitest-environment jsdom
 * PART B & C — UI Workflow & Advanced Read-Only Diagnostic Verification
 */
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ProductMatchingReview } from '../ProductMatchingReview';
import { UnifiedBatchPreview } from '../UnifiedBatchPreview';
import { PublicationHistoryRecoveryPanel } from '../../settings/PublicationHistoryRecoveryPanel';
import type { UnifiedBatchOffer } from '../../../../../shared/types/batchExtraction';
import type { MatchingRunManifest } from '../../../../../shared/types/catalogMatching';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function buildOffer(key: string, sourceOfferId: string, titleEn: string): UnifiedBatchOffer {
  return {
    batchOfferKey: key,
    batchId: 'batch-ui-flow',
    leafletId: 'leaflet-001',
    sourceDocumentId: 'doc-ui-1',
    sourceFileName: 'danube-ui.pdf',
    sourcePdfPath: '/tmp/danube-ui.pdf',
    sourceOfferId,
    sourcePage: 1,
    supermarketId: 'sm-danube',
    supermarketName: 'Danube',
    supermarketNameAr: 'الدانوب',
    locationScope: 'national',
    locationLabel: 'National',
    cityId: null,
    regionId: null,
    offerStartDate: '2026-11-20',
    offerEndDate: '2026-12-05',
    metadataVerified: true,
    metadataStatus: 'operator_verified',
    brand: 'Nadec',
    brandEn: 'Nadec',
    brandAr: 'نادك',
    titleEn,
    titleAr: 'منتج نادك',
    sizeOrWeight: '1L',
    each_size_value: 1,
    each_size_unit: 'L',
    inner_pack_count: 1,
    sale_unit_type: 'piece',
    total_content_value: 1,
    total_content_unit: 'L',
    free_units_text: null,
    customer_limit: null,
    promoPrice: 7.5,
    originalPrice: 10.5,
    discountPercent: 29,
    promoNotes: null,
    productThumbCropPath: null,
    offerCardCropPath: null,
    conflictCodes: [],
    quarantineReasons: [],
    blockingErrors: [],
    confidence: 'high',
    status: 'ready_for_publication'
  };
}

function buildManifest(offers: UnifiedBatchOffer[]): MatchingRunManifest {
  const proposals: Record<string, any> = {};
  for (const o of offers) {
    proposals[o.batchOfferKey] = {
      batchOfferKey: o.batchOfferKey,
      sourceOfferId: o.sourceOfferId,
      decision: 'temporary',
      temporaryId: `temp-${o.sourceOfferId}`,
      confidence: 'high',
      matchMethod: 'deterministic',
      operatorDecision: 'approved'
    };
  }
  const temporaryProducts: Record<string, any> = {};
  for (const o of offers) {
    temporaryProducts[`temp-${o.sourceOfferId}`] = {
      temporaryId: `temp-${o.sourceOfferId}`,
      brandKey: 'nadec',
      brandNameEn: 'Nadec',
      brandNameAr: 'نادك',
      productNameEn: o.titleEn,
      productNameAr: o.titleAr,
      eachSizeValue: 1,
      eachSizeUnit: 'L',
      innerPackCount: 1,
      operatorDecision: 'approved',
      sourceOfferKeys: [o.batchOfferKey],
      retailers: ['Danube']
    };
  }
  return {
    schemaVersion: '1.0',
    batchId: 'batch-ui-flow',
    runId: 'run-ui-flow',
    matchingDatabaseContext: 'PRODUCTION_UI',
    createdAt: '2026-11-25T10:00:00Z',
    updatedAt: '2026-11-25T10:00:00Z',
    status: 'completed',
    model: 'gemini-4-hydrogen',
    thinkingLevel: 'MEDIUM',
    executionMode: 'flex',
    totals: {
      totalExtractedOffers: offers.length,
      uniqueIdentitiesCount: offers.length,
      cacheMatchesCount: 0,
      deterministicMatchesCount: 0,
      geminiEvaluatedCount: 0,
      proposedExistingCount: 0,
      proposedTemporaryCount: offers.length,
      unresolvedCount: 0,
      validationWarningsCount: 0,
      actualCostUsd: 0,
      estimatedCostUsd: 0,
      geminiRequestsCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0
    },
    proposals,
    temporaryProducts,
    brandSummaries: {}
  };
}

describe('Streamlined Step 4 Publication UI & Advanced Diagnostics', () => {
  it('executes single-button preflight -> Confirm Publication dialog -> Cancel -> Confirm & Publish -> Publication Results without redundant controls', async () => {
    const o1 = buildOffer('batch-ui-flow:leaflet-001:1:o1', 'o1', 'Nadec Fresh Milk 1L');
    const o2 = buildOffer('batch-ui-flow:leaflet-001:1:o2', 'o2', 'Nadec Fresh Laban 1L');
    const offers = [o1, o2];
    const manifest = buildManifest(offers);

    const publishApprovedMock = vi.fn(async (input: any) => {
      if (input.preflightOnly) {
        return {
          success: true,
          preflightOnly: true,
          targetProjectRef: 'swratbmclahjyekouned',
          confirmationToken: 'tok-ui-flow-1',
          preflight: {
            ready: true,
            totalOffersToPublish: input.selectedOfferKeys?.length ?? 2,
            alreadyPublishedOffersCount: 0,
            existingProductMatchesCount: 0,
            newProductsToCreateCount: input.selectedOfferKeys?.length ?? 2,
            approvedNonCatalogCount: 0,
            deferredOffersCount: 0,
            quarantinedOffersCount: 0,
            reconciliationSummary: {
              newCount: input.selectedOfferKeys?.length ?? 2,
              alreadyPublishedCount: 0,
              updateCandidateCount: 0,
              duplicateConflictCount: 0,
              entries: []
            }
          }
        };
      }
      return {
        success: true,
        targetProjectRef: 'swratbmclahjyekouned',
        result: {
          success: true,
          publishOperationId: 'op-ui-24',
          insertedOffersCount: input.selectedOfferKeys?.length ?? 2,
          updatedOffersCount: 0,
          createdProductsCount: input.selectedOfferKeys?.length ?? 2,
          reusedProductsCount: 0,
          publishedNonCatalogOffersCount: 0,
          deferredBatchOfferKeys: [],
          conflictsCount: 0,
          noop: false
        }
      };
    });
    const cancelMock = vi.fn(async () => ({ invalidated: true }));
    const onBatchUpdated = vi.fn();

    (window as any).wifranExtractor = {
      matching: {
        getStatus: vi.fn(async () => manifest),
        estimate: vi.fn(async () => null),
        getRetryFailedSummary: vi.fn(async () => null),
        onProgress: vi.fn(() => () => {}),
        publishApproved: publishApprovedMock,
        cancelPublishConfirmation: cancelMock
      }
    };

    render(
      <ProductMatchingReview
        batchId="batch-ui-flow"
        offers={offers}
        onBack={vi.fn()}
        onBatchUpdated={onBatchUpdated}
      />
    );

    const publishBtn = await screen.findByRole('button', { name: /Publish 2 Ready Offers \(Prod\)/i });
    expect(screen.queryByLabelText(/Authorize Production DB Publish/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Preflight & Reconcile DB/i })).not.toBeInTheDocument();

    // Double click prevention + Stage 1/2 automatic preflight
    fireEvent.click(publishBtn);
    fireEvent.click(publishBtn);

    const dialog = await screen.findByRole('dialog', { name: /Confirm Publication/i });
    expect(dialog).toBeInTheDocument();
    expect(publishApprovedMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/swratbmclahjyekouned/)).toBeInTheDocument();

    // Cancel performs zero writes and invalidates token
    fireEvent.click(screen.getByRole('button', { name: /^Cancel$/i }));
    await waitFor(() => {
      expect(cancelMock).toHaveBeenCalledWith({ confirmationToken: 'tok-ui-flow-1' });
    });
    expect(screen.queryByRole('dialog', { name: /Confirm Publication/i })).not.toBeInTheDocument();

    // Changing ready subset after opening confirmation invalidates stale confirmation
    fireEvent.click(publishBtn);
    await screen.findByRole('dialog', { name: /Confirm Publication/i });
    fireEvent.change(screen.getByLabelText(/Publication Target Database/i), {
      target: { value: 'DEVELOPMENT_TEST' }
    });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /Confirm Publication/i })).not.toBeInTheDocument();
    });
    expect(screen.getByText(/Stale publication confirmation invalidated/i)).toBeInTheDocument();

    // Switch back to PRODUCTION_UI, select subset (1/2 ready offers), re-preflight & Confirm & Publish
    fireEvent.change(screen.getByLabelText(/Publication Target Database/i), {
      target: { value: 'PRODUCTION_UI' }
    });
    fireEvent.click(screen.getByRole('button', { name: /Select Ready Subset/i }));
    fireEvent.click(screen.getByLabelText(/Nadec Fresh Laban 1L/i));

    const publishSubsetBtn = await screen.findByRole('button', {
      name: /Publish 1 Ready Offers — 1 Deferred \(Prod\)/i
    });
    fireEvent.click(publishSubsetBtn);

    await screen.findByRole('dialog', { name: /Confirm Publication/i });
    fireEvent.click(screen.getByRole('button', { name: /^Confirm & Publish$/i }));

    expect(await screen.findByText(/Publication Outcome \(PRODUCTION_UI\) — Status: committed/i)).toBeInTheDocument();
    expect(screen.getByText(/Offers inserted: 1/i)).toBeInTheDocument();
    expect(onBatchUpdated).toHaveBeenCalled();
  });

  it('never opens Confirm Publication when preflight fails and surfaces standalone Advanced Settings read-only diagnostic without granting write auth', async () => {
    const o1 = buildOffer('batch-ui-flow:leaflet-001:1:o1', 'o1', 'Nadec Fresh Milk 1L');
    const manifest = buildManifest([o1]);
    const publishApprovedFailMock = vi.fn(async () => ({
      success: false,
      preflightOnly: true,
      preflight: {
        ready: false,
        blockingReasons: ['PRODUCTION_PUBLICATION_BLOCKED: Missing migration 010']
      }
    }));

    (window as any).wifranExtractor = {
      matching: {
        getStatus: vi.fn(async () => manifest),
        estimate: vi.fn(async () => null),
        getRetryFailedSummary: vi.fn(async () => null),
        onProgress: vi.fn(() => () => {}),
        publishApproved: publishApprovedFailMock,
        getPublicationHistory: vi.fn(async () => []),
        previewUndoLastPublish: vi.fn(async () => ({ targetOperation: null, blockedReasons: [] }))
      },
      config: {
        verifySchemaReadiness: vi.fn(async (ctx: string) => ({
          context: ctx,
          projectRef: ctx === 'PRODUCTION_UI' ? 'swratbmclahjyekouned' : 'dev-ref-001',
          connected: true,
          connectivityVerified: true,
          compatible: true,
          hasMigration009: true,
          hasMigration010: true,
          hasSourceOfferUniqueIndex: true,
          hasConsumerView: true,
          hasRequiredColumns: true,
          missingDependencies: []
        }))
      }
    };

    render(<ProductMatchingReview batchId="batch-ui-flow" offers={[o1]} onBack={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: /Publish 1 Ready Offers/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/Preflight BLOCKED \(PRODUCTION_UI\)/i);
    expect(screen.queryByRole('dialog', { name: /Confirm Publication/i })).not.toBeInTheDocument();
    expect(publishApprovedFailMock).toHaveBeenCalledTimes(1);

    cleanup();

    render(<PublicationHistoryRecoveryPanel />);
    const diagBtn = await screen.findByRole('button', {
      name: /Run Read-Only DB Preflight Diagnostic/i
    });
    expect(screen.getByText(/Write Auth Granted:/i)).toBeInTheDocument();
    expect(screen.getByText(/No \(Read-Only\)/i)).toBeInTheDocument();
    fireEvent.click(diagBtn);
    expect(await screen.findByText(/dev-ref-001/i)).toBeInTheDocument();
  });

  it('executes Step 3 single-action publish end-to-end without routine Step 4 Confirm Publication dialog and locks scope to Step 3 Ready keys', async () => {
    const o1 = buildOffer('batch-ui-flow:leaflet-001:1:o1', 'o1', 'Nadec Fresh Milk 1L');
    const o2 = buildOffer('batch-ui-flow:leaflet-001:1:o2', 'o2', 'Nadec Missing Size Item');
    o2.each_size_value = null;
    o2.each_size_unit = null;
    o2.sizeOrWeight = null;
    o2.status = 'extracted';
    const manifest = buildManifest([o1]);
    const publishApprovedMock = vi.fn(async (req: any) => {
      if (req.preflightOnly) {
        return {
          success: true,
          preflightOnly: true,
          confirmationToken: 'tok-step3-single-1',
          scopeDigest: 'digest-step3-1',
          targetProjectRef: 'swratbmclahjyekouned',
          preflight: {
            ready: true,
            databaseContext: req.databaseContext || 'PRODUCTION_UI',
            totalOffersToPublish: 1,
            readyOffersToPublishCount: 1,
            deferredOffersCount: 0,
            alreadyPublishedOffersCount: 0,
            eligibleOfferKeys: [o1.batchOfferKey],
            existingProductMatchesCount: 0,
            newProductsToCreateCount: 1,
            unresolvedOffersCount: 0,
            missingAttributesCount: 0,
            schemaDependenciesMet: true,
            schemaWarnings: [],
            blockingReasons: [],
            finalizedPublicationPlan: { planFingerprint: 'fp-single-action', entriesByOfferKey: {} }
          }
        };
      }
      return {
        success: true,
        targetProjectRef: 'swratbmclahjyekouned',
        result: {
          success: true,
          databaseContext: req.targetContext || 'PRODUCTION_UI',
          publishOperationId: 'op-step3-single-1',
          transactionOutcome: 'confirmed_commit',
          cleanupStatus: 'not_needed',
          createdProductsCount: 1,
          publishedOffersCount: 1,
          skippedDuplicatesCount: 0,
          conflictsCount: 0
        }
      };
    });

    (window as any).wifranExtractor = {
      batch: {
        getSummary: vi.fn(async () => ({
          batchId: 'batch-ui-flow',
          status: 'completed',
          supermarketsRepresented: ['Danube'],
          leaflets: [
            {
              leafletId: 'leaflet-001',
              documentId: 'doc-ui-1',
              fileName: 'danube-ui.pdf',
              fileFingerprint: 'sha-ui-1',
              status: 'completed',
              pageCount: 1,
              pagesProcessed: 1,
              offersCount: 2,
              metadata: {
                supermarketId: 'sm-danube',
                supermarketName: 'Danube',
                supermarketNameAr: 'الدانوب',
                locationScope: 'national',
                locationLabel: 'National',
                offerStartDate: '2026-11-20',
                offerEndDate: '2026-12-05',
                verified: true,
                metadataStatus: 'operator_verified'
              }
            }
          ],
          totals: {
            leafletsCount: 1,
            totalOffersCount: 2,
            totalPages: 1,
            pagesProcessed: 1,
            totalCostUsd: 0
          }
        })),
        getUnifiedOffers: vi.fn(async () => [o1, o2])
      },
      matching: {
        getStatus: vi.fn(async () => manifest),
        estimate: vi.fn(async () => null),
        getRetryFailedSummary: vi.fn(async () => null),
        onProgress: vi.fn(() => () => {}),
        publishApproved: publishApprovedMock,
        getPublicationHistory: vi.fn(async () => []),
        previewUndoLastPublish: vi.fn(async () => ({ targetOperation: null, blockedReasons: [] }))
      },
      config: {
        verifySchemaReadiness: vi.fn(async (ctx: string) => ({
          context: ctx,
          projectRef: ctx === 'PRODUCTION_UI' ? 'swratbmclahjyekouned' : 'dev-ref-001',
          connected: true,
          connectivityVerified: true,
          compatible: true,
          hasMigration009: true,
          hasMigration010: true,
          hasSourceOfferUniqueIndex: true,
          hasConsumerView: true,
          hasRequiredColumns: true,
          missingDependencies: []
        }))
      }
    };

    render(
      <UnifiedBatchPreview
        batchId="batch-ui-flow"
        onBack={vi.fn()}
        catalogSupermarkets={[{ id: 'sm-danube', name_en: 'Danube', name_ar: 'الدانوب', slug: 'danube' }]}
      />
    );

    const step3Cta = await screen.findByRole('button', {
      name: /Publish 1 Ready Offers to Production/i
    });
    fireEvent.click(step3Cta);

    // Proceeds straight through preflight -> commit without popping a routine Step 4 Confirm Publication modal
    expect(await screen.findByText(/Publication Outcome \(PRODUCTION_UI\) — Status: committed/i)).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: /Confirm Publication/i })).not.toBeInTheDocument();
    expect(publishApprovedMock).toHaveBeenCalledTimes(2);
    expect(publishApprovedMock.mock.calls[0][0].preflightOnly).toBe(true);
    expect(publishApprovedMock.mock.calls[1][0].preflightOnly).toBe(false);
    expect(publishApprovedMock.mock.calls[1][0].selectedOfferKeys).toEqual([o1.batchOfferKey]);
  });

  it('never displays ✓ on failed or unknown_outcome publication states and surfaces stage/total timers & item progress', async () => {
    const o1 = buildOffer('batch-ui-flow:leaflet-001:1:o1', 'o1', 'Nadec Fresh Milk 1L');
    const manifest = buildManifest([o1]);
    const cbHolder: { progress?: (ev: any) => void; reject?: (err: any) => void } = {};

    const publishApprovedMock = vi.fn(async (req: any) => {
      if (req.preflightOnly) {
        return {
          success: true,
          preflightOnly: true,
          confirmationToken: 'tok-step3-single-1',
          scopeDigest: 'digest-step3-1',
          targetProjectRef: 'swratbmclahjyekouned',
          preflight: {
            ready: true,
            databaseContext: 'PRODUCTION_UI',
            totalOffersToPublish: 1,
            readyOffersToPublishCount: 1,
            deferredOffersCount: 0,
            alreadyPublishedOffersCount: 0,
            eligibleOfferKeys: [o1.batchOfferKey],
            existingProductMatchesCount: 0,
            newProductsToCreateCount: 1,
            unresolvedOffersCount: 0,
            missingAttributesCount: 0,
            schemaDependenciesMet: true,
            schemaWarnings: [],
            blockingReasons: [],
            finalizedPublicationPlan: { planFingerprint: 'fp-fail-ui', entriesByOfferKey: {} }
          }
        };
      }
      cbHolder.progress?.({
        batchId: 'batch-ui-flow',
        stage: 'storage_staging',
        statusText: 'Staging offer crops to bucket...',
        percent: 35,
        completedCount: 1,
        totalCount: 1,
        currentItemLabel: 'Nadec Fresh Milk 1L',
        currentPageNumber: 4,
        backendConfirmedAt: '2026-12-03T12:00:00Z'
      });
      return new Promise((_, reject) => {
        cbHolder.reject = reject;
      });
    });

    (window as any).wifranExtractor = {
      matching: {
        getStatus: vi.fn(async () => manifest),
        estimate: vi.fn(async () => null),
        getRetryFailedSummary: vi.fn(async () => null),
        onProgress: vi.fn(() => () => {}),
        onPublicationProgress: vi.fn((cb: any) => {
          cbHolder.progress = cb;
          return () => {};
        }),
        publishApproved: publishApprovedMock,
        getPublicationHistory: vi.fn(async () => []),
        previewUndoLastPublish: vi.fn(async () => ({ targetOperation: null, blockedReasons: [] }))
      },
      config: {
        verifySchemaReadiness: vi.fn(async () => ({
          context: 'PRODUCTION_UI',
          projectRef: 'swratbmclahjyekouned',
          connected: true,
          connectivityVerified: true,
          compatible: true,
          hasMigration009: true,
          hasMigration010: true,
          hasSourceOfferUniqueIndex: true,
          hasConsumerView: true,
          hasRequiredColumns: true,
          missingDependencies: []
        }))
      }
    };

    render(<ProductMatchingReview batchId="batch-ui-flow" offers={[o1]} onBack={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: /Publish 1 Ready Offers/i }));
    await screen.findByRole('dialog', { name: /Confirm Publication/i });
    fireEvent.click(screen.getByRole('button', { name: /^Confirm & Publish$/i }));

    expect(await screen.findByText(/Current Item: Nadec Fresh Milk 1L \(p\.4\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Stage: storage_staging/i)).toBeInTheDocument();
    expect(screen.getByText(/Total:/i)).toBeInTheDocument();

    // Emit failed progress + unknown_outcome rejection -> publication panel shows ⚠ and NEVER ✓
    cbHolder.progress?.({
      batchId: 'batch-ui-flow',
      stage: 'unknown_outcome',
      statusText: 'PUBLICATION_OUTCOME_UNKNOWN: COMMIT ACK lost',
      percent: 95,
      outcomeClassification: 'unknown_outcome',
      cleanupStatus: 'preserved_unknown_outcome'
    });
    cbHolder.reject?.(new Error('PUBLICATION_OUTCOME_UNKNOWN: COMMIT acknowledgment lost'));

    expect(await screen.findByText(/Status: unknown_outcome/i)).toBeInTheDocument();
    const progressHeading = screen.getByText('⚠').closest('strong');
    expect(progressHeading?.textContent).not.toContain('✓');
  });
});
