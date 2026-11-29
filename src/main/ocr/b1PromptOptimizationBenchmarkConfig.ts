import * as path from 'path';
import {
  V3_PROMPT_VERSION_BASELINE,
  V3_PROMPT_VERSION_CANDIDATE,
  V3_PROMPT_VERSION_CANDIDATE_R2
} from './geminiV3PromptBuilder';

export const B1_PROMPT_BENCHMARK_DIR = path.resolve('benchmarks/b1-prompt-optimization-ab');
export const B1_PROMPT_PROMPTS_DIR = path.join(B1_PROMPT_BENCHMARK_DIR, 'prompts');
export const B1_PROMPT_RESULTS_DIR = path.join(B1_PROMPT_BENCHMARK_DIR, 'results');

export const B1_PROMPT_BENCHMARK_IMAGES = {
  lulu_p2: {
    id: 'lulu_p2_400dpi',
    name: 'Lulu Hypermarket Page 2 @ 400 DPI',
    path: path.resolve('benchmarks/lulu-makkah-400dpi-comparison/images/lulu_p2_400dpi.png'),
    expectedWidth: 3305,
    expectedHeight: 4677,
    expectedSha256: 'd852575b93dc710babc314fc3cdbed43b6872da8d302a279731aab501db86ee3',
    retailer: 'Lulu Hypermarket',
    pageNumber: 2
  },
  makkah_p1: {
    id: 'makkah_p1_400dpi',
    name: 'Makkah Hypermarket Page 1 @ 400 DPI',
    path: path.resolve('benchmarks/lulu-makkah-400dpi-comparison/images/makkah_p1_400dpi.png'),
    expectedWidth: 3305,
    expectedHeight: 4677,
    expectedSha256: '5142e7bd77f814f9470a29af6f45ef3ed8b2d9ed20a4ebe2c87df134beb848e1',
    retailer: 'Makkah Hypermarket',
    pageNumber: 1
  }
} as const;

export interface B1PromptBenchmarkCallSpec {
  callNumber: number;
  callId: string;
  pageKey: 'lulu_p2' | 'makkah_p1';
  promptVersion: typeof V3_PROMPT_VERSION_BASELINE | typeof V3_PROMPT_VERSION_CANDIDATE | typeof V3_PROMPT_VERSION_CANDIDATE_R2;
  promptLabel: 'Baseline' | 'Candidate R1' | 'Candidate R2' | 'Candidate';
  imageSpec: typeof B1_PROMPT_BENCHMARK_IMAGES[keyof typeof B1_PROMPT_BENCHMARK_IMAGES];
  model: string;
  thinkingLevel: 'MEDIUM';
  provider: 'vertex_ai';
  serviceTier: 'flex';
  endpoint: 'global';
  maxOutputTokens: number;
}

export const B1_PROMPT_BENCHMARK_PLAN: B1PromptBenchmarkCallSpec[] = [
  {
    callNumber: 1,
    callId: 'call_1_lulu_baseline',
    pageKey: 'lulu_p2',
    promptVersion: V3_PROMPT_VERSION_BASELINE,
    promptLabel: 'Baseline',
    imageSpec: B1_PROMPT_BENCHMARK_IMAGES.lulu_p2,
    model: 'gemini-3.8-flash',
    thinkingLevel: 'MEDIUM',
    provider: 'vertex_ai',
    serviceTier: 'flex',
    endpoint: 'global',
    maxOutputTokens: 65536
  },
  {
    callNumber: 2,
    callId: 'call_2_makkah_candidate_r2',
    pageKey: 'makkah_p1',
    promptVersion: V3_PROMPT_VERSION_CANDIDATE_R2,
    promptLabel: 'Candidate R2',
    imageSpec: B1_PROMPT_BENCHMARK_IMAGES.makkah_p1,
    model: 'gemini-3.8-flash',
    thinkingLevel: 'MEDIUM',
    provider: 'vertex_ai',
    serviceTier: 'flex',
    endpoint: 'global',
    maxOutputTokens: 65536
  },
  {
    callNumber: 3,
    callId: 'call_3_makkah_baseline',
    pageKey: 'makkah_p1',
    promptVersion: V3_PROMPT_VERSION_BASELINE,
    promptLabel: 'Baseline',
    imageSpec: B1_PROMPT_BENCHMARK_IMAGES.makkah_p1,
    model: 'gemini-3.8-flash',
    thinkingLevel: 'MEDIUM',
    provider: 'vertex_ai',
    serviceTier: 'flex',
    endpoint: 'global',
    maxOutputTokens: 65536
  },
  {
    callNumber: 4,
    callId: 'call_4_lulu_candidate_r2',
    pageKey: 'lulu_p2',
    promptVersion: V3_PROMPT_VERSION_CANDIDATE_R2,
    promptLabel: 'Candidate R2',
    imageSpec: B1_PROMPT_BENCHMARK_IMAGES.lulu_p2,
    model: 'gemini-3.8-flash',
    thinkingLevel: 'MEDIUM',
    provider: 'vertex_ai',
    serviceTier: 'flex',
    endpoint: 'global',
    maxOutputTokens: 65536
  }
];
