/**
 * Staged Content-Addressed Storage Lifecycle Service
 * Milestone: WIFRAN-EXTRACTOR-IDENTITY-005J-UAT-FIX-08 (STORAGE-01..04)
 *
 * Ensures:
 * - Storage client strictly matches the selected DatabaseContext (zero cross-DB storage leakage).
 * - Objects are content-addressed by SHA-256 and reused when identical bytes already exist.
 * - Exclusive newly uploaded objects are tracked in public.publication_storage_operations.
 * - Undo cleanup ONLY deletes exclusive objects no longer referenced by any active DB row.
 */

import fs from 'fs'
import crypto from 'crypto'
import { getGuardedSupabaseClient, type DatabaseContext } from '../db/databaseEnvironmentResolver'
import type { SqlQueryable } from '../db/schemaCompatibilityService'

export interface StorageLifecycleAdapter {
  bucketExists?: (bucket: string) => Promise<boolean>
  getBucketVisibility?: (bucket: string) => Promise<boolean | null>
  objectExists: (bucket: string, objectPath: string) => Promise<boolean>
  downloadObject?: (bucket: string, objectPath: string) => Promise<Buffer>
  uploadObject: (params: {
    bucket: string
    objectPath: string
    buffer: Buffer
    contentType: string
  }) => Promise<{ error?: string | null; alreadyExists?: boolean }>
  deleteObjects: (bucket: string, objectPaths: string[]) => Promise<{ error?: string | null }>
  getPublicUrl: (bucket: string, objectPath: string) => string
}

export interface StagedUploadOutcome {
  bucket: string
  objectPath: string
  contentSha256: string
  publicUrl: string
  ownershipMode: 'exclusive_created' | 'reused_existing'
  storageState: 'staged' | 'committed'
  byteSize?: number
  contentType?: string
}

export function createGuardedStorageAdapter(context: DatabaseContext): StorageLifecycleAdapter {
  const supabase = getGuardedSupabaseClient(context)
  return {
    bucketExists: async (bucket: string) => {
      const { data, error } = await supabase.storage.getBucket(bucket)
      return Boolean(data && !error)
    },
    getBucketVisibility: async (bucket: string) => {
      const { data, error } = await supabase.storage.getBucket(bucket)
      if (error || !data) return null
      return typeof data.public === 'boolean' ? data.public : null
    },
    objectExists: async (bucket: string, objectPath: string) => {
      const clean = objectPath.replace(/^\/+/, '')
      const idx = clean.lastIndexOf('/')
      const folder = idx >= 0 ? clean.slice(0, idx) : ''
      const fileName = idx >= 0 ? clean.slice(idx + 1) : clean
      const { data, error } = await supabase.storage.from(bucket).list(folder, {
        limit: 5,
        search: fileName
      })
      if (error) {
        if (isTransientStorageError(error.message || error)) {
          throw new Error(error.message || 'Transient storage list failure')
        }
        return false
      }
      if (!Array.isArray(data)) return false
      return data.some((entry) => entry.name === fileName)
    },
    downloadObject: async (bucket: string, objectPath: string) => {
      const clean = objectPath.replace(/^\/+/, '')
      const { data, error } = await supabase.storage.from(bucket).download(clean)
      if (error || !data) {
        throw new Error(error?.message || `Failed to download ${bucket}/${clean}`)
      }
      const ab = await data.arrayBuffer()
      return Buffer.from(ab)
    },
    uploadObject: async ({ bucket, objectPath, buffer, contentType }) => {
      const clean = objectPath.replace(/^\/+/, '')
      const { error } = await supabase.storage.from(bucket).upload(clean, buffer, {
        contentType,
        upsert: false
      })
      if (error && /already exists|duplicate|409/i.test(error.message || '')) {
        return { error: null, alreadyExists: true }
      }
      return { error: error ? error.message : null }
    },
    deleteObjects: async (bucket: string, objectPaths: string[]) => {
      if (objectPaths.length === 0) return { error: null }
      const { error } = await supabase.storage.from(bucket).remove(objectPaths)
      return { error: error ? error.message : null }
    },
    getPublicUrl: (bucket: string, objectPath: string) => {
      const clean = objectPath.replace(/^\/+/, '')
      const { data } = supabase.storage.from(bucket).getPublicUrl(clean)
      return data?.publicUrl || `${bucket}/${clean}`
    }
  }
}

const DEFAULT_IN_MEMORY_BUCKET_VISIBILITY: Record<string, boolean> = {
  'offer-images': false,
  tmp: false,
  'product-images': true,
  'offer-display-images': true
}

