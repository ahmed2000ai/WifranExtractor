import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { computeBatchWorkflowState } from '../../../shared/utils/batchWorkflowState';
import {
  classifyHybridPageFailure,
  runHybridV3LeafletExtraction
} from '../../batch/hybridV3BatchProcessor';
import { BatchOrchestrationService } from '../../batch/batchOrchestrationService';
import { sharedWprBatchExportService } from '../wprBatchExportService';
import {
  sharedWprReconciliationService
} from '../wprReconciliationService';
import { getApprovedTaxonomyData } from '../taxonomyV1Registry';
import type { BatchManifest } from '../../../shared/types/batchExtraction';
import type { HybridExtractionProvider } from '../../../shared/types/hybridExtractionV3';
import type { WprCatalogSnapshotData } from '../wprBatchExportService';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const REAL_2680C9_DIR = path.join(REPO_ROOT, 'Extracts/batches/batch-2026-12-10T13-55-12-2680c9');
const REAL_B01_JSON_PATH = path.join(
  REPO_ROOT,
  'Leaflets/Product_Resolver/batch-2026-12-10T13-55-12-2680c9_wpr_b01_resolution.json'
);
const REAL_B02_JSON_PATH = path.join(
  REPO_ROOT,
  'Leaflets/Product_Resolver/batch-2026-12-10T13-55-12-2680c9_wpr_b02_resolution.json'
);

const tempDirs: string[] = [];
function makeTempDir(prefix = 'wifran-phaseb-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function createSamplePagePng(filePath: string): Promise<void> {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  await sharp({
    create: {
      width: 1000,
      height: 1000,
      channels: 3,
      background: { r: 245, g: 245, b: 245 }
    }
  })
    .png()
    .toFile(filePath);
}

function makeSampleRawOffer(idx: number, y1 = 40, x1 = 40, y2 = 420, x2 = 420, promoPrice = 12.95) {
  return {
    offer_number: idx,
    english_title: `Phase B Recovery Product ${idx} 500G`,
    arabic_title: `منتج الاستعادة ${idx} ٥٠٠ جم`,
    brand: `BrandB${idx}`,
    promo_price: promoPrice,
    original_price: promoPrice + 5,
    price_basis: 'each',
    sale_basis: 'single_unit',
    is_per_weight_pricing: false,
    loyalty_required: false,
    item_domain: 'grocery',
    assortment_status: 'confirmed_single_sku',
    is_enumerated_list_complete: true,
    visible_variant_count: 1,
    each_size_value: 500,
    each_size_unit: 'g',
    manufacturer_pack_count: 1,
    size_text: '500 g',
    confidence: 0.96,
    price_role_confidence: 'high',
    assortment_evidence: [],
    printed_retailer_sku_codes: [],
    evidence_conflicts: [],
    sub_items: [
      {
        sub_item_ref: 's01',
        brand_en: `BrandB${idx}`,
        brand_ar: `براند ${idx}`,
        product_name_en: `Phase B Recovery Product ${idx}`,
        product_name_ar: `منتج الاستعادة ${idx}`,
        each_size_value: 500,
        each_size_unit: 'g',
        manufacturer_pack_count: 1,
        independent_promo_price: null,
        independent_original_price: null
      }
    ],
    components: {
      offer_card_box: [y1, x1, y2, x2],
      product_graphic_box: [y1 + 20, x1 + 20, y2 - 20, x2 - 20],
      promo_price_box: [y2 - 50, x2 - 80, y2 - 10, x2 - 10],
      title_text_box: [y2 - 60, x1 + 10, y2 - 20, x2 - 85],
      unit_and_size_badge_box: [y1 + 20, x2 - 70, y1 + 60, x2 - 15]
    }
  };
}

function makeMockRuntimePgClient(
  resetGeneration: number,
  catalogEpochId: string,
  snapshot?: WprCatalogSnapshotData
) {
  return {
    async query(sql: string) {
      if (/system_runtime_state/i.test(sql)) {
        return {
          rows: [
            {
              schema_era: 'wpr_007b_consolidated_024',
              reset_generation: resetGeneration,
              catalog_epoch_id: catalogEpochId
            }
          ]
        };
      }
      if (/FROM public\.categories/i.test(sql)) {
        const seen = new Map<string, string>();
        for (const p of snapshot?.products || []) {
          if (p.category_id && p.category_unique_id) {
            seen.set(String(p.category_id), p.category_unique_id);
          }
        }
        return {
          rows: Array.from(seen.entries()).map(([id, taxonomy_id]) => ({ id, taxonomy_id }))
        };
      }
      if (/FROM public\.brands/i.test(sql)) {
        return { rows: snapshot?.brands || [] };
      }
      if (/FROM public\.products/i.test(sql)) {
        return { rows: snapshot?.products || [] };
      }
      if (/FROM public\.product_aliases/i.test(sql)) {
        return { rows: snapshot?.aliases || [] };
      }
      return { rows: [] };
    }
  };
}

