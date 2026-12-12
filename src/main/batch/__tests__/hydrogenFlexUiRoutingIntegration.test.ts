import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  getGeminiClient,
  isGeminiConfigured
} from '../../ocr/geminiClient';
import {
  createHybridGeminiLiveProvider,
  HYBRID_LIVE_DEFAULT_MODEL,
  HYBRID_LIVE_DEFAULT_THINKING_LEVEL,
  HYBRID_LIVE_DEFAULT_TIER
} from '../../ocr/hybrid/hybridGeminiLiveProvider';
import {
  calculateGeminiCost,
  estimateBatchApiCost,
  getModelPricing
} from '../../../shared/utils/geminiPricingAndCostEstimator';
import {
  deterministicOfferRepair
} from '../../ocr/exceptionRecoveryService';
import { sharedBatchOrchestrationService } from '../batchOrchestrationService';
import type { BatchManifest, LeafletBatchItem } from '../../../shared/types/batchExtraction';

describe('End-to-End Hydrogen Flex UI Routing Integration', () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...origEnv };
    vi.restoreAllMocks();
  });

  // --------------------------------------------------------------------------
  // 1. Client Precedence & Fail-Closed Guard
  // --------------------------------------------------------------------------
  describe('1. Client Precedence & Fail-Closed Guard (FO-04 Vertex AI-Only)', () => {
    it('routes getGeminiClient exclusively to Vertex AI and rejects Developer API', () => {
      process.env.GEMINI_DEVELOPER_API_KEY = 'AIzaSyFakeDevKeyForTesting1234567890';
      delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
      delete process.env.GCP_PROJECT_ID;

      // FO-04: Developer API key alone never authenticates operational calls
      expect(isGeminiConfigured()).toBe(false);
      expect(() => getGeminiClient('gemini_developer')).toThrow(/DEVELOPER_API_RETIRED/);
      expect(() => getGeminiClient()).toThrow(/VERTEX_AI_NOT_CONFIGURED/);
    });

    it('fails closed with VERTEX_AI_NOT_CONFIGURED when Vertex credentials are missing', () => {
      delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
      delete process.env.GCP_PROJECT_ID;

      expect(() => getGeminiClient()).toThrow(/VERTEX_AI_NOT_CONFIGURED/);
      expect(isGeminiConfigured()).toBe(false);
    });

    it('initializes Vertex AI client cleanly when valid service account file and GCP_PROJECT_ID exist', () => {
      const fakeSa = path.join(process.cwd(), 'temp_test_sa_cred.json');
      fs.writeFileSync(fakeSa, '{}');
      try {
        process.env.GOOGLE_APPLICATION_CREDENTIALS = fakeSa;
        process.env.GCP_PROJECT_ID = 'wifran-fake-project';
        const client = getGeminiClient();
        expect(client).toBeDefined();
        expect((client as any).vertexai).toBe(true);
        expect(isGeminiConfigured()).toBe(true);
      } finally {
        fs.rmSync(fakeSa, { force: true });
      }
    });
  });

  // --------------------------------------------------------------------------
  // 2. Default Configuration & Pricing Rates
  // --------------------------------------------------------------------------
  describe('2. Default Configuration & Pricing Rates', () => {
    it('verifies Hybrid Live Provider default constants align with Hydrogen Flex Medium', () => {
      expect(HYBRID_LIVE_DEFAULT_MODEL).toBe('gemini-4-hydrogen');
      expect(HYBRID_LIVE_DEFAULT_THINKING_LEVEL).toBe('MEDIUM');
      expect(HYBRID_LIVE_DEFAULT_TIER).toBe('flex');
    });

    it('verifies Hydrogen Flex pricing schedule has 50% discount ($0.75 / $3.75 per 1M)', () => {
      const flexPricing = getModelPricing('gemini-4-hydrogen', 'flex');
      const standardPricing = getModelPricing('gemini-4-hydrogen', 'standard');

      expect(flexPricing.inputPerMillion).toBe(0.75);
      expect(flexPricing.outputPerMillion).toBe(3.75);
      expect(flexPricing.thinkingPerMillion).toBe(3.75);

      expect(standardPricing.inputPerMillion).toBe(1.50);
      expect(standardPricing.outputPerMillion).toBe(7.50);
      expect(standardPricing.thinkingPerMillion).toBe(7.50);
    });

    it('defaults estimateBatchApiCost according to scheduled active model and flex tier', () => {
      const estimate = estimateBatchApiCost({
        targetPageCount: 10,
        extractionPipelineMode: 'hybrid_v3'
      });
      expect(['gemini-3.8-flash', 'gemini-4-hydrogen']).toContain(estimate.modelId);
      expect(estimate.tier).toBe('flex');
    });
  });

  // --------------------------------------------------------------------------
  // 3. Primary Full-Page Extraction (B1) Outbound Routing
  // --------------------------------------------------------------------------
  describe('3. Primary Full-Page Extraction (B1) Outbound Routing', () => {
    it('constructs generateContent request with gemini-4-hydrogen, MEDIUM thinking, and serviceTier flex', async () => {
      let capturedParams: any = null;
      const mockClient = {
        models: {
          generateContent: vi.fn().mockImplementation(async (params: any) => {
            capturedParams = params;
            return {
              text: JSON.stringify({ offers: [] }),
              candidates: [{ finishReason: 'STOP' }],
              usageMetadata: {
                promptTokenCount: 1500,
                candidatesTokenCount: 300,
                thoughtsTokenCount: 500,
                totalTokenCount: 2300
              }
            };
          })
        }
      };

      const testImgPath = path.join(process.cwd(), 'temp_test_b1_img.png');
      fs.writeFileSync(testImgPath, Buffer.from('fake_image_data'));

      try {
        const provider = createHybridGeminiLiveProvider({
          executionContext: 'isolated_hybrid_workflow',
          featureEnabled: true,
          explicitLiveAuthorization: true,
          client: mockClient as any
        });

        const res = await provider.extractPage({
          requestKind: 'full_page',
          leafletId: 'test_leaflet',
          promptText: 'Extract offers from this page',
          pageNumber: 1,
          imagePath: testImgPath,
          cacheKey: 'test_b1_page_1',
          retailer: 'test_supermarket'
        });

        expect(res.ok).toBe(true);
        expect(capturedParams).toBeDefined();
        expect(capturedParams.model).toBe('gemini-4-hydrogen');
        expect(capturedParams.config.serviceTier).toBe('flex');
        expect(capturedParams.config.thinkingConfig.thinkingLevel).toBe('MEDIUM');

        // Usage and cost including thinking tokens
        expect(res.usage?.thoughtsTokenCount).toBe(500);
        // Cost: 1500 * $0.75/M + (300 + 500) * $3.75/M = $0.001125 + $0.003 = $0.004125
        expect(res.costUsdOverride).toBeCloseTo(0.004125, 5);
      } finally {
        if (fs.existsSync(testImgPath)) fs.unlinkSync(testImgPath);
      }
    });
  });

  // --------------------------------------------------------------------------
  // 4. Automatic Exception Recovery Outbound Routing
  // --------------------------------------------------------------------------
  describe('4. Automatic Exception Recovery Outbound Routing', () => {
    it('executes deterministic repairs and skips unnecessary AI calls for non-grocery / multipacks', () => {
      const nonGroceryOffer = {
        sourceOfferId: 'test_toy_001',
        titleEn: 'Toy Car Stunt Truck 1 Pc',
        titleAr: 'لعبة سيارة سباق',
        priceAfter: 25.0,
        category: 'toys',
        quarantineReasons: ['NON_GROCERY_OUT_OF_DEFAULT_CONSUMER_SCOPE']
      };

      const repair = deterministicOfferRepair(nonGroceryOffer);
      expect(repair.resolved).toBe(true);
      expect(repair.repairedOffer.status).toBe('ready');
      expect(repair.repairedOffer.quarantineReasons).toEqual([]);
      expect(repair.rulesApplied).toContain('non_grocery_eligibility_unblocked');
    });

    it('invokes runAutomaticExceptionRecoveryPass with budget ceiling and atomic persistence', async () => {
      const testWorkspace = path.join(process.cwd(), 'temp_test_recovery_ws');
      fs.mkdirSync(testWorkspace, { recursive: true });

      const cropPath = path.join(testWorkspace, 'crops');
      fs.mkdirSync(cropPath, { recursive: true });
      const sampleCropFile = path.join(cropPath, 'conflicted_item_001.webp');
      fs.writeFileSync(sampleCropFile, Buffer.from('fake_crop'));

      const stagedDraftPath = path.join(testWorkspace, 'staged-draft.json');
      const sampleItem = {
        sourceOfferId: 'conflicted_item_001',
        titleEn: 'Ambiguous Pack Biscuit',
        titleAr: 'بسكويت غامض',
        priceAfter: 12.5,
        status: 'blocked',
        croppedEvidenceLocalPath: sampleCropFile,
        conflictCodes: ['EN_AR_WEIGHT_VOLUME_CONFLICT'],
        quarantineReasons: ['EN_AR_WEIGHT_VOLUME_CONFLICT'],
        canonical: {
          reconciled_v3: {
            evidence_conflicts: ['EN_AR_WEIGHT_VOLUME_CONFLICT']
          }
        }
      };

      fs.writeFileSync(stagedDraftPath, JSON.stringify({
        header: { leafletId: 'test_leaflet' },
        items: [sampleItem]
      }, null, 2));

      const fakeLeaflet: LeafletBatchItem = {
        leafletId: 'test_leaflet',
        fileName: 'test.pdf',
        filePath: 'test.pdf',
        fileSizeBytes: 1000,
        provenance: 'fresh',
        fileFingerprint: 'fp_test',
        pageCount: 1,
        pagesToProcess: [1],
        pagesProcessed: 1,
        offersCount: 1,
        estimatedCostUsd: 0.01,
        status: 'queued',
        workspacePath: testWorkspace,
        metadata: {
          discoveryStatus: 'ok',
          supermarketId: 'lulu_hypermarket'
        }
      };

      const fakeManifest: BatchManifest = {
        schemaVersion: '1.0',
        batchId: 'batch_test_recovery',
        workspaceDir: testWorkspace,
        status: 'created',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        leaflets: [fakeLeaflet],
        totals: {
          totalPdfs: 1,
          completedPdfs: 0,
          failedPdfs: 0,
          cancelledPdfs: 0,
          totalPages: 1,
          pagesProcessed: 1,
          totalOffers: 1,
          totalCostUsd: 0.01
        },
        executionMode: 'flex',
        extractionPipelineMode: 'hybrid_v3',
        processingStages: {
          extraction: 'completed',
          metadata: 'completed',
          crops: 'completed',
          matching: 'pending'
        },
        model: 'gemini-4-hydrogen'
      };

      const mockAiRecoveryResult = {
        resolved: true,
        repairedOffer: {
          ...sampleItem,
          status: 'ready',
          conflictCodes: [],
          quarantineReasons: [],
          total_content_value: 540,
          inner_pack_count: 6
        },
        auditTrail: [{ field: 'status', previousValue: 'blocked', newValue: 'ready', reason: 'ai_recovery', timestamp: new Date().toISOString() }],
        tokens: {
          promptTokens: 1200,
          candidatesTokens: 200,
          thoughtsTokens: 600,
          totalTokens: 2000
        },
        costUsd: 0.0039 // (1200 * 0.75 + 800 * 3.75) / 1M = $0.0039
      };

      const ledgerDir = path.join(process.cwd(), 'Extracts/batches/batch_test_recovery');
      fs.rmSync(ledgerDir, { recursive: true, force: true });
      try {
        const result = await sharedBatchOrchestrationService.runAutomaticExceptionRecoveryPass(
          fakeLeaflet,
          fakeManifest,
          {
            approvedMaxBudgetUsd: 0.10,
            mockAiRecoveryResult
          }
        );

        expect(result.aiRecoveriesCount).toBe(1);
        expect(result.totalAiCostUsd).toBe(0.0039);

        // Verify draft was updated on disk
        const updatedDraft = JSON.parse(fs.readFileSync(stagedDraftPath, 'utf8'));
        expect(updatedDraft.items[0].status).toBe('ready');
        expect(updatedDraft.items[0].total_content_value).toBe(540);
      } finally {
        fs.rmSync(testWorkspace, { recursive: true, force: true });
        fs.rmSync(ledgerDir, { recursive: true, force: true });
      }
    });
  });

  // --------------------------------------------------------------------------
  // 5. Token Cost Accounting with Thinking Tokens
  // --------------------------------------------------------------------------
  describe('5. Token Cost Accounting with Thinking Tokens', () => {
    it('accurately calculates Hydrogen Flex cost including thinking tokens at output rate', () => {
      // Hydrogen Flex rates:
      // Input: $0.75 / 1,000,000
      // Output: $3.75 / 1,000,000
      // Thinking: $3.75 / 1,000,000
      const usage = {
        promptTokenCount: 2000,
        candidatesTokenCount: 500,
        thoughtsTokenCount: 1000,
        totalTokenCount: 3500
      };

      const cost = calculateGeminiCost(usage, 'gemini-4-hydrogen', 'flex');
      // inputCost = 2000 * 0.75 / 1M = 0.0015
      // outputCost = 500 * 3.75 / 1M = 0.001875
      // thinkingCost = 1000 * 3.75 / 1M = 0.00375
      // total = 0.007125
      expect(cost.inputCostUsd).toBeCloseTo(0.0015, 6);
      expect(cost.outputCostUsd).toBeCloseTo(0.001875, 6);
      expect(cost.thinkingCostUsd).toBeCloseTo(0.00375, 6);
      expect(cost.totalCostUsd).toBeCloseTo(0.007125, 6);
    });
  });
});