export function createInMemoryStorageAdapter(
  baseUrl = 'https://isolated-test.storage.local',
  bucketVisibilityOverrides?: Record<string, boolean | null>
): StorageLifecycleAdapter & {
  storedObjects: Map<string, { buffer: Buffer; contentType: string }>
} {
  const storedObjects = new Map<string, { buffer: Buffer; contentType: string }>()
  return {
    storedObjects,
    bucketExists: async (bucket) => {
      if (bucketVisibilityOverrides && Object.prototype.hasOwnProperty.call(bucketVisibilityOverrides, bucket)) {
        return bucketVisibilityOverrides[bucket] !== null
      }
      return true
    },
    getBucketVisibility: async (bucket) => {
      if (bucketVisibilityOverrides && Object.prototype.hasOwnProperty.call(bucketVisibilityOverrides, bucket)) {
        return bucketVisibilityOverrides[bucket] ?? null
      }
      return Object.prototype.hasOwnProperty.call(DEFAULT_IN_MEMORY_BUCKET_VISIBILITY, bucket)
        ? DEFAULT_IN_MEMORY_BUCKET_VISIBILITY[bucket]
        : null
    },
    objectExists: async (bucket, objectPath) =>
      storedObjects.has(`${bucket}/${objectPath.replace(/^\/+/, '')}`),
    downloadObject: async (bucket, objectPath) => {
      const entry = storedObjects.get(`${bucket}/${objectPath.replace(/^\/+/, '')}`)
      if (!entry) {
        throw new Error(`Object not found in memory storage: ${bucket}/${objectPath}`)
      }
      return Buffer.from(entry.buffer)
    },
    uploadObject: async ({ bucket, objectPath, buffer, contentType }) => {
      const key = `${bucket}/${objectPath.replace(/^\/+/, '')}`
      if (storedObjects.has(key)) {
        return { error: null, alreadyExists: true }
      }
      storedObjects.set(key, { buffer: Buffer.from(buffer), contentType })
      return { error: null }
    },
    deleteObjects: async (bucket, objectPaths) => {
      for (const p of objectPaths) {
        storedObjects.delete(`${bucket}/${p.replace(/^\/+/, '')}`)
      }
      return { error: null }
    },
    getPublicUrl: (bucket, objectPath) =>
      `${baseUrl}/${bucket}/${objectPath.replace(/^\/+/, '')}`
  }
}

export function buildContentAddressedStoragePath(params: {
  scopePrefix: 'offers' | 'products'
  contentSha256: string
  extension?: string
}): string {
  const ext = (params.extension || 'webp').replace(/^\./, '').toLowerCase()
  const digest = params.contentSha256.toLowerCase()
  return `${params.scopePrefix}/sha256/${digest.slice(0, 2)}/${digest}.${ext}`
}

export const STORAGE_TRANSIENT_MAX_RETRIES = 2
export const DEFAULT_STORAGE_RETRY_BASE_DELAY_MS = 500

export interface StorageRetryOptions {
  maxRetries?: number
  baseDelayMs?: number
  sleep?: (ms: number) => Promise<void>
  onTransientError?: (err: unknown, attempt: number) => void
}

export function isTransientStorageError(errorOrMessage: unknown): boolean {
  const msg =
    typeof errorOrMessage === 'string'
      ? errorOrMessage
      : errorOrMessage instanceof Error
        ? errorOrMessage.message
        : String((errorOrMessage as any)?.message ?? errorOrMessage ?? '')
  const lower = msg.toLowerCase()
  if (!lower) return false
  return (
    lower.includes('too many connections') ||
    lower.includes('remaining connection slots') ||
    lower.includes('connection pool') ||
    lower.includes('max clients') ||
    lower.includes('connection limit') ||
    lower.includes('429') ||
    lower.includes('too many requests') ||
    lower.includes('rate limit') ||
    lower.includes('throttl') ||
    lower.includes('502') ||
    lower.includes('503') ||
    lower.includes('504') ||
    lower.includes('bad gateway') ||
    lower.includes('service unavailable') ||
    lower.includes('gateway timeout') ||
    lower.includes('temporarily unavailable') ||
    lower.includes('try again') ||
    lower.includes('econnreset') ||
    lower.includes('etimedout') ||
    lower.includes('econnrefused') ||
    lower.includes('enotfound') ||
    lower.includes('socket hang up') ||
    lower.includes('fetch failed') ||
    lower.includes('timeout')
  )
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

export async function withStorageTransientRetry<T>(
  operation: () => Promise<T>,
  options?: StorageRetryOptions
): Promise<T> {
  const maxRetries = Math.min(
    STORAGE_TRANSIENT_MAX_RETRIES,
    Math.max(0, options?.maxRetries ?? STORAGE_TRANSIENT_MAX_RETRIES)
  )
  const baseDelayMs = Math.max(0, options?.baseDelayMs ?? DEFAULT_STORAGE_RETRY_BASE_DELAY_MS)
  const sleep = options?.sleep ?? defaultSleep

  let lastError: unknown
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await operation()
    } catch (err: unknown) {
      lastError = err
      if (!isTransientStorageError(err) || attempt >= maxRetries) {
        throw err
      }
      options?.onTransientError?.(err, attempt)
      const delayMs = baseDelayMs * Math.pow(2, attempt)
      if (delayMs > 0) {
        await sleep(delayMs)
      }
    }
  }
  throw lastError
}

