import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GlobalGeminiApiQueue,
  DEFAULT_GEMINI_CONCURRENCY
} from '../../ocr/globalGeminiApiQueue';
import { GeminiCostLedgerService, LEAFLET_AI_CAP_USD } from '../../ocr/geminiCostLedgerService';
import {
  getGeminiClient,
  getGeminiDeveloperClient
} from '../../ocr/geminiClient';
import { B1_MODEL_OPTIONS } from '../../../shared/utils/b1ModelSelection';
import { preflightHybridLiveProvider } from '../../ocr/hybrid/hybridGeminiLiveProvider';
import { resolveOperationalRootDir, assertSafeOperationalWritePath } from '../../config/operationalPaths';
import { sharedBatchOrchestrationService } from '../batchOrchestrationService';
import { sharedGeminiCostLedgerService } from '../../ocr/geminiCostLedgerService';
import { sharedDocumentExtractionHistoryService } from '../../cache/documentExtractionHistoryService';
import { sharedLiveActivityTraceService } from '../../trace/liveActivityTraceService';
import { runHybridV3LeafletExtraction } from '../hybridV3BatchProcessor';
import { BatchOrchestrationService } from '../batchOrchestrationService';
import type { HybridExtractionProvider } from '../../../shared/types/hybridExtractionV3';

const tempDirs: string[] = [];
function makeTempDir(prefix = 'wifran-phasec-'): string {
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

function makeSampleRawOffer(idx: number, pageNum: number, promoPrice = 11.5) {
  return {
    offer_number: idx,
    english_title: `Phase C Concurrent Product p${pageNum}-${idx} 500G`,
    arabic_title: `منتج متزامن ص${pageNum}-${idx} ٥٠٠ جم`,
    brand: `BrandC${idx}`,
    promo_price: promoPrice,
    original_price: promoPrice + 4,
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
        brand_en: `BrandC${idx}`,
        brand_ar: `براند ${idx}`,
        product_name_en: `Phase C Concurrent Product p${pageNum}-${idx}`,
        product_name_ar: `منتج متزامن ص${pageNum}-${idx}`,
        each_size_value: 500,
        each_size_unit: 'g',
        manufacturer_pack_count: 1,
        independent_promo_price: null,
        independent_original_price: null
      }
    ],
    components: {
      offer_card_box: [40, 40, 420, 420],
      product_graphic_box: [60, 60, 380, 380],
      promo_price_box: [360, 320, 410, 410],
      title_text_box: [350, 50, 400, 315],
      unit_and_size_badge_box: [60, 340, 110, 405]
    }
  };
}

