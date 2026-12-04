import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { createHybridGeminiLiveProvider } from '../../ocr/hybrid/hybridGeminiLiveProvider';
import {
  InMemoryHybridCacheStore,
  mergeRecoveredHalfRawExtractions,
  runHybridPageWorkflow
} from '../../ocr/hybrid/hybridWorkflowOrchestrator';
import { BatchOrchestrationService } from '../batchOrchestrationService';
import {
  GeminiCostLedgerService,
  estimateConservativeGeminiRequestCostUsd,
  sharedGeminiCostLedgerService
} from '../../ocr/geminiCostLedgerService';
import {
  sanitizeTraceDetails,
  sharedLiveActivityTraceService
} from '../../trace/liveActivityTraceService';
import type { HybridExtractionProvider } from '../../../shared/types/hybridExtractionV3';

const TAMIMI_BATCH_ID = 'batch-2026-11-28T12-25-55-56227d';
const REPO_TAMIMI_DIR = path.join(process.cwd(), 'Extracts', 'batches', TAMIMI_BATCH_ID);
const TAMIMI_LEAFLET_FOLDER = 'leaflet-001_tamimi-market-68806915-jeddah';

function makeValidOffer(num: number, yMin = 100, xMin = 100, yMax = 350, xMax = 450, price = 24.99) {
  return {
    offer_number: num,
    arabic_title: `عرض ${num}`,
    english_title: `Test Offer ${num}`,
    brand: 'TestBrand',
    size_text: '1 L',
    promo_badge_text: null,
    assortment_status: 'confirmed_single_sku',
    visible_variant_count: 1,
    assortment_evidence: [],
    is_enumerated_list_complete: true,
    compound_group_id: null,
    shared_caption_text: null,
    item_domain: 'grocery',
    category_slug: 'cooking-oil',
    promo_price: price,
    original_price: price + 10,
    price_basis: 'each',
    price_role_confidence: 'high',
    sale_basis: 'single_unit',
    is_per_weight_pricing: false,
    each_size_value: 1,
    each_size_unit: 'l',
    manufacturer_pack_count: 1,
    retailer_checkout_multibuy_qty: null,
    factory_bonus_paid_qty: null,
    factory_bonus_free_qty: null,
    printed_retailer_sku_codes: [],
    sub_items: [
      {
        sub_item_ref: '1',
        brand_en: 'TestBrand',
        brand_ar: 'تيست',
        product_name_en: `Test Offer ${num}`,
        product_name_ar: `عرض ${num}`,
        variant_or_flavor: null,
        each_size_value: 1,
        each_size_unit: 'l',
        manufacturer_pack_count: 1,
        retailer_checkout_multibuy_qty: null,
        printed_retailer_sku_code: null,
        independent_promo_price: null,
        independent_original_price: null
      }
    ],
    non_grocery_specs: null,
    evidence_conflicts: [],
    confidence: 0.96,
    components: {
      product_graphic_box: [yMin, xMin, yMax - 40, xMax - 80],
      promo_price_box: [yMin + 30, xMax - 75, yMax - 30, xMax],
      original_price_box: null,
      unit_and_size_badge_box: null,
      title_text_box: [yMax - 35, xMin, yMax, xMax]
    }
  };
}