export async function stageContentAddressedUpload(params: {
  adapter: StorageLifecycleAdapter
  bucket: string
  localFilePath?: string | null
  buffer?: Buffer | null
  scopePrefix: 'offers' | 'products'
  extension?: string
  contentType?: string
  precomputedSha256?: string
  knownExistingPaths?: Set<string>
  skipObjectExistsCheck?: boolean
  verifyExistingContent?: boolean
  retryOptions?: StorageRetryOptions
}): Promise<StagedUploadOutcome | null> {
  let buf: Buffer | null = params.buffer || null
  if (!buf && params.localFilePath) {
    if (!fs.existsSync(params.localFilePath)) return null
    buf = fs.readFileSync(params.localFilePath)
  }
  if (!buf || buf.length === 0) return null

  const actualSha256 = crypto.createHash('sha256').update(buf).digest('hex')
  if (params.precomputedSha256 && params.precomputedSha256 !== actualSha256) {
    throw new Error(
      `STORAGE_SOURCE_SHA256_MISMATCH: expected ${params.precomputedSha256}, computed ${actualSha256} for ${params.localFilePath || 'buffer'}.`
    )
  }
  const contentSha256 = params.precomputedSha256 || actualSha256
  const ext = params.extension || (params.localFilePath?.split('.').pop() || 'webp')
  const objectPath = buildContentAddressedStoragePath({
    scopePrefix: params.scopePrefix,
    contentSha256,
    extension: ext
  })
  const contentType =
    params.contentType ||
    (ext.toLowerCase() === 'png'
      ? 'image/png'
      : ext.toLowerCase() === 'jpg' || ext.toLowerCase() === 'jpeg'
        ? 'image/jpeg'
        : 'image/webp')

  const makeReusedOutcome = async (): Promise<StagedUploadOutcome> => {
    if (params.verifyExistingContent !== false && params.adapter.downloadObject) {
      const existingBuf = await withStorageTransientRetry(
        () => params.adapter.downloadObject!(params.bucket, objectPath),
        params.retryOptions
      )
      if (!existingBuf || existingBuf.length === 0) {
        throw new Error(
          `EXISTING_STORAGE_OBJECT_UNREADABLE: "${params.bucket}/${objectPath}" returned empty content during integrity verification.`
        )
      }
      const existingSha = crypto.createHash('sha256').update(existingBuf).digest('hex')
      if (existingSha !== contentSha256) {
        throw new Error(
          `EXISTING_STORAGE_OBJECT_HASH_MISMATCH: "${params.bucket}/${objectPath}" expected sha256=${contentSha256}, got sha256=${existingSha}.`
        )
      }
      return {
        bucket: params.bucket,
        objectPath,
        contentSha256,
        publicUrl: params.adapter.getPublicUrl(params.bucket, objectPath),
        ownershipMode: 'reused_existing',
        storageState: 'staged',
        byteSize: existingBuf.length,
        contentType
      }
    }
    return {
      bucket: params.bucket,
      objectPath,
      contentSha256,
      publicUrl: params.adapter.getPublicUrl(params.bucket, objectPath),
      ownershipMode: 'reused_existing',
      storageState: 'staged',
      byteSize: buf!.length,
      contentType
    }
  }

  if (params.knownExistingPaths) {
    if (params.knownExistingPaths.has(`${params.bucket}/${objectPath}`)) {
      return await makeReusedOutcome()
    }
  } else if (!params.skipObjectExistsCheck) {
    const alreadyExists = await withStorageTransientRetry(
      () => params.adapter.objectExists(params.bucket, objectPath),
      params.retryOptions
    )
    if (alreadyExists) {
      return await makeReusedOutcome()
    }
  }

  const maxRetries = Math.min(
    STORAGE_TRANSIENT_MAX_RETRIES,
    Math.max(0, params.retryOptions?.maxRetries ?? STORAGE_TRANSIENT_MAX_RETRIES)
  )
  const baseDelayMs = Math.max(0, params.retryOptions?.baseDelayMs ?? DEFAULT_STORAGE_RETRY_BASE_DELAY_MS)
  const sleep = params.retryOptions?.sleep ?? defaultSleep

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let errMsg: string | null = null
    try {
      const uploadRes = await params.adapter.uploadObject({
        bucket: params.bucket,
        objectPath,
        buffer: buf,
        contentType
      })
      if (!uploadRes.error) {
        if (uploadRes.alreadyExists) {
          return await makeReusedOutcome()
        }
        return {
          bucket: params.bucket,
          objectPath,
          contentSha256,
          publicUrl: params.adapter.getPublicUrl(params.bucket, objectPath),
          ownershipMode: 'exclusive_created',
          storageState: 'staged',
          byteSize: buf.length,
          contentType
        }
      }
      errMsg = uploadRes.error
      if (/already exists|resource already exists|duplicate|409/i.test(errMsg)) {
        return await makeReusedOutcome()
      }
    } catch (uploadErr: unknown) {
      errMsg = uploadErr instanceof Error ? uploadErr.message : String(uploadErr)
    }

    if (!isTransientStorageError(errMsg) || attempt >= maxRetries) {
      throw new Error(`STORAGE_STAGED_UPLOAD_FAILED: ${errMsg}`)
    }
    params.retryOptions?.onTransientError?.(errMsg, attempt)

    const delayMs = baseDelayMs * Math.pow(2, attempt)
    if (delayMs > 0) {
      await sleep(delayMs)
    }

    // Safely verify object existence and integrity before retrying an uncertain upload
    const existsAfterFailure = await withStorageTransientRetry(
      () => params.adapter.objectExists(params.bucket, objectPath),
      params.retryOptions
    )
    if (existsAfterFailure) {
      return await makeReusedOutcome()
    }
  }

  throw new Error('STORAGE_STAGED_UPLOAD_FAILED: Exhausted upload retries')
}