describe('Phase C — Adaptive Concurrency, Atomic Budgets, FO-04 Vertex-Only & FO-07 Crops', () => {
  it('FO-01: GlobalGeminiApiQueue defaults to sequential=1, executes up to configured concurrency=5 in parallel, backs down on 429/503/504, and recovers smoothly', async () => {
    expect(DEFAULT_GEMINI_CONCURRENCY).toBe(1);
    const seqQueue = new GlobalGeminiApiQueue();
    expect(seqQueue.getConcurrencyConfig().maxConcurrency).toBe(1);

    const adaptiveQueue = new GlobalGeminiApiQueue({ maxConcurrency: 5, throttleCooldownMs: 0 });
    expect(adaptiveQueue.getConcurrencyConfig()).toEqual({ maxConcurrency: 5, effectiveConcurrency: 5 });

    let currentlyActive = 0;
    let maxObservedActive = 0;
    await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        adaptiveQueue.enqueue(`task-${idx}`, async () => {
          currentlyActive++;
          maxObservedActive = Math.max(maxObservedActive, currentlyActive);
          await new Promise((r) => setTimeout(r, 25));
          currentlyActive--;
          return idx;
        })
      )
    );
    expect(maxObservedActive).toBe(5);
    expect(adaptiveQueue.getTelemetry().totalExecutedCalls).toBe(8);

    // Simulate transient 429 throttle -> effectiveConcurrency halves 5 -> 2
    await expect(
      adaptiveQueue.enqueue('throttle-1', async () => {
        throw new Error('429 RESOURCE_EXHAUSTED quota spike');
      })
    ).rejects.toThrow(/429/);
    expect(adaptiveQueue.getConcurrencyConfig().effectiveConcurrency).toBe(2);
    expect(adaptiveQueue.getTelemetry().backdownEventsCount).toBe(1);

    // Sustained clean successes gradually recover effectiveConcurrency upward (2 -> 3)
    for (let i = 0; i < 4; i++) {
      await adaptiveQueue.enqueue(`clean-${i}`, async () => 'ok');
    }
    expect(adaptiveQueue.getConcurrencyConfig().effectiveConcurrency).toBe(3);
  });

  it('FO-01/02/07: completes out-of-order concurrent pages deterministically without duplicate dispatch, preserves resume state, and writes zero product_thumb_crop.webp files', async () => {
    const root = makeTempDir('wifran-phasec-pages-');
    const ws = path.join(root, 'leaflet-001');
    for (const p of [1, 2, 3, 4]) {
      await createSamplePagePng(path.join(ws, `pages/page.${p}.png`));
    }

    const dispatchedCounts = new Map<number, number>();
    let inFlight = 0;
    let peakInFlight = 0;
    let failPage3Once = true;

    // Out-of-order delays: p4 fastest, p1 slowest -> guarantees deterministic sorting on persist
    const provider: HybridExtractionProvider = {
      providerId: 'mock-concurrent-pages',
      isOfflineOrMock: true,
      async extractPage(req) {
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        dispatchedCounts.set(req.pageNumber, (dispatchedCounts.get(req.pageNumber) || 0) + 1);
        const delayMs = req.pageNumber === 1 ? 70 : req.pageNumber === 2 ? 40 : req.pageNumber === 3 ? 25 : 10;
        await new Promise((r) => setTimeout(r, delayMs));
        inFlight--;

        if (req.pageNumber === 3 && failPage3Once) {
          failPage3Once = false;
          return {
            ok: false,
            errorCode: 'HTTP_503',
            errorMessage: '503 CAPACITY_UNAVAILABLE brief blip',
            durationMs: delayMs
          };
        }

        return {
          ok: true,
          finishReason: 'STOP',
          durationMs: delayMs,
          usageReported: true,
          usage: { promptTokenCount: 800, candidatesTokenCount: 300, thoughtsTokenCount: 100, totalTokenCount: 1200 },
          parsedJson: { page_number: req.pageNumber, offers: [makeSampleRawOffer(1, req.pageNumber)] }
        };
      },
      async extractCardCrop() {
        return { ok: true, durationMs: 5, parsedJson: { offers: [] } };
      }
    };

    const res = await runHybridV3LeafletExtraction({
      batchId: 'batch-phasec-conc',
      leafletId: 'leaflet-001',
      fileName: 'conc.pdf',
      filePath: path.join(root, 'conc.pdf'),
      workspacePath: ws,
      pageCount: 4,
      pagesToProcess: [1, 2, 3, 4],
      maxConcurrentPages: 4,
      metadata: {
        supermarketId: 'sup-c',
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
      retryBackoffBaseMs: 0,
      sleepFn: async () => {}
    });

    expect(res.ok).toBe(true);
    expect(peakInFlight).toBeGreaterThanOrEqual(3);
    expect(res.completedPageNumbers).toEqual([1, 2, 3, 4]);
    expect(res.offersCount).toBe(4);
    expect(dispatchedCounts.get(1)).toBe(1);
    expect(dispatchedCounts.get(2)).toBe(1);
    expect(dispatchedCounts.get(3)).toBe(2); // 1 initial fail + 1 immediate retry
    expect(dispatchedCounts.get(4)).toBe(1);

    // Draft offers ordered deterministically by page 1..4
    const draft = JSON.parse(fs.readFileSync(path.join(ws, 'staged-draft.json'), 'utf8'));
    expect(draft.items.map((it: any) => it.pageNumber)).toEqual([1, 2, 3, 4]);

    // FO-07: ZERO product_thumb_crop.webp created, offer_card_crop.webp preserved
    const allFiles: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) walk(full);
        else allFiles.push(full);
      }
    };
    walk(path.join(ws, 'crops'));
    expect(allFiles.some((f) => f.includes('product_thumb_crop'))).toBe(false);
    expect(allFiles.filter((f) => f.includes('offer_card_crop.webp')).length).toBe(4);

    // Resume on already completed workspace reuses all 4 pages with ZERO provider calls
    const beforeCalls = dispatchedCounts.get(1)! + dispatchedCounts.get(2)! + dispatchedCounts.get(3)! + dispatchedCounts.get(4)!;
    const resResume = await runHybridV3LeafletExtraction({
      batchId: 'batch-phasec-conc',
      leafletId: 'leaflet-001',
      fileName: 'conc.pdf',
      filePath: path.join(root, 'conc.pdf'),
      workspacePath: ws,
      pageCount: 4,
      pagesToProcess: [1, 2, 3, 4],
      maxConcurrentPages: 4,
      metadata: {
        supermarketId: 'sup-c',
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
      provider
    });
    expect(resResume.reusedPageNumbers).toEqual([1, 2, 3, 4]);
    const afterCalls = dispatchedCounts.get(1)! + dispatchedCounts.get(2)! + dispatchedCounts.get(3)! + dispatchedCounts.get(4)!;
    expect(afterCalls).toBe(beforeCalls);
  });

  it('C3 (per-leaflet budget integrity): enforces synchronous atomic reservation against LEAFLET_AI_CAP_USD across concurrent bursts and isolates leaflets independently', () => {
    const batchesRoot = makeTempDir('wifran-ledger-');
    const batchDir = path.join(batchesRoot, 'batch-budget');
    fs.mkdirSync(batchDir, { recursive: true });
    fs.writeFileSync(
      path.join(batchDir, 'batch-manifest.json'),
      JSON.stringify({
        schemaVersion: '1.0',
        batchId: 'batch-budget',
        leaflets: [
          { leafletId: 'leaflet-A', fileName: 'a.pdf', fileFingerprint: 'fp-a', documentId: 'doc_a' },
          { leafletId: 'leaflet-B', fileName: 'b.pdf', fileFingerprint: 'fp-b', documentId: 'doc_b' }
        ]
      })
    );

    const ledgerSvc = new GeminiCostLedgerService(batchesRoot);
    const reservations: string[] = [];
    let blockedCount = 0;
    const perStepUsd = 0.25;
    const expectedAllowed = Math.floor((LEAFLET_AI_CAP_USD + 1e-9) / perStepUsd);
    const totalAttempts = expectedAllowed + 2;

    // Dispatch concurrent $0.25 reservations exceeding LEAFLET_AI_CAP_USD -> expectedAllowed allowed, 2 blocked
    for (let i = 1; i <= totalAttempts; i++) {
      const r = ledgerSvc.reserveLeafletBudget({
        batchId: 'batch-budget',
        leafletId: 'leaflet-A',
        documentId: 'doc_a',
        fileFingerprint: 'fp-a',
        estimatedCostUsd: perStepUsd,
        operationName: `b1_primary:p${i}`,
        pageNumber: i,
        isPrimaryB1: true
      });
      if (r.allowed && r.reservationId) {
        reservations.push(r.reservationId);
      } else {
        expect(r.blockedBy).toBe('leaflet_cap');
        expect(r.reason).toContain('LEAFLET_AI_CAP_EXCEEDED');
        blockedCount++;
      }
    }

    expect(reservations).toHaveLength(expectedAllowed);
    expect(blockedCount).toBe(2);

    const statusA = ledgerSvc.getLeafletBudgetStatus({
      batchId: 'batch-budget',
      leafletId: 'leaflet-A',
      documentId: 'doc_a',
      fileFingerprint: 'fp-a'
    });
    expect(statusA.capUsd).toBe(LEAFLET_AI_CAP_USD);
    expect(statusA.reservedUsd).toBeCloseTo(expectedAllowed * perStepUsd, 6);
    expect(statusA.remainingUsd).toBeCloseTo(LEAFLET_AI_CAP_USD - expectedAllowed * perStepUsd, 6);
    expect(statusA.exhausted).toBe(statusA.remainingUsd <= 0);

    // Leaflet B remains completely unaffected with full LEAFLET_AI_CAP_USD budget available!
    const statusB = ledgerSvc.getLeafletBudgetStatus({
      batchId: 'batch-budget',
      leafletId: 'leaflet-B',
      documentId: 'doc_b',
      fileFingerprint: 'fp-b'
    });
    expect(statusB.remainingUsd).toBeCloseTo(LEAFLET_AI_CAP_USD, 6);
    expect(statusB.exhausted).toBe(false);

    // Releasing one reservation updates releasedReservationsUsd and restores capacity cleanly
    ledgerSvc.releaseAuxiliaryReservation('batch-budget', reservations[0]);
    const statusAAfterRelease = ledgerSvc.getLeafletBudgetStatus({
      batchId: 'batch-budget',
      leafletId: 'leaflet-A',
      documentId: 'doc_a',
      fileFingerprint: 'fp-a'
    });
    expect(statusAAfterRelease.releasedReservationsUsd).toBeCloseTo(perStepUsd, 6);
    expect(statusAAfterRelease.remainingUsd).toBeCloseTo(
      LEAFLET_AI_CAP_USD - (expectedAllowed - 1) * perStepUsd,
      6
    );
  });

  it('C1 parallel cross-leaflet: BatchOrchestrationService runs multiple leaflets concurrently via bounded pool cleanly', async () => {
    const batchesRoot = makeTempDir('wifran-multi-lf-');
    const batchId = 'batch-multi-lf';
    const batchDir = path.join(batchesRoot, batchId);
    const pdfA = path.join(batchDir, 'sources/a.pdf');
    const pdfB = path.join(batchDir, 'sources/b.pdf');
    fs.mkdirSync(path.dirname(pdfA), { recursive: true });
    fs.writeFileSync(pdfA, Buffer.from('%PDF-1.4\n%A\n'));
    fs.writeFileSync(pdfB, Buffer.from('%PDF-1.4\n%B\n'));

    const wsA = path.join(batchDir, 'workspaces/leaflet-001');
    const wsB = path.join(batchDir, 'workspaces/leaflet-002');
    await createSamplePagePng(path.join(wsA, 'pages/page.1.png'));
    await createSamplePagePng(path.join(wsB, 'pages/page.1.png'));

    const manifest = {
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
      totals: { totalPdfs: 2, completedPdfs: 0, failedPdfs: 0, totalPages: 2, pagesProcessed: 0, totalOffers: 0, totalCostUsd: 0 },
      leaflets: [
        {
          leafletId: 'leaflet-001',
          fileName: 'a.pdf',
          filePath: pdfA,
          fileSizeBytes: 16,
          fileFingerprint: 'fp-a-conc',
          pageCount: 1,
          pagesToProcess: [1],
          pagesProcessed: 0,
          offersCount: 0,
          estimatedCostUsd: 0,
          status: 'queued',
          workspacePath: wsA,
          provenance: 'fresh',
          metadata: { supermarketId: 'sup-a', offerStartDate: '2026-12-10', offerEndDate: '2026-12-16', locationScope: 'national', metadataStatus: 'auto_accepted' }
        },
        {
          leafletId: 'leaflet-002',
          fileName: 'b.pdf',
          filePath: pdfB,
          fileSizeBytes: 16,
          fileFingerprint: 'fp-b-conc',
          pageCount: 1,
          pagesToProcess: [1],
          pagesProcessed: 0,
          offersCount: 0,
          estimatedCostUsd: 0,
          status: 'queued',
          workspacePath: wsB,
          provenance: 'fresh',
          metadata: { supermarketId: 'sup-b', offerStartDate: '2026-12-10', offerEndDate: '2026-12-16', locationScope: 'national', metadataStatus: 'auto_accepted' }
        }
      ]
    };
    fs.writeFileSync(path.join(batchDir, 'batch-manifest.json'), JSON.stringify(manifest, null, 2));

    let activeLeafletsCount = 0;
    let maxConcurrentLeafletsObserved = 0;
    const provider: HybridExtractionProvider = {
      providerId: 'mock-multi-leaflet',
      isOfflineOrMock: true,
      async extractPage(_req) {
        activeLeafletsCount++;
        maxConcurrentLeafletsObserved = Math.max(maxConcurrentLeafletsObserved, activeLeafletsCount);
        await new Promise((r) => setTimeout(r, 35));
        activeLeafletsCount--;
        return {
          ok: true,
          finishReason: 'STOP',
          durationMs: 35,
          usageReported: true,
          usage: { promptTokenCount: 500, candidatesTokenCount: 200, thoughtsTokenCount: 50, totalTokenCount: 750 },
          parsedJson: { page_number: 1, offers: [makeSampleRawOffer(1, 1, 9.95)] }
        };
      },
      async extractCardCrop() {
        return { ok: true, durationMs: 5, parsedJson: { offers: [] } };
      }
    };

    const svc = new BatchOrchestrationService(batchesRoot);
    const doneManifest = await svc.startBatchExtraction(batchId, {
      hybridV3ExplicitAuthorization: true,
      hybridV3FeatureEnabled: true,
      hybridV3ExplicitLiveAuthorization: false,
      disablePageContextVerification: true,
      skipPdfRenderIfPagesExist: true,
      autoRunCatalogMatching: false,
      maxConcurrentLeaflets: 2,
      maxConcurrentPages: 3,
      hybridV3Provider: provider
    });

    expect(maxConcurrentLeafletsObserved).toBe(2);
    expect(doneManifest.status).toBe('completed');
    expect(doneManifest.totals.completedPdfs).toBe(2);
    expect(doneManifest.totals.totalOffers).toBe(2);
  });

  it('FO-04 (Vertex AI-only): retires Gemini Developer API clients, fallback providers, and preflight acceptance', () => {
    for (const cfg of Object.values(B1_MODEL_OPTIONS)) {
      expect(cfg.provider).toBe('vertex_ai');
      expect(cfg.fallbackProvider).toBeUndefined();
      expect(cfg.description.toLowerCase()).not.toContain('developer api');
    }

    expect(() => getGeminiDeveloperClient('AIzaSyFakeTestKey')).toThrow(/DEVELOPER_API_RETIRED/);
    expect(() => getGeminiClient('gemini_developer')).toThrow(/DEVELOPER_API_RETIRED/);

    const origCreds = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    const origProj = process.env.GCP_PROJECT_ID;
    try {
      delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
      delete process.env.GCP_PROJECT_ID;
      const pf = preflightHybridLiveProvider({
        executionContext: 'isolated_hybrid_workflow',
        featureEnabled: true,
        explicitLiveAuthorization: true,
        model: 'gemini-3.8-flash'
      });
      expect(pf.ok).toBe(false);
      expect(pf.reason).toContain('VERTEX_AI_NOT_CONFIGURED');
    } finally {
      if (origCreds !== undefined) process.env.GOOGLE_APPLICATION_CREDENTIALS = origCreds;
      else delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
      if (origProj !== undefined) process.env.GCP_PROJECT_ID = origProj;
      else delete process.env.GCP_PROJECT_ID;
    }
  });

  it('FO-01/C3 (concurrency-10 budget saturation deferral): defers transient LEAFLET_AI_CAP_EXCEEDED while other pages are in flight and completes all pages in recovery', async () => {
    const root = makeTempDir('wifran-conc10-budget-');
    const ws = path.join(root, 'leaflet-conc10');
    const pages = Array.from({ length: 12 }, (_, idx) => idx + 1);
    for (const p of pages) {
      await createSamplePagePng(path.join(ws, `pages/page.${p}.png`));
    }

    const attemptsByPage = new Map<number, number>();
    let inFlight = 0;
    let peakInFlight = 0;
    const deferredTriggeredPages = new Set<number>();

    const provider: HybridExtractionProvider = {
      providerId: 'mock-conc10-budget',
      isOfflineOrMock: true,
      async extractPage(req) {
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        const attempt = (attemptsByPage.get(req.pageNumber) || 0) + 1;
        attemptsByPage.set(req.pageNumber, attempt);

        // Hold wave-1 pages long enough for activePageClaims.size > 1 when pages 9 & 10 hit transient cap saturation
        await new Promise((r) => setTimeout(r, req.pageNumber <= 8 ? 60 : 15));
        const activeNow = inFlight;
        inFlight--;

        if ((req.pageNumber === 9 || req.pageNumber === 10) && attempt === 1) {
          expect(activeNow).toBeGreaterThan(1);
          deferredTriggeredPages.add(req.pageNumber);
          return {
            ok: false,
            errorCode: 'LEAFLET_AI_CAP_EXCEEDED',
            errorMessage: 'LEAFLET_AI_CAP_EXCEEDED: Per-leaflet cap reserved by concurrent in-flight pages',
            durationMs: 15
          };
        }

        return {
          ok: true,
          finishReason: 'STOP',
          durationMs: 20,
          usageReported: true,
          usage: { promptTokenCount: 400, candidatesTokenCount: 150, thoughtsTokenCount: 30, totalTokenCount: 580 },
          parsedJson: { page_number: req.pageNumber, offers: [makeSampleRawOffer(1, req.pageNumber, 14.95)] }
        };
      },
      async extractCardCrop() {
        return { ok: true, durationMs: 5, parsedJson: { offers: [] } };
      }
    };

    const res = await runHybridV3LeafletExtraction({
      batchId: 'batch-conc10-budget',
      leafletId: 'leaflet-conc10',
      fileName: 'conc10.pdf',
      filePath: path.join(ws, 'conc10.pdf'),
      fileFingerprint: 'fp-conc10-budget',
      workspacePath: ws,
      pageCount: 12,
      pagesToProcess: pages,
      maxConcurrentPages: 10,
      maxImmediateRetries: 0,
      maxDeferredRecoveryRounds: 2,
      metadata: {
        supermarketId: 'sup-c',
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
      provider
    });

    expect(res.ok).toBe(true);
    expect(peakInFlight).toBe(10);
    expect(Array.from(deferredTriggeredPages).sort((a, b) => a - b)).toEqual([9, 10]);
    expect(res.pagesProcessed).toBe(12);
    expect(res.completedPageNumbers).toEqual(pages);
    expect(res.offersCount).toBe(12);
    expect(attemptsByPage.get(9)).toBe(2);
    expect(attemptsByPage.get(10)).toBe(2);
    expect(attemptsByPage.get(11)).toBe(1);
    expect(attemptsByPage.get(12)).toBe(1);
  });

  it('WPR-010B-R3 test isolation: operational singletons never target live Extracts/ under Vitest or WIFRAN_ISOLATED_TEST_ROOT', () => {
    const liveExtracts = path.resolve(process.cwd(), 'Extracts');
    const liveBatches = path.resolve(process.cwd(), 'Extracts', 'batches');

    expect(path.resolve(resolveOperationalRootDir('extracts'))).not.toBe(liveExtracts);
    expect(path.resolve(resolveOperationalRootDir('batches'))).not.toBe(liveBatches);
    expect(path.resolve(sharedBatchOrchestrationService.getBatchesBaseDir())).not.toBe(liveBatches);
    expect(path.resolve(sharedGeminiCostLedgerService.resolveLedgerPath('isolation-probe'))).not.toContain(liveBatches);
    expect(path.resolve(sharedDocumentExtractionHistoryService.getIndexFilePath())).not.toContain(liveExtracts);
    expect(path.resolve(sharedLiveActivityTraceService.getBatchesBaseDir())).not.toBe(liveBatches);

    const prevRoot = process.env.WIFRAN_ISOLATED_TEST_ROOT;
    const customRoot = makeTempDir('wifran-custom-iso-');
    try {
      process.env.WIFRAN_ISOLATED_TEST_ROOT = customRoot;
      expect(path.resolve(resolveOperationalRootDir('batches'))).toBe(path.resolve(path.join(customRoot, 'batches')));
      expect(path.resolve(resolveOperationalRootDir('extracts'))).toBe(path.resolve(path.join(customRoot, 'extracts')));
      expect(() =>
        assertSafeOperationalWritePath(path.join(liveExtracts, 'noori-supermarket-229798534-jeddah'), 'test-probe')
      ).toThrow(/UNSAFE_TEST_WRITE_TO_LIVE_EXTRACTS/);
      expect(() => new GeminiCostLedgerService(liveBatches)).toThrow(/UNSAFE_TEST_WRITE_TO_LIVE_EXTRACTS/);
      expect(() => new BatchOrchestrationService(liveBatches)).toThrow(/UNSAFE_TEST_WRITE_TO_LIVE_EXTRACTS/);
    } finally {
      if (prevRoot === undefined) delete process.env.WIFRAN_ISOLATED_TEST_ROOT;
      else process.env.WIFRAN_ISOLATED_TEST_ROOT = prevRoot;
    }
  });
});