describe('WIFRAN — Tamimi B1 Token Exhaustion, Recovery, Continuation & Trace Hotfix', () => {
  let tmpRoot: string;
  let originalBatchesBaseDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wifran-tamimi-hotfix-'));
    originalBatchesBaseDir = sharedLiveActivityTraceService.getBatchesBaseDir();
  });

  afterEach(() => {
    sharedLiveActivityTraceService.setBatchesBaseDir(originalBatchesBaseDir);
    sharedLiveActivityTraceService.clearMemory();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore Windows handle locks in cleanup
    }
  });

  it('1. Prevents preReservedAuxiliaryId self-collision from clamping primary B1 to 8192 and removes 8192 limit on retry/recovery', async () => {
    const batchesDir = path.join(tmpRoot, 'batches');
    const batchDir = path.join(batchesDir, 'batch-token-limit-check');
    fs.mkdirSync(batchDir, { recursive: true });
    sharedLiveActivityTraceService.setBatchesBaseDir(batchesDir);

    const imgPath = path.join(tmpRoot, 'page.30.png');
    await sharp({ create: { width: 400, height: 600, channels: 3, background: { r: 255, g: 255, b: 255 } } })
      .png()
      .toFile(imgPath);

    const ledgerPath = path.join(batchDir, 'gemini-cost-ledger.json');
    const primaryRes = sharedGeminiCostLedgerService.reserveAuxiliaryBudget({
      batchId: 'batch-token-limit-check',
      estimatedCostUsd: 0.05,
      operationName: 'b1_primary:p30',
      leafletId: 'leaflet-001',
      pageNumber: 30,
      isPrimaryB1: true,
      overallCapUsd: 0.5102,
      explicitLedgerPath: ledgerPath
    });
    expect(primaryRes.allowed).toBe(true);
    expect(primaryRes.budgetCategory).toBe('primary_b1');

    // Previously, isNextB1AttemptAuxiliary matched the caller's own primary pending reservation!
    expect(
      sharedGeminiCostLedgerService.isNextB1AttemptAuxiliary(
        'batch-token-limit-check',
        'leaflet-001',
        30,
        ledgerPath,
        primaryRes.reservationId
      )
    ).toBe(false);

    const capturedConfigs: any[] = [];
    const archiveDir = path.join(tmpRoot, 'archive');
    const provider = createHybridGeminiLiveProvider({
      batchId: 'batch-token-limit-check',
      executionContext: 'isolated_hybrid_workflow',
      featureEnabled: true,
      explicitLiveAuthorization: true,
      model: 'gemini-3.8-flash',
      thinkingLevel: 'MEDIUM',
      tier: 'flex',
      archiveDir,
      vertexClient: {
        vertexai: true,
        models: {
          generateContent: async (req: any) => {
            capturedConfigs.push(req);
            return {
              candidates: [
                {
                  finishReason: 'STOP',
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          validity_start_date: null,
                          validity_end_date: null,
                          ignored_banners: [],
                          offers: [makeValidOffer(1)]
                        })
                      }
                    ]
                  }
                }
              ],
              usageMetadata: {
                promptTokenCount: 5985,
                candidatesTokenCount: 9400,
                thoughtsTokenCount: 3800,
                totalTokenCount: 19185,
                trafficType: 'ON_DEMAND_FLEX'
              }
            };
          }
        }
      }
    });

    const primaryResp = await provider.extractPage({
      batchId: 'batch-token-limit-check',
      requestKind: 'full_page',
      requestPurpose: 'b1_full_page',
      cacheKey: 'tamimi_primary_p30',
      leafletId: 'leaflet-001',
      pageNumber: 30,
      retailer: 'Tamimi Markets',
      imagePath: imgPath,
      promptText: 'Extract page 30',
      explicitLedgerPath: ledgerPath,
      preReservedAuxiliaryId: primaryRes.reservationId
    });

    expect(primaryResp.ok).toBe(true);
    expect(capturedConfigs[0].config.maxOutputTokens).toBe(65_536);
    expect(capturedConfigs[0].config.thinkingConfig.thinkingLevel).toBe('MEDIUM');
    expect(primaryResp.requestedMaxOutputTokens).toBe(65_536);
    expect(primaryResp.effectiveMaxOutputTokens).toBe(65_536);
    expect(primaryResp.offersReturned).toBe(1);
    expect(primaryResp.validationOutcome).toBe('valid');

    // Verify conservative reservation does NOT understate 65,536 exposure down to 8,192 / 12,288 / 16,384
    const full65kEst = estimateConservativeGeminiRequestCostUsd({
      modelId: 'gemini-3.8-flash',
      stageCategory: 'b1_full_page',
      requestPurpose: 'b1_max_tokens_split_half',
      thinkingLevel: 'LOW',
      maxOutputTokens: 65_536,
      promptCharLength: 2400
    });
    expect(full65kEst).toBeGreaterThan(0.24);

    // Primary B1 and recovery share one fixed $2.50 per-leaflet allowance (no separate $0.10 aux cap):
    // Spending $0.10 leaves $2.40 remaining, while spending the full $2.50 exhausts that leaflet cleanly.
    const lowAuxBeforeFullPath = path.join(tmpRoot, 'aux-no-subcap-ledger.json');
    const subcapRemovedRes = sharedGeminiCostLedgerService.reserveAuxiliaryBudget({
      batchId: 'batch-no-aux-subcap',
      estimatedCostUsd: 0.10,
      operationName: 'b2_crop_pass',
      leafletId: 'leaflet-001',
      pageNumber: 30,
      isPrimaryB1: false,
      explicitLedgerPath: lowAuxBeforeFullPath
    });
    expect(subcapRemovedRes.allowed).toBe(true);
    expect(
      sharedGeminiCostLedgerService.getAuxiliaryBudgetStatus('batch-no-aux-subcap', {
        explicitLedgerPath: lowAuxBeforeFullPath
      }).auxiliaryRemainingUsd
    ).toBeCloseTo(2.4, 6);

    const exhaustedAuxLedgerPath = path.join(tmpRoot, 'exhausted-aux-ledger.json');
    const exhaustAuxRes = sharedGeminiCostLedgerService.reserveLeafletBudget({
      batchId: 'batch-token-limit-check',
      estimatedCostUsd: 2.50,
      operationName: 'exhaust_leaflet_p30',
      leafletId: 'leaflet-001',
      pageNumber: 30,
      isPrimaryB1: false,
      explicitLedgerPath: exhaustedAuxLedgerPath
    });
    expect(exhaustAuxRes.allowed).toBe(true);
    expect(
      sharedGeminiCostLedgerService.getLeafletBudgetStatus({
        batchId: 'batch-token-limit-check',
        leafletId: 'leaflet-001',
        explicitLedgerPath: exhaustedAuxLedgerPath
      }).remainingUsd
    ).toBe(0);

    // Separate unexhausted leaflet (leaflet-002) still dispatches primary B1 with full 65,536 maxOutputTokens
    const p32PrimaryResp = await provider.extractPage({
      batchId: 'batch-token-limit-check',
      requestKind: 'full_page',
      requestPurpose: 'b1_full_page',
      cacheKey: 'tamimi_primary_p32_after_other_leaflet_exhausted',
      leafletId: 'leaflet-002',
      pageNumber: 32,
      retailer: 'Tamimi Markets',
      imagePath: imgPath,
      promptText: 'Extract page 32',
      explicitLedgerPath: exhaustedAuxLedgerPath
    });
    expect(p32PrimaryResp.ok).toBe(true);
    expect(p32PrimaryResp.effectiveMaxOutputTokens).toBe(65_536);

    // Split-half recovery with remaining per-leaflet balance: test conservative token fitting when near $2.50
    expect(fs.existsSync(REPO_TAMIMI_DIR)).toBe(true);
    const tamimiCopyLedgerPath = path.join(tmpRoot, 'tamimi-ledger.json');
    const preResumeLedger = JSON.parse(fs.readFileSync(path.join(REPO_TAMIMI_DIR, 'gemini-cost-ledger.json'), 'utf8'));
    preResumeLedger.entries = preResumeLedger.entries.slice(0, 3);
    fs.writeFileSync(tamimiCopyLedgerPath, JSON.stringify(preResumeLedger, null, 2));

    // Seed prior leaflet spend so remaining allowance is exactly $0.06891588 of $2.50
    sharedGeminiCostLedgerService.reserveLeafletBudget({
      batchId: TAMIMI_BATCH_ID,
      leafletId: 'leaflet-001',
      estimatedCostUsd: 2.5 - 0.06891588 - (preResumeLedger.entries.reduce((s: number, e: any) => s + (e.measuredCostUsd || 0), 0)),
      operationName: 'seed_near_250_limit',
      explicitLedgerPath: tamimiCopyLedgerPath
    });

    const statusBeforeResume = sharedGeminiCostLedgerService.getLeafletBudgetStatus({
      batchId: TAMIMI_BATCH_ID,
      leafletId: 'leaflet-001',
      explicitLedgerPath: tamimiCopyLedgerPath
    });
    expect(statusBeforeResume.remainingUsd).toBeCloseTo(0.06891588, 6);

    const splitResp = await provider.extractPage({
      batchId: TAMIMI_BATCH_ID,
      requestKind: 'full_page',
      requestPurpose: 'b1_max_tokens_split_half',
      recoveryParentRequestId: `${TAMIMI_BATCH_ID}:leaflet-001:p30:b1_full_page:att1:74b5ad71`,
      recoveryRegionLabel: 'bottom_half',
      thinkingLevelOverride: 'LOW',
      maxOutputTokensOverride: 65_536,
      cacheKey: 'tamimi_split_bottom',
      leafletId: 'leaflet-001',
      pageNumber: 30,
      retailer: 'Tamimi Markets',
      imagePath: imgPath,
      promptText: 'Extract bottom half',
      explicitLedgerPath: tamimiCopyLedgerPath
    });

    expect(splitResp.ok).toBe(true);
    const dispatchedSplitMaxOut = capturedConfigs[capturedConfigs.length - 1].config.maxOutputTokens;
    expect(dispatchedSplitMaxOut).toBeGreaterThanOrEqual(12_288);
    expect(dispatchedSplitMaxOut).toBeLessThan(65_536);
    expect(dispatchedSplitMaxOut).not.toBe(8_192);
    expect(capturedConfigs[capturedConfigs.length - 1].config.thinkingConfig.thinkingLevel).toBe('LOW');
    const rawArchived = JSON.parse(fs.readFileSync(splitResp.rawArchivePath!, 'utf8'));
    expect(rawArchived.effectiveMaxOutputTokens).toBe(dispatchedSplitMaxOut);
    expect(rawArchived.thinkingLevel).toBe('LOW');

    // If remaining per-leaflet budget is below a safe useful token threshold (< 12,288 tokens), defer without API dispatch!
    const lowAuxDir = path.join(tmpRoot, 'low-aux-isolated');
    fs.mkdirSync(lowAuxDir, { recursive: true });
    const lowAuxLedgerPath = path.join(lowAuxDir, 'low-aux-ledger.json');
    sharedGeminiCostLedgerService.reserveLeafletBudget({
      batchId: 'batch-token-limit-check-low',
      estimatedCostUsd: 2.495,
      operationName: 'prior_leaflet_spend',
      leafletId: 'leaflet-001',
      pageNumber: 30,
      isPrimaryB1: false,
      explicitLedgerPath: lowAuxLedgerPath
    });
    const callsBeforeDefer = capturedConfigs.length;
    const deferredResp = await provider.extractPage({
      batchId: 'batch-token-limit-check-low',
      requestKind: 'full_page',
      requestPurpose: 'b1_max_tokens_split_half',
      recoveryRegionLabel: 'bottom_half',
      thinkingLevelOverride: 'LOW',
      maxOutputTokensOverride: 65_536,
      cacheKey: 'tamimi_split_deferred',
      leafletId: 'leaflet-001',
      pageNumber: 30,
      retailer: 'Tamimi Markets',
      imagePath: imgPath,
      promptText: 'Extract bottom half deferred',
      explicitLedgerPath: lowAuxLedgerPath
    });
    expect(deferredResp.ok).toBe(false);
    expect(deferredResp.errorCode).toBe('LEAFLET_AI_CAP_EXCEEDED');
    expect(capturedConfigs.length).toBe(callsBeforeDefer);
  });

  it('2. Fixes bounded split-half recovery prompt on real Tamimi page.30.png, remaps Row 2/Bottom coords, and reuses valid recovery artifacts', async () => {
    const page30Png = path.join(REPO_TAMIMI_DIR, 'workspaces', TAMIMI_LEAFLET_FOLDER, 'pages', 'page.30.png');
    if (!fs.existsSync(page30Png)) {
      return;
    }

    const workDir = path.join(tmpRoot, 'split-replay');
    fs.mkdirSync(workDir, { recursive: true });
    const cpPath = path.join(workDir, 'page_30.checkpoint.json');
    const capturedCalls: Array<{
      purpose: string;
      region?: string | null;
      prompt: string;
      imagePath: string;
      thinking?: string;
      maxOut?: number;
      width?: number;
      height?: number;
    }> = [];

    const fullErrRaw = JSON.parse(
      fs.readFileSync(
        path.join(
          REPO_TAMIMI_DIR,
          'workspaces',
          TAMIMI_LEAFLET_FOLDER,
          'hybrid_v3_archive',
          '74b5ad7133d5a997f9a021854b25e2b4b8be0fe08170d45e45c6fa5f7c0c7f2c_page_error.raw.json'
        ),
        'utf8'
      )
    );

    let failBottomFirstRun = true;
    const provider: HybridExtractionProvider = {
      providerId: 'mock-tamimi-split',
      isOfflineOrMock: true,
      model: 'gemini-3.8-flash',
      tier: 'flex',
      thinkingLevel: 'MEDIUM',
      async extractPage(req) {
        const meta = await sharp(req.imagePath).metadata();
        capturedCalls.push({
          purpose: req.requestPurpose || 'b1_full_page',
          region: req.recoveryRegionLabel,
          prompt: req.promptText,
          imagePath: req.imagePath,
          thinking: req.thinkingLevelOverride || 'MEDIUM',
          maxOut: req.maxOutputTokensOverride || 65_536,
          width: meta.width,
          height: meta.height
        });

        if (req.requestPurpose !== 'b1_max_tokens_split_half') {
          return {
            ok: false,
            errorCode: 'GEMINI_FINISH_REASON_MAX_TOKENS',
            errorMessage: fullErrRaw.errorMessage,
            finishReason: 'MAX_TOKENS',
            durationMs: 1200,
            usageReported: true,
            usage: fullErrRaw.usageMetadataRaw,
            costUsdOverride: 0.01757812
          };
        }

        if (req.recoveryRegionLabel === 'top_half') {
          return {
            ok: true,
            finishReason: 'STOP',
            durationMs: 900,
            usageReported: true,
            usage: { promptTokenCount: 6000, candidatesTokenCount: 3200, thoughtsTokenCount: 900, totalTokenCount: 10100 },
            costUsdOverride: 0.0099,
            parsedJson: {
              validity_start_date: null,
              validity_end_date: null,
              ignored_banners: [],
              offers: [
                makeValidOffer(1, 180, 30, 480, 230, 39.99), // Row 1
                makeValidOffer(2, 515, 30, 810, 230, 43.99), // Row 2 (> 500 in cropped top_half!)
                makeValidOffer(3, 852, 30, 980, 230, 34.99)  // Straddling Row 3 in overlap [460..540]
              ]
            }
          };
        }

        if (failBottomFirstRun) {
          return {
            ok: false,
            errorCode: 'HYBRID_PROVIDER_ERROR',
            errorMessage: 'Simulated transient failure on bottom_half',
            finishReason: 'STOP',
            durationMs: 500,
            costUsdOverride: 0
          };
        }

        return {
          ok: true,
          finishReason: 'STOP',
          durationMs: 950,
          usageReported: true,
          usage: { promptTokenCount: 6000, candidatesTokenCount: 3800, thoughtsTokenCount: 1100, totalTokenCount: 10900 },
          costUsdOverride: 0.0114,
          parsedJson: {
            validity_start_date: null,
            validity_end_date: null,
            ignored_banners: [],
            offers: [
              // Same straddling Row 3 item near top of bottom_half (maps to [460..529])
              makeValidOffer(1, 0, 30, 128, 230, 34.99),
              makeValidOffer(2, 420, 30, 680, 230, 69.99)
            ]
          }
        };
      },
      async extractCardCrop() {
        return { ok: true, durationMs: 1, parsedJson: { offers: [] } };
      }
    };

    const cacheStore = new InMemoryHybridCacheStore();

    // Run 1: Full page fails MAX_TOKENS -> top_half succeeds (and persists valid artifact to checkpoint) -> bottom_half fails
    const run1 = await runHybridPageWorkflow({
      executionContext: 'isolated_hybrid_workflow',
      explicitAuthorization: true,
      featureEnabled: true,
      runId: 'tamimi_split_r1',
      batchId: 'batch-split-replay',
      explicitLedgerPath: path.join(workDir, 'ledger.json'),
      leafletId: 'leaflet-001',
      pageNumber: 30,
      retailer: 'Tamimi Markets',
      pageAssetPath: page30Png,
      pageImagePath: page30Png,
      cropOutputDir: path.join(workDir, 'crops'),
      checkpointPath: cpPath,
      disablePageContextVerification: true,
      provider,
      cacheStore
    });
    expect(run1.ok).toBe(false);
    expect(capturedCalls).toHaveLength(3);

    const topCall = capturedCalls[1];
    expect(topCall.purpose).toBe('b1_max_tokens_split_half');
    expect(topCall.region).toBe('top_half');
    expect(topCall.thinking).toBe('LOW');
    expect(topCall.maxOut).toBeGreaterThanOrEqual(12_288);
    expect(topCall.maxOut).toBeLessThanOrEqual(65_536);
    expect(topCall.width).toBe(3305);
    expect(topCall.height).toBe(Math.round(0.54 * 4677)); // 54% height horizontal slice
    // Critical prompt fix: when sending an already-cropped half image, prompt MUST NOT include normalized [0, 0, ...] box bounds
    expect(topCall.prompt).toContain('ENTIRE attached cropped image');
    expect(topCall.prompt).not.toContain('[0,');

    // Run 2 (new in-memory cacheStore, simulating process restart / resume):
    // top_half MUST be reused from checkpoint recoverySplitResults without another API call!
    failBottomFirstRun = false;
    capturedCalls.length = 0;
    const run2 = await runHybridPageWorkflow({
      executionContext: 'isolated_hybrid_workflow',
      explicitAuthorization: true,
      featureEnabled: true,
      runId: 'tamimi_split_r2',
      batchId: 'batch-split-replay',
      explicitLedgerPath: path.join(workDir, 'ledger.json'),
      leafletId: 'leaflet-001',
      pageNumber: 30,
      retailer: 'Tamimi Markets',
      pageAssetPath: page30Png,
      pageImagePath: page30Png,
      cropOutputDir: path.join(workDir, 'crops'),
      checkpointPath: cpPath,
      disablePageContextVerification: true,
      provider,
      cacheStore: new InMemoryHybridCacheStore()
    });

    expect(run2.abortedReason).toBeNull();
    expect(run2.ok).toBe(true);
    expect(run2.recoveryApplied?.triggered).toBe(true);
    // Resumes directly into outstanding bottom_half split recovery WITHOUT repeating full-page B1!
    expect(capturedCalls.map((c) => `${c.purpose}:${c.region || 'full'}`)).toEqual([
      'b1_max_tokens_split_half:bottom_half'
    ]);
    // Dispatched split-half token ceiling fits safely within remaining auxiliary allowance without restoring 8,192
    expect(capturedCalls[0].maxOut).toBeGreaterThanOrEqual(12_288);
    expect(capturedCalls[0].maxOut).toBeLessThanOrEqual(65_536);
    // 3 offers from top + 1 deduplicated overlap + 1 bottom = 4 distinct offers
    expect(run2.totalSourceCards).toBe(4);

    // Compound tiers near overlap seam with different prices must not be spuriously merged
    const compoundMerged = mergeRecoveredHalfRawExtractions(
      {
        offers: [
          {
            ...makeValidOffer(1, 800, 300, 960, 480, 10.99),
            compound_group_id: 'aljameel_oil'
          }
        ]
      },
      {
        offers: [
          {
            ...makeValidOffer(1, 0, 300, 180, 480, 34.99),
            compound_group_id: 'aljameel_oil'
          }
        ]
      }
    );
    expect(compoundMerged.offers).toHaveLength(2);
  }, 15000);

  it('3. Continues remaining pages when Page 30 fails, exposes partial completion, allows Page 32 offers into Stage 3, and resumes Page 30 cleanly', async () => {
    const batchesDir = path.join(tmpRoot, 'batches');
    const svc = new BatchOrchestrationService(batchesDir);
    sharedLiveActivityTraceService.setBatchesBaseDir(batchesDir);

    const dummyPdf = path.join(tmpRoot, 'tamimi-sim.pdf');
    fs.writeFileSync(dummyPdf, '%PDF-1.4\n%%EOF');

    const created = await svc.createBatch({
      files: [
        {
          path: dummyPdf,
          name: 'tamimi-market-68806915-jeddah.pdf',
          sizeBytes: fs.statSync(dummyPdf).size,
          contentFingerprint: 'tamimi-fp-test',
          pageCount: 59,
          pagesToProcess: [30, 32],
          pageSelectionMode: 'specific',
          metadata: {
            supermarketId: 'sm-tamimi',
            supermarketName: 'Tamimi Markets',
            offerStartDate: '2026-11-25',
            offerEndDate: '2026-12-01',
            locationScope: 'city',
            cityId: 'city-jeddah',
            locationLabel: 'Jeddah',
            metadataStatus: 'operator_verified',
            verified: true
          }
        }
      ],
      executionMode: 'flex',
      extractionPipelineMode: 'hybrid_v3',
      model: 'gemini-3.8-flash',
      approvedMaxBudgetUsd: 0.5102,
      autoRunCatalogMatching: false
    });

    const wsDir = created.leaflets[0].workspacePath;
    fs.mkdirSync(path.join(wsDir, 'pages'), { recursive: true });
    for (const p of [30, 32]) {
      await sharp({ create: { width: 400, height: 600, channels: 3, background: { r: 255, g: 255, b: 255 } } })
        .png()
        .toFile(path.join(wsDir, 'pages', `page.${p}.png`));
    }

    let failPage30 = true;
    const attemptedPagesRun1: number[] = [];
    const attemptedPagesRun2: number[] = [];

    const makeProvider = (attemptedArr: number[]): HybridExtractionProvider => ({
      providerId: 'mock-page-continuation',
      isOfflineOrMock: true,
      model: 'gemini-3.8-flash',
      tier: 'flex',
      thinkingLevel: 'MEDIUM',
      async extractPage(req) {
        if (req.requestPurpose !== 'b1_max_tokens_split_half') {
          attemptedArr.push(req.pageNumber);
        }
        if (req.pageNumber === 30 && failPage30) {
          return {
            ok: false,
            finishReason: 'MAX_TOKENS',
            errorCode: 'GEMINI_FINISH_REASON_MAX_TOKENS',
            errorMessage: 'Simulated MAX_TOKENS on page 30',
            durationMs: 400,
            usageReported: true,
            usage: { promptTokenCount: 5000, candidatesTokenCount: 4500, thoughtsTokenCount: 3600, totalTokenCount: 13100 },
            costUsdOverride: 0.017
          };
        }
        return {
          ok: true,
          finishReason: 'STOP',
          durationMs: 300,
          usageReported: true,
          usage: { promptTokenCount: 5000, candidatesTokenCount: 3000, thoughtsTokenCount: 1000, totalTokenCount: 9000 },
          costUsdOverride: 0.011,
          parsedJson: {
            validity_start_date: null,
            validity_end_date: null,
            ignored_banners: [],
            offers: [makeValidOffer(1), makeValidOffer(2, 400, 100, 650, 450, 19.99)]
          }
        };
      },
      async extractCardCrop() {
        return { ok: true, durationMs: 1, parsedJson: { offers: [] } };
      }
    });

    // Run 1: Page 30 fails, Page 32 MUST still execute and succeed!
    const partialManifest = await svc.startBatchExtraction(created.batchId, {
      hybridV3ExplicitAuthorization: true,
      hybridV3FeatureEnabled: true,
      hybridV3ExplicitLiveAuthorization: true,
      hybridV3Provider: makeProvider(attemptedPagesRun1),
      skipPdfRenderIfPagesExist: true,
      autoRunCatalogMatching: false
    });

    expect(attemptedPagesRun1).toEqual([30, 32]);
    expect(partialManifest.status).toBe('completed_with_errors');
    expect(partialManifest.leaflets[0].extractionStatus).toBe('partially_extracted');
    expect(partialManifest.leaflets[0].pagesProcessed).toBe(1);
    expect(partialManifest.leaflets[0].offersCount).toBe(2);
    expect(partialManifest.leaflets[0].failedPageNumbers).toEqual([30]);
    expect(partialManifest.leaflets[0].error).toContain('30');

    // Completed page 32 offers are immediately available in unified preview
    const unifiedPartial = await svc.getUnifiedBatchOffers(created.batchId);
    expect(unifiedPartial).toHaveLength(2);
    expect(unifiedPartial.every((o) => o.sourcePage === 32)).toBe(true);

    // Run 2: Resume ONLY retries Page 30, skipping already-completed Page 32!
    failPage30 = false;
    const finalManifest = await svc.resumeBatch(created.batchId, {
      hybridV3ExplicitAuthorization: true,
      hybridV3FeatureEnabled: true,
      hybridV3ExplicitLiveAuthorization: true,
      hybridV3Provider: makeProvider(attemptedPagesRun2),
      skipPdfRenderIfPagesExist: true,
      autoRunCatalogMatching: false
    });

    expect(attemptedPagesRun2).toEqual([30]);
    expect(finalManifest.status).toBe('completed');
    expect(finalManifest.leaflets[0].status).toBe('completed');
    expect(finalManifest.leaflets[0].extractionStatus).toBe('completed');
    expect(finalManifest.leaflets[0].pagesProcessed).toBe(2);
    expect(finalManifest.leaflets[0].offersCount).toBe(4);
    expect(finalManifest.leaflets[0].failedPageNumbers).toBeUndefined();
  });

  it('4. Preserves numerical token & limit statistics in Live Activity Trace while redacting real credentials and exporting consistent telemetry', async () => {
    const batchesDir = path.join(tmpRoot, 'batches');
    const testBatchId = 'batch-trace-allowlist-01';
    const batchDir = path.join(batchesDir, testBatchId);
    fs.mkdirSync(batchDir, { recursive: true });
    sharedLiveActivityTraceService.setBatchesBaseDir(batchesDir);

    const sanitized = sanitizeTraceDetails({
      promptTokens: 5985,
      outputTokens: 4511,
      thinkingTokens: 3667,
      cachedTokens: 0,
      totalTokens: 14163,
      requestedMaxOutputTokens: 65536,
      effectiveMaxOutputTokens: 65536,
      apiKey: 'AIzaSyDummyKey123',
      bearerToken: 'Bearer secret_abc',
      headers: {
        authorization: 'Bearer header_secret',
        'x-goog-api-key': 'secret_header_key'
      },
      promptTokensDetails: [
        { modality: 'IMAGE', tokenCount: 1092 },
        { modality: 'TEXT', tokenCount: 4893 }
      ]
    });

    expect(sanitized.promptTokens).toBe(5985);
    expect(sanitized.outputTokens).toBe(4511);
    expect(sanitized.thinkingTokens).toBe(3667);
    expect(sanitized.cachedTokens).toBe(0);
    expect(sanitized.totalTokens).toBe(14163);
    expect(sanitized.requestedMaxOutputTokens).toBe(65536);
    expect(sanitized.effectiveMaxOutputTokens).toBe(65536);
    expect(sanitized.promptTokensDetails[0].tokenCount).toBe(1092);
    expect(sanitized.apiKey).toBe('[REDACTED_CREDENTIAL]');
    expect(sanitized.bearerToken).toBe('[REDACTED_CREDENTIAL]');
    expect(sanitized.headers.authorization).toBe('[REDACTED_CREDENTIAL]');
    expect(sanitized.headers['x-goog-api-key']).toBe('[REDACTED_CREDENTIAL]');

    // End-to-end provider call -> persisted JSONL -> exported JSON -> cost ledger consistency
    const imgPath = path.join(tmpRoot, 'p32.png');
    await sharp({ create: { width: 300, height: 400, channels: 3, background: { r: 255, g: 255, b: 255 } } })
      .png()
      .toFile(imgPath);

    const ledgerPath = path.join(batchDir, 'gemini-cost-ledger.json');
    const provider = createHybridGeminiLiveProvider({
      batchId: testBatchId,
      executionContext: 'isolated_hybrid_workflow',
      featureEnabled: true,
      explicitLiveAuthorization: true,
      model: 'gemini-3.8-flash',
      thinkingLevel: 'MEDIUM',
      tier: 'flex',
      vertexClient: {
        vertexai: true,
        models: {
          generateContent: async () => ({
            candidates: [
              {
                finishReason: 'STOP',
                content: { parts: [{ text: '{invalid_json' }] }
              }
            ],
            usageMetadata: {
              promptTokenCount: 4200,
              candidatesTokenCount: 1100,
              thoughtsTokenCount: 800,
              cachedContentTokenCount: 200,
              totalTokenCount: 6100,
              trafficType: 'ON_DEMAND_FLEX'
            }
          })
        }
      }
    });

    // Response succeeds at API transport level (STOP) but fails JSON validation!
    const badJsonResp = await provider.extractPage({
      batchId: testBatchId,
      requestKind: 'full_page',
      requestPurpose: 'b1_full_page',
      logicalRequestId: 'b1_page_32_primary',
      cacheKey: 'trace_p32_invalid_json',
      leafletId: 'leaflet-001',
      pageNumber: 32,
      retailer: 'Tamimi Markets',
      imagePath: imgPath,
      promptText: 'Extract page 32',
      explicitLedgerPath: ledgerPath
    });

    expect(badJsonResp.ok).toBe(false);
    expect(badJsonResp.validationOutcome).toBe('rejected_json_parse');

    const jsonlRaw = fs.readFileSync(path.join(batchDir, 'live-activity-trace.jsonl'), 'utf8');
    const jsonExport = JSON.parse(sharedLiveActivityTraceService.exportTrace(testBatchId, 'json'));
    const jsonlExport = sharedLiveActivityTraceService.exportTrace(testBatchId, 'jsonl');

    expect(jsonlExport.trim()).toBe(jsonlRaw.trim());
    const respEv = jsonExport.find((e: any) => e.eventType === 'api_response_received');
    expect(respEv).toBeDefined();
    expect(respEv.details.logicalRequestId).toBe('b1_page_32_primary');
    expect(respEv.details.requestedMaxOutputTokens).toBe(65536);
    expect(respEv.details.effectiveMaxOutputTokens).toBe(65536);
    expect(respEv.details.promptTokens).toBe(4200);
    expect(respEv.details.outputTokens).toBe(1100);
    expect(respEv.details.thinkingTokens).toBe(800);
    expect(respEv.details.cachedTokens).toBe(200);
    expect(respEv.details.totalTokens).toBe(6100);
    expect(respEv.details.apiCompleted).toBe(true);
    expect(respEv.details.finishReason).toBe('STOP');
    expect(respEv.details.validationOutcome).toBe('rejected_json_parse');
    expect(respEv.details.provider).toBe('vertex_ai');
    expect(respEv.details.reportedTier).toBe('flex');

    const summary = sharedGeminiCostLedgerService.computeCostSummary({
      batchId: testBatchId,
      explicitLedgerPath: ledgerPath
    });
    expect(summary.totalInputTokens).toBe(4200);
    expect(summary.totalOutputTokens).toBe(1100);
    expect(summary.totalThinkingTokens).toBe(800);
    expect(summary.totalCachedInputTokens).toBe(200);
    expect(summary.totalMeasuredCostUsd).toBeCloseTo(respEv.details.costUsd, 8);
  });

  it('5. Activates durable batch-level financial integrity hold on settlement persistence failure across restarts', async () => {
    const batchesDir = path.join(tmpRoot, 'batches-integrity');
    const batchDir = path.join(batchesDir, 'batch-integrity-hold');
    fs.mkdirSync(batchDir, { recursive: true });
    const ledgerPath = path.join(batchDir, 'gemini-cost-ledger.json');

    const imgPath = path.join(tmpRoot, 'page.32.png');
    await sharp({ create: { width: 300, height: 400, channels: 3, background: { r: 255, g: 255, b: 255 } } })
      .png()
      .toFile(imgPath);

    let apiCalls = 0;
    const provider = createHybridGeminiLiveProvider({
      batchId: 'batch-integrity-hold',
      executionContext: 'isolated_hybrid_workflow',
      featureEnabled: true,
      explicitLiveAuthorization: true,
      model: 'gemini-3.8-flash',
      thinkingLevel: 'MEDIUM',
      tier: 'flex',
      archiveDir: path.join(tmpRoot, 'archive-integrity'),
      vertexClient: {
        vertexai: true,
        models: {
          generateContent: async () => {
            apiCalls++;
            return {
              candidates: [
                {
                  finishReason: 'STOP',
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          validity_start_date: null,
                          validity_end_date: null,
                          ignored_banners: [],
                          offers: [makeValidOffer(1)]
                        })
                      }
                    ]
                  }
                }
              ],
              usageMetadata: {
                promptTokenCount: 1000,
                candidatesTokenCount: 500,
                thoughtsTokenCount: 200,
                totalTokenCount: 1700,
                trafficType: 'ON_DEMAND_FLEX'
              }
            };
          }
        }
      }
    });

    const spy = vi
      .spyOn(sharedGeminiCostLedgerService, 'recordEntries')
      .mockImplementationOnce(() => {
        throw new Error('SIMULATED_DISK_ENOSPC_SETTLEMENT_ERROR');
      });

    await expect(
      provider.extractPage({
        batchId: 'batch-integrity-hold',
        requestKind: 'full_page',
        requestPurpose: 'b1_full_page',
        cacheKey: 'hold_trigger_p30',
        leafletId: 'leaflet-001',
        pageNumber: 30,
        retailer: 'Tamimi Markets',
        imagePath: imgPath,
        promptText: 'Extract page 30',
        overallCapUsd: 1.0,
        explicitLedgerPath: ledgerPath
      })
    ).rejects.toThrow(/SIMULATED_DISK_ENOSPC_SETTLEMENT_ERROR/);
    spy.mockRestore();
    expect(apiCalls).toBe(1);

    // Durable sentinel & integrity hold exist on disk and survive fresh service instance ("process restart")
    expect(fs.existsSync(sharedGeminiCostLedgerService.resolveIntegrityHoldPath('batch-integrity-hold', ledgerPath))).toBe(true);
    const restartedLedgerSvc = new GeminiCostLedgerService(batchesDir);
    const statusAfterRestart = restartedLedgerSvc.getAuxiliaryBudgetStatus('batch-integrity-hold', {
      overallCapUsd: 1.0,
      explicitLedgerPath: ledgerPath
    });
    expect(statusAfterRestart.ledgerIntegrityValid).toBe(false);
    expect(statusAfterRestart.ledgerIntegrityError).toContain('FINANCIAL_INTEGRITY_HOLD');

    // Even a tiny $0.001 request with ample overall/auxiliary budget MUST be blocked after restart!
    const blockedTinyPrimary = restartedLedgerSvc.reserveAuxiliaryBudget({
      batchId: 'batch-integrity-hold',
      estimatedCostUsd: 0.001,
      operationName: 'b1_primary:p32',
      leafletId: 'leaflet-001',
      pageNumber: 32,
      isPrimaryB1: true,
      overallCapUsd: 1.0,
      explicitLedgerPath: ledgerPath
    });
    expect(blockedTinyPrimary.allowed).toBe(false);
    expect(blockedTinyPrimary.blockedBy).toBe('ledger_corrupt');

    const p32AfterHold = await provider.extractPage({
      batchId: 'batch-integrity-hold',
      requestKind: 'full_page',
      requestPurpose: 'b1_full_page',
      cacheKey: 'p32_under_hold',
      leafletId: 'leaflet-001',
      pageNumber: 32,
      retailer: 'Tamimi Markets',
      imagePath: imgPath,
      promptText: 'Extract page 32',
      overallCapUsd: 1.0,
      explicitLedgerPath: ledgerPath
    });
    expect(p32AfterHold.ok).toBe(false);
    expect(p32AfterHold.errorMessage).toContain('FINANCIAL_INTEGRITY_HOLD');
    expect(apiCalls).toBe(1);

    // Restoring financial integrity clears the hold cleanly
    restartedLedgerSvc.clearFinancialIntegrityHold('batch-integrity-hold', ledgerPath);
    const statusRestored = restartedLedgerSvc.getAuxiliaryBudgetStatus('batch-integrity-hold', {
      overallCapUsd: 1.0,
      explicitLedgerPath: ledgerPath
    });
    expect(statusRestored.ledgerIntegrityValid).toBe(true);
    const tinyAfterRestore = restartedLedgerSvc.reserveAuxiliaryBudget({
      batchId: 'batch-integrity-hold',
      estimatedCostUsd: 0.001,
      operationName: 'b1_primary:p32',
      leafletId: 'leaflet-001',
      pageNumber: 32,
      isPrimaryB1: true,
      overallCapUsd: 1.0,
      explicitLedgerPath: ledgerPath
    });
    expect(tinyAfterRestore.allowed).toBe(true);
  });

  it('6. Handles legacy Tamimi page_30 checkpoint without recoverySplitResults, rejects incompatible STOP archive, reuses compatible archive, defers safely on $0.01423414 aux remaining, and fixes latestSessionCostUsd ($0.02914948)', async () => {
    if (!fs.existsSync(REPO_TAMIMI_DIR)) return;

    const copyBatchDir = path.join(tmpRoot, 'tamimi-legacy-copy');
    const copyWsDir = path.join(copyBatchDir, 'workspaces', TAMIMI_LEAFLET_FOLDER);
    const copyCpDir = path.join(copyWsDir, 'hybrid_v3_checkpoints');
    const copyArchDir = path.join(copyWsDir, 'hybrid_v3_archive');
    fs.mkdirSync(copyCpDir, { recursive: true });
    fs.mkdirSync(copyArchDir, { recursive: true });

    const copyLedgerPath = path.join(copyBatchDir, 'gemini-cost-ledger.json');
    fs.copyFileSync(path.join(REPO_TAMIMI_DIR, 'gemini-cost-ledger.json'), copyLedgerPath);
    const copyCpPath = path.join(copyCpDir, 'page_30.checkpoint.json');
    fs.copyFileSync(
      path.join(REPO_TAMIMI_DIR, 'workspaces', TAMIMI_LEAFLET_FOLDER, 'hybrid_v3_checkpoints', 'page_30.checkpoint.json'),
      copyCpPath
    );
    const srcArchDir = path.join(REPO_TAMIMI_DIR, 'workspaces', TAMIMI_LEAFLET_FOLDER, 'hybrid_v3_archive');
    for (const f of fs.readdirSync(srcArchDir)) {
      fs.copyFileSync(path.join(srcArchDir, f), path.join(copyArchDir, f));
    }
    const page30Png = path.join(REPO_TAMIMI_DIR, 'workspaces', TAMIMI_LEAFLET_FOLDER, 'pages', 'page.30.png');

    // A) Verify informational stage breakdown and $2.50 per-leaflet balance on copied Tamimi ledger
    const summary = sharedGeminiCostLedgerService.computeCostSummary({
      batchId: TAMIMI_BATCH_ID,
      explicitLedgerPath: copyLedgerPath
    });
    expect(summary.totalMeasuredCostUsd).toBeCloseTo(0.07781172, 6);
    expect(summary.priorSessionsCostUsd).toBeCloseTo(0.04866224, 6);
    expect(summary.latestSessionCostUsd).toBeCloseTo(0.02914948, 6);
    expect(summary.auxiliaryAiSpentUsd).toBeCloseTo(0.03373986, 6);
    expect(summary.auxiliaryAiReservedOrUncertainUsd).toBeCloseTo(0.052026, 6);
    const tamimiLeafletStatus = sharedGeminiCostLedgerService.getLeafletBudgetStatus({
      batchId: TAMIMI_BATCH_ID,
      leafletId: 'leaflet-001',
      explicitLedgerPath: copyLedgerPath
    });
    expect(tamimiLeafletStatus.capUsd).toBe(2.5);
    expect(tamimiLeafletStatus.remainingUsd).toBeGreaterThan(2.35);

    // Seed remaining allowance to $0.01423414 on a dedicated defer copy to test < 12,288 token deferral cleanly
    const deferOnlyDir = path.join(copyWsDir, 'defer-only');
    fs.mkdirSync(deferOnlyDir, { recursive: true });
    const deferOnlyLedgerPath = path.join(deferOnlyDir, 'defer-only-ledger.json');
    fs.copyFileSync(copyLedgerPath, deferOnlyLedgerPath);
    sharedGeminiCostLedgerService.reserveLeafletBudget({
      batchId: TAMIMI_BATCH_ID,
      leafletId: 'leaflet-001',
      estimatedCostUsd: Number((tamimiLeafletStatus.remainingUsd - 0.01423414).toFixed(8)),
      operationName: 'seed_near_250_for_defer',
      explicitLedgerPath: deferOnlyLedgerPath
    });

    // B) Resuming copied legacy page_30.checkpoint.json must enter split recovery directly,
    // reject legacy incompatible ffd64842 (STOP without recoveryRegion/compatible prompt),
    // and defer cleanly because $0.01423414 remaining cannot fund >= 12,288 split tokens.
    let apiCalls = 0;
    const provider: HybridExtractionProvider = {
      providerId: 'mock-tamimi-legacy',
      isOfflineOrMock: true,
      model: 'gemini-3.8-flash',
      tier: 'flex',
      thinkingLevel: 'MEDIUM',
      async extractPage() {
        apiCalls++;
        return { ok: false, durationMs: 0 };
      },
      async extractCardCrop() {
        return { ok: true, durationMs: 0, parsedJson: { offers: [] } };
      }
    };

    const deferredRes = await runHybridPageWorkflow({
      executionContext: 'isolated_hybrid_workflow',
      explicitAuthorization: true,
      featureEnabled: true,
      runId: 'tamimi_legacy_resume_defer',
      batchId: TAMIMI_BATCH_ID,
      explicitLedgerPath: deferOnlyLedgerPath,
      leafletId: 'leaflet-001',
      pageNumber: 30,
      retailer: 'Tamimi Markets',
      pageAssetPath: page30Png,
      pageImagePath: page30Png,
      cropOutputDir: path.join(copyWsDir, 'crops', 'hybrid_v3', 'page_30'),
      checkpointPath: copyCpPath,
      disablePageContextVerification: true,
      provider
    });

    expect(apiCalls).toBe(0);
    expect(deferredRes.ok).toBe(false);
    expect(deferredRes.abortedReason).toContain('LEAFLET_AI_CAP_EXCEEDED');
    expect(deferredRes.abortedReason).toContain('Split-half recovery (top) deferred');

    // C) Negative & positive provenance tests for archived split-half recovery reuse:
    // 1. Archive with missing provenance OR only base B1 promptSha256 OR wrong lineage MUST NOT be reused (retained on disk).
    // 2. Archive with complete positively established provenance IS discovered and reused at $0.00 cost.
    const { createHash } = await import('crypto');
    const { GeminiExtractionCacheService } = await import('../../ocr/geminiExtractionCacheService');
    const { generateHybridRegionCrop } = await import('../../ocr/hybrid/hybridCropGenerator');
    const { buildV3PageExtractionSystemPrompt, getV3PromptAndSchemaFingerprints, V3_PROMPT_VERSION } = await import('../../ocr/geminiV3PromptBuilder');
    const { getV3LeafletPageGenAiSchema, V3_EXTRACTION_SCHEMA_VERSION } = await import('../../../shared/schemas/leafletPageExtractionV3Schema');

    const setupCompatDir = async (subName: string, mutateArchive?: (arch: Record<string, any>) => void) => {
      const dir = path.join(tmpRoot, subName);
      const cpDir = path.join(dir, 'hybrid_v3_checkpoints');
      const archDir = path.join(dir, 'hybrid_v3_archive');
      const cropDir = path.join(dir, 'crops', 'hybrid_v3', 'page_30');
      fs.mkdirSync(cpDir, { recursive: true });
      fs.mkdirSync(archDir, { recursive: true });
      const cpPath = path.join(cpDir, 'page_30.checkpoint.json');
      fs.copyFileSync(copyCpPath, cpPath);
      const ledgerPath = path.join(dir, 'gemini-cost-ledger.json');
      const origLedger = JSON.parse(fs.readFileSync(copyLedgerPath, 'utf8'));
      origLedger.entries = [origLedger.entries[0]];
      fs.writeFileSync(ledgerPath, JSON.stringify(origLedger, null, 2));

      const topBox: [number, number, number, number] = [0, 0, 540, 1000];
      const splitCrop = await generateHybridRegionCrop({
        cropId: 'leaflet-001_p030_split_top',
        parentSourceOfferId: 'leaflet-001_p030_split',
        regionKind: 'page_header',
        pageImagePath: page30Png,
        outputDir: path.join(cropDir, 'recovery_splits'),
        explicitNormalizedBox: topBox,
        paddingPercent: 0
      });
      const topBuf = fs.readFileSync(splitCrop.cropImagePath!);
      const halfPrompt = `Extract ALL promotional offer cards visible across the ENTIRE attached cropped image (representing the top half of page 30 of Tamimi Markets, leaflet-001). Extract every complete offer row from top to bottom of this image; omit only partially cut-off fragments whose price or title lies outside the image boundary.`;
      const sysPrompt = buildV3PageExtractionSystemPrompt();
      const pageSchema = getV3LeafletPageGenAiSchema();
      const v3Fp = getV3PromptAndSchemaFingerprints(V3_PROMPT_VERSION);
      const { fingerprintHash: expectedCacheKey } = new GeminiExtractionCacheService().computeFingerprint({
        imageBuffer: topBuf,
        model: 'gemini-3.8-flash',
        systemInstruction: sysPrompt,
        promptText: halfPrompt,
        promptVersion: `${V3_PROMPT_VERSION}:split_top:${JSON.stringify(topBox)}`,
        schema: pageSchema,
        schemaVersion: V3_EXTRACTION_SCHEMA_VERSION,
        thinkingConfig: { thinkingLevel: 'LOW' },
        serviceTier: 'flex'
      });
      const expectedImageSha = createHash('sha256').update(topBuf).digest('hex');
      const expectedEffPromptSha = createHash('sha256')
        .update(`${V3_PROMPT_VERSION}\n---\n${sysPrompt}\n---\n${halfPrompt}`)
        .digest('hex');

      const archiveObj: Record<string, any> = {
        cacheKey: expectedCacheKey,
        requestKind: 'full_page',
        requestPurpose: 'b1_max_tokens_split_half',
        recoveryRegion: 'top_half',
        regionBox: topBox,
        sourceImageSha256: expectedImageSha,
        recoveryParentRequestId: origLedger.entries[0].requestId,
        leafletId: 'leaflet-001',
        pageNumber: 30,
        promptVersion: V3_PROMPT_VERSION,
        schemaVersion: V3_EXTRACTION_SCHEMA_VERSION,
        promptSha256: v3Fp.promptSha256,
        effectivePromptSha256: expectedEffPromptSha,
        schemaSha256: v3Fp.schemaSha256,
        finishReason: 'STOP',
        parsedResponse: {
          validity_start_date: null,
          validity_end_date: null,
          ignored_banners: [],
          offers: [makeValidOffer(1, 100, 30, 420, 230, 39.99), makeValidOffer(2, 515, 30, 810, 230, 43.99)]
        }
      };
      mutateArchive?.(archiveObj);
      const archFile = path.join(archDir, 'top_half_candidate_page.raw.json');
      fs.writeFileSync(archFile, JSON.stringify(archiveObj, null, 2));

      const calls: string[] = [];
      const mockProv: HybridExtractionProvider = {
        providerId: 'mock-compat-arch',
        isOfflineOrMock: true,
        model: 'gemini-3.8-flash',
        tier: 'flex',
        thinkingLevel: 'MEDIUM',
        async extractPage(req) {
          calls.push(`${req.requestPurpose}:${req.recoveryRegionLabel || 'full'}`);
          return {
            ok: true,
            finishReason: 'STOP',
            durationMs: 500,
            usageReported: true,
            usage: { promptTokenCount: 5000, candidatesTokenCount: 2500, thoughtsTokenCount: 600, totalTokenCount: 8100 },
            parsedJson: {
              validity_start_date: null,
              validity_end_date: null,
              ignored_banners: [],
              offers:
                req.recoveryRegionLabel === 'top_half'
                  ? [makeValidOffer(1, 100, 30, 420, 230, 39.99)]
                  : [makeValidOffer(1, 400, 30, 700, 230, 69.99)]
            }
          };
        },
        async extractCardCrop() {
          return { ok: true, durationMs: 0, parsedJson: { offers: [] } };
        }
      };

      const res = await runHybridPageWorkflow({
        executionContext: 'isolated_hybrid_workflow',
        explicitAuthorization: true,
        featureEnabled: true,
        runId: `tamimi_${subName}`,
        batchId: TAMIMI_BATCH_ID,
        explicitLedgerPath: ledgerPath,
        leafletId: 'leaflet-001',
        pageNumber: 30,
        retailer: 'Tamimi Markets',
        pageAssetPath: page30Png,
        pageImagePath: page30Png,
        cropOutputDir: cropDir,
        checkpointPath: cpPath,
        disablePageContextVerification: true,
        overallCapUsd: 0.5102,
        provider: mockProv
      });
      return { res, calls, archFile };
    };

    // Negative 1: Missing provenance fields -> NOT reused, retained on disk
    const negMissing = await setupCompatDir('neg-missing-prov', (a) => {
      delete a.sourceImageSha256;
      delete a.cacheKey;
      delete a.regionBox;
    });
    expect(negMissing.calls).toEqual(['b1_max_tokens_split_half:top_half', 'b1_max_tokens_split_half:bottom_half']);
    expect(fs.existsSync(negMissing.archFile)).toBe(true);

    // Negative 2: Only base B1 promptSha256 without effectivePromptSha256 -> NOT reused
    const negBasePromptOnly = await setupCompatDir('neg-base-prompt', (a) => {
      delete a.effectivePromptSha256;
    });
    expect(negBasePromptOnly.calls).toEqual(['b1_max_tokens_split_half:top_half', 'b1_max_tokens_split_half:bottom_half']);
    expect(fs.existsSync(negBasePromptOnly.archFile)).toBe(true);

    // Negative 3: Mismatched request lineage -> NOT reused
    const negWrongLineage = await setupCompatDir('neg-wrong-lineage', (a) => {
      a.recoveryParentRequestId = 'wrong_parent_req_id';
    });
    expect(negWrongLineage.calls).toEqual(['b1_max_tokens_split_half:top_half', 'b1_max_tokens_split_half:bottom_half']);

    // Positive: Complete positively verified provenance -> top_half reused at $0.00, only bottom_half dispatched!
    const posCompat = await setupCompatDir('pos-full-prov');
    expect(posCompat.res.ok).toBe(true);
    expect(posCompat.calls).toEqual(['b1_max_tokens_split_half:bottom_half']);
    expect(posCompat.res.totalSourceCards).toBe(3);
  }, 60000);
});
