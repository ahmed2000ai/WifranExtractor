/**
 * Durable Publication Attempt Ledger & Uncertain Outcome Reconciler
 *
 * Tracks pre-dispatch publication attempt identity, exclusive staged storage assets,
 * cleanup obligations, and reconciles uncertain DB outcomes (e.g. lost COMMIT ack,
 * failed ROLLBACK, or app restart mid-publication) using a fresh guarded DB connection.
 */

import fs from 'fs'
import path from 'path'
import type { DatabaseContext } from './databaseEnvironmentResolver'
import type { SqlQueryable } from './schemaCompatibilityService'
import type { StorageLifecycleAdapter } from '../storage/stagedStorageLifecycleService'
import type {
  PublicationTransactionOutcome,
  UnresolvedStorageCleanupObligation
} from '../../shared/types/catalogMatching'

export type AttemptLifecycleStatus =
  | 'tx_dispatched'
  | 'commit_dispatched'
  | 'confirmed_commit'
  | 'confirmed_rollback'
  | 'confirmed_not_started'
  | 'unknown_outcome'

export interface PublicationAttemptRecord {
  publishOperationId: string
  batchId: string
  context: DatabaseContext | 'ISOLATED_TEST'
  idempotencyKey: string
  payloadFingerprint: string
  status: AttemptLifecycleStatus
  stagedExclusiveObjects: Array<{ bucket: string; objectPath: string }>
  cleanupStatus:
    | 'not_needed'
    | 'cleaned'
    | 'partial_failed'
    | 'cleanup_failed'
    | 'preserved_unknown_outcome'
    | 'preserved_committed'
  unresolvedCleanupObligations: UnresolvedStorageCleanupObligation[]
  errorMessage?: string | null
  createdAt: string
  updatedAt: string
  resolvedAt?: string | null
}

export class PublicationExecutionError extends Error {
  public readonly transactionOutcome: PublicationTransactionOutcome
  public readonly cleanupStatus: PublicationAttemptRecord['cleanupStatus']
  public readonly unresolvedCleanupObligations: UnresolvedStorageCleanupObligation[]
  public readonly publishOperationId: string | null
  public readonly idempotencyKey: string | null

  constructor(
    message: string,
    meta: {
      transactionOutcome: PublicationTransactionOutcome
      cleanupStatus: PublicationAttemptRecord['cleanupStatus']
      unresolvedCleanupObligations?: UnresolvedStorageCleanupObligation[]
      publishOperationId?: string | null
      idempotencyKey?: string | null
    }
  ) {
    super(message)
    this.name = 'PublicationExecutionError'
    this.transactionOutcome = meta.transactionOutcome
    this.cleanupStatus = meta.cleanupStatus
    this.unresolvedCleanupObligations = meta.unresolvedCleanupObligations || []
    this.publishOperationId = meta.publishOperationId ?? null
    this.idempotencyKey = meta.idempotencyKey ?? null
  }
}

interface PersistedAttemptLedgerFile {
  schemaVersion: 1
  attempts: Record<string, PublicationAttemptRecord>
}

const MEMORY_ATTEMPT_STORE = new Map<string, PublicationAttemptRecord>()

export function clearInMemoryAttemptLedgerForTests(): void {
  MEMORY_ATTEMPT_STORE.clear()
}

function makeMemoryKey(batchId: string, context: string): string {
  return `${batchId}::${context}`
}

function parseValidatedAttemptLedger(attemptJournalPath: string): PersistedAttemptLedgerFile {
  const raw = fs.readFileSync(attemptJournalPath, 'utf8')
  const parsed = JSON.parse(raw) as Partial<PersistedAttemptLedgerFile>
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    parsed.schemaVersion !== 1 ||
    !parsed.attempts ||
    typeof parsed.attempts !== 'object' ||
    Array.isArray(parsed.attempts)
  ) {
    throw new Error('Attempt journal schema validation failed (expected schemaVersion=1 and attempts map).')
  }
  return parsed as PersistedAttemptLedgerFile
}

export function readAttemptRecord(
  batchId: string,
  context: string,
  attemptJournalPath?: string | null
): PublicationAttemptRecord | null {
  if (attemptJournalPath) {
    if (!fs.existsSync(attemptJournalPath)) return null
    let parsed: PersistedAttemptLedgerFile
    try {
      parsed = parseValidatedAttemptLedger(attemptJournalPath)
    } catch (err: any) {
      throw new PublicationExecutionError(
        `PUBLICATION_ATTEMPT_JOURNAL_CORRUPTED: Persistent attempt journal "${attemptJournalPath}" is corrupted or unreadable (${err?.message || String(err)}). Retry is blocked until resolved.`,
        {
          transactionOutcome: 'unknown_outcome',
          cleanupStatus: 'preserved_unknown_outcome'
        }
      )
    }
    return parsed.attempts[makeMemoryKey(batchId, context)] || null
  }
  return MEMORY_ATTEMPT_STORE.get(makeMemoryKey(batchId, context)) || null
}

