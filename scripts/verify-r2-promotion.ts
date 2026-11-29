import {
  getV3PromptAndSchemaFingerprints,
  V3_PROMPT_VERSION,
  V3_PROMPT_VERSION_BASELINE,
  V3_PROMPT_VERSION_CANDIDATE,
  V3_PROMPT_VERSION_CANDIDATE_R2,
  buildV3PageExtractionSystemPrompt
} from '../src/main/ocr/geminiV3PromptBuilder';
import { createHybridGeminiLiveProvider } from '../src/main/ocr/hybrid/hybridGeminiLiveProvider';

console.log('=== B1 PROMPT RESOLUTION VERIFICATION ===');
console.log('Active V3_PROMPT_VERSION:', V3_PROMPT_VERSION);
console.log('Baseline V3_PROMPT_VERSION_BASELINE:', V3_PROMPT_VERSION_BASELINE);
console.log('Candidate V3_PROMPT_VERSION_CANDIDATE (R1):', V3_PROMPT_VERSION_CANDIDATE);
console.log('Candidate V3_PROMPT_VERSION_CANDIDATE_R2:', V3_PROMPT_VERSION_CANDIDATE_R2);

const defaultSys = buildV3PageExtractionSystemPrompt();
const r2Sys = buildV3PageExtractionSystemPrompt(V3_PROMPT_VERSION_CANDIDATE_R2);
const baseSys = buildV3PageExtractionSystemPrompt(V3_PROMPT_VERSION_BASELINE);

console.log('\n=== DISPATCH VERIFICATION ===');
console.log('defaultPrompt === r2Prompt:', defaultSys === r2Sys);
console.log('defaultPrompt === basePrompt:', defaultSys === baseSys);

console.log('\n=== FINGERPRINT VERIFICATION ===');
const defaultFp = getV3PromptAndSchemaFingerprints();
const baseFp = getV3PromptAndSchemaFingerprints(V3_PROMPT_VERSION_BASELINE);
const r1Fp = getV3PromptAndSchemaFingerprints(V3_PROMPT_VERSION_CANDIDATE);
const r2Fp = getV3PromptAndSchemaFingerprints(V3_PROMPT_VERSION_CANDIDATE_R2);

console.log('Default FP:', defaultFp);
console.log('Baseline FP:', baseFp);
console.log('R1 FP:', r1Fp);
console.log('R2 FP:', r2Fp);

console.log('\n=== SCHEMA BYTE-IDENTITY CHECK ===');
console.log('Schema identical across Default and Baseline?:', defaultFp.schemaSha256 === baseFp.schemaSha256);
console.log('Schema identical across R1 and Baseline?:', r1Fp.schemaSha256 === baseFp.schemaSha256);
console.log('Schema identical across R2 and Baseline?:', r2Fp.schemaSha256 === baseFp.schemaSha256);

console.log('\n=== LIVE PROVIDER RESOLUTION CHECK ===');
const providerDefault = createHybridGeminiLiveProvider({
  executionContext: 'isolated_hybrid_workflow',
  featureEnabled: true,
  explicitLiveAuthorization: true
});
console.log('Provider default resolution successful?:', !!providerDefault);