/**
 * Deletes orphaned exclusive objects belonging to an undone publication operation ONLY after
 * verifying zero remaining DB references in product_images, offer_display_images, or other
 * active publication_storage_operations rows.
 */
export async function cleanupExclusiveStorageForUndoneOperation(params: {
  client: SqlQueryable
  publishOperationId: string
  adapter?: StorageLifecycleAdapter | null
}): Promise<{
  deletedCount: number
  skippedReferencedCount: number
  failedCount: number
  errors: string[]
}> {
  const opsRes = await params.client.query<{
    id: string
    bucket: string
    object_path: string
    content_sha256: string | null
    ownership_mode: string
    storage_state: string
  }>(
    `SELECT id, bucket, object_path, content_sha256, ownership_mode, storage_state
     FROM public.publication_storage_operations
     WHERE publish_operation_id = $1
       AND ownership_mode = 'exclusive_created'
       AND storage_state IN ('committed', 'cleanup_pending', 'cleanup_failed')`,
    [params.publishOperationId]
  )

  if (opsRes.rows.length === 0) {
    return { deletedCount: 0, skippedReferencedCount: 0, failedCount: 0, errors: [] }
  }

  let deletedCount = 0
  let skippedReferencedCount = 0
  let failedCount = 0
  const errors: string[] = []

  // Bulk reference check across all candidate exclusive objects (1 query instead of N*3 queries)
  const referencedIds = new Set<string>()
  let bulkRefOk = false
  try {
    const bulkRef = await params.client.query<{ id: string; is_referenced: boolean }>(
      `WITH candidates AS (
         SELECT id, bucket, object_path
         FROM unnest($1::uuid[], $2::text[], $3::text[]) AS c(id, bucket, object_path)
       )
       SELECT c.id::text AS id,
              (
                EXISTS (
                  SELECT 1 FROM public.publication_storage_operations pso
                  JOIN public.publication_operations po ON po.publish_operation_id = pso.publish_operation_id
                  WHERE pso.bucket = c.bucket AND pso.object_path = c.object_path
                    AND pso.publish_operation_id <> $4
                    AND pso.storage_state = 'committed'
                    AND po.status = 'completed'
                )
                OR EXISTS (
                  SELECT 1 FROM public.offer_display_images odi
                  WHERE odi.storage_object_path = c.object_path AND odi.approval_status = 'approved'
                )
                OR EXISTS (
                  SELECT 1 FROM public.product_images pi
                  WHERE pi.storage_object_path = c.object_path AND pi.approval_status = 'approved'
                )
              ) AS is_referenced
       FROM candidates c`,
      [
        opsRes.rows.map((r) => r.id),
        opsRes.rows.map((r) => r.bucket),
        opsRes.rows.map((r) => r.object_path),
        params.publishOperationId
      ]
    )
    for (const r of bulkRef.rows || []) {
      if (r?.is_referenced) referencedIds.add(String(r.id))
    }
    bulkRefOk = true
  } catch {
    bulkRefOk = false
  }

  if (!bulkRefOk) {
    for (const row of opsRes.rows) {
      const refCheck = await params.client.query<{ ref_count: string }>(
        `SELECT (
           (SELECT count(*) FROM public.publication_storage_operations pso
            JOIN public.publication_operations po ON po.publish_operation_id = pso.publish_operation_id
            WHERE pso.bucket = $1 AND pso.object_path = $2
              AND pso.publish_operation_id <> $3
              AND pso.storage_state = 'committed'
              AND po.status = 'completed') +
           (SELECT count(*) FROM public.offer_display_images odi
            WHERE odi.storage_object_path = $2 AND odi.approval_status = 'approved') +
           (SELECT count(*) FROM public.product_images pi
            WHERE pi.storage_object_path = $2 AND pi.approval_status = 'approved')
         )::text AS ref_count`,
        [row.bucket, row.object_path, params.publishOperationId]
      )
      if (parseInt(refCheck.rows[0]?.ref_count || '0', 10) > 0) {
        referencedIds.add(String(row.id))
      }
    }
  }

  const skippedRows = opsRes.rows.filter((r) => referencedIds.has(String(r.id)))
  const deleteRows = opsRes.rows.filter((r) => !referencedIds.has(String(r.id)))

  if (skippedRows.length > 0) {
    await params.client.query(
      `UPDATE public.publication_storage_operations
       SET storage_state = 'cleanup_skipped_referenced',
           updated_at = now()
       WHERE id = ANY($1::uuid[])`,
      [skippedRows.map((r) => r.id)]
    )
    skippedReferencedCount += skippedRows.length
  }

  if (deleteRows.length === 0) {
    return { deletedCount, skippedReferencedCount, failedCount, errors }
  }

  if (!params.adapter) {
    await params.client.query(
      `UPDATE public.publication_storage_operations
       SET storage_state = 'cleanup_pending',
           cleanup_error = 'Storage adapter unavailable for cleanup.',
           updated_at = now()
       WHERE id = ANY($1::uuid[])`,
      [deleteRows.map((r) => r.id)]
    )
    failedCount += deleteRows.length
    for (const r of deleteRows) {
      errors.push(`Storage adapter missing for ${r.bucket}/${r.object_path}`)
    }
    return { deletedCount, skippedReferencedCount, failedCount, errors }
  }

  const rowsByBucket = new Map<string, typeof deleteRows>()
  for (const r of deleteRows) {
    let arr = rowsByBucket.get(r.bucket)
    if (!arr) {
      arr = []
      rowsByBucket.set(r.bucket, arr)
    }
    arr.push(r)
  }

  const cleanedIds: string[] = []
  const failedUpdates: Array<{ id: string; err: string }> = []
  const DELETE_CHUNK = 100
  for (const [bucket, bucketRows] of rowsByBucket.entries()) {
    for (let i = 0; i < bucketRows.length; i += DELETE_CHUNK) {
      const chunk = bucketRows.slice(i, i + DELETE_CHUNK)
      const delRes = await params.adapter.deleteObjects(
        bucket,
        chunk.map((r) => r.object_path)
      )
      if (delRes.error) {
        failedCount += chunk.length
        for (const r of chunk) {
          failedUpdates.push({ id: r.id, err: delRes.error })
          errors.push(`${r.bucket}/${r.object_path}: ${delRes.error}`)
        }
      } else {
        deletedCount += chunk.length
        for (const r of chunk) {
          cleanedIds.push(r.id)
        }
      }
    }
  }

  if (cleanedIds.length > 0) {
    await params.client.query(
      `UPDATE public.publication_storage_operations
       SET storage_state = 'cleaned_up',
           cleanup_error = NULL,
           updated_at = now()
       WHERE id = ANY($1::uuid[])`,
      [cleanedIds]
    )
  }
  if (failedUpdates.length > 0) {
    for (const f of failedUpdates) {
      await params.client.query(
        `UPDATE public.publication_storage_operations
         SET storage_state = 'cleanup_failed',
             cleanup_error = $2,
             updated_at = now()
         WHERE id = $1`,
        [f.id, f.err]
      )
    }
  }

  return { deletedCount, skippedReferencedCount, failedCount, errors }
}