export function writeAttemptRecord(
  record: PublicationAttemptRecord,
  attemptJournalPath?: string | null
): void {
  const k = makeMemoryKey(record.batchId, record.context)
  if (!attemptJournalPath) {
    MEMORY_ATTEMPT_STORE.set(k, record)
    return
  }
  const dir = path.dirname(attemptJournalPath)
  fs.mkdirSync(dir, { recursive: true })
  let ledger: PersistedAttemptLedgerFile = { schemaVersion: 1, attempts: {} }
  if (fs.existsSync(attemptJournalPath)) {
    try {
      ledger = parseValidatedAttemptLedger(attemptJournalPath)
    } catch (err: any) {
      throw new PublicationExecutionError(
        `PUBLICATION_ATTEMPT_JOURNAL_CORRUPTED: Refusing to overwrite corrupted/unreadable persistent attempt journal "${attemptJournalPath}" (${err?.message || String(err)}).`,
        {
          transactionOutcome: 'unknown_outcome',
          cleanupStatus: 'preserved_unknown_outcome',
          publishOperationId: record.publishOperationId,
          idempotencyKey: record.idempotencyKey
        }
      )
    }
  }
  ledger.attempts[k] = record
  const tmpPath = `${attemptJournalPath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpPath, JSON.stringify(ledger, null, 2), 'utf8')
  fs.renameSync(tmpPath, attemptJournalPath)
}

export async function deleteExclusiveStagedObjectsStrict(
  adapter: StorageLifecycleAdapter | null | undefined,
  stagedObjects: Array<{ bucket: string; objectPath: string }>
): Promise<{
  cleanupStatus: 'not_needed' | 'cleaned' | 'partial_failed' | 'cleanup_failed'
  deletedCount: number
  obligations: UnresolvedStorageCleanupObligation[]
}> {
  if (stagedObjects.length === 0) {
    return { cleanupStatus: 'not_needed', deletedCount: 0, obligations: [] }
  }
  if (!adapter) {
    const now = new Date().toISOString()
    const grouped = new Map<string, string[]>()
    for (const o of stagedObjects) {
      const arr = grouped.get(o.bucket) || []
      arr.push(o.objectPath)
      grouped.set(o.bucket, arr)
    }
    return {
      cleanupStatus: 'cleanup_failed',
      deletedCount: 0,
      obligations: Array.from(grouped.entries()).map(([bucket, objectPaths]) => ({
        bucket,
        objectPaths,
        error: 'Storage adapter unavailable for rollback cleanup.',
        recordedAt: now
      }))
    }
  }

  const grouped = new Map<string, string[]>()
  for (const item of stagedObjects) {
    const arr = grouped.get(item.bucket) || []
    arr.push(item.objectPath)
    grouped.set(item.bucket, arr)
  }

  let deletedCount = 0
  const obligations: UnresolvedStorageCleanupObligation[] = []
  const now = new Date().toISOString()

  for (const [bucket, paths] of grouped.entries()) {
    try {
      const res = await adapter.deleteObjects(bucket, paths)
      if (res && typeof res === 'object' && res.error) {
        obligations.push({
          bucket,
          objectPaths: paths,
          error: String(res.error),
          recordedAt: now
        })
      } else {
        deletedCount += paths.length
      }
    } catch (err: any) {
      obligations.push({
        bucket,
        objectPaths: paths,
        error: err?.message || String(err),
        recordedAt: now
      })
    }
  }

  const cleanupStatus =
    obligations.length === 0
      ? 'cleaned'
      : deletedCount > 0
        ? 'partial_failed'
        : 'cleanup_failed'

  return { cleanupStatus, deletedCount, obligations }
}

export async function reconcileOperationWithClient(params: {
  client: SqlQueryable
  publishOperationId: string
  idempotencyKey: string
}): Promise<{
  outcome: 'confirmed_commit' | 'confirmed_not_committed' | 'still_in_progress' | 'indeterminate'
  opRow?: Record<string, any> | null
  publishedOfferIds?: string[]
  reason?: string
}> {
  try {
    const journalCheck = await params.client.query<{ reg: string | null }>(
      `SELECT to_regclass('public.publication_operations')::text AS reg`
    )
    if (!journalCheck.rows?.[0]?.reg) {
      return { outcome: 'indeterminate', reason: 'public.publication_operations table unavailable for reconciliation.' }
    }
    const opRes = await params.client.query<Record<string, any>>(
      `SELECT * FROM public.publication_operations
       WHERE publish_operation_id = $1 OR idempotency_key = $2
       ORDER BY started_at DESC LIMIT 1`,
      [params.publishOperationId, params.idempotencyKey]
    )
    const row = opRes.rows?.[0] || null
    if (!row) {
      // Absence of a visible journal row NEVER proves the prior transaction did not or will not commit:
      // the original PostgreSQL session may still be executing (uncommitted/pre-advisory-lock) or
      // its journal insert may not yet be visible. Only explicit terminal evidence ('failed' / 'undone')
      // can establish confirmed_not_committed.
      return {
        outcome: 'indeterminate',
        opRow: null,
        reason:
          'No visible publication_operations row exists for this operation; original transaction may still be active or aborted prior to journal write. Staged assets preserved and retry blocked until definitively resolved.'
      }
    }
    if (row.status === 'completed' || row.status === 'noop') {
      const mutRes = await params.client.query<{ record_pk: string }>(
        `SELECT record_pk FROM public.publication_journal_mutations
         WHERE publish_operation_id = $1 AND table_name = 'offers'`,
        [row.publish_operation_id]
      ).catch(() => ({ rows: [] as Array<{ record_pk: string }> }))
      return {
        outcome: 'confirmed_commit',
        opRow: row,
        publishedOfferIds: (mutRes.rows || []).map((r) => String(r.record_pk))
      }
    }
    if (row.status === 'failed' || row.status === 'undone') {
      return { outcome: 'confirmed_not_committed', opRow: row, reason: `Journal status is ${row.status}.` }
    }
    if (row.status === 'in_progress') {
      return { outcome: 'still_in_progress', opRow: row, reason: `Journal row ${row.publish_operation_id} is still in_progress.` }
    }
    return { outcome: 'indeterminate', opRow: row, reason: `Unrecognized journal status ${String(row.status)}.` }
  } catch (err: any) {
    return { outcome: 'indeterminate', reason: err?.message || String(err) }
  }
}
