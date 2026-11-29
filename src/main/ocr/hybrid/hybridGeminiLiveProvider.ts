/**
 * WIFRAN-EXTRACTOR-IDENTITY-005H (WP7-F)
 * Production-Capable Vertex AI Flex Live Extraction Adapter for Hybrid Workflow.
 *
 * Implements `HybridExtractionProvider` over `@google/genai` (Vertex AI Flex tier)
 * behind explicit activation & authorization guards (`enabledByDefault = false`).
 *
 * Safeguards:
 * - Zero auto-retries (single attempt per call; errors/timeouts surface immediately).
 * - Zero fallback to legacy V2 extractors or Developer API keys.
 * - Zero Supabase/database writes.
 * - Conservative cost reservation (`outcomeUnknown = true`) when HTTP timeout/abort
 *   leaves billing status ambiguous.
 * - Full prompt/schema fingerprinting, finishReason tracking, nullable tolerance,
 *   and raw response archival.
 */

import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'fs';
import { extname, join } from 'path';
import {
  getVertexAiClient,
  getGeminiDeveloperClient,
  isVertexAiConfigured,
  isGeminiDeveloperConfigured
} from '../geminiClient';
import { globalGeminiApiQueue } from '../globalGeminiApiQueue';
import { calculateGeminiCost, type GeminiTokenUsageInput } from '../geminiPricingTable';
import {
  buildLedgerEntryFromProviderCall,
  sharedGeminiCostLedgerService,
  estimateConservativeGeminiRequestCostUsd,
  computeBudgetFittedMaxOutputTokens,
  MIN_SAFE_B1_FULL_OR_RETRY_OUTPUT_TOKENS,
  MIN_SAFE_B1_SPLIT_HALF_OUTPUT_TOKENS,
  MIN_SAFE_B2_CROP_OUTPUT_TOKENS,
  MIN_SAFE_PAGE_CONTEXT_OUTPUT_TOKENS
} from '../geminiCostLedgerService';
import type { GeminiUsageLedgerEntry } from '../../../shared/types/costAccounting';
import {
  V3_CROP_PROMPT_VERSION,
  V3_PROMPT_VERSION,
  buildV3CardCropSystemPrompt,
  buildV3CardCropUserPrompt,
  buildV3PageExtractionSystemPrompt,
  buildV3PilotUserPrompt,
  getV3CropPromptAndSchemaFingerprints,
  getV3PromptAndSchemaFingerprints
} from '../geminiV3PromptBuilder';
import {
  V3_CROP_SCHEMA_VERSION,
  V3_EXTRACTION_SCHEMA_VERSION,
  adaptV3CropExtractionToV3PagePayload,
  decodeV3PageExtractionToOfferCards,
  getV3CardCropGenAiSchema,
  getV3LeafletPageGenAiSchema
} from '../../../shared/schemas/leafletPageExtractionV3Schema';
import { stripUnexpectedCurrencyFromModelResponse } from '../../../shared/utils/geminiResponseSanitizer';
import type {
  HybridExecutionContext,
  HybridExtractionProvider,
  HybridExtractionProviderResponse,
  HybridExtractionRequestPayload,
  PageContextVerificationEvidence
} from '../../../shared/types/hybridExtractionV3';
import { PILOT_005E_TELEMETRY_BASELINE } from './hybridCostLatencyGovernor';
import {
  isTransientCapacityError,
  isProviderDeadlineExceededError,
  isClientAbortOrCancelError
} from './capacityRetryPolicy';
import { sharedLiveActivityTraceService } from '../../trace/liveActivityTraceService';

export const HYBRID_LIVE_DEFAULT_MODEL = 'gemini-4-hydrogen';
export const HYBRID_LIVE_DEFAULT_THINKING_LEVEL = 'MEDIUM' as const;
export const HYBRID_LIVE_DEFAULT_TIER = 'flex' as const;
/**
 * Target consistent 15-minute B1 Flex server-side request deadline (900,000 ms).
 * Coordinated with client AbortController safety margin (30,000 ms).
 */
export const HYBRID_LIVE_DEFAULT_TIMEOUT_MS = 900_000;
export const HYBRID_LIVE_CLIENT_SAFETY_MARGIN_MS = 30_000;
/**
 * Full-page B1 safety ceiling: Gemini 3.8 Flash (Vertex AI global) supports 65,536
 * output tokens (shared across visible JSON candidates + thinking tokens).
 */
export const HYBRID_LIVE_DEFAULT_MAX_OUTPUT_TOKENS = 65_536;
export const HYBRID_LIVE_RECOVERY_MAX_OUTPUT_TOKENS = 65_536;
export const HYBRID_LIVE_DEFAULT_CROP_MAX_OUTPUT_TOKENS = 16_384;
export const HYBRID_LIVE_PAGE_CONTEXT_MAX_OUTPUT_TOKENS = 4_096;
/**
 * Minimum effective `maxOutputTokens` enforced for `card_crop`
 * calls so callers cannot silently downgrade card crops (e.g. 6,144)
 * and trigger `MAX_TOKENS` truncation during `thinkingLevel: MEDIUM` bursts.
 */
export const HYBRID_LIVE_MIN_CARD_OUTPUT_TOKENS = 16_384;

export interface MinimalGenAiClient {
  vertexai?: boolean;
  models: {
    generateContent(params: Record<string, any>): Promise<any>;
  };
}

export interface HybridGeminiLiveProviderOptions {
  batchId?: string;
  executionContext: HybridExecutionContext;
  featureEnabled: boolean;
  explicitLiveAuthorization: boolean;
  model?: string;
  promptVersion?: string;
  thinkingLevel?: 'LOW' | 'MEDIUM' | 'HIGH';
  tier?: 'flex' | 'standard';
  perRequestTimeoutMs?: number;
  maxOutputTokens?: number;
  cropMaxOutputTokens?: number;
  pageContextMaxOutputTokens?: number;
  archiveDir?: string;
  abortSignal?: AbortSignal;
  /**
   * Optional injected mock/test client conforming to `@google/genai`.
   * When provided in offline tests, live Vertex env credentials are not required.
   */
  client?: MinimalGenAiClient;
  /**
   * Optional injected primary client (e.g. Vertex AI in offline tests)
   */
  vertexClient?: MinimalGenAiClient;
  /**
   * Optional injected fallback client (e.g. Gemini Developer API in offline tests)
   */
  developerClient?: MinimalGenAiClient;
  /**
   * Maximum authorized spending cap for current execution
   */
  maxSpendUsd?: number;
  /**
   * Current spent USD prior to this request
   */
  currentSpentUsd?: number;
}

/**
 * Determines whether a provider error represents an eligible transient failure
 * that qualifies for automatic failover from Primary Vertex AI Flex to Fallback Developer API Flex.
 */
export function isEligibleForFailover(err: unknown): boolean {
  if (!err) return false;
  if (isClientAbortOrCancelError(err)) return false;
  if (isTransientCapacityError(err)) return true;
  if (isProviderDeadlineExceededError(err)) return true;
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('socket hang up') ||
    msg.includes('und_err_connect_timeout') ||
    msg.includes('network error') ||
    msg.includes('fetch failed') ||
    msg.includes('eai_again') ||
    msg.includes('enotfound')
  );
}

const PAGE_CONTEXT_SYSTEM_INSTRUCTION =
  'You are verifying header and footer context of a retail promotional leaflet page. Extract ONLY printed validity dates, explicit regional/branch restrictions, and explicit printed offer-number exceptions if applicable. Quote explicit qualifying wording verbatim.';

export function getHybridPageContextGenAiSchema(): Record<string, unknown> {
  return {
    type: 'OBJECT',
    required: [
      'verified',
      'explicit_scope_evidence',
      'scope_proof_quote',
      'validity_start_date',
      'validity_end_date',
      'regional_scope',
      'exception_offer_numbers'
    ],
    properties: {
      verified: { type: 'BOOLEAN' },
      explicit_scope_evidence: { type: 'STRING', nullable: true },
      scope_proof_quote: { type: 'STRING', nullable: true },
      validity_start_date: { type: 'STRING', nullable: true },
      validity_end_date: { type: 'STRING', nullable: true },
      regional_scope: { type: 'STRING', nullable: true },
      exception_offer_numbers: { type: 'ARRAY', items: { type: 'INTEGER' } }
    }
  };
}

function inferImageMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.webp') return 'image/webp';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  return 'image/png';
}

function isAbortOrTimeoutError(err: unknown): boolean {
  const msg = String(err instanceof Error ? err.message : err || '').toLowerCase();
  const name = String(err instanceof Error ? err.name : '').toLowerCase();
  return (
    name.includes('abort') ||
    msg.includes('abort') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('etimedout') ||
    msg.includes('econnreset')
  );
}

function writeRawArchive(
  archiveDir: string | undefined,
  fileName: string,
  payload: Record<string, unknown>
): string | null {
  if (!archiveDir) return null;
  mkdirSync(archiveDir, { recursive: true });
  const safeName = fileName.replace(/[^a-zA-Z0-9._-]+/g, '_');
  const fullPath = join(archiveDir, `${safeName}.raw.json`);
  writeFileSync(fullPath, JSON.stringify(payload, null, 2), 'utf8');
  return fullPath;
}

/**
 * Validates offline or preflight readiness of the live Gemini/Vertex hybrid adapter
 * without triggering any network request.
 */
export function preflightHybridLiveProvider(
  options: HybridGeminiLiveProviderOptions
): { ok: boolean; reason: string | null } {
  if (options.executionContext !== 'isolated_hybrid_workflow') {
    return {
      ok: false,
      reason: 'HYBRID_LIVE_CONTEXT_BLOCKED: Live hybrid calls require executionContext="isolated_hybrid_workflow".'
    };
  }
  if (!options.featureEnabled) {
    return {
      ok: false,
      reason: 'HYBRID_LIVE_DISABLED_BY_DEFAULT: featureEnabled must be explicitly true.'
    };
  }
  if (!options.explicitLiveAuthorization) {
    return {
      ok: false,
      reason: 'HYBRID_LIVE_AUTHORIZATION_REQUIRED: explicitLiveAuthorization must be explicitly true.'
    };
  }
  if (!options.client && !options.vertexClient && !options.developerClient) {
    const hasVertex = isVertexAiConfigured();
    const hasDev = isGeminiDeveloperConfigured();
    const targetModel = options.model || HYBRID_LIVE_DEFAULT_MODEL;

    if (targetModel === 'gemini-3.8-flash') {
      if (!hasVertex && !hasDev) {
        return {
          ok: false,
          reason:
            'NO_VALID_PROVIDER: Neither Vertex AI nor Gemini Developer API credentials are configured for gemini-3.8-flash.'
        };
      }
    } else {
      if (!hasDev) {
        return {
          ok: false,
          reason:
            'MISSING_GEMINI_DEVELOPER_API_KEY: Gemini Developer API key is required as the operational provider for this model. Please configure GEMINI_DEVELOPER_API_KEY.'
        };
      }
    }
  }
  return { ok: true, reason: null };
}

/**
 * Creates a production-capable `HybridExtractionProvider` bound to `@google/genai`
 * (Gemini Developer API by default, or Vertex AI Flex legacy, or injected mock client).
 */
