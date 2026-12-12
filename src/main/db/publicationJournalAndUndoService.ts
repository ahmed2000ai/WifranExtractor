/**
 * Durable Publication Transaction Journal & Atomic Undo Last Publish Service
 * Milestone: WIFRAN-EXTRACTOR-IDENTITY-005J-UAT-FIX-08 (JOURNAL-01..05, REV-01..14, DB-01..03)
 */

import crypto from 'crypto'
import type { DatabaseContext } from './databaseEnvironmentResolver'
import type { SqlQueryable } from './schemaCompatibilityService'
import { normalizeMeasurementUnitCode } from '../../shared/utils/offerCommercialCalculator'
import {
  cleanupExclusiveStorageForUndoneOperation,
  type StorageLifecycleAdapter
} from '../storage/stagedStorageLifecycleService'

export type PublicationOperationStatus =
  | 'in_progress'
  | 'completed'
  | 'noop'
  | 'failed'
  | 'undo_in_progress'
  | 'undo_blocked'
  | 'undo_cleanup_pending'
  | 'undone'
  | 'undo_failed'

export interface PublicationOperationRecord {
  publishOperationId: string
  idempotencyKey: string
  payloadFingerprint: string
  targetProjectRef: string
  environmentContext: DatabaseContext | 'ISOLATED_TEST'
  batchId: string
  sourceDocumentIds: string[]
  operatorId: string
  status: PublicationOperationStatus
  requestedOffersCount: number
  insertedOffersCount: number
  updatedOffersCount: number
  unchangedNoopCount: number
  skippedDuplicatesCount: number
  conflictsCount: number
  createdProductsCount: number
  reusedProductsCount: number
  storageObjectsUploaded: number
  storageObjectsReused: number
  storageSummary: Record<string, unknown>
  preflightSummary: Record<string, unknown>
  undoEligible: boolean
  undoTargetOperationId?: string | null
  undoneByOperationId?: string | null
  undoRequestedBy?: string | null
  undoReason?: string | null
  undoBlockedReason?: string | null
  errorDiagnostics?: Record<string, unknown> | null
  startedAt: string
  completedAt?: string | null
  undoneAt?: string | null
}

export interface JournalMutationEntry {
  id: string
  publishOperationId: string
  sequenceNo: number
  tableName: string
  recordPk: string
  mutationType: 'insert' | 'update' | 'delete'
  captureSource: 'application_tx' | 'db_trigger'
  preState: Record<string, any> | null
  postState: Record<string, any> | null
  postStateHash: string | null
  reusedExisting: boolean
  metadata: Record<string, any>
  createdAt: string
}

export interface UndoPreviewResult {
  canUndo: boolean
  targetOperation: PublicationOperationRecord | null
  alreadyUndone: boolean
  blockedReasons: string[]
  warnings: string[]
  affectedCounts: {
    offersToDelete: number
    offersToRestore: number
    productsToDelete: number
    productsReusedPreserved: number
    aliasesToDelete: number
    imagesToDelete: number
    exclusiveStorageObjectsToDelete: number
    reusedStorageObjectsPreserved: number
  }
  sampleChanges: Array<{
    tableName: string
    recordPk: string
    action: string
    label: string
  }>
}

export interface UndoExecutionResult {
  success: boolean
  alreadyUndone?: boolean
  status: PublicationOperationStatus | 'not_found'
  targetOperationId: string | null
  undoAuditOperationId: string | null
  blockedReasons: string[]
  revertedMutationsCount: number
  storageCleanup: {
    deletedCount: number
    skippedReferencedCount: number
    failedCount: number
    errors: string[]
  }
  message: string
}

function normalizeJsonValue(val: unknown): unknown {
  if (val === null || val === undefined) return null
  if (val instanceof Date) return val.toISOString()
  if (typeof val === 'number') {
    return Number.isFinite(val) ? Number(val.toFixed(6)) : String(val)
  }
  if (Array.isArray(val)) {
    return val.map(normalizeJsonValue)
  }
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(val as Record<string, unknown>).sort()) {
      out[k] = normalizeJsonValue((val as Record<string, unknown>)[k])
    }
    return out
  }
  return val
}

/**
 * Computes a deterministic hash of a database row state excluding volatile `updated_at`
 * so post-publish external edits can be detected accurately across pg and PGlite drivers.
 */
export function computeRowStateHash(row: Record<string, any> | null | undefined): string | null {
  if (!row) return null
  const cloned: Record<string, any> = {}
  for (const key of Object.keys(row).sort()) {
    if (key === 'updated_at') continue
    let v = row[key]
    // PG numeric strings like "5.9500" or bigint strings normalize cleanly if strictly decimal
    if (typeof v === 'string' && /^-?\d+\.\d+$/.test(v)) {
      v = Number(v)
    }
    cloned[key] = normalizeJsonValue(v)
  }
  return crypto.createHash('sha256').update(JSON.stringify(cloned)).digest('hex')
}

const UNIT_PROJECTION_COLUMNS = new Set(['each_size_unit', 'total_content_unit', 'unit_price_unit'])
const DATE_PROJECTION_COLUMNS = new Set(['offer_start_date', 'offer_end_date', 'valid_from', 'valid_to', 'override_start_date', 'override_end_date'])

function normalizeValueForEraComparison(key: string, val: unknown): unknown {
  if (val === null || val === undefined) return null
  if (UNIT_PROJECTION_COLUMNS.has(key) && typeof val === 'string') {
    return normalizeMeasurementUnitCode(val)
  }
  if (DATE_PROJECTION_COLUMNS.has(key)) {
    if (val instanceof Date) {
      return val.toLocaleDateString('en-CA', { timeZone: 'Asia/Riyadh' })
    }
    const s = String(val).trim()
    if (/^\d{4}-\d{2}-\d{2}T.*Z$/i.test(s)) {
      return new Date(s).toLocaleDateString('en-CA', { timeZone: 'Asia/Riyadh' })
    }
    return s.length >= 10 ? s.slice(0, 10) : s
  }
  if (typeof val === 'string' && /^-?\d+(?:\.\d+)?$/.test(val.trim())) {
    return Number(val.trim())
  }
  return normalizeJsonValue(val)
}

const IGNORED_PRE016_LEGACY_COLS = new Set([
  'updated_at',
  'created_at',
  'image_url',
  'thumbnail_url',
  'image_path',
  'image_bucket',
  'image_source_type',
  'external_image_id',
  'thumbnail_storage_path',
  'display_image_url',
  'display_image_kind',
  'card_image_subject_scope',
  'card_image_upload_state',
  'thumbnail_subject_scope',
  'thumbnail_upload_state',
  'contract_v2',
  'consumer_contract_v2',
  'semantic_checksum',
  'default_image_url',
  'default_pack_size_value',
  'default_pack_size_unit',
  'default_unit_type',
  'title',
  'valid_from',
  'valid_to',
  'leaflet_id',
  'storage_prefix',
  'image_count'
])

const RELOCATED_OFFER_TO_SOURCE_COLS = new Set([
  'supermarket_id',
  'location_scope',
  'city_id',
  'region_id',
  'offer_start_date',
  'offer_end_date',
  'source_document_id',
  'source_pdf_sha256'
])

const NEW_AUTHORITATIVE_FIELDS_BY_TABLE: Record<string, Array<{ col: string; defaultVal: unknown }>> = {
  offers: [
    { col: 'retailer_checkout_multibuy_qty', defaultVal: null },
    { col: 'factory_bonus_paid_qty', defaultVal: null },
    { col: 'factory_bonus_free_qty', defaultVal: null },
    { col: 'original_price_basis', defaultVal: null },
    { col: 'override_start_date', defaultVal: null },
    { col: 'override_end_date', defaultVal: null },
    { col: 'override_location_scope', defaultVal: null },
    { col: 'override_region_id', defaultVal: null },
    { col: 'override_city_id', defaultVal: null },
    { col: 'source_id', defaultVal: null },
    { col: 'brand_id', defaultVal: null }
  ],
  products: [
    { col: 'product_form', defaultVal: null },
    { col: 'fat_content', defaultVal: null },
    { col: 'category_attributes', defaultVal: {} },
    { col: 'approved_primary_image_id', defaultVal: null },
    { col: 'brand_id', defaultVal: null },
    { col: 'canonical_product_key', defaultVal: null }
  ],
  offer_sources: [
    { col: 'leaflet_title', defaultVal: null },
    { col: 'offer_start_date', defaultVal: null },
    { col: 'offer_end_date', defaultVal: null },
    { col: 'location_scope', defaultVal: 'national' },
    { col: 'city_id', defaultVal: null },
    { col: 'region_id', defaultVal: null }
  ]
}

export interface SemanticMutationConflictResult {
  hasConflict: boolean
  conflictingFields: string[]
  comparedFieldCount: number
  recognizedMigrationFields: string[]
}

/**
 * Evaluates genuine semantic integrity across schema eras:
 * - Compares historical recorded fields (including parent-relocated leaflet facts via offer_sources).
 * - Validates that authorized migration repairs form a continuous transformation chain from
 *   the recorded historical state (never letting a repair mask an intervening external edit).
 * - Explicitly detects subsequent modifications to newly introduced Option A+ fields!
 */
