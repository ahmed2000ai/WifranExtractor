import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  createHybridGeminiLiveProvider,
  preflightHybridLiveProvider,
  type MinimalGenAiClient
} from '../hybrid/hybridGeminiLiveProvider';
import {
  executeHydrogenHighRecovery
} from '../exceptionRecoveryService';
import {
  runHybridPageWorkflow,
  InMemoryHybridCacheStore
} from '../hybrid/hybridWorkflowOrchestrator';
import { GeminiExtractionCacheService } from '../geminiExtractionCacheService';
import {
  buildV3PageExtractionSystemPrompt,
  V3_PROMPT_VERSION
} from '../geminiV3PromptBuilder';
import {
  getV3LeafletPageGenAiSchema,
  V3_EXTRACTION_SCHEMA_VERSION
} from '../../../shared/schemas/leafletPageExtractionV3Schema';

describe('WIFRAN — Dual-Provider Gemini Fallback & Extraction Reliability Suite', () => {
  const dummyImagePath = path.join(process.cwd(), 'backups/dummy_test_page.png');

  beforeEach(() => {
    vi.restoreAllMocks();
    if (!fs.existsSync(dummyImagePath)) {
      fs.mkdirSync(path.dirname(dummyImagePath), { recursive: true });
      fs.writeFileSync(dummyImagePath, Buffer.from('fake-png-content'));
    }
  });

  const validV3PageJson = JSON.stringify({
    page_number: 1,
    retailer_name: 'Test Retailer',
    offers: [
      {
        offer_number: 1,
        title_en: 'Almarai Fresh Milk 2L',
        title_ar: 'حليب المراعي طازج ٢ لتر',
        price_after: 11.5,
        price_before: 14.0,
        currency: 'SAR',
        confidence: 0.95,
        bounding_box: [100, 100, 400, 400]
      }
    ]
  });

  // ---------------------------------------------------------------------------
  // Test 1: Vertex Flex succeeds on primary
  // ---------------------------------------------------------------------------
  it('Test 1: Vertex Flex succeeds on primary', async () => {
    const mockVertexClient: MinimalGenAiClient = {
      vertexai: true,
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: validV3PageJson }] } }],
          usageMetadata: {
            promptTokenCount: 1500,
            candidatesTokenCount: 800,
            thoughtsTokenCount: 300,
            totalTokenCount: 2600,
            trafficType: 'ON_DEMAND_FLEX'
          }
        })
      }
    };

    const mockDevClient: MinimalGenAiClient = {
      vertexai: false,
      models: {
        generateContent: vi.fn()
      }
    };

    const provider = createHybridGeminiLiveProvider({
      batchId: 'test_batch_dual_001',
      featureEnabled: true,
      explicitLiveAuthorization: true,
      executionContext: 'isolated_hybrid_workflow',
      model: 'gemini-3.8-flash',
      thinkingLevel: 'HIGH',
      tier: 'flex',
      vertexClient: mockVertexClient,
      developerClient: mockDevClient
    });

    const res = await provider.extractPage({
      batchId: 'test_batch_dual_001',
      leafletId: 'leaflet_001',
      pageNumber: 1,
      retailer: 'Test Hypermarket',
      imagePath: dummyImagePath,
      cacheKey: 'test_key_001',
      requestKind: 'full_page',
      promptText: 'test prompt'
    });

    expect(res.ok).toBe(true);
    expect(res.apiProvider).toBe('vertex_ai');
    expect(res.fallbackActivated).toBe(false);
    expect(res.actualTier).toBe('flex');
    expect(mockVertexClient.models.generateContent).toHaveBeenCalledTimes(1);
    expect(mockDevClient.models.generateContent).not.toHaveBeenCalled();
    expect(res.ledgerEntries).toBeDefined();
    expect(res.ledgerEntries?.length).toBe(1);
    expect(res.ledgerEntries?.[0].apiProvider).toBe('vertex_ai');
    expect(res.ledgerEntries?.[0].attemptNumber).toBe(1);
    expect(res.ledgerEntries?.[0].fallbackActivated).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // Test 2: Vertex 503 -> Developer Flex succeeds on fallback
  // ---------------------------------------------------------------------------
  it('Test 2: Vertex 503 -> Developer Flex succeeds on fallback', async () => {
    const mockVertexClient: MinimalGenAiClient = {
      vertexai: true,
      models: {
        generateContent: vi.fn().mockRejectedValue({
          status: 503,
          message: 'The model is overloaded. Please try again later.'
        })
      }
    };

    const mockDevClient: MinimalGenAiClient = {
      vertexai: false,
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: validV3PageJson }] } }],
          usageMetadata: {
            promptTokenCount: 1500,
            candidatesTokenCount: 800,
            thoughtsTokenCount: 300,
            totalTokenCount: 2600,
            trafficType: 'flex'
          }
        })
      }
    };

    const provider = createHybridGeminiLiveProvider({
      batchId: 'test_batch_dual_002',
      featureEnabled: true,
      explicitLiveAuthorization: true,
      executionContext: 'isolated_hybrid_workflow',
      model: 'gemini-3.8-flash',
      thinkingLevel: 'HIGH',
      tier: 'flex',
      vertexClient: mockVertexClient,
      developerClient: mockDevClient
    });

    const res = await provider.extractPage({
      batchId: 'test_batch_dual_002',
      leafletId: 'leaflet_001',
      pageNumber: 1,
      retailer: 'Test Hypermarket',
      imagePath: dummyImagePath,
      cacheKey: 'test_key_002',
      requestKind: 'full_page',
      promptText: 'test prompt'
    });

    expect(res.ok).toBe(true);
    expect(res.apiProvider).toBe('gemini_developer');
    expect(res.fallbackActivated).toBe(true);
    expect(res.primaryError).toContain('overloaded');
    expect(mockVertexClient.models.generateContent).toHaveBeenCalledTimes(1);
    expect(mockDevClient.models.generateContent).toHaveBeenCalledTimes(1);

    expect(res.ledgerEntries?.length).toBe(2);
    // Primary attempt recorded as failed attempt 1
    const att1 = res.ledgerEntries![0];
    expect(att1.attemptNumber).toBe(1);
    expect(att1.apiProvider).toBe('vertex_ai');
    expect(att1.fallbackActivated).toBe(false);
    expect(att1.errorClassification).toBe('CAPACITY_UNAVAILABLE_503');

    // Fallback attempt recorded as success attempt 2
    const att2 = res.ledgerEntries![1];
    expect(att2.attemptNumber).toBe(2);
    expect(att2.apiProvider).toBe('gemini_developer');
    expect(att2.fallbackActivated).toBe(true);
    expect(att2.outcome).toBe('success');
  });

  // ---------------------------------------------------------------------------
  // Test 3: Vertex 504 -> Developer Flex succeeds on fallback
  // ---------------------------------------------------------------------------
  it('Test 3: Vertex 504 -> Developer Flex succeeds on fallback', async () => {
    const mockVertexClient: MinimalGenAiClient = {
      vertexai: true,
      models: {
        generateContent: vi.fn().mockRejectedValue({
          status: 504,
          message: '504 DEADLINE_EXCEEDED: Server queue timeout'
        })
      }
    };

    const mockDevClient: MinimalGenAiClient = {
      vertexai: false,
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: validV3PageJson }] } }],
          usageMetadata: {
            promptTokenCount: 1500,
            candidatesTokenCount: 800,
            thoughtsTokenCount: 300,
            totalTokenCount: 2600,
            serviceTier: 'flex'
          }
        })
      }
    };

    const provider = createHybridGeminiLiveProvider({
      batchId: 'test_batch_dual_003',
      featureEnabled: true,
      explicitLiveAuthorization: true,
      executionContext: 'isolated_hybrid_workflow',
      model: 'gemini-3.8-flash',
      thinkingLevel: 'HIGH',
      tier: 'flex',
      vertexClient: mockVertexClient,
      developerClient: mockDevClient
    });

    const res = await provider.extractPage({
      batchId: 'test_batch_dual_003',
      leafletId: 'leaflet_001',
      pageNumber: 1,
      retailer: 'Test Hypermarket',
      imagePath: dummyImagePath,
      cacheKey: 'test_key_003',
      requestKind: 'full_page',
      promptText: 'test prompt'
    });

    expect(res.ok).toBe(true);
    expect(res.apiProvider).toBe('gemini_developer');
    expect(res.fallbackActivated).toBe(true);
    expect(res.ledgerEntries?.length).toBe(2);
    expect(res.ledgerEntries![0].errorClassification).toBe('HTTP_504_DEADLINE_EXCEEDED');
    expect(res.ledgerEntries![1].outcome).toBe('success');
  });

  // ---------------------------------------------------------------------------
  // Test 4: Both providers fail -> page preserved as recoverable
  // ---------------------------------------------------------------------------
  it('Test 4: Both providers fail -> page preserved as recoverable', async () => {
    const mockVertexClient: MinimalGenAiClient = {
      vertexai: true,
      models: {
        generateContent: vi.fn().mockRejectedValue({
          status: 503,
          message: 'Vertex capacity unavailable'
        })
      }
    };

    const mockDevClient: MinimalGenAiClient = {
      vertexai: false,
      models: {
        generateContent: vi.fn().mockRejectedValue({
          status: 504,
          message: 'Dev API deadline exceeded'
        })
      }
    };

    const provider = createHybridGeminiLiveProvider({
      batchId: 'test_batch_dual_004',
      featureEnabled: true,
      explicitLiveAuthorization: true,
      executionContext: 'isolated_hybrid_workflow',
      model: 'gemini-3.8-flash',
      thinkingLevel: 'HIGH',
      tier: 'flex',
      vertexClient: mockVertexClient,
      developerClient: mockDevClient
    });

    const res = await provider.extractPage({
      batchId: 'test_batch_dual_004',
      leafletId: 'leaflet_001',
      pageNumber: 1,
      retailer: 'Test Hypermarket',
      imagePath: dummyImagePath,
      cacheKey: 'test_key_004',
      requestKind: 'full_page',
      promptText: 'test prompt'
    });

    expect(res.ok).toBe(false);
    expect(res.fallbackActivated).toBe(true);
    expect(res.errorCode).toBe('DEADLINE_EXCEEDED');
    expect(res.ledgerEntries?.length).toBe(2);
    expect(res.ledgerEntries![0].apiProvider).toBe('vertex_ai');
    expect(res.ledgerEntries![1].apiProvider).toBe('gemini_developer');
  });

  // ---------------------------------------------------------------------------
  // Test 5: Vertex responds on non-flex tier -> rejected without silent standard fallback
  // ---------------------------------------------------------------------------
  it('Test 5: Vertex responds on non-flex tier -> rejected without silent standard fallback', async () => {
    const mockVertexClient: MinimalGenAiClient = {
      vertexai: true,
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: validV3PageJson }] } }],
          usageMetadata: {
            promptTokenCount: 1000,
            candidatesTokenCount: 500,
            trafficType: 'STANDARD' // Non-flex reported tier
          }
        })
      }
    };

    const provider = createHybridGeminiLiveProvider({
      batchId: 'test_batch_dual_005',
      featureEnabled: true,
      explicitLiveAuthorization: true,
      executionContext: 'isolated_hybrid_workflow',
      model: 'gemini-3.8-flash',
      thinkingLevel: 'HIGH',
      tier: 'flex',
      vertexClient: mockVertexClient
    });

    const res = await provider.extractPage({
      batchId: 'test_batch_dual_005',
      leafletId: 'leaflet_001',
      pageNumber: 1,
      retailer: 'Test Hypermarket',
      imagePath: dummyImagePath,
      cacheKey: 'test_key_005',
      requestKind: 'full_page',
      promptText: 'test prompt'
    });

    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('PROVIDER_TIER_MISMATCH');
    expect(res.errorMessage).toContain('PROVIDER_TIER_MISMATCH');
  });

  // ---------------------------------------------------------------------------
  // Test 6: Vertex credentials absent -> fails closed or falls back if authorized
  // ---------------------------------------------------------------------------
  it('Test 6: Vertex credentials absent -> fails closed or falls back if authorized', () => {
    // Neither configured
    const oldProject = process.env.GCP_PROJECT_ID;
    const oldCreds = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    const oldDevKey = process.env.GEMINI_DEVELOPER_API_KEY;
    const oldKey = process.env.GEMINI_API_KEY;

    try {
      delete process.env.GCP_PROJECT_ID;
      delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
      delete process.env.GEMINI_DEVELOPER_API_KEY;
      delete process.env.GEMINI_API_KEY;

      const preflightNoCreds = preflightHybridLiveProvider({
        featureEnabled: true,
        explicitLiveAuthorization: true,
        executionContext: 'isolated_hybrid_workflow',
        model: 'gemini-3.8-flash'
      });
      expect(preflightNoCreds.ok).toBe(false);
      expect(preflightNoCreds.reason).toContain('NO_VALID_PROVIDER');

      // Developer API configured only
      process.env.GEMINI_DEVELOPER_API_KEY = 'AIzaSyTestKey12345';
      const preflightDevOnly = preflightHybridLiveProvider({
        featureEnabled: true,
        explicitLiveAuthorization: true,
        executionContext: 'isolated_hybrid_workflow',
        model: 'gemini-3.8-flash'
      });
      expect(preflightDevOnly.ok).toBe(true);
    } finally {
      if (oldProject) process.env.GCP_PROJECT_ID = oldProject;
      if (oldCreds) process.env.GOOGLE_APPLICATION_CREDENTIALS = oldCreds;
      if (oldDevKey) process.env.GEMINI_DEVELOPER_API_KEY = oldDevKey;
      if (oldKey) process.env.GEMINI_API_KEY = oldKey;
    }
  });

  // ---------------------------------------------------------------------------
  // Test 7: Oversized image (>20 MB) -> stops with VERTEX_INLINE_PAYLOAD_LIMIT_EXCEEDED
  // ---------------------------------------------------------------------------
  it('Test 7: Oversized image (>20 MB) -> stops with VERTEX_INLINE_PAYLOAD_LIMIT_EXCEEDED', async () => {
    const mockVertexClient: MinimalGenAiClient = {
      vertexai: true,
      models: {
        generateContent: vi.fn()
      }
    };

    const provider = createHybridGeminiLiveProvider({
      batchId: 'test_batch_dual_007',
      featureEnabled: true,
      explicitLiveAuthorization: true,
      executionContext: 'isolated_hybrid_workflow',
      model: 'gemini-3.8-flash',
      thinkingLevel: 'HIGH',
      tier: 'flex',
      vertexClient: mockVertexClient
    });

    const oversizedPath = path.join(process.cwd(), 'backups/test_oversized_21mb.png');
    fs.mkdirSync(path.dirname(oversizedPath), { recursive: true });
    // Write 21 MB buffer to test genuine fs.statSync check
    fs.writeFileSync(oversizedPath, Buffer.alloc(21 * 1024 * 1024));

    try {
      const res = await provider.extractPage({
        batchId: 'test_batch_dual_007',
        leafletId: 'leaflet_001',
        pageNumber: 1,
        retailer: 'Test Hypermarket',
        imagePath: oversizedPath,
        cacheKey: 'test_key_007',
        requestKind: 'full_page',
      promptText: 'test prompt'
      });

      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe('VERTEX_INLINE_PAYLOAD_LIMIT_EXCEEDED');
      expect(res.errorMessage).toContain('exceeds Vertex AI 20 MB inline payload limit');
      expect(mockVertexClient.models.generateContent).not.toHaveBeenCalled();
    } finally {
      if (fs.existsSync(oversizedPath)) {
        fs.unlinkSync(oversizedPath);
      }
    }
  });

  // ---------------------------------------------------------------------------
  // Test 8: Unknown billing from primary -> preserved in budget
  // ---------------------------------------------------------------------------
  it('Test 8: Unknown billing from primary -> preserved in budget', async () => {
    const mockVertexClient: MinimalGenAiClient = {
      vertexai: true,
      models: {
        generateContent: vi.fn().mockRejectedValue({
          status: 504,
          message: '504 DEADLINE_EXCEEDED'
        })
      }
    };

    const provider = createHybridGeminiLiveProvider({
      batchId: 'test_batch_dual_008',
      featureEnabled: true,
      explicitLiveAuthorization: true,
      executionContext: 'isolated_hybrid_workflow',
      model: 'gemini-3.8-flash',
      thinkingLevel: 'HIGH',
      tier: 'flex',
      vertexClient: mockVertexClient
    });

    const res = await provider.extractPage({
      batchId: 'test_batch_dual_008',
      leafletId: 'leaflet_001',
      pageNumber: 1,
      retailer: 'Test Hypermarket',
      imagePath: dummyImagePath,
      cacheKey: 'test_key_008',
      requestKind: 'full_page',
      promptText: 'test prompt'
    });

    expect(res.ok).toBe(false);
    expect(res.outcomeUnknown).toBe(true);
    expect(res.ledgerEntries?.[0].outcome).toBe('outcome_unknown');
    expect(res.ledgerEntries?.[0].usageStatus).toBe('unavailable_unknown');
  });

  // ---------------------------------------------------------------------------
  // Test 9: Spending cap reached before fallback -> halts before dispatching fallback
  // ---------------------------------------------------------------------------
  it('Test 9: Spending cap reached before fallback -> halts before dispatching fallback', async () => {
    const mockVertexClient: MinimalGenAiClient = {
      vertexai: true,
      models: {
        generateContent: vi.fn().mockRejectedValue({
          status: 503,
          message: 'Capacity unavailable'
        })
      }
    };

    const mockDevClient: MinimalGenAiClient = {
      vertexai: false,
      models: {
        generateContent: vi.fn()
      }
    };

    const provider = createHybridGeminiLiveProvider({
      batchId: 'test_batch_dual_009',
      featureEnabled: true,
      explicitLiveAuthorization: true,
      executionContext: 'isolated_hybrid_workflow',
      model: 'gemini-3.8-flash',
      thinkingLevel: 'HIGH',
      tier: 'flex',
      vertexClient: mockVertexClient,
      developerClient: mockDevClient,
      maxSpendUsd: 0.05,
      currentSpentUsd: 0.048 // Remaining budget is $0.002, less than $0.024 mean page cost
    });

    const res = await provider.extractPage({
      batchId: 'test_batch_dual_009',
      leafletId: 'leaflet_001',
      pageNumber: 1,
      retailer: 'Test Hypermarket',
      imagePath: dummyImagePath,
      cacheKey: 'test_key_009',
      requestKind: 'full_page',
      promptText: 'test prompt'
    });

    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('SPENDING_CAP_EXCEEDED');
    expect(mockDevClient.models.generateContent).not.toHaveBeenCalled();
    expect(res.fallbackActivated).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // Test 10: Fallback returns invalid schema -> handled cleanly
  // ---------------------------------------------------------------------------
  it('Test 10: Fallback returns invalid schema -> handled cleanly', async () => {
    const mockVertexClient: MinimalGenAiClient = {
      vertexai: true,
      models: {
        generateContent: vi.fn().mockRejectedValue({
          status: 503,
          message: 'Overloaded'
        })
      }
    };

    const mockDevClient: MinimalGenAiClient = {
      vertexai: false,
      models: {
        generateContent: vi.fn().mockResolvedValue({
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"broken_json": true}' }] } }],
          usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 200, serviceTier: 'flex' }
        })
      }
    };

    const provider = createHybridGeminiLiveProvider({
      batchId: 'test_batch_dual_010',
      featureEnabled: true,
      explicitLiveAuthorization: true,
      executionContext: 'isolated_hybrid_workflow',
      model: 'gemini-3.8-flash',
      thinkingLevel: 'HIGH',
      tier: 'flex',
      vertexClient: mockVertexClient,
      developerClient: mockDevClient
    });

    const res = await provider.extractPage({
      batchId: 'test_batch_dual_010',
      leafletId: 'leaflet_001',
      pageNumber: 1,
      retailer: 'Test Hypermarket',
      imagePath: dummyImagePath,
      cacheKey: 'test_key_010',
      requestKind: 'full_page',
      promptText: 'test prompt'
    });

    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('HYBRID_SCHEMA_INVALID');
    expect(res.fallbackActivated).toBe(true);
    expect(res.ledgerEntries?.length).toBe(2);
  });

  // ---------------------------------------------------------------------------
  // Test 11: Resuming completed page skips re-extraction
  // ---------------------------------------------------------------------------
  it('Test 11: Resuming completed page skips re-extraction', async () => {
    const mockExtractPage = vi.fn();
    const mockProvider = {
      providerId: 'mock_provider',
      isOfflineOrMock: true,
      model: 'gemini-3.8-flash',
      tier: 'flex' as const,
      thinkingLevel: 'HIGH' as const,
      extractPage: mockExtractPage,
      extractCardCrop: vi.fn(),
      verifyPageContext: vi.fn()
    };

    // Pre-populate genuine cache key
    const cacheService = new GeminiExtractionCacheService();
    const pageBuffer = fs.readFileSync(dummyImagePath);
    const pagePrompt = 'Extract ALL promotional offer cards visible on page 1 (Test Supermarket, leaflet_cache_test).';
    const systemPrompt = buildV3PageExtractionSystemPrompt();
    const schema = getV3LeafletPageGenAiSchema();
    const { fingerprintHash: pageCacheKey } = cacheService.computeFingerprint({
      imageBuffer: pageBuffer,
      model: 'gemini-3.8-flash',
      systemInstruction: systemPrompt,
      promptText: pagePrompt,
      promptVersion: V3_PROMPT_VERSION,
      schema,
      schemaVersion: V3_EXTRACTION_SCHEMA_VERSION,
      thinkingConfig: { thinkingLevel: 'MEDIUM' },
      serviceTier: 'flex'
    });

    const mockCacheStore = new InMemoryHybridCacheStore();
    mockCacheStore.set(pageCacheKey, {
      ok: true,
      parsedJson: JSON.parse(validV3PageJson),
      rawText: validV3PageJson,
      durationMs: 0,
      usageReported: false,
      costUsdOverride: 0
    });

    const checkpointDir = path.join(process.cwd(), 'backups/test_cache_chk');
    fs.mkdirSync(checkpointDir, { recursive: true });
    const chkPath = path.join(checkpointDir, 'checkpoint.json');
    fs.writeFileSync(chkPath, JSON.stringify({ completedPageKey: pageCacheKey }));

    const res = await runHybridPageWorkflow({
      featureEnabled: true,
      explicitAuthorization: true,
      executionContext: 'isolated_hybrid_workflow',
      batchId: 'test_batch_cache_11',
      runId: 'run_11',
      leafletId: 'leaflet_cache_test',
      pageNumber: 1,
      retailer: 'Test Supermarket',
      retailerId: 'ret_001',
      pageAssetPath: dummyImagePath,
      pageImagePath: dummyImagePath,
      cropOutputDir: checkpointDir,
      checkpointPath: chkPath,
      provider: mockProvider as any,
      cacheStore: mockCacheStore as any,
      dryRunGeometryOnly: true,
      disablePageContextVerification: true
    });

    expect(res.ok).toBe(true);
    // Page extractPage was skipped because cached response was hit
    expect(mockExtractPage).not.toHaveBeenCalled();
    // Cache entry is recorded with zero cost
    expect(res.ledgerEntries!.some((e: any) => e.cacheHit === true && e.measuredCostUsd === 0)).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // Test 12: Blocked-offer verification retains unresolved status when Vertex fallback disabled
  // ---------------------------------------------------------------------------
  it('Test 12: Blocked-offer verification retains unresolved status when Vertex fallback disabled', async () => {
    const mockOffer = {
      sourceOfferId: 'blocked_offer_001',
      titleEn: 'Ambiguous Tea 500g',
      status: 'needs_review',
      priceAfter: 15.0
    };

    const mockDevFails = {
      models: {
        generateContent: vi.fn().mockRejectedValue({
          status: 503,
          message: 'Hydrogen capacity unavailable'
        })
      }
    };

    const result = await executeHydrogenHighRecovery(
      mockOffer,
      dummyImagePath,
      ['PROMO_QTY_VS_MFG_PACK_CONFLICT'],
      {
        allowVertexStandardFallback: false,
        customClient: mockDevFails
      }
    );

    expect(result.resolved).toBe(false);
    expect(result.repairedOffer.status).toBe('needs_review');
    expect(result.error).toContain('Hydrogen capacity unavailable');
  });

  // ---------------------------------------------------------------------------
  // Test 13: Blocked-offer verification executes Vertex Standard for Neon/Argon when explicitly enabled
  // ---------------------------------------------------------------------------
  it('Test 13: Blocked-offer verification executes Vertex Standard for Neon/Argon when explicitly enabled', async () => {
    const mockOffer = {
      sourceOfferId: 'blocked_offer_002',
      titleEn: 'Lipton Green Tea 100 Bags',
      status: 'needs_review',
      priceAfter: 18.0
    };

    const mockDevFails = {
      models: {
        generateContent: vi.fn().mockRejectedValue({
          status: 503,
          message: 'Hydrogen capacity unavailable'
        })
      }
    };

    const mockVertexNeonSuccess = {
      models: {
        generateContent: vi.fn().mockResolvedValue({
          text: JSON.stringify({
            brand_en: 'Lipton',
            product_name_en: 'Green Tea 100 Bags',
            confidence: 'high',
            pricing: { price_after: 18.0 }
          }),
          usageMetadata: {
            promptTokenCount: 1200,
            candidatesTokenCount: 400
          }
        })
      }
    };

    const result = await executeHydrogenHighRecovery(
      mockOffer,
      dummyImagePath,
      ['QUANTITY_PACK_CONFLICT'],
      {
        allowVertexStandardFallback: true,
        fallbackModel: 'gemini-4-neon',
        customClient: mockDevFails,
        customVertexClient: mockVertexNeonSuccess
      }
    );

    expect(result.resolved).toBe(true);
    expect(result.providerUsed).toBe('vertex_ai');
    expect(result.modelUsed).toBe('gemini-4-neon');
    expect(mockVertexNeonSuccess.models.generateContent).toHaveBeenCalledTimes(1);
  });
});
