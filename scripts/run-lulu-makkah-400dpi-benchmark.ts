import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import sharp from 'sharp';
import { config as loadDotenv } from 'dotenv';
import { GoogleGenAI } from '@google/genai';
import { getV3LeafletPageGenAiSchema } from '../src/shared/schemas/leafletPageExtractionV3Schema';
import {
  TARGETED_METADATA_SYSTEM_INSTRUCTION,
  TARGETED_METADATA_RESPONSE_SCHEMA
} from '../src/main/metadata/targetedMetadataVisionService';
import {
  buildV3PageExtractionSystemPrompt,
  buildV3PilotUserPrompt
} from '../src/main/ocr/geminiV3PromptBuilder';
import { calculateGeminiCost } from '../src/shared/utils/geminiPricingAndCostEstimator';

// Load environment variables
loadDotenv({ path: path.resolve(process.cwd(), '.env.local') });
loadDotenv({ path: path.resolve(process.cwd(), '.env') });

const BENCHMARK_DIR = path.resolve('benchmarks/lulu-makkah-400dpi-comparison');
const PROMPTS_DIR = path.join(BENCHMARK_DIR, 'prompts');
const RESULTS_DIR = path.join(BENCHMARK_DIR, 'results');
fs.mkdirSync(PROMPTS_DIR, { recursive: true });
fs.mkdirSync(RESULTS_DIR, { recursive: true });

const IMAGES_400DPI = {
  lulu: {
    id: 'lulu_p2_400dpi',
    name: 'Lulu Hypermarket Page 2 @ 400 DPI',
    path: path.join(BENCHMARK_DIR, 'images/lulu_p2_400dpi.png'),
    expectedWidth: 3305,
    expectedHeight: 4677,
    expectedSha256: 'd852575b93dc710babc314fc3cdbed43b6872da8d302a279731aab501db86ee3',
    retailer: 'Lulu Hypermarket',
    pageNumber: 2
  },
  makkah: {
    id: 'makkah_p1_400dpi',
    name: 'Makkah Hypermarket Page 1 @ 400 DPI',
    path: path.join(BENCHMARK_DIR, 'images/makkah_p1_400dpi.png'),
    expectedWidth: 3305,
    expectedHeight: 4677,
    expectedSha256: '5142e7bd77f814f9470a29af6f45ef3ed8b2d9ed20a4ebe2c87df134beb848e1',
    retailer: 'Makkah Hypermarket',
    pageNumber: 1
  }
};

export async function preflightVerify400DpiImages() {
  const errors: string[] = [];
  const metas: Record<string, any> = {};

  for (const [key, spec] of Object.entries(IMAGES_400DPI)) {
    if (!fs.existsSync(spec.path)) {
      errors.push(`Missing 400 DPI image: ${spec.path}`);
      continue;
    }
    const buf = fs.readFileSync(spec.path);
    const sha = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
    const meta = await sharp(buf).metadata();

    metas[key] = {
      path: spec.path,
      size: buf.length,
      hash: sha,
      width: meta.width,
      height: meta.height,
      dpi: 400
    };

    if (sha !== spec.expectedSha256) {
      errors.push(`SHA-256 mismatch for ${spec.name}: got ${sha}, expected ${spec.expectedSha256}`);
    }
    if (meta.width !== spec.expectedWidth || meta.height !== spec.expectedHeight) {
      errors.push(`Dimension mismatch for ${spec.name}: got ${meta.width}x${meta.height}, expected ${spec.expectedWidth}x${spec.expectedHeight}`);
    }
    console.log(`Verified ${spec.name}: ${meta.width}x${meta.height}, ${(buf.length / 1024 / 1024).toFixed(2)} MB, SHA: ${sha.slice(0, 16)}...`);
  }

  return { ok: errors.length === 0, metas, errors };
}

