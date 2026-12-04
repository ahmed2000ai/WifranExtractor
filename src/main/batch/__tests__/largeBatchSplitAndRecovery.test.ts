import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { BatchOrchestrationService } from '../batchOrchestrationService';
import { DocumentExtractionHistoryService } from '../../cache/documentExtractionHistoryService';
import { GeminiCostLedgerService, buildLedgerEntryFromProviderCall } from '../../ocr/geminiCostLedgerService';
import { deterministicOfferRepair } from '../../ocr/exceptionRecoveryService';
import { runHybridV3LeafletExtraction } from '../hybridV3BatchProcessor';
import { summarizeBatchReviewTriage } from '../../../shared/utils/reviewTriageClassifier';
import { BatchManifest } from '../../../shared/types/batchExtraction';

const PARENT_BATCH_ID = 'batch-2026-12-02T12-24-01-bf62cb';
const CHILD_BATCH_ID = 'batch-2026-12-02T14-42-33-39e8b1';
const REPO_BATCHES_DIR = path.join(process.cwd(), 'Extracts', 'batches');
const REPO_PARENT_DIR = path.join(REPO_BATCHES_DIR, PARENT_BATCH_ID);
const REPO_CHILD_DIR = path.join(REPO_BATCHES_DIR, CHILD_BATCH_ID);

function copyJsonAndRewritePaths(srcDir: string, dstDir: string, oldPrefix: string, newPrefix: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const sPath = path.join(srcDir, entry.name);
    const dPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      // Skip giant rendered PNGs/PDFs unless JSON/small metadata is inside; symlink or skip pages/original.pdf
      if (entry.name === 'pages') {
        fs.mkdirSync(dPath, { recursive: true });
        continue;
      }
      copyJsonAndRewritePaths(sPath, dPath, oldPrefix, newPrefix);
    } else if (entry.name.endsWith('.json') || entry.name.endsWith('.jsonl')) {
      const raw = fs.readFileSync(sPath, 'utf8');
      const escapedOld = oldPrefix.replace(/\\/g, '\\\\');
      const escapedNew = newPrefix.replace(/\\/g, '\\\\');
      const rewritten = raw.split(escapedOld).join(escapedNew).split(oldPrefix).join(newPrefix);
      fs.writeFileSync(dPath, rewritten, 'utf8');
    } else if (entry.name !== 'original.pdf' && !entry.name.includes('.tmp.')) {
      // Copy lightweight files (skip massive PDFs)
      const st = fs.statSync(sPath);
      if (st.size < 2 * 1024 * 1024) {
        fs.copyFileSync(sPath, dPath);
      }
    }
  }
}

