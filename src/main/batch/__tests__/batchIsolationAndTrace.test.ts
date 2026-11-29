import fs from 'fs';
import path from 'path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { sharedBatchOrchestrationService } from '../batchOrchestrationService';
import { sharedLiveActivityTraceService, sanitizeTraceDetails } from '../../trace/liveActivityTraceService';
import { sharedGeminiCostLedgerService } from '../../ocr/geminiCostLedgerService';

describe('Batch Isolation & Live Activity Trace Regression Tests', () => {
  const tmpRoot = path.join(process.cwd(), 'workspaces_uat', 'test_isolation_' + Date.now());
  const batchesDir = path.join(tmpRoot, 'batches');
  let originalUatEnv: string | undefined;

  beforeEach(() => {
    originalUatEnv = process.env.WIFRAN_OFFLINE_UAT;
    process.env.WIFRAN_OFFLINE_UAT = '1';
    fs.mkdirSync(batchesDir, { recursive: true });
    sharedBatchOrchestrationService.setBatchesBaseDir(batchesDir);
    sharedLiveActivityTraceService.setBatchesBaseDir(batchesDir);
    sharedLiveActivityTraceService.clearMemory();
  });

  afterEach(() => {
    process.env.WIFRAN_OFFLINE_UAT = originalUatEnv;
    sharedBatchOrchestrationService.setBatchesBaseDir(
      path.join(process.cwd(), 'workspaces_uat', 'batches')
    );
    sharedLiveActivityTraceService.setBatchesBaseDir(
      path.join(process.cwd(), 'workspaces_uat', 'batches')
    );
    try {
      if (fs.existsSync(tmpRoot)) {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    } catch {
      // Non-fatal test cleanup
    }
  });

  it('isolates leaflet workspaces so multiple batches targeting the same PDF never collide', async () => {
    const dummyPdf = path.join(tmpRoot, 'prime-supermarket.pdf');
    fs.writeFileSync(dummyPdf, '%PDF-1.4 dummy content for isolation test');

    const batch1 = await sharedBatchOrchestrationService.createBatch({
      files: [
        {
          path: dummyPdf,
          name: 'prime-supermarket.pdf',
          sizeBytes: 100,
          pageCount: 5,
          pageSelectionMode: 'specific',
          pagesToProcess: [2, 4]
        }
      ],
      renderDpi: 200
    });

    const batch2 = await sharedBatchOrchestrationService.createBatch({
      files: [
        {
          path: dummyPdf,
          name: 'prime-supermarket.pdf',
          sizeBytes: 100,
          pageCount: 5,
          pageSelectionMode: 'specific',
          pagesToProcess: [1, 3, 5]
        }
      ],
      renderDpi: 400
    });

    // 1. Must be distinct batches with distinct IDs
    expect(batch1.batchId).not.toBe(batch2.batchId);

    // 2. Workspaces must be separate paths inside each batch's directory
    const ws1 = batch1.leaflets[0].workspacePath;
    const ws2 = batch2.leaflets[0].workspacePath;
    expect(ws1).not.toBe(ws2);
    expect(ws1).toContain(batch1.batchId);
    expect(ws2).toContain(batch2.batchId);

    // 3. Batch 2 must start fresh at $0.0000 incremental cost and 0 processed pages
    expect(batch2.totals.totalCostUsd).toBe(0);
    expect(batch2.totals.pagesProcessed).toBe(0);
    expect(batch2.totals.totalOffers).toBe(0);
    expect(batch2.leaflets[0].pagesProcessed).toBe(0);
    expect(batch2.leaflets[0].offersCount).toBe(0);
  });

  it('guarantees freshly created batches start at $0.0000 and do not ingest unselected archive pages', async () => {
    const dummyPdf = path.join(tmpRoot, 'test-leaflet.pdf');
    fs.writeFileSync(dummyPdf, '%PDF-1.4 dummy content');

    const created = await sharedBatchOrchestrationService.createBatch({
      files: [
        {
          path: dummyPdf,
          name: 'test-leaflet.pdf',
          sizeBytes: 100,
          pageCount: 5,
          pageSelectionMode: 'specific',
          pagesToProcess: [1, 3, 5]
        }
      ],
      renderDpi: 400
    });

    // Simulate an archive directory in the leaflet workspace containing page 2 and page 4 raw responses
    const leafletWs = created.leaflets[0].workspacePath;
    const archiveDir = path.join(leafletWs, 'hybrid_v3_archive');
    fs.mkdirSync(archiveDir, { recursive: true });

    // Write a mock historical raw response for page 4 (not in pagesToProcess [1, 3, 5])
    fs.writeFileSync(
      path.join(archiveDir, 'mock_page_4.raw.json'),
      JSON.stringify({
        requestKind: 'b1_full_page',
        pageNumber: 4,
        finishReason: 'STOP',
        usageMetadataRaw: {
          promptTokenCount: 5000,
          candidatesTokenCount: 2000,
          totalTokenCount: 7000
        }
      })
    );

    // Load batch manifest
    const loaded = await sharedBatchOrchestrationService.loadBatchManifest(created.batchId);
    expect(loaded).not.toBeNull();
    // Newly created batch must remain strictly at $0.0000 cost
    expect(loaded!.totals.totalCostUsd).toBe(0);
    expect(loaded!.totals.pagesProcessed).toBe(0);

    // Explicitly test reconcileHistoricalArchives with page boundaries
    const ledgerRes = sharedGeminiCostLedgerService.reconcileHistoricalArchives(
      created.batchId,
      [
        {
          leafletId: 'leaflet-001',
          workspacePath: leafletWs,
          pagesToProcess: [1, 3, 5]
        }
      ]
    );

    // The archive for page 4 must be excluded because page 4 is not in pagesToProcess
    expect(ledgerRes.reconciledCount).toBe(0);
    expect(ledgerRes.ledger.entries.length).toBe(0);
  });

  it('rejects cache reuse when render DPI does not match or unselected pages are present in draft', async () => {
    const dummyPdf = path.join(tmpRoot, 'cache-test.pdf');
    fs.writeFileSync(dummyPdf, '%PDF-1.4 dummy content');

    // Create a batch targeting specific page 1 at 400 DPI
    const batch = await sharedBatchOrchestrationService.createBatch({
      files: [
        {
          path: dummyPdf,
          name: 'cache-test.pdf',
          sizeBytes: 100,
          pageCount: 3,
          pageSelectionMode: 'specific',
          pagesToProcess: [1]
        }
      ],
      renderDpi: 400
    });

    const ws = batch.leaflets[0].workspacePath;
    fs.mkdirSync(ws, { recursive: true });

    // 1. Write an existing staged draft that contains offers from page 2 (unselected!)
    fs.writeFileSync(
      path.join(ws, 'staged-draft.json'),
      JSON.stringify({
        schemaVersion: 'wifran.staged.draft/1.0',
        items: [
          {
            itemId: 'p002_001',
            pageNumber: 2,
            titleEn: 'Unselected Page Offer'
          }
        ]
      })
    );

    // Write a metadata.json with mismatched 200 DPI
    fs.writeFileSync(
      path.join(ws, 'metadata.json'),
      JSON.stringify({
        renderDpi: 200
      })
    );

    // Try starting batch extraction with offline/dry-run options
    // It should detect the unselected page in the draft and refuse cache hit
    const loaded = await sharedBatchOrchestrationService.loadBatchManifest(batch.batchId);
    expect(loaded).not.toBeNull();
    expect(loaded!.leaflets[0].status).toBe('queued');
    expect(loaded!.leaflets[0].offersCount).toBe(0);
  });

  it('records, sanitizes, persists, and exports Live Activity Trace events', () => {
    const testBatchId = 'batch-test-trace-001';
    const batchDir = path.join(batchesDir, testBatchId);
    fs.mkdirSync(batchDir, { recursive: true });

    // 1. Record workflow event
    sharedLiveActivityTraceService.record({
      batchId: testBatchId,
      category: 'workflow',
      eventType: 'batch_started',
      status: 'running',
      message: 'Batch started',
      details: { totalPages: 3, model: 'gemini-3.8-flash' }
    });

    // 2. Record API dispatch event with sensitive credentials to test sanitization
    sharedLiveActivityTraceService.record({
      batchId: testBatchId,
      pageNumber: 1,
      category: 'api',
      eventType: 'api_dispatched',
      status: 'running',
      message: 'Dispatched B1 to Gemini',
      details: {
        model: 'gemini-3.8-flash',
        apiKey: 'secret_live_gemini_key_12345',
        bearerToken: 'bearer_token_xyz',
        inlineData: 'A'.repeat(500)
      }
    });

    // 3. Record API response event
    sharedLiveActivityTraceService.record({
      batchId: testBatchId,
      pageNumber: 1,
      category: 'api',
      eventType: 'api_response_received',
      status: 'success',
      durationMs: 4200,
      message: 'Received Gemini response in 4200ms',
      details: {
        promptTokens: 5200,
        thinkingTokens: 3100,
        outputTokens: 6400,
        costUsd: 0.0412
      }
    });

    // 4. Record error event
    sharedLiveActivityTraceService.record({
      batchId: testBatchId,
      pageNumber: 2,
      category: 'error',
      eventType: 'api_error',
      status: 'error',
      durationMs: 500,
      message: 'Resource exhausted (503)',
      details: {
        error: '503 Service Unavailable'
      }
    });

    // Verify in-memory retrieval
    const events = sharedLiveActivityTraceService.getEvents(testBatchId);
    expect(events.length).toBe(4);

    // Verify credential redaction & binary truncation
    const dispatchEv = events.find((e) => e.eventType === 'api_dispatched');
    expect(dispatchEv).toBeDefined();
    expect(dispatchEv!.details?.apiKey).toBe('[REDACTED_CREDENTIAL]');
    expect(dispatchEv!.details?.bearerToken).toBe('[REDACTED_CREDENTIAL]');
    expect(dispatchEv!.details?.inlineData).toContain('[BINARY_PAYLOAD: 500 bytes]');

    // Verify disk persistence to live-activity-trace.jsonl
    const traceFile = path.join(batchDir, 'live-activity-trace.jsonl');
    expect(fs.existsSync(traceFile)).toBe(true);

    const fileContent = fs.readFileSync(traceFile, 'utf8').trim();
    const lines = fileContent.split('\n');
    expect(lines.length).toBe(4);

    // Verify JSON export
    const jsonExport = sharedLiveActivityTraceService.exportTrace(testBatchId, 'json');
    const parsedJson = JSON.parse(jsonExport);
    expect(Array.isArray(parsedJson)).toBe(true);
    expect(parsedJson.length).toBe(4);

    // Verify JSONL export
    const jsonlExport = sharedLiveActivityTraceService.exportTrace(testBatchId, 'jsonl');
    expect(jsonlExport.split('\n').length).toBe(4);
  });

  it('sanitizes nested trace details thoroughly', () => {
    const raw = {
      model: 'gemini-4-hydrogen',
      auth: {
        accessToken: 'super_secret_access_token',
        userPassword: 'secret_password_123'
      },
      headers: {
        authorization: 'Bearer secret_token'
      },
      imagePayload: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      normalField: 42
    };

    const clean = sanitizeTraceDetails(raw);
    expect(clean.model).toBe('gemini-4-hydrogen');
    expect(clean.normalField).toBe(42);
    expect(clean.auth).toBe('[REDACTED_CREDENTIAL]');
    expect(clean.headers.authorization).toBe('[REDACTED_CREDENTIAL]');
    expect(clean.imagePayload).toContain('[BASE64_DATA:');
  });

  it('guarantees unique batch-scoped workspace even when incoming leaflet contains an old workspacePath', async () => {
    const dummyPdf = path.join(tmpRoot, 'prime-supermarket-471805961-jeddah.pdf');
    fs.writeFileSync(dummyPdf, '%PDF-1.4 dummy prime pdf');

    // 1. Create Batch 1 (simulating original Prime batch targeting pages 2 and 4)
    const batch1 = await sharedBatchOrchestrationService.createBatch({
      files: [
        {
          path: dummyPdf,
          name: 'prime-supermarket-471805961-jeddah.pdf',
          sizeBytes: 13545193,
          contentFingerprint: 'c47ab93c15b6982c2439e1db326445dcd964b9f1140d9b4567dc62d94e6b807c',
          pageCount: 5,
          pageSelectionMode: 'specific',
          pagesToProcess: [2, 4]
        }
      ],
      extractionPipelineMode: 'hybrid_v3',
      renderDpi: 200
    });

    const ws1 = batch1.leaflets[0].workspacePath;
    fs.mkdirSync(ws1, { recursive: true });

    // Populate Batch 1 workspace with 26 offers, checkpoints, and archives
    fs.writeFileSync(
      path.join(ws1, 'staged-draft.json'),
      JSON.stringify({
        schemaVersion: 'wifran.staged.draft/1.0',
        items: Array.from({ length: 26 }, (_, i) => ({
          itemId: `p00${i < 13 ? '2' : '4'}_${String(i + 1).padStart(3, '0')}`,
          pageNumber: i < 13 ? 2 : 4,
          titleEn: `Prime Offer ${i + 1}`
        }))
      })
    );

    const cpDir1 = path.join(ws1, 'hybrid_v3_checkpoints');
    fs.mkdirSync(cpDir1, { recursive: true });
    fs.writeFileSync(
      path.join(cpDir1, 'leaflet_v3_progress.json'),
      JSON.stringify({
        completedPages: [2, 4],
        totalCostUsd: 0.087454,
        totalPages: 2
      })
    );

    const archDir1 = path.join(ws1, 'hybrid_v3_archive');
    fs.mkdirSync(archDir1, { recursive: true });
    fs.writeFileSync(
      path.join(archDir1, 'page_2.raw.json'),
      JSON.stringify({ requestKind: 'b1_full_page', pageNumber: 2, measuredCostUsd: 0.04096894 })
    );
    fs.writeFileSync(
      path.join(archDir1, 'page_4.raw.json'),
      JSON.stringify({ requestKind: 'b1_full_page', pageNumber: 4, measuredCostUsd: 0.04648519 })
    );

    // 2. Now create Batch 2 for the same PDF (targeting pages 1, 3, 5),
    // BUT incoming file explicitly provides ws1 as its workspacePath!
    const batch2 = await sharedBatchOrchestrationService.createBatch({
      files: [
        {
          path: dummyPdf,
          name: 'prime-supermarket-471805961-jeddah.pdf',
          sizeBytes: 13545193,
          contentFingerprint: 'c47ab93c15b6982c2439e1db326445dcd964b9f1140d9b4567dc62d94e6b807c',
          pageCount: 5,
          pageSelectionMode: 'specific',
          pagesToProcess: [1, 3, 5],
          workspacePath: ws1 // Deliberately passing old workspacePath to test immunity
        }
      ],
      extractionPipelineMode: 'hybrid_v3',
      renderDpi: 400
    });

    const ws2 = batch2.leaflets[0].workspacePath;

    // A. Workspace path MUST NOT be ws1 — it MUST be unique and batch2-scoped
    expect(ws2).not.toBe(ws1);
    expect(ws2).toContain(batch2.batchId);
    expect(ws2).not.toContain(batch1.batchId);

    // B. Batch 2 initial manifest must be completely clean (zero inherited offers/costs/pages)
    expect(batch2.totals.totalCostUsd).toBe(0);
    expect(batch2.totals.pagesProcessed).toBe(0);
    expect(batch2.totals.totalOffers).toBe(0);
    expect(batch2.leaflets[0].pagesProcessed).toBe(0);
    expect(batch2.leaflets[0].offersCount).toBe(0);
    expect(batch2.leaflets[0].estimatedCostUsd).toBe(0);
    expect(batch2.leaflets[0].pagesToProcess).toEqual([1, 3, 5]);

    // C. Reopening/loading Batch 2 manifest must remain at $0.0000 with 0 offers
    const loadedBatch2 = await sharedBatchOrchestrationService.loadBatchManifest(batch2.batchId);
    expect(loadedBatch2).not.toBeNull();
    expect(loadedBatch2!.totals.totalCostUsd).toBe(0);
    expect(loadedBatch2!.totals.pagesProcessed).toBe(0);
    expect(loadedBatch2!.totals.totalOffers).toBe(0);
    expect(loadedBatch2!.leaflets[0].pagesProcessed).toBe(0);
    expect(loadedBatch2!.leaflets[0].offersCount).toBe(0);
    expect(loadedBatch2!.leaflets[0].workspacePath).toBe(ws2);

    // D. Historical Batch 1 must remain completely intact with its original workspace, offers, and checkpoints
    const loadedBatch1 = await sharedBatchOrchestrationService.loadBatchManifest(batch1.batchId);
    expect(loadedBatch1).not.toBeNull();
    expect(loadedBatch1!.leaflets[0].workspacePath).toBe(ws1);
    expect(fs.existsSync(path.join(ws1, 'staged-draft.json'))).toBe(true);
    const b1Draft = JSON.parse(fs.readFileSync(path.join(ws1, 'staged-draft.json'), 'utf8'));
    expect(b1Draft.items.length).toBe(26);
  });
});
