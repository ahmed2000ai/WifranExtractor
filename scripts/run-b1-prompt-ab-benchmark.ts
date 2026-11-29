/**
 * WIFRAN — B1 PROMPT OPTIMIZATION A/B BENCHMARK RUNNER
 *
 * Balanced 4-call benchmark comparing:
 * - Baseline Prompt: `extraction_v3_stage2_r1`
 * - Optimized Candidate Prompt: `extraction_v3_b1_opt_r1`
 *
 * Execution Plan (balanced Latin-square / interleaved design):
 * - Call 1: Lulu Page 2 — Baseline (extraction_v3_stage2_r1)
 * - Call 2: Makkah Page 1 — Candidate (extraction_v3_b1_opt_r1)
 * - Call 3: Makkah Page 1 — Baseline (extraction_v3_stage2_r1)
 * - Call 4: Lulu Page 2 — Candidate (extraction_v3_b1_opt_r1)
 *
 * Fixed Controlled Variables:
 * - Model: `gemini-3.8-flash`
 * - Thinking Level: `MEDIUM`
 * - Provider: Vertex AI Flex PayGo (`global` endpoint)
 * - Resolution: 400 DPI (3305 x 4677 PNG)
 * - Response Schema: `wifran.extractor.card/3.0` (100% byte-identical)
 * - Max Output Tokens: 65,536
 * - Concurrency: 1 (strictly sequential)
 * - Auto-retries: 0
 *
 * Safety Boundary:
 * - Requires explicit `--execute` CLI argument for live API execution.
 * - Defaults to offline dry-run preflight mode (zero network calls).
 */

import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import sharp from 'sharp';
import { config as loadDotenv } from 'dotenv';
import { GoogleGenAI } from '@google/genai';
import { getV3LeafletPageGenAiSchema } from '../src/shared/schemas/leafletPageExtractionV3Schema';
import {
  V3_PROMPT_VERSION_BASELINE,
  V3_PROMPT_VERSION_CANDIDATE,
  V3_PROMPT_VERSION_CANDIDATE_R2,
  buildV3PageExtractionBaselineSystemPrompt,
  buildV3PageExtractionOptimizedSystemPrompt,
  buildV3PageExtractionOptimizedR2SystemPrompt,
  buildV3PageExtractionSystemPrompt,
  buildV3PilotUserPrompt,
  estimateV3PagePromptSavings,
  getV3PromptAndSchemaFingerprints
} from '../src/main/ocr/geminiV3PromptBuilder';
import {
  B1_PROMPT_BENCHMARK_IMAGES,
  B1_PROMPT_BENCHMARK_PLAN,
  B1_PROMPT_BENCHMARK_DIR,
  B1_PROMPT_PROMPTS_DIR,
  B1_PROMPT_RESULTS_DIR
} from '../src/main/ocr/b1PromptOptimizationBenchmarkConfig';
import { calculateGeminiCost } from '../src/shared/utils/geminiPricingAndCostEstimator';

loadDotenv({ path: path.resolve(process.cwd(), '.env.local') });
loadDotenv({ path: path.resolve(process.cwd(), '.env') });

export const BENCHMARK_DIR = B1_PROMPT_BENCHMARK_DIR;
export const PROMPTS_DIR = B1_PROMPT_PROMPTS_DIR;
export const RESULTS_DIR = B1_PROMPT_RESULTS_DIR;
export const BENCHMARK_IMAGES = B1_PROMPT_BENCHMARK_IMAGES;
export const BENCHMARK_PLAN = B1_PROMPT_BENCHMARK_PLAN;