export function evaluateSemanticRowIntegrity(params: {
  tableName: string
  recordedPostState: Record<string, any>
  liveRow: Record<string, any>
  liveCols: Set<string>
  parentSourceRow?: Record<string, any> | null
  authorizedRepairs?: Array<{
    sequence_no?: number | null
    pre_state?: Record<string, any> | null
    post_state?: Record<string, any> | null
    repair_reason?: string | null
  }>
}): SemanticMutationConflictResult {
  const { tableName, recordedPostState, liveRow, liveCols, parentSourceRow, authorizedRepairs = [] } = params
  const conflictingFields: string[] = []
  const recognizedMigrationFields = new Set<string>()
  let comparedFieldCount = 0

  // Build strict sequential repair transformation chain starting from recordedPostState + Option A+ defaults
  const defaultBaselineByCol = new Map<string, unknown>()
  for (const spec of NEW_AUTHORITATIVE_FIELDS_BY_TABLE[tableName] || []) {
    defaultBaselineByCol.set(spec.col, spec.defaultVal)
  }

  const orderedRepairs = [...authorizedRepairs].sort(
    (a, b) => Number(a.sequence_no ?? 0) - Number(b.sequence_no ?? 0)
  )
  const chainState = new Map<string, unknown>()
  for (const col of Object.keys(recordedPostState)) {
    chainState.set(col, recordedPostState[col])
  }
  const authorizedTargetByCol = new Map<string, unknown>()
  const brokenChainCols = new Set<string>()

  for (const rep of orderedRepairs) {
    const pre = rep.pre_state || {}
    const post = rep.post_state || {}
    const allRepCols = new Set([...Object.keys(pre), ...Object.keys(post)])
    for (const col of allRepCols) {
      if (col === 'updated_at' || col === 'created_at') continue
      const preNorm = JSON.stringify(normalizeValueForEraComparison(col, pre[col] ?? null))
      const postNorm = JSON.stringify(normalizeValueForEraComparison(col, post[col] ?? null))
      const changed =
        preNorm !== postNorm ||
        (Object.prototype.hasOwnProperty.call(post, col) &&
          !Object.prototype.hasOwnProperty.call(pre, col) &&
          post[col] != null)
      if (!changed) continue

      const expectedPriorRaw = chainState.has(col)
        ? chainState.get(col)
        : defaultBaselineByCol.has(col)
          ? defaultBaselineByCol.get(col)
          : undefined
      const priorNorm = JSON.stringify(normalizeValueForEraComparison(col, expectedPriorRaw ?? null))
      const isComparablePrior = expectedPriorRaw !== undefined && priorNorm === preNorm
      if (!isComparablePrior) {
        brokenChainCols.add(col)
        authorizedTargetByCol.delete(col)
      } else {
        chainState.set(col, post[col] ?? null)
        if (!brokenChainCols.has(col)) {
          authorizedTargetByCol.set(col, post[col] ?? null)
          recognizedMigrationFields.add(col)
        }
      }
    }
  }

  // Reconstruct effective semantic live values for relocated parent leaflet fields on offers
  const getEffectiveLiveValue = (col: string): { present: boolean; value: unknown } => {
    if (tableName === 'offers' && RELOCATED_OFFER_TO_SOURCE_COLS.has(col)) {
      if (col === 'supermarket_id') {
        if (parentSourceRow && parentSourceRow.supermarket_id !== undefined) {
          return { present: true, value: liveRow.supermarket_id ?? parentSourceRow.supermarket_id }
        }
        return { present: Object.prototype.hasOwnProperty.call(liveRow, 'supermarket_id'), value: liveRow.supermarket_id }
      }
      if (col === 'source_document_id') {
        if (parentSourceRow) return { present: true, value: parentSourceRow.source_document_id ?? liveRow.source_document_id ?? null }
        return { present: Object.prototype.hasOwnProperty.call(liveRow, col), value: liveRow[col] }
      }
      if (col === 'source_pdf_sha256') {
        if (parentSourceRow) return { present: true, value: parentSourceRow.pdf_sha256 ?? liveRow.source_pdf_sha256 ?? null }
        return { present: Object.prototype.hasOwnProperty.call(liveRow, col), value: liveRow[col] }
      }
      if (col === 'offer_start_date') {
        return {
          present: true,
          value: liveRow.override_start_date ?? parentSourceRow?.offer_start_date ?? liveRow.offer_start_date ?? null
        }
      }
      if (col === 'offer_end_date') {
        return {
          present: true,
          value: liveRow.override_end_date ?? parentSourceRow?.offer_end_date ?? liveRow.offer_end_date ?? null
        }
      }
      if (col === 'location_scope') {
        return {
          present: true,
          value: liveRow.override_location_scope ?? parentSourceRow?.location_scope ?? liveRow.location_scope ?? null
        }
      }
      if (col === 'city_id') {
        const effScope = liveRow.override_location_scope ?? parentSourceRow?.location_scope ?? liveRow.location_scope
        if (effScope === 'national' || effScope === 'region') return { present: true, value: null }
        if (liveRow.override_location_scope === 'city') return { present: true, value: liveRow.override_city_id ?? null }
        return { present: true, value: parentSourceRow?.city_id ?? liveRow.city_id ?? null }
      }
      if (col === 'region_id') {
        const effScope = liveRow.override_location_scope ?? parentSourceRow?.location_scope ?? liveRow.location_scope
        if (effScope === 'national') return { present: true, value: null }
        if (liveRow.override_location_scope === 'region' || liveRow.override_location_scope === 'city') {
          return { present: true, value: liveRow.override_region_id ?? null }
        }
        return { present: true, value: parentSourceRow?.region_id ?? liveRow.region_id ?? null }
      }
    }
    if (Object.prototype.hasOwnProperty.call(liveRow, col)) {
      return { present: true, value: liveRow[col] }
    }
    return { present: false, value: null }
  }

  for (const brokenCol of brokenChainCols) {
    if (!conflictingFields.includes(brokenCol)) {
      conflictingFields.push(brokenCol)
    }
  }

  // 1. Verify every recorded historical column (including relocated leaflet attributes)
  for (const col of Object.keys(recordedPostState).sort()) {
    if (IGNORED_PRE016_LEGACY_COLS.has(col)) continue
    if (brokenChainCols.has(col)) {
      comparedFieldCount++
      continue
    }
    const liveInfo = getEffectiveLiveValue(col)
    if (!liveInfo.present && !liveCols.has(col)) continue

    comparedFieldCount++
    const expectedRaw = authorizedTargetByCol.has(col) ? authorizedTargetByCol.get(col) : recordedPostState[col]
    const expectedNorm = JSON.stringify(normalizeValueForEraComparison(col, expectedRaw))
    const actualNorm = JSON.stringify(normalizeValueForEraComparison(col, liveInfo.value))
    if (expectedNorm !== actualNorm) {
      conflictingFields.push(col)
    }
  }

  // 2. Explicitly detect subsequent edits to newly introduced Option A+ fields absent from recordedPostState!
  const newFieldSpecs = NEW_AUTHORITATIVE_FIELDS_BY_TABLE[tableName] || []
  for (const spec of newFieldSpecs) {
    if (Object.prototype.hasOwnProperty.call(recordedPostState, spec.col)) continue
    if (!liveCols.has(spec.col) || !Object.prototype.hasOwnProperty.call(liveRow, spec.col)) continue
    if (brokenChainCols.has(spec.col)) {
      comparedFieldCount++
      continue
    }

    comparedFieldCount++
    const expectedRaw = authorizedTargetByCol.has(spec.col) ? authorizedTargetByCol.get(spec.col) : spec.defaultVal
    const expectedNorm = JSON.stringify(normalizeValueForEraComparison(spec.col, expectedRaw))
    const actualNorm = JSON.stringify(normalizeValueForEraComparison(spec.col, liveRow[spec.col]))
    if (expectedNorm !== actualNorm) {
      conflictingFields.push(spec.col)
    }
  }

  return {
    hasConflict: conflictingFields.length > 0,
    conflictingFields,
    comparedFieldCount,
    recognizedMigrationFields: Array.from(recognizedMigrationFields)
  }
}

export function computeProjectedRowHashes(
  recordedState: Record<string, any>,
  liveRow: Record<string, any>,
  liveColumns: Set<string>
): { recordedHash: string; liveHash: string; comparedColumnCount: number } {
  const sharedCols = Object.keys(recordedState)
    .filter((k) => k !== 'updated_at' && Object.prototype.hasOwnProperty.call(liveRow, k) && liveColumns.has(k))
    .sort()

  const projectedRecorded: Record<string, any> = {}
  const projectedLive: Record<string, any> = {}
  for (const col of sharedCols) {
    projectedRecorded[col] = normalizeValueForEraComparison(col, recordedState[col])
    projectedLive[col] = normalizeValueForEraComparison(col, liveRow[col])
  }
  return {
    recordedHash: crypto.createHash('sha256').update(JSON.stringify(projectedRecorded)).digest('hex'),
    liveHash: crypto.createHash('sha256').update(JSON.stringify(projectedLive)).digest('hex'),
    comparedColumnCount: sharedCols.length
  }
}

async function loadTableColumnsMap(
  client: SqlQueryable,
  tableNames: string[]
): Promise<Map<string, Set<string>>> {
  const res = await client.query<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = ANY($1::text[])`,
    [tableNames]
  )
  const map = new Map<string, Set<string>>()
  for (const row of res.rows) {
    const s = map.get(row.table_name) || new Set<string>()
    s.add(row.column_name)
    map.set(row.table_name, s)
  }
  return map
}

export function computePublishPayloadFingerprint(payload: unknown): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(normalizeJsonValue(payload)))
    .digest('hex')
}

export function computeDefaultPublishIdempotencyKey(params: {
  context: DatabaseContext | string
  batchId: string
  payloadFingerprint: string
}): string {
  return crypto
    .createHash('sha256')
    .update(`${params.context}|${params.batchId}|${params.payloadFingerprint}`)
    .digest('hex')
}

function mapOperationRow(row: Record<string, any>): PublicationOperationRecord {
  return {
    publishOperationId: String(row.publish_operation_id),
    idempotencyKey: String(row.idempotency_key),
    payloadFingerprint: String(row.payload_fingerprint),
    targetProjectRef: String(row.target_project_ref),
    environmentContext: row.environment_context,
    batchId: String(row.batch_id),
    sourceDocumentIds: Array.isArray(row.source_document_ids) ? row.source_document_ids : [],
    operatorId: String(row.operator_id),
    status: row.status,
    requestedOffersCount: Number(row.requested_offers_count || 0),
    insertedOffersCount: Number(row.inserted_offers_count || 0),
    updatedOffersCount: Number(row.updated_offers_count || 0),
    unchangedNoopCount: Number(row.unchanged_noop_count || 0),
    skippedDuplicatesCount: Number(row.skipped_duplicates_count || 0),
    conflictsCount: Number(row.conflicts_count || 0),
    createdProductsCount: Number(row.created_products_count || 0),
    reusedProductsCount: Number(row.reused_products_count || 0),
    storageObjectsUploaded: Number(row.storage_objects_uploaded || 0),
    storageObjectsReused: Number(row.storage_objects_reused || 0),
    storageSummary: row.storage_summary || {},
    preflightSummary: row.preflight_summary || {},
    undoEligible: Boolean(row.undo_eligible),
    undoTargetOperationId: row.undo_target_operation_id || null,
    undoneByOperationId: row.undone_by_operation_id || null,
    undoRequestedBy: row.undo_requested_by || null,
    undoReason: row.undo_reason || null,
    undoBlockedReason: row.undo_blocked_reason || null,
    errorDiagnostics: row.error_diagnostics || null,
    startedAt: row.started_at instanceof Date ? row.started_at.toISOString() : String(row.started_at),
    completedAt: row.completed_at
      ? row.completed_at instanceof Date
        ? row.completed_at.toISOString()
        : String(row.completed_at)
      : null,
    undoneAt: row.undone_at
      ? row.undone_at instanceof Date
        ? row.undone_at.toISOString()
        : String(row.undone_at)
      : null
  }
}

export async function recordJournalMutation(params: {
  client: SqlQueryable
  publishOperationId: string
  sequenceNo: number
  tableName: string
  recordPk: string | number
  mutationType: 'insert' | 'update' | 'delete'
  preState: Record<string, any> | null
  postState: Record<string, any> | null
  reusedExisting?: boolean
  metadata?: Record<string, any>
}): Promise<number> {
  const seqRes = await params.client.query<{ next_seq: number }>(
    `SELECT GREATEST($2::integer, COALESCE(MAX(sequence_no), 0) + 1)::integer AS next_seq
     FROM public.publication_journal_mutations
     WHERE publish_operation_id = $1`,
    [params.publishOperationId, params.sequenceNo]
  )
  const effectiveSeq = Number(seqRes.rows[0]?.next_seq || params.sequenceNo)
  const postStateHash = computeRowStateHash(params.postState)
  const hasSchemaVerRes = await params.client
    .query<{ has_col: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'publication_journal_mutations' AND column_name = 'journal_schema_version'
       ) AS has_col`
    )
    .catch(() => ({ rows: [{ has_col: false }] }))
  const hasSchemaVersionCol = Boolean(hasSchemaVerRes.rows[0]?.has_col)
  await params.client.query(
    `INSERT INTO public.publication_journal_mutations (
      publish_operation_id,
      sequence_no,
      table_schema,
      table_name,
      record_pk,
      mutation_type,
      capture_source,
      pre_state,
      post_state,
      post_state_hash,
      reused_existing,
      metadata${hasSchemaVersionCol ? ', journal_schema_version' : ''}
    ) VALUES ($1, $2, 'public', $3, $4, $5, 'application_tx', $6::jsonb, $7::jsonb, $8, $9, $10::jsonb${hasSchemaVersionCol ? ", 'wifran.journal/2.0'" : ''})`,
    [
      params.publishOperationId,
      effectiveSeq,
      params.tableName,
      String(params.recordPk),
      params.mutationType,
      params.preState ? JSON.stringify(params.preState) : null,
      params.postState ? JSON.stringify(params.postState) : null,
      postStateHash,
      Boolean(params.reusedExisting),
      JSON.stringify(params.metadata || {})
    ]
  )
  return effectiveSeq + 1
}

