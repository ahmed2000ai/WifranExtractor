import type { SqlQueryable } from '../db/schemaCompatibilityService'
import type { OfferBatchPublicationState, UnifiedBatchOffer } from '../../shared/types/batchExtraction'
import type { WprResolutionSessionState } from '../../shared/types/productResolutionV2'

export interface SystemRuntimeEpochState {
  exists: boolean
  resetGeneration: number
  catalogEpochId: string
  schemaEra: string | null
  resetReason: string | null
}

export interface EpochValidationReport {
  liveState: SystemRuntimeEpochState
  sessionStale: boolean
  sessionStaleReason: string | null
  stalePublishedOfferKeys: string[]
  anyStalePublishedState: boolean
}

export const LEGACY_DEFAULT_EPOCH: SystemRuntimeEpochState = {
  exists: false,
  resetGeneration: 1,
  catalogEpochId: 'legacy_baseline',
  schemaEra: null,
  resetReason: null
}

/**
 * Reads `public.system_runtime_state` (introduced in Migration 024).
 * Fails closed against operational databases when the client, table, singleton row,
 * or query fails. Legacy fallback is permitted ONLY when `allowPre024LegacyFallback`
 * is explicitly enabled for isolated pre-024 test environments.
 */
export async function loadSystemRuntimeState(
  client: SqlQueryable | null | undefined,
  options?: { allowPre024LegacyFallback?: boolean }
): Promise<SystemRuntimeEpochState> {
  const allowFallback = Boolean(options?.allowPre024LegacyFallback)
  if (!client) {
    if (allowFallback) {
      return { ...LEGACY_DEFAULT_EPOCH }
    }
    throw new Error(
      'RUNTIME_EPOCH_CLIENT_REQUIRED: Database connection is required to verify public.system_runtime_state.'
    )
  }

  let reg: string | null = null
  try {
    const existsRes = await client.query<{ reg: string | null }>(
      `SELECT to_regclass('public.system_runtime_state')::text AS reg`
    )
    reg = existsRes.rows?.[0]?.reg ?? null
  } catch (err) {
    throw new Error(
      `RUNTIME_EPOCH_QUERY_FAILED: Failed to inspect public.system_runtime_state: ${
        err instanceof Error ? err.message : String(err)
      }`
    )
  }

  if (!reg) {
    if (allowFallback) {
      return { ...LEGACY_DEFAULT_EPOCH }
    }
    throw new Error(
      'RUNTIME_EPOCH_TABLE_MISSING: public.system_runtime_state does not exist. Apply WPR-007B Migration 024 before operational WPR export, reconciliation, or publication.'
    )
  }

  let row:
    | {
        reset_generation: number | string
        catalog_epoch_id: string
        schema_era: string | null
        reset_reason: string | null
      }
    | undefined
  try {
    const res = await client.query<{
      reset_generation: number | string
      catalog_epoch_id: string
      schema_era: string | null
      reset_reason: string | null
    }>(
      `SELECT reset_generation, catalog_epoch_id::text AS catalog_epoch_id, schema_era, reset_reason
       FROM public.system_runtime_state
       WHERE id = true
       LIMIT 1`
    )
    row = res.rows?.[0]
  } catch (err) {
    throw new Error(
      `RUNTIME_EPOCH_QUERY_FAILED: Failed to query public.system_runtime_state: ${
        err instanceof Error ? err.message : String(err)
      }`
    )
  }

  if (!row) {
    throw new Error(
      'RUNTIME_EPOCH_ROW_MISSING: public.system_runtime_state singleton row (id = true) is missing.'
    )
  }

  const parsedGen = Number(row.reset_generation)
  if (!Number.isFinite(parsedGen) || parsedGen < 1 || !String(row.catalog_epoch_id || '').trim()) {
    throw new Error(
      `RUNTIME_EPOCH_INVALID_STATE: public.system_runtime_state contains invalid generation (${row.reset_generation}) or empty catalog_epoch_id.`
    )
  }

  return {
    exists: true,
    resetGeneration: Math.trunc(parsedGen),
    catalogEpochId: String(row.catalog_epoch_id).trim(),
    schemaEra: row.schema_era ?? null,
    resetReason: row.reset_reason ?? null
  }
}

