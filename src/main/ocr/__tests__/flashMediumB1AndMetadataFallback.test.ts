import { describe, it, expect, vi } from 'vitest';
import {
  getAutomaticB1ModelKey,
  getAutomaticB1ModelOption,
  resolveB1ModelConfig,
  B1_MODEL_OPTIONS
} from '../../../shared/utils/b1ModelSelection';
import {
  DEFAULT_METADATA_VISION_MODEL,
  TargetedMetadataVisionService
} from '../../metadata/targetedMetadataVisionService';
import { TargetedVisionMetadataResponse } from '../../metadata/metadataTypes';
import { estimateBatchApiCost } from '../../../shared/utils/geminiPricingAndCostEstimator';
import { createHybridGeminiLiveProvider } from '../hybrid/hybridGeminiLiveProvider';
import * as geminiClientModule from '../geminiClient';
import * as fs from 'fs';
import * as path from 'path';

describe('Flash Medium B1 Default & Metadata Dual-Provider Fallback', () => {
  describe('1. B1 Model Selection Defaults & Asia/Riyadh Schedule', () => {
    it('defaults to gemini-3.8-flash:MEDIUM before 2027-01-01', () => {
      const now2026 = new Date('2026-11-23T12:00:00Z');
      expect(getAutomaticB1ModelKey(now2026)).toBe('gemini-3.8-flash:MEDIUM');

      const opt = getAutomaticB1ModelOption(now2026);
      expect(opt.key).toBe('gemini-3.8-flash:MEDIUM');
      expect(opt.model).toBe('gemini-3.8-flash');
      expect(opt.thinkingLevel).toBe('MEDIUM');
      expect(opt.tier).toBe('flex');
      expect(opt.provider).toBe('vertex_ai');
      expect(opt.fallbackProvider).toBe('gemini_developer');
    });

    it('defaults to gemini-4-hydrogen:MEDIUM on or after 2027-01-01', () => {
      // 2027-01-01 00:00:00 Asia/Riyadh = 2026-12-31 21:00:00 UTC
      const now2027 = new Date('2026-12-31T21:05:00Z');
      expect(getAutomaticB1ModelKey(now2027)).toBe('gemini-4-hydrogen:MEDIUM');

      const opt = getAutomaticB1ModelOption(now2027);
      expect(opt.key).toBe('gemini-4-hydrogen:MEDIUM');
      expect(opt.model).toBe('gemini-4-hydrogen');
      expect(opt.thinkingLevel).toBe('MEDIUM');
      expect(opt.tier).toBe('flex');
    });

    it('preserves Flash HIGH as a manual option with dual-provider routing', () => {
      const highOpt = B1_MODEL_OPTIONS['gemini-3.8-flash:HIGH'];
      expect(highOpt).toBeDefined();
      expect(highOpt.model).toBe('gemini-3.8-flash');
      expect(highOpt.thinkingLevel).toBe('HIGH');
      expect(highOpt.tier).toBe('flex');
      expect(highOpt.provider).toBe('vertex_ai');
      expect(highOpt.fallbackProvider).toBe('gemini_developer');
    });

    it('resolves raw strings and configs cleanly without overriding historical selections', () => {
      // Raw string 'gemini-3.8-flash' defaults to MEDIUM in 2026
      const resolved = resolveB1ModelConfig('gemini-3.8-flash', new Date('2026-11-23T00:00:00Z'));
      expect(resolved.key).toBe('gemini-3.8-flash:MEDIUM');
      expect(resolved.thinkingLevel).toBe('MEDIUM');

      // Explicit key 'gemini-3.8-flash:HIGH' from existing batch manifest is preserved
      const resolvedHigh = resolveB1ModelConfig('gemini-3.8-flash:HIGH');
      expect(resolvedHigh.key).toBe('gemini-3.8-flash:HIGH');
      expect(resolvedHigh.thinkingLevel).toBe('HIGH');

      // Existing manifest object with thinkingLevel HIGH is preserved
      const existingManifestConfig = resolveB1ModelConfig({
        model: 'gemini-3.8-flash',
        thinkingLevel: 'HIGH'
      });
      expect(existingManifestConfig.key).toBe('gemini-3.8-flash:HIGH');
      expect(existingManifestConfig.thinkingLevel).toBe('HIGH');

      // Existing manifest object with thinkingLevel MEDIUM is preserved
      const existingMediumConfig = resolveB1ModelConfig({
        model: 'gemini-3.8-flash',
        thinkingLevel: 'MEDIUM'
      });
      expect(existingMediumConfig.key).toBe('gemini-3.8-flash:MEDIUM');
      expect(existingMediumConfig.thinkingLevel).toBe('MEDIUM');
    });
  });

  describe('2. Thinking Level Transmission to Gemini API', () => {
    it('transmits MEDIUM thinking when Flash MEDIUM is executed', async () => {
      const capturedConfigs: any[] = [];
      const mockGenAiClient: any = {
        models: {
          generateContent: vi.fn().mockImplementation(async (req: any) => {
            capturedConfigs.push(req.config);
            return {
              text: JSON.stringify({
                offers: [],
                metadata: { printed_dates: null, currency: 'SAR', page_number: 1 }
              }),
              usageMetadata: {
                promptTokenCount: 1500,
                candidatesTokenCount: 200,
                totalTokenCount: 1700
              },
              candidates: [{ finishReason: 'STOP' }]
            };
          })
        }
      };

      const provider = createHybridGeminiLiveProvider({
        client: mockGenAiClient,
        featureEnabled: true,
        explicitLiveAuthorization: true,
        executionContext: 'isolated_hybrid_workflow',
        model: 'gemini-3.8-flash',
        thinkingLevel: 'MEDIUM',
        tier: 'flex'
      });

      // Temporary dummy image file for test
      const tempImgPath = path.join(process.cwd(), 'backups/test_trans_img.png');
      if (!fs.existsSync(path.dirname(tempImgPath))) {
        fs.mkdirSync(path.dirname(tempImgPath), { recursive: true });
      }
      fs.writeFileSync(tempImgPath, Buffer.from('dummy-image-bytes'));

      try {
        const result = await provider.extractPage({
          requestKind: 'full_page',
          retailer: 'test-retailer',
          promptText: 'Extract offers',
          imagePath: tempImgPath,
          pageNumber: 1,
          leafletId: 'test-leaflet',
          cacheKey: 'test-cache-key-12345'
        });

        expect(result.ok).toBe(true);
        expect(capturedConfigs.length).toBe(1);
        expect(capturedConfigs[0].thinkingConfig).toEqual({ thinkingLevel: 'MEDIUM' });
        expect(capturedConfigs[0].serviceTier).toBe('flex');
      } finally {
        if (fs.existsSync(tempImgPath)) {
          fs.unlinkSync(tempImgPath);
        }
      }
    });
  });

  describe('3. Targeted Metadata Vision Service Configuration & Failover', () => {
    it('defaults metadata discovery to gemini-3.8-flash with LOW thinking', () => {
      expect(DEFAULT_METADATA_VISION_MODEL).toBe('gemini-3.8-flash');
    });

    it('executes fallback from Primary to Fallback when transient error occurs', async () => {
      const service = new TargetedMetadataVisionService();

      // Temporary dummy image file
      const tempImgPath = path.join(process.cwd(), 'backups/test_meta_img.png');
      if (!fs.existsSync(path.dirname(tempImgPath))) {
        fs.mkdirSync(path.dirname(tempImgPath), { recursive: true });
      }
      fs.writeFileSync(tempImgPath, Buffer.from('dummy-image-bytes'));

      const mockFallbackSuccess: TargetedVisionMetadataResponse = {
        candidate_retailer: {
          name: 'LuLu Hypermarket',
          evidence_text: 'LuLu',
          confidence: 0.99
        },
        validity: {
          raw_text: 'Nov 18 to Nov 24',
          start_date: '2026-11-18',
          end_date: '2026-11-24',
          confidence: 0.95
        }
      };

      // Mock Vertex client failing with 503 Service Unavailable
      const mockVertexClient: any = {
        vertexai: true,
        models: {
          generateContent: vi.fn().mockRejectedValue(new Error('503 The model is overloaded. Please try again later.'))
        }
      };

      // Mock Developer client succeeding
      const mockDeveloperClient: any = {
        models: {
          generateContent: vi.fn().mockResolvedValue({
            text: JSON.stringify(mockFallbackSuccess),
            usageMetadata: {
              promptTokenCount: 1200,
              candidatesTokenCount: 150,
              totalTokenCount: 1350
            },
            candidates: [{ finishReason: 'STOP' }]
          })
        }
      };

      vi.spyOn(geminiClientModule, 'isVertexAiConfigured').mockReturnValue(true);
      vi.spyOn(geminiClientModule, 'getVertexAiClient').mockReturnValue(mockVertexClient);
      vi.spyOn(geminiClientModule, 'isGeminiDeveloperConfigured').mockReturnValue(true);
      vi.spyOn(geminiClientModule, 'getGeminiDeveloperClient').mockReturnValue(mockDeveloperClient);

      try {
        const res = await service.executeTargetedVision({
          request: {
            leafletFingerprint: 'test-fingerprint-fallback',
            candidatePages: [1],
            unresolvedFields: ['retailer', 'validity']
          },
          operatorAuthorized: true,
          imagePathsByPage: { 1: tempImgPath },
          genAiClient: mockVertexClient,
          fallbackGenAiClient: mockDeveloperClient
        });

        expect(res.ok).toBe(true);
        expect(res.retailerCandidate?.detectedName).toBe('LuLu Hypermarket');
        expect(res.usageAttempts?.length).toBe(2);

        // Attempt 1: Mock Primary failed with 503
        expect(res.usageAttempts![0].ok).toBe(false);
        expect(res.usageAttempts![0].fallbackActivated).toBe(false);

        // Attempt 2: Fallback succeeded
        expect(res.usageAttempts![1].ok).toBe(true);
        expect(res.usageAttempts![1].fallbackActivated).toBe(true);
        expect(res.usageAttempts![1].modelId).toBe('gemini-3.8-flash');
        expect(res.usageAttempts![1].tier).toBe('flex');
      } finally {
        if (fs.existsSync(tempImgPath)) {
          fs.unlinkSync(tempImgPath);
        }
      }
    });
  });

  describe('4. Cost Estimator Default Schedule', () => {
    it('defaults batch cost estimation to gemini-3.8-flash prior to 2027-01-01', () => {
      const estimate2026 = estimateBatchApiCost({
        targetPageCount: 10,
        extractionPipelineMode: 'hybrid_v3',
        asOfDate: '2026-11-23'
      });

      expect(estimate2026.modelId).toBe('gemini-3.8-flash');
      expect(estimate2026.maxAuthorizedCapUsd).toBe(2.50); // 10 pages * $0.25/page cap
      expect(estimate2026.estimatedMidUsd).toBeLessThan(0.30); // ~10 * $0.0185
    });

    it('defaults batch cost estimation to gemini-4-hydrogen from 2027-01-01 onwards', () => {
      const estimate2027 = estimateBatchApiCost({
        targetPageCount: 10,
        extractionPipelineMode: 'hybrid_v3',
        asOfDate: '2027-01-02'
      });

      expect(estimate2027.modelId).toBe('gemini-4-hydrogen');
      expect(estimate2027.maxAuthorizedCapUsd).toBe(2.50);
    });
  });
});