function copyDirRecursive(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'pages' || entry.name === 'hybrid_v3_archive') continue;
      copyDirRecursive(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

describe('Phase B — Workflow Gating, FO-03 Failed-Page Recovery & Supplemental WPR', () => {
  it('blocks Step 3/4, WOR evaluation, and publication whenever any failed page remains, and requires supplemental WPR for newly recovered offers', () => {
    const incompleteManifest = {
      schemaVersion: '1.0',
      batchId: 'batch-incomplete-wpr',
      status: 'completed_with_errors',
      leaflets: [
        {
          leafletId: 'leaflet-001',
          fileName: 'l1.pdf',
          pageCount: 10,
          pagesToProcess: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
          pagesProcessed: 9,
          failedPageNumbers: [6],
          offersCount: 100,
          status: 'failed',
          extractionStatus: 'partially_extracted',
          metadata: { metadataStatus: 'auto_accepted', supermarketId: 'sup-1', offerStartDate: '2026-12-10', offerEndDate: '2026-12-16' }
        }
      ],
      totals: { totalPages: 10, pagesProcessed: 9, totalOffers: 100 },
      processingStages: { extraction: 'completed', metadata: 'completed', crops: 'completed', matching: 'completed' }
    } as unknown as BatchManifest;

    const existingWprReconciled = {
      schemaVersion: '1.0',
      sessionId: 'sess-1',
      batchId: 'batch-incomplete-wpr',
      totalExtractedOffers: 100,
      eligibleOffersCount: 99,
      batches: [{ resBatchId: 'batch-incomplete-wpr_wpr_b01', status: 'reconciled', expectedOfferIds: Array.from({ length: 99 }, (_, i) => `o-${i}`) }],
      reconciliation: { totalReconciledOffers: 99, decisionsByOfferKey: {} },
      excludedOffers: [{ offerUniqueId: 'ex-1', reason: 'MISSING_BILINGUAL_TITLE' }]
    } as any;

    const wfNoWprBlocked = computeBatchWorkflowState({
      batchManifest: incompleteManifest,
      wprSession: null
    });
    expect(wfNoWprBlocked.extraction.isComplete).toBe(false);
    expect(wfNoWprBlocked.extraction.hasFailedOrSkippedPages).toBe(true);
    expect(wfNoWprBlocked.extraction.failedPagesCount).toBe(1);
    expect(wfNoWprBlocked.extraction.canEnterStep3).toBe(false);
    expect(wfNoWprBlocked.publication.canEnterStep4).toBe(false);
    expect(wfNoWprBlocked.publication.canPublish).toBe(false);
    expect(wfNoWprBlocked.wor.canEvaluateCandidates).toBe(false);

    const wfBlocked = computeBatchWorkflowState({
      batchManifest: incompleteManifest,
      wprSession: existingWprReconciled
    });

    expect(wfBlocked.extraction.isComplete).toBe(false);
    expect(wfBlocked.extraction.hasFailedOrSkippedPages).toBe(true);
    expect(wfBlocked.extraction.failedPagesCount).toBe(1);
    expect(wfBlocked.extraction.canEnterStep3).toBe(true);
    expect(wfBlocked.extraction.hasIncompleteExtractionWarning).toBe(true);
    expect(wfBlocked.publication.canEnterStep4).toBe(false);
    expect(wfBlocked.publication.canPublish).toBe(false);
    expect(wfBlocked.wor.canEvaluateCandidates).toBe(false);
    expect(wfBlocked.publication.blockingReasons).toContain('EXTRACTION_FAILED_PAGES:1');
    expect(wfBlocked.wor.blockingReasons).toContain('EXTRACTION_INCOMPLETE_MUST_RECOVER_FAILED_PAGES');

    // Now simulate page 6 recovered + producing 10 new offers (total 110 offers, 10 uncovered by existing 99+1 WPR scope)
    const recoveredManifest: BatchManifest = {
      ...incompleteManifest,
      status: 'completed',
      leaflets: [
        {
          ...incompleteManifest.leaflets[0],
          pagesProcessed: 10,
          failedPageNumbers: undefined,
          offersCount: 110,
          status: 'completed',
          extractionStatus: 'completed'
        }
      ],
      totals: { ...incompleteManifest.totals, pagesProcessed: 10, totalOffers: 110 }
    } as BatchManifest;

    const currentOffers110 = Array.from({ length: 110 }, (_, i) => ({
      batchOfferKey: `o-${i}`,
      titleEn: `Offer ${i}`,
      offerCardCropPath: `/tmp/crop-${i}.webp`
    })) as any[];
    const wprWithKeys = {
      ...existingWprReconciled,
      excludedOffers: [{ batchOfferKey: 'o-99', offerUniqueId: 'ex-1', reason: 'MISSING_BILINGUAL_TITLE' }],
      batches: [
        {
          ...existingWprReconciled.batches[0],
          uniqueIdByOfferKey: Object.fromEntries(Array.from({ length: 99 }, (_, i) => [`o-${i}`, `u-${i}`]))
        }
      ]
    };

    const wfSupplementalNeeded = computeBatchWorkflowState({
      batchManifest: recoveredManifest,
      wprSession: wprWithKeys,
      currentOffers: currentOffers110
    });

    expect(wfSupplementalNeeded.extraction.isComplete).toBe(true);
    expect(wfSupplementalNeeded.wpr.unexportedOffersCount).toBe(10);
    expect(wfSupplementalNeeded.extraction.canExportSupplementalWpr).toBe(true);
    expect(wfSupplementalNeeded.wpr.isComplete).toBe(false);
    expect(wfSupplementalNeeded.wor.canEvaluateCandidates).toBe(false);
    expect(wfSupplementalNeeded.publication.canPublish).toBe(false);
    expect(wfSupplementalNeeded.publication.blockingReasons).toContain('WPR_SUPPLEMENTAL_EXPORT_REQUIRED:10');
  });

  it('FO-03: retries transient failures (2 immediate + 2 deferred concurrency-1 rounds) with backoff, stops immediately on permanent errors, and preserves completed pages', async () => {
    expect(classifyHybridPageFailure('HTTP 401 UNAUTHENTICATED')).toEqual({ retryable: false, category: 'auth_error' });
    expect(classifyHybridPageFailure('LEAFLET_AI_CAP_EXCEEDED')).toEqual({ retryable: false, category: 'budget_exhausted' });
    expect(classifyHybridPageFailure('503 CAPACITY_UNAVAILABLE')).toEqual({ retryable: true, category: 'capacity_unavailable' });
    expect(classifyHybridPageFailure('429 RESOURCE_EXHAUSTED')).toEqual({ retryable: true, category: 'rate_limited' });

    const root = makeTempDir('wifran-fo03-');
    const ws = path.join(root, 'leaflet-001');
    await createSamplePagePng(path.join(ws, 'pages/page.1.png'));
    await createSamplePagePng(path.join(ws, 'pages/page.2.png'));
    await createSamplePagePng(path.join(ws, 'pages/page.3.png'));

    const sleepCalls: number[] = [];
    const pageAttempts: Record<number, number> = {};

    // Page 1 succeeds immediately; Page 2 fails 4 retryable times (initial + 2 immediate + deferred 1) and recovers on deferred round 2;
    // Page 3 fails immediately with 403 PERMISSION_DENIED (non-retryable -> stops at 1 attempt).
    const provider: HybridExtractionProvider = {
      providerId: 'mock-fo03',
      isOfflineOrMock: true,
      async extractPage(req) {
        pageAttempts[req.pageNumber] = (pageAttempts[req.pageNumber] || 0) + 1;
        const attempt = pageAttempts[req.pageNumber];
        if (req.pageNumber === 1) {
          return {
            ok: true,
            finishReason: 'STOP',
            durationMs: 25,
            usageReported: true,
            usage: { promptTokenCount: 1000, candidatesTokenCount: 500, thoughtsTokenCount: 100, totalTokenCount: 1600 },
            parsedJson: { page_number: 1, offers: [makeSampleRawOffer(1)] }
          };
        }
        if (req.pageNumber === 2) {
          if (attempt <= 4) {
            return {
              ok: false,
              errorCode: 'HTTP_429',
              errorMessage: '429 RESOURCE_EXHAUSTED temporary spike',
              retryAfterMs: 125,
              durationMs: 15
            };
          }
          return {
            ok: true,
            finishReason: 'STOP',
            durationMs: 30,
            usageReported: true,
            usage: { promptTokenCount: 1000, candidatesTokenCount: 500, thoughtsTokenCount: 100, totalTokenCount: 1600 },
            parsedJson: { page_number: 2, offers: [makeSampleRawOffer(2)] }
          };
        }
        return {
          ok: false,
          errorCode: 'HTTP_403',
          errorMessage: 'HTTP 403 PERMISSION_DENIED invalid IAM role',
          durationMs: 10
        };
      },
      async extractCardCrop() {
        return { ok: true, durationMs: 5, parsedJson: { offers: [] } };
      }
    };

    const runRes = await runHybridV3LeafletExtraction({
      batchId: 'batch-fo03-test',
      leafletId: 'leaflet-001',
      fileName: 'fo03.pdf',
      filePath: path.join(root, 'fo03.pdf'),
      workspacePath: ws,
      pageCount: 3,
      pagesToProcess: [1, 2, 3],
      metadata: {
        supermarketId: 'sup-test',
        offerStartDate: '2026-12-10',
        offerEndDate: '2026-12-16',
        locationScope: 'national',
        metadataStatus: 'auto_accepted'
      },
      executionContext: 'isolated_hybrid_workflow',
      explicitAuthorization: true,
      featureEnabled: true,
      explicitLiveAuthorization: false,
      disablePageContextVerification: true,
      preflightVerified: true,
      provider,
      maxImmediateRetries: 2,
      maxDeferredRecoveryRounds: 2,
      retryBackoffBaseMs: 50,
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      }
    });

    expect(pageAttempts[1]).toBe(1);
    expect(pageAttempts[2]).toBe(5); // 1 initial + 2 immediate retries + deferred round 1 + deferred round 2
    expect(pageAttempts[3]).toBe(1); // permanent 403 stopped immediately without wasting retries
    expect(sleepCalls.length).toBeGreaterThanOrEqual(4);
    expect(runRes.completedPageNumbers).toEqual([1, 2]);
    expect(runRes.failedPageNumbers).toEqual([3]);
    expect(runRes.offersCount).toBe(2);

    const ckpt = JSON.parse(
      fs.readFileSync(path.join(ws, 'hybrid_v3_checkpoints/leaflet_v3_progress.json'), 'utf8')
    );
    expect(ckpt.completedPages).toEqual([1, 2]);
    expect(ckpt.recoveredPages['2'].stage).toBe('deferred_round_2');
    expect(ckpt.recoveredPages['2'].attempts).toBe(5);
    expect(ckpt.failedPages['3'].retryable).toBe(false);
    expect(ckpt.failedPages['3'].category).toBe('auth_error');
  });

  it.skipIf(!fs.existsSync(REAL_2680C9_DIR) || !fs.existsSync(REAL_B01_JSON_PATH) || !fs.existsSync(REAL_B02_JSON_PATH))(
    'clones real batch-2026-12-10T13-55-12-2680c9 cleanly, recovers page 6 without altering existing 1,164 offers or WPR b01/b02, exports & reconciles supplemental _wpr_b03',
    async () => {
      const tmpBatchesRoot = makeTempDir('wifran-clone-2680c9-');
      const batchId = 'batch-2026-12-10T13-55-12-2680c9';
      const cloneBatchDir = path.join(tmpBatchesRoot, batchId);
      copyDirRecursive(REAL_2680C9_DIR, cloneBatchDir);

      // Rewrite workspacePath / file paths in cloned manifest & workspace drafts to point inside cloneBatchDir ONLY
      const manifestPath = path.join(cloneBatchDir, 'batch-manifest.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as BatchManifest;
      for (const leaflet of manifest.leaflets) {
        const origWs = leaflet.workspacePath;
        const relWs = path.relative(REAL_2680C9_DIR, origWs);
        const clonedWs = path.join(cloneBatchDir, relWs);
        leaflet.workspacePath = clonedWs;
        leaflet.filePath = path.join(cloneBatchDir, 'sources', leaflet.fileName);
        fs.mkdirSync(path.dirname(leaflet.filePath), { recursive: true });
        if (!fs.existsSync(leaflet.filePath)) fs.writeFileSync(leaflet.filePath, Buffer.from('%PDF-1.4\n%clone-stub\n'));

        const draftPath = path.join(clonedWs, 'staged_draft.json');
        if (fs.existsSync(draftPath)) {
          const draft = JSON.parse(fs.readFileSync(draftPath, 'utf8'));
          draft.jobDir = clonedWs;
          for (const item of draft.items || []) {
            if (typeof item.croppedEvidenceLocalPath === 'string') {
              const rel = path.relative(origWs, item.croppedEvidenceLocalPath);
              item.croppedEvidenceLocalPath = path.join(clonedWs, rel);
            }
            if (typeof item.originalPageImagePath === 'string') {
              const rel = path.relative(origWs, item.originalPageImagePath);
              item.originalPageImagePath = path.join(clonedWs, rel);
            }
          }
          fs.writeFileSync(draftPath, JSON.stringify(draft, null, 2), 'utf8');
        }
      }
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

      // Ensure clone starts in pre-page-6 state strictly inside tmpDir even after real batch completed 99/99
      const primaryLeaflet = manifest.leaflets[0];
      if (!(primaryLeaflet.failedPageNumbers || []).includes(6)) {
        const clonedDraftPath = path.join(primaryLeaflet.workspacePath, 'staged-draft.json');
        if (fs.existsSync(clonedDraftPath)) {
          const clonedDraft = JSON.parse(fs.readFileSync(clonedDraftPath, 'utf8'));
          clonedDraft.items = (clonedDraft.items || []).filter((it: any) => Number(it.pageNumber) !== 6);
          fs.writeFileSync(clonedDraftPath, JSON.stringify(clonedDraft, null, 2), 'utf8');
        }
        const clonedProgPath = path.join(primaryLeaflet.workspacePath, 'hybrid_v3_checkpoints', 'leaflet_v3_progress.json');
        if (fs.existsSync(clonedProgPath)) {
          const clonedProg = JSON.parse(fs.readFileSync(clonedProgPath, 'utf8'));
          clonedProg.completedPages = (clonedProg.completedPages || []).filter((p: number) => p !== 6);
          clonedProg.failedPages = {
            ...(clonedProg.failedPages || {}),
            '6': { attempts: 2, retryable: true, lastError: 'Simulated page 6 failure for clone test', category: 'transient', updatedAt: new Date().toISOString() }
          };
          fs.writeFileSync(clonedProgPath, JSON.stringify(clonedProg, null, 2), 'utf8');
        }
        primaryLeaflet.status = 'failed';
        primaryLeaflet.extractionStatus = 'partially_extracted';
        primaryLeaflet.pagesProcessed = 98;
        primaryLeaflet.offersCount = 1164;
        primaryLeaflet.failedPageNumbers = [6];
        primaryLeaflet.failedPages = [{ pageNumber: 6, error: 'Simulated page 6 failure for clone test', category: 'transient', attempts: 2 }];
        manifest.status = 'completed_with_errors';
        manifest.totals.completedPdfs = 0;
        manifest.totals.failedPdfs = 1;
        manifest.totals.pagesProcessed = 98;
        manifest.totals.totalOffers = 1164;
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

        const clonedSessionPath = path.join(cloneBatchDir, 'wpr-v2', 'session.json');
        if (fs.existsSync(clonedSessionPath)) {
          const clonedSession = JSON.parse(fs.readFileSync(clonedSessionPath, 'utf8'));
          clonedSession.totalExtractedOffers = 1164;
          clonedSession.totalEligibleOffers = 1163;
          clonedSession.batches = (clonedSession.batches || []).filter((b: any) => b.resBatchId.endsWith('_wpr_b01') || b.resBatchId.endsWith('_wpr_b02'));
          fs.writeFileSync(clonedSessionPath, JSON.stringify(clonedSession, null, 2), 'utf8');
        }
      }

      // Find which leaflet has failedPageNumbers (page 6)
      const incompleteLeaflet = manifest.leaflets.find((l) => (l.failedPageNumbers || []).includes(6));
      expect(incompleteLeaflet).toBeDefined();
      await createSamplePagePng(path.join(incompleteLeaflet!.workspacePath, 'pages/page.6.png'));

      const service = new BatchOrchestrationService(tmpBatchesRoot);

      // Step 1: Import preserved b01 & b02 JSONs BEFORE recovery — works cleanly, WOR remains locked!
      const b01Raw = fs.readFileSync(REAL_B01_JSON_PATH, 'utf8');
      const b02Raw = fs.readFileSync(REAL_B02_JSON_PATH, 'utf8');
      const preSession = sharedWprBatchExportService.loadSession(cloneBatchDir)!;
      expect(preSession.batches).toHaveLength(2);
      const snapB01 = sharedWprBatchExportService.loadPersistedBatchCatalogSnapshot(
        cloneBatchDir,
        preSession.batches[0].resBatchId,
        preSession.batches[0].catalogSnapshotSha256
      )!;
      const snapB02 = sharedWprBatchExportService.loadPersistedBatchCatalogSnapshot(
        cloneBatchDir,
        preSession.batches[1].resBatchId,
        preSession.batches[1].catalogSnapshotSha256
      )!;

      const combinedSnapshot: WprCatalogSnapshotData = {
        ...snapB01,
        brands: Array.from(
          new Map([...(snapB01.brands || []), ...(snapB02.brands || [])].map((b) => [b.id, b])).values()
        ),
        products: Array.from(
          new Map([...snapB01.products, ...snapB02.products].map((p) => [p.id, p])).values()
        )
      };

      const mockPg = makeMockRuntimePgClient(
        preSession.resetGeneration ?? 2,
        preSession.catalogEpochId || 'epoch_test_phase_b',
        combinedSnapshot
      );

      const imp1 = await sharedWprReconciliationService.importResolutionJson({
        batchDir: cloneBatchDir,
        rawJsonText: b01Raw,
        fileName: path.basename(REAL_B01_JSON_PATH),
        offers: await service.getUnifiedBatchOffers(batchId),
        catalogSnapshot: snapB01,
        allowIsolatedTestDb: true
      });
      const imp2 = await sharedWprReconciliationService.importResolutionJson({
        batchDir: cloneBatchDir,
        rawJsonText: b02Raw,
        fileName: path.basename(REAL_B02_JSON_PATH),
        offers: await service.getUnifiedBatchOffers(batchId),
        catalogSnapshot: snapB02,
        allowIsolatedTestDb: true
      });
      expect(imp1.outcome).toBe('accepted');
      expect(imp2.outcome).toBe('accepted');

      // Step 2: Recover ONLY failed page 6 via retryFailedPages (never re-runs pages 1..5 or 7..)
      const providerCalls: number[] = [];
      const page6Provider: HybridExtractionProvider = {
        providerId: 'mock-page6-recovery',
        isOfflineOrMock: true,
        async extractPage(req) {
          providerCalls.push(req.pageNumber);
          return {
            ok: true,
            finishReason: 'STOP',
            durationMs: 20,
            usageReported: true,
            usage: { promptTokenCount: 1000, candidatesTokenCount: 400, thoughtsTokenCount: 100, totalTokenCount: 1500 },
            parsedJson: {
              page_number: req.pageNumber,
              offers: [
                makeSampleRawOffer(1, 50, 50, 420, 420, 14.5),
                makeSampleRawOffer(2, 50, 500, 420, 900, 22.0)
              ]
            }
          };
        },
        async extractCardCrop() {
          return { ok: true, durationMs: 5, parsedJson: { offers: [] } };
        }
      };

      const afterRetryManifest = await service.retryFailedPages(batchId, {
        leafletId: incompleteLeaflet!.leafletId,
        hybridV3ExplicitAuthorization: true,
        hybridV3FeatureEnabled: true,
        hybridV3ExplicitLiveAuthorization: false,
        disablePageContextVerification: true,
        hybridV3Provider: page6Provider
      });

      expect(providerCalls).toEqual([6]); // ONLY page 6 ran!
      expect(afterRetryManifest.status).toBe('completed');
      expect(afterRetryManifest.totals.totalOffers).toBe(1166); // original 1,164 preserved + 2 recovered from page 6

      const unifiedAfterRetry = await service.getUnifiedBatchOffers(batchId);
      expect(unifiedAfterRetry).toHaveLength(1166);

      // Step 3: Workflow now detects 2 unexported offers -> supplemental WPR required before WOR unlocks
      const sessionMid = sharedWprBatchExportService.loadSession(cloneBatchDir)!;
      const wfMid = computeBatchWorkflowState({
        batchManifest: afterRetryManifest,
        wprSession: sessionMid,
        currentOffers: unifiedAfterRetry
      });
      expect(wfMid.extraction.isComplete).toBe(true);
      expect(wfMid.wpr.unexportedOffersCount).toBe(2);
      expect(wfMid.extraction.canExportSupplementalWpr).toBe(true);
      expect(wfMid.wor.canEvaluateCandidates).toBe(false);
      expect(wfMid.publication.blockingReasons).toContain('WPR_SUPPLEMENTAL_EXPORT_REQUIRED:2');

      // Step 4: Supplemental WPR export packages ONLY the 2 new page-6 offers into _wpr_b03, leaving _wpr_b01/_b02 intact
      const b01ZipShaBefore = sessionMid.batches[0].inputArchiveSha256;
      const b02ZipShaBefore = sessionMid.batches[1].inputArchiveSha256;
      const supplementalSession = await sharedWprBatchExportService.exportResolutionBatches({
        batchId,
        batchDir: cloneBatchDir,
        batchManifest: afterRetryManifest,
        offers: unifiedAfterRetry,
        databaseContext: preSession.databaseContext,
        catalogSnapshot: combinedSnapshot,
        supplemental: true,
        allowIsolatedTestDb: true,
        pgClient: mockPg as any
      });

      expect(supplementalSession.batches).toHaveLength(3);
      expect(supplementalSession.batches[0].inputArchiveSha256).toBe(b01ZipShaBefore);
      expect(supplementalSession.batches[0].status).toBe(sessionMid.batches[0].status);
      expect(supplementalSession.batches[1].inputArchiveSha256).toBe(b02ZipShaBefore);
      expect(supplementalSession.batches[1].status).toBe(sessionMid.batches[1].status);
      const b03 = supplementalSession.batches[2];
      expect(b03.resBatchId).toMatch(/_wpr_b03$/);
      expect(b03.offerCount).toBe(2);
      expect(b03.status).toBe('exported');

      // Step 5: Import synthetic valid WPR output for _wpr_b03 -> reconcile all 3 -> WOR unlocks!
      const taxonomy = getApprovedTaxonomyData().categories.find((c) => c.parent_category_unique_id !== null)!;
      const b03Offers = JSON.parse(
        fs.readFileSync(path.join(cloneBatchDir, 'wpr-v2/batches', b03.resBatchId, 'offers.json'), 'utf8')
      ) as Array<{
        offer_unique_id: string;
        raw_english_title: string | null;
        raw_arabic_title: string | null;
        sub_items?: Array<{ brand_en?: string | null }>;
      }>;

      const b03OutputJson = JSON.stringify({
        schema_version: 'wifran.product_resolution.output/2.0',
        batch_id: b03.resBatchId,
        taxonomy_version: '1.0',
        input_archive_sha256: b03.inputArchiveSha256,
        taxonomy_sha256: b03.taxonomySha256,
        normalized_offers_sha256: b03.normalizedOffersSha256,
        catalog_sha256: b03.catalogSha256,
        catalog_snapshot_sha256: b03.catalogSnapshotSha256,
        job_status: 'complete',
        new_products: b03Offers.map((o, idx) => ({
          new_ref: `NEW-90000${idx + 1}`,
          name_en: o.raw_english_title || `Phase B Recovery Product ${idx + 1} 500G`,
          name_ar: o.raw_arabic_title || `منتج الاستعادة ${idx + 1} ٥٠٠ جم`,
          brand_en: o.sub_items?.[0]?.brand_en || `BrandB${idx + 1}`,
          brand_ar: `براند ${idx + 1}`,
          variant_en: null,
          variant_ar: null,
          package_form: 'pouch',
          model: null,
          unbranded: false,
          identity_type: 'packaged_product',
          quality: 'supported',
          category: taxonomy.category_unique_id,
          size_value: 500,
          size_unit: 'g',
          pack_count: 1,
          packaging: 'individual',
          sale_unit_type: 'pack',
          attributes: {},
          brand_id: null,
          identity_fingerprints: []
        })),
        offer_matches: b03Offers.map((o, idx) => ({
          id: o.offer_unique_id,
          status: 'mapped',
          scope: 'single',
          coverage: 'complete',
          basis: 'text',
          note: null,
          category: taxonomy.category_unique_id,
          matches: [
            {
              new_ref: `NEW-90000${idx + 1}`,
              category: taxonomy.category_unique_id,
              quality: 'supported',
              sub: null,
              note: null,
              source_correction: null,
              exact_identity_candidate: true
            }
          ]
        })),
        existing_product_categories: [],
        summary: {
          input_offers: 2,
          processed_offers: 2,
          pending_offers: 0,
          mapped_offers: 2,
          non_item_offers: 0,
          unidentified_offers: 0,
          existing_only_offers: 0,
          new_only_offers: 2,
          mixed_offers: 0,
          existing_product_links: 0,
          distinct_existing_products: 0,
          new_product_links: 2,
          new_products: 2,
          supported_new_products: 2,
          provisional_new_products: 0,
          supported_links: 2,
          likely_links: 0,
          partial_scope_offers: 0,
          offers_with_exact_identity_candidate: 2,
          image_inspected_offers: 0,
          source_identity_corrections: 0
        }
      });

      const imp3 = await sharedWprReconciliationService.importResolutionJson({
        batchDir: cloneBatchDir,
        rawJsonText: b03OutputJson,
        fileName: `${b03.resBatchId}_resolution.json`,
        offers: unifiedAfterRetry,
        catalogSnapshot: combinedSnapshot,
        allowIsolatedTestDb: true
      });
      expect(imp3.errors).toEqual([]);
      expect(imp3.outcome).toBe('accepted');

      const reconciledAll = await sharedWprReconciliationService.reconcileSessionBatches({
        batchDir: cloneBatchDir,
        offers: unifiedAfterRetry,
        liveCatalogSnapshot: combinedSnapshot,
        pgClient: mockPg as any,
        allowIsolatedTestDb: true
      });
      expect(reconciledAll.reconciliation.totalReconciledOffers).toBe(1165); // 800 + 363 + 2

      const finalSession = sharedWprBatchExportService.loadSession(cloneBatchDir)!;
      const wfFinal = computeBatchWorkflowState({
        batchManifest: afterRetryManifest,
        wprSession: finalSession,
        currentOffers: unifiedAfterRetry
      });
      expect(wfFinal.wpr.isComplete).toBe(true);
      expect(wfFinal.wpr.unexportedOffersCount).toBe(0);
      expect(wfFinal.wor.canEvaluateCandidates).toBe(true);
    },
    60_000
  );

  it('WPR-010B-R5: authorized resumption and restart reconcile stale failedPageNumbers/failedPages and refresh WPR while preserving prior ZIPs', async () => {
    const tmpBatchesRoot = makeTempDir('wifran-r5-resume-');
    const batchId = 'batch-r5-resume';
    const batchDir = path.join(tmpBatchesRoot, batchId);
    const ws = path.join(batchDir, 'workspaces/leaflet-001');
    for (const p of [1, 2, 3]) {
      await createSamplePagePng(path.join(ws, `pages/page.${p}.png`));
    }
    const pdfPath = path.join(batchDir, 'sources/r5.pdf');
    fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
    fs.writeFileSync(pdfPath, Buffer.from('%PDF-1.4\n%r5\n'));

    const orch = new BatchOrchestrationService(tmpBatchesRoot);
    await orch.saveBatchManifestAtomic({
      schemaVersion: '1.0',
      batchId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: 'created',
      workspaceDir: batchDir,
      executionMode: 'flex',
      extractionPipelineMode: 'hybrid_v3',
      model: 'gemini-3.8-flash',
      renderDpi: 400,
      preflightVerified: true,
      totals: { totalPdfs: 1, completedPdfs: 0, failedPdfs: 0, cancelledPdfs: 0, totalPages: 3, pagesProcessed: 0, totalOffers: 0, totalCostUsd: 0 },
      leaflets: [
        {
          leafletId: 'leaflet-001',
          fileName: 'r5.pdf',
          filePath: pdfPath,
          fileSizeBytes: 16,
          fileFingerprint: 'fp-r5-resume',
          pageCount: 3,
          pagesToProcess: [1, 2, 3],
          pagesProcessed: 0,
          offersCount: 0,
          estimatedCostUsd: 0,
          status: 'queued',
          workspacePath: ws,
          provenance: 'fresh',
          metadata: {
            supermarketId: 'sm-1',
            supermarketName: 'Danube',
            offerStartDate: '2026-12-10',
            offerEndDate: '2026-12-16',
            locationScope: 'national',
            metadataStatus: 'auto_accepted'
          }
        }
      ]
    });

    // Run 1: page 3 fails permanently with auth error -> partial 2/3 pages, failedPageNumbers=[3]
    const providerFailP3: HybridExtractionProvider = {
      providerId: 'mock-r5-fail-p3',
      isOfflineOrMock: true,
      async extractPage(req) {
        if (req.pageNumber === 3) {
          return { ok: false, errorCode: 'HTTP_403', errorMessage: '403 simulated p3 error', durationMs: 5 };
        }
        return {
          ok: true,
          finishReason: 'STOP',
          durationMs: 10,
          usageReported: true,
          usage: { promptTokenCount: 200, candidatesTokenCount: 100, thoughtsTokenCount: 20, totalTokenCount: 320 },
          parsedJson: { page_number: req.pageNumber, offers: [makeSampleRawOffer(1, 40, 40, 420, 420, 12.5)] }
        };
      },
      async extractCardCrop() {
        return { ok: true, durationMs: 5, parsedJson: { offers: [] } };
      }
    };

    const partialManifest = await orch.startBatchExtraction(batchId, {
      hybridV3ExplicitAuthorization: true,
      hybridV3FeatureEnabled: true,
      hybridV3ExplicitLiveAuthorization: false,
      disablePageContextVerification: true,
      skipPdfRenderIfPagesExist: true,
      autoRunCatalogMatching: false,
      maxConcurrentPages: 1,
      hybridV3Provider: providerFailP3
    });
    expect(partialManifest.leaflets[0].failedPageNumbers).toEqual([3]);
    expect(partialManifest.leaflets[0].pagesProcessed).toBe(2);

    // Export initial B01 (2 offers) while extraction was partial
    const mockPg = {
      query: async (sql: string) => {
        if (/to_regclass/i.test(sql)) {
          return { rows: [{ reg: 'public.system_runtime_state' }] };
        }
        if (/system_runtime_state/i.test(sql)) {
          return { rows: [{ reset_generation: 3, catalog_epoch_id: 'epoch-r5', schema_era: 'wpr_007f_normalized_028' }] };
        }
        return { rows: [] };
      }
    };
    const emptySnapshot: WprCatalogSnapshotData = { brands: [], products: [] };
    const preOffers = await orch.getUnifiedBatchOffers(batchId);
    expect(preOffers).toHaveLength(2);
    const s1 = await sharedWprBatchExportService.exportResolutionBatches({
      batchId,
      batchDir,
      batchManifest: partialManifest,
      offers: preOffers,
      databaseContext: 'PRODUCTION_UI',
      catalogSnapshot: emptySnapshot,
      allowOfflineEmptyCatalog: true,
      pgClient: mockPg as any
    }).catch(async () => {
      // Simulate prior exported B01 session before strict completeness gate
      return sharedWprBatchExportService.exportResolutionBatches({
        batchId,
        batchDir,
        batchManifest: {
          ...partialManifest,
          status: 'completed',
          totals: { ...partialManifest.totals, totalPages: 2 },
          leaflets: [
            {
              ...partialManifest.leaflets[0],
              pageCount: 2,
              pagesToProcess: [1, 2],
              status: 'completed',
              extractionStatus: 'completed',
              failedPageNumbers: undefined,
              failedPages: undefined
            }
          ]
        },
        offers: preOffers,
        databaseContext: 'PRODUCTION_UI',
        catalogSnapshot: emptySnapshot,
        pgClient: mockPg as any
      });
    });
    expect(s1.batches).toHaveLength(1);
    const b01Sha = s1.batches[0].inputArchiveSha256;

    // Run 2: Authorized resumption via startBatchExtraction recovers page 3 cleanly
    const providerRecoverP3: HybridExtractionProvider = {
      providerId: 'mock-r5-recover-p3',
      isOfflineOrMock: true,
      async extractPage(req) {
        return {
          ok: true,
          finishReason: 'STOP',
          durationMs: 10,
          usageReported: true,
          usage: { promptTokenCount: 200, candidatesTokenCount: 100, thoughtsTokenCount: 20, totalTokenCount: 320 },
          parsedJson: { page_number: req.pageNumber, offers: [makeSampleRawOffer(1, 40, 40, 420, 420, 14.5)] }
        };
      },
      async extractCardCrop() {
        return { ok: true, durationMs: 5, parsedJson: { offers: [] } };
      }
    };

    const resumedManifest = await orch.startBatchExtraction(batchId, {
      hybridV3ExplicitAuthorization: true,
      hybridV3FeatureEnabled: true,
      hybridV3ExplicitLiveAuthorization: false,
      disablePageContextVerification: true,
      skipPdfRenderIfPagesExist: true,
      autoRunCatalogMatching: false,
      maxConcurrentPages: 1,
      hybridV3Provider: providerRecoverP3
    });
    expect(resumedManifest.status).toBe('completed');
    expect(resumedManifest.leaflets[0].pagesProcessed).toBe(3);
    expect(resumedManifest.leaflets[0].offersCount).toBe(3);
    expect(resumedManifest.leaflets[0].failedPageNumbers).toBeUndefined();
    expect(resumedManifest.leaflets[0].failedPages).toBeUndefined();

    // Inject stale failedPageNumbers=[3] onto persisted manifest to simulate restart reconciliation
    const persisted = JSON.parse(fs.readFileSync(path.join(batchDir, 'batch-manifest.json'), 'utf8'));
    persisted.leaflets[0].failedPageNumbers = [3];
    persisted.leaflets[0].failedPages = [{ pageNumber: 3, error: 'stale', category: 'transient', attempts: 1 }];
    fs.writeFileSync(path.join(batchDir, 'batch-manifest.json'), JSON.stringify(persisted, null, 2), 'utf8');

    const orchRestarted = new BatchOrchestrationService(tmpBatchesRoot);
    const reloaded = (await orchRestarted.loadBatchManifest(batchId))!;
    expect(reloaded.status).toBe('completed');
    expect(reloaded.leaflets[0].failedPageNumbers).toBeUndefined();
    expect(reloaded.leaflets[0].failedPages).toBeUndefined();

    // Refresh WPR with supplemental: false -> automatically appends B02 (1 new offer) without altering B01
    const postOffers = await orchRestarted.getUnifiedBatchOffers(batchId);
    expect(postOffers).toHaveLength(3);
    const refreshed = await sharedWprBatchExportService.exportResolutionBatches({
      batchId,
      batchDir,
      batchManifest: reloaded,
      offers: postOffers,
      databaseContext: 'PRODUCTION_UI',
      catalogSnapshot: emptySnapshot,
      regenerate: false,
      supplemental: false,
      pgClient: mockPg as any
    });
    expect(refreshed.totalExtractedOffers).toBe(3);
    expect(refreshed.totalEligibleOffers).toBe(3);
    expect(refreshed.batches).toHaveLength(2);
    expect(refreshed.batches[0].inputArchiveSha256).toBe(b01Sha);
    expect(refreshed.batches[0].offerCount).toBe(2);
    expect(refreshed.batches[1].offerCount).toBe(1);

    const wfAfter = computeBatchWorkflowState({
      batchManifest: reloaded,
      wprSession: refreshed,
      currentOffers: postOffers
    });
    expect(wfAfter.extraction.isComplete).toBe(true);
    expect(wfAfter.extraction.hasIncompleteExtractionWarning).toBe(false);
    expect(wfAfter.wpr.unexportedOffersCount).toBe(0);
  }, 45_000);
});
