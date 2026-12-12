import { GoogleGenAI } from '@google/genai';
import { config as loadDotenv } from 'dotenv';
import { join, resolve, isAbsolute } from 'path';
import { existsSync } from 'fs';
import { loadEnvConfig } from '../config/env';

// Robustly ensure .env.local and .env are loaded across CLI, electron, and tests
const envPaths = [
  join(process.cwd(), '.env.local'),
  join(process.cwd(), '.env'),
  join(__dirname, '../../../../.env.local'),
  join(__dirname, '../../../../.env'),
  join(__dirname, '../../../.env.local'),
  join(__dirname, '../../../.env')
];
for (const p of envPaths) {
  loadDotenv({ path: p });
}

let cachedVertexClient: GoogleGenAI | null = null;
let cachedVertexClientMode: string | null = null;

export function getGeminiApiKey(): string {
  const config = loadEnvConfig();
  return (
    process.env.GEMINI_DEVELOPER_API_KEY ||
    process.env.GEMINI_API_KEY ||
    (config as any).gemini?.apiKey ||
    ''
  );
}

/**
 * Resolves the absolute path to GOOGLE_APPLICATION_CREDENTIALS service account file if configured.
 */
export function resolveVertexCredentialsPath(): string | null {
  const credsPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!credsPath) return null;
  const resolved = isAbsolute(credsPath) ? credsPath : resolve(process.cwd(), credsPath);
  return existsSync(resolved) ? resolved : null;
}

/**
 * Checks whether Vertex AI is fully configured with a valid project ID and existing credentials file.
 */
export function isVertexAiConfigured(): boolean {
  const projectId = process.env.GCP_PROJECT_ID;
  const creds = resolveVertexCredentialsPath();
  return Boolean(projectId && creds);
}

/**
 * Checks whether Gemini Developer API is configured with a non-placeholder API key.
 */
export function isGeminiDeveloperConfigured(): boolean {
  return false;
}

/**
 * Checks whether Vertex AI (the sole operational Gemini backend) is configured.
 */
export function isGeminiConfigured(): boolean {
  return isVertexAiConfigured();
}

/**
 * Returns a configured GoogleGenAI instance bound to Vertex AI Flex/Standard (global endpoint).
 */
export function getVertexAiClient(options?: { projectId?: string; location?: string }): GoogleGenAI {
  if (process.env.WIFRAN_OFFLINE_UAT === '1') {
    throw new Error('OFFLINE_UAT_GUARD: Live Gemini API network calls are strictly blocked in Offline UAT Mode.');
  }

  const projectId = options?.projectId || process.env.GCP_PROJECT_ID;
  const location = options?.location || process.env.GCP_LOCATION || 'global';
  const credsPath = resolveVertexCredentialsPath();

  if (!projectId || !credsPath) {
    throw new Error(
      `VERTEX_AI_NOT_CONFIGURED: Valid Google Cloud service account credentials file and GCP_PROJECT_ID are required. (GCP_PROJECT_ID=${projectId || 'MISSING'}, CREDS=${credsPath || 'NOT_FOUND'})`
    );
  }

  process.env.GOOGLE_APPLICATION_CREDENTIALS = credsPath;
  process.env.GOOGLE_CLOUD_PROJECT = projectId;
  process.env.GOOGLE_CLOUD_LOCATION = location;

  const cacheKey = `vertex_${projectId}_${location}`;
  if (cachedVertexClient && cachedVertexClientMode === cacheKey) {
    return cachedVertexClient;
  }

  cachedVertexClient = new GoogleGenAI({
    vertexai: true,
    project: projectId,
    location: location,
    httpOptions: {
      timeout: 900000, // 15-minute queue timeout for Flex tier
      retryOptions: { attempts: 1 } // Coordinated single Wifran retry policy
    } as any
  });
  cachedVertexClientMode = cacheKey;
  return cachedVertexClient;
}

/**
 * @deprecated Gemini Developer API is retired under FO-04 (Vertex AI only).
 */
export function getGeminiDeveloperClient(_customApiKey?: string): GoogleGenAI {
  throw new Error(
    'DEVELOPER_API_RETIRED: Gemini Developer API has been retired. Configure Vertex AI (GCP_PROJECT_ID and GOOGLE_APPLICATION_CREDENTIALS).'
  );
}

/**
 * Unified provider-aware client resolver (Vertex AI only).
 */
export function getGeminiClient(providerOrApiKey?: string): GoogleGenAI {
  if (providerOrApiKey === 'gemini_developer') {
    throw new Error(
      'DEVELOPER_API_RETIRED: Gemini Developer API has been retired. Configure Vertex AI (GCP_PROJECT_ID and GOOGLE_APPLICATION_CREDENTIALS).'
    );
  }
  return getVertexAiClient();
}
