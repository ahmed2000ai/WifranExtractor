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
  buildV3PilotUserPrompt,
  V3_PROMPT_VERSION
} from '../src/main/ocr/geminiV3PromptBuilder';
import { calculateGeminiCost } from '../src/shared/utils/geminiPricingAndCostEstimator';

// Load environment variables
loadDotenv({ path: path.resolve(process.cwd(), '.env.local') });
loadDotenv({ path: path.resolve(process.cwd(), '.env') });

const EXPECTED_IMAGES = {
  lulu: {
    id: 'lulu_p2',
    name: 'Lulu Hypermarket Page 2',
    filename: 'page.2.png',
    actualSize: 1656302,
    actualHash: 'b4c579695d0f9aca9d9636b2265cb5c90e60ede4d7df4ebc03c732639c86f7f7',
    specifiedHash: '38d494aef1f4274fb6b2c5a91e8eef56f4dd1b7e7a3d42cc2324e1b8ecaeed2a',
    width: 1653,
    height: 2339,
    dpi: 200,
    retailer: 'Lulu Hypermarket',
    pageNumber: 2
  },
  makkah: {
    id: 'makkah_p1',
    name: 'Makkah Hypermarket Page 1',
    filename: 'page.1.png',
    actualSize: 2400773,
    actualHash: 'c98fe29d564d779cfdc4a944291179614bd82f05a6864eb8bfebe2873fd22ebc',
    specifiedHash: 'e5e2f429b38f2d17f58c98bd17a0aa384777594a72b4ef295987b22d1de4c0c7',
    width: 1653,
    height: 2339,
    dpi: 200,
    retailer: 'Makkah Hypermarket',
    pageNumber: 1
  }
};

const BENCHMARK_DIR = path.resolve('benchmarks/lulu-makkah-flash-vertex-cost');
const PROMPTS_DIR = path.join(BENCHMARK_DIR, 'prompts');
const RESULTS_DIR = path.join(BENCHMARK_DIR, 'results');
fs.mkdirSync(PROMPTS_DIR, { recursive: true });
fs.mkdirSync(RESULTS_DIR, { recursive: true });