export interface BatchJournalMutationEntry {
  tableName: string
  recordPk: string | number
  mutationType: 'insert' | 'update' | 'delete'
  preState: Record<string, any> | null
  postState: Record<string, any> | null
  reusedExisting?: boolean
  metadata?: Record<string, any>
}

export async function recordJournalMutationsBatch(params: {
  client: SqlQueryable
  publishOperationId: string
  sequenceNo: number
  hasSchemaVersionCol?: boolean
  skipSequenceLookup?: boolean
  entries: BatchJournalMutationEntry[]
}): Promise<number> {
  if (!params.entries || params.entries.length === 0) {
    return params.sequenceNo
  }

  let effectiveSeq = params.sequenceNo
  if (!params.skipSequenceLookup) {
    const seqRes = await params.client.query<{ next_seq: number }>(
      `SELECT GREATEST($2::integer, COALESCE(MAX(sequence_no), 0) + 1)::integer AS next_seq
       FROM public.publication_journal_mutations
       WHERE publish_operation_id = $1`,
      [params.publishOperationId, params.sequenceNo]
    )
    effectiveSeq = Number(seqRes.rows[0]?.next_seq || params.sequenceNo)
  }

  let hasSchemaVersionCol = params.hasSchemaVersionCol
  if (typeof hasSchemaVersionCol !== 'boolean') {
    const hasSchemaVerRes = await params.client
      .query<{ has_col: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'publication_journal_mutations' AND column_name = 'journal_schema_version'
         ) AS has_col`
      )
      .catch(() => ({ rows: [{ has_col: false }] }))
    hasSchemaVersionCol = Boolean(hasSchemaVerRes.rows[0]?.has_col)
  }

  const CHUNK_SIZE = 250
  for (let i = 0; i < params.entries.length; i += CHUNK_SIZE) {
    const chunk = params.entries.slice(i, i + CHUNK_SIZE)
    const seqs: number[] = []
    const tables: string[] = []
    const pks: string[] = []
    const mutTypes: string[] = []
    const preStates: Array<string | null> = []
    const postStates: Array<string | null> = []
    const postHashes: Array<string | null> = []
    const reusedFlags: boolean[] = []
    const metadatas: string[] = []

    for (const entry of chunk) {
      seqs.push(effectiveSeq++)
      tables.push(entry.tableName)
      pks.push(String(entry.recordPk))
      mutTypes.push(entry.mutationType)
      preStates.push(entry.preState ? JSON.stringify(entry.preState) : null)
      postStates.push(entry.postState ? JSON.stringify(entry.postState) : null)
      postHashes.push(computeRowStateHash(entry.postState))
      reusedFlags.push(Boolean(entry.reusedExisting))
      metadatas.push(JSON.stringify(entry.metadata || {}))
    }

    await params.client.query(
      `INSERT INTO public.publication_journal_mutations (
        publish_operation_id,
        sequence_no,
        table_schema,
        table_name,
        record_pk,
        mutation_type,
        capture_source,
        pre_state,
        post_state,
        post_state_hash,
        reused_existing,
        metadata${hasSchemaVersionCol ? ', journal_schema_version' : ''}
      )
      SELECT
        $1::uuid,
        u.seq,
        'public',
        u.tbl,
        u.pk,
        u.mtype,
        'application_tx',
        u.pre_st,
        u.post_st,
        u.post_hash,
        u.reused,
        u.meta${hasSchemaVersionCol ? ", 'wifran.journal/2.0'" : ''}
      FROM UNNEST(
        $2::integer[],
        $3::text[],
        $4::text[],
        $5::text[],
        $6::jsonb[],
        $7::jsonb[],
        $8::text[],
        $9::boolean[],
        $10::jsonb[]
      ) AS u(seq, tbl, pk, mtype, pre_st, post_st, post_hash, reused, meta)`,
      [
        params.publishOperationId,
        seqs,
        tables,
        pks,
        mutTypes,
        preStates,
        postStates,
        postHashes,
        reusedFlags,
        metadatas
      ]
    )
  }

  return effectiveSeq
}

export async function listPublicationHistory(params: {
  client: SqlQueryable
  limit?: number
  statusFilter?: string | null
  batchIdFilter?: string | null
}): Promise<PublicationOperationRecord[]> {
  const limit = Math.max(1, Math.min(200, params.limit || 50))
  const clauses: string[] = []
  const values: any[] = []
  let idx = 1

  if (params.statusFilter && params.statusFilter !== 'all') {
    clauses.push(`status = $${idx++}`)
    values.push(params.statusFilter)
  }
  if (params.batchIdFilter && params.batchIdFilter.trim()) {
    clauses.push(`batch_id ILIKE $${idx++}`)
    values.push(`%${params.batchIdFilter.trim()}%`)
  }
  values.push(limit)

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
  const res = await params.client.query<Record<string, any>>(
    `SELECT *
     FROM public.publication_operations
     ${whereSql}
     ORDER BY started_at DESC
     LIMIT $${idx}`,
    values
  )
  return res.rows.map(mapOperationRow)
}

export async function getPublicationOperationDetails(params: {
  client: SqlQueryable
  publishOperationId: string
}): Promise<{
  operation: PublicationOperationRecord | null
  mutations: JournalMutationEntry[]
  duplicateSkips: Array<Record<string, any>>
  storageOperations: Array<Record<string, any>>
}> {
  const opRes = await params.client.query<Record<string, any>>(
    `SELECT * FROM public.publication_operations WHERE publish_operation_id = $1 LIMIT 1`,
    [params.publishOperationId]
  )
  if (opRes.rows.length === 0) {
    return { operation: null, mutations: [], duplicateSkips: [], storageOperations: [] }
  }

  const [mutRes, skipRes, storeRes] = await Promise.all([
    params.client.query<Record<string, any>>(
      `SELECT * FROM public.publication_journal_mutations
       WHERE publish_operation_id = $1
       ORDER BY sequence_no ASC`,
      [params.publishOperationId]
    ),
    params.client.query<Record<string, any>>(
      `SELECT * FROM public.publication_duplicate_skips
       WHERE publish_operation_id = $1
       ORDER BY created_at ASC`,
      [params.publishOperationId]
    ),
    params.client.query<Record<string, any>>(
      `SELECT * FROM public.publication_storage_operations
       WHERE publish_operation_id = $1
       ORDER BY created_at ASC`,
      [params.publishOperationId]
    )
  ])

  return {
    operation: mapOperationRow(opRes.rows[0]),
    mutations: mutRes.rows.map((r) => ({
      id: String(r.id),
      publishOperationId: String(r.publish_operation_id),
      sequenceNo: Number(r.sequence_no),
      tableName: String(r.table_name),
      recordPk: String(r.record_pk),
      mutationType: r.mutation_type,
      captureSource: r.capture_source,
      preState: r.pre_state || null,
      postState: r.post_state || null,
      postStateHash: r.post_state_hash || null,
      reusedExisting: Boolean(r.reused_existing),
      metadata: r.metadata || {},
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at)
    })),
    duplicateSkips: skipRes.rows,
    storageOperations: storeRes.rows
  }
}

async function resolveLatestUndoTarget(
  client: SqlQueryable,
  requestedOperationId?: string | null
): Promise<{
  target: PublicationOperationRecord | null
  alreadyUndone: boolean
  blockedReasons: string[]
}> {
  const blockedReasons: string[] = []

  // Latest real mutating completed op in DB (REV-01, JOURNAL-05: noop ops are never undoable targets)
  const latestRes = await client.query<Record<string, any>>(
    `SELECT *
     FROM public.publication_operations
     WHERE undo_target_operation_id IS NULL
       AND status IN ('completed', 'undo_cleanup_pending', 'undone')
       AND (
         (inserted_offers_count + updated_offers_count + created_products_count) > 0
         OR EXISTS (
           SELECT 1 FROM public.publication_journal_mutations pjm
           WHERE pjm.publish_operation_id = public.publication_operations.publish_operation_id
         )
       )
     ORDER BY completed_at DESC NULLS LAST, started_at DESC
     LIMIT 1`
  )

  if (requestedOperationId) {
    const reqRes = await client.query<Record<string, any>>(
      `SELECT * FROM public.publication_operations WHERE publish_operation_id = $1 LIMIT 1`,
      [requestedOperationId]
    )
    if (reqRes.rows.length === 0) {
      return {
        target: null,
        alreadyUndone: false,
        blockedReasons: [`Publication operation "${requestedOperationId}" was not found.`]
      }
    }
    const reqOp = mapOperationRow(reqRes.rows[0])
    if (reqOp.status === 'undone' || reqOp.status === 'undo_cleanup_pending') {
      return {
        target: reqOp,
        alreadyUndone: true,
        blockedReasons: [`Operation ${reqOp.publishOperationId} was already undone.`]
      }
    }
    if (reqOp.status === 'noop') {
      return {
        target: reqOp,
        alreadyUndone: false,
        blockedReasons: ['Strict no-op publication made zero database changes and cannot be undone.']
      }
    }
    if (!reqOp.undoEligible || reqOp.status !== 'completed') {
      blockedReasons.push(
        `Operation ${reqOp.publishOperationId} is in state "${reqOp.status}" and is not eligible for Undo.`
      )
    }
    const latestActiveRes = await client.query<{ publish_operation_id: string }>(
      `SELECT publish_operation_id
       FROM public.publication_operations
       WHERE undo_target_operation_id IS NULL
         AND status IN ('completed', 'undo_cleanup_pending')
         AND (
           (inserted_offers_count + updated_offers_count + created_products_count) > 0
           OR EXISTS (
             SELECT 1 FROM public.publication_journal_mutations pjm
             WHERE pjm.publish_operation_id = public.publication_operations.publish_operation_id
           )
         )
       ORDER BY completed_at DESC NULLS LAST, started_at DESC
       LIMIT 1`
    )
    if (
      latestActiveRes.rows.length > 0 &&
      String(latestActiveRes.rows[0].publish_operation_id) !== reqOp.publishOperationId
    ) {
      blockedReasons.push(
        `REV-01 strict ordering violation: A newer active operation (${latestActiveRes.rows[0].publish_operation_id}) exists; undo newer active publications first.`
      )
    }
    return { target: reqOp, alreadyUndone: false, blockedReasons }
  }

  // Pick the strict latest completed undo-eligible op
  const eligibleRes = await client.query<Record<string, any>>(
    `SELECT *
     FROM public.publication_operations
     WHERE status = 'completed'
       AND undo_eligible = true
       AND undo_target_operation_id IS NULL
     ORDER BY completed_at DESC NULLS LAST, started_at DESC
     LIMIT 1`
  )

  if (eligibleRes.rows.length === 0) {
    if (latestRes.rows.length > 0 && latestRes.rows[0].status === 'undone') {
      return {
        target: mapOperationRow(latestRes.rows[0]),
        alreadyUndone: true,
        blockedReasons: ['The latest completed publication operation has already been undone.']
      }
    }
    return {
      target: null,
      alreadyUndone: false,
      blockedReasons: ['No undo-eligible completed publication operation exists in this database.']
    }
  }

  const target = mapOperationRow(eligibleRes.rows[0])
  return { target, alreadyUndone: false, blockedReasons }
}

async function checkUndoConflictsAndDependencies(params: {
  client: SqlQueryable
  target: PublicationOperationRecord
  mutations: JournalMutationEntry[]
}): Promise<{ blockedReasons: string[]; warnings: string[] }> {
  const blockedReasons: string[] = []
  const warnings: string[] = []

  const revertingOfferIds = new Set(
    params.mutations.filter((m) => m.tableName === 'offers' && m.mutationType === 'insert').map((m) => m.recordPk)
  )
  const deletingProductIds = new Set(
    params.mutations
      .filter((m) => m.tableName === 'products' && m.mutationType === 'insert' && !m.reusedExisting)
      .map((m) => m.recordPk)
  )
  const revertingAliasIds = new Set(
    params.mutations.filter((m) => m.tableName === 'product_aliases' && m.mutationType === 'insert').map((m) => m.recordPk)
  )
  const revertingProductImageIds = new Set(
    params.mutations.filter((m) => m.tableName === 'product_images' && m.mutationType === 'insert').map((m) => m.recordPk)
  )
  const revertingOfferAssocIds = new Set(
    params.mutations
      .filter((m) => m.tableName === 'offer_product_associations' && m.mutationType === 'insert')
      .map((m) => m.recordPk)
  )
  const revertingBrandAliasIds = new Set(
    params.mutations
      .filter((m) => m.tableName === 'brand_aliases' && m.mutationType === 'insert' && !m.reusedExisting)
      .map((m) => m.recordPk)
  )
  const deletingBrandIds = new Set(
    params.mutations
      .filter((m) => m.tableName === 'brands' && m.mutationType === 'insert' && !m.reusedExisting)
      .map((m) => m.recordPk)
  )

  const tableColsMap = await loadTableColumnsMap(params.client, [
    'offers',
    'products',
    'product_aliases',
    'product_images',
    'offer_display_images',
    'offer_product_associations',
    'offer_sources',
    'brands',
    'brand_aliases'
  ])

  const checkableTables = [
    'offers',
    'products',
    'product_aliases',
    'product_images',
    'offer_display_images',
    'offer_product_associations',
    'offer_sources',
    'brands',
    'brand_aliases'
  ] as const
  const checkableSet = new Set<string>(checkableTables)
  const relevantMutations = params.mutations.filter((m) => checkableSet.has(m.tableName) && !m.reusedExisting)

  // Track latest mutation id per (tableName, recordPk) cleanly in O(N)
  const latestMutIdByKey = new Map<string, string>()
  for (const m of params.mutations) {
    latestMutIdByKey.set(`${m.tableName}:${m.recordPk}`, m.id)
  }

  // Bulk preload existing table flags (single query instead of 3+ per offer)
  const regRes = await params.client.query<{
    repairs: string | null
    saved_offers: string | null
    shopping_list_items: string | null
    issue_reports: string | null
    brand_aliases: string | null
  }>(
    `SELECT to_regclass('public.migration_applied_repairs')::text AS repairs,
            to_regclass('public.saved_offers')::text AS saved_offers,
            to_regclass('public.shopping_list_items')::text AS shopping_list_items,
            to_regclass('public.issue_reports')::text AS issue_reports,
            to_regclass('public.brand_aliases')::text AS brand_aliases`
  )
  const hasRepairsLedger = Boolean(regRes.rows[0]?.repairs)
  const optionalTableReg: Record<string, boolean> = {
    saved_offers: Boolean(regRes.rows[0]?.saved_offers),
    shopping_list_items: Boolean(regRes.rows[0]?.shopping_list_items),
    issue_reports: Boolean(regRes.rows[0]?.issue_reports),
    brand_aliases: Boolean(regRes.rows[0]?.brand_aliases)
  }

  // Bulk preload live rows once per table
  const liveRowsByKey = new Map<string, Record<string, any>>()
  const pksByTable = new Map<string, string[]>()
  for (const m of relevantMutations) {
    let arr = pksByTable.get(m.tableName)
    if (!arr) {
      arr = []
      pksByTable.set(m.tableName, arr)
    }
    arr.push(m.recordPk)
  }
  const sourceIdsNeeded = new Set<string>()
  const repairKeysNeeded = new Set<string>()

  for (const [tbl, rawPks] of pksByTable.entries()) {
    const uniquePks = Array.from(new Set(rawPks))
    if (uniquePks.length === 0) continue
    const liveRes = await params.client.query<Record<string, any>>(
      tbl === 'products'
        ? `SELECT * FROM public.products WHERE id = ANY($1::bigint[])`
        : `SELECT * FROM public.${tbl} WHERE id::text = ANY($1::text[])`,
      [tbl === 'products' ? uniquePks.map((v) => Number(v)) : uniquePks]
    )
    for (const row of liveRes.rows || []) {
      const pkStr = String(row.id)
      liveRowsByKey.set(`${tbl}:${pkStr}`, row)
      if (tbl === 'offers' && row.source_id) {
        sourceIdsNeeded.add(String(row.source_id))
      }
    }
  }
  for (const m of relevantMutations) {
    if ((m.mutationType === 'insert' || m.mutationType === 'update') && m.postState && typeof m.postState === 'object') {
      if (latestMutIdByKey.get(`${m.tableName}:${m.recordPk}`) === m.id) {
        repairKeysNeeded.add(`${m.tableName}:${m.recordPk}`)
      }
    }
  }

  const offerSourcesById = new Map<string, Record<string, any>>()
  if (sourceIdsNeeded.size > 0) {
    const srcRes = await params.client.query<Record<string, any>>(
      `SELECT * FROM public.offer_sources WHERE id::text = ANY($1::text[])`,
      [Array.from(sourceIdsNeeded)]
    )
    for (const row of srcRes.rows || []) {
      offerSourcesById.set(String(row.id), row)
    }
  }

  const repairsByTableAndPk = new Map<string, Array<Record<string, any>>>()
  if (hasRepairsLedger && repairKeysNeeded.size > 0) {
    const repRes = await params.client.query<Record<string, any>>(
      `SELECT table_name, record_pk, pre_state, post_state, repair_reason
       FROM public.migration_applied_repairs
       WHERE reverted_at IS NULL
         AND (table_name || ':' || record_pk) = ANY($1::text[])
       ORDER BY sequence_no ASC`,
      [Array.from(repairKeysNeeded)]
    )
    for (const r of repRes.rows || []) {
      const key = `${r.table_name}:${r.record_pk}`
      let list = repairsByTableAndPk.get(key)
      if (!list) {
        list = []
        repairsByTableAndPk.set(key, list)
      }
      list.push({ pre_state: r.pre_state, post_state: r.post_state, repair_reason: r.repair_reason })
    }
  }

  // Bulk offer dependency checks across all inserted offers
  const insertedOfferPks = Array.from(
    new Set(relevantMutations.filter((m) => m.tableName === 'offers' && m.mutationType === 'insert').map((m) => m.recordPk))
  )
  const savedOfferDepSet = new Set<string>()
  const shoppingListDepSet = new Set<string>()
  const issueReportDepSet = new Set<string>()
  const subsequentOpByOfferPk = new Map<string, string>()

  const checkBulkOfferDepFailClosed = async (
    tbl: 'saved_offers' | 'shopping_list_items' | 'issue_reports',
    targetSet: Set<string>,
    failClosedLabel: string
  ) => {
    if (insertedOfferPks.length === 0 || !optionalTableReg[tbl]) return
    try {
      const res = await params.client.query<{ offer_id: string }>(
        `SELECT DISTINCT offer_id::text AS offer_id FROM public.${tbl} WHERE offer_id::text = ANY($1::text[])`,
        [insertedOfferPks]
      )
      for (const r of res.rows || []) {
        if (r?.offer_id != null) targetSet.add(String(r.offer_id))
      }
    } catch (depErr: any) {
      blockedReasons.push(
        `DEPENDENCY_CHECK_FAILED: Failed verifying references in public.${tbl} for ${failClosedLabel} (${depErr?.message || depErr}). Failing closed.`
      )
    }
  }

  await checkBulkOfferDepFailClosed('saved_offers', savedOfferDepSet, 'inserted offers')
  await checkBulkOfferDepFailClosed('shopping_list_items', shoppingListDepSet, 'inserted offers')
  await checkBulkOfferDepFailClosed('issue_reports', issueReportDepSet, 'inserted offers')

  if (insertedOfferPks.length > 0) {
    const subMutRes = await params.client.query<{ record_pk: string; publish_operation_id: string }>(
      `SELECT DISTINCT ON (pjm.record_pk) pjm.record_pk, pjm.publish_operation_id
       FROM public.publication_journal_mutations pjm
       JOIN public.publication_operations po ON po.publish_operation_id = pjm.publish_operation_id
       WHERE pjm.table_name = 'offers'
         AND pjm.record_pk = ANY($1::text[])
         AND pjm.publish_operation_id <> $2
         AND po.status = 'completed'
         AND po.completed_at > $3::timestamptz
       ORDER BY pjm.record_pk, po.completed_at DESC`,
      [insertedOfferPks, params.target.publishOperationId, params.target.completedAt || params.target.startedAt]
    )
    for (const r of subMutRes.rows || []) {
      subsequentOpByOfferPk.set(String(r.record_pk), String(r.publish_operation_id))
    }
  }

  // Bulk offer_sources external offer check
  const insertedSourcePks = Array.from(
    new Set(relevantMutations.filter((m) => m.tableName === 'offer_sources' && m.mutationType === 'insert').map((m) => m.recordPk))
  )
  const offersBySourcePk = new Map<string, string[]>()
  if (insertedSourcePks.length > 0) {
    const extSrcRes = await params.client.query<{ source_id: string; id: string }>(
      `SELECT source_id::text AS source_id, id::text AS id FROM public.offers WHERE source_id::text = ANY($1::text[])`,
      [insertedSourcePks]
    )
    for (const r of extSrcRes.rows || []) {
      const sKey = String(r.source_id)
      let arr = offersBySourcePk.get(sKey)
      if (!arr) {
        arr = []
        offersBySourcePk.set(sKey, arr)
      }
      arr.push(String(r.id))
    }
  }

  // Bulk created product external dependency checks
  const deletingProdNumPks = Array.from(deletingProductIds).map((v) => Number(v))
  const offerHasProdIdCol = !tableColsMap.get('offers') || tableColsMap.get('offers')!.has('product_id')
  const offersByProdPk = new Map<string, string[]>()
  const aliasesByProdPk = new Map<string, string[]>()
  const imagesByProdPk = new Map<string, string[]>()
  const assocsByProdPk = new Map<string, string[]>()

  if (deletingProdNumPks.length > 0) {
    const collectByProd = (rows: Array<{ product_id: any; id: any }>, dest: Map<string, string[]>) => {
      for (const r of rows) {
        const pKey = String(r.product_id)
        let arr = dest.get(pKey)
        if (!arr) {
          arr = []
          dest.set(pKey, arr)
        }
        arr.push(String(r.id))
      }
    }
    if (offerHasProdIdCol) {
      const extOffRes = await params.client.query<{ product_id: string; id: string }>(
        `SELECT product_id::text AS product_id, id::text AS id FROM public.offers WHERE product_id = ANY($1::bigint[])`,
        [deletingProdNumPks]
      )
      collectByProd(extOffRes.rows || [], offersByProdPk)
    }
    const extAlRes = await params.client.query<{ product_id: string; id: string }>(
      `SELECT product_id::text AS product_id, id::text AS id FROM public.product_aliases WHERE product_id = ANY($1::bigint[])`,
      [deletingProdNumPks]
    )
    collectByProd(extAlRes.rows || [], aliasesByProdPk)

    const extImgRes = await params.client.query<{ product_id: string; id: string }>(
      `SELECT product_id::text AS product_id, id::text AS id FROM public.product_images WHERE product_id = ANY($1::bigint[])`,
      [deletingProdNumPks]
    )
    collectByProd(extImgRes.rows || [], imagesByProdPk)

    if ((tableColsMap.get('offer_product_associations')?.size || 0) > 0) {
      const extAssocRes = await params.client.query<{ product_id: string; id: string }>(
        `SELECT product_id::text AS product_id, id::text AS id FROM public.offer_product_associations WHERE product_id = ANY($1::bigint[])`,
        [deletingProdNumPks]
      )
      collectByProd(extAssocRes.rows || [], assocsByProdPk)
    }
  }

  // Bulk created brand external dependency checks
  const deletingBrandPkList = Array.from(deletingBrandIds)
  const prodIdsByBrandPk = new Map<string, string[]>()
  const offerIdsByBrandPk = new Map<string, string[]>()
  const aliasIdsByBrandPk = new Map<string, string[]>()
  if (deletingBrandPkList.length > 0) {
    const collectByBrand = (rows: Array<{ brand_id: any; id: any }>, dest: Map<string, string[]>) => {
      for (const r of rows) {
        const bKey = String(r.brand_id)
        let arr = dest.get(bKey)
        if (!arr) {
          arr = []
          dest.set(bKey, arr)
        }
        arr.push(String(r.id))
      }
    }
    const extBpRes = await params.client.query<{ brand_id: string; id: string }>(
      `SELECT brand_id::text AS brand_id, id::text AS id FROM public.products WHERE brand_id::text = ANY($1::text[])`,
      [deletingBrandPkList]
    )
    collectByBrand(extBpRes.rows || [], prodIdsByBrandPk)

    const offerColsSet = tableColsMap.get('offers')
    const brandOfferCol = offerColsSet?.has('exception_brand_id')
      ? 'exception_brand_id'
      : !offerColsSet || offerColsSet.has('brand_id')
        ? 'brand_id'
        : null
    if (brandOfferCol) {
      const extBoRes = await params.client.query<{ brand_id: string; id: string }>(
        `SELECT ${brandOfferCol}::text AS brand_id, id::text AS id FROM public.offers WHERE ${brandOfferCol}::text = ANY($1::text[])`,
        [deletingBrandPkList]
      )
      collectByBrand(extBoRes.rows || [], offerIdsByBrandPk)
    }
    if ((tableColsMap.get('brand_aliases')?.size || 0) > 0) {
      const extBaRes = await params.client.query<{ brand_id: string; id: string }>(
        `SELECT brand_id::text AS brand_id, id::text AS id FROM public.brand_aliases WHERE brand_id::text = ANY($1::text[])`,
        [deletingBrandPkList]
      )
      collectByBrand(extBaRes.rows || [], aliasIdsByBrandPk)
    }
  }

  // Verify post-state integrity and external references for every mutated row using preloaded maps
  for (const m of relevantMutations) {
    const liveRow = liveRowsByKey.get(`${m.tableName}:${m.recordPk}`) || null

    if (m.mutationType === 'insert' || m.mutationType === 'update') {
      if (!liveRow) {
        blockedReasons.push(
          `CONCURRENT_MODIFICATION: ${m.tableName}(${m.recordPk}) was externally deleted after publish ${params.target.publishOperationId}.`
        )
        continue
      }
      if (latestMutIdByKey.get(`${m.tableName}:${m.recordPk}`) === m.id) {
        const liveCols = tableColsMap.get(m.tableName) || new Set<string>(Object.keys(liveRow))

        if (m.postState && typeof m.postState === 'object') {
          const parentSourceRow =
            m.tableName === 'offers' && liveRow.source_id
              ? offerSourcesById.get(String(liveRow.source_id)) || null
              : null
          const authorizedRepairs = repairsByTableAndPk.get(`${m.tableName}:${m.recordPk}`) || []

          const sem = evaluateSemanticRowIntegrity({
            tableName: m.tableName,
            recordedPostState: m.postState,
            liveRow,
            liveCols,
            parentSourceRow,
            authorizedRepairs
          })
          if (sem.hasConflict) {
            blockedReasons.push(
              `CONCURRENT_POST_PUBLISH_EDIT: ${m.tableName}(${m.recordPk}) was modified outside publish operation ${params.target.publishOperationId} on field(s): ${sem.conflictingFields.join(', ')}.`
            )
          }
        } else if (m.postStateHash) {
          if (computeRowStateHash(liveRow) !== m.postStateHash) {
            blockedReasons.push(
              `CONCURRENT_POST_PUBLISH_EDIT: ${m.tableName}(${m.recordPk}) has been modified outside publish operation ${params.target.publishOperationId}.`
            )
          }
        }
      }
    }

    if (m.tableName === 'offers' && m.mutationType === 'insert') {
      if (savedOfferDepSet.has(m.recordPk)) {
        blockedReasons.push(`EXTERNAL_DEPENDENCY: Offer ${m.recordPk} is saved/bookmarked by users in saved_offers.`)
      }
      if (shoppingListDepSet.has(m.recordPk)) {
        blockedReasons.push(`EXTERNAL_DEPENDENCY: Offer ${m.recordPk} is referenced by shopping_list_items.`)
      }
      if (issueReportDepSet.has(m.recordPk)) {
        blockedReasons.push(`EXTERNAL_DEPENDENCY: Offer ${m.recordPk} has user issue reports in issue_reports.`)
      }
      const subOpId = subsequentOpByOfferPk.get(m.recordPk)
      if (subOpId) {
        blockedReasons.push(
          `SUBSEQUENT_OPERATION_DEPENDENCY: Offer ${m.recordPk} was subsequently modified by operation ${subOpId}.`
        )
      }
    }

    if (m.tableName === 'offer_sources' && m.mutationType === 'insert') {
      const extIds = offersBySourcePk.get(m.recordPk) || []
      const unownedSrcOfferId = extIds.find((id) => !revertingOfferIds.has(id))
      if (unownedSrcOfferId) {
        warnings.push(`Shared parent offer_sources(${m.recordPk}) remains referenced by unaffected offer ${unownedSrcOfferId} and will be preserved.`)
      }
    }

    if (m.tableName === 'products' && m.mutationType === 'insert' && deletingProductIds.has(m.recordPk)) {
      const prodNum = Number(m.recordPk)
      if (offerHasProdIdCol) {
        const extOfferIds = offersByProdPk.get(m.recordPk) || []
        const unownedOfferId = extOfferIds.find((id) => {
          if (revertingOfferIds.has(id)) return false
          const sameOpOfferUpdatesAfterInsert = params.mutations
            .filter(
              (om) =>
                om.tableName === 'offers' &&
                om.mutationType === 'update' &&
                om.recordPk === id &&
                om.sequenceNo > m.sequenceNo
            )
            .sort((a, b) => a.sequenceNo - b.sequenceNo)
          if (sameOpOfferUpdatesAfterInsert.length === 0) return true
          const earliestAfterInsert = sameOpOfferUpdatesAfterInsert[0]
          const revertedProdId = earliestAfterInsert.preState?.product_id
          return revertedProdId != null && Number(revertedProdId) === prodNum
        })
        if (unownedOfferId) {
          blockedReasons.push(
            `PRODUCT_REFERENCED_EXTERNALLY: Created product ${m.recordPk} is referenced by offer ${unownedOfferId} outside this operation.`
          )
        }
      }

      const unownedAliasId = (aliasesByProdPk.get(m.recordPk) || []).find((id) => !revertingAliasIds.has(id))
      if (unownedAliasId) {
        blockedReasons.push(
          `PRODUCT_ALIAS_REFERENCED_EXTERNALLY: Created product ${m.recordPk} has external alias ${unownedAliasId}.`
        )
      }

      const unownedImageId = (imagesByProdPk.get(m.recordPk) || []).find((id) => !revertingProductImageIds.has(id))
      if (unownedImageId) {
        blockedReasons.push(
          `PRODUCT_IMAGE_DEPENDENCY: Created product ${m.recordPk} has external product_images record ${unownedImageId}.`
        )
      }

      if ((tableColsMap.get('offer_product_associations')?.size || 0) > 0) {
        const unownedAssocId = (assocsByProdPk.get(m.recordPk) || []).find((id) => !revertingOfferAssocIds.has(id))
        if (unownedAssocId) {
          blockedReasons.push(
            `PRODUCT_ASSOCIATION_DEPENDENCY: Created product ${m.recordPk} has external offer_product_associations record ${unownedAssocId}.`
          )
        }
      }
    }

    if (m.tableName === 'brands' && m.mutationType === 'insert' && deletingBrandIds.has(m.recordPk)) {
      const unrelatedBrandProduct = (prodIdsByBrandPk.get(m.recordPk) || []).find((id) => !deletingProductIds.has(id))
      const unrelatedBrandOffer = (offerIdsByBrandPk.get(m.recordPk) || []).find((id) => !revertingOfferIds.has(id))
      const unrelatedBrandAliasId = (aliasIdsByBrandPk.get(m.recordPk) || []).find((id) => !revertingBrandAliasIds.has(id))
      if (unrelatedBrandProduct || unrelatedBrandOffer || unrelatedBrandAliasId) {
        warnings.push(
          `Shared brand(${m.recordPk}) remains referenced by unrelated catalog records and will be preserved.`
        )
      }
    }
  }

  const reusedCount = params.mutations.filter((m) => m.reusedExisting).length
  if (reusedCount > 0) {
    warnings.push(`${reusedCount} reused catalog/storage record(s) will be preserved untouched.`)
  }

  return { blockedReasons, warnings }
}

async function applyMutationReversal(
  client: SqlQueryable,
  m: JournalMutationEntry,
  tableColsMap?: Map<string, Set<string>>
): Promise<void> {
  if (m.reusedExisting) return

  if (m.mutationType === 'insert') {
    if (m.tableName === 'offers') {
      await client.query(`DELETE FROM public.offers WHERE id = $1`, [m.recordPk])
    } else if (m.tableName === 'products') {
      if (!tableColsMap || tableColsMap.get('products')?.has('approved_primary_image_id')) {
        await client.query(`UPDATE public.products SET approved_primary_image_id = NULL WHERE id = $1`, [Number(m.recordPk)])
      }
      await client.query(`DELETE FROM public.products WHERE id = $1`, [Number(m.recordPk)])
    } else if (m.tableName === 'product_aliases') {
      await client.query(`DELETE FROM public.product_aliases WHERE id = $1`, [m.recordPk])
    } else if (m.tableName === 'product_images') {
      if (!tableColsMap || tableColsMap.get('products')?.has('approved_primary_image_id')) {
        await client.query(`UPDATE public.products SET approved_primary_image_id = NULL WHERE approved_primary_image_id = $1`, [m.recordPk])
      }
      const repairsCheck = await client.query<{ reg: string | null }>(
        `SELECT to_regclass('public.migration_applied_repairs')::text AS reg`
      )
      if (repairsCheck.rows[0]?.reg) {
        await client.query(
          `UPDATE public.migration_applied_repairs SET reverted_at = now()
           WHERE table_name = 'products'
             AND repair_reason = 'backfill_unambiguous_approved_primary_image_id'
             AND post_state->>'approved_primary_image_id' = $1
             AND reverted_at IS NULL`,
          [m.recordPk]
        )
      }
      await client.query(`DELETE FROM public.product_images WHERE id = $1`, [m.recordPk])
    } else if (m.tableName === 'offer_display_images') {
      await client.query(`DELETE FROM public.offer_display_images WHERE id = $1`, [m.recordPk])
    } else if (m.tableName === 'offer_product_associations') {
      await client.query(`DELETE FROM public.offer_product_associations WHERE id = $1`, [m.recordPk])
    } else if (m.tableName === 'offer_status_history') {
      await client.query(`DELETE FROM public.offer_status_history WHERE id = $1`, [m.recordPk])
    } else if (m.tableName === 'offer_revision_snapshots') {
      await client.query(`DELETE FROM public.offer_revision_snapshots WHERE id = $1`, [m.recordPk])
    } else if (m.tableName === 'offer_sources') {
      const refOffers = await client.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM public.offers WHERE source_id = $1`,
        [m.recordPk]
      )
      if (parseInt(refOffers.rows[0]?.c || '0', 10) === 0) {
        await client.query(`DELETE FROM public.offer_sources WHERE id = $1`, [m.recordPk])
      }
    } else if (m.tableName === 'supermarkets') {
      const offerCols = tableColsMap?.get('offers') || new Set<string>()
      const refOffers = offerCols.has('supermarket_id')
        ? await client.query<{ c: string }>(
            `SELECT count(*)::text AS c FROM public.offers WHERE supermarket_id = $1`,
            [m.recordPk]
          )
        : await client.query<{ c: string }>(
            `SELECT count(*)::text AS c
             FROM public.offers o
             JOIN public.offer_sources os ON os.id = o.source_id
             WHERE os.supermarket_id = $1`,
            [m.recordPk]
          )
      if (parseInt(refOffers.rows[0]?.c || '0', 10) === 0) {
        // Clean up any migration-backfilled parent offer_sources rows for this supermarket that now have zero child offers
        const repairsCheck = await client.query<{ reg: string | null }>(
          `SELECT to_regclass('public.migration_applied_repairs')::text AS reg`
        )
        const srcRes = await client.query<{ id: string }>(
          `SELECT os.id::text AS id
           FROM public.offer_sources os
           WHERE os.supermarket_id = $1
             AND NOT EXISTS (SELECT 1 FROM public.offers o WHERE o.source_id = os.id)`,
          [m.recordPk]
        )
        if (srcRes.rows.length > 0 && repairsCheck.rows[0]?.reg) {
          for (const orphanSrc of srcRes.rows) {
            const repSrcRes = await client.query<{ id: string }>(
              `SELECT id::text FROM public.migration_applied_repairs
               WHERE table_name = 'offer_sources' AND action_type = 'insert' AND record_pk = $1 AND reverted_at IS NULL
               LIMIT 1`,
              [orphanSrc.id]
            )
            if (repSrcRes.rows.length > 0) {
              await client.query(`DELETE FROM public.offer_sources WHERE id = $1`, [orphanSrc.id])
              await client.query(
                `UPDATE public.migration_applied_repairs SET reverted_at = now() WHERE record_pk = $1 AND table_name = 'offer_sources'`,
                [orphanSrc.id]
              )
            }
          }
        }
      }
      const refSources = await client.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM public.offer_sources WHERE supermarket_id = $1`,
        [m.recordPk]
      )
      if (
        parseInt(refOffers.rows[0]?.c || '0', 10) === 0 &&
        parseInt(refSources.rows[0]?.c || '0', 10) === 0
      ) {
        await client.query(`DELETE FROM public.supermarkets WHERE id = $1`, [m.recordPk])
      }
    } else if (m.tableName === 'brand_aliases') {
      await client.query(`DELETE FROM public.brand_aliases WHERE id = $1`, [m.recordPk])
    } else if (m.tableName === 'brands') {
      const refProdRes = await client.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM public.products WHERE brand_id = $1`,
        [m.recordPk]
      )
      const offerColsSet = tableColsMap?.get('offers')
      const brandOfferCol = offerColsSet?.has('exception_brand_id')
        ? 'exception_brand_id'
        : !offerColsSet || offerColsSet.has('brand_id')
        ? 'brand_id'
        : null
      let refOfferCount = 0
      if (brandOfferCol) {
        const refOfferRes = await client.query<{ c: string }>(
          `SELECT count(*)::text AS c FROM public.offers WHERE ${brandOfferCol} = $1`,
          [m.recordPk]
        )
        refOfferCount = parseInt(refOfferRes.rows[0]?.c || '0', 10)
      }
      let refAliasCount = 0
      const brandAliasCols = tableColsMap?.get('brand_aliases')
      const hasBrandAliasesTbl = !brandAliasCols || brandAliasCols.size > 0
      if (hasBrandAliasesTbl) {
        const regCheck = await client.query<{ reg: string | null }>(
          `SELECT to_regclass('public.brand_aliases')::text AS reg`
        )
        if (regCheck.rows[0]?.reg) {
          const refAliasRes = await client.query<{ c: string }>(
            `SELECT count(*)::text AS c FROM public.brand_aliases WHERE brand_id = $1`,
            [m.recordPk]
          )
          refAliasCount = parseInt(refAliasRes.rows[0]?.c || '0', 10)
        }
      }
      if (
        parseInt(refProdRes.rows[0]?.c || '0', 10) === 0 &&
        refOfferCount === 0 &&
        refAliasCount === 0
      ) {
        await client.query(`DELETE FROM public.brands WHERE id = $1`, [m.recordPk])
      }
    }
    return
  }

  if (m.mutationType === 'update' && m.preState) {
    const pre = m.preState
    const liveCols = tableColsMap?.get(m.tableName) || new Set<string>(Object.keys(pre))
    const IMMUTABLE_COLS = new Set(['id', 'created_at'])
    const restorableTables = new Set(['offers', 'products', 'product_images', 'offer_display_images', 'offer_sources'])
    if (!restorableTables.has(m.tableName)) return

    if (m.tableName === 'offer_sources') {
      const childOffers = await client.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM public.offers WHERE source_id = $1`,
        [m.recordPk]
      )
      if (parseInt(childOffers.rows[0]?.c || '0', 10) > 0) {
        throw new Error(
          `SEMANTIC_REVERSAL_IMPOSSIBLE: Shared offer_sources(${m.recordPk}) is still referenced by ${childOffers.rows[0].c} active offer(s).`
        )
      }
    }

    const workingPre: Record<string, any> = { ...pre }
    if (m.tableName === 'offers' && !liveCols.has('supermarket_id')) {
      // Semantic restoration of relocated leaflet columns after Phase 4 retirement (019)
      const liveOfferRes = await client.query<Record<string, any>>(
        `SELECT o.source_id, os.supermarket_id AS p_sm_id, os.source_document_id AS p_doc_id, os.pdf_sha256 AS p_sha,
                os.offer_start_date AS p_start, os.offer_end_date AS p_end, os.location_scope AS p_scope,
                os.city_id AS p_city, os.region_id AS p_region
         FROM public.offers o
         LEFT JOIN public.offer_sources os ON os.id = o.source_id
         WHERE o.id = $1
         LIMIT 1`,
        [m.recordPk]
      )
      const liveParent = liveOfferRes.rows[0] || null
      if (liveParent && liveParent.source_id) {
        const preSm = workingPre.supermarket_id ?? null
        const preDoc = workingPre.source_document_id ?? null
        const preSha = workingPre.source_pdf_sha256 ?? null
        if (
          (preSm && liveParent.p_sm_id && String(preSm) !== String(liveParent.p_sm_id)) ||
          (preDoc && liveParent.p_doc_id && String(preDoc) !== String(liveParent.p_doc_id)) ||
          (preSha && liveParent.p_sha && String(preSha) !== String(liveParent.p_sha))
        ) {
          throw new Error(
            `SEMANTIC_REVERSAL_IMPOSSIBLE: Historical offer(${m.recordPk}) pre_state identity disagrees with parent offer_sources(${liveParent.source_id}).`
          )
        }
        const normDateStr = (v: any) => normalizeValueForEraComparison('offer_start_date', v)
        if (Object.prototype.hasOwnProperty.call(workingPre, 'offer_start_date') && !Object.prototype.hasOwnProperty.call(workingPre, 'override_start_date') && liveCols.has('override_start_date')) {
          workingPre.override_start_date =
            normDateStr(workingPre.offer_start_date) === normDateStr(liveParent.p_start)
              ? null
              : workingPre.offer_start_date
        }
        if (Object.prototype.hasOwnProperty.call(workingPre, 'offer_end_date') && !Object.prototype.hasOwnProperty.call(workingPre, 'override_end_date') && liveCols.has('override_end_date')) {
          workingPre.override_end_date =
            normDateStr(workingPre.offer_end_date) === normDateStr(liveParent.p_end)
              ? null
              : workingPre.offer_end_date
        }
        if (Object.prototype.hasOwnProperty.call(workingPre, 'location_scope') && !Object.prototype.hasOwnProperty.call(workingPre, 'override_location_scope') && liveCols.has('override_location_scope')) {
          const preScope = workingPre.location_scope ?? 'national'
          const preCity = preScope === 'city' ? (workingPre.city_id ?? null) : null
          const preRegion = preScope === 'national' ? null : (workingPre.region_id ?? null)
          const sameGeo =
            preScope === (liveParent.p_scope ?? 'national') &&
            (preCity ?? null) === (liveParent.p_city ?? null) &&
            (preRegion ?? null) === (liveParent.p_region ?? null)
          workingPre.override_location_scope = sameGeo ? null : preScope
          if (liveCols.has('override_city_id')) workingPre.override_city_id = sameGeo ? null : preCity
          if (liveCols.has('override_region_id')) workingPre.override_region_id = sameGeo ? null : preRegion
        }
      }
    }

    const post = m.postState || null
    const colsToRestore = Object.keys(workingPre)
      .filter((col) => {
        if (IMMUTABLE_COLS.has(col) || !liveCols.has(col) || !/^[a-z_][a-z0-9_]*$/.test(col)) return false
        if (!post || col === 'last_publish_operation_id' || col === 'updated_at') return true
        if (!Object.prototype.hasOwnProperty.call(post, col)) return true
        const preNorm = JSON.stringify(normalizeValueForEraComparison(col, workingPre[col] ?? null))
        const postNorm = JSON.stringify(normalizeValueForEraComparison(col, post[col] ?? null))
        return preNorm !== postNorm
      })
      .sort()
    if (colsToRestore.length === 0) return

    const pkVal = m.tableName === 'products' ? Number(m.recordPk) : m.recordPk
    const paramsArr: any[] = [pkVal]
    const setClauses: string[] = []
    for (const col of colsToRestore) {
      let val = workingPre[col]
      if (col === 'known_options' && val != null && typeof val !== 'string') {
        val = JSON.stringify(val)
      } else if (UNIT_PROJECTION_COLUMNS.has(col) && typeof val === 'string') {
        val = normalizeMeasurementUnitCode(val)
      } else if (DATE_PROJECTION_COLUMNS.has(col) && val != null) {
        val = normalizeValueForEraComparison(col, val)
      }
      paramsArr.push(val ?? null)
      const idx = paramsArr.length
      if (col === 'known_options' || col === 'category_attributes') {
        setClauses.push(`${col} = $${idx}::jsonb`)
      } else if (col === 'updated_at') {
        setClauses.push(`${col} = COALESCE($${idx}::timestamptz, now())`)
      } else {
        setClauses.push(`${col} = $${idx}`)
      }
    }
    await client.query(
      `UPDATE public.${m.tableName} SET ${setClauses.join(', ')} WHERE id = $1`,
      paramsArr
    )
    return
  }

  if (m.mutationType === 'delete' && m.preState && m.tableName === 'offer_product_associations') {
    const pre = m.preState
    const liveCols = tableColsMap?.get('offer_product_associations') || new Set<string>(Object.keys(pre))
    const cols = Object.keys(pre).filter((c) => liveCols.has(c))
    if (cols.length > 0) {
      const vals = cols.map((c) => pre[c])
      const placeholders = cols.map((_, idx) => `$${idx + 1}`).join(', ')
      await client.query(
        `INSERT INTO public.offer_product_associations (${cols.join(', ')}) VALUES (${placeholders}) ON CONFLICT (id) DO NOTHING`,
        vals
      )
    }
  }
}

export async function previewUndoLastPublish(params: {
  client: SqlQueryable
  publishOperationId?: string | null
}): Promise<UndoPreviewResult> {
  const { target, alreadyUndone, blockedReasons } = await resolveLatestUndoTarget(
    params.client,
    params.publishOperationId
  )
  if (!target) {
    return {
      canUndo: false,
      targetOperation: null,
      alreadyUndone,
      blockedReasons,
      warnings: [],
      affectedCounts: {
        offersToDelete: 0,
        offersToRestore: 0,
        productsToDelete: 0,
        productsReusedPreserved: 0,
        aliasesToDelete: 0,
        imagesToDelete: 0,
        exclusiveStorageObjectsToDelete: 0,
        reusedStorageObjectsPreserved: 0
      },
      sampleChanges: []
    }
  }

  const details = await getPublicationOperationDetails({
    client: params.client,
    publishOperationId: target.publishOperationId
  })

  const depCheck =
    blockedReasons.length === 0
      ? await checkUndoConflictsAndDependencies({
          client: params.client,
          target,
          mutations: details.mutations
        })
      : { blockedReasons: [], warnings: [] }

  const allBlocked = [...blockedReasons, ...depCheck.blockedReasons]

  const exclusiveStorageObjectsToDelete = details.storageOperations.filter(
    (s) => s.ownership_mode === 'exclusive_created' && s.storage_state === 'committed'
  ).length
  const reusedStorageObjectsPreserved = details.storageOperations.filter(
    (s) => s.ownership_mode === 'reused_existing'
  ).length

  const offersToDelete = details.mutations.filter(
    (m) => m.tableName === 'offers' && m.mutationType === 'insert'
  ).length
  const offersToRestore = details.mutations.filter(
    (m) => m.tableName === 'offers' && m.mutationType === 'update'
  ).length
  const productsToDelete = details.mutations.filter(
    (m) => m.tableName === 'products' && m.mutationType === 'insert' && !m.reusedExisting
  ).length
  const productsReusedPreserved =
    details.mutations.filter((m) => m.tableName === 'products' && m.reusedExisting).length +
    target.reusedProductsCount
  const aliasesToDelete = details.mutations.filter(
    (m) => m.tableName === 'product_aliases' && m.mutationType === 'insert'
  ).length
  const imagesToDelete = details.mutations.filter(
    (m) =>
      (m.tableName === 'product_images' || m.tableName === 'offer_display_images') &&
      m.mutationType === 'insert'
  ).length

  const sampleChanges = details.mutations
    .filter((m) => !m.reusedExisting && ['offers', 'products', 'product_aliases', 'product_images', 'offer_display_images'].includes(m.tableName))
    .slice(0, 25)
    .map((m) => ({
      tableName: m.tableName,
      recordPk: m.recordPk,
      action: m.mutationType === 'insert' ? 'delete_inserted_row' : 'restore_pre_state',
      label:
        m.postState?.title_en ||
        m.postState?.name_en ||
        m.postState?.alias_text ||
        m.postState?.source_offer_id ||
        m.recordPk
    }))

  return {
    canUndo: allBlocked.length === 0 && !alreadyUndone,
    targetOperation: target,
    alreadyUndone,
    blockedReasons: allBlocked,
    warnings: depCheck.warnings,
    affectedCounts: {
      offersToDelete,
      offersToRestore,
      productsToDelete,
      productsReusedPreserved,
      aliasesToDelete,
      imagesToDelete,
      exclusiveStorageObjectsToDelete,
      reusedStorageObjectsPreserved
    },
    sampleChanges
  }
}

export async function undoLastPublish(params: {
  client: SqlQueryable
  operatorId: string
  reason: string
  publishOperationId?: string | null
  storageAdapter?: StorageLifecycleAdapter | null
}): Promise<UndoExecutionResult> {
  const operatorId = (params.operatorId || '').trim() || 'operator'
  const reason = (params.reason || '').trim()
  if (!reason) {
    return {
      success: false,
      status: 'undo_blocked',
      targetOperationId: params.publishOperationId || null,
      undoAuditOperationId: null,
      blockedReasons: ['UNDO_REASON_REQUIRED: Operator must provide a clear reason to undo a publication.'],
      revertedMutationsCount: 0,
      storageCleanup: { deletedCount: 0, skippedReferencedCount: 0, failedCount: 0, errors: [] },
      message: 'Undo blocked: reason is required.'
    }
  }

  let targetOpIdForLock: string | null = params.publishOperationId || null
  let undoAuditId: string | null = null
  let revertedCount = 0

  await params.client.query('BEGIN')
  try {
    // Global undo & publication mutex lock (REV-11)
    await params.client.query(`SELECT pg_advisory_xact_lock(hashtext('wifran:publication_global_mutex'))`)
    await params.client.query(`SET LOCAL wifran.suppress_journal_trigger = 'true'`)

    const { target, alreadyUndone, blockedReasons } = await resolveLatestUndoTarget(
      params.client,
      params.publishOperationId
    )
    if (!target) {
      await params.client.query('ROLLBACK')
      return {
        success: false,
        alreadyUndone,
        status: 'not_found',
        targetOperationId: null,
        undoAuditOperationId: null,
        blockedReasons,
        revertedMutationsCount: 0,
        storageCleanup: { deletedCount: 0, skippedReferencedCount: 0, failedCount: 0, errors: [] },
        message: blockedReasons[0] || 'No undo-eligible publication operation found.'
      }
    }

    targetOpIdForLock = target.publishOperationId
    if (alreadyUndone) {
      await params.client.query('ROLLBACK')
      return {
        success: true,
        alreadyUndone: true,
        status: target.status,
        targetOperationId: target.publishOperationId,
        undoAuditOperationId: target.undoneByOperationId || null,
        blockedReasons: [],
        revertedMutationsCount: 0,
        storageCleanup: { deletedCount: 0, skippedReferencedCount: 0, failedCount: 0, errors: [] },
        message: `Publication ${target.publishOperationId} was already undone cleanly.`
      }
    }

    const details = await getPublicationOperationDetails({
      client: params.client,
      publishOperationId: target.publishOperationId
    })

    const depCheck = await checkUndoConflictsAndDependencies({
      client: params.client,
      target,
      mutations: details.mutations
    })

    const allBlocked = [...blockedReasons, ...depCheck.blockedReasons]
    if (allBlocked.length > 0) {
      await params.client.query(
        `UPDATE public.publication_operations
         SET undo_blocked_reason = $2,
             updated_at = now()
         WHERE publish_operation_id = $1`,
        [target.publishOperationId, allBlocked.join(' | ')]
      )
      await params.client.query('COMMIT')
      return {
        success: false,
        status: 'undo_blocked',
        targetOperationId: target.publishOperationId,
        undoAuditOperationId: null,
        blockedReasons: allBlocked,
        revertedMutationsCount: 0,
        storageCleanup: { deletedCount: 0, skippedReferencedCount: 0, failedCount: 0, errors: [] },
        message: `Undo blocked: ${allBlocked.join(' | ')}`
      }
    }

    await params.client.query(
      `UPDATE public.publication_operations
       SET status = 'undo_in_progress',
           undo_requested_by = $2,
           undo_reason = $3,
           updated_at = now()
       WHERE publish_operation_id = $1`,
      [target.publishOperationId, operatorId, reason]
    )

    // Execute exact reverse sequence order inside the single transaction
    const reversalColsMap = await loadTableColumnsMap(params.client, [
      'offers',
      'products',
      'product_images',
      'offer_display_images',
      'offer_product_associations',
      'offer_sources',
      'brand_aliases'
    ])
    await params.client.query(`SET LOCAL wifran.historical_undo_restore = 'true'`)
    const reverseMutations = [...details.mutations]
      .filter((m) => !m.reusedExisting)
      .sort((a, b) => b.sequenceNo - a.sequenceNo)
    const batchableSimpleInsertTables = new Set([
      'offer_display_images',
      'offer_product_associations',
      'offer_status_history',
      'offer_revision_snapshots',
      'offers',
      'product_aliases',
      'brand_aliases'
    ])
    const UNDO_DELETE_CHUNK = 200
    let idx = 0
    while (idx < reverseMutations.length) {
      const mut = reverseMutations[idx]
      if (mut.mutationType === 'insert' && batchableSimpleInsertTables.has(mut.tableName)) {
        let end = idx + 1
        while (
          end < reverseMutations.length &&
          reverseMutations[end].mutationType === 'insert' &&
          reverseMutations[end].tableName === mut.tableName &&
          end - idx < UNDO_DELETE_CHUNK
        ) {
          end++
        }
        if (end - idx > 1) {
          const pks = reverseMutations.slice(idx, end).map((m) => m.recordPk)
          await params.client.query(`DELETE FROM public.${mut.tableName} WHERE id::text = ANY($1::text[])`, [pks])
          revertedCount += end - idx
          idx = end
          continue
        }
      } else if (mut.mutationType === 'insert' && mut.tableName === 'products') {
        let end = idx + 1
        while (
          end < reverseMutations.length &&
          reverseMutations[end].mutationType === 'insert' &&
          reverseMutations[end].tableName === 'products' &&
          end - idx < UNDO_DELETE_CHUNK
        ) {
          end++
        }
        if (end - idx > 1) {
          const prodNums = reverseMutations.slice(idx, end).map((m) => Number(m.recordPk))
          if (!reversalColsMap || reversalColsMap.get('products')?.has('approved_primary_image_id')) {
            await params.client.query(`UPDATE public.products SET approved_primary_image_id = NULL WHERE id = ANY($1::bigint[])`, [prodNums])
          }
          await params.client.query(`DELETE FROM public.products WHERE id = ANY($1::bigint[])`, [prodNums])
          revertedCount += end - idx
          idx = end
          continue
        }
      } else if (mut.mutationType === 'insert' && mut.tableName === 'brands') {
        let end = idx + 1
        while (
          end < reverseMutations.length &&
          reverseMutations[end].mutationType === 'insert' &&
          reverseMutations[end].tableName === 'brands' &&
          end - idx < UNDO_DELETE_CHUNK
        ) {
          end++
        }
        if (end - idx > 1) {
          const brandPks = reverseMutations.slice(idx, end).map((m) => m.recordPk)
          const referencedBrands = new Set<string>()
          const refProdRes = await params.client.query<{ brand_id: string }>(
            `SELECT DISTINCT brand_id::text AS brand_id FROM public.products WHERE brand_id::text = ANY($1::text[])`,
            [brandPks]
          )
          for (const r of refProdRes.rows || []) referencedBrands.add(String(r.brand_id))
          const offerColsSet = reversalColsMap?.get('offers')
          const brandOfferCol = offerColsSet?.has('exception_brand_id')
            ? 'exception_brand_id'
            : !offerColsSet || offerColsSet.has('brand_id')
              ? 'brand_id'
              : null
          if (brandOfferCol) {
            const refOfferRes = await params.client.query<{ brand_id: string }>(
              `SELECT DISTINCT ${brandOfferCol}::text AS brand_id FROM public.offers WHERE ${brandOfferCol}::text = ANY($1::text[])`,
              [brandPks]
            )
            for (const r of refOfferRes.rows || []) referencedBrands.add(String(r.brand_id))
          }
          const brandAliasCols = reversalColsMap?.get('brand_aliases')
          if (!brandAliasCols || brandAliasCols.size > 0) {
            const regCheck = await params.client.query<{ reg: string | null }>(
              `SELECT to_regclass('public.brand_aliases')::text AS reg`
            )
            if (regCheck.rows[0]?.reg) {
              const refAliasRes = await params.client.query<{ brand_id: string }>(
                `SELECT DISTINCT brand_id::text AS brand_id FROM public.brand_aliases WHERE brand_id::text = ANY($1::text[])`,
                [brandPks]
              )
              for (const r of refAliasRes.rows || []) referencedBrands.add(String(r.brand_id))
            }
          }
          const unrefBrands = brandPks.filter((b) => !referencedBrands.has(b))
          if (unrefBrands.length > 0) {
            await params.client.query(`DELETE FROM public.brands WHERE id::text = ANY($1::text[])`, [unrefBrands])
          }
          revertedCount += end - idx
          idx = end
          continue
        }
      }
      await applyMutationReversal(params.client, mut, reversalColsMap)
      revertedCount++
      idx++
    }
    await params.client.query(`SET LOCAL wifran.historical_undo_restore = 'false'`)

    // Record permanent audit entry for this Undo action itself (REV-14)
    undoAuditId = crypto.randomUUID()
    await params.client.query(
      `INSERT INTO public.publication_operations (
        publish_operation_id,
        idempotency_key,
        payload_fingerprint,
        target_project_ref,
        environment_context,
        batch_id,
        source_document_ids,
        operator_id,
        status,
        requested_offers_count,
        inserted_offers_count,
        updated_offers_count,
        undo_eligible,
        undo_target_operation_id,
        undo_requested_by,
        undo_reason,
        started_at,
        completed_at,
        undone_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, 'undone', $9, 0, 0, false, $10, $8, $11, now(), now(), now())`,
      [
        undoAuditId,
        `undo:${target.publishOperationId}:${undoAuditId}`,
        computePublishPayloadFingerprint({ undoTarget: target.publishOperationId, reason }),
        target.targetProjectRef,
        target.environmentContext,
        target.batchId,
        JSON.stringify(target.sourceDocumentIds),
        operatorId,
        revertedCount,
        target.publishOperationId,
        reason
      ]
    )

    await params.client.query(
      `UPDATE public.publication_operations
       SET status = 'undone',
           undo_eligible = false,
           undo_blocked_reason = NULL,
           undone_by_operation_id = $2,
           undo_requested_by = $3,
           undo_reason = $4,
           undone_at = now(),
           updated_at = now()
       WHERE publish_operation_id = $1`,
      [target.publishOperationId, undoAuditId, operatorId, reason]
    )

    await params.client.query('COMMIT')
  } catch (err: any) {
    await params.client.query('ROLLBACK').catch(() => {})
    if (targetOpIdForLock) {
      await params.client
        .query(
          `UPDATE public.publication_operations
           SET error_diagnostics = COALESCE(error_diagnostics, '{}'::jsonb) || $2::jsonb,
               updated_at = now()
           WHERE publish_operation_id = $1`,
          [
            targetOpIdForLock,
            JSON.stringify({ lastUndoFailure: err?.message || String(err), at: new Date().toISOString() })
          ]
        )
        .catch(() => {})
    }
    throw new Error(`UNDO_LAST_PUBLISH_FAILED: ${err?.message || String(err)}`)
  }

  // Post-DB-commit storage cleanup (STORAGE-03, STORAGE-04, REV-12)
  const storageCleanup = await cleanupExclusiveStorageForUndoneOperation({
    client: params.client,
    publishOperationId: targetOpIdForLock!,
    adapter: params.storageAdapter
  })

  let finalStatus: PublicationOperationStatus = 'undone'
  if (storageCleanup.failedCount > 0) {
    finalStatus = 'undo_cleanup_pending'
    await params.client.query(
      `UPDATE public.publication_operations
       SET status = 'undo_cleanup_pending',
           error_diagnostics = COALESCE(error_diagnostics, '{}'::jsonb) || $2::jsonb,
           updated_at = now()
       WHERE publish_operation_id = $1`,
      [
        targetOpIdForLock,
        JSON.stringify({
          pendingStorageCleanupErrors: storageCleanup.errors,
          updatedAt: new Date().toISOString()
        })
      ]
    )
  }

  return {
    success: true,
    status: finalStatus,
    targetOperationId: targetOpIdForLock,
    undoAuditOperationId: undoAuditId,
    blockedReasons: [],
    revertedMutationsCount: revertedCount,
    storageCleanup,
    message:
      storageCleanup.failedCount > 0
        ? `Database changes reverted (${revertedCount} mutations), but ${storageCleanup.failedCount} storage object(s) remain pending cleanup.`
        : `Successfully undid publication ${targetOpIdForLock} (${revertedCount} mutations reverted, ${storageCleanup.deletedCount} exclusive storage object(s) deleted).`
  }
}

export async function retryUndoStorageCleanup(params: {
  client: SqlQueryable
  publishOperationId: string
  storageAdapter?: StorageLifecycleAdapter | null
}): Promise<{
  success: boolean
  status: PublicationOperationStatus
  storageCleanup: {
    deletedCount: number
    skippedReferencedCount: number
    failedCount: number
    errors: string[]
  }
}> {
  const storageCleanup = await cleanupExclusiveStorageForUndoneOperation({
    client: params.client,
    publishOperationId: params.publishOperationId,
    adapter: params.storageAdapter
  })
  const nextStatus: PublicationOperationStatus =
    storageCleanup.failedCount === 0 ? 'undone' : 'undo_cleanup_pending'
  await params.client.query(
    `UPDATE public.publication_operations
     SET status = $2,
         error_diagnostics = CASE
           WHEN $2 = 'undone' THEN COALESCE(error_diagnostics, '{}'::jsonb) - 'pendingStorageCleanupErrors'
           ELSE COALESCE(error_diagnostics, '{}'::jsonb) || $3::jsonb
         END,
         updated_at = now()
     WHERE publish_operation_id = $1
       AND status IN ('undo_cleanup_pending', 'undone')`,
    [
      params.publishOperationId,
      nextStatus,
      JSON.stringify({ pendingStorageCleanupErrors: storageCleanup.errors })
    ]
  )
  return {
    success: storageCleanup.failedCount === 0,
    status: nextStatus,
    storageCleanup
  }
}