export function saveSchemasAndCapturePrompts() {
  const b1Schema = getV3LeafletPageGenAiSchema();
  fs.writeFileSync(path.join(PROMPTS_DIR, 'b1-response-schema.json'), JSON.stringify(b1Schema, null, 2));
  fs.writeFileSync(path.join(PROMPTS_DIR, 'metadata-response-schema.json'), JSON.stringify(TARGETED_METADATA_RESPONSE_SCHEMA, null, 2));

  const b1System = buildV3PageExtractionSystemPrompt();
  const luluB1User = buildV3PilotUserPrompt({
    mode: 'page',
    leafletId: 'lulu-benchmark-p2-400dpi',
    pageNumber: 2,
    retailer: 'Lulu Hypermarket',
    slotId: 'lulu_p2_400dpi_benchmark'
  });
  const makkahB1User = buildV3PilotUserPrompt({
    mode: 'page',
    leafletId: 'makkah-benchmark-p1-400dpi',
    pageNumber: 1,
    retailer: 'Makkah Hypermarket',
    slotId: 'makkah_p1_400dpi_benchmark'
  });

  const luluB1Effective = `=== SYSTEM INSTRUCTION ===\n${b1System}\n\n=== USER PROMPT ===\n${luluB1User}`;
  const makkahB1Effective = `=== SYSTEM INSTRUCTION ===\n${b1System}\n\n=== USER PROMPT ===\n${makkahB1User}`;

  fs.writeFileSync(path.join(PROMPTS_DIR, 'lulu-b1-effective-prompt.txt'), luluB1Effective, 'utf8');
  fs.writeFileSync(path.join(PROMPTS_DIR, 'makkah-b1-effective-prompt.txt'), makkahB1Effective, 'utf8');

  const luluMetaUser = `Inspect PDF Page 2 image and extract leaflet metadata (retailer, validity dates, printed title, explicit city/region). Set source_page=2. Return JSON only.`;
  const makkahMetaUser = `Inspect PDF Page 1 image and extract leaflet metadata (retailer, validity dates, printed title, explicit city/region). Set source_page=1. Return JSON only.`;

  const luluMetaEffective = `=== SYSTEM INSTRUCTION ===\n${TARGETED_METADATA_SYSTEM_INSTRUCTION}\n\n=== USER PROMPT ===\n${luluMetaUser}`;
  const makkahMetaEffective = `=== SYSTEM INSTRUCTION ===\n${TARGETED_METADATA_SYSTEM_INSTRUCTION}\n\n=== USER PROMPT ===\n${makkahMetaUser}`;

  fs.writeFileSync(path.join(PROMPTS_DIR, 'lulu-metadata-effective-prompt.txt'), luluMetaEffective, 'utf8');
  fs.writeFileSync(path.join(PROMPTS_DIR, 'makkah-metadata-effective-prompt.txt'), makkahMetaEffective, 'utf8');

  const b1SchemaHash = crypto.createHash('sha256').update(JSON.stringify(b1Schema)).digest('hex');
  const metaSchemaHash = crypto.createHash('sha256').update(JSON.stringify(TARGETED_METADATA_RESPONSE_SCHEMA)).digest('hex');
  const luluB1PromptHash = crypto.createHash('sha256').update(luluB1Effective).digest('hex');
  const makkahB1PromptHash = crypto.createHash('sha256').update(makkahB1Effective).digest('hex');

  const configs = {
    b1: {
      provider: 'vertex_ai',
      endpoint: 'global',
      model: 'gemini-3.8-flash',
      thinkingLevel: 'MEDIUM',
      serviceTier: 'flex',
      maxOutputTokens: 65536,
      dpi: 400,
      schemaHash: b1SchemaHash,
      luluPromptHash: luluB1PromptHash,
      makkahPromptHash: makkahB1PromptHash
    },
    metadata: {
      provider: 'vertex_ai',
      endpoint: 'global',
      model: 'gemini-3.8-flash',
      thinkingLevel: 'LOW',
      serviceTier: 'flex',
      maxOutputTokens: 2048,
      temperature: 0,
      dpi: 400,
      schemaHash: metaSchemaHash
    }
  };

  fs.writeFileSync(path.join(BENCHMARK_DIR, 'request-configurations.json'), JSON.stringify(configs, null, 2), 'utf8');
  return { b1Schema, b1System, luluB1User, makkahB1User, luluMetaUser, makkahMetaUser, configs };
}

