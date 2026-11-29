import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as crypto from 'crypto';
import { V3_EXTRACTION_SCHEMA_VERSION } from '../../../shared/schemas/leafletPageExtractionV3Schema';
import {
  V3_PROMPT_VERSION,
  V3_PROMPT_VERSION_BASELINE,
  V3_PROMPT_VERSION_CANDIDATE,
  V3_PROMPT_VERSION_CANDIDATE_R2,
  buildV3PageExtractionBaselineSystemPrompt,
  buildV3PageExtractionOptimizedR2SystemPrompt,
  buildV3PageExtractionSystemPrompt,
  estimateV3PagePromptSavings,
  getV3PromptAndSchemaFingerprints
} from '../geminiV3PromptBuilder';
import {
  B1_PROMPT_BENCHMARK_IMAGES,
  B1_PROMPT_BENCHMARK_PLAN
} from '../b1PromptOptimizationBenchmarkConfig';
import { createHybridGeminiLiveProvider } from '../hybrid/hybridGeminiLiveProvider';

describe('Wifran B1 Prompt Optimization Preflight Tests', () => {
  it('enforces version constants and schema stability', () => {
    expect(V3_PROMPT_VERSION_BASELINE).toBe('extraction_v3_stage2_r1');
    expect(V3_PROMPT_VERSION_CANDIDATE).toBe('extraction_v3_b1_opt_r1');
    expect(V3_PROMPT_VERSION_CANDIDATE_R2).toBe('extraction_v3_b1_opt_r2');
    expect(V3_EXTRACTION_SCHEMA_VERSION).toBe('wifran.extractor.card/3.0');

    // Default V3_PROMPT_VERSION resolves to candidate R2 in production following promotion
    expect(V3_PROMPT_VERSION).toBe('extraction_v3_b1_opt_r2');
  });

  it('guarantees baseline prompt hash preservation', () => {
    const baseline = buildV3PageExtractionBaselineSystemPrompt();
    const sha = crypto.createHash('sha256').update(baseline, 'utf8').digest('hex');
    expect(sha).toBe('59941075ce1b47c632e2cb0e9d58c852841bf83a98bd79b2625886d092f788ad');
  });

  it('guarantees candidate prompt hash isolation and schema byte-identity', () => {
    const baselineFp = getV3PromptAndSchemaFingerprints(V3_PROMPT_VERSION_BASELINE);
    const candidateFp = getV3PromptAndSchemaFingerprints(V3_PROMPT_VERSION_CANDIDATE);
    const candidateR2Fp = getV3PromptAndSchemaFingerprints(V3_PROMPT_VERSION_CANDIDATE_R2);

    // Prompt hashes MUST differ (cache isolation)
    expect(candidateFp.promptSha256).not.toBe(baselineFp.promptSha256);
    expect(candidateFp.promptSha256).toBe('df70e10b24213ad6d7e9bcdddb842e6e662a7e98476d05693f8b987701ee02e8');

    expect(candidateR2Fp.promptSha256).not.toBe(baselineFp.promptSha256);
    expect(candidateR2Fp.promptSha256).not.toBe(candidateFp.promptSha256);
    expect(candidateR2Fp.promptSha256).toBe('1edfed4e7925320a41587def9bcfdeb3df7cafdda55b261b2f5f6fd48cb0f336');
    expect(buildV3PageExtractionOptimizedR2SystemPrompt()).toBe(buildV3PageExtractionSystemPrompt(V3_PROMPT_VERSION_CANDIDATE_R2));

    // Schema hash MUST be 100% byte-for-byte identical across all versions
    expect(candidateFp.schemaSha256).toBe(baselineFp.schemaSha256);
    expect(candidateR2Fp.schemaSha256).toBe(baselineFp.schemaSha256);
    expect(baselineFp.schemaSha256).toBe('1633a3be8b7f828bf8c8178c66ce956497af3ae94da8112aefe3643c8f66d60f');
  });

  it('correctly dispatches prompt builder based on version argument', () => {
    const defaultPrompt = buildV3PageExtractionSystemPrompt();
    const baselinePrompt = buildV3PageExtractionSystemPrompt(V3_PROMPT_VERSION_BASELINE);
    const candidatePrompt = buildV3PageExtractionSystemPrompt(V3_PROMPT_VERSION_CANDIDATE);
    const candidateR2Prompt = buildV3PageExtractionSystemPrompt(V3_PROMPT_VERSION_CANDIDATE_R2);

    expect(defaultPrompt).toBe(candidateR2Prompt);
    expect(defaultPrompt).not.toBe(baselinePrompt);
    expect(candidatePrompt).not.toBe(baselinePrompt);
    expect(candidateR2Prompt).not.toBe(baselinePrompt);
    expect(candidateR2Prompt).not.toBe(candidatePrompt);

    // Verify key candidate R1 rules are present
    expect(candidatePrompt).toContain('THREE-WAY QUANTITY SEMANTICS');
    expect(candidatePrompt).toContain('ZERO CARTESIAN PRODUCTS');
    expect(candidatePrompt).toContain('EXPLICIT STOPPING CONDITION');
    expect(candidatePrompt).toContain('SYNTHETIC GUIDANCE EXAMPLES');

    // Verify key candidate R2 rules are present
    expect(candidateR2Prompt).toContain('Output contract: wifran.extractor.card/3.0.');
    expect(candidateR2Prompt).toContain('1. Bounding-box and crop rules');
    expect(candidateR2Prompt).toContain('components.product_graphic_box');
    expect(candidateR2Prompt).toContain('components.title_text_box');
    expect(candidateR2Prompt).toContain('Special egg-tray rule');
    expect(candidateR2Prompt).toContain('8. Merchandise domain classification');
    expect(candidateR2Prompt).toContain('9. Stopping condition');
  });

  it('computes offline prompt savings accurately', () => {
    const savingsR1 = estimateV3PagePromptSavings(V3_PROMPT_VERSION_CANDIDATE);
    expect(savingsR1.isEstimate).toBe(true);
    expect(savingsR1.baselinePromptVersion).toBe('extraction_v3_stage2_r1');
    expect(savingsR1.candidatePromptVersion).toBe('extraction_v3_b1_opt_r1');
    expect(savingsR1.baselinePromptChars).toBe(8112);
    expect(savingsR1.candidatePromptChars).toBe(6507);
    expect(savingsR1.estimatedPromptCharReduction).toBe(1605);
    expect(savingsR1.estimatedPromptTokenReduction).toBe(402);
    expect(savingsR1.estimatedPercentPromptReduction).toBe(19.8);

    const savingsR2 = estimateV3PagePromptSavings(V3_PROMPT_VERSION_CANDIDATE_R2);
    expect(savingsR2.isEstimate).toBe(true);
    expect(savingsR2.baselinePromptVersion).toBe('extraction_v3_stage2_r1');
    expect(savingsR2.candidatePromptVersion).toBe('extraction_v3_b1_opt_r2');
    expect(savingsR2.baselinePromptChars).toBe(8112);
    expect(savingsR2.candidatePromptChars).toBe(10860);
    expect(savingsR2.estimatedPromptCharReduction).toBe(-2748);
    expect(savingsR2.estimatedPromptTokenReduction).toBe(-687);
    expect(savingsR2.estimatedPercentPromptReduction).toBe(-33.9);
  });

  it('allows HybridGeminiLiveProvider to configure candidate promptVersion with mock client', async () => {
    const mockClient = {
      models: {
        generateContent: async () => ({
          text: JSON.stringify({ offers: [] }),
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50 }
        })
      }
    };

    const providerBaseline = createHybridGeminiLiveProvider({
      executionContext: 'isolated_hybrid_workflow',
      featureEnabled: true,
      explicitLiveAuthorization: true,
      client: mockClient,
      promptVersion: V3_PROMPT_VERSION_BASELINE
    });

    const providerCandidate = createHybridGeminiLiveProvider({
      executionContext: 'isolated_hybrid_workflow',
      featureEnabled: true,
      explicitLiveAuthorization: true,
      client: mockClient,
      promptVersion: V3_PROMPT_VERSION_CANDIDATE
    });

    expect(providerBaseline).toBeDefined();
    expect(providerCandidate).toBeDefined();
  });

  it('verifies 400 DPI benchmark images exist and match exact SHA-256 hashes', () => {
    for (const spec of Object.values(B1_PROMPT_BENCHMARK_IMAGES)) {
      expect(fs.existsSync(spec.path)).toBe(true);
      const buf = fs.readFileSync(spec.path);
      const sha = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
      expect(sha).toBe(spec.expectedSha256);
    }
  });

  it('validates benchmark execution plan configuration', () => {
    expect(B1_PROMPT_BENCHMARK_PLAN.length).toBe(4);
    // Balanced plan: Lulu Base -> Makkah Cand -> Makkah Base -> Lulu Cand
    expect(B1_PROMPT_BENCHMARK_PLAN[0].promptVersion).toBe(V3_PROMPT_VERSION_BASELINE);
    expect(B1_PROMPT_BENCHMARK_PLAN[0].pageKey).toBe('lulu_p2');

    expect(B1_PROMPT_BENCHMARK_PLAN[1].promptVersion).toBe(V3_PROMPT_VERSION_CANDIDATE_R2);
    expect(B1_PROMPT_BENCHMARK_PLAN[1].pageKey).toBe('makkah_p1');

    expect(B1_PROMPT_BENCHMARK_PLAN[2].promptVersion).toBe(V3_PROMPT_VERSION_BASELINE);
    expect(B1_PROMPT_BENCHMARK_PLAN[2].pageKey).toBe('makkah_p1');

    expect(B1_PROMPT_BENCHMARK_PLAN[3].promptVersion).toBe(V3_PROMPT_VERSION_CANDIDATE_R2);
    expect(B1_PROMPT_BENCHMARK_PLAN[3].pageKey).toBe('lulu_p2');

    for (const call of B1_PROMPT_BENCHMARK_PLAN) {
      expect(call.model).toBe('gemini-3.8-flash');
      expect(call.thinkingLevel).toBe('MEDIUM');
      expect(call.serviceTier).toBe('flex');
      expect(call.maxOutputTokens).toBe(65536);
    }
  });
});
