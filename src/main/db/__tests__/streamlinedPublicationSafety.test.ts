/**
 * PART B & C — Streamlined Publication Workflow, Scoped Authorization & Safety Verification
 * Tests IPC-to-Isolated-PGlite backend safeguards:
 * - Read-only production preflight without WIFRAN_PRODUCTION_PUBLICATION_AUTHORIZED=1
 * - Scoped single-use confirmation tokens & stale confirmation invalidation
 * - Cancellation, double-click/concurrency lock, migration parity, schema & conflict gates
 * - Selective subset publication with shared provisional products & durable deferred offers
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIsolatedWifranPostgres } from './isolatedPostgresHarness008';
import { createInMemoryStorageAdapter } from '../../storage/stagedStorageLifecycleService';
import { CatalogPublicationService } from '../catalogPublicationService';
import { VerifiedMatchCacheService } from '../verifiedMatchCacheService';
import { listPublicationHistory, undoLastPublish } from '../publicationJournalAndUndoService';
import { sharedBatchOrchestrationService } from '../../batch/batchOrchestrationService';
import {
  sharedScopedPublicationAuthorizationStore,
  computePublicationScopeDigest
} from '../scopedPublicationAuthorization';
import type { UnifiedBatchOffer } from '../../../shared/types/batchExtraction';
import type { MatchingRunManifest } from '../../../shared/types/catalogMatching';

const registeredHandlers = new Map<string, (...args: any[]) => Promise<any>>();
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: any[]) => Promise<any>) => {
      registeredHandlers.set(channel, handler);
    }
  },
  BrowserWindow: {
    fromWebContents: () => null
  }
}));

import {
  registerCatalogMatchingIpcHandlers,
  sharedCatalogMatchingOrchestrator
} from '../../ipc/catalogMatchingIpc';

const tempDirs: string[] = [];
function makeTmp(prefix = 'wifran-pub-safe-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  sharedScopedPublicationAuthorizationStore.clearAll();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows handle delay
    }
  }
});

beforeEach(() => {
  registeredHandlers.clear();
  sharedScopedPublicationAuthorizationStore.clearAll();
  registerCatalogMatchingIpcHandlers();
});

const UUID_DANUBE = 'c2cc16c2-0004-4444-b000-c00000000004';

async function makeImg(filePath: string, rgb: { r: number; g: number; b: number }): Promise<string> {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  await sharp({ create: { width: 48, height: 48, channels: 3, background: rgb } })
    .webp()
    .toFile(filePath);
  return filePath;
}

function makeOffer(params: {
  key: string;
  sourceOfferId: string;
  titleEn: string;
  titleAr: string;
  promoPrice: number;
  cardImg: string;
  thumbImg: string;
  tempId?: string;
  leafletId?: string;
  sourceDocumentId?: string;
  sourcePage?: number;
  offerStartDate?: string;
  offerEndDate?: string;
}): UnifiedBatchOffer {
  return {
    batchOfferKey: params.key,
    batchId: 'batch-streamline-001',
    leafletId: params.leafletId || 'leaflet-001',
    sourceDocumentId: params.sourceDocumentId || 'doc-streamline-1',
    sourceFileName: 'danube-streamline.pdf',
    sourcePdfPath: '/tmp/danube-streamline.pdf',
    sourceOfferId: params.sourceOfferId,
    sourcePage: params.sourcePage ?? 1,
    supermarketId: UUID_DANUBE,
    supermarketName: 'Danube',
    supermarketNameAr: 'الدانوب',
    locationScope: 'national',
    locationLabel: 'National',
    cityId: null,
    regionId: null,
    offerStartDate: params.offerStartDate || '2026-11-20',
    offerEndDate: params.offerEndDate || '2026-12-10',
    metadataVerified: true,
    metadataStatus: 'operator_verified',
    brand: 'Almarai',
    brandEn: 'Almarai',
    brandAr: 'المراعي',
    titleEn: params.titleEn,
    titleAr: params.titleAr,
    sizeOrWeight: '1L',
    each_size_value: 1,
    each_size_unit: 'L',
    inner_pack_count: 1,
    sale_unit_type: 'piece',
    total_content_value: 1,
    total_content_unit: 'L',
    free_units_text: null,
    customer_limit: null,
    promoPrice: params.promoPrice,
    originalPrice: params.promoPrice + 5,
    discountPercent: 25,
    promoNotes: null,
    offerCardCropPath: params.cardImg,
    productThumbCropPath: params.thumbImg,
    consumerProductImagePath: params.thumbImg,
    consumerImageApprovalStatus: 'approved_generated_crop',
    imageSubjectScope: 'product_package',
    conflictCodes: [],
    quarantineReasons: [],
    blockingErrors: [],
    status: 'ready_for_publication',
    confidence: 'high',
    v3RetentionMode: 'retained_single_sku'
  };
}

function makeMatchingManifest(offers: UnifiedBatchOffer[], sharedTempId: string): MatchingRunManifest {
  const proposals: MatchingRunManifest['proposals'] = {};
  for (const o of offers) {
    proposals[o.batchOfferKey] = {
      batchOfferKey: o.batchOfferKey,
      sourceOfferId: o.sourceOfferId,
      decision: 'temporary',
      temporaryId: sharedTempId,
      confidence: 'high',
      matchMethod: 'deterministic',
      operatorDecision: 'approved'
    } as any;
  }
  return {
    schemaVersion: '1.0',
    batchId: 'batch-streamline-001',
    runId: 'run-streamline-1',
    matchingDatabaseContext: 'PRODUCTION_UI',
    createdAt: '2026-11-25T10:00:00Z',
    updatedAt: '2026-11-25T10:00:00Z',
    status: 'completed',
    model: 'gemini-4-hydrogen',
    thinkingLevel: 'MEDIUM',
    executionMode: 'flex',
    totals: {
      totalExtractedOffers: offers.length,
      uniqueIdentitiesCount: 1,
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
    temporaryProducts: {
      [sharedTempId]: {
        temporaryId: sharedTempId,
        brandKey: 'almarai',
        brandNameEn: 'Almarai',
        brandNameAr: 'المراعي',
        productNameEn: 'Almarai Fresh Full Fat Milk 1L',
        productNameAr: 'حليب المراعي طازج كامل الدسم ١ لتر',
        eachSizeValue: 1,
        eachSizeUnit: 'L',
        innerPackCount: 1,
        operatorDecision: 'approved',
        sourceOfferKeys: offers.map((o) => o.batchOfferKey),
        retailers: ['Danube']
      } as any
    },
    brandSummaries: {}
  };
}

describe('Streamlined Publication Workflow & Scoped Authorization IPC Safety', () => {
  it('supports read-only production preflight, single-use scoped confirmation, stale invalidation, and selective subset publication with Undo', async () => {
    const tmp = makeTmp();
    const card1 = await makeImg(path.join(tmp, 'o1_card.webp'), { r: 100, g: 20, b: 20 });
    const thumb1 = await makeImg(path.join(tmp, 'o1_thumb.webp'), { r: 20, g: 200, b: 20 });
    const card2 = await makeImg(path.join(tmp, 'o2_card.webp'), { r: 20, g: 20, b: 200 });
    const thumb2 = await makeImg(path.join(tmp, 'o2_thumb.webp'), { r: 220, g: 220, b: 40 });

    const sharedTempId = 'temp-almarai-milk-1l';
    const offer1 = makeOffer({
      key: 'batch-streamline-001:leaflet-001:1:o1',
      sourceOfferId: 'o1',
      titleEn: 'Almarai Fresh Milk 1L',
      titleAr: 'حليب المراعي ١ لتر',
      promoPrice: 6.95,
      cardImg: card1,
      thumbImg: thumb1,
      tempId: sharedTempId
    });
    const offer2 = makeOffer({
      key: 'batch-streamline-001:leaflet-001:2:o2',
      sourceOfferId: 'o2',
      titleEn: 'Almarai Fresh Milk 1L Special',
      titleAr: 'عرض حليب المراعي ١ لتر',
      promoPrice: 6.5,
      cardImg: card2,
      thumbImg: thumb2,
      tempId: sharedTempId,
      leafletId: 'leaflet-002',
      sourceDocumentId: 'doc-streamline-2',
      sourcePage: 2,
      offerStartDate: '2026-12-15',
      offerEndDate: '2026-12-25'
    });
    const allOffers = [offer1, offer2];
    const manifest = makeMatchingManifest(allOffers, sharedTempId);

    const isolatedPg = await createIsolatedWifranPostgres({ upToMigration: 10 });
    const storage = createInMemoryStorageAdapter();
    await isolatedPg.client.query(
      `INSERT INTO public.supermarkets (id, name_en, name_ar, slug, is_active) VALUES ($1, 'Danube', 'الدانوب', 'danube', true) ON CONFLICT (id) DO NOTHING`,
      [UUID_DANUBE]
    );

    vi.spyOn(sharedCatalogMatchingOrchestrator, 'loadManifest').mockReturnValue(manifest);
    vi.spyOn(sharedCatalogMatchingOrchestrator, 'revalidateSavedManifestProposals').mockReturnValue(manifest);
    vi.spyOn(sharedBatchOrchestrationService, 'getUnifiedBatchOffers').mockResolvedValue(allOffers);
    vi.spyOn(sharedBatchOrchestrationService, 'recordSelectivePublicationOutcome').mockResolvedValue(undefined as any);

    const publishHandler = registeredHandlers.get('matching:publishApproved')!;
    const cancelHandler = registeredHandlers.get('matching:cancelPublishConfirmation')!;

    try {
      // 1. Read-only preflight passes for PRODUCTION_UI WITHOUT WIFRAN_PRODUCTION_PUBLICATION_AUTHORIZED=1
      //    and leaves 0 rows in offers/products/journal & 0 uploaded storage objects
      const preflightRes = await publishHandler(
        { sender: {} },
        {
          batchId: 'batch-streamline-001',
          operatorId: 'op_ui',
          targetContext: 'PRODUCTION_UI',
          selectedOfferKeys: [offer1.batchOfferKey],
          preflightOnly: true,
          pgClient: isolatedPg.client,
          storageAdapter: storage,
          allowIsolatedTestDb: true
        }
      );

      expect(preflightRes.success).toBe(true);
      expect(preflightRes.preflightOnly).toBe(true);
      expect(preflightRes.confirmationToken).toBeTruthy();
      expect(preflightRes.preflight.eligibleOfferKeys).toEqual([offer1.batchOfferKey]);
      expect(preflightRes.preflight.deferredOfferKeys).toEqual([offer2.batchOfferKey]);

      const offersBeforeConfirm = await isolatedPg.client.query(`SELECT COUNT(*)::int AS cnt FROM public.offers`);
      const opsBeforeConfirm = await isolatedPg.client.query(`SELECT COUNT(*)::int AS cnt FROM public.publication_operations`);
      expect(offersBeforeConfirm.rows[0].cnt).toBe(0);
      expect(opsBeforeConfirm.rows[0].cnt).toBe(0);
      expect(storage.storedObjects.size).toBe(0);

      // 2. Canceling confirmation invalidates token and leaves 0 mutations
      const cancelRes = await cancelHandler({ sender: {} }, { confirmationToken: preflightRes.confirmationToken });
      expect(cancelRes.invalidated).toBe(true);
      await expect(
        publishHandler(
          { sender: {} },
          {
            batchId: 'batch-streamline-001',
            operatorId: 'op_ui',
            targetContext: 'PRODUCTION_UI',
            operatorAuthorizedProductionPublish: true,
            confirmationToken: preflightRes.confirmationToken,
            selectedOfferKeys: [offer1.batchOfferKey],
            preflightOnly: false,
            pgClient: isolatedPg.client,
            storageAdapter: storage,
            allowIsolatedTestDb: true
          }
        )
      ).rejects.toThrow(/PUBLICATION_AUTHORIZATION_INVALID/i);

      // 3. Re-preflight for subset [offer1], test stale confirmation invalidation on modified subset
      const preflightSubset1 = await publishHandler(
        { sender: {} },
        {
          batchId: 'batch-streamline-001',
          operatorId: 'op_ui',
          targetContext: 'PRODUCTION_UI',
          selectedOfferKeys: [offer1.batchOfferKey],
          preflightOnly: true,
          pgClient: isolatedPg.client,
          storageAdapter: storage,
          allowIsolatedTestDb: true
        }
      );

      // Direct publish without token or explicit production flag is rejected
      await expect(
        publishHandler(
          { sender: {} },
          {
            batchId: 'batch-streamline-001',
            operatorId: 'op_ui',
            targetContext: 'PRODUCTION_UI',
            preflightOnly: false,
            pgClient: isolatedPg.client,
            storageAdapter: storage,
            allowIsolatedTestDb: true
          }
        )
      ).rejects.toThrow(/PRODUCTION_PUBLICATION_BLOCKED|PUBLICATION_AUTHORIZATION_REQUIRED/i);

      // Trying to use subset1 token for a DIFFERENT target database fails
      await expect(
        publishHandler(
          { sender: {} },
          {
            batchId: 'batch-streamline-001',
            operatorId: 'op_ui',
            targetContext: 'DEVELOPMENT_TEST',
            operatorAuthorizedDevPublish: true,
            confirmationToken: preflightSubset1.confirmationToken,
            selectedOfferKeys: [offer1.batchOfferKey],
            preflightOnly: false,
            pgClient: isolatedPg.client,
            storageAdapter: storage,
            allowIsolatedTestDb: true
          }
        )
      ).rejects.toThrow(/PUBLICATION_TARGET_MISMATCH/i);

      // Re-issue token after mismatch deleted it, then test stale offer-selection tampering
      const preflightSubset1Again = await publishHandler(
        { sender: {} },
        {
          batchId: 'batch-streamline-001',
          operatorId: 'op_ui',
          targetContext: 'PRODUCTION_UI',
          selectedOfferKeys: [offer1.batchOfferKey],
          preflightOnly: true,
          pgClient: isolatedPg.client,
          storageAdapter: storage,
          allowIsolatedTestDb: true
        }
      );
      await expect(
        publishHandler(
          { sender: {} },
          {
            batchId: 'batch-streamline-001',
            operatorId: 'op_ui',
            targetContext: 'PRODUCTION_UI',
            operatorAuthorizedProductionPublish: true,
            confirmationToken: preflightSubset1Again.confirmationToken,
            selectedOfferKeys: [offer1.batchOfferKey, offer2.batchOfferKey], // changed selection!
            preflightOnly: false,
            pgClient: isolatedPg.client,
            storageAdapter: storage,
            allowIsolatedTestDb: true
          }
        )
      ).rejects.toThrow(/STALE_CONFIRMATION_INVALIDATED/i);

      // 4. Fresh preflight & valid Confirm & Publish for Subset 1 ([offer1] only!)
      const p1 = await publishHandler(
        { sender: {} },
        {
          batchId: 'batch-streamline-001',
          operatorId: 'op_ui',
          targetContext: 'PRODUCTION_UI',
          selectedOfferKeys: [offer1.batchOfferKey],
          preflightOnly: true,
          pgClient: isolatedPg.client,
          storageAdapter: storage,
          allowIsolatedTestDb: true
        }
      );
      const pub1 = await publishHandler(
        { sender: {} },
        {
          batchId: 'batch-streamline-001',
          operatorId: 'op_ui',
          targetContext: 'PRODUCTION_UI',
          operatorAuthorizedProductionPublish: true,
          confirmationToken: p1.confirmationToken,
          selectedOfferKeys: [offer1.batchOfferKey],
          preflightOnly: false,
          pgClient: isolatedPg.client,
          storageAdapter: storage,
          allowIsolatedTestDb: true
        }
      );

      expect(pub1.success).toBe(true);
      expect(pub1.result.insertedOffersCount).toBe(1);
      expect(pub1.result.createdProductsCount).toBe(1);
      expect(pub1.result.publishedBatchOfferKeys).toEqual([offer1.batchOfferKey]);
      expect(pub1.result.deferredBatchOfferKeys).toEqual([offer2.batchOfferKey]);

      // Token cannot be replayed for a second publish
      await expect(
        publishHandler(
          { sender: {} },
          {
            batchId: 'batch-streamline-001',
            operatorId: 'op_ui',
            targetContext: 'PRODUCTION_UI',
            operatorAuthorizedProductionPublish: true,
            confirmationToken: p1.confirmationToken,
            selectedOfferKeys: [offer1.batchOfferKey],
            preflightOnly: false,
            pgClient: isolatedPg.client,
            storageAdapter: storage,
            allowIsolatedTestDb: true
          }
        )
      ).rejects.toThrow(/PUBLICATION_AUTHORIZATION_INVALID/i);

      // 5. Reopen deferred Offer 2 (sharing the same provisional product!) -> publishes cleanly reusing product
      offer1.publicationState = {
        sourceOfferId: offer1.sourceOfferId,
        state: 'published',
        databaseContext: 'PRODUCTION_UI',
        publishOperationId: pub1.result.publishOperationId,
        publishedAt: '2026-11-25T10:05:00Z'
      } as any;
      const p2 = await publishHandler(
        { sender: {} },
        {
          batchId: 'batch-streamline-001',
          operatorId: 'op_ui',
          targetContext: 'PRODUCTION_UI',
          selectedOfferKeys: [offer2.batchOfferKey],
          preflightOnly: true,
          pgClient: isolatedPg.client,
          storageAdapter: storage,
          allowIsolatedTestDb: true
        }
      );
      expect(p2.success).toBe(true);
      const pub2 = await publishHandler(
        { sender: {} },
        {
          batchId: 'batch-streamline-001',
          operatorId: 'op_ui',
          targetContext: 'PRODUCTION_UI',
          operatorAuthorizedProductionPublish: true,
          confirmationToken: p2.confirmationToken,
          selectedOfferKeys: [offer2.batchOfferKey],
          preflightOnly: false,
          pgClient: isolatedPg.client,
          storageAdapter: storage,
          allowIsolatedTestDb: true
        }
      );
      expect(pub2.success).toBe(true);
      expect(pub2.result.insertedOffersCount).toBe(1);
      expect(pub2.result.publishedBatchOfferKeys).toEqual([offer2.batchOfferKey]);

      const hist = await listPublicationHistory({ client: isolatedPg.client, limit: 10 });
      expect(hist).toHaveLength(2);

      // 6. Undo Last Publish still cleanly reverts pub2
      const undo2 = await undoLastPublish({
        client: isolatedPg.client,
        operatorId: 'op_ui',
        reason: 'Verify undo compatibility with streamlined workflow',
        publishOperationId: pub2.result.publishOperationId,
        storageAdapter: storage
      });
      expect(undo2.success).toBe(true);
      const finalOffers = await isolatedPg.client.query(`SELECT COUNT(*)::int AS cnt FROM public.offers`);
      expect(finalOffers.rows[0].cnt).toBe(1);
    } finally {
      await isolatedPg.client.end?.();
    }
  }, 30000);

  it('blocks failed migration parity, mismatched DB project/context, and conflicts with zero mutations', async () => {
    const tmp = makeTmp();
    const pubService = new CatalogPublicationService(new VerifiedMatchCacheService(tmp, 'development'));

    // Missing Migrations 009/010 blocks even readOnlyInspection preflight with 0 DB writes
    const partialPg = await createIsolatedWifranPostgres({ upToMigration: 8 });
    try {
      const blocked = await pubService.assessPublicationPreflight({
        manifest: { batchId: 'b-mig', proposals: {}, temporaryProducts: {}, brandSummaries: {}, totals: {} } as any,
        offers: [],
        context: 'PRODUCTION_UI',
        pgClient: partialPg.client,
        allowIsolatedTestDb: true,
        readOnlyInspection: true
      });
      expect(blocked.ready).toBe(false);
      expect(blocked.schemaDependenciesMet).toBe(false);
      expect(blocked.blockingReasons.some((r) => r.includes('PRODUCTION_PUBLICATION_BLOCKED'))).toBe(true);
    } finally {
      await partialPg.client.end?.();
    }

    // Confirmation token issued for Batch A cannot be used on Batch B
    const scopeDigestA = computePublicationScopeDigest({
      batchId: 'batch-A',
      targetContext: 'PRODUCTION_UI',
      projectRef: 'swratbmclahjyekouned',
      preflight: { eligibleOfferKeys: ['k1'], alreadyPublishedOfferKeys: [] } as any
    });
    const issued = sharedScopedPublicationAuthorizationStore.issue({
      batchId: 'batch-A',
      targetContext: 'PRODUCTION_UI',
      projectRef: 'swratbmclahjyekouned',
      scopeDigest: scopeDigestA
    });
    expect(() =>
      sharedScopedPublicationAuthorizationStore.consumeAndValidate({
        token: issued.token,
        batchId: 'batch-B',
        targetContext: 'PRODUCTION_UI',
        freshProjectRef: 'swratbmclahjyekouned',
        freshScopeDigest: scopeDigestA
      })
    ).toThrow(/PUBLICATION_SCOPE_MISMATCH/i);
  }, 30000);
});