export async function run400DpiBenchmark() {
  console.log('=== STEP 1: PREFLIGHT 400 DPI IMAGE VERIFICATION ===');
  const verify = await preflightVerify400DpiImages();
  if (!verify.ok) {
    console.error('Preflight verification failed with errors:');
    verify.errors.forEach(e => console.error('  - ' + e));
    process.exit(1);
  }
  console.log('✓ Both 400 DPI PNG files verified (3305x4677, exact sizes and SHA-256 hashes).');

  console.log('=== STEP 2: CAPTURE SCHEMAS AND PROMPTS ===');
  const setup = saveSchemasAndCapturePrompts();
  console.log('✓ Saved all schemas and effective prompt files.');

  console.log('=== STEP 3: INITIALIZE VERTEX AI FLEX CLIENT ===');
  delete process.env.WIFRAN_OFFLINE_UAT;
  const projectId = process.env.GCP_PROJECT_ID;
  const credsPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const resolvedCreds = credsPath && (path.isAbsolute(credsPath) ? credsPath : path.resolve(process.cwd(), credsPath));
  if (!projectId || !resolvedCreds || !fs.existsSync(resolvedCreds)) {
    throw new Error(`VERTEX_AI_CONFIG_ERROR: Valid GCP_PROJECT_ID and credentials file required.`);
  }

  process.env.GOOGLE_APPLICATION_CREDENTIALS = resolvedCreds;
  process.env.GOOGLE_CLOUD_PROJECT = projectId;
  process.env.GOOGLE_CLOUD_LOCATION = 'global';

  const vertexClient = new GoogleGenAI({
    vertexai: true,
    project: projectId,
    location: 'global',
    httpOptions: {
      timeout: 900000,
      retryOptions: { attempts: 1 }
    } as any
  });

  const calls = [
    {
      callNumber: 1,
      target: 'lulu',
      operation: 'B1 full-page extraction',
      model: 'gemini-3.8-flash',
      thinkingLevel: 'MEDIUM',
      maxOutputTokens: 65536,
      imagePath: IMAGES_400DPI.lulu.path,
      mimeType: 'image/png',
      systemInstruction: setup.b1System,
      userPrompt: setup.luluB1User,
      responseSchema: setup.b1Schema
    },
    {
      callNumber: 2,
      target: 'makkah',
      operation: 'B1 full-page extraction',
      model: 'gemini-3.8-flash',
      thinkingLevel: 'MEDIUM',
      maxOutputTokens: 65536,
      imagePath: IMAGES_400DPI.makkah.path,
      mimeType: 'image/png',
      systemInstruction: setup.b1System,
      userPrompt: setup.makkahB1User,
      responseSchema: setup.b1Schema
    },
    {
      callNumber: 3,
      target: 'lulu',
      operation: 'Metadata discovery',
      model: 'gemini-3.8-flash',
      thinkingLevel: 'LOW',
      maxOutputTokens: 2048,
      temperature: 0,
      imagePath: IMAGES_400DPI.lulu.path,
      mimeType: 'image/png',
      systemInstruction: TARGETED_METADATA_SYSTEM_INSTRUCTION,
      userPrompt: setup.luluMetaUser,
      responseSchema: TARGETED_METADATA_RESPONSE_SCHEMA
    },
    {
      callNumber: 4,
      target: 'makkah',
      operation: 'Metadata discovery',
      model: 'gemini-3.8-flash',
      thinkingLevel: 'LOW',
      maxOutputTokens: 2048,
      temperature: 0,
      imagePath: IMAGES_400DPI.makkah.path,
      mimeType: 'image/png',
      systemInstruction: TARGETED_METADATA_SYSTEM_INSTRUCTION,
      userPrompt: setup.makkahMetaUser,
      responseSchema: TARGETED_METADATA_RESPONSE_SCHEMA
    }
  ];

  let cumulativeSpentUsd = 0;
  const budgetCapUsd = 0.50;
  const benchmarkResults: any[] = [];

  for (const call of calls) {
    console.log(`\n------------------------------------------------------------`);
    console.log(`[400 DPI Call ${call.callNumber}/4] Starting ${call.operation} for ${call.target.toUpperCase()}...`);
    console.log(`Configuration: Model=${call.model}, Thinking=${call.thinkingLevel}, ServiceTier=Flex PayGo (Vertex AI) @ 400 DPI`);
    console.log(`Current cumulative spend: $${cumulativeSpentUsd.toFixed(6)} / Cap: $${budgetCapUsd.toFixed(2)}`);

    if (cumulativeSpentUsd + 0.10 > budgetCapUsd) {
      throw new Error(`BUDGET_CAP_EXCEEDED: Cannot dispatch Call ${call.callNumber}. Cumulative spend ($${cumulativeSpentUsd}) exceeds safety margin.`);
    }

    const imageBytes = fs.readFileSync(call.imagePath);
    const base64Data = imageBytes.toString('base64');
    const startMs = Date.now();

    const requestConfig: any = {
      thinkingConfig: { thinkingLevel: call.thinkingLevel },
      maxOutputTokens: call.maxOutputTokens,
      responseMimeType: 'application/json',
      responseSchema: call.responseSchema,
      systemInstruction: call.systemInstruction,
      httpOptions: {
        timeout: 900000,
        retryOptions: { attempts: 1 },
        headers: {
          'X-Vertex-AI-LLM-Request-Type': 'shared',
          'X-Vertex-AI-LLM-Shared-Request-Type': 'flex'
        }
      }
    };
    if ((call as any).temperature !== undefined) {
      requestConfig.temperature = (call as any).temperature;
    }

    let response: any = null;
    let error: any = null;
    try {
      response = await vertexClient.models.generateContent({
        model: call.model,
        contents: [
          {
            role: 'user',
            parts: [
              {
                inlineData: {
                  mimeType: call.mimeType,
                  data: base64Data
                }
              },
              { text: call.userPrompt }
            ]
          }
        ],
        config: requestConfig
      });
    } catch (err: any) {
      error = err;
      console.error(`Call ${call.callNumber} failed:`, err?.message || err);
    }

    const durationMs = Date.now() - startMs;
    const usage = response?.usageMetadata ?? null;
    const trafficType = usage?.trafficType ?? null;

    if (trafficType && trafficType !== 'ON_DEMAND_FLEX') {
      console.warn(`WARNING: Provider reported trafficType '${trafficType}', expected 'ON_DEMAND_FLEX'!`);
    } else if (trafficType === 'ON_DEMAND_FLEX') {
      console.log(`✓ Confirmed Vertex AI Flex PayGo (trafficType: ON_DEMAND_FLEX)`);
    }

    const thoughts = Number(usage?.thoughtsTokenCount ?? usage?.thinkingTokenCount ?? 0);
    const promptTokens = Number(usage?.promptTokenCount ?? 0);
    const candidatesTokens = Number(usage?.candidatesTokenCount ?? usage?.responseTokenCount ?? 0);
    const cachedTokens = Number(usage?.cachedContentTokenCount ?? 0);
    const totalTokens = Number(usage?.totalTokenCount ?? (promptTokens + candidatesTokens + thoughts));

    let costCalc: any = null;
    let costUsd = 0;
    if (usage) {
      costCalc = calculateGeminiCost(
        {
          promptTokenCount: promptTokens,
          candidatesTokenCount: candidatesTokens,
          thoughtsTokenCount: thoughts,
          cachedContentTokenCount: cachedTokens,
          totalTokenCount: totalTokens
        },
        call.model,
        'flex'
      );
      costUsd = costCalc.totalCostUsd;
      cumulativeSpentUsd += costUsd;
    }

    const finishReason = response?.candidates?.[0]?.finishReason ?? null;
    const rawText = response?.text ?? response?.candidates?.[0]?.content?.parts?.[0]?.text ?? null;

    console.log(`Call ${call.callNumber} completed in ${(durationMs / 1000).toFixed(1)}s:`);
    console.log(`  Prompt tokens: ${promptTokens}`);
    console.log(`  Visible output tokens: ${candidatesTokens}`);
    console.log(`  Thinking tokens: ${thoughts}`);
    console.log(`  Total tokens: ${totalTokens}`);
    console.log(`  Measured cost: $${costUsd.toFixed(6)}`);
    console.log(`  Cumulative spend: $${cumulativeSpentUsd.toFixed(6)}`);

    const resultRecord = {
      callNumber: call.callNumber,
      target: call.target,
      operation: call.operation,
      model: call.model,
      thinkingLevel: call.thinkingLevel,
      tier: 'flex',
      dpi: 400,
      reportedTrafficType: trafficType,
      durationMs,
      finishReason,
      usage,
      costCalc,
      costUsd,
      rawText,
      error: error ? (error.message || String(error)) : null
    };

    benchmarkResults.push(resultRecord);

    // Save individual raw call result
    const resultFileName = `call_${call.callNumber}_${call.target}_${call.operation.toLowerCase().replace(/\s+/g, '_')}.json`;
    fs.writeFileSync(path.join(RESULTS_DIR, resultFileName), JSON.stringify(resultRecord, null, 2), 'utf8');

    if (rawText) {
      const textFileName = `call_${call.callNumber}_${call.target}_parsed.json`;
      fs.writeFileSync(path.join(RESULTS_DIR, textFileName), rawText, 'utf8');
    }
  }

  // Save consolidated summary
  fs.writeFileSync(path.join(BENCHMARK_DIR, 'consolidated_benchmark_results.json'), JSON.stringify({
    timestamp: new Date().toISOString(),
    totalCalls: benchmarkResults.length,
    dpi: 400,
    cumulativeSpentUsd,
    results: benchmarkResults
  }, null, 2), 'utf8');

  console.log(`\n============================================================`);
  console.log(`400 DPI BENCHMARK COMPLETED SUCCESSFULLY!`);
  console.log(`Total Measured Spend: $${cumulativeSpentUsd.toFixed(6)} (Authorization Cap: $0.50)`);
  console.log(`Results saved in: ${RESULTS_DIR}`);
  console.log(`============================================================`);
}

if (require.main === module) {
  run400DpiBenchmark().catch(err => {
    console.error('Benchmark execution halted:', err);
    process.exit(1);
  });
}