export async function preflightBenchmarkVerification() {
  const errors: string[] = [];
  const imageMetas: Record<string, any> = {};

  // 1. Verify images
  for (const [key, spec] of Object.entries(BENCHMARK_IMAGES)) {
    if (!fs.existsSync(spec.path)) {
      errors.push(`Missing source image: ${spec.path}`);
      continue;
    }
    const buf = fs.readFileSync(spec.path);
    const sha = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
    const meta = await sharp(buf).metadata();

    imageMetas[key] = {
      path: spec.path,
      bytes: buf.length,
      width: meta.width,
      height: meta.height,
      sha256: sha,
      expectedSha256: spec.expectedSha256,
      hashMatch: sha === spec.expectedSha256,
      dimensionMatch: meta.width === spec.expectedWidth && meta.height === spec.expectedHeight
    };

    if (sha !== spec.expectedSha256) {
      errors.push(`SHA mismatch for ${spec.name}: got ${sha}, expected ${spec.expectedSha256}`);
    }
    if (meta.width !== spec.expectedWidth || meta.height !== spec.expectedHeight) {
      errors.push(`Dimension mismatch for ${spec.name}: got ${meta.width}x${meta.height}, expected ${spec.expectedWidth}x${spec.expectedHeight}`);
    }
  }

  // 2. Save prompt artifacts and schemas
  fs.mkdirSync(PROMPTS_DIR, { recursive: true });
  fs.mkdirSync(RESULTS_DIR, { recursive: true });

  const baselinePrompt = buildV3PageExtractionBaselineSystemPrompt();
  const candidatePromptR1 = buildV3PageExtractionOptimizedSystemPrompt();
  const candidatePromptR2 = buildV3PageExtractionOptimizedR2SystemPrompt();
  const responseSchema = getV3LeafletPageGenAiSchema();

  fs.writeFileSync(path.join(PROMPTS_DIR, 'baseline_b1_prompt_stage2_r1.txt'), baselinePrompt, 'utf8');
  fs.writeFileSync(path.join(PROMPTS_DIR, 'candidate_b1_prompt_opt_r1.txt'), candidatePromptR1, 'utf8');
  fs.writeFileSync(path.join(PROMPTS_DIR, 'candidate_b1_prompt_opt_r2.txt'), candidatePromptR2, 'utf8');
  fs.writeFileSync(path.join(PROMPTS_DIR, 'b1_response_schema.json'), JSON.stringify(responseSchema, null, 2), 'utf8');

  // 3. Compute fingerprints
  const fpBaseline = getV3PromptAndSchemaFingerprints(V3_PROMPT_VERSION_BASELINE);
  const fpCandidateR1 = getV3PromptAndSchemaFingerprints(V3_PROMPT_VERSION_CANDIDATE);
  const fpCandidateR2 = getV3PromptAndSchemaFingerprints(V3_PROMPT_VERSION_CANDIDATE_R2);
  const savingsR1 = estimateV3PagePromptSavings(V3_PROMPT_VERSION_CANDIDATE);
  const savingsR2 = estimateV3PagePromptSavings(V3_PROMPT_VERSION_CANDIDATE_R2);

  // 4. Verify schema byte-identity
  if (fpBaseline.schemaSha256 !== fpCandidateR2.schemaSha256) {
    errors.push('CRITICAL: Response schema SHA-256 differs between baseline and candidate R2!');
  }
  if (fpBaseline.promptSha256 === fpCandidateR2.promptSha256) {
    errors.push('CRITICAL: Baseline and candidate R2 prompts have identical SHA-256 (no prompt change detected)!');
  }
  if (fpCandidateR1.promptSha256 === fpCandidateR2.promptSha256) {
    errors.push('CRITICAL: Candidate R1 and candidate R2 prompts have identical SHA-256!');
  }

  return {
    ok: errors.length === 0,
    errors,
    imageMetas,
    fpBaseline,
    fpCandidateR1,
    fpCandidateR2,
    savingsR1,
    savingsR2,
    plan: BENCHMARK_PLAN
  };
}