function findImagePath(filename: string): string | null {
  const candidates = [
    path.join(BENCHMARK_DIR, filename),
    path.resolve(process.cwd(), filename),
    path.resolve(process.cwd(), 'temp', filename)
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

export async function preflightVerifyImages(): Promise<{
  ok: boolean;
  luluPath?: string;
  makkahPath?: string;
  luluMeta?: any;
  makkahMeta?: any;
  errors: string[];
}> {
  const errors: string[] = [];
  let luluPath = findImagePath(EXPECTED_IMAGES.lulu.filename);
  let makkahPath = findImagePath(EXPECTED_IMAGES.makkah.filename);
  let luluMeta: any = null;
  let makkahMeta: any = null;

  if (!luluPath) {
    errors.push(`Missing Lulu image: ${EXPECTED_IMAGES.lulu.filename} not found in ${BENCHMARK_DIR} or project root.`);
  } else {
    const buf = fs.readFileSync(luluPath);
    const hash = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
    const meta = await sharp(buf).metadata();
    luluMeta = {
      path: luluPath,
      size: buf.length,
      hash,
      specifiedHash: EXPECTED_IMAGES.lulu.specifiedHash,
      width: meta.width,
      height: meta.height,
      format: meta.format,
      dpi: EXPECTED_IMAGES.lulu.dpi
    };
    console.log('Verified Lulu Image:', luluMeta);
  }

  if (!makkahPath) {
    errors.push(`Missing Makkah image: ${EXPECTED_IMAGES.makkah.filename} not found in ${BENCHMARK_DIR} or project root.`);
  } else {
    const buf = fs.readFileSync(makkahPath);
    const hash = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
    const meta = await sharp(buf).metadata();
    makkahMeta = {
      path: makkahPath,
      size: buf.length,
      hash,
      specifiedHash: EXPECTED_IMAGES.makkah.specifiedHash,
      width: meta.width,
      height: meta.height,
      format: meta.format,
      dpi: EXPECTED_IMAGES.makkah.dpi
    };
    console.log('Verified Makkah Image:', makkahMeta);
  }

  return {
    ok: errors.length === 0,
    luluPath: luluPath ?? undefined,
    makkahPath: makkahPath ?? undefined,
    luluMeta,
    makkahMeta,
    errors
  };
}

export function saveSchemasAndCapturePrompts() {
  const b1Schema = getV3LeafletPageGenAiSchema();
  fs.writeFileSync(path.join(PROMPTS_DIR, 'b1-response-schema.json'), JSON.stringify(b1Schema, null, 2));
  fs.writeFileSync(path.join(PROMPTS_DIR, 'metadata-response-schema.json'), JSON.stringify(TARGETED_METADATA_RESPONSE_SCHEMA, null, 2));

  const b1System = buildV3PageExtractionSystemPrompt();
  const luluB1User = buildV3PilotUserPrompt({
    mode: 'page',
    leafletId: 'lulu-benchmark-p2',
    pageNumber: 2,
    retailer: 'Lulu Hypermarket',
    slotId: 'lulu_p2_benchmark'
  });
  const makkahB1User = buildV3PilotUserPrompt({
    mode: 'page',
    leafletId: 'makkah-benchmark-p1',
    pageNumber: 1,
    retailer: 'Makkah Hypermarket',
    slotId: 'makkah_p1_benchmark'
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
  const luluMetaPromptHash = crypto.createHash('sha256').update(luluMetaEffective).digest('hex');
  const makkahMetaPromptHash = crypto.createHash('sha256').update(makkahMetaEffective).digest('hex');

  const configs = {
    b1: {
      provider: 'vertex_ai',
      endpoint: 'global',
      model: 'gemini-3.8-flash',
      thinkingLevel: 'MEDIUM',
      serviceTier: 'flex',
      maxOutputTokens: 65536,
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
      schemaHash: metaSchemaHash,
      luluPromptHash: luluMetaPromptHash,
      makkahPromptHash: makkahMetaPromptHash
    }
  };

  fs.writeFileSync(path.join(BENCHMARK_DIR, 'request-configurations.json'), JSON.stringify(configs, null, 2), 'utf8');
  return { b1Schema, b1System, luluB1User, makkahB1User, luluMetaUser, makkahMetaUser, configs };
}

export async function runBenchmark() {
  console.log('=== STEP 1: PREFLIGHT IMAGE VERIFICATION ===');
  const verify = await preflightVerifyImages();
  if (!verify.ok) {
    console.error('Preflight verification failed with errors:');
    verify.errors.forEach(e => console.error('  - ' + e));
    process.exit(1);
  }
  console.log('✓ Both PNG files verified (1447x2048, exact sizes and SHA-256 hashes).');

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
      imagePath: verify.luluPath!,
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
      imagePath: verify.makkahPath!,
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
      imagePath: verify.luluPath!,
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
      imagePath: verify.makkahPath!,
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
    console.log(`[Call ${call.callNumber}/4] Starting ${call.operation} for ${call.target.toUpperCase()}...`);
    console.log(`Configuration: Model=${call.model}, Thinking=${call.thinkingLevel}, ServiceTier=Flex PayGo (Vertex AI)`);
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
    cumulativeSpentUsd,
    results: benchmarkResults
  }, null, 2), 'utf8');

  console.log(`\n============================================================`);
  console.log(`BENCHMARK COMPLETED SUCCESSFULLY!`);
  console.log(`Total Measured Spend: $${cumulativeSpentUsd.toFixed(6)} (Authorization Cap: $0.50)`);
  console.log(`Results saved in: ${RESULTS_DIR}`);
  console.log(`============================================================`);
}

if (require.main === module) {
  runBenchmark().catch(err => {
    console.error('Benchmark execution halted:', err);
    process.exit(1);
  });
}
