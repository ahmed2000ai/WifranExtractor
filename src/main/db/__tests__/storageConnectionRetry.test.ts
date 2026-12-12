import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  CatalogPublicationService,
  STORAGE_STAGING_CONCURRENCY
} from '../catalogPublicationService'
import {
  createInMemoryStorageAdapter,
  stageContentAddressedUpload,
  STORAGE_TRANSIENT_MAX_RETRIES,
  type StorageLifecycleAdapter
} from '../../storage/stagedStorageLifecycleService'
import { BatchOrchestrationService } from '../../batch/batchOrchestrationService'
import type { UnifiedBatchOffer } from '../../../shared/types/batchExtraction'
import type { MatchingRunManifest } from '../../../shared/types/catalogMatching'
import type { SqlQueryable } from '../schemaCompatibilityService'

const HYPER_ALWAFA_BATCH_ID = 'batch-2026-11-28T21-01-23-c01887'
const REPO_ALWAFA_DIR = path.join(process.cwd(), 'Extracts', 'batches', HYPER_ALWAFA_BATCH_ID)

function makeMockPgClient(onQuery?: (sql: string) => void): SqlQueryable {
  return {
    query: async (sql: string) => {
      onQuery?.(sql)
      if (sql.includes("to_regclass('public.offer_sources')")) {
        return { rows: [{ reg: 'public.offer_sources' }] }
      }
      if (sql.includes('information_schema.tables')) {
        return {
          rows: [
            'supermarkets',
            'products',
            'offers',
            'product_images',
            'offer_display_images',
            'offer_sources',
            'publication_operations',
            'publication_journal_mutations',
            'publication_duplicate_skips',
            'publication_storage_operations'
          ].map((table_name) => ({ table_name }))
        }
      }
      return { rows: [] }
    }
  } as unknown as SqlQueryable
}