describe('WIFRAN — Large Batch Partial Extraction, Split & Recovery Hotfix', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wifran-large-split-recov-'));
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore Windows locks
    }
  });

  function setupProtectedBatchCopies(): {
    batchesDir: string;
    parentDir: string;
    childDir: string;
    orchestrator: BatchOrchestrationService;
    historySvc: DocumentExtractionHistoryService;
    ledgerSvc: GeminiCostLedgerService;
  } {
    const batchesDir = path.join(tmpRoot, 'Extracts', 'batches');
    const parentDir = path.join(batchesDir, PARENT_BATCH_ID);
    const childDir = path.join(batchesDir, CHILD_BATCH_ID);

    copyJsonAndRewritePaths(REPO_PARENT_DIR, parentDir, REPO_PARENT_DIR, parentDir);
    copyJsonAndRewritePaths(REPO_CHILD_DIR, childDir, REPO_PARENT_DIR, parentDir);
    // Also rewrite child batch dir references if any
    const cmPath = path.join(childDir, 'batch-manifest.json');
    const cmRaw = fs.readFileSync(cmPath, 'utf8').split(REPO_CHILD_DIR.replace(/\\/g, '\\\\')).join(childDir.replace(/\\/g, '\\\\'));
    fs.writeFileSync(cmPath, cmRaw, 'utf8');

    const historySvc = new DocumentExtractionHistoryService({
      baseDir: path.join(tmpRoot, 'Extracts'),
      indexFilePath: path.join(tmpRoot, 'Extracts', '.wifran-document-history.json')
    });
    const ledgerSvc = new GeminiCostLedgerService(batchesDir);
    const orchestrator = new BatchOrchestrationService(batchesDir);
    return { batchesDir, parentDir, childDir, orchestrator, historySvc, ledgerSvc };
  }

  it('A. Diagnoses 695 Needs Review cause, repairs stale blockingErrors, supports partial Carrefour & Othaim triage without classifying pending matching as Needs Review', async () => {
    if (!fs.existsSync(REPO_PARENT_DIR) || !fs.existsSync(REPO_CHILD_DIR)) return;
    const { parentDir, childDir, orchestrator } = setupProtectedBatchCopies();

    // 1. Verify exact saved draft counts: 735 pre-recovery (686 Ready, 49 Pending, 15 Ready w/ stale blockingErrors)
    const othaimDraftPath = path.join(
      parentDir,
      'workspaces',
      'leaflet-001_othaim-markets-72810911-jeddah',
      'staged-draft.json'
    );
    const othaimDraft = JSON.parse(fs.readFileSync(othaimDraftPath, 'utf8'));
    const preRecovery735 = othaimDraft.items.filter((it: any) => ![48, 49, 52].includes(it.pageNumber));
    expect(preRecovery735).toHaveLength(735);
    expect(preRecovery735.filter((i: any) => i.status === 'ready')).toHaveLength(686);
    expect(preRecovery735.filter((i: any) => i.status === 'pending')).toHaveLength(49);
    const readyWithStaleBlocking = preRecovery735.filter(
      (i: any) => i.status === 'ready' && Array.isArray(i.blockingErrors) && i.blockingErrors.length > 0
    );
    expect(readyWithStaleBlocking).toHaveLength(15);

    // Deterministic repair now strips stale blockingErrors on repaired items
    const sampleRepaired = deterministicOfferRepair(readyWithStaleBlocking[0]);
    expect(sampleRepaired.repairedOffer.blockingErrors).not.toContain('V3_PARENT_OFFER_QUARANTINED');

    // 2. Load unified offers via protected child batch (all 776 Othaim offers preserved) & parent (168 Carrefour offers, zero Othaim)
    const childOffers = await orchestrator.getUnifiedBatchOffers(CHILD_BATCH_ID);
    expect(childOffers).toHaveLength(776);

    // Verify metadata recomputation cleared obsolete metadata quarantine reasons
    for (const o of childOffers) {
      expect(o.quarantineReasons).not.toContain('MISSING_SUPERMARKET_PROVENANCE');
      expect(o.quarantineReasons).not.toContain('MISSING_CRITICAL_OFFER_DATES');
      expect(o.quarantineReasons).not.toContain('INVALID_LOCATION_SCOPE');
      expect(o.blockingErrors).not.toContain('MISSING_SUPERMARKET_PROVENANCE');
    }

    // Check triage on the 735 subset BEFORE matching (`manifest: null`): valid offers must NOT all dump into Needs Review
    const offers735 = childOffers.filter((o) => ![48, 49, 52].includes(o.sourcePage));
    const triage735NoMatching = summarizeBatchReviewTriage({
      offers: offers735,
      manifest: null,
      targetDatabaseContext: 'PRODUCTION_UI'
    });
    console.log('triage735NoMatching:', {
      total: triage735NoMatching.total,
      readyCount: triage735NoMatching.readyCount,
      needsReviewCount: triage735NoMatching.needsReviewCount,
      blockedCount: triage735NoMatching.blockedCount,
      deferredCount: triage735NoMatching.deferredCount
    });
    expect(triage735NoMatching.total).toBe(735);
    // Old rule forced all 596 valid offers + 99 genuine Needs Review = 695 Needs Review.
    // New rule keeps 596 commercially valid offers out of Needs Review while preserving all exceptions:
    expect(triage735NoMatching.readyCount).toBe(596);
    expect(triage735NoMatching.needsReviewCount).toBe(99);
    expect(triage735NoMatching.blockedCount).toBe(39);
    expect(triage735NoMatching.deferredCount).toBe(1);

    // Check triage on all 776 Othaim offers with saved 735-proposal deterministic manifest vs null
    const savedMatchingManifest = JSON.parse(
      fs.readFileSync(path.join(childDir, 'catalog-matching', 'matching-proposals.json'), 'utf8')
    );
    const triage776NoMatching = summarizeBatchReviewTriage({
      offers: childOffers,
      manifest: null,
      targetDatabaseContext: 'PRODUCTION_UI'
    });
    const triage776WithSavedMatching = summarizeBatchReviewTriage({
      offers: childOffers,
      manifest: savedMatchingManifest,
      targetDatabaseContext: 'PRODUCTION_UI'
    });
    console.log('triage776NoMatching:', {
      total: triage776NoMatching.total,
      readyCount: triage776NoMatching.readyCount,
      needsReviewCount: triage776NoMatching.needsReviewCount,
      blockedCount: triage776NoMatching.blockedCount,
      deferredCount: triage776NoMatching.deferredCount
    });
    console.log('triage776WithSavedMatching:', {
      total: triage776WithSavedMatching.total,
      readyCount: triage776WithSavedMatching.readyCount,
      needsReviewCount: triage776WithSavedMatching.needsReviewCount,
      blockedCount: triage776WithSavedMatching.blockedCount,
      deferredCount: triage776WithSavedMatching.deferredCount
    });
    expect(triage776WithSavedMatching.total).toBe(776);
    expect(triage776WithSavedMatching.readyCount + triage776WithSavedMatching.needsReviewCount + triage776WithSavedMatching.blockedCount + triage776WithSavedMatching.deferredCount).toBe(776);
    expect(triage776WithSavedMatching.blockedCount).toBeGreaterThanOrEqual(38); // Genuine exceptions preserved

    // 3. Partial extraction continuation: Carrefour (14/68 pages, 168 offers) loads & triages cleanly via parent without requiring page 15..68!
    const parentOffers = await orchestrator.getUnifiedBatchOffers(PARENT_BATCH_ID);
    expect(parentOffers).toHaveLength(168); // Only Carrefour; transferred Othaim excluded!
    expect(parentOffers.every((o) => o.leafletId === 'leaflet-002')).toBe(true);
    const carrefourTriage = summarizeBatchReviewTriage({
      offers: parentOffers,
      manifest: null,
      targetDatabaseContext: 'PRODUCTION_UI'
    });
    console.log('carrefourTriage:', {
      total: carrefourTriage.total,
      readyCount: carrefourTriage.readyCount,
      needsReviewCount: carrefourTriage.needsReviewCount,
      blockedCount: carrefourTriage.blockedCount,
      deferredCount: carrefourTriage.deferredCount
    });
    expect(carrefourTriage.total).toBe(168);
    expect(carrefourTriage.readyCount).toBe(0);
    expect(carrefourTriage.needsReviewCount + carrefourTriage.blockedCount + carrefourTriage.deferredCount).toBe(168);
    expect(carrefourTriage.needsReviewCount).toBe(163);
    expect(carrefourTriage.blockedCount).toBe(5);
  }, 20000);

  it('B. Reuses all 57 completed Othaim pages including valid 0-offer pages (7, 9, 11, 27, 41, 57) at $0 cost and leaves only [48, 49, 52] payable', async () => {
    if (!fs.existsSync(REPO_PARENT_DIR)) return;
    const { parentDir, childDir, historySvc } = setupProtectedBatchCopies();
    const wsOthaim = path.join(parentDir, 'workspaces', 'leaflet-001_othaim-markets-72810911-jeddah');

    // Simulate pre-retry 57/60 state: remove p48, 49, 52 from completedPages & remove p48/49/52 items from draft
    // Also mark zero-offer pages 7, 9, 11, 27, 41, 57 with empty totalSourceCards/reconciledCards in v3 results (real disk state already has them!)
    const progPath = path.join(wsOthaim, 'hybrid_v3_checkpoints', 'leaflet_v3_progress.json');
    const prog = JSON.parse(fs.readFileSync(progPath, 'utf8'));
    prog.completedPages = prog.completedPages.filter((p: number) => ![48, 49, 52].includes(p));
    expect(prog.completedPages).toHaveLength(57);
    fs.writeFileSync(progPath, JSON.stringify(prog, null, 2));

    for (const p of [48, 49, 52]) {
      const resPath = path.join(wsOthaim, 'hybrid_v3_results', `page_${p}.v3.json`);
      if (fs.existsSync(resPath)) fs.unlinkSync(resPath);
      const cpPath = path.join(wsOthaim, 'hybrid_v3_checkpoints', `page_${p}.checkpoint.json`);
      if (fs.existsSync(cpPath)) fs.unlinkSync(cpPath);
    }

    const draftPath = path.join(wsOthaim, 'staged-draft.json');
    const draft = JSON.parse(fs.readFileSync(draftPath, 'utf8'));
    draft.items = draft.items.filter((it: any) => ![48, 49, 52].includes(it.pageNumber));
    expect(draft.items).toHaveLength(735);
    fs.writeFileSync(draftPath, JSON.stringify(draft, null, 2));

    // Read fingerprint from child manifest
    const childManifest = JSON.parse(fs.readFileSync(path.join(childDir, 'batch-manifest.json'), 'utf8')) as BatchManifest;
    const othaimLeaflet = childManifest.leaflets[0];

    // 1. Backfill + duplicate preflight inspection must identify all 57 Othaim pages + 14 Carrefour pages = 71 total
    const backfillRes = historySvc.backfillHistoricalExtractions();
    expect(backfillRes.indexedPagesCount).toBe(71);

    const dupInspection = historySvc.getReusablePagesForDocument({
      fileFingerprint: othaimLeaflet.fileFingerprint,
      fileName: othaimLeaflet.fileName,
      targetPages: Array.from({ length: 60 }, (_, idx) => idx + 1)
    });
    const reusablePages = Object.keys(dupInspection.reusableByPage).map(Number).sort((a, b) => a - b);
    const payablePages = Array.from({ length: 60 }, (_, idx) => idx + 1).filter((p) => !dupInspection.reusableByPage[p]);

    for (const zeroPage of [7, 9, 11, 27, 41, 57]) {
      expect(reusablePages).toContain(zeroPage);
    }
    expect(reusablePages).toHaveLength(57);
    expect(payablePages).toEqual([48, 49, 52]);

    // 2. Resuming hybrid extraction with mock provider checking dispatched pages only sees [48, 49, 52] (or 0 calls when stopped before billing)
    const dispatchedPages: number[] = [];
    // Populate lightweight dummy PNGs only for 48, 49, 52 so waitForPageRender doesn't fail; completed pages are skipped before image check or let's verify!
    for (const p of [48, 49, 52]) {
      fs.writeFileSync(path.join(wsOthaim, 'pages', `page.${p}.png`), Buffer.from('dummy-png'));
    }

    let callsOnZeroPages = 0;
    const mockProvider = {
      id: 'mock',
      name: 'mock',
      extractPage: async (req: any) => {
        dispatchedPages.push(req.pageNumber);
        if ([7, 9, 11, 27, 41, 57].includes(req.pageNumber)) {
          callsOnZeroPages++;
        }
        return {
          ok: false,
          httpAttempts: 0,
          recoverableTimeout: false,
          capacityUnavailable: true,
          errorCode: 'MOCK_CAPACITY_CHECK',
          errorMessage: 'Aborted in test to assert target dispatch pages only',
          outcomeUnknown: false,
          usageReported: false,
          durationMs: 1,
          model: 'gemini-3.8-flash',
          thinkingLevel: 'MEDIUM',
          tier: 'flex',
          apiProvider: 'mock',
          fallbackActivated: false,
          ledgerEntries: []
        };
      }
    } as any;

    // Ensure 1x1 valid PNG files exist for pages so sharp/image reader never aborts before mock provider dispatch
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    );
    for (let p = 1; p <= 60; p++) {
      const pFile = path.join(wsOthaim, 'pages', `page.${p}.png`);
      if (!fs.existsSync(pFile)) fs.writeFileSync(pFile, tinyPng);
    }

    const testBBatchId = `test-b-${process.pid}-${Date.now()}`;
    const testBLedgerPath = path.join(tmpRoot, 'test-b-isolated', testBBatchId, 'gemini-cost-ledger.json');
    fs.mkdirSync(path.dirname(testBLedgerPath), { recursive: true });
    let extractRes: Awaited<ReturnType<typeof runHybridV3LeafletExtraction>>;
    try {
      extractRes = await runHybridV3LeafletExtraction({
        batchId: testBBatchId,
        explicitLedgerPath: testBLedgerPath,
        leafletId: 'leaflet-001',
        fileName: othaimLeaflet.fileName,
        filePath: othaimLeaflet.filePath,
        fileFingerprint: othaimLeaflet.fileFingerprint,
        workspacePath: wsOthaim,
        pageCount: 60,
        metadata: othaimLeaflet.metadata,
        model: 'gemini-3.8-flash',
        thinkingLevel: 'MEDIUM',
        tier: 'flex',
        renderDpi: 400,
        executionContext: 'isolated_hybrid_workflow',
        explicitAuthorization: true,
        featureEnabled: true,
        explicitLiveAuthorization: false,
        historyService: historySvc,
        provider: mockProvider
      });
    } finally {
      const staleDir = path.join(REPO_BATCHES_DIR, testBBatchId);
      if (fs.existsSync(staleDir)) {
        fs.rmSync(staleDir, { recursive: true, force: true });
      }
    }

    expect(callsOnZeroPages).toBe(0);
    expect(dispatchedPages).toEqual([48, 49, 52]);
    expect(extractRes.reusedPageNumbers).toHaveLength(57);
    expect(extractRes.offersCount).toBe(735);
  }, 60000);

  it('C & E. Splits entries-based ledger & pending reservations cleanly, prevents duplicate parent archive ingestion, and recovers stalled parent state', async () => {
    if (!fs.existsSync(REPO_PARENT_DIR)) return;
    const { parentDir, orchestrator, ledgerSvc } = setupProtectedBatchCopies();

    // Reconstruct pre-split parent manifest state (leaflet-001 partially_extracted active, leaflet-002 processing with p15 reservation)
    const pmPath = path.join(parentDir, 'batch-manifest.json');
    const pm = JSON.parse(fs.readFileSync(pmPath, 'utf8')) as BatchManifest;
    const l1 = pm.leaflets.find((l) => l.leafletId === 'leaflet-001')!;
    delete l1.transferStatus;
    delete l1.transferredToBatchId;
    delete l1.transferredAt;
    pm.transferredLeaflets = [];
    pm.splitHistory = [];
    fs.writeFileSync(pmPath, JSON.stringify(pm, null, 2));

    // Also strip the 9 post-split child archive entries from parent's pre-split ledger copy to test fresh split
    const pLedgerPath = path.join(parentDir, 'gemini-cost-ledger.json');
    const pLedger = JSON.parse(fs.readFileSync(pLedgerPath, 'utf8'));
    const preSplitEntries = pLedger.entries.filter((e: any) => !String(e.requestId).includes(':archive:'));
    pLedger.entries = preSplitEntries;
    fs.writeFileSync(pLedgerPath, JSON.stringify(pLedger, null, 2));

    const preSplitParentAuxStatus = ledgerSvc.getAuxiliaryBudgetStatus(PARENT_BATCH_ID, {
      overallCapUsd: pm.approvedScope?.approvedMaxBudgetUsd ?? null
    });
    expect(preSplitParentAuxStatus.auxiliaryUncertainExposureUsd).toBeGreaterThan(0.09); // includes p48 att2_fallback $0.0999975

    // Perform fresh split transferring leaflet-001
    const splitRes = await orchestrator.splitBatch({
      originalBatchId: PARENT_BATCH_ID,
      selectedLeafletIds: ['leaflet-001']
    });
    expect(splitRes.success).toBe(true);
    const newChildId = splitRes.newBatchId!;
    expect(newChildId).toBeTruthy();

    // 1. Verify child ledger has entries (NOT obsolete records), failed/unknown lineage, and preserved $0.0999975 exposure & prevented counts
    const childLedger = ledgerSvc.loadLedger(newChildId);
    expect(childLedger.entries.length).toBeGreaterThan(0);
    const childFailedOrUnknown = childLedger.entries.filter((e) => e.outcome !== 'success');
    expect(childFailedOrUnknown.length).toBe(4); // p48 att1, p48 att2_fallback, p49, p52
    const p48Fb = childLedger.entries.find((e) => e.requestId.includes(':p48:b1_full_page:att2_fallback'));
    expect(p48Fb?.reservedEstimatedCostUsd).toBeCloseTo(0.0999975, 6);
    expect(p48Fb?.retryOfRequestId).toBeTruthy();

    const childAuxStatus = ledgerSvc.getAuxiliaryBudgetStatus(newChildId);
    expect(childAuxStatus.auxiliaryBudgetUsd).toBeCloseTo(2.50, 6);
    expect(childAuxStatus.auxiliaryUncertainExposureUsd).toBeCloseTo(0.0999975, 6);
    expect(childAuxStatus.auxiliaryRemainingUsd).toBeGreaterThan(0);
    expect(childAuxStatus.auxiliaryPreventedRequestsCount).toBe(53);

    // 2. Verify parent ledger has ONLY Carrefour entries + Carrefour page 15 pending reservation ($0.253593)
    const parentLedgerAfter = ledgerSvc.loadLedger(PARENT_BATCH_ID);
    expect(parentLedgerAfter.entries.every((e) => e.leafletId === 'leaflet-002')).toBe(true);
    expect(parentLedgerAfter.pendingReservations).toHaveLength(1);
    expect(parentLedgerAfter.pendingReservations?.[0].leafletId).toBe('leaflet-002');
    expect(parentLedgerAfter.pendingReservations?.[0].pageNumber).toBe(15);
    expect(parentLedgerAfter.pendingReservations?.[0].estimatedCostUsd).toBeCloseTo(0.253593, 6);

    // 3. Verify per-leaflet $2.50 policy governs both split parent (10 active * $2.50 = $25) & child (1 * $2.50 = $2.50)
    expect(splitRes.newBatchManifest.approvedScope?.approvedMaxBudgetUsd).toBeCloseTo(2.5, 4);
    expect(splitRes.originalBatchManifest.approvedScope?.approvedMaxBudgetUsd).toBeCloseTo(25.0, 4);

    // 4. Reload parent manifest: recovers cleanly from 'extracting' to 'completed_with_errors' (no longer stuck extracting),
    // retains Carrefour 168 offers, excludes transferred Othaim from archive reconciliation and offers!
    const reloadedParent = await orchestrator.loadBatchManifest(PARENT_BATCH_ID);
    expect(reloadedParent?.status).toBe('completed_with_errors');
    const carrefourAfter = reloadedParent?.leaflets.find((l) => l.leafletId === 'leaflet-002');
    expect(carrefourAfter?.status).toBe('failed');
    expect(carrefourAfter?.extractionStatus).toBe('partially_extracted');
    expect(carrefourAfter?.pagesProcessed).toBe(14);
    expect(carrefourAfter?.offersCount).toBe(168);

    const parentLedgerAfterReload = ledgerSvc.loadLedger(PARENT_BATCH_ID);
    expect(parentLedgerAfterReload.entries.every((e) => e.leafletId === 'leaflet-002')).toBe(true);
    expect(reloadedParent?.costSummary?.totalMeasuredCostUsd).toBeCloseTo(0.22819909, 6);

    const parentOffers = await orchestrator.getUnifiedBatchOffers(PARENT_BATCH_ID);
    expect(parentOffers).toHaveLength(168);
    expect(parentOffers.every((o) => o.leafletId === 'leaflet-002')).toBe(true);
  }, 20000);

  it('D. Removes legacy sub-cap adjustment controls and allows auxiliary & matching requests up to $2.50 per leaflet', async () => {
    if (!fs.existsSync(REPO_PARENT_DIR)) return;
    const { orchestrator, ledgerSvc } = setupProtectedBatchCopies();

    expect((orchestrator as any).adjustBatchBudgetAllowances).toBeUndefined();

    // Carrefour (leaflet-002) has $0.22819909 measured + $0.253593 pending = $0.48179209 exposure;
    // both >$0.10 auxiliary and >$0.50 matching reserves succeed directly under the single $2.50 leaflet cap.
    const auxRes = ledgerSvc.reserveAuxiliaryBudget({
      batchId: PARENT_BATCH_ID,
      leafletId: 'leaflet-002',
      estimatedCostUsd: 0.45,
      operationName: 'b2_large_crop_pass',
      budgetCategory: 'auxiliary'
    });
    expect(auxRes.allowed).toBe(true);
    const matchRes = ledgerSvc.reserveAuxiliaryBudget({
      batchId: PARENT_BATCH_ID,
      leafletId: 'leaflet-002',
      estimatedCostUsd: 0.90,
      operationName: 'catalog_matching_chunk',
      budgetCategory: 'matching'
    });
    expect(matchRes.allowed).toBe(true);
    ledgerSvc.releaseAuxiliaryReservation(PARENT_BATCH_ID, auxRes.reservationId!);
    ledgerSvc.releaseAuxiliaryReservation(PARENT_BATCH_ID, matchRes.reservationId!);

    const leafletStatus = ledgerSvc.getLeafletBudgetStatus({
      batchId: PARENT_BATCH_ID,
      leafletId: 'leaflet-002'
    });
    expect(leafletStatus.capUsd).toBe(2.5);
    expect(leafletStatus.remainingUsd).toBeCloseTo(2.5 - 0.22819909 - 0.253593, 6);
  }, 20000);

  it('E. Reconciles already-split bf62cb + 39e8b1 ledgers & manifests idempotently, accounting for all unique physical requests without increasing aggregate caps', async () => {
    if (!fs.existsSync(REPO_PARENT_DIR) || !fs.existsSync(REPO_CHILD_DIR)) return;
    const { orchestrator, ledgerSvc } = setupProtectedBatchCopies();

    const first = await orchestrator.reconcileSplitBatchPair({
      parentBatchId: PARENT_BATCH_ID,
      childBatchId: CHILD_BATCH_ID
    });

    // Parent (bf62cb) retains strictly Carrefour: 14 measured B1 calls + 1 pending p15 reservation
    expect(first.ledgerReconciliation.parentEntriesCount).toBe(14);
    expect(first.ledgerReconciliation.parentPendingReservationsCount).toBe(1);
    expect(first.ledgerReconciliation.parentMeasuredUsd).toBeCloseTo(0.22819909, 6);
    expect(first.ledgerReconciliation.parentReservedUsd).toBeCloseTo(0.253593, 6);

    // Child (39e8b1) owns all 71 unique physical Othaim calls (66 measured + 5 failed/uncertain:
    // p48 att1 $0.2544975, p48 att2_fallback $0.0999975, p49 $0.2544975, p52 $0.2544975, p3 crop 503 $0.052026 = $0.915516 total uncertain)
    expect(first.ledgerReconciliation.childEntriesCount).toBe(71);
    expect(first.ledgerReconciliation.childPendingReservationsCount).toBe(0);
    expect(first.ledgerReconciliation.childMeasuredUsd).toBeCloseTo(1.12684996, 6);
    expect(first.ledgerReconciliation.childUncertainUsd).toBeCloseTo(0.915516, 6);
    expect(first.ledgerReconciliation.dedupedArchiveMirrorsCount).toBe(66);
    expect(first.ledgerReconciliation.recoveredMissingArchiveEntriesCount).toBe(0);
    console.info('[SPLIT LEDGER RECONCILIATION REPORT]', JSON.stringify(first.ledgerReconciliation));

    // Per-leaflet $2.50 migration balances verified for both Carrefour & Othaim
    const carrefourStatus = ledgerSvc.getLeafletBudgetStatus({
      batchId: PARENT_BATCH_ID,
      leafletId: 'leaflet-002'
    });
    const othaimStatus = ledgerSvc.getLeafletBudgetStatus({
      batchId: CHILD_BATCH_ID,
      leafletId: 'leaflet-001'
    });
    expect(carrefourStatus.capUsd).toBe(2.5);
    expect(carrefourStatus.totalExposureUsd).toBeCloseTo(0.22819909 + 0.253593, 6);
    expect(carrefourStatus.remainingUsd).toBeCloseTo(2.5 - 0.22819909 - 0.253593, 6);
    expect(carrefourStatus.exhausted).toBe(false);

    expect(othaimStatus.capUsd).toBe(2.5);
    expect(othaimStatus.measuredUsd).toBeCloseTo(1.12684996, 6);
    expect(othaimStatus.uncertainExposureUsd).toBeCloseTo(0.915516, 6);
    expect(othaimStatus.remainingUsd).toBeCloseTo(2.5 - 1.12684996 - 0.915516, 6);
    expect(othaimStatus.exhausted).toBe(false);

    // Idempotency: running reconciliation a second time yields identical totals and 0 new changes
    const second = await orchestrator.reconcileSplitBatchPair({
      parentBatchId: PARENT_BATCH_ID,
      childBatchId: CHILD_BATCH_ID
    });
    expect(second.ledgerReconciliation).toEqual({
      ...first.ledgerReconciliation,
      dedupedArchiveMirrorsCount: 0,
      recoveredMissingArchiveEntriesCount: 0
    });
    expect(second.parentManifest.approvedScope?.approvedMaxBudgetUsd).toBe(
      first.parentManifest.approvedScope?.approvedMaxBudgetUsd
    );
    expect(second.childManifest.approvedScope?.approvedMaxBudgetUsd).toBe(
      first.childManifest.approvedScope?.approvedMaxBudgetUsd
    );
  }, 20000);

  it('F. Preserves distinct physical requests with identical token counts during split ledger reconciliation', () => {
    const ledgerSvc = new GeminiCostLedgerService(path.join(tmpRoot, 'batches-identical'));
    const pId = 'parent-identical';
    const cId = 'child-identical';
    const shaA = 'a'.repeat(64);
    const shaB = 'b'.repeat(64);
    const usageIdentical = {
      promptTokenCount: 1000,
      candidatesTokenCount: 700,
      thoughtsTokenCount: 200,
      totalTokenCount: 1700
    };
    ledgerSvc.recordEntry(
      buildLedgerEntryFromProviderCall({
        requestId: `run_1:leaflet-001_p005:1796000001000:att1:${shaA.slice(0, 8)}`,
        batchId: pId,
        runId: 'run_1',
        leafletId: 'leaflet-001',
        pageNumber: 5,
        stageCategory: 'b1_full_page',
        requestPurpose: 'b1_full_page',
        modelId: 'gemini-3.8-flash',
        apiProvider: 'vertex_ai',
        requestedTier: 'flex',
        actualTier: 'flex',
        startedAt: '2026-12-02T12:00:00.000Z',
        completedAt: '2026-12-02T12:00:05.000Z',
        durationMs: 5000,
        outcome: 'success',
        finishReason: 'STOP',
        cacheHit: false,
        usageReported: true,
        usage: usageIdentical
      })
    );
    // Legitimate repeated call later with IDENTICAL token counts & cost, different timestamp + requestId + hash
    ledgerSvc.recordEntry(
      buildLedgerEntryFromProviderCall({
        requestId: `run_2:leaflet-001_p005:1796000300000:att1:${shaB.slice(0, 8)}`,
        batchId: pId,
        runId: 'run_2',
        leafletId: 'leaflet-001',
        pageNumber: 5,
        stageCategory: 'b1_full_page',
        requestPurpose: 'b1_full_page',
        modelId: 'gemini-3.8-flash',
        apiProvider: 'vertex_ai',
        requestedTier: 'flex',
        actualTier: 'flex',
        startedAt: '2026-12-02T12:05:00.000Z',
        completedAt: '2026-12-02T12:05:05.000Z',
        durationMs: 5000,
        outcome: 'success',
        finishReason: 'STOP',
        cacheHit: false,
        usageReported: true,
        usage: usageIdentical
      })
    );
    // True duplicate archive mirror for shaA
    ledgerSvc.recordEntry(
      buildLedgerEntryFromProviderCall({
        requestId: `historical_archive_leaflet-001:leaflet-001:archive:${shaA}`,
        batchId: cId,
        runId: 'run_1',
        leafletId: 'leaflet-001',
        pageNumber: 5,
        stageCategory: 'b1_full_page',
        requestPurpose: 'b1_full_page',
        modelId: 'gemini-3.8-flash',
        apiProvider: 'vertex_ai',
        requestedTier: 'flex',
        actualTier: 'flex',
        startedAt: '2026-12-02T12:00:01.000Z',
        completedAt: '2026-12-02T12:00:05.000Z',
        durationMs: 5000,
        outcome: 'success',
        finishReason: 'STOP',
        cacheHit: false,
        usageReported: true,
        usage: usageIdentical
      })
    );

    const rec = ledgerSvc.reconcileSplitBatchLedgers({
      parentBatchId: pId,
      childBatchId: cId,
      transferredLeafletIds: ['leaflet-001']
    });
    expect(rec.dedupedArchiveMirrorsCount).toBe(1);
    expect(rec.childEntriesCount).toBe(2);
    expect(rec.childMeasuredUsd).toBeGreaterThan(0);
    // Each legitimate request retained cleanly (measured total is 2x a single identical entry)
    const childEntries = ledgerSvc.loadLedger(cId).entries;
    expect(childEntries).toHaveLength(2);
    expect(rec.childMeasuredUsd).toBeCloseTo((childEntries[0].measuredCostUsd || 0) * 2, 7);
  });

  it('G. Preserves $0.00 partitioned sub-caps without default fallback and fails closed on split ledger transfer failure', async () => {
    const batchesDir = path.join(tmpRoot, 'batches-failclosed');
    const orchestrator = new BatchOrchestrationService(batchesDir);
    const ledgerSvc = new GeminiCostLedgerService(batchesDir);
    const origId = 'batch-orig-cap0';
    const origDir = path.join(batchesDir, origId);
    fs.mkdirSync(origDir, { recursive: true });
    const pdf1 = path.join(tmpRoot, 'l1.pdf');
    const pdf2 = path.join(tmpRoot, 'l2.pdf');
    const pdf3 = path.join(tmpRoot, 'l3.pdf');
    fs.writeFileSync(pdf1, '%PDF-1.4\n1\n', 'utf8');
    fs.writeFileSync(pdf2, '%PDF-1.4\n2\n', 'utf8');
    fs.writeFileSync(pdf3, '%PDF-1.4\n3\n', 'utf8');

    const manifest: BatchManifest = {
      schemaVersion: '1.0',
      batchId: origId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: 'completed_with_errors',
      workspaceDir: origDir,
      executionMode: 'flex',
      model: 'gemini-3.8-flash',
      leaflets: [
        {
          leafletId: 'leaflet-001',
          fileName: 'l1.pdf',
          filePath: pdf1,
          fileSizeBytes: 100,
          fileFingerprint: 'fp1',
          provenance: 'fresh',
          pageCount: 10,
          pagesProcessed: 10,
          offersCount: 50,
          estimatedCostUsd: 0.25,
          status: 'completed',
          workspacePath: path.join(origDir, 'ws1'),
          metadata: {}
        },
        {
          leafletId: 'leaflet-002',
          fileName: 'l2.pdf',
          filePath: pdf2,
          fileSizeBytes: 100,
          fileFingerprint: 'fp2',
          provenance: 'fresh',
          pageCount: 10,
          pagesProcessed: 0,
          offersCount: 0,
          estimatedCostUsd: 0,
          status: 'queued',
          workspacePath: path.join(origDir, 'ws2'),
          metadata: {}
        },
        {
          leafletId: 'leaflet-003',
          fileName: 'l3.pdf',
          filePath: pdf3,
          fileSizeBytes: 100,
          fileFingerprint: 'fp3',
          provenance: 'fresh',
          pageCount: 10,
          pagesProcessed: 0,
          offersCount: 0,
          estimatedCostUsd: 0,
          status: 'queued',
          workspacePath: path.join(origDir, 'ws3'),
          metadata: {}
        }
      ],
      totals: {
        totalPdfs: 3,
        completedPdfs: 1,
        failedPdfs: 0,
        cancelledPdfs: 0,
        totalPages: 30,
        pagesProcessed: 10,
        totalOffers: 50,
        totalCostUsd: 0.25
      },
      approvedScope: {
        hybridV3Authorized: true,
        hybridV3LiveAuthorized: true,
        totalTargetPages: 30,
        pagesByLeafletId: { 'leaflet-001': [1], 'leaflet-002': [1], 'leaflet-003': [1] },
        approvedMaxBudgetUsd: 5.0,
        authorizedAt: new Date().toISOString()
      }
    };
    fs.mkdirSync(manifest.leaflets[0].workspacePath, { recursive: true });
    fs.mkdirSync(manifest.leaflets[1].workspacePath, { recursive: true });
    fs.mkdirSync(manifest.leaflets[2].workspacePath, { recursive: true });
    await orchestrator.saveBatchManifestAtomic(manifest);

    // Exhaust $2.50 cumulative lifetime allowance on leaflet-001 before split
    const auxEntry = buildLedgerEntryFromProviderCall({
      requestId: 'aux_l1_spent',
      batchId: origId,
      runId: 'run1',
      leafletId: 'leaflet-001',
      pageNumber: 1,
      stageCategory: 'b2_selective_crop',
      requestPurpose: 'b2_crop_recovery',
      modelId: 'gemini-4-hydrogen',
      apiProvider: 'vertex_ai',
      requestedTier: 'flex',
      actualTier: 'flex',
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      durationMs: 500,
      outcome: 'success',
      finishReason: 'STOP',
      cacheHit: false,
      usageReported: true,
      usage: {
        promptTokenCount: 10000,
        candidatesTokenCount: 40000,
        thoughtsTokenCount: 5000,
        totalTokenCount: 50000
      }
    });
    auxEntry.measuredCostUsd = 2.5;
    ledgerSvc.recordEntry(auxEntry);

    const splitRes = await orchestrator.splitBatch({
      sourceBatchId: origId,
      selectedLeafletIds: ['leaflet-001']
    });
    const childId = splitRes.newBatchId!;
    // Exhausted leaflet-001 stays exhausted in child ($0.00 remaining), while leaflet-002 in parent keeps full $2.50 independently!
    const parentL2Status = ledgerSvc.getLeafletBudgetStatus({ batchId: origId, leafletId: 'leaflet-002' });
    expect(parentL2Status.remainingUsd).toBeCloseTo(2.5, 6);
    expect(parentL2Status.exhausted).toBe(false);
    const childL1Status = ledgerSvc.getLeafletBudgetStatus({ batchId: childId, leafletId: 'leaflet-001' });
    expect(childL1Status.exhausted).toBe(true);
    expect(childL1Status.remainingUsd).toBe(0);
    const reserveAttempt = ledgerSvc.reserveLeafletBudget({
      batchId: childId,
      leafletId: 'leaflet-001',
      operationName: 'should_block_at_250_leaflet_cap',
      estimatedCostUsd: 0.005,
      budgetCategory: 'auxiliary'
    });
    expect(reserveAttempt.allowed).toBe(false);
    expect(reserveAttempt.blockedBy).toBe('leaflet_cap');

    // Active financial hold / corrupt ledger transfer must FAIL CLOSED during splitBatch
    ledgerSvc.activateFinancialIntegrityHold(origId, 'CORRUPT_BEFORE_SPLIT');
    await expect(
      orchestrator.splitBatch({
        sourceBatchId: origId,
        selectedLeafletIds: ['leaflet-002']
      })
    ).rejects.toThrow(/SPLIT_LEDGER_TRANSFER_FAILED/);
    const reloadedOrig = await orchestrator.loadBatchManifest(origId);
    // Original manifest was NOT mutated on failed split
    expect(reloadedOrig?.leaflets.find((l) => l.leafletId === 'leaflet-002')?.transferStatus).not.toBe('transferred');
  });

  it('H. Enforces strict positive zero-offer validation and rejects empty checkpoints or incomplete pageResults', async () => {
    // Negative cases on isValidatedZeroOfferPageResult
    expect(
      DocumentExtractionHistoryService.isValidatedZeroOfferPageResult({
        pageResult: { ok: true, reconciledCards: [] } // missing totalSourceCards
      })
    ).toBe(false);
    expect(
      DocumentExtractionHistoryService.isValidatedZeroOfferPageResult({
        pageResult: { ok: true, totalSourceCards: 0 } // missing reconciledCards array
      })
    ).toBe(false);
    expect(
      DocumentExtractionHistoryService.isValidatedZeroOfferPageResult({
        pageResult: { ok: true, totalSourceCards: 1, reconciledCards: [] }
      })
    ).toBe(false);
    expect(
      DocumentExtractionHistoryService.isValidatedZeroOfferPageResult({
        pageResult: { ok: false, totalSourceCards: 0, reconciledCards: [] }
      })
    ).toBe(false);
    // Strict positive case
    expect(
      DocumentExtractionHistoryService.isValidatedZeroOfferPageResult({
        pageResult: { ok: true, totalSourceCards: 0, reconciledCards: [] }
      })
    ).toBe(true);

    // Verify empty checkpoint alone does NOT mark a page as completed in Hybrid V3
    const ws = path.join(tmpRoot, 'strict-zero-ws');
    const cpDir = path.join(ws, 'hybrid_v3_checkpoints');
    fs.mkdirSync(cpDir, { recursive: true });
    fs.writeFileSync(
      path.join(cpDir, 'page_1.checkpoint.json'),
      JSON.stringify({
        stage: 'completed',
        pageContextDone: true,
        completedCropKeys: [],
        failedCropKeys: []
      }),
      'utf8'
    );
    const fakePdf = path.join(tmpRoot, 'zero.pdf');
    fs.writeFileSync(fakePdf, '%PDF-1.4\n', 'utf8');
    const testHBatchId = `test-h-${process.pid}-${Date.now()}`;
    try {
      const runRes = await runHybridV3LeafletExtraction({
        batchId: testHBatchId,
        leafletId: 'l1',
        fileName: 'zero.pdf',
        filePath: fakePdf,
        workspacePath: ws,
        pageCount: 1,
        pagesToProcess: [1],
        metadata: {},
        executionContext: 'normal_app',
        explicitAuthorization: false,
        explicitLiveAuthorization: false,
        featureEnabled: false,
        approvedMaxBudgetUsd: 0
      });
      expect(runRes.completedPageNumbers).toEqual([]);
    } finally {
      const staleDir = path.join(REPO_BATCHES_DIR, testHBatchId);
      if (fs.existsSync(staleDir)) {
        fs.rmSync(staleDir, { recursive: true, force: true });
      }
    }
  });

  it('I. Executes deterministic-only Othaim recovery across all 776 offers with zero paid AI dispatch and exact triage reporting', async () => {
    if (!fs.existsSync(REPO_PARENT_DIR) || !fs.existsSync(REPO_CHILD_DIR)) return;
    const { orchestrator } = setupProtectedBatchCopies();

    await orchestrator.reconcileSplitBatchPair({
      parentBatchId: PARENT_BATCH_ID,
      childBatchId: CHILD_BATCH_ID
    });

    const recovery = await orchestrator.runDeterministicBatchRecovery({
      batchId: CHILD_BATCH_ID,
      supabase: null,
      databaseContext: 'PRODUCTION_UI'
    });

    expect(recovery.paidRequestsDispatched).toBe(0);
    expect(recovery.manifest.leaflets[0].pagesProcessed).toBe(60);
    expect(recovery.manifest.leaflets[0].offersCount).toBe(776);
    expect(recovery.manifest.leaflets[0].metadata?.supermarketName).toBe('Othaim Markets');
    expect(recovery.manifest.leaflets[0].metadata?.locationScope).toBe('national');
    expect(recovery.manifest.leaflets[0].metadata?.offerStartDate).toBe('2026-12-02');
    expect(recovery.manifest.leaflets[0].metadata?.offerEndDate).toBe('2026-12-08');
    expect(recovery.manifest.leaflets[0].metadata?.metadataStatus).toBe('auto_accepted');
    expect(recovery.triageSummary.total).toBe(776);
    expect(recovery.clearedStaleBlockingErrorsCount).toBeGreaterThanOrEqual(15);
    expect(
      recovery.triageSummary.readyCount +
        recovery.triageSummary.needsReviewCount +
        recovery.triageSummary.blockedCount +
        recovery.triageSummary.deferredCount +
        recovery.triageSummary.publishedCount
    ).toBe(776);

    // Verify Parent Carrefour partial extraction (168 offers, 14 pages) remains untouched
    const carrefourOffers = await orchestrator.getUnifiedBatchOffers(PARENT_BATCH_ID);
    expect(carrefourOffers).toHaveLength(168);

    console.info(
      '[OTHAIM DETERMINISTIC RECOVERY REPORT]',
      JSON.stringify({
        triageSummary: recovery.triageSummary,
        clearedStaleBlockingErrorsCount: recovery.clearedStaleBlockingErrorsCount,
        deterministicRepairsCount: recovery.deterministicRepairsCount,
        matchingRequirement: recovery.matchingRequirement
      })
    );
  }, 60000);
});