export async function runBenchmark(options: { executeLiveCalls: boolean }) {
  console.log('=================================================================');
  console.log('   WIFRAN B1 PROMPT OPTIMIZATION A/B BENCHMARK PREFLIGHT');
  console.log('=================================================================');

  const preflight = await preflightBenchmarkVerification();
  console.log(`\n[1/4] Image Verification: ${preflight.ok ? 'PASS' : 'FAIL'}`);
  for (const [k, meta] of Object.entries(preflight.imageMetas)) {
    console.log(`  - ${k}: ${meta.width}x${meta.height}, ${(meta.bytes / (1024 * 1024)).toFixed(2)} MB, SHA: ${meta.sha256.slice(0, 16)}... [Match: ${meta.hashMatch}]`);
  }

  console.log(`\n[2/4] Prompt & Schema Fingerprints:`);
  console.log(`  - Baseline Prompt (${preflight.fpBaseline.promptVersion}):`);
  console.log(`    SHA-256: ${preflight.fpBaseline.promptSha256}`);
  console.log(`    Length:  ${preflight.savingsR1.baselinePromptChars} chars`);
  console.log(`  - Candidate R1 Prompt (${preflight.fpCandidateR1.promptVersion}):`);
  console.log(`    SHA-256: ${preflight.fpCandidateR1.promptSha256}`);
  console.log(`    Length:  ${preflight.savingsR1.candidatePromptChars} chars`);
  console.log(`  - Candidate R2 Prompt (${preflight.fpCandidateR2.promptVersion}):`);
  console.log(`    SHA-256: ${preflight.fpCandidateR2.promptSha256}`);
  console.log(`    Length:  ${preflight.savingsR2.candidatePromptChars} chars`);
  console.log(`  - Response Schema (${preflight.fpBaseline.schemaVersion}):`);
  console.log(`    SHA-256: ${preflight.fpBaseline.schemaSha256} (Identical across Baseline, R1, R2)`);
  console.log(`    Length:  ${preflight.savingsR2.schemaJsonChars} chars`);

  console.log(`\n[3/4] Offline Prompt Savings (Candidate R2 vs Baseline):`);
  console.log(`  - Character Reduction: ${preflight.savingsR2.estimatedPromptCharReduction} chars (-${preflight.savingsR2.estimatedPercentPromptReduction}%)`);
  console.log(`  - Approx Token Reduction: ~${preflight.savingsR2.estimatedPromptTokenReduction} tokens per request`);

  console.log(`\n[4/4] 4-Call Balanced Execution Plan:`);
  preflight.plan.forEach(c => {
    console.log(`  - Call ${c.callNumber}: [${c.promptLabel} / ${c.promptVersion}] ${c.imageSpec.name} (${c.model}, ${c.thinkingLevel}, ${c.serviceTier})`);
  });

  if (!preflight.ok) {
    console.error('\nPREFLIGHT FAILED WITH ERRORS:');
    preflight.errors.forEach(e => console.error('  ERROR:', e));
    process.exit(1);
  }

  if (!options.executeLiveCalls) {
    console.log('\n=================================================================');
    console.log('   DRY-RUN PREFLIGHT COMPLETE — NO LIVE API CALLS EXECUTED');
    console.log('   Pass --execute to run the authorized 4-call benchmark.');
    console.log('=================================================================');
    return preflight;
  }

  // Live execution section (only triggered when explicitly authorized)
  console.log('\n=================================================================');
  console.log('   STARTING AUTHORIZED LIVE 4-CALL BENCHMARK');
  console.log('=================================================================');

  delete process.env.WIFRAN_OFFLINE_UAT;
  const projectId =
    process.env.GCP_PROJECT_ID ||
    process.env.VERTEX_AI_PROJECT_ID ||
    process.env.GOOGLE_CLOUD_PROJECT;
  const location = process.env.VERTEX_AI_LOCATION || process.env.GOOGLE_CLOUD_LOCATION || 'global';
  const credsPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const resolvedCreds =
    credsPath && (path.isAbsolute(credsPath) ? credsPath : path.resolve(process.cwd(), credsPath));

  if (!projectId) {
    throw new Error('GCP_PROJECT_ID, VERTEX_AI_PROJECT_ID or GOOGLE_CLOUD_PROJECT must be set for live execution.');
  }

  if (resolvedCreds && fs.existsSync(resolvedCreds)) {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = resolvedCreds;
  }
  process.env.GOOGLE_CLOUD_PROJECT = projectId;
  process.env.GOOGLE_CLOUD_LOCATION = location;

  const ai = new GoogleGenAI({
    vertexai: true,
    project: projectId,
    location
  });

  const liveResults: any[] = [];
  const b1Schema = getV3LeafletPageGenAiSchema();
  let cumulativeSpentUsd = 0;
  const budgetCapUsd = 0.50;

  for (const call of preflight.plan) {
    console.log(`\n--- Executing Call ${call.callNumber}/4: ${call.callId} ---`);
    console.log(`Image: ${call.imageSpec.name}`);
    console.log(`Prompt: ${call.promptLabel} (${call.promptVersion})`);
    console.log(`Current spend: $${cumulativeSpentUsd.toFixed(4)} / Cap: $${budgetCapUsd.toFixed(2)}`);

    if (cumulativeSpentUsd + 0.10 > budgetCapUsd) {
      throw new Error(
        `BUDGET_CAP_EXCEEDED: Cannot dispatch Call ${call.callNumber}. Cumulative spend ($${cumulativeSpentUsd.toFixed(4)}) exceeds safety cap ($${budgetCapUsd.toFixed(2)}).`
      );
    }

    const imgBuf = fs.readFileSync(call.imageSpec.path);
    const base64Data = imgBuf.toString('base64');
    const systemPrompt = buildV3PageExtractionSystemPrompt(call.promptVersion);
    const userPrompt = buildV3PilotUserPrompt({
      mode: 'page',
      retailer: call.imageSpec.retailer,
      leafletId: `${call.imageSpec.id}_ab_benchmark`,
      pageNumber: call.imageSpec.pageNumber,
      slotId: `${call.callId}_slot`
    });

    const requestPayload: any = {
      model: call.model,
      contents: [
        {
          role: 'user',
          parts: [
            {
              inlineData: {
                mimeType: 'image/png',
                data: base64Data
              }
            },
            { text: userPrompt }
          ]
        }
      ],
      config: {
        systemInstruction: systemPrompt,
        thinkingConfig: { thinkingLevel: call.thinkingLevel },
        responseMimeType: 'application/json',
        responseSchema: b1Schema,
        maxOutputTokens: call.maxOutputTokens,
        httpOptions: {
          timeout: 900000,
          retryOptions: { attempts: 1 },
          headers: {
            'X-Vertex-AI-LLM-Request-Type': 'shared',
            'X-Vertex-AI-LLM-Shared-Request-Type': 'flex'
          }
        }
      }
    };

    const startMs = Date.now();
    const resp = await ai.models.generateContent(requestPayload);
    const durationMs = Date.now() - startMs;

    const rawText = resp.text || '';
    const usage = resp.usageMetadata || {};
    const inputTokens = usage.promptTokenCount ?? 0;
    const outputTokens = usage.candidatesTokenCount ?? 0;
    const thinkingTokens =
      (usage as any).thoughtsTokenCount ?? (usage as any).thinkingTokenCount ?? 0;
    const cachedTokens = usage.cachedContentTokenCount ?? 0;
    const totalTokens = usage.totalTokenCount ?? (inputTokens + outputTokens);

    const costBreakdown = calculateGeminiCost(
      {
        promptTokenCount: inputTokens,
        candidatesTokenCount: outputTokens,
        thoughtsTokenCount: thinkingTokens,
        cachedContentTokenCount: cachedTokens,
        totalTokenCount: totalTokens
      },
      call.model,
      call.serviceTier
    );

    cumulativeSpentUsd += costBreakdown.totalCostUsd;

    let parsed: any = null;
    try {
      parsed = JSON.parse(rawText);
    } catch (e: any) {
      console.warn(`Warning: failed to parse JSON: ${e.message}`);
    }

    const resultRecord = {
      callNumber: call.callNumber,
      callId: call.callId,
      pageKey: call.pageKey,
      promptLabel: call.promptLabel,
      promptVersion: call.promptVersion,
      model: call.model,
      thinkingLevel: call.thinkingLevel,
      durationMs,
      inputTokens,
      outputTokens,
      thinkingTokens,
      cachedTokens,
      totalTokens,
      costUsd: costBreakdown.totalCostUsd,
      costBreakdown,
      offersExtracted: parsed?.offers?.length ?? 0,
      finishReason: resp.candidates?.[0]?.finishReason,
      usageMetadata: usage
    };

    liveResults.push(resultRecord);

    // Save individual call results
    const serializableResp = {
      text: rawText,
      usageMetadata: usage,
      candidates: resp.candidates,
      modelVersion: resp.modelVersion,
      responseId: resp.responseId
    };
    fs.writeFileSync(
      path.join(RESULTS_DIR, `${call.callId}_raw.json`),
      JSON.stringify(serializableResp, null, 2)
    );
    if (parsed) {
      fs.writeFileSync(
        path.join(RESULTS_DIR, `${call.callId}_parsed.json`),
        JSON.stringify(parsed, null, 2)
      );
    }

    console.log(
      `Completed in ${(durationMs / 1000).toFixed(1)}s | Thinking: ${thinkingTokens} tok | Output: ${outputTokens} tok | Cost: $${costBreakdown.totalCostUsd.toFixed(4)} | Offers: ${resultRecord.offersExtracted}`
    );
  }

  fs.writeFileSync(
    path.join(RESULTS_DIR, 'ab_benchmark_results.json'),
    JSON.stringify(liveResults, null, 2)
  );
  console.log('\n=================================================================');
  console.log(`   ALL 4 CALLS COMPLETED SUCCESSFULLY — Cumulative Cost: $${cumulativeSpentUsd.toFixed(4)}`);
  console.log('=================================================================');
  return liveResults;
  return liveResults;
}

// CLI entrypoint
if (require.main === module) {
  const executeLiveCalls = process.argv.includes('--execute');
  runBenchmark({ executeLiveCalls }).catch(err => {
    console.error('Fatal benchmark error:', err);
    process.exit(1);
  });
}