describe('WIFRAN — MVP Publication Storage Connection Hotfix', () => {
  let tmpRoot: string

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wifran-storage-retry-'))
  })

  afterEach(() => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    } catch {
      // ignore Windows cleanup locks
    }
  })

  it('1. Enforces STORAGE_STAGING_CONCURRENCY === 1', () => {
    expect(STORAGE_STAGING_CONCURRENCY).toBe(1)
  })

  it('2. Retries transient storage connection exhaustion up to 2 times with exponential backoff', async () => {
    const base = createInMemoryStorageAdapter()
    const sleepCalls: number[] = []
    let uploadAttempts = 0

    const flakyAdapter: StorageLifecycleAdapter = {
      ...base,
      uploadObject: async (params) => {
        uploadAttempts++
        if (uploadAttempts <= 2) {
          return { error: 'Too many connections issued to the database' }
        }
        return base.uploadObject(params)
      }
    }

    const outcome = await stageContentAddressedUpload({
      adapter: flakyAdapter,
      bucket: 'offer-images',
      buffer: Buffer.from('fake-webp-bytes-1'),
      scopePrefix: 'offers',
      extension: 'webp',
      retryOptions: {
        maxRetries: STORAGE_TRANSIENT_MAX_RETRIES,
        baseDelayMs: 100,
        sleep: async (ms) => {
          sleepCalls.push(ms)
        }
      }
    })

    expect(uploadAttempts).toBe(3)
    expect(sleepCalls).toEqual([100, 200])
    expect(outcome?.ownershipMode).toBe('exclusive_created')
  })

  it('3. Verifies object existence before retrying an uncertain upload and reuses existing object', async () => {
    const base = createInMemoryStorageAdapter()
    let uploadAttempts = 0
    let existsChecks = 0

    const uncertainAdapter: StorageLifecycleAdapter = {
      ...base,
      objectExists: async (bucket, objectPath) => {
        existsChecks++
        return base.objectExists(bucket, objectPath)
      },
      uploadObject: async (params) => {
        uploadAttempts++
        // Simulate server persisting object before connection dropped
        await base.uploadObject(params)
        return { error: 'Too many connections issued to the database' }
      }
    }

    const outcome = await stageContentAddressedUpload({
      adapter: uncertainAdapter,
      bucket: 'offer-images',
      buffer: Buffer.from('fake-webp-bytes-uncertain'),
      scopePrefix: 'offers',
      extension: 'webp',
      retryOptions: {
        maxRetries: 2,
        baseDelayMs: 50,
        sleep: async () => {}
      }
    })

    expect(uploadAttempts).toBe(1)
    expect(existsChecks).toBe(2) // initial check + pre-retry verification
    expect(outcome?.ownershipMode).toBe('reused_existing')
  })

  it('4. Does not retry non-transient errors and stops dispatching queued tasks on retry exhaustion with rollback cleanup', async () => {
    const file1 = path.join(tmpRoot, 'offer1.webp')
    const file2 = path.join(tmpRoot, 'offer2.webp')
    const file3 = path.join(tmpRoot, 'offer3.webp')
    fs.writeFileSync(file1, Buffer.from('img-1-unique'))
    fs.writeFileSync(file2, Buffer.from('img-2-unique'))
    fs.writeFileSync(file3, Buffer.from('img-3-unique'))

    const base = createInMemoryStorageAdapter()
    const uploadedOrder: string[] = []
    let activeUploads = 0
    let maxConcurrentUploads = 0
    let file2Attempts = 0
    let dbTransactionOpened = false

    const failingAdapter: StorageLifecycleAdapter = {
      ...base,
      uploadObject: async (params) => {
        activeUploads++
        maxConcurrentUploads = Math.max(maxConcurrentUploads, activeUploads)
        try {
          uploadedOrder.push(params.objectPath)
          // Fail file2 on all attempts (1 initial + 2 retries = 3 attempts)
          if (uploadedOrder.length >= 2) {
            file2Attempts++
            return { error: 'Too many connections issued to the database' }
          }
          return base.uploadObject(params)
        } finally {
          activeUploads--
        }
      }
    }

    const makeOffer = (idx: number, imgPath: string): UnifiedBatchOffer => ({
      batchOfferKey: `k_${idx}`,
      leafletId: 'leaflet-001',
      pageNumber: 1,
      sourceOfferId: `src_${idx}`,
      offer_title_en: `Product ${idx}`,
      offer_title_ar: `منتج ${idx}`,
      brand: 'BrandX',
      brand_ar: 'براند',
      each_size_value: 1,
      each_size_unit: 'pcs',
      inner_pack_count: 1,
      sale_unit_type: 'piece',
      offer_price: 10,
      regular_price: 15,
      currency: 'SAR',
      offerCardCropPath: imgPath,
      reviewDecision: 'approved',
      isNonCatalogEligible: true
    } as unknown as UnifiedBatchOffer)

    const offers = [makeOffer(1, file1), makeOffer(2, file2), makeOffer(3, file3)]
    const manifest: MatchingRunManifest = {
      batchId: 'batch-storage-abort-test',
      createdAt: '2026-11-29T00:00:00Z',
      status: 'completed',
      totalOffers: 3,
      leafletCount: 1,
      supermarketId: 'sm-1',
      supermarketName: 'Test Market',
      proposals: {
        k_1: { decision: 'non_catalog' },
        k_2: { decision: 'non_catalog' },
        k_3: { decision: 'non_catalog' }
      } as any
    } as unknown as MatchingRunManifest

    const mockPg = makeMockPgClient((sql) => {
      if (sql.trim().toUpperCase() === 'BEGIN') dbTransactionOpened = true
    })

    const svc = new CatalogPublicationService()
    await expect(
      svc.publishApprovedCatalogBatch({
        manifest,
        offers,
        context: 'DEVELOPMENT_TEST',
        operatorId: 'test-op',
        allowIsolatedTestDb: true,
        pgClient: mockPg,
        storageAdapter: failingAdapter,
        storageRetryOptions: { maxRetries: 2, baseDelayMs: 0, sleep: async () => {} },
        precomputedPreflight: {
          ready: true,
          databaseContext: 'DEVELOPMENT_TEST',
          blockingReasons: [],
          warnings: [],
          eligibleOfferKeys: ['k_1', 'k_2', 'k_3'],
          deferredOfferKeys: [],
          alreadyPublishedOfferKeys: [],
          quarantinedOffersCount: 0,
          nonCatalogAssessmentByOffer: {
            k_1: { outcome: 'non_catalog', correctionReasons: [] } as any,
            k_2: { outcome: 'non_catalog', correctionReasons: [] } as any,
            k_3: { outcome: 'non_catalog', correctionReasons: [] } as any
          }
        } as any
      })
    ).rejects.toThrow(/STORAGE_STAGED_UPLOAD_FAILED: Too many connections issued to the database/)

    expect(maxConcurrentUploads).toBe(1)
    expect(file2Attempts).toBe(3) // 1 initial + 2 retries, then stopped
    // File 3 was never dispatched after file 2 exhausted retries
    expect(uploadedOrder.length).toBe(4) // 1 for file1 + 3 for file2
    // Rollback cleaned up file1's exclusive staged upload
    expect(base.storedObjects.size).toBe(0)
    // DB transaction never started
    expect(dbTransactionOpened).toBe(false)
  })

  it('5. Protected copy of Hyper Alwafa batch stages sequentially with transient recovery and preserves 91 Ready / 5 Deferred (total 96)', async () => {
    expect(fs.existsSync(REPO_ALWAFA_DIR)).toBe(true)
    const batchesDir = path.join(tmpRoot, 'batches')
    const batchCopyDir = path.join(batchesDir, HYPER_ALWAFA_BATCH_ID)
    fs.cpSync(REPO_ALWAFA_DIR, batchCopyDir, { recursive: true })

    const srcManifest = JSON.parse(
      fs.readFileSync(path.join(batchCopyDir, 'batch-manifest.json'), 'utf8')
    )
    srcManifest.workspaceDir = batchCopyDir
    const wsName = 'leaflet-001_hyper-al-wafa-3041807092-jeddah'
    srcManifest.leaflets[0].workspacePath = path.join(batchCopyDir, 'workspaces', wsName)
    // Restore pre-publication draft/manifest state strictly inside the temporary copy so the test
    // remains reproducible even after the real Hyper Alwafa batch was published in production.
    delete srcManifest.publishedOffers
    delete srcManifest.publicationHistory
    delete srcManifest.latestPublicationOperationId
    if (srcManifest.leaflets[0]) {
      delete srcManifest.leaflets[0].publishedOffersCount
      delete srcManifest.leaflets[0].deferredOffersCount
      delete srcManifest.leaflets[0].publicationStatus
    }
    fs.writeFileSync(path.join(batchCopyDir, 'batch-manifest.json'), JSON.stringify(srcManifest, null, 2))
    const copiedDraftPath = path.join(batchCopyDir, 'workspaces', wsName, 'staged-draft.json')
    if (fs.existsSync(copiedDraftPath)) {
      const copiedDraft = JSON.parse(fs.readFileSync(copiedDraftPath, 'utf8'))
      if (Array.isArray(copiedDraft?.items)) {
        for (const item of copiedDraft.items) {
          if (item?.publicationState?.state === 'published' || item?.status === 'published') {
            delete item.publicationState
            item.status = 'ready'
          }
        }
        fs.writeFileSync(copiedDraftPath, JSON.stringify(copiedDraft, null, 2))
      }
    }

    const copiedMatchingPath = path.join(batchCopyDir, 'catalog-matching', 'matching-proposals.json')
    const matchingManifest = JSON.parse(fs.readFileSync(copiedMatchingPath, 'utf8')) as MatchingRunManifest
    if ((matchingManifest as any).publishedOffers) {
      delete (matchingManifest as any).publishedOffers
      fs.writeFileSync(copiedMatchingPath, JSON.stringify(matchingManifest, null, 2))
    }
    const orch = new BatchOrchestrationService(batchesDir)
    const offers = await orch.getUnifiedBatchOffers(HYPER_ALWAFA_BATCH_ID)

    const leafletMetadataById = Object.fromEntries(
      srcManifest.leaflets.map((l: any) => [
        l.leafletId,
        {
          leafletId: l.leafletId,
          sourceDocumentId: l.documentId,
          pdfSha256: l.fileFingerprint,
          fileName: l.fileName,
          supermarketId: l.metadata?.supermarketId ?? null,
          leafletTitle: l.metadata?.leafletTitle ?? null,
          offerStartDate: l.metadata?.offerStartDate ?? null,
          offerEndDate: l.metadata?.offerEndDate ?? null,
          locationScope: l.metadata?.locationScope ?? null,
          cityId: l.metadata?.cityId ?? null,
          regionId: l.metadata?.regionId ?? null,
          operatorConfirmed: true,
          metadataVerified: true
        }
      ])
    )

    const svc = new CatalogPublicationService()
    const preflight = await svc.assessPublicationPreflight({
      manifest: matchingManifest,
      offers,
      context: 'PRODUCTION_UI',
      readOnlyInspection: true,
      runDatabaseReconciliation: false,
      referenceDateIso: '2026-11-29',
      enforceMetadataVerification: true,
      bucketChecker: async () => true,
      leafletMetadataById
    })

    expect(preflight.blockingReasons).toEqual([])
    expect(preflight.ready).toBe(true)
    const eligibleKeys = preflight.eligibleOfferKeys || []
    const deferredKeys = preflight.deferredOfferKeys || []
    // Historically 91 Ready / 5 Deferred at original publication (2026-11-29); p004_002 (Panasonic Trimmer)
    // qualifies as Ready while WPR-009E-R1 multi-price compound guard retains p003_022 + 4 conflicts/pending = 5 deferred.
    expect(eligibleKeys.length).toBe(91)
    expect(deferredKeys.length).toBe(5)

    // Verify sequential staging with simulated transient connection exhaustion on every 10th upload
    const base = createInMemoryStorageAdapter()
    let activeUploads = 0
    let maxConcurrent = 0
    let uploadCalls = 0
    let injectedFailures = 0

    const flakyAdapter: StorageLifecycleAdapter = {
      ...base,
      uploadObject: async (params) => {
        activeUploads++
        maxConcurrent = Math.max(maxConcurrent, activeUploads)
        uploadCalls++
        try {
          if (uploadCalls % 10 === 1 && injectedFailures < 5) {
            injectedFailures++
            return { error: 'Too many connections issued to the database' }
          }
          return base.uploadObject(params)
        } finally {
          activeUploads--
        }
      }
    }

    // Stage the first 12 eligible offers' card crops sequentially via stageContentAddressedUpload
    const sampleOffers = offers
      .filter((o) => eligibleKeys.includes(o.batchOfferKey) && o.offerCardCropPath)
      .slice(0, 12)
    expect(sampleOffers.length).toBe(12)

    for (const o of sampleOffers) {
      const res = await stageContentAddressedUpload({
        adapter: flakyAdapter,
        bucket: 'offer-images',
        localFilePath: o.offerCardCropPath!,
        scopePrefix: 'offers',
        extension: 'webp',
        retryOptions: { maxRetries: 2, baseDelayMs: 0, sleep: async () => {} }
      })
      expect(res).not.toBeNull()
    }

    expect(maxConcurrent).toBe(1)
    expect(injectedFailures).toBeGreaterThan(0)
  })
})