export function isEpochMismatch(
  recordedGeneration: number | null | undefined,
  recordedEpochId: string | null | undefined,
  liveState: SystemRuntimeEpochState
): boolean {
  if (!liveState.exists) {
    return false
  }
  if (recordedGeneration == null || Number(recordedGeneration) !== liveState.resetGeneration) {
    return true
  }
  const normalizedEpoch = typeof recordedEpochId === 'string' ? recordedEpochId.trim() : ''
  if (!normalizedEpoch || normalizedEpoch !== liveState.catalogEpochId) {
    return true
  }
  return false
}

export function evaluateBatchEpochStaleness(params: {
  liveState: SystemRuntimeEpochState
  session: WprResolutionSessionState | null | undefined
  offers: UnifiedBatchOffer[]
}): EpochValidationReport {
  const { liveState, session, offers } = params
  let sessionStale = false
  let sessionStaleReason: string | null = null

  if (session && !session.isolatedOfflineTestOnly && session.catalogSourceMode !== 'explicit_offline_test') {
    const recordedSchemaEra = (session as any).schemaEra ?? null
    const schemaEraMismatch =
      Boolean(liveState.schemaEra) &&
      Boolean(recordedSchemaEra) &&
      String(recordedSchemaEra) !== String(liveState.schemaEra)
    if (schemaEraMismatch || isEpochMismatch(session.resetGeneration, session.catalogEpochId, liveState)) {
      sessionStale = true
      sessionStaleReason =
        `STALE_SESSION_EPOCH: Local WPR session recorded reset_generation=${session.resetGeneration ?? 'legacy_1'} ` +
        `(epoch=${session.catalogEpochId ?? 'none'}, schema=${recordedSchemaEra ?? 'pre_028'}), ` +
        `but target database is at reset_generation=${liveState.resetGeneration} ` +
        `(epoch=${liveState.catalogEpochId}, schema=${liveState.schemaEra ?? 'unknown'}). Re-export Resolution ZIPs against the current catalog while preserving extracted PDFs and offers.`
    }
  }

  const stalePublishedOfferKeys: string[] = []
  for (const offer of offers) {
    const pubState = offer.publicationState as (OfferBatchPublicationState & {
      resetGeneration?: number | null
      catalogEpochId?: string | null
    }) | null | undefined
    if (pubState && pubState.state === 'published') {
      if (isEpochMismatch(pubState.resetGeneration, pubState.catalogEpochId, liveState)) {
        stalePublishedOfferKeys.push(offer.batchOfferKey)
      }
    }
  }

  return {
    liveState,
    sessionStale,
    sessionStaleReason,
    stalePublishedOfferKeys,
    anyStalePublishedState: stalePublishedOfferKeys.length > 0
  }
}

/**
 * Strips stale `publicationState` entries on offers preserved across a clean-slate DB reset,
 * leaving PDFs, OCR caches, extracted offers, leaflet metadata, and crops untouched.
 */
export function resetStaleOfferPublicationStates(
  offers: UnifiedBatchOffer[],
  liveState: SystemRuntimeEpochState
): { clearedOfferKeys: string[]; updatedOffers: UnifiedBatchOffer[] } {
  const clearedOfferKeys: string[] = []
  const updatedOffers = offers.map((offer) => {
    const pubState = offer.publicationState as (OfferBatchPublicationState & {
      resetGeneration?: number | null
      catalogEpochId?: string | null
    }) | null | undefined
    if (pubState && pubState.state === 'published' && isEpochMismatch(pubState.resetGeneration, pubState.catalogEpochId, liveState)) {
      clearedOfferKeys.push(offer.batchOfferKey)
      return {
        ...offer,
        publicationState: null
      }
    }
    return offer
  })
  return { clearedOfferKeys, updatedOffers }
}
