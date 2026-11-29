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

let cachedDeveloperClient: GoogleGenAI | null = null;
let cachedDeveloperClientKey: string | null = null;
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
  const key = getGeminiApiKey();
  return Boolean(key && !key.includes('your_actual_gemini_api_key_here'));
}

/**
 * Checks whether any Gemini provider (Developer API or Vertex AI) is operational.
 */
export function isGeminiConfigured(): boolean {
  if (isVertexAiConfigured()) return true;
  return isGeminiDeveloperConfigured();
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
 * Returns a configured GoogleGenAI instance bound to Gemini Developer API.
 */
export function getGeminiDeveloperClient(customApiKey?: string): GoogleGenAI {
  if (process.env.WIFRAN_OFFLINE_UAT === '1') {
    throw new Error('OFFLINE_UAT_GUARD: Live Gemini API network calls are strictly blocked in Offline UAT Mode.');
  }

  const apiKey = customApiKey || getGeminiApiKey();
  if (!apiKey || apiKey.includes('your_actual_gemini_api_key_here')) {
    throw new Error(
      'MISSING_GEMINI_DEVELOPER_API_KEY: Gemini Developer API key is required. Please configure GEMINI_DEVELOPER_API_KEY in .env.local or .env.'
    );
  }

  const cacheKey = `dev_${apiKey}`;
  if (cachedDeveloperClient && cachedDeveloperClientKey === cacheKey) {
    return cachedDeveloperClient;
  }

  cachedDeveloperClient = new GoogleGenAI({
    apiKey,
    httpOptions: {
      timeout: 900000, // 15-minute queue timeout for Flex tier
      retryOptions: { attempts: 1 } // Coordinated single Wifran retry policy
    } as any
  });
  cachedDeveloperClientKey = cacheKey;
  return cachedDeveloperClient;
}

/**
 * Unified provider-aware client resolver.
 */
export function getGeminiClient(providerOrApiKey?: string): GoogleGenAI {
  if (providerOrApiKey === 'vertex_ai' || (process.env.GEMINI_API_BACKEND === 'vertex' && isVertexAiConfigured())) {
    return getVertexAiClient();
  }
  return getGeminiDeveloperClient(providerOrApiKey);
}