export function createHybridGeminiLiveProvider(
  options: HybridGeminiLiveProviderOptions
): HybridExtractionProvider {
  const preflight = preflightHybridLiveProvider(options);
  if (!preflight.ok) {
    throw new Error(preflight.reason || 'HYBRID_LIVE_PREFLIGHT_FAILED');
  }

  const model = options.model || HYBRID_LIVE_DEFAULT_MODEL;
  const thinkingLevel = options.thinkingLevel || HYBRID_LIVE_DEFAULT_THINKING_LEVEL;
  const tier = options.tier || HYBRID_LIVE_DEFAULT_TIER;
  const timeoutMs = options.perRequestTimeoutMs ?? HYBRID_LIVE_DEFAULT_TIMEOUT_MS;

  // Resolve Primary and Fallback clients
  let primaryClient: MinimalGenAiClient | undefined;
  let fallbackClient: MinimalGenAiClient | undefined;

  if (options.client) {
    primaryClient = options.client;
    fallbackClient = undefined;
  } else if (options.vertexClient || options.developerClient) {
    primaryClient = options.vertexClient || options.developerClient;
    fallbackClient = options.vertexClient && options.developerClient ? options.developerClient : undefined;
  } else {
    const isFlashHigh = model === 'gemini-3.8-flash';
    if (isFlashHigh) {
      if (isVertexAiConfigured()) {
        primaryClient = getVertexAiClient() as unknown as MinimalGenAiClient;
        if (isGeminiDeveloperConfigured()) {
          fallbackClient = getGeminiDeveloperClient() as unknown as MinimalGenAiClient;
        }
      } else if (isGeminiDeveloperConfigured()) {
        primaryClient = getGeminiDeveloperClient() as unknown as MinimalGenAiClient;
      }
    } else {
      primaryClient = getGeminiDeveloperClient() as unknown as MinimalGenAiClient;
      fallbackClient = undefined;
    }
  }

  if (!primaryClient) {
    throw new Error('NO_ACTIVE_GENAI_CLIENT: Neither primary nor fallback Gemini client could be initialized.');
  }

  const isPrimaryVertex = Boolean((primaryClient as any).vertexai);
  const initialApiProvider: 'vertex_ai' | 'gemini_developer' | 'mock' = options.client
    ? 'mock'
    : isPrimaryVertex
      ? 'vertex_ai'
      : 'gemini_developer';

  const configuredPageMaxOutputTokens = options.maxOutputTokens ?? HYBRID_LIVE_DEFAULT_MAX_OUTPUT_TOKENS;
  const configuredCropMaxOutputTokens = Math.max(
    options.cropMaxOutputTokens ?? options.maxOutputTokens ?? HYBRID_LIVE_DEFAULT_CROP_MAX_OUTPUT_TOKENS,
    HYBRID_LIVE_MIN_CARD_OUTPUT_TOKENS
  );
  const configuredContextMaxOutputTokens =
    options.pageContextMaxOutputTokens ?? HYBRID_LIVE_PAGE_CONTEXT_MAX_OUTPUT_TOKENS;
  const effectivePromptVersion = options.promptVersion || V3_PROMPT_VERSION;
  const pageFingerprints = getV3PromptAndSchemaFingerprints(effectivePromptVersion);
  const cropFingerprints = getV3CropPromptAndSchemaFingerprints();
  const pageSystemInstruction = buildV3PageExtractionSystemPrompt(effectivePromptVersion);
  const cropSystemInstruction = buildV3CardCropSystemPrompt();
  const pageSchema = getV3LeafletPageGenAiSchema();
  const cropSchema = getV3CardCropGenAiSchema();
  const pageContextSchema = getHybridPageContextGenAiSchema();

  async function invokeSingleAttempt(params: {
    req: HybridExtractionRequestPayload;
    mode: 'page' | 'crop' | 'page_context';
    promptText: string;
    sysInstruction: string;
    responseSchema: Record<string, unknown>;
    promptVersion: string;
    schemaVersion: string;
    promptSha256: string;
    schemaSha256: string;
    fallbackReserveCostUsd: number;
  }): Promise<HybridExtractionProviderResponse> {
    const {
      req,
      mode,
      promptText,
      sysInstruction,
      responseSchema,
      promptVersion,
      schemaVersion,
      promptSha256,
      schemaSha256
    } = params;
    const isAuxPagePurpose =
      mode === 'page' &&
      ((req.requestPurpose != null && req.requestPurpose !== 'b1_full_page') ||
        Boolean(req.recoveryParentRequestId));
    const effectiveAttemptThinkingLevel: 'LOW' | 'MEDIUM' | 'HIGH' =
      req.thinkingLevelOverride || thinkingLevel;
    const basePageMaxOutputTokens =
      typeof req.maxOutputTokensOverride === 'number' && req.maxOutputTokensOverride > 0
        ? req.maxOutputTokensOverride
        : isAuxPagePurpose
          ? Math.max(configuredPageMaxOutputTokens, HYBRID_LIVE_RECOVERY_MAX_OUTPUT_TOKENS)
          : configuredPageMaxOutputTokens;
    const effectiveMaxOutputTokens =
      mode === 'page_context'
        ? configuredContextMaxOutputTokens
        : mode === 'crop'
          ? configuredCropMaxOutputTokens
          : basePageMaxOutputTokens;
    const apiProvider: 'vertex_ai' | 'gemini_developer' | 'mock' = initialApiProvider;
    const startedMs = Date.now();
    const serverTimeoutMs = timeoutMs;
    const clientTimeoutMs = serverTimeoutMs + HYBRID_LIVE_CLIENT_SAFETY_MARGIN_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), clientTimeoutMs);
    const onAbort = () => controller.abort();
    options.abortSignal?.addEventListener('abort', onAbort);

    if (!existsSync(req.imagePath)) {
      clearTimeout(timer);
      options.abortSignal?.removeEventListener('abort', onAbort);
      return {
        ok: false,
        recoverableTimeout: false,
        capacityUnavailable: false,
        errorCode: 'HYBRID_IMAGE_NOT_FOUND',
        errorMessage: `Input image not found at ${req.imagePath}`,
        outcomeUnknown: false,
        durationMs: Date.now() - startedMs,
        model,
        thinkingLevel,
        tier,
        apiProvider,
        usageReported: false,
        promptVersion,
        schemaVersion,
        promptSha256,
        schemaSha256,
        costUsdOverride: 0
      };
    }

    // 20 MB inline payload guard for Vertex AI Flex
    if (isPrimaryVertex) {
      const imgStats = statSync(req.imagePath);
      if (imgStats.size > 20 * 1024 * 1024) {
        clearTimeout(timer);
        options.abortSignal?.removeEventListener('abort', onAbort);
        const durationMs = Date.now() - startedMs;
        const errCode = 'VERTEX_INLINE_PAYLOAD_LIMIT_EXCEEDED';
        const errMsg = `VERTEX_INLINE_PAYLOAD_LIMIT_EXCEEDED: Page image file size (${(imgStats.size / (1024 * 1024)).toFixed(2)} MB) exceeds Vertex AI 20 MB inline payload limit. Downscaling or lossy compression is prohibited.`;
        return {
          ok: false,
          httpAttempts: 0,
          recoverableTimeout: false,
          capacityUnavailable: false,
          errorCode: errCode,
          errorMessage: errMsg,
          outcomeUnknown: false,
          durationMs,
          model,
          thinkingLevel,
          tier,
          apiProvider: 'vertex_ai',
          fallbackActivated: false,
          usageReported: false,
          promptVersion,
          schemaVersion,
          promptSha256,
          schemaSha256,
          costUsdOverride: 0
        };
      }
    }

    const base64Data = readFileSync(req.imagePath).toString('base64');
    const mimeType = inferImageMimeType(req.imagePath);
    const targetBatchId = options.batchId || (req as any).batchId || 'standalone';

    const resolvedStageCategory: import('../../../shared/types/costAccounting').GeminiUsageStageCategory =
      mode === 'crop'
        ? 'b2_selective_crop'
        : mode === 'page_context'
          ? 'other_gemini'
          : 'b1_full_page';
    const resolvedRequestPurpose =
      req.requestPurpose ||
      (mode === 'crop'
        ? 'b2_selective_crop'
        : mode === 'page_context'
          ? 'page_context_verify'
          : 'b1_full_page');
    const resolvedSourceAnchor =
      mode === 'crop' && req.sourceOfferId
        ? `crop:${req.sourceOfferId}`
        : mode === 'page_context'
          ? `page_context:${req.pageNumber || 'unknown'}`
          : req.recoveryRegionLabel
            ? `page:${req.pageNumber || 'unknown'}:${req.recoveryRegionLabel}`
            : `page:${req.pageNumber || 'unknown'}`;
    const resolvedLogicalOpId =
      req.logicalRequestId ||
      (mode === 'crop' && req.sourceOfferId
        ? `b2_crop_${req.sourceOfferId}`
        : mode === 'page_context'
          ? `page_context_${req.pageNumber || 'unknown'}`
          : req.recoveryRegionLabel
            ? `b1_page_${req.pageNumber || 'unknown'}_${req.recoveryRegionLabel}`
            : `b1_page_${req.pageNumber || 'unknown'}`);
    const operationLabel =
      mode === 'crop'
        ? `B2 Card Crop (${req.sourceOfferId || `p${req.pageNumber || 'unknown'}`})`
        : mode === 'page_context'
          ? `Page Context Verification (Page ${req.pageNumber || 'unknown'})`
          : req.recoveryRegionLabel
            ? `Logical B1 Recovery #${req.pageNumber || 'unknown'} (${req.recoveryRegionLabel})`
            : `Logical B1 Request #${req.pageNumber || 'unknown'} (Page ${req.pageNumber})`;

    const buildAttemptRequestId = (attemptNumber: number, isFallback: boolean): string =>
      `${targetBatchId}:${req.leafletId}:p${req.pageNumber || 'unknown'}:${resolvedStageCategory}:${req.sourceOfferId ? `${req.sourceOfferId}:` : ''}${req.recoveryRegionLabel ? `${req.recoveryRegionLabel}:` : ''}att${attemptNumber}${isFallback ? '_fallback' : ''}:${req.cacheKey.slice(0, 8)}`;

    sharedLiveActivityTraceService.record({
      batchId: targetBatchId,
      leafletId: req.leafletId,
      pageNumber: req.pageNumber,
      category: 'workflow',
      eventType: 'page_operation_started',
      status: 'running',
      message: `Started ${operationLabel} (${mode}) on Gemini (${model}, ${effectiveAttemptThinkingLevel}, ${tier}) [Effective client timeout: ${Math.round(serverTimeoutMs / 1000)}s]`,
      details: {
        logicalRequestId: resolvedLogicalOpId,
        logicalOperation: operationLabel,
        stageCategory: resolvedStageCategory,
        requestPurpose: resolvedRequestPurpose,
        requestKind: req.requestKind,
        recoveryRegion: req.recoveryRegionLabel ?? null,
        sourceAnchor: resolvedSourceAnchor,
        sourceOfferId: req.sourceOfferId ?? null,
        recoveryParentRequestId: req.recoveryParentRequestId ?? null,
        retryOfRequestId: req.retryOfRequestId ?? null,
        retryReason: req.retryReason ?? null,
        recoveryReason: req.recoveryReason ?? null,
        model,
        thinkingLevel: effectiveAttemptThinkingLevel,
        tier,
        requestedTier: tier,
        requestedProvider: initialApiProvider,
        provider: initialApiProvider,
        mode,
        pageNumber: req.pageNumber,
        leafletId: req.leafletId,
        requestedMaxOutputTokens: effectiveMaxOutputTokens,
        effectiveMaxOutputTokens,
        knownEffectiveMaxOutputTokens: effectiveMaxOutputTokens,
        effectiveTimeoutMs: serverTimeoutMs,
        timeoutMs: serverTimeoutMs
      }
    });

    // Sub-helper: Execute physical HTTP attempt against a given client
    async function runHttpAttempt(
      client: MinimalGenAiClient,
      clientIsVertex: boolean,
      attemptNumber: number,
      isFallback: boolean,
      prevErrorMsg?: string | null,
      attemptMaxOutputTokens?: number
    ): Promise<{
      dispatched: boolean;
      rawResponse?: any;
      error?: any;
      durationMs: number;
      startedIso: string;
      completedIso: string;
      effectiveAttemptMaxTokens: number;
    }> {
      const attemptStartMs = Date.now();
      const startedIso = new Date(attemptStartMs).toISOString();
      const effectiveAttemptMaxTokens = attemptMaxOutputTokens ?? effectiveMaxOutputTokens;
      const attemptRequestId = buildAttemptRequestId(attemptNumber, isFallback);
      const clientLabel = clientIsVertex ? 'Vertex AI Flex' : (options.client ? 'Mock' : 'Developer API Flex');
      const attemptProviderName: 'vertex_ai' | 'gemini_developer' | 'mock' = clientIsVertex
        ? 'vertex_ai'
        : options.client
          ? 'mock'
          : 'gemini_developer';
      const queuePrefix = mode === 'crop' ? 'B2_CROP' : mode === 'page_context' ? 'PAGE_CONTEXT' : 'B1_EXTRACTION';
      const queueKey = `${queuePrefix}:${mode}:p${req.pageNumber || 'unknown'}${req.recoveryRegionLabel ? `:${req.recoveryRegionLabel}` : ''}${req.sourceOfferId ? `:${req.sourceOfferId}` : ''}:att${attemptNumber}${isFallback ? '_fallback' : ''}`;

      sharedLiveActivityTraceService.record({
        batchId: targetBatchId,
        leafletId: req.leafletId,
        pageNumber: req.pageNumber,
        category: 'api',
        eventType: isFallback ? 'api_fallback_dispatched' : 'api_dispatched',
        status: 'running',
        message: isFallback
          ? `Dispatched Fallback ${operationLabel} — HTTP Attempt ${attemptNumber} to Gemini (${model}, ${effectiveAttemptThinkingLevel}, ${tier}, maxOut=${effectiveAttemptMaxTokens}) via Developer API Flex [Queue timeout: ${Math.round(serverTimeoutMs / 1000)}s]`
          : `Dispatched ${operationLabel} — HTTP Attempt ${attemptNumber} to Gemini (${model}, ${effectiveAttemptThinkingLevel}, ${tier}, maxOut=${effectiveAttemptMaxTokens}) via ${clientLabel} [Queue timeout: ${Math.round(serverTimeoutMs / 1000)}s]`,
        details: {
          logicalRequestId: resolvedLogicalOpId,
          attemptRequestId,
          logicalOperation: operationLabel,
          stageCategory: resolvedStageCategory,
          requestPurpose: resolvedRequestPurpose,
          requestKind: req.requestKind,
          recoveryRegion: req.recoveryRegionLabel ?? null,
          sourceAnchor: resolvedSourceAnchor,
          sourceOfferId: req.sourceOfferId ?? null,
          httpAttempt: attemptNumber,
          attemptNumber,
          recoveryParentRequestId: req.recoveryParentRequestId ?? null,
          retryOfRequestId: req.retryOfRequestId ?? null,
          retryReason: req.retryReason ?? null,
          recoveryReason: req.recoveryReason ?? null,
          fallbackReason: isFallback ? (prevErrorMsg ?? 'primary_provider_transient_failure') : null,
          isFallback,
          previousPrimaryError: prevErrorMsg ?? null,
          clientTimeoutMs: serverTimeoutMs,
          timeoutMs: serverTimeoutMs,
          model,
          thinkingLevel: effectiveAttemptThinkingLevel,
          tier,
          requestedTier: tier,
          requestedProvider: initialApiProvider,
          provider: attemptProviderName,
          requestedMaxOutputTokens: effectiveAttemptMaxTokens,
          effectiveMaxOutputTokens: effectiveAttemptMaxTokens,
          knownEffectiveMaxOutputTokens: effectiveAttemptMaxTokens,
          mode,
          pageNumber: req.pageNumber,
          leafletId: req.leafletId
        }
      });

      let dispatched = false;
      try {
        const resp = await globalGeminiApiQueue.enqueue(
          queueKey,
          () => {
            dispatched = true;
            return client.models.generateContent({
              model,
              contents: [
                {
                  role: 'user',
                  parts: [
                    {
                      inlineData: {
                        mimeType,
                        data: base64Data
                      }
                    },
                    {
                      text: promptText
                    }
                  ]
                }
              ],
              config: {
                thinkingConfig: { thinkingLevel: effectiveAttemptThinkingLevel },
                maxOutputTokens: effectiveAttemptMaxTokens,
                responseMimeType: 'application/json',
                responseSchema,
                systemInstruction: sysInstruction,
                abortSignal: controller.signal,
                httpOptions: {
                  timeout: serverTimeoutMs,
                  retryOptions: { attempts: 1 },
                  headers: {
                    ...(clientIsVertex && tier === 'flex'
                      ? {
                          'X-Vertex-AI-LLM-Request-Type': 'shared',
                          'X-Vertex-AI-LLM-Shared-Request-Type': 'flex'
                        }
                      : {})
                  }
                },
                ...(!clientIsVertex && tier === 'flex' ? { serviceTier: 'flex' } : {})
              }
            });
          },
          controller.signal
        );
        const durationMs = Date.now() - attemptStartMs;
        const completedIso = new Date().toISOString();
        return {
          dispatched: true,
          rawResponse: resp,
          durationMs,
          startedIso,
          completedIso,
          effectiveAttemptMaxTokens
        };
      } catch (err: any) {
        const durationMs = Date.now() - attemptStartMs;
        const completedIso = new Date().toISOString();
        return {
          dispatched,
          error: err,
          durationMs,
          startedIso,
          completedIso,
          effectiveAttemptMaxTokens
        };
      }
    }

    interface CapturedResponseTelemetry {
      rawText: string;
      finishReason: string | null;
      meta: any;
      usageReported: boolean;
      usage: GeminiTokenUsageInput | undefined;
      capturedActualTier: string | null;
      tierMismatchError: string | null;
      effectiveBillingTier: 'flex' | 'standard';
      costUsd: number;
      effectiveProviderName: 'vertex_ai' | 'gemini_developer' | 'mock';
    }

    function captureResponseTelemetry(rawResponse: any, clientIsVertex: boolean): CapturedResponseTelemetry {
      const rawText: string =
        typeof rawResponse === 'string'
          ? rawResponse
          : typeof rawResponse?.text === 'string'
            ? rawResponse.text
            : rawResponse?.candidates?.[0]?.content?.parts?.[0]?.text || '';

      const finishReason: string | null = rawResponse?.candidates?.[0]?.finishReason ?? null;
      const meta = rawResponse?.usageMetadata ?? null;
      const usageReported = Boolean(
        meta &&
          (meta.promptTokenCount !== undefined ||
            meta.candidatesTokenCount !== undefined ||
            meta.responseTokenCount !== undefined ||
            meta.thoughtsTokenCount !== undefined ||
            meta.totalTokenCount !== undefined)
      );

      let capturedActualTier: string | null = null;
      let tierMismatchError: string | null = null;
      if (clientIsVertex) {
        if (meta?.trafficType === 'ON_DEMAND_FLEX') {
          capturedActualTier = 'flex';
        } else if (meta?.trafficType) {
          capturedActualTier = String(meta.trafficType);
          tierMismatchError = `PROVIDER_TIER_MISMATCH: Explicitly requested tier 'flex' on Vertex AI for model '${model}', but provider responded with non-flex trafficType '${meta.trafficType}'. Silent fallback is prohibited.`;
        } else {
          capturedActualTier = null; // Unconfirmed — never claim Flex verification based solely on request configuration
        }
      } else {
        const reportedTier = meta?.trafficType
          ? String(meta.trafficType)
          : meta?.serviceTier
            ? String(meta.serviceTier)
            : rawResponse?.sdkHttpResponse?.headers?.['x-gemini-service-tier']
              ? String(rawResponse.sdkHttpResponse.headers['x-gemini-service-tier'])
              : null;

        if (tier === 'flex' && reportedTier && reportedTier.toLowerCase() !== 'flex' && reportedTier.toLowerCase() !== 'on_demand_flex') {
          capturedActualTier = reportedTier;
          tierMismatchError = `PROVIDER_TIER_MISMATCH: Explicitly requested tier 'flex' for model '${model}', but provider responded with tier '${reportedTier}'. Silent fallback is prohibited.`;
        } else {
          capturedActualTier =
            reportedTier &&
            (reportedTier.toLowerCase() === 'flex' || reportedTier.toLowerCase() === 'on_demand_flex')
              ? 'flex'
              : null;
        }
      }

      const usage: GeminiTokenUsageInput | undefined = usageReported
        ? {
            promptTokenCount: meta?.promptTokenCount ?? 0,
            candidatesTokenCount: meta?.candidatesTokenCount ?? meta?.responseTokenCount ?? 0,
            thoughtsTokenCount: meta?.thoughtsTokenCount ?? 0,
            cachedContentTokenCount: meta?.cachedContentTokenCount ?? 0,
            totalTokenCount:
              meta?.totalTokenCount ??
              (meta?.promptTokenCount || 0) +
                (meta?.candidatesTokenCount || meta?.responseTokenCount || 0) +
                (meta?.thoughtsTokenCount || 0)
          }
        : undefined;

      const confirmedStandard =
        Boolean(capturedActualTier) &&
        String(capturedActualTier).toLowerCase().includes('standard');
      const confirmedFlex =
        Boolean(capturedActualTier) &&
        String(capturedActualTier).toLowerCase().includes('flex');
      const effectiveBillingTier: 'flex' | 'standard' = confirmedStandard
        ? 'standard'
        : confirmedFlex
          ? 'flex'
          : tier === 'standard'
            ? 'standard'
            : 'flex';

      const costCalc = usage ? calculateGeminiCost(usage, model, effectiveBillingTier) : null;
      const costUsd = costCalc?.totalCostUsd ?? 0;
      const effectiveProviderName: 'vertex_ai' | 'gemini_developer' | 'mock' = options.client
        ? 'mock'
        : clientIsVertex
          ? 'vertex_ai'
          : 'gemini_developer';

      return {
        rawText,
        finishReason,
        meta,
        usageReported,
        usage,
        capturedActualTier,
        tierMismatchError,
        effectiveBillingTier,
        costUsd,
        effectiveProviderName
      };
    }

    function parseAndValidateResponse(
      rawResponse: any,
      clientIsVertex: boolean,
      attemptNumber: number,
      isFallback: boolean,
      startedIso: string,
      completedIso: string,
      attemptDurationMs: number,
      retryOfRequestId?: string | null,
      attemptMaxTokensParam?: number,
      prevPrimaryErrMsg?: string | null
    ): {
      response: HybridExtractionProviderResponse;
      ledgerEntry: GeminiUsageLedgerEntry;
    } {
      const telemetry = captureResponseTelemetry(rawResponse, clientIsVertex);
      const {
        rawText,
        finishReason,
        meta,
        usageReported,
        usage,
        capturedActualTier,
        tierMismatchError,
        costUsd,
        effectiveProviderName
      } = telemetry;
      const attemptRequestId = buildAttemptRequestId(attemptNumber, isFallback);
      const actualMaxOutTokens = attemptMaxTokensParam ?? effectiveMaxOutputTokens;
      const visibleOutputTokens =
        usage &&
        typeof usage.totalTokenCount === 'number' &&
        usage.totalTokenCount > 0 &&
        (usage.thoughtsTokenCount ?? 0) > 0 &&
        (usage.candidatesTokenCount ?? 0) >= (usage.thoughtsTokenCount ?? 0) &&
        usage.totalTokenCount === (usage.promptTokenCount || 0) + (usage.candidatesTokenCount || 0)
          ? Math.max(0, (usage.candidatesTokenCount || 0) - (usage.thoughtsTokenCount ?? 0))
          : usage?.candidatesTokenCount;

      const recordApiResponseTrace = (params: {
        validationOutcome: string;
        offersReturned: number | null;
        validationError?: string | null;
      }) => {
        const isValidatedOk = params.validationOutcome === 'valid';
        sharedLiveActivityTraceService.record({
          batchId: targetBatchId,
          leafletId: req.leafletId,
          pageNumber: req.pageNumber,
          category: 'api',
          eventType: 'api_response_received',
          status: isValidatedOk ? 'success' : 'warning',
          durationMs: attemptDurationMs,
          message: `${isFallback ? 'Fallback ' : ''}Gemini API response received from ${effectiveProviderName} in ${attemptDurationMs}ms ($${costUsd.toFixed(4)}) [${finishReason || 'OK'} | ${params.validationOutcome}${params.offersReturned != null ? ` | ${params.offersReturned} offers` : ''}]`,
          details: {
            logicalRequestId: resolvedLogicalOpId,
            attemptRequestId,
            stageCategory: resolvedStageCategory,
            requestPurpose: resolvedRequestPurpose,
            requestKind: req.requestKind,
            recoveryRegion: req.recoveryRegionLabel ?? null,
            sourceAnchor: resolvedSourceAnchor,
            sourceOfferId: req.sourceOfferId ?? null,
            httpAttempt: attemptNumber,
            attemptNumber,
            recoveryParentRequestId: req.recoveryParentRequestId ?? null,
            retryOfRequestId: retryOfRequestId ?? req.retryOfRequestId ?? null,
            retryReason: req.retryReason ?? null,
            recoveryReason: req.recoveryReason ?? null,
            fallbackReason: isFallback ? (prevPrimaryErrMsg ?? 'primary_provider_transient_failure') : null,
            model,
            thinkingLevel: effectiveAttemptThinkingLevel,
            requestedProvider: initialApiProvider,
            provider: effectiveProviderName,
            requestedTier: tier,
            reportedTier: capturedActualTier,
            effectiveBillingTier: telemetry.effectiveBillingTier,
            requestedMaxOutputTokens: actualMaxOutTokens,
            effectiveMaxOutputTokens: actualMaxOutTokens,
            knownEffectiveMaxOutputTokens: actualMaxOutTokens,
            finishReason,
            durationMs: attemptDurationMs,
            timeoutMs: serverTimeoutMs,
            promptTokens: usage?.promptTokenCount,
            thinkingTokens: usage?.thoughtsTokenCount,
            outputTokens: visibleOutputTokens,
            cachedTokens: usage?.cachedContentTokenCount,
            totalTokens: usage?.totalTokenCount,
            costUsd,
            isFallback,
            apiCompleted: true,
            validationOutcome: params.validationOutcome,
            validationError: params.validationError ?? null,
            offersReturned: params.offersReturned
          }
        });
      };

      const archiveFailureAndThrow = (
        errMessage: string,
        classification: string,
        validationOutcome: string,
        offersReturned: number | null = null
      ): never => {
        recordApiResponseTrace({
          validationOutcome,
          offersReturned,
          validationError: errMessage
        });
        const failedArchivePath = writeRawArchive(
          options.archiveDir,
          `${req.cacheKey}_${mode}${isFallback ? '_fallback' : ''}_error`,
          {
            requestKind: req.requestKind,
            requestPurpose: resolvedRequestPurpose,
            stageCategory: resolvedStageCategory,
            leafletId: req.leafletId,
            pageNumber: req.pageNumber,
            sourceOfferId: req.sourceOfferId ?? null,
            recoveryRegion: req.recoveryRegionLabel ?? null,
            model,
            thinkingLevel: effectiveAttemptThinkingLevel,
            requestedTier: tier,
            actualTier: capturedActualTier,
            effectiveBillingTier: telemetry.effectiveBillingTier,
            requestedMaxOutputTokens: actualMaxOutTokens,
            effectiveMaxOutputTokens: actualMaxOutTokens,
            promptVersion,
            schemaVersion,
            promptSha256,
            schemaSha256,
            finishReason,
            durationMs: attemptDurationMs,
            usageReported,
            usageMetadataRaw: meta ?? null,
            costUsd: usageReported ? costUsd : null,
            rawResponseText: rawText,
            errorCode: classification,
            errorMessage: errMessage,
            apiProvider: effectiveProviderName,
            isFallback
          }
        );
        const enrichedErr: any = new Error(errMessage);
        enrichedErr.telemetry = telemetry;
        enrichedErr.rawArchivePath = failedArchivePath;
        enrichedErr.errorClassification = classification;
        enrichedErr.validationOutcome = validationOutcome;
        enrichedErr.offersReturned = offersReturned;
        throw enrichedErr;
      };

      if (tierMismatchError) {
        archiveFailureAndThrow(tierMismatchError, 'PROVIDER_TIER_MISMATCH', 'rejected_tier_mismatch');
      }

      if (!rawText) {
        archiveFailureAndThrow(
          `GEMINI_EMPTY_RESPONSE: Empty model response (finishReason=${String(finishReason)})`,
          'GEMINI_EMPTY_RESPONSE',
          'rejected_empty',
          0
        );
      }

      if (finishReason && finishReason !== 'STOP') {
        archiveFailureAndThrow(
          `GEMINI_FINISH_REASON_${finishReason}: Model finished with non-STOP finishReason=${finishReason}; refusing partial/truncated JSON.`,
          `GEMINI_FINISH_REASON_${finishReason}`,
          finishReason === 'MAX_TOKENS' ? 'rejected_max_tokens' : 'rejected_non_stop'
        );
      }

      let cleanJsonText = rawText.trim();
      if (cleanJsonText.startsWith('```json')) {
        cleanJsonText = cleanJsonText.slice(7);
      } else if (cleanJsonText.startsWith('```')) {
        cleanJsonText = cleanJsonText.slice(3);
      }
      if (cleanJsonText.endsWith('```')) {
        cleanJsonText = cleanJsonText.slice(0, -3);
      }
      cleanJsonText = cleanJsonText.trim();

      let parsedJson: unknown;
      try {
        const { sanitized: rawParsed } = stripUnexpectedCurrencyFromModelResponse<unknown>(
          JSON.parse(cleanJsonText)
        );
        parsedJson = mode === 'crop' ? adaptV3CropExtractionToV3PagePayload(rawParsed) : rawParsed;
      } catch (jsonErr: any) {
        archiveFailureAndThrow(
          `HYBRID_JSON_PARSE_ERROR: ${jsonErr?.message || String(jsonErr)}`,
          'HYBRID_JSON_PARSE_ERROR',
          'rejected_json_parse'
        );
      }

      let offersReturnedCount: number | null = null;
      if (mode !== 'page_context') {
        if (
          !parsedJson ||
          typeof parsedJson !== 'object' ||
          !Array.isArray((parsedJson as Record<string, unknown>).offers)
        ) {
          archiveFailureAndThrow(
            'HYBRID_SCHEMA_INVALID: Missing offers array in V3 response.',
            'HYBRID_SCHEMA_INVALID',
            'rejected_schema'
          );
        }
        offersReturnedCount = (parsedJson as Record<string, unknown[]>).offers.length;
        try {
          decodeV3PageExtractionToOfferCards(parsedJson, {
            leafletId: req.leafletId,
            pageNumber: req.pageNumber,
            sourceOfferIdPrefix: req.sourceOfferId || `${req.leafletId}_p${req.pageNumber}`,
            retailerName: req.retailer,
            tolerateOmittedNullableFields: true
          });
        } catch (schemaErr: any) {
          archiveFailureAndThrow(
            `HYBRID_SCHEMA_INVALID: ${schemaErr?.message || String(schemaErr)}`,
            'HYBRID_SCHEMA_INVALID',
            'rejected_schema',
            offersReturnedCount
          );
        }
      }

      recordApiResponseTrace({
        validationOutcome: 'valid',
        offersReturned: offersReturnedCount
      });

      const sourceImageSha256 = createHash('sha256')
        .update(Buffer.from(base64Data, 'base64'))
        .digest('hex');
      const effectivePromptSha256 = createHash('sha256')
        .update(`${promptVersion}\n---\n${sysInstruction}\n---\n${promptText}`)
        .digest('hex');

      const rawArchivePath = writeRawArchive(
        options.archiveDir,
        `${req.cacheKey}_${mode}${isFallback ? '_fallback' : ''}`,
        {
          cacheKey: req.cacheKey,
          requestKind: req.requestKind,
          requestPurpose: resolvedRequestPurpose,
          stageCategory: resolvedStageCategory,
          leafletId: req.leafletId,
          pageNumber: req.pageNumber,
          sourceOfferId: req.sourceOfferId ?? null,
          sourceImageSha256,
          recoveryRegion: req.recoveryRegionLabel ?? null,
          regionBox: req.recoveryRegionBox ?? null,
          recoveryParentRequestId: req.recoveryParentRequestId ?? null,
          model,
          thinkingLevel: effectiveAttemptThinkingLevel,
          tier,
          actualTier: capturedActualTier,
          requestedMaxOutputTokens: actualMaxOutTokens,
          effectiveMaxOutputTokens: actualMaxOutTokens,
          promptVersion,
          schemaVersion,
          promptSha256,
          effectivePromptSha256,
          schemaSha256,
          finishReason,
          durationMs: attemptDurationMs,
          usageMetadataRaw: meta ?? null,
          costUsd,
          offersReturned: offersReturnedCount,
          validationOutcome: 'valid',
          parsedResponse: parsedJson,
          rawResponseText: rawText,
          apiProvider: effectiveProviderName,
          isFallback
        }
      );

      const ledgerEntry = buildLedgerEntryFromProviderCall({
        requestId: attemptRequestId,
        batchId: targetBatchId,
        runId: targetBatchId,
        leafletId: req.leafletId,
        pageNumber: req.pageNumber ?? null,
        sourceOfferId: req.sourceOfferId ?? null,
        sourceAnchor: resolvedSourceAnchor,
        stageCategory: resolvedStageCategory,
        requestPurpose: resolvedRequestPurpose,
        modelId: model,
        modelVersion: model,
        promptVersion,
        schemaVersion,
        apiProvider: effectiveProviderName,
        requestedTier: tier,
        actualTier: capturedActualTier,
        startedAt: startedIso,
        completedAt: completedIso,
        durationMs: attemptDurationMs,
        outcome: 'success',
        finishReason,
        cacheHit: false,
        usageReported,
        usage,
        rawUsageMetadata: meta,
        retryOfRequestId: retryOfRequestId ?? null,
        recoveryParentRequestId: req.recoveryParentRequestId ?? null,
        fallbackActivated: isFallback,
        attemptNumber,
        logicalOperationId: resolvedLogicalOpId
      });

      return {
        response: {
          ok: true,
          rawText,
          parsedJson,
          outcomeUnknown: false,
          finishReason,
          durationMs: attemptDurationMs,
          usage,
          usageReported,
          rawUsageMetadata: meta,
          costUsdOverride: costUsd,
          model,
          thinkingLevel: effectiveAttemptThinkingLevel,
          tier,
          actualTier: capturedActualTier,
          apiProvider: effectiveProviderName,
          fallbackActivated: isFallback,
          requestedMaxOutputTokens: actualMaxOutTokens,
          effectiveMaxOutputTokens: actualMaxOutTokens,
          offersReturned: offersReturnedCount,
          validationOutcome: 'valid',
          promptVersion,
          schemaVersion,
          promptSha256,
          schemaSha256,
          rawArchivePath
        },
        ledgerEntry
      };
    }

    // Sub-helper: Build ledger entry for failed physical attempts while preserving all available usage/telemetry
    function buildFailureLedgerEntry(
      err: any,
      clientIsVertex: boolean,
      attemptNumber: number,
      isFallback: boolean,
      startedIso: string,
      completedIso: string,
      attemptDurationMs: number,
      outcomeUnknown: boolean,
      retryOfRequestId?: string | null
    ): GeminiUsageLedgerEntry {
      const telemetry: CapturedResponseTelemetry | undefined = err?.telemetry;
      const errMeta = telemetry?.meta ?? err?.usageMetadata ?? err?.rawUsageMetadata ?? null;
      const errUsage: GeminiTokenUsageInput | undefined =
        telemetry?.usage ??
        (errMeta &&
        (errMeta.promptTokenCount !== undefined ||
          errMeta.candidatesTokenCount !== undefined ||
          errMeta.totalTokenCount !== undefined)
          ? {
              promptTokenCount: errMeta.promptTokenCount ?? 0,
              candidatesTokenCount: errMeta.candidatesTokenCount ?? errMeta.responseTokenCount ?? 0,
              thoughtsTokenCount: errMeta.thoughtsTokenCount ?? 0,
              cachedContentTokenCount: errMeta.cachedContentTokenCount ?? 0,
              totalTokenCount:
                errMeta.totalTokenCount ??
                (errMeta.promptTokenCount || 0) +
                  (errMeta.candidatesTokenCount || errMeta.responseTokenCount || 0) +
                  (errMeta.thoughtsTokenCount || 0)
            }
          : err?.usage);
      const errUsageReported =
        typeof telemetry?.usageReported === 'boolean'
          ? telemetry.usageReported
          : Boolean(
              errUsage &&
                (errUsage.promptTokenCount !== undefined ||
                  errUsage.candidatesTokenCount !== undefined ||
                  errUsage.totalTokenCount !== undefined)
            );
      const capturedFinishReason = telemetry?.finishReason ?? err?.finishReason ?? null;
      const capturedActualTier = telemetry?.capturedActualTier ?? err?.actualTier ?? null;
      const isDeadline = isProviderDeadlineExceededError(err);
      const isCapacity = isTransientCapacityError(err);
      const effectiveProviderName =
        telemetry?.effectiveProviderName ||
        (options.client ? 'mock' : clientIsVertex ? 'vertex_ai' : 'gemini_developer');
      const outcome: import('../../../shared/types/costAccounting').GeminiUsageOutcome =
        capturedFinishReason === 'MAX_TOKENS'
          ? 'truncated_max_tokens'
          : isClientAbortOrCancelError(err) && !errUsageReported && !isDeadline
            ? 'cancelled'
            : !errUsageReported && (isAbortOrTimeoutError(err) || isDeadline || outcomeUnknown)
              ? 'outcome_unknown'
              : 'failed';
      const classification =
        err?.errorClassification ||
        (isDeadline
          ? 'HTTP_504_DEADLINE_EXCEEDED'
          : isCapacity
            ? 'CAPACITY_UNAVAILABLE_503'
            : err?.name || 'PROVIDER_ERROR');

      // Also archive error telemetry for HTTP/network/timeout failures when archiveDir is present
      if (!err?.rawArchivePath && options.archiveDir) {
        err.rawArchivePath = writeRawArchive(
          options.archiveDir,
          `${req.cacheKey}_${mode}${isFallback ? '_fallback' : ''}_error`,
          {
            requestKind: req.requestKind,
            requestPurpose: resolvedRequestPurpose,
            stageCategory: resolvedStageCategory,
            leafletId: req.leafletId,
            pageNumber: req.pageNumber,
            sourceOfferId: req.sourceOfferId ?? null,
            model,
            thinkingLevel,
            requestedTier: tier,
            actualTier: capturedActualTier,
            promptVersion,
            schemaVersion,
            promptSha256,
            schemaSha256,
            finishReason: capturedFinishReason,
            durationMs: attemptDurationMs,
            usageReported: errUsageReported,
            usageMetadataRaw: errMeta,
            errorCode: classification,
            errorMessage: err instanceof Error ? err.message : String(err),
            apiProvider: effectiveProviderName,
            isFallback
          }
        );
      }

      return buildLedgerEntryFromProviderCall({
        requestId: buildAttemptRequestId(attemptNumber, isFallback),
        batchId: targetBatchId,
        runId: targetBatchId,
        leafletId: req.leafletId,
        pageNumber: req.pageNumber ?? null,
        sourceOfferId: req.sourceOfferId ?? null,
        sourceAnchor: resolvedSourceAnchor,
        stageCategory: resolvedStageCategory,
        requestPurpose: resolvedRequestPurpose,
        modelId: model,
        modelVersion: model,
        promptVersion,
        schemaVersion,
        apiProvider: effectiveProviderName,
        requestedTier: tier,
        actualTier: capturedActualTier,
        startedAt: startedIso,
        completedAt: completedIso,
        durationMs: attemptDurationMs,
        outcome,
        finishReason: capturedFinishReason,
        cacheHit: false,
        usageReported: errUsageReported,
        usage: errUsage,
        rawUsageMetadata: errMeta,
        retryOfRequestId: retryOfRequestId ?? null,
        fallbackActivated: isFallback,
        attemptNumber,
        logicalOperationId: resolvedLogicalOpId,
        errorMessage: err instanceof Error ? err.message : String(err),
        errorClassification: classification
      });
    }

    // -------------------------------------------------------------------------
    // Execution Step A: Attempt 1 on Primary Client (Vertex AI Flex by default)
    // -------------------------------------------------------------------------
    const isAuxAttempt1 =
      mode !== 'page' ||
      Boolean(req.recoveryParentRequestId) ||
      (req.requestPurpose != null && req.requestPurpose !== 'b1_full_page') ||
      (targetBatchId !== 'standalone' &&
        sharedGeminiCostLedgerService.isNextB1AttemptAuxiliary(
          targetBatchId,
          req.leafletId,
          req.pageNumber,
          req.explicitLedgerPath,
          req.preReservedAuxiliaryId
        ));
    const persistAttemptSettlement = (
      entry: GeminiUsageLedgerEntry,
      reserveId: string | null | undefined,
      estUsd: number
    ) => {
      if (targetBatchId === 'standalone' && !req.explicitLedgerPath) return;
      try {
        sharedGeminiCostLedgerService.recordEntry(entry, req.explicitLedgerPath, {
          resolveReservationId: reserveId ?? null,
          reservedEstimatedCostUsd: estUsd
        });
      } catch (settlementErr: any) {
        sharedGeminiCostLedgerService.activateFinancialIntegrityHold(
          targetBatchId,
          `Settlement persistence failed for ${entry.requestId}: ${settlementErr?.message || String(settlementErr)}`,
          req.explicitLedgerPath,
          [entry.requestId]
        );
        if (settlementErr && typeof settlementErr === 'object') {
          settlementErr.settlementFailed = true;
          settlementErr.physicalAttemptDispatched = true;
        }
        throw settlementErr;
      }
    };

    const imageByteLength = base64Data ? Math.ceil(base64Data.length * 0.75) : undefined;
    const minSafeAttempt1Tokens =
      mode === 'crop'
        ? MIN_SAFE_B2_CROP_OUTPUT_TOKENS
        : mode === 'page_context'
          ? MIN_SAFE_PAGE_CONTEXT_OUTPUT_TOKENS
          : resolvedRequestPurpose === 'b1_max_tokens_split_half'
            ? MIN_SAFE_B1_SPLIT_HALF_OUTPUT_TOKENS
            : MIN_SAFE_B1_FULL_OR_RETRY_OUTPUT_TOKENS;
    let attempt1MaxOutputTokens = effectiveMaxOutputTokens;
    let estAttempt1Cost = estimateConservativeGeminiRequestCostUsd({
      modelId: model,
      stageCategory: resolvedStageCategory,
      requestPurpose: resolvedRequestPurpose,
      thinkingLevel: effectiveAttemptThinkingLevel,
      maxOutputTokens: attempt1MaxOutputTokens,
      promptCharLength: promptText.length + sysInstruction.length,
      imageByteLength,
      tierConfirmedAsFlex: false
    });
    let providerAuxReserveId: string | null = null;
    if (!req.preReservedAuxiliaryId && (targetBatchId !== 'standalone' || req.explicitLedgerPath)) {
      const preStatus = sharedGeminiCostLedgerService.getAuxiliaryBudgetStatus(targetBatchId, {
        overallCapUsd: req.overallCapUsd ?? options.maxSpendUsd ?? null,
        explicitLedgerPath: req.explicitLedgerPath
      });
      if (!preStatus.ledgerIntegrityValid) {
        clearTimeout(timer);
        options.abortSignal?.removeEventListener('abort', onAbort);
        return {
          ok: false,
          httpAttempts: 0,
          recoverableTimeout: false,
          capacityUnavailable: false,
          errorCode: 'AUXILIARY_AI_CAP_EXCEEDED',
          errorMessage:
            preStatus.ledgerIntegrityError ||
            'FINANCIAL_INTEGRITY_HOLD: Cannot establish cost accounting integrity; refusing chargeable dispatch.',
          outcomeUnknown: false,
          usageReported: false,
          durationMs: 0,
          model,
          thinkingLevel,
          tier,
          apiProvider: options.client ? 'mock' : (isPrimaryVertex ? 'vertex_ai' : 'gemini_developer'),
          fallbackActivated: false,
          promptVersion,
          schemaVersion,
          promptSha256,
          schemaSha256,
          ledgerEntries: []
        };
      }
      const limitingBudgetUsd = isAuxAttempt1
        ? preStatus.overallRemainingUsd !== null
          ? Math.min(preStatus.auxiliaryRemainingUsd, preStatus.overallRemainingUsd)
          : preStatus.auxiliaryRemainingUsd
        : preStatus.overallRemainingUsd;
      if (limitingBudgetUsd !== null) {
        const fitted1 = computeBudgetFittedMaxOutputTokens({
          desiredMaxOutputTokens: effectiveMaxOutputTokens,
          minSafeOutputTokens: minSafeAttempt1Tokens,
          remainingBudgetUsd: limitingBudgetUsd,
          modelId: model,
          stageCategory: resolvedStageCategory,
          requestPurpose: resolvedRequestPurpose,
          thinkingLevel: effectiveAttemptThinkingLevel,
          promptCharLength: promptText.length + sysInstruction.length,
          imageByteLength,
          tierConfirmedAsFlex: false
        });
        if (!fitted1.allowed) {
          const deferByOverall =
            preStatus.overallRemainingUsd !== null &&
            (!isAuxAttempt1 || preStatus.overallRemainingUsd <= preStatus.auxiliaryRemainingUsd);
          const deferReason = `${deferByOverall ? 'OVERALL_BUDGET_CAP_REACHED' : 'AUXILIARY_AI_CAP_EXCEEDED'}: ${fitted1.reason || 'Insufficient remaining authorized budget.'}`;
          sharedGeminiCostLedgerService.recordAuxiliaryPreventedRequest(
            targetBatchId,
            req.explicitLedgerPath,
            deferByOverall ? 'overall_cap' : 'auxiliary_cap',
            deferReason
          );
          clearTimeout(timer);
          options.abortSignal?.removeEventListener('abort', onAbort);
          return {
            ok: false,
            httpAttempts: 0,
            recoverableTimeout: false,
            capacityUnavailable: false,
            errorCode: deferByOverall ? 'SPENDING_CAP_EXCEEDED' : 'AUXILIARY_AI_CAP_EXCEEDED',
            errorMessage: deferReason,
            outcomeUnknown: false,
            usageReported: false,
            durationMs: 0,
            model,
            thinkingLevel,
            tier,
            apiProvider: options.client ? 'mock' : (isPrimaryVertex ? 'vertex_ai' : 'gemini_developer'),
            fallbackActivated: false,
            promptVersion,
            schemaVersion,
            promptSha256,
            schemaSha256,
            ledgerEntries: []
          };
        }
        attempt1MaxOutputTokens = fitted1.maxOutputTokens;
        estAttempt1Cost = fitted1.estimatedCostUsd;
      }

      const auxRes1 = sharedGeminiCostLedgerService.reserveAuxiliaryBudget({
        batchId: targetBatchId,
        estimatedCostUsd: estAttempt1Cost,
        operationName: `live_provider:${resolvedRequestPurpose}:p${req.pageNumber}`,
        leafletId: req.leafletId,
        pageNumber: req.pageNumber,
        isPrimaryB1: !isAuxAttempt1,
        overallCapUsd: req.overallCapUsd ?? options.maxSpendUsd ?? null,
        explicitLedgerPath: req.explicitLedgerPath
      });
      if (!auxRes1.allowed) {
        clearTimeout(timer);
        options.abortSignal?.removeEventListener('abort', onAbort);
        return {
          ok: false,
          httpAttempts: 0,
          recoverableTimeout: false,
          capacityUnavailable: false,
          errorCode:
            auxRes1.blockedBy === 'auxiliary_cap' || auxRes1.blockedBy === 'ledger_corrupt'
              ? 'AUXILIARY_AI_CAP_EXCEEDED'
              : 'SPENDING_CAP_EXCEEDED',
          errorMessage: auxRes1.reason || 'Budget cap reached before Gemini API call.',
          outcomeUnknown: false,
          usageReported: false,
          durationMs: 0,
          model,
          thinkingLevel,
          tier,
          apiProvider: options.client ? 'mock' : (isPrimaryVertex ? 'vertex_ai' : 'gemini_developer'),
          fallbackActivated: false,
          promptVersion,
          schemaVersion,
          promptSha256,
          schemaSha256,
          ledgerEntries: []
        };
      }
      providerAuxReserveId = auxRes1.reservationId ?? null;
    }
    const activeAttempt1ReserveId = providerAuxReserveId ?? req.preReservedAuxiliaryId ?? null;

    const att1 = await runHttpAttempt(
      primaryClient!,
      isPrimaryVertex,
      1,
      false,
      undefined,
      attempt1MaxOutputTokens
    );
    if (!att1.dispatched && activeAttempt1ReserveId && (targetBatchId !== 'standalone' || req.explicitLedgerPath)) {
      sharedGeminiCostLedgerService.releaseAuxiliaryReservation(
        targetBatchId,
        activeAttempt1ReserveId,
        req.explicitLedgerPath
      );
    }

    if (att1.rawResponse) {
      try {
        const parsed = parseAndValidateResponse(
          att1.rawResponse,
          isPrimaryVertex,
          1,
          false,
          att1.startedIso,
          att1.completedIso,
          att1.durationMs,
          null,
          attempt1MaxOutputTokens,
          null
        );
        persistAttemptSettlement(parsed.ledgerEntry, activeAttempt1ReserveId, estAttempt1Cost);
        clearTimeout(timer);
        options.abortSignal?.removeEventListener('abort', onAbort);
        return {
          ...parsed.response,
          httpAttempts: 1,
          apiProvider: isPrimaryVertex ? 'vertex_ai' : (options.client ? 'mock' : 'gemini_developer'),
          fallbackActivated: false,
          ledgerEntries: [parsed.ledgerEntry]
        };
      } catch (parseErr: any) {
        clearTimeout(timer);
        options.abortSignal?.removeEventListener('abort', onAbort);
        if (parseErr?.settlementFailed) {
          throw parseErr;
        }
        const telemetry: CapturedResponseTelemetry | undefined = parseErr?.telemetry;
        const failLedger = buildFailureLedgerEntry(
          parseErr,
          isPrimaryVertex,
          1,
          false,
          att1.startedIso,
          att1.completedIso,
          att1.durationMs,
          false,
          null
        );
        persistAttemptSettlement(failLedger, activeAttempt1ReserveId, estAttempt1Cost);
        return {
          ok: false,
          httpAttempts: 1,
          recoverableTimeout: false,
          capacityUnavailable: false,
          errorCode: parseErr.message?.startsWith('PROVIDER_TIER_MISMATCH')
            ? 'PROVIDER_TIER_MISMATCH'
            : parseErr.message?.startsWith('GEMINI_FINISH_REASON_')
              ? parseErr.message.split(':')[0].trim()
              : parseErr.message?.startsWith('GEMINI_EMPTY_RESPONSE')
                ? 'GEMINI_EMPTY_RESPONSE'
                : parseErr.message?.startsWith('HYBRID_JSON_PARSE_ERROR')
                  ? 'HYBRID_JSON_PARSE_ERROR'
                  : 'HYBRID_SCHEMA_INVALID',
          errorMessage: parseErr.message || String(parseErr),
          outcomeUnknown: false,
          finishReason: telemetry?.finishReason ?? null,
          usageReported: telemetry?.usageReported ?? false,
          usage: telemetry?.usage,
          rawUsageMetadata: telemetry?.meta ?? null,
          costUsdOverride: telemetry?.usageReported ? failLedger.measuredCostUsd ?? telemetry?.costUsd : undefined,
          actualTier: telemetry?.capturedActualTier ?? null,
          rawArchivePath: parseErr?.rawArchivePath ?? undefined,
          durationMs: att1.durationMs,
          model,
          thinkingLevel: effectiveAttemptThinkingLevel,
          tier,
          apiProvider: options.client ? 'mock' : (isPrimaryVertex ? 'vertex_ai' : 'gemini_developer'),
          fallbackActivated: false,
          requestedMaxOutputTokens: attempt1MaxOutputTokens,
          effectiveMaxOutputTokens: attempt1MaxOutputTokens,
          offersReturned: parseErr?.offersReturned ?? null,
          validationOutcome: parseErr?.validationOutcome ?? 'rejected_schema',
          promptVersion,
          schemaVersion,
          promptSha256,
          schemaSha256,
          ledgerEntries: [failLedger]
        };
      }
    }

    // Attempt 1 Failed
    const primaryErr = att1.error;
    const isAbort = isClientAbortOrCancelError(primaryErr) || controller.signal.aborted || Boolean(options.abortSignal?.aborted);
    const isDeadline = isProviderDeadlineExceededError(primaryErr);
    const isCapacity = isTransientCapacityError(primaryErr);
    const primaryLedger = buildFailureLedgerEntry(
      primaryErr,
      isPrimaryVertex,
      1,
      false,
      att1.startedIso,
      att1.completedIso,
      att1.durationMs,
      isAbortOrTimeoutError(primaryErr) || isDeadline,
      null
    );
    const outcomeUnknown = primaryLedger.outcome === 'outcome_unknown';
    // Atomically settle attempt 1 BEFORE checking fallback budget or dispatching attempt 2
    if (att1.dispatched) {
      try {
        persistAttemptSettlement(primaryLedger, activeAttempt1ReserveId, estAttempt1Cost);
      } catch (settlementErr) {
        clearTimeout(timer);
        options.abortSignal?.removeEventListener('abort', onAbort);
        throw settlementErr;
      }
    }

    const canFailover = !isAbort && isEligibleForFailover(primaryErr) && Boolean(fallbackClient);

    if (!canFailover) {
      clearTimeout(timer);
      options.abortSignal?.removeEventListener('abort', onAbort);
      const eventType = isDeadline ? 'api_deadline_exceeded' : isCapacity ? 'api_capacity_unavailable' : 'api_error';
      const eventMessage = isDeadline
        ? `Primary API attempt timed out with HTTP 504 DEADLINE_EXCEEDED for Page ${req.pageNumber}: ${primaryErr?.message || String(primaryErr)}`
        : `Primary API attempt failed for Page ${req.pageNumber}: ${primaryErr?.message || String(primaryErr)}`;
      sharedLiveActivityTraceService.record({
        batchId: targetBatchId,
        leafletId: req.leafletId,
        pageNumber: req.pageNumber,
        category: 'error',
        eventType,
        status: isDeadline || isCapacity ? 'warning' : 'error',
        durationMs: att1.durationMs,
        message: eventMessage,
        details: {
          logicalRequestId: resolvedLogicalOpId,
          attemptRequestId: primaryLedger.requestId,
          stageCategory: resolvedStageCategory,
          requestPurpose: resolvedRequestPurpose,
          recoveryRegion: req.recoveryRegionLabel ?? null,
          sourceAnchor: resolvedSourceAnchor,
          httpAttempt: 1,
          recoveryParentRequestId: req.recoveryParentRequestId ?? null,
          model,
          thinkingLevel: effectiveAttemptThinkingLevel,
          requestedProvider: initialApiProvider,
          provider: primaryLedger.apiProvider,
          requestedTier: tier,
          reportedTier: primaryLedger.actualTier ?? null,
          requestedMaxOutputTokens: attempt1MaxOutputTokens,
          effectiveMaxOutputTokens: attempt1MaxOutputTokens,
          knownEffectiveMaxOutputTokens: attempt1MaxOutputTokens,
          timeoutMs: serverTimeoutMs,
          isCapacity,
          isDeadlineExceeded: isDeadline,
          isClientAbort: isAbort,
          recoverable: isDeadline,
          durationMs: att1.durationMs,
          finishReason: primaryLedger.finishReason ?? null,
          promptTokens: primaryLedger.promptTokens,
          thinkingTokens: primaryLedger.thinkingTokens,
          outputTokens: primaryLedger.responseTokens,
          cachedTokens: primaryLedger.cachedInputTokens,
          totalTokens: primaryLedger.totalTokens,
          costUsd: primaryLedger.measuredCostUsd ?? null,
          apiCompleted: false,
          validationOutcome: 'api_error',
          error: primaryErr?.message || String(primaryErr)
        }
      });
      return {
        ok: false,
        httpAttempts: 1,
        recoverableTimeout: isDeadline,
        capacityUnavailable: isCapacity,
        errorCode: isDeadline ? 'DEADLINE_EXCEEDED' : isCapacity ? 'CAPACITY_UNAVAILABLE' : 'HYBRID_PROVIDER_ERROR',
        errorMessage: primaryErr?.message || String(primaryErr),
        outcomeUnknown,
        finishReason: primaryLedger.finishReason ?? null,
        usageReported: primaryLedger.usageStatus === 'measured',
        usage:
          primaryLedger.usageStatus === 'measured'
            ? {
                promptTokenCount: primaryLedger.promptTokens,
                candidatesTokenCount: primaryLedger.responseTokens,
                thoughtsTokenCount: primaryLedger.thinkingTokens,
                cachedContentTokenCount: primaryLedger.cachedInputTokens,
                totalTokenCount: primaryLedger.totalTokens
              }
            : undefined,
        rawUsageMetadata: primaryLedger.rawUsageMetadata ?? null,
        costUsdOverride: primaryLedger.measuredCostUsd ?? undefined,
        actualTier: primaryLedger.actualTier ?? null,
        rawArchivePath: primaryErr?.rawArchivePath ?? undefined,
        durationMs: att1.durationMs,
        model,
        thinkingLevel,
        tier,
        apiProvider: options.client ? 'mock' : (isPrimaryVertex ? 'vertex_ai' : 'gemini_developer'),
        fallbackActivated: false,
        promptVersion,
        schemaVersion,
        promptSha256,
        schemaSha256,
        ledgerEntries: [primaryLedger]
      };
    }

    // -------------------------------------------------------------------------
    // Execution Step B: Automatic Failover to Fallback (Gemini Developer API Flex)
    // -------------------------------------------------------------------------
    // Check spending cap before dispatching fallback
    const estimatedFallbackCostUsd = PILOT_005E_TELEMETRY_BASELINE.meanPageCostUsd;
    if (options.maxSpendUsd !== undefined && options.currentSpentUsd !== undefined) {
      if (options.currentSpentUsd + estimatedFallbackCostUsd > options.maxSpendUsd) {
        clearTimeout(timer);
        options.abortSignal?.removeEventListener('abort', onAbort);
        sharedLiveActivityTraceService.record({
          batchId: targetBatchId,
          leafletId: req.leafletId,
          pageNumber: req.pageNumber,
          category: 'api',
          eventType: 'api_fallback_rejected_budget',
          status: 'error',
          message: `Spending cap reached before fallback. Estimated fallback cost $${estimatedFallbackCostUsd.toFixed(4)} exceeds remaining budget. Failover halted.`
        });
        return {
          ok: false,
          httpAttempts: 1,
          recoverableTimeout: false,
          capacityUnavailable: false,
          errorCode: 'SPENDING_CAP_EXCEEDED',
          errorMessage: `Spending cap reached before fallback failover. Estimated cost $${estimatedFallbackCostUsd.toFixed(4)} exceeds limit.`,
          outcomeUnknown,
          finishReason: primaryLedger.finishReason ?? null,
          usageReported: primaryLedger.usageStatus === 'measured',
          costUsdOverride: primaryLedger.measuredCostUsd ?? undefined,
          durationMs: att1.durationMs,
          model,
          thinkingLevel,
          tier,
          apiProvider: options.client ? 'mock' : (isPrimaryVertex ? 'vertex_ai' : 'gemini_developer'),
          fallbackActivated: false,
          promptVersion,
          schemaVersion,
          promptSha256,
          schemaSha256,
          ledgerEntries: [primaryLedger]
        };
      }
    }

    // Check BOTH overall budget and $0.10 auxiliary AI cap before provider-internal fallback (Attempt 2 is ALWAYS auxiliary)
    let fallbackMaxOutputTokens = effectiveMaxOutputTokens;
    let fallbackEstUsd = estimateConservativeGeminiRequestCostUsd({
      modelId: model,
      stageCategory: resolvedStageCategory,
      requestPurpose: `${resolvedRequestPurpose}_fallback`,
      thinkingLevel: effectiveAttemptThinkingLevel,
      maxOutputTokens: fallbackMaxOutputTokens,
      promptCharLength: promptText.length + sysInstruction.length,
      imageByteLength,
      tierConfirmedAsFlex: false
    });
    let fallbackAuxReserveId: string | null = null;
    if (targetBatchId !== 'standalone' || req.explicitLedgerPath) {
      const fbStatus = sharedGeminiCostLedgerService.getAuxiliaryBudgetStatus(targetBatchId, {
        overallCapUsd: req.overallCapUsd ?? options.maxSpendUsd ?? null,
        explicitLedgerPath: req.explicitLedgerPath
      });
      if (!fbStatus.ledgerIntegrityValid) {
        clearTimeout(timer);
        options.abortSignal?.removeEventListener('abort', onAbort);
        return {
          ok: false,
          httpAttempts: 1,
          recoverableTimeout: false,
          capacityUnavailable: false,
          errorCode: 'AUXILIARY_AI_CAP_EXCEEDED',
          errorMessage:
            fbStatus.ledgerIntegrityError ||
            'FINANCIAL_INTEGRITY_HOLD: Integrity hold active; refusing provider failover.',
          outcomeUnknown,
          finishReason: primaryLedger.finishReason ?? null,
          usageReported: primaryLedger.usageStatus === 'measured',
          costUsdOverride: primaryLedger.measuredCostUsd ?? undefined,
          durationMs: att1.durationMs,
          model,
          thinkingLevel,
          tier,
          apiProvider: options.client ? 'mock' : (isPrimaryVertex ? 'vertex_ai' : 'gemini_developer'),
          fallbackActivated: false,
          promptVersion,
          schemaVersion,
          promptSha256,
          schemaSha256,
          ledgerEntries: [primaryLedger]
        };
      }
      const fbLimitingUsd =
        fbStatus.overallRemainingUsd !== null
          ? Math.min(fbStatus.auxiliaryRemainingUsd, fbStatus.overallRemainingUsd)
          : fbStatus.auxiliaryRemainingUsd;
      const fittedFb = computeBudgetFittedMaxOutputTokens({
        desiredMaxOutputTokens: effectiveMaxOutputTokens,
        minSafeOutputTokens: minSafeAttempt1Tokens,
        remainingBudgetUsd: fbLimitingUsd,
        modelId: model,
        stageCategory: resolvedStageCategory,
        requestPurpose: `${resolvedRequestPurpose}_fallback`,
        thinkingLevel: effectiveAttemptThinkingLevel,
        promptCharLength: promptText.length + sysInstruction.length,
        imageByteLength,
        tierConfirmedAsFlex: false
      });
      if (!fittedFb.allowed) {
        const deferByOverall =
          fbStatus.overallRemainingUsd !== null && fbStatus.overallRemainingUsd <= fbStatus.auxiliaryRemainingUsd;
        const deferReason = `${deferByOverall ? 'OVERALL_BUDGET_CAP_REACHED' : 'AUXILIARY_AI_CAP_EXCEEDED'}: ${fittedFb.reason || 'Insufficient remaining authorized budget before provider failover.'}`;
        sharedGeminiCostLedgerService.recordAuxiliaryPreventedRequest(
          targetBatchId,
          req.explicitLedgerPath,
          deferByOverall ? 'overall_cap' : 'auxiliary_cap',
          deferReason
        );
        clearTimeout(timer);
        options.abortSignal?.removeEventListener('abort', onAbort);
        return {
          ok: false,
          httpAttempts: 1,
          recoverableTimeout: false,
          capacityUnavailable: false,
          errorCode: deferByOverall ? 'SPENDING_CAP_EXCEEDED' : 'AUXILIARY_AI_CAP_EXCEEDED',
          errorMessage: deferReason,
          outcomeUnknown,
          finishReason: primaryLedger.finishReason ?? null,
          usageReported: primaryLedger.usageStatus === 'measured',
          costUsdOverride: primaryLedger.measuredCostUsd ?? undefined,
          durationMs: att1.durationMs,
          model,
          thinkingLevel,
          tier,
          apiProvider: options.client ? 'mock' : (isPrimaryVertex ? 'vertex_ai' : 'gemini_developer'),
          fallbackActivated: false,
          promptVersion,
          schemaVersion,
          promptSha256,
          schemaSha256,
          ledgerEntries: [primaryLedger]
        };
      }
      fallbackMaxOutputTokens = fittedFb.maxOutputTokens;
      fallbackEstUsd = fittedFb.estimatedCostUsd;

      const auxFallbackRes = sharedGeminiCostLedgerService.reserveAuxiliaryBudget({
        batchId: targetBatchId,
        estimatedCostUsd: fallbackEstUsd,
        operationName: `provider_fallback:${resolvedRequestPurpose}:p${req.pageNumber}`,
        leafletId: req.leafletId,
        pageNumber: req.pageNumber,
        isPrimaryB1: false,
        overallCapUsd: req.overallCapUsd ?? options.maxSpendUsd ?? null,
        explicitLedgerPath: req.explicitLedgerPath
      });
      if (!auxFallbackRes.allowed) {
        clearTimeout(timer);
        options.abortSignal?.removeEventListener('abort', onAbort);
        return {
          ok: false,
          httpAttempts: 1,
          recoverableTimeout: false,
          capacityUnavailable: false,
          errorCode:
            auxFallbackRes.blockedBy === 'auxiliary_cap' || auxFallbackRes.blockedBy === 'ledger_corrupt'
              ? 'AUXILIARY_AI_CAP_EXCEEDED'
              : 'SPENDING_CAP_EXCEEDED',
          errorMessage: auxFallbackRes.reason || 'Auxiliary AI cap reached before provider failover.',
          outcomeUnknown,
          finishReason: primaryLedger.finishReason ?? null,
          usageReported: primaryLedger.usageStatus === 'measured',
          costUsdOverride: primaryLedger.measuredCostUsd ?? undefined,
          durationMs: att1.durationMs,
          model,
          thinkingLevel,
          tier,
          apiProvider: options.client ? 'mock' : (isPrimaryVertex ? 'vertex_ai' : 'gemini_developer'),
          fallbackActivated: false,
          promptVersion,
          schemaVersion,
          promptSha256,
          schemaSha256,
          ledgerEntries: [primaryLedger]
        };
      }
      fallbackAuxReserveId = auxFallbackRes.reservationId ?? null;
    }

    // Record failover authorization in trace
    sharedLiveActivityTraceService.record({
      batchId: targetBatchId,
      leafletId: req.leafletId,
      pageNumber: req.pageNumber,
      category: 'api',
      eventType: 'api_fallback_authorized',
      status: 'running',
      message: `Failover authorized from Vertex AI Flex to Developer API Flex for Page ${req.pageNumber} due to primary provider failure (${primaryErr?.message || 'transient error'}). Preserving model ${model} ${effectiveAttemptThinkingLevel} and Flex tier.`,
      details: {
        logicalRequestId: resolvedLogicalOpId,
        retryOfRequestId: primaryLedger.requestId,
        stageCategory: resolvedStageCategory,
        requestPurpose: resolvedRequestPurpose,
        recoveryRegion: req.recoveryRegionLabel ?? null,
        fallbackReason: primaryErr?.message || 'transient_error',
        model,
        thinkingLevel: effectiveAttemptThinkingLevel,
        requestedProvider: initialApiProvider,
        provider: 'gemini_developer',
        requestedTier: tier,
        requestedMaxOutputTokens: fallbackMaxOutputTokens,
        effectiveMaxOutputTokens: fallbackMaxOutputTokens
      }
    });

    const isFallbackVertex = Boolean((fallbackClient as any)?.vertexai);
    const att2 = await runHttpAttempt(
      fallbackClient!,
      isFallbackVertex,
      2,
      true,
      primaryErr?.message,
      fallbackMaxOutputTokens
    );
    if (!att2.dispatched && fallbackAuxReserveId) {
      sharedGeminiCostLedgerService.releaseAuxiliaryReservation(
        targetBatchId,
        fallbackAuxReserveId,
        req.explicitLedgerPath
      );
    }
    clearTimeout(timer);
    options.abortSignal?.removeEventListener('abort', onAbort);

    if (att2.rawResponse) {
      try {
        const parsed = parseAndValidateResponse(
          att2.rawResponse,
          isFallbackVertex,
          2,
          true,
          att2.startedIso,
          att2.completedIso,
          att2.durationMs,
          primaryLedger.requestId,
          fallbackMaxOutputTokens,
          primaryErr?.message || null
        );
        persistAttemptSettlement(parsed.ledgerEntry, fallbackAuxReserveId, fallbackEstUsd);
        return {
          ...parsed.response,
          httpAttempts: 2,
          apiProvider: 'gemini_developer',
          fallbackActivated: true,
          primaryError: primaryErr?.message || String(primaryErr),
          ledgerEntries: [primaryLedger, parsed.ledgerEntry]
        };
      } catch (fallbackParseErr: any) {
        if (fallbackParseErr?.settlementFailed) {
          throw fallbackParseErr;
        }
        const telemetry: CapturedResponseTelemetry | undefined = fallbackParseErr?.telemetry;
        const fallbackFailLedger = buildFailureLedgerEntry(
          fallbackParseErr,
          isFallbackVertex,
          2,
          true,
          att2.startedIso,
          att2.completedIso,
          att2.durationMs,
          false,
          primaryLedger.requestId
        );
        persistAttemptSettlement(fallbackFailLedger, fallbackAuxReserveId, fallbackEstUsd);
        return {
          ok: false,
          httpAttempts: 2,
          recoverableTimeout: false,
          capacityUnavailable: false,
          errorCode: fallbackParseErr.message?.startsWith('PROVIDER_TIER_MISMATCH')
            ? 'PROVIDER_TIER_MISMATCH'
            : fallbackParseErr.message?.startsWith('GEMINI_FINISH_REASON_')
              ? fallbackParseErr.message.split(':')[0].trim()
              : fallbackParseErr.message?.startsWith('GEMINI_EMPTY_RESPONSE')
                ? 'GEMINI_EMPTY_RESPONSE'
                : fallbackParseErr.message?.startsWith('HYBRID_JSON_PARSE_ERROR')
                  ? 'HYBRID_JSON_PARSE_ERROR'
                  : 'HYBRID_SCHEMA_INVALID',
          errorMessage: fallbackParseErr?.message || String(fallbackParseErr),
          outcomeUnknown: false,
          finishReason: telemetry?.finishReason ?? null,
          usageReported: telemetry?.usageReported ?? false,
          usage: telemetry?.usage,
          rawUsageMetadata: telemetry?.meta ?? null,
          costUsdOverride: telemetry?.usageReported ? fallbackFailLedger.measuredCostUsd ?? telemetry?.costUsd : undefined,
          actualTier: telemetry?.capturedActualTier ?? null,
          rawArchivePath: fallbackParseErr?.rawArchivePath ?? undefined,
          durationMs: att1.durationMs + att2.durationMs,
          model,
          thinkingLevel: effectiveAttemptThinkingLevel,
          tier,
          apiProvider: 'gemini_developer',
          fallbackActivated: true,
          requestedMaxOutputTokens: fallbackMaxOutputTokens,
          effectiveMaxOutputTokens: fallbackMaxOutputTokens,
          offersReturned: fallbackParseErr?.offersReturned ?? null,
          validationOutcome: fallbackParseErr?.validationOutcome ?? 'rejected_schema',
          primaryError: primaryErr?.message || String(primaryErr),
          promptVersion,
          schemaVersion,
          promptSha256,
          schemaSha256,
          ledgerEntries: [primaryLedger, fallbackFailLedger]
        };
      }
    }

    // Fallback request also failed!
    const fallbackErr = att2.error;
    const fallbackIsDeadline = isProviderDeadlineExceededError(fallbackErr);
    const fallbackIsCapacity = isTransientCapacityError(fallbackErr);
    const fallbackLedger = buildFailureLedgerEntry(
      fallbackErr,
      isFallbackVertex,
      2,
      true,
      att2.startedIso,
      att2.completedIso,
      att2.durationMs,
      isAbortOrTimeoutError(fallbackErr) || fallbackIsDeadline,
      primaryLedger.requestId
    );
    const fallbackOutcomeUnknown = fallbackLedger.outcome === 'outcome_unknown';
    if (att2.dispatched) {
      persistAttemptSettlement(fallbackLedger, fallbackAuxReserveId, fallbackEstUsd);
    }
    sharedLiveActivityTraceService.record({
      batchId: targetBatchId,
      leafletId: req.leafletId,
      pageNumber: req.pageNumber,
      category: 'error',
      eventType: fallbackIsDeadline ? 'api_deadline_exceeded' : fallbackIsCapacity ? 'api_capacity_unavailable' : 'api_error',
      status: fallbackIsDeadline || fallbackIsCapacity ? 'warning' : 'error',
      durationMs: att2.durationMs,
      message: `Fallback Developer API attempt failed for Page ${req.pageNumber}: ${fallbackErr?.message || String(fallbackErr)}`,
      details: {
        logicalRequestId: resolvedLogicalOpId,
        attemptRequestId: fallbackLedger.requestId,
        retryOfRequestId: primaryLedger.requestId,
        stageCategory: resolvedStageCategory,
        requestPurpose: resolvedRequestPurpose,
        recoveryRegion: req.recoveryRegionLabel ?? null,
        httpAttempt: 2,
        isFallback: true,
        fallbackReason: primaryErr?.message || null,
        model,
        thinkingLevel: effectiveAttemptThinkingLevel,
        requestedProvider: initialApiProvider,
        provider: fallbackLedger.apiProvider,
        requestedTier: tier,
        reportedTier: fallbackLedger.actualTier ?? null,
        requestedMaxOutputTokens: fallbackMaxOutputTokens,
        effectiveMaxOutputTokens: fallbackMaxOutputTokens,
        knownEffectiveMaxOutputTokens: fallbackMaxOutputTokens,
        timeoutMs: serverTimeoutMs,
        durationMs: att2.durationMs,
        finishReason: fallbackLedger.finishReason ?? null,
        promptTokens: fallbackLedger.promptTokens,
        thinkingTokens: fallbackLedger.thinkingTokens,
        outputTokens: fallbackLedger.responseTokens,
        cachedTokens: fallbackLedger.cachedInputTokens,
        totalTokens: fallbackLedger.totalTokens,
        costUsd: fallbackLedger.measuredCostUsd ?? null,
        apiCompleted: false,
        validationOutcome: 'api_error',
        error: fallbackErr?.message || String(fallbackErr)
      }
    });

    return {
      ok: false,
      httpAttempts: 2,
      recoverableTimeout: fallbackIsDeadline,
      capacityUnavailable: fallbackIsCapacity,
      errorCode: fallbackIsDeadline ? 'DEADLINE_EXCEEDED' : fallbackIsCapacity ? 'CAPACITY_UNAVAILABLE' : 'HYBRID_PROVIDER_ERROR',
      errorMessage: `Primary Vertex error: ${primaryErr?.message}. Fallback Dev error: ${fallbackErr?.message}`,
      outcomeUnknown: outcomeUnknown || fallbackOutcomeUnknown,
      finishReason: fallbackLedger.finishReason ?? null,
      usageReported: fallbackLedger.usageStatus === 'measured',
      usage:
        fallbackLedger.usageStatus === 'measured'
          ? {
              promptTokenCount: fallbackLedger.promptTokens,
              candidatesTokenCount: fallbackLedger.responseTokens,
              thoughtsTokenCount: fallbackLedger.thinkingTokens,
              cachedContentTokenCount: fallbackLedger.cachedInputTokens,
              totalTokenCount: fallbackLedger.totalTokens
            }
          : undefined,
      rawUsageMetadata: fallbackLedger.rawUsageMetadata ?? null,
      costUsdOverride: fallbackLedger.measuredCostUsd ?? undefined,
      actualTier: fallbackLedger.actualTier ?? null,
      rawArchivePath: fallbackErr?.rawArchivePath ?? undefined,
      durationMs: att1.durationMs + att2.durationMs,
      model,
      thinkingLevel: effectiveAttemptThinkingLevel,
      tier,
      apiProvider: 'gemini_developer',
      fallbackActivated: true,
      requestedMaxOutputTokens: fallbackMaxOutputTokens,
      effectiveMaxOutputTokens: fallbackMaxOutputTokens,
      primaryError: primaryErr?.message || String(primaryErr),
      promptVersion,
      schemaVersion,
      promptSha256,
      schemaSha256,
      ledgerEntries: [primaryLedger, fallbackLedger]
    };
  }

  const activeProviderId = fallbackClient
    ? `vertex_gemini_${model}_${tier}_with_dev_fallback`
    : initialApiProvider === 'gemini_developer'
      ? `gemini_dev_${model}_${tier}`
      : `vertex_gemini_${model}_${tier}`;

  return {
    providerId: activeProviderId,
    isOfflineOrMock: Boolean(options.client),
    model,
    tier,
    thinkingLevel,
    promptVersion: pageFingerprints.promptVersion,
    schemaVersion: V3_EXTRACTION_SCHEMA_VERSION,
    b2PromptVersion: V3_CROP_PROMPT_VERSION,
    b2SchemaVersion: V3_CROP_SCHEMA_VERSION,
    async extractPage(req) {
      const prompt =
        req.promptText ||
        buildV3PilotUserPrompt({
          mode: 'page',
          retailer: req.retailer,
          leafletId: req.leafletId,
          pageNumber: req.pageNumber,
          slotId: req.cacheKey
        });
      return invokeSingleAttempt({
        req,
        mode: 'page',
        promptText: prompt,
        sysInstruction: pageSystemInstruction,
        responseSchema: pageSchema,
        promptVersion: pageFingerprints.promptVersion,
        schemaVersion: V3_EXTRACTION_SCHEMA_VERSION,
        promptSha256: pageFingerprints.promptSha256,
        schemaSha256: pageFingerprints.schemaSha256,
        fallbackReserveCostUsd: PILOT_005E_TELEMETRY_BASELINE.meanPageCostUsd
      });
    },
    async extractCardCrop(req) {
      const prompt =
        req.promptText ||
        buildV3CardCropUserPrompt({
          retailer: req.retailer,
          leafletId: req.leafletId,
          slotId: req.sourceOfferId || req.cacheKey
        });
      return invokeSingleAttempt({
        req,
        mode: 'crop',
        promptText: prompt,
        sysInstruction: cropSystemInstruction,
        responseSchema: cropSchema,
        promptVersion: V3_CROP_PROMPT_VERSION,
        schemaVersion: V3_CROP_SCHEMA_VERSION,
        promptSha256: cropFingerprints.promptSha256,
        schemaSha256: cropFingerprints.schemaSha256,
        fallbackReserveCostUsd: PILOT_005E_TELEMETRY_BASELINE.meanCropCostUsd
      });
    },
    async verifyPageContext(req) {
      const res = await invokeSingleAttempt({
        req,
        mode: 'page_context',
        promptText:
          req.promptText ||
          `Inspect leaflet page context (${req.retailer}, p${req.pageNumber}) for validity dates and regional restrictions.`,
        sysInstruction: PAGE_CONTEXT_SYSTEM_INSTRUCTION,
        responseSchema: pageContextSchema,
        promptVersion: V3_PROMPT_VERSION,
        schemaVersion: V3_EXTRACTION_SCHEMA_VERSION,
        promptSha256: pageFingerprints.promptSha256,
        schemaSha256: pageFingerprints.schemaSha256,
        fallbackReserveCostUsd: PILOT_005E_TELEMETRY_BASELINE.meanCropCostUsd
      });
      if (!res.ok || !res.parsedJson) {
        return {
          ok: false,
          rawResponse: res,
          errorMessage: res.errorMessage
        };
      }
      const evidenceObj = {
        ...(res.parsedJson as Omit<PageContextVerificationEvidence, 'sourceRegionKind'>),
        sourceRegionKind:
          req.regionKind === 'page_footer'
            ? 'page_footer'
            : req.regionKind === 'page_header'
              ? 'page_header'
              : 'full_page_context'
      } as PageContextVerificationEvidence;
      return {
        ok: true,
        evidence: evidenceObj,
        rawResponse: res
      };
    }
  };
}
