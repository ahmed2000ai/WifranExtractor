/**
 * PART A & C — Final UAT API Usage & Telemetry Accounting Verification Suite
 * Strictly offline using mocks, temporary directories, and protected read-only copies.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHybridGeminiLiveProvider } from '../hybrid/hybridGeminiLiveProvider';
import { runHybridPageWorkflow } from '../hybrid/hybridWorkflowOrchestrator';
import { runHybridV3LeafletExtraction } from '../../batch/hybridV3BatchProcessor';
import { GeminiCostLedgerService, buildLedgerEntryFromProviderCall } from '../geminiCostLedgerService';
import { executeHydrogenHighRecovery } from '../exceptionRecoveryService';
import type { BatchManifest } from '../../../shared/types/batchExtraction';
import type { HybridExtractionProvider } from '../../../shared/types/hybridExtractionV3';

const tempDirs: string[] = [];
function makeTmpDir(prefix = 'wifran-acct-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows cleanup handle lock
    }
  }
});

async function makeDummyPng(filePath: string): Promise<string> {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  await sharp({
    create: { width: 64, height: 64, channels: 3, background: { r: 245, g: 245, b: 245 } }
  })
    .png()
    .toFile(filePath);
  return filePath;
}

function validSingleOfferJson(titleEn = 'Almarai Fresh Milk 1L'): string {
  return JSON.stringify({
    schema_version: 'wifran.extractor.card/3.0',
    offers: [
      {
        source_offer_id: 'o_001',
        raw_text: {
          title_en: titleEn,
          title_ar: 'حليب المراعي طازج ١ لتر',
          size_text: '1L',
          promo_badge_text: null,
          price_text_candidates: ['10.95']
        },
        pricing: {
          promo_price: 10.95,
          original_price: 14.5,
          price_basis: 'per_unit',
          price_role_confidence: 'high',
          promo_conditions: null,
          price_conflict_flags: []
        },
        assortment: {
          status: 'confirmed_single_sku',
          visible_variant_count: 1,
          identifiable_sub_item_count: 1,
          assortment_evidence: ['printed_leaflet_text'],
          is_enumerated_list_complete: true,
          all_options_linkable: true
        },
        sub_items: [
          {
            sub_item_ref: 's01',
            brand_en: 'Almarai',
            brand_ar: 'المراعي',
            product_name_en: 'Fresh Milk',
            product_name_ar: 'حليب طازج',
            variant_or_flavor: null,
            product_form: 'bottle',
            each_size_value: 1,
            each_size_unit: 'L',
            manufacturer_pack_count: 1,
            retailer_checkout_multibuy_qty: null,
            printed_retailer_sku_code: null,
            is_retailer_sku_only_not_gtin: false,
            independent_promo_price: null,
            independent_original_price: null,
            evidence_refs: ['ev1'],
            unknown_attributes: [],
            conflict_attributes: [],
            safe_for_catalog_matching: true
          }
        ],
        quantity_and_promo: {
          sale_basis: 'single_unit',
          each_size_value: 1,
          each_size_unit: 'L',
          manufacturer_pack_count: 1,
          retailer_checkout_multibuy_qty: null,
          factory_bonus_paid_qty: null,
          factory_bonus_free_qty: null,
          customer_limit_pcs: null,
          shared_promotional_price: null,
          quantity_price_tiers: [],
          is_per_weight_pricing: false,
          loyalty_required: false,
          loyalty_program_name: null
        },
        non_grocery_specs: { domain: 'grocery' },
        item_domain: 'grocery',
        geometry: {
          bounding_box: [50, 50, 450, 450],
          components: { product_graphic_box: [80, 80, 320, 320] }
        },
        confidence_notes: {
          evidence_conflicts: [],
          unknown_attributes: []
        }
      }
    ]
  });
}

describe('Final UAT Stabilization — API Usage & Telemetry Accounting Integrity', () => {
  it('preserves full usage, finishReason, raw archives, promptVersion, and schemaVersion across validation failures', async () => {
    const tmp = makeTmpDir();
    const imgPath = await makeDummyPng(path.join(tmp, 'page_1.png'));
    const archiveDir = path.join(tmp, 'archive');

    const scenarios: Array<{
      label: string;
      rawResponse: any;
      expectedErrorCode: string;
      expectedOutcome: string;
      expectedFinishReason: string | null;
      expectedCostPositive: boolean;
    }> = [
      {
        label: 'MAX_TOKENS',
        rawResponse: {
          text: '{"offers":[{"truncated":true',
          candidates: [{ finishReason: 'MAX_TOKENS' }],
          usageMetadata: { promptTokenCount: 5500, candidatesTokenCount: 12000, thoughtsTokenCount: 3000, totalTokenCount: 20500, trafficType: 'ON_DEMAND_FLEX' }
        },
        expectedErrorCode: 'GEMINI_FINISH_REASON_MAX_TOKENS',
        expectedOutcome: 'truncated_max_tokens',
        expectedFinishReason: 'MAX_TOKENS',
        expectedCostPositive: true
      },
      {
        label: 'RECITATION',
        rawResponse: {
          text: 'partial text',
          candidates: [{ finishReason: 'RECITATION' }],
          usageMetadata: { promptTokenCount: 2400, candidatesTokenCount: 800, thoughtsTokenCount: 200, totalTokenCount: 3400 }
        },
        expectedErrorCode: 'GEMINI_FINISH_REASON_RECITATION',
        expectedOutcome: 'failed',
        expectedFinishReason: 'RECITATION',
        expectedCostPositive: true
      },
      {
        label: 'MALFORMED_JSON',
        rawResponse: {
          text: '{broken_json',
          candidates: [{ finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 3100, candidatesTokenCount: 950, thoughtsTokenCount: 400, totalTokenCount: 4450 }
        },
        expectedErrorCode: 'HYBRID_JSON_PARSE_ERROR',
        expectedOutcome: 'failed',
        expectedFinishReason: 'STOP',
        expectedCostPositive: true
      },
      {
        label: 'INVALID_SCHEMA',
        rawResponse: {
          text: JSON.stringify({ wrong_root_key: [] }),
          candidates: [{ finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 2800, candidatesTokenCount: 600, thoughtsTokenCount: 150, totalTokenCount: 3550 }
        },
        expectedErrorCode: 'HYBRID_SCHEMA_INVALID',
        expectedOutcome: 'failed',
        expectedFinishReason: 'STOP',
        expectedCostPositive: true
      },
      {
        label: 'EMPTY_WITH_USAGE',
        rawResponse: {
          text: '',
          candidates: [{ finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1900, candidatesTokenCount: 0, thoughtsTokenCount: 900, totalTokenCount: 2800 }
        },
        expectedErrorCode: 'GEMINI_EMPTY_RESPONSE',
        expectedOutcome: 'failed',
        expectedFinishReason: 'STOP',
        expectedCostPositive: true
      },
      {
        label: 'PROVIDER_TIER_MISMATCH_FAIL_CLOSED',
        rawResponse: {
          text: validSingleOfferJson(),
          candidates: [{ finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 4000, candidatesTokenCount: 2000, thoughtsTokenCount: 500, totalTokenCount: 6500, trafficType: 'ON_DEMAND_STANDARD' }
        },
        expectedErrorCode: 'PROVIDER_TIER_MISMATCH',
        expectedOutcome: 'failed',
        expectedFinishReason: 'STOP',
        expectedCostPositive: true
      }
    ];

    for (let idx = 0; idx < scenarios.length; idx++) {
      const sc = scenarios[idx];
      const provider = createHybridGeminiLiveProvider({
        batchId: `batch-${sc.label}`,
        executionContext: 'isolated_hybrid_workflow',
        featureEnabled: true,
        explicitLiveAuthorization: true,
        model: 'gemini-3.8-flash',
        thinkingLevel: 'MEDIUM',
        tier: 'flex',
        archiveDir: path.join(archiveDir, sc.label),
        vertexClient: {
          vertexai: true,
          models: {
            generateContent: vi.fn().mockResolvedValue(sc.rawResponse)
          }
        }
      });

      const res = await provider.extractPage({
        requestKind: 'full_page',
        cacheKey: `cache-${sc.label}-${idx}`,
        leafletId: 'lf-1',
        pageNumber: idx + 1,
        retailer: 'Danube',
        imagePath: imgPath,
        promptText: 'Extract page'
      });

      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe(sc.expectedErrorCode);
      expect(res.finishReason).toBe(sc.expectedFinishReason);
      expect(res.usageReported).toBe(true);
      expect(res.usage?.promptTokenCount).toBe(sc.rawResponse.usageMetadata.promptTokenCount);
      if (sc.expectedCostPositive) {
        expect(res.costUsdOverride).toBeGreaterThan(0);
      }
      expect(res.promptVersion).toBe('extraction_v3_b1_opt_r2');
      expect(res.schemaVersion).toBe('wifran.extractor.card/3.0');
      expect(res.rawArchivePath && fs.existsSync(res.rawArchivePath)).toBe(true);

      const entry = res.ledgerEntries![0];
      expect(entry.outcome).toBe(sc.expectedOutcome);
      expect(entry.finishReason).toBe(sc.expectedFinishReason);
      expect(entry.usageStatus).toBe('measured');
      expect(entry.measuredCostUsd).toBeGreaterThan(0);
      expect(entry.promptVersion).toBe('extraction_v3_b1_opt_r2');
      expect(entry.schemaVersion).toBe('wifran.extractor.card/3.0');
      if (sc.label === 'PROVIDER_TIER_MISMATCH_FAIL_CLOSED') {
        expect(entry.actualTier).toBe('ON_DEMAND_STANDARD');
        expect(entry.pricingAssumedTier).toBe('standard');
        expect(entry.tierVerificationStatus).toBe('confirmed_mismatch');
      } else if (!sc.rawResponse.usageMetadata.trafficType) {
        expect(entry.actualTier).toBeNull();
        expect(entry.tierVerificationStatus).toBe('unconfirmed_assumed');
      }
    }
  });

  it('distinguishes unknown-billing timeouts/network failures/aborts and individually accounts primary + fallback + spending cap', async () => {
    const tmp = makeTmpDir();
    const imgPath = await makeDummyPng(path.join(tmp, 'page_1.png'));
    const archiveDir = path.join(tmp, 'archive');

    // 1. Primary 504 timeout (no usage -> unavailable_unknown) -> Fallback succeeds with Flex usage
    const primaryVertexTimeout = {
      vertexai: true,
      models: {
        generateContent: vi.fn().mockRejectedValue(Object.assign(new Error('504 DEADLINE_EXCEEDED'), { status: 504 }))
      }
    };
    const fallbackDevSuccess = {
      vertexai: false,
      models: {
        generateContent: vi.fn().mockResolvedValue({
          text: validSingleOfferJson(),
          candidates: [{ finishReason: 'STOP' }],
          usageMetadata: {
            promptTokenCount: 4100,
            candidatesTokenCount: 1500,
            thoughtsTokenCount: 600,
            totalTokenCount: 6200,
            trafficType: 'flex'
          }
        })
      }
    };

    const provider = createHybridGeminiLiveProvider({
      batchId: 'batch-failover-acct',
      executionContext: 'isolated_hybrid_workflow',
      featureEnabled: true,
      explicitLiveAuthorization: true,
      model: 'gemini-3.8-flash',
      thinkingLevel: 'MEDIUM',
      tier: 'flex',
      archiveDir,
      vertexClient: primaryVertexTimeout,
      developerClient: fallbackDevSuccess
    });

    const resp = await provider.extractPage({
      requestKind: 'full_page',
      cacheKey: 'cache-failover-1',
      leafletId: 'lf-1',
      pageNumber: 1,
      retailer: 'Danube',
      imagePath: imgPath,
      promptText: 'Extract page'
    });

    expect(resp.ok).toBe(true);
    expect(resp.fallbackActivated).toBe(true);
    expect(resp.ledgerEntries).toHaveLength(2);

    const [pEntry, fEntry] = resp.ledgerEntries!;
    expect(pEntry.apiProvider).toBe('vertex_ai');
    expect(pEntry.outcome).toBe('outcome_unknown');
    expect(pEntry.usageStatus).toBe('unavailable_unknown');
    expect(pEntry.measuredCostUsd).toBeNull();
    expect(pEntry.promptVersion).toBe('extraction_v3_b1_opt_r2');
    expect(pEntry.schemaVersion).toBe('wifran.extractor.card/3.0');

    expect(fEntry.apiProvider).toBe('gemini_developer');
    expect(fEntry.fallbackActivated).toBe(true);
    expect(fEntry.retryOfRequestId).toBe(pEntry.requestId);
    expect(fEntry.usageStatus).toBe('measured');
    expect(fEntry.measuredCostUsd).toBeGreaterThan(0);

    // 2. Network abort with AbortError
    const abortCtrl = new AbortController();
    const abortProvider = createHybridGeminiLiveProvider({
      batchId: 'batch-abort',
      executionContext: 'isolated_hybrid_workflow',
      featureEnabled: true,
      explicitLiveAuthorization: true,
      model: 'gemini-3.8-flash',
      tier: 'flex',
      abortSignal: abortCtrl.signal,
      vertexClient: {
        vertexai: true,
        models: {
          generateContent: vi.fn().mockImplementation(async () => {
            abortCtrl.abort();
            const err: any = new Error('The operation was aborted');
            err.name = 'AbortError';
            throw err;
          })
        }
      }
    });
    const abortRes = await abortProvider.extractPage({
      requestKind: 'full_page',
      cacheKey: 'cache-abort-1',
      leafletId: 'lf-1',
      pageNumber: 2,
      retailer: 'Danube',
      imagePath: imgPath,
      promptText: 'Extract'
    });
    expect(abortRes.ok).toBe(false);
    expect(abortRes.ledgerEntries![0].outcome).toBe('cancelled');
    expect(abortRes.ledgerEntries![0].usageStatus).toBe('unavailable_unknown');
    expect(abortRes.ledgerEntries![0].measuredCostUsd).toBeNull();

    // 3. Operation classification: crop -> b2_selective_crop, page_context -> other_gemini
    const classProvider = createHybridGeminiLiveProvider({
      batchId: 'batch-classify',
      executionContext: 'isolated_hybrid_workflow',
      featureEnabled: true,
      explicitLiveAuthorization: true,
      model: 'gemini-3.8-flash',
      tier: 'flex',
      client: {
        models: {
          generateContent: vi.fn().mockImplementation(async () => ({
            text: JSON.stringify({
              verified: true,
              explicit_scope_evidence: null,
              scope_proof_quote: null,
              validity_start_date: '2026-11-20',
              validity_end_date: '2026-11-28',
              regional_scope: 'national',
              exception_offer_numbers: []
            }),
            candidates: [{ finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 120, thoughtsTokenCount: 50, totalTokenCount: 670 }
          }))
        }
      }
    });
    const ctxOut = await classProvider.verifyPageContext!({
      requestKind: 'page_context',
      cacheKey: 'ctx-key-1234',
      leafletId: 'lf-1',
      pageNumber: 3,
      retailer: 'Danube',
      imagePath: imgPath,
      promptText: 'Verify page context'
    });
    expect(ctxOut.rawResponse?.ledgerEntries![0].stageCategory).toBe('other_gemini');
    expect(ctxOut.rawResponse?.ledgerEntries![0].requestPurpose).toBe('page_context_verify');

    const cropFailProvider = createHybridGeminiLiveProvider({
      batchId: 'batch-crop-class',
      executionContext: 'isolated_hybrid_workflow',
      featureEnabled: true,
      explicitLiveAuthorization: true,
      model: 'gemini-3.8-flash',
      tier: 'flex',
      client: {
        models: {
          generateContent: vi.fn().mockResolvedValue({
            text: '{bad_crop_json',
            candidates: [{ finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 800, candidatesTokenCount: 150, thoughtsTokenCount: 100, totalTokenCount: 1050 }
          })
        }
      }
    });
    const cropOut = await cropFailProvider.extractCardCrop({
      requestKind: 'card_crop',
      cacheKey: 'crop-key-1234',
      leafletId: 'lf-1',
      pageNumber: 4,
      sourceOfferId: 'lf-1_p004_002',
      retailer: 'Danube',
      imagePath: imgPath,
      promptText: 'Extract crop'
    });
    expect(cropOut.ok).toBe(false);
    expect(cropOut.ledgerEntries![0].stageCategory).toBe('b2_selective_crop');
    expect(cropOut.ledgerEntries![0].sourceOfferId).toBe('lf-1_p004_002');
    expect(cropOut.ledgerEntries![0].sourceAnchor).toBe('crop:lf-1_p004_002');
    expect(cropOut.ledgerEntries![0].usageStatus).toBe('measured');
    expect(cropOut.promptVersion).toBe('extraction_v3_crop_r1');

    // 4. Spending safeguard accounts for failed-request costs in HybridWorkflowOrchestrator
    const wfTmp = makeTmpDir();
    const wfImg = await makeDummyPng(path.join(wfTmp, 'p1.png'));
    const failedCropProvider: HybridExtractionProvider = {
      providerId: 'mock-spend-guard',
      isOfflineOrMock: true,
      async extractPage() {
        return {
          ok: true,
          parsedJson: JSON.parse(validSingleOfferJson()),
          usageReported: true,
          usage: { promptTokenCount: 5000, candidatesTokenCount: 3000, thoughtsTokenCount: 1000, totalTokenCount: 9000 },
          costUsdOverride: 0.04, // consumes 80% of 0.05 cap!
          durationMs: 500
        };
      },
      async extractCardCrop() {
        return {
          ok: false,
          errorCode: 'HYBRID_JSON_PARSE_ERROR',
          usageReported: true,
          usage: { promptTokenCount: 2000, candidatesTokenCount: 2000, thoughtsTokenCount: 1000, totalTokenCount: 5000 },
          costUsdOverride: 0.015, // pushes total to 0.055 > 0.05 cap!
          durationMs: 250
        };
      }
    };
    const wfResult = await runHybridPageWorkflow({
      executionContext: 'isolated_hybrid_workflow',
      explicitAuthorization: true,
      featureEnabled: true,
      runId: 'run-guard-1',
      batchId: 'b-guard',
      leafletId: 'lf-1',
      pageNumber: 1,
      retailer: 'Danube',
      pageAssetPath: wfImg,
      pageImagePath: wfImg,
      cropOutputDir: path.join(wfTmp, 'crops'),
      checkpointPath: path.join(wfTmp, 'cp.json'),
      explicitLedgerPath: path.join(wfTmp, 'gemini-cost-ledger.json'),
      provider: failedCropProvider,
      budgetPolicy: { maxSpendUsdPerJob: 0.05, maxSpendUsdPerPage: 0.05 }
    });
    expect(wfResult.telemetry.totalEstimatedCostUsd).toBeGreaterThanOrEqual(0.04);
  });

  it('retains Hydrogen recovery duration & tokens on malformed JSON and preserves archivalParents on persistStagedDraft', async () => {
    const tmp = makeTmpDir();
    const cropPath = await makeDummyPng(path.join(tmp, 'crop.png'));

    const res = await executeHydrogenHighRecovery(
      {
        sourceOfferId: 'lf-1_p001_001',
        titleEn: 'Test Offer',
        titleAr: 'عرض اختبار',
        priceAfter: 10,
        sizeOrWeight: '500g'
      },
      cropPath,
      ['EN_AR_WEIGHT_VOLUME_CONFLICT'],
      {
        customClient: {
          models: {
            generateContent: vi.fn().mockImplementation(async () => {
              await new Promise((r) => setTimeout(r, 25));
              return {
                text: '{not_json_at_all',
                candidates: [{ finishReason: 'STOP' }],
                usageMetadata: {
                  promptTokenCount: 1200,
                  candidatesTokenCount: 240,
                  thoughtsTokenCount: 500,
                  totalTokenCount: 1940
                }
              };
            })
          }
        }
      }
    );

    expect(res.resolved).toBe(false);
    expect(res.tokens?.promptTokens).toBe(1200);
    expect(res.costUsd).toBeGreaterThan(0);
    expect(res.durationMs).toBeGreaterThanOrEqual(1);
    expect(res.finishReason).toBe('STOP');

    // Verify archivalParents preservation during HybridV3 batch processor re-save
    const wsDir = path.join(tmp, 'ws');
    fs.mkdirSync(path.join(wsDir, 'results'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'hybrid_v3_checkpoints'), { recursive: true });
    const pageImg = await makeDummyPng(path.join(wsDir, 'pages', 'page.1.png'));
    fs.writeFileSync(
      path.join(wsDir, 'hybrid_v3_checkpoints', 'leaflet_v3_progress.json'),
      JSON.stringify({
        schemaVersion: 'wifran.hybrid_v3.leaflet_progress/1.0',
        leafletId: 'lf-1',
        completedPages: [1],
        totalCostUsd: 0.01,
        updatedAt: '2026-11-25T00:00:00Z'
      })
    );
    fs.writeFileSync(
      path.join(wsDir, 'staged-draft.json'),
      JSON.stringify({
        schemaVersion: 'wifran.staged.draft/1.0',
        jobDir: wsDir,
        leafletHash: 'fp-retain',
        sourcePdfPath: path.join(tmp, 'test.pdf'),
        createdAt: '2026-11-25T00:00:00Z',
        updatedAt: '2026-11-25T00:00:00Z',
        status: 'draft',
        header: { validFrom: '2026-11-20', validTo: '2026-11-30', currency: 'SAR' },
        archivalParents: [{ id: 'lf-1_p001_005', reason: 'compound_parent' }],
        items: [{ id: 'lf-1_p001_005::s01', pageNumber: 1, titleEn: 'Child 1', priceAfter: 5 }]
      })
    );

    const runRes = await runHybridV3LeafletExtraction({
      batchId: 'b-retain',
      leafletId: 'lf-1',
      fileName: 'test.pdf',
      filePath: path.join(tmp, 'test.pdf'),
      fileFingerprint: 'fp-retain',
      workspacePath: wsDir,
      pageCount: 1,
      pagesToProcess: [1],
      executionContext: 'isolated_hybrid_workflow',
      featureEnabled: true,
      explicitAuthorization: true,
      explicitLiveAuthorization: true,
      preflightVerified: true,
      metadata: {
        supermarketId: 'sm-1',
        supermarketName: 'Test Market',
        locationScope: 'national',
        offerStartDate: '2026-11-20',
        offerEndDate: '2026-11-30',
        verified: true
      } as any,
      provider: {
        providerId: 'mock',
        isOfflineOrMock: true,
        async extractPage() {
          throw new Error('Should reuse completed checkpoint page');
        },
        async extractCardCrop() {
          return { ok: false, durationMs: 0 };
        }
      },
      waitForPageRender: async () => undefined
    });
    expect(runRes.ok).toBe(true);
    expect(fs.existsSync(pageImg)).toBe(true);
    const savedDraft = JSON.parse(fs.readFileSync(path.join(wsDir, 'staged-draft.json'), 'utf8'));
    expect(savedDraft.archivalParents).toHaveLength(1);
    expect(savedDraft.archivalParents[0].id).toBe('lf-1_p001_005');
  });

  it('reconstructs Danube 5-request historical ledger accurately on protected copy without duplicating costs or faking retries', () => {
    const repoDanubeDir = path.join(process.cwd(), 'Extracts', 'batches', 'batch-2026-11-25T01-24-48-01b933');
    expect(fs.existsSync(repoDanubeDir)).toBe(true);

    const tmp = makeTmpDir('danube-acct-');
    const copyBatchesDir = path.join(tmp, 'batches');
    const copyBatchDir = path.join(copyBatchesDir, 'batch-2026-11-25T01-24-48-01b933');
    fs.cpSync(repoDanubeDir, copyBatchDir, { recursive: true });

    const manifest: BatchManifest = JSON.parse(
      fs.readFileSync(path.join(copyBatchDir, 'batch-manifest.json'), 'utf8')
    );

    const ledgerSvc = new GeminiCostLedgerService(copyBatchesDir);
    const reconcileBefore = ledgerSvc.reconcileHistoricalArchives(
      'batch-2026-11-25T01-24-48-01b933',
      manifest.leaflets
    );
    expect(reconcileBefore.reconciledCount).toBe(0);
    expect(reconcileBefore.ledger.entries).toHaveLength(5);

    const summary = ledgerSvc.computeCostSummary({
      batchId: 'batch-2026-11-25T01-24-48-01b933',
      manifest
    });

    expect(summary.totalApiCalls).toBe(5);
    expect(summary.totalMeasuredCostUsd).toBeCloseTo(0.0455966, 7);
    expect(summary.categoryBreakdown.b1_full_page).toBeCloseTo(0.0333206, 7);
    expect(summary.categoryBreakdown.metadata_discovery).toBeCloseTo(0.005928, 7);
    expect(summary.categoryBreakdown.hydrogen_high_recovery).toBeCloseTo(0.006348, 7);

    // Recovered reliably from matched raw archives without creating new cost entries
    expect(summary.b1PromptVersion).toBe('extraction_v3_b1_opt_r2');
    expect(summary.b1SchemaVersion).toBe('wifran.extractor.card/3.0');
    expect(summary.b1Model).toBe('gemini-3.8-flash');
    expect(summary.thinkingLevel).toBe('MEDIUM');

    // Page 67 has 1 B1 + 1 MV + 1 Hydrogen recovery -> 0 retries!
    const p67 = summary.perPage.find((p) => p.pageNumber === 67);
    expect(p67).toBeDefined();
    expect(p67?.apiCallsCount).toBe(3);
    expect(p67?.retryAttempts).toBe(0);
    expect(p67?.metadataCallsCount).toBe(1);
    expect(p67?.recoveryCallsCount).toBe(1);
    expect(p67?.metadataCostUsd).toBeCloseTo(0.00470026, 7);
    expect(p67?.recoveryCostUsd).toBeCloseTo(0.006348, 7);
    // Actual recovery duration recovered (~198.1s) + 52.2s B1 + 20.6s MV > 270,000ms
    expect(p67?.elapsedTimeMs).toBeGreaterThan(250_000);

    // Unavailable historical telemetry remains null (never substituted with current defaults)
    const missingSummary = ledgerSvc.computeCostSummary({
      batchId: 'nonexistent-historical-batch',
      entries: [
        buildLedgerEntryFromProviderCall({
          requestId: 'hist-1',
          batchId: 'nonexistent-historical-batch',
          runId: 'run-hist',
          leafletId: 'lf-missing',
          pageNumber: 1,
          stageCategory: 'b1_full_page',
          requestPurpose: 'b1_full_page',
          modelId: 'gemini-3.8-flash',
          apiProvider: 'vertex_ai',
          requestedTier: 'flex',
          startedAt: '2026-11-10T00:00:00.000Z',
          completedAt: '2026-11-10T00:01:00.000Z',
          durationMs: 60000,
          outcome: 'success',
          finishReason: 'STOP',
          cacheHit: false,
          usageReported: true,
          usage: { promptTokenCount: 1000, candidatesTokenCount: 500, totalTokenCount: 1500 }
        })
      ]
    });
    expect(missingSummary.b1PromptVersion).toBeNull();
    expect(missingSummary.b1SchemaVersion).toBeNull();
  });
});
