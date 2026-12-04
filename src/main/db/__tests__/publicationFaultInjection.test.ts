import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { CatalogPublicationService } from '../catalogPublicationService'
import {
  clearInMemoryAttemptLedgerForTests,
  PublicationExecutionError,
  readAttemptRecord,
  reconcileOperationWithClient,
  writeAttemptRecord
} from '../publicationAttemptLedger'
import {
  createInMemoryStorageAdapter,
  type StorageLifecycleAdapter
} from '../../storage/stagedStorageLifecycleService'
import type { UnifiedBatchOffer } from '../../../shared/types/batchExtraction'
import type { MatchingRunManifest } from '../../../shared/types/catalogMatching'
import type { SqlQueryable } from '../schemaCompatibilityService'

const ALL_COLS: Array<[string, string]> = [
  ['supermarkets', 'id'],
  ['supermarkets', 'name_en'],
  ['supermarkets', 'name_ar'],
  ['supermarkets', 'slug'],
  ['supermarkets', 'is_active'],
  ['products', 'id'],
  ['products', 'name_en'],
  ['products', 'name_ar'],
  ['products', 'brand_name'],
  ['products', 'brand_id'],
  ['products', 'variant_or_flavor'],
  ['products', 'each_size_value'],
  ['products', 'each_size_unit'],
  ['products', 'inner_pack_count'],
  ['products', 'sale_unit_type'],
  ['products', 'is_active'],
  ['products', 'verification_status'],
  ['brands', 'id'],
  ['brands', 'name_en'],
  ['brands', 'name_ar'],
  ['brands', 'slug'],
  ['brands', 'normalized_key'],
  ['brands', 'is_active'],
  ['offers', 'id'],
  ['offers', 'source_offer_id'],
  ['offers', 'supermarket_id'],
  ['offers', 'product_id'],
  ['offers', 'promo_price'],
  ['offers', 'original_price'],
  ['offers', 'offer_start_date'],
  ['offers', 'offer_end_date'],
  ['offers', 'location_scope'],
  ['offers', 'city_id'],
  ['offers', 'region_id'],
  ['offers', 'sale_unit_type'],
  ['offers', 'price_basis'],
  ['offers', 'is_indivisible_sale_unit'],
  ['offers', 'display_unit_price'],
  ['offers', 'display_unit_price_unit'],
  ['offers', 'catalog_match_status'],
  ['offers', 'exact_identity_status'],
  ['offers', 'approved_consumer_image_source_kind'],
  ['offers', 'source_document_id'],
  ['offers', 'source_leaflet_metadata'],
  ['offers', 'title_en'],
  ['offers', 'title_ar'],
  ['offers', 'is_active'],
  ['offer_sources', 'id'],
  ['offer_sources', 'source_document_id'],
  ['offer_sources', 'supermarket_id'],
  ['offer_sources', 'offer_start_date'],
  ['offer_sources', 'offer_end_date'],
  ['offer_sources', 'location_scope'],
  ['publication_operations', 'publish_operation_id'],
  ['publication_operations', 'idempotency_key'],
  ['publication_operations', 'status'],
  ['publication_operations', 'payload_fingerprint'],
  ['publication_storage_operations', 'publish_operation_id'],
  ['publication_storage_operations', 'bucket'],
  ['publication_storage_operations', 'object_path'],
  ['publication_storage_operations', 'ownership_mode'],
  ['publication_storage_operations', 'storage_state']
]

function buildSampleCropFile(dir: string, name = 'crop.webp'): string {
  const filePath = path.join(dir, name)
  fs.writeFileSync(filePath, Buffer.from(`fake-webp-${name}-${Date.now()}`))
  return filePath
}

function buildOffer(cropPath: string, overrides: Partial<UnifiedBatchOffer> = {}): UnifiedBatchOffer {
  return {
    batchOfferKey: 'b-fault:leaflet-001:1:offer_1',
    batchId: 'b-fault',
    leafletId: 'leaflet-001',
    sourceDocumentId: 'doc-fault-1',
    sourceFileName: 'fault-test.pdf',
    sourcePdfPath: '/tmp/fault-test.pdf',
    sourceOfferId: 'offer_1',
    sourcePage: 1,
    supermarketId: 'sm_fault',
    supermarketName: 'Danube',
    supermarketNameAr: 'الدانوب',
    locationScope: 'national',
    locationLabel: 'National',
    cityId: null,
    regionId: null,
    offerStartDate: '2026-12-01',
    offerEndDate: '2026-12-10',
    metadataVerified: true,
    metadataStatus: 'operator_verified',
    brand: 'Nadec',
    brandEn: 'Nadec',
    brandAr: 'نادك',
    titleEn: 'Nadec Fresh Milk 1L',
    titleAr: 'حليب نادك طازج ١ لتر',
    sizeOrWeight: '1L',
    each_size_value: 1,
    each_size_unit: 'l',
    inner_pack_count: 1,
    sale_unit_type: 'bottle',
    total_content_value: 1,
    total_content_unit: 'l',
    free_units_text: null,
    customer_limit: null,
    promoPrice: 7.5,
    originalPrice: 10,
    discountPercent: 25,
    promoNotes: null,
    offerCardCropPath: cropPath,
    productThumbCropPath: null,
    conflictCodes: [],
    quarantineReasons: [],
    blockingErrors: [],
    confidence: 'high',
    status: 'ready_for_publication',
    ...overrides
  } as UnifiedBatchOffer
}

function buildManifest(offer: UnifiedBatchOffer): MatchingRunManifest {
  const tempId = `temp_${offer.sourceOfferId}`
  return {
    schemaVersion: '1.0',
    batchId: offer.batchId,
    runId: 'run-fault-1',
    matchingDatabaseContext: 'DEVELOPMENT_TEST',
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    status: 'completed',
    model: 'gemini-3.8-flash',
    thinkingLevel: 'MEDIUM',
    executionMode: 'flex',
    totals: {
      totalExtractedOffers: 1,
      uniqueIdentitiesCount: 1,
      cacheMatchesCount: 0,
      deterministicMatchesCount: 0,
      geminiEvaluatedCount: 0,
      newProductsProposedCount: 1,
      unresolvedCount: 0
    },
    proposals: {
      [offer.batchOfferKey]: {
        batchOfferKey: offer.batchOfferKey,
        sourceOfferId: offer.sourceOfferId,
        decision: 'temporary',
        temporaryId: tempId,
        confidence: 'high',
        matchMethod: 'deterministic',
        operatorDecision: 'approved'
      } as any
    },
    temporaryProducts: {
      [tempId]: {
        temporaryId: tempId,
        brandKey: 'nadec',
        brandNameEn: 'Nadec',
        brandNameAr: 'نادك',
        productNameEn: offer.titleEn,
        productNameAr: offer.titleAr || 'حليب نادك طازج',
        eachSizeValue: 1,
        eachSizeUnit: 'l',
        innerPackCount: 1,
        saleUnitType: 'bottle',
        operatorDecision: 'approved',
        sourceOfferKeys: [offer.batchOfferKey],
        retailers: ['Danube']
      } as any
    }
  } as unknown as MatchingRunManifest
}

interface FaultDbOptions {
  failBeforeBegin?: boolean
  failOnInsertOffer?: boolean
  loseCommitAckAfterCommit?: boolean
  failOnRollback?: boolean
  failPrefetchProducts?: boolean
  existingProducts?: Array<Record<string, any>>
}

function createFaultDbHarness(opts: FaultDbOptions = {}) {
  const committed = {
    products: new Map<string, any>(),
    brands: new Map<string, any>(),
    offers: new Map<string, any>(),
    offerSources: new Map<string, any>(),
    storageOps: new Map<string, any>(),
    operations: new Map<string, any>()
  }
  for (const p of opts.existingProducts || []) {
    committed.products.set(String(p.id), p)
  }

  let nextProdId = 2000
  let nextOfferId = 9000
  let nextBrandId = 300
  let nextSourceId = 400
  let snap: typeof committed | null = null

  const makeClient = (isFreshReconcile = false): SqlQueryable =>
    ({
      query: async (sql: string, params: any[] = []) => {
        const s = sql.trim()
        if (s === 'BEGIN') {
          if (!isFreshReconcile && opts.failBeforeBegin) {
            throw new Error('CONNECTION_LOST_BEFORE_BEGIN')
          }
          snap = {
            products: new Map(committed.products),
            brands: new Map(committed.brands),
            offers: new Map(committed.offers),
            offerSources: new Map(committed.offerSources),
            storageOps: new Map(committed.storageOps),
            operations: new Map(committed.operations)
          }
          return { rows: [] }
        }
        if (s === 'COMMIT') {
          // Persist committed state before simulating dropped network ACK
          snap = null
          if (!isFreshReconcile && opts.loseCommitAckAfterCommit) {
            throw new Error('CONNECTION_TERMINATED_DURING_COMMIT_ACK')
          }
          return { rows: [] }
        }
        if (s === 'ROLLBACK') {
          if (snap) {
            committed.products = snap.products
            committed.brands = snap.brands
            committed.offers = snap.offers
            committed.offerSources = snap.offerSources
            committed.storageOps = snap.storageOps
            committed.operations = snap.operations
            snap = null
          }
          if (!isFreshReconcile && opts.failOnRollback) {
            throw new Error('SOCKET_CLOSED_DURING_ROLLBACK')
          }
          return { rows: [] }
        }
        if (s.startsWith('SAVEPOINT') || s.startsWith('RELEASE SAVEPOINT') || s.startsWith('ROLLBACK TO SAVEPOINT') || s.includes('pg_advisory_xact_lock')) {
          return { rows: [] }
        }
        if (s.includes('to_regclass')) {
          return { rows: [{ reg: 'public.publication_operations' }] }
        }
        if (s.includes('information_schema.columns')) {
          return { rows: ALL_COLS.map(([table_name, column_name]) => ({ table_name, column_name })) }
        }
        if (s.includes('public.supermarkets')) {
          return { rows: [{ id: 'sm_fault', name_en: 'Danube', name_ar: 'الدانوب', slug: 'danube', is_active: true }] }
        }
        if (s.includes('SELECT * FROM public.brands')) {
          return { rows: Array.from(committed.brands.values()) }
        }
        if (s.includes('INSERT INTO public.brands')) {
          const id = nextBrandId++
          const row = { id, name_en: params[0], name_ar: params[1], slug: params[2], normalized_key: params[3] ?? null, _was_inserted: true }
          committed.brands.set(String(id), row)
          return { rows: [row] }
        }
        if (s.includes('FROM public.products')) {
          if (!isFreshReconcile && opts.failPrefetchProducts) {
            throw new Error('DB_PREFETCH_STATEMENT_TIMEOUT')
          }
          if (s.includes('WHERE id::text = ANY')) {
            const ids = new Set((params[0] || []).map(String))
            return { rows: Array.from(committed.products.values()).filter((p) => ids.has(String(p.id))) }
          }
          if (s.includes('WHERE id = $1')) {
            const p = committed.products.get(String(params[0]))
            return { rows: p ? [p] : [] }
          }
          return { rows: [] }
        }
        if (s.includes('INSERT INTO public.products')) {
          const id = nextProdId++
          const row = { id, name_en: params[0] ?? 'Product', verification_status: 'candidate', is_active: true }
          committed.products.set(String(id), row)
          return { rows: [row] }
        }
        if (s.includes('FROM public.offer_sources')) {
          return { rows: Array.from(committed.offerSources.values()) }
        }
        if (s.includes('INSERT INTO public.offer_sources')) {
          const id = nextSourceId++
          const row = { id, source_document_id: params[0] }
          committed.offerSources.set(String(id), row)
          return { rows: [row] }
        }
        if (s.includes('FROM public.offers')) {
          return { rows: [] }
        }
        if (s.includes('INSERT INTO public.offers')) {
          if (!isFreshReconcile && opts.failOnInsertOffer) {
            throw new Error('SIMULATED_OFFER_INSERT_FAILURE')
          }
          const id = nextOfferId++
          const srcMatch = s.match(/INSERT INTO public\.offers\s*\(([^)]+)\)/i)
          const cols = srcMatch ? srcMatch[1].split(',').map((c) => c.trim()) : []
          const srcIdx = cols.indexOf('source_offer_id')
          const srcId = srcIdx >= 0 && params[srcIdx] != null ? params[srcIdx] : `off_${id}`
          const row = { id, source_offer_id: srcId }
          committed.offers.set(String(id), row)
          return { rows: [row] }
        }
        if (s.includes('FROM public.publication_operations')) {
          const key = String(params[0] || '')
          const found = Array.from(committed.operations.values()).find(
            (op) => op.publish_operation_id === key || op.idempotency_key === key
          )
          return { rows: found ? [found] : [] }
        }
        if (s.includes('INSERT INTO public.publication_operations')) {
          const opId = String(params[0] || 'op-fault-1')
          const idempKey = params[1] != null ? String(params[1]) : null
          const row = {
            publish_operation_id: opId,
            idempotency_key: idempKey,
            status: String(params[2] || 'completed'),
            created_products_count: Number(params[5] || 1),
            reused_products_count: Number(params[6] || 0),
            inserted_offers_count: Number(params[7] || 1),
            updated_offers_count: Number(params[8] || 0)
          }
          committed.operations.set(opId, row)
          return { rows: [row] }
        }
        if (s.includes('INSERT INTO public.publication_storage_operations')) {
          const key = `${params[1]}/${params[2]}`
          committed.storageOps.set(key, { publish_operation_id: params[0], bucket: params[1], object_path: params[2] })
          return { rows: [] }
        }
        if (s.includes('UPDATE public.publication_operations')) {
          const opId = String(params[0] || '')
          const op = committed.operations.get(opId)
          if (op) op.status = 'completed'
          return { rows: [] }
        }
        return { rows: [] }
      }
    }) as unknown as SqlQueryable

  return {
    committed,
    primaryClient: makeClient(false),
    reconcileClientFactory: () => makeClient(true)
  }
}

describe('Section 3 & 4 — Publication Fault Injection & Preflight/TX Parity', () => {
  let tmpRoot: string

  beforeEach(() => {
    clearInMemoryAttemptLedgerForTests()
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wifran-pub-fault-'))
  })

  afterEach(() => {
    clearInMemoryAttemptLedgerForTests()
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    } catch {
      // ignore cleanup error
    }
  })

  it('Fault 1: Failure before DB BEGIN after staging cleans exclusive staged storage, records confirmed_not_started, and allows clean retry', async () => {
    const crop = buildSampleCropFile(tmpRoot, 'f1.webp')
    const offer = buildOffer(crop)
    const manifest = buildManifest(offer)
    const storage = createInMemoryStorageAdapter()
    const attemptJournalPath = path.join(tmpRoot, 'attempts.json')
    const failDb = createFaultDbHarness({ failBeforeBegin: true })
    const svc = new CatalogPublicationService()

    let thrown: any = null
    try {
      await svc.publishApprovedCatalogBatch({
        manifest,
        offers: [offer],
        context: 'DEVELOPMENT_TEST',
        operatorId: 'fault_tester',
        referenceDateIso: '2026-12-03',
        allowIsolatedTestDb: true,
        pgClient: failDb.primaryClient,
        storageAdapter: storage,
        attemptJournalPath
      })
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBeInstanceOf(PublicationExecutionError)
    expect(thrown.transactionOutcome).toBe('confirmed_not_started')
    expect(thrown.cleanupStatus).toBe('cleaned')
    expect(storage.storedObjects.size).toBe(0)
    expect(failDb.committed.offers.size).toBe(0)

    const rec = readAttemptRecord(offer.batchId, 'DEVELOPMENT_TEST:isolated', attemptJournalPath)
    expect(rec?.status).toBe('confirmed_not_started')
    expect(rec?.cleanupStatus).toBe('cleaned')

    // Clean retry afterwards succeeds
    const okDb = createFaultDbHarness()
    const okRes = await svc.publishApprovedCatalogBatch({
      manifest,
      offers: [offer],
      context: 'DEVELOPMENT_TEST',
      operatorId: 'fault_tester',
      referenceDateIso: '2026-12-03',
      allowIsolatedTestDb: true,
      pgClient: okDb.primaryClient,
      storageAdapter: storage,
      attemptJournalPath
    })
    expect(okRes.success).toBe(true)
    expect(okRes.transactionOutcome).toBe('confirmed_commit')
  })

  it('Fault 2: Failure during DB transaction with confirmed ROLLBACK rolls back all rows and deletes exclusive staged assets', async () => {
    const crop = buildSampleCropFile(tmpRoot, 'f2.webp')
    const offer = buildOffer(crop)
    const manifest = buildManifest(offer)
    const storage = createInMemoryStorageAdapter()
    const attemptJournalPath = path.join(tmpRoot, 'attempts.json')
    const db = createFaultDbHarness({ failOnInsertOffer: true })
    const svc = new CatalogPublicationService()

    let thrown: any = null
    try {
      await svc.publishApprovedCatalogBatch({
        manifest,
        offers: [offer],
        context: 'DEVELOPMENT_TEST',
        operatorId: 'fault_tester',
        referenceDateIso: '2026-12-03',
        allowIsolatedTestDb: true,
        pgClient: db.primaryClient,
        storageAdapter: storage,
        attemptJournalPath
      })
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBeInstanceOf(PublicationExecutionError)
    expect(thrown.transactionOutcome).toBe('confirmed_rollback')
    expect(thrown.cleanupStatus).toBe('cleaned')
    expect(storage.storedObjects.size).toBe(0)
    expect(db.committed.offers.size).toBe(0)
    expect(db.committed.products.size).toBe(0)

    const rec = readAttemptRecord(offer.batchId, 'DEVELOPMENT_TEST:isolated', attemptJournalPath)
    expect(rec?.status).toBe('confirmed_rollback')
  })

  it('Fault 3: Successful COMMIT with lost acknowledgment reconciles via fresh connection, preserves staged assets, and avoids duplicate publish', async () => {
    const crop = buildSampleCropFile(tmpRoot, 'f3.webp')
    const offer = buildOffer(crop)
    const manifest = buildManifest(offer)
    const storage = createInMemoryStorageAdapter()
    const attemptJournalPath = path.join(tmpRoot, 'attempts.json')
    const db = createFaultDbHarness({ loseCommitAckAfterCommit: true })
    const svc = new CatalogPublicationService()

    const res = await svc.publishApprovedCatalogBatch({
      manifest,
      offers: [offer],
      context: 'DEVELOPMENT_TEST',
      operatorId: 'fault_tester',
      referenceDateIso: '2026-12-03',
      allowIsolatedTestDb: true,
      pgClient: db.primaryClient,
      reconcilePgClientFactory: db.reconcileClientFactory,
      storageAdapter: storage,
      attemptJournalPath
    })
    expect(res.success).toBe(true)
    expect(res.reconciledAfterLostAck).toBe(true)
    expect(res.transactionOutcome).toBe('confirmed_commit')
    expect(res.cleanupStatus).toBe('preserved_committed')
    expect(storage.storedObjects.size).toBeGreaterThan(0)
    expect(db.committed.offers.size).toBe(1)

    const rec = readAttemptRecord(offer.batchId, 'DEVELOPMENT_TEST:isolated', attemptJournalPath)
    expect(rec?.status).toBe('confirmed_commit')
    expect(rec?.cleanupStatus).toBe('preserved_committed')
  })

  it('Fault 4: Failed ROLLBACK sets unknown_outcome, preserves staged assets, and blocks retries until reconciled', async () => {
    const crop = buildSampleCropFile(tmpRoot, 'f4.webp')
    const offer = buildOffer(crop)
    const manifest = buildManifest(offer)
    const storage = createInMemoryStorageAdapter()
    const attemptJournalPath = path.join(tmpRoot, 'attempts.json')
    const db = createFaultDbHarness({ failOnInsertOffer: true, failOnRollback: true })
    const svc = new CatalogPublicationService()

    let thrown: any = null
    try {
      await svc.publishApprovedCatalogBatch({
        manifest,
        offers: [offer],
        context: 'DEVELOPMENT_TEST',
        operatorId: 'fault_tester',
        referenceDateIso: '2026-12-03',
        allowIsolatedTestDb: true,
        pgClient: db.primaryClient,
        reconcilePgClientFactory: () => {
          throw new Error('RECONCILE_UNAVAILABLE')
        },
        storageAdapter: storage,
        attemptJournalPath
      })
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBeInstanceOf(PublicationExecutionError)
    expect(thrown.transactionOutcome).toBe('unknown_outcome')
    expect(thrown.cleanupStatus).toBe('preserved_unknown_outcome')
    expect(storage.storedObjects.size).toBeGreaterThan(0)

    const rec = readAttemptRecord(offer.batchId, 'DEVELOPMENT_TEST:isolated', attemptJournalPath)
    expect(rec?.status).toBe('unknown_outcome')

    // Subsequent retry while DB journal is unreachable must block cleanly before staging
    const preflightBlocked = await svc.assessPublicationPreflight({
      manifest,
      offers: [offer],
      context: 'DEVELOPMENT_TEST',
      referenceDateIso: '2026-12-03',
      allowIsolatedTestDb: true,
      reconcilePgClientFactory: () => {
        throw new Error('RECONCILE_UNAVAILABLE')
      },
      attemptJournalPath,
      runDatabaseReconciliation: false
    })
    expect(preflightBlocked.ready).toBe(false)
    expect(preflightBlocked.blockingReasons.join(' ')).toMatch(/PUBLICATION_UNRESOLVED_ATTEMPT_BLOCKED/i)

    // Even when DB IS reachable with NO visible journal row, absence of a row does NOT prove rollback:
    // read-only preflight MUST remain blocked and MUST NOT clear the unresolved attempt or delete assets.
    const preflightWithReachableEmptyDb = await svc.assessPublicationPreflight({
      manifest,
      offers: [offer],
      context: 'DEVELOPMENT_TEST',
      referenceDateIso: '2026-12-03',
      allowIsolatedTestDb: true,
      pgClient: db.reconcileClientFactory() as any,
      reconcilePgClientFactory: db.reconcileClientFactory,
      attemptJournalPath,
      runDatabaseReconciliation: false
    })
    expect(preflightWithReachableEmptyDb.ready).toBe(false)
    expect(preflightWithReachableEmptyDb.blockingReasons.join(' ')).toMatch(/PUBLICATION_UNRESOLVED_ATTEMPT_BLOCKED/i)
    expect(storage.storedObjects.size).toBeGreaterThan(0)
    const stillUnresolved = readAttemptRecord(offer.batchId, 'DEVELOPMENT_TEST:isolated', attemptJournalPath)
    expect(stillUnresolved?.status).toBe('unknown_outcome')
  })

  it('Fault 5: Storage cleanup failure records explicit unresolvedCleanupObligations on confirmed rollback', async () => {
    const crop = buildSampleCropFile(tmpRoot, 'f5.webp')
    const offer = buildOffer(crop)
    const manifest = buildManifest(offer)
    const baseStorage = createInMemoryStorageAdapter()
    const failingCleanupStorage: StorageLifecycleAdapter = {
      ...baseStorage,
      deleteObjects: async () => ({ error: 'STORAGE_DELETE_503_TIMEOUT' })
    }
    const attemptJournalPath = path.join(tmpRoot, 'attempts.json')
    const db = createFaultDbHarness({ failOnInsertOffer: true })
    const svc = new CatalogPublicationService()

    let thrown: any = null
    try {
      await svc.publishApprovedCatalogBatch({
        manifest,
        offers: [offer],
        context: 'DEVELOPMENT_TEST',
        operatorId: 'fault_tester',
        referenceDateIso: '2026-12-03',
        allowIsolatedTestDb: true,
        pgClient: db.primaryClient,
        storageAdapter: failingCleanupStorage,
        attemptJournalPath
      })
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBeInstanceOf(PublicationExecutionError)
    expect(thrown.transactionOutcome).toBe('confirmed_rollback')
    expect(thrown.cleanupStatus).toBe('cleanup_failed')
    expect(thrown.unresolvedCleanupObligations?.length).toBeGreaterThan(0)

    const rec = readAttemptRecord(offer.batchId, 'DEVELOPMENT_TEST:isolated', attemptJournalPath)
    expect(rec?.unresolvedCleanupObligations.length).toBeGreaterThan(0)
  })

  it('Fault 6: App restart with persisted commit_dispatched reconciles cleanly via fresh service instance without duplicate commit', async () => {
    const crop = buildSampleCropFile(tmpRoot, 'f6.webp')
    const offer = buildOffer(crop)
    const manifest = buildManifest(offer)
    const storage = createInMemoryStorageAdapter()
    const attemptJournalPath = path.join(tmpRoot, 'attempts-restart.json')

    // Simulate previous process having committed op 'op-restart-99' before losing ack/crashing
    const db = createFaultDbHarness()
    await db.primaryClient.query(
      'INSERT INTO public.publication_operations (publish_operation_id, idempotency_key, status, created_products_count, reused_products_count, inserted_offers_count, updated_offers_count) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      ['op-restart-99', 'idemp-restart-99', 'completed', 1, 0, 1, 0]
    )
    writeAttemptRecord(
      {
        publishOperationId: 'op-restart-99',
        batchId: offer.batchId,
        context: 'DEVELOPMENT_TEST:isolated' as any,
        idempotencyKey: 'idemp-restart-99',
        payloadFingerprint: 'fp-old',
        status: 'commit_dispatched',
        stagedExclusiveObjects: [],
        cleanupStatus: 'preserved_unknown_outcome',
        unresolvedCleanupObligations: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        resolvedAt: null
      },
      attemptJournalPath
    )

    // Fresh service instance ("after restart") reconciles pre-staging gate via reconcilePgClientFactory
    const restartedSvc = new CatalogPublicationService()
    const res = await restartedSvc.publishApprovedCatalogBatch({
      manifest,
      offers: [offer],
      context: 'DEVELOPMENT_TEST',
      operatorId: 'fault_tester',
      referenceDateIso: '2026-12-03',
      allowIsolatedTestDb: true,
      pgClient: db.primaryClient,
      reconcilePgClientFactory: db.reconcileClientFactory,
      storageAdapter: storage,
      attemptJournalPath
    })
    expect(res.success).toBe(true)
    expect(res.reconciledAfterLostAck).toBe(true)
    expect(res.publishOperationId).toBe('op-restart-99')
    const rec = readAttemptRecord(offer.batchId, 'DEVELOPMENT_TEST:isolated', attemptJournalPath)
    expect(rec?.status).toBe('confirmed_commit')
  })

  it('Section 3 Parity: blocks on failed DB product prefetch, empty DB map catches missing IDs, and fingerprint invalidates on metadata/override edits', async () => {
    const crop = buildSampleCropFile(tmpRoot, 's3.webp')
    const offer = buildOffer(crop)
    const existingManifest = buildManifest(offer)
    existingManifest.proposals[offer.batchOfferKey] = {
      batchOfferKey: offer.batchOfferKey,
      sourceOfferId: offer.sourceOfferId,
      decision: 'existing',
      matchedProductId: '999999',
      confidence: 'high',
      matchMethod: 'deterministic',
      operatorDecision: 'approved'
    } as any

    const svc = new CatalogPublicationService()

    // 1. Failed DB product prefetch pushes hard blocking reason (never silent warning)
    const failingPrefetchDb = createFaultDbHarness({ failPrefetchProducts: true })
    const failedPre = await svc.assessPublicationPreflight({
      manifest: existingManifest,
      offers: [offer],
      context: 'DEVELOPMENT_TEST',
      referenceDateIso: '2026-12-03',
      allowIsolatedTestDb: true,
      pgClient: failingPrefetchDb.primaryClient,
      runDatabaseReconciliation: false
    })
    expect(failedPre.ready).toBe(false)
    expect(failedPre.blockingReasons.some((b) => b.includes('DB_PRODUCT_COMPATIBILITY_PREFETCH_FAILED'))).toBe(true)

    // 2. Empty DB product map (catalog size 0 / deleted ID 999999) detects missing catalog product cleanly
    const emptyCatalogDb = createFaultDbHarness({ existingProducts: [] })
    const missingPre = await svc.assessPublicationPreflight({
      manifest: existingManifest,
      offers: [offer],
      context: 'DEVELOPMENT_TEST',
      referenceDateIso: '2026-12-03',
      allowIsolatedTestDb: true,
      pgClient: emptyCatalogDb.primaryClient,
      runDatabaseReconciliation: false
    })
    const entry = missingPre.finalizedPublicationPlan?.entriesByOfferKey?.[offer.batchOfferKey]
    expect(entry?.compatibilityReason || '').toContain('CATALOG_PRODUCT_NOT_FOUND')

    // 3. Fingerprint invalidates when override/metadata/offer values change after preflight
    const normalOffer = buildOffer(crop, { promoPrice: 7.5 })
    const normalManifest = buildManifest(normalOffer)
    const normalDb = createFaultDbHarness()
    const pre1 = await svc.assessPublicationPreflight({
      manifest: normalManifest,
      offers: [normalOffer],
      context: 'DEVELOPMENT_TEST',
      referenceDateIso: '2026-12-03',
      allowIsolatedTestDb: true,
      pgClient: normalDb.primaryClient,
      runDatabaseReconciliation: false
    })
    const mutatedOffer = { ...normalOffer, promoPrice: 9.95 }
    const pre2 = await svc.assessPublicationPreflight({
      manifest: normalManifest,
      offers: [mutatedOffer],
      context: 'DEVELOPMENT_TEST',
      referenceDateIso: '2026-12-03',
      allowIsolatedTestDb: true,
      pgClient: normalDb.primaryClient,
      runDatabaseReconciliation: false
    })
    expect(pre1.finalizedPublicationPlan?.planFingerprint).not.toBe(pre2.finalizedPublicationPlan?.planFingerprint)
  })

  it('Reconciliation 1 & 5: Reachable DB with no visible journal row stays indeterminate, preserves assets, and blocks retries & preflight clearing', async () => {
    const crop = buildSampleCropFile(tmpRoot, 'rec1.webp')
    const offer = buildOffer(crop)
    const manifest = buildManifest(offer)
    const storage = createInMemoryStorageAdapter()
    const attemptJournalPath = path.join(tmpRoot, 'attempts-rec1.json')
    const db = createFaultDbHarness()
    const svc = new CatalogPublicationService()

    const stagedUpload = await storage.uploadObject({
      bucket: 'offer-images',
      objectPath: 'exclusive/test-asset.webp',
      buffer: Buffer.from('staged-bytes'),
      contentType: 'image/webp'
    })
    expect(stagedUpload.error).toBeFalsy()

    writeAttemptRecord(
      {
        publishOperationId: 'op-active-tx-1',
        batchId: offer.batchId,
        context: 'DEVELOPMENT_TEST:isolated' as any,
        idempotencyKey: 'idemp-active-tx-1',
        payloadFingerprint: 'fp-active-1',
        status: 'tx_dispatched',
        stagedExclusiveObjects: [{ bucket: 'offer-images', objectPath: 'exclusive/test-asset.webp' }],
        cleanupStatus: 'preserved_unknown_outcome',
        unresolvedCleanupObligations: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        resolvedAt: null
      },
      attemptJournalPath
    )

    // Direct reconciler check on reachable DB with no row -> indeterminate (never confirmed_not_committed)
    const recRes = await reconcileOperationWithClient({
      client: db.reconcileClientFactory(),
      publishOperationId: 'op-active-tx-1',
      idempotencyKey: 'idemp-active-tx-1'
    })
    expect(recRes.outcome).toBe('indeterminate')

    // Read-only preflight stays blocked and does NOT clear the attempt or delete staged asset
    const pre = await svc.assessPublicationPreflight({
      manifest,
      offers: [offer],
      context: 'DEVELOPMENT_TEST',
      referenceDateIso: '2026-12-03',
      allowIsolatedTestDb: true,
      pgClient: db.reconcileClientFactory() as any,
      reconcilePgClientFactory: db.reconcileClientFactory,
      attemptJournalPath,
      runDatabaseReconciliation: false
    })
    expect(pre.ready).toBe(false)
    expect(pre.blockingReasons.join(' ')).toMatch(/PUBLICATION_UNRESOLVED_ATTEMPT_BLOCKED/i)
    expect(storage.storedObjects.size).toBe(1)

    // Subsequent publish retry also blocks without touching DB or deleting staged asset
    await expect(
      svc.publishApprovedCatalogBatch({
        manifest,
        offers: [offer],
        context: 'DEVELOPMENT_TEST',
        operatorId: 'fault_tester',
        referenceDateIso: '2026-12-03',
        allowIsolatedTestDb: true,
        pgClient: db.primaryClient,
        reconcilePgClientFactory: db.reconcileClientFactory,
        storageAdapter: storage,
        attemptJournalPath
      })
    ).rejects.toThrow(/PUBLICATION_UNRESOLVED_ATTEMPT_BLOCKED/i)
    expect(storage.storedObjects.size).toBe(1)
    expect(db.committed.offers.size).toBe(0)
  })

  it('Reconciliation 2: When prior indeterminate TX subsequently commits, reconciliation recovers cleanly without duplicate commit', async () => {
    const crop = buildSampleCropFile(tmpRoot, 'rec2.webp')
    const offer = buildOffer(crop)
    const manifest = buildManifest(offer)
    const storage = createInMemoryStorageAdapter()
    const attemptJournalPath = path.join(tmpRoot, 'attempts-rec2.json')
    const db = createFaultDbHarness()
    const svc = new CatalogPublicationService()

    await storage.uploadObject({
      bucket: 'offer-images',
      objectPath: 'exclusive/late-commit.webp',
      buffer: Buffer.from('staged-bytes'),
      contentType: 'image/webp'
    })
    writeAttemptRecord(
      {
        publishOperationId: 'op-late-commit-2',
        batchId: offer.batchId,
        context: 'DEVELOPMENT_TEST:isolated' as any,
        idempotencyKey: 'idemp-late-commit-2',
        payloadFingerprint: 'fp-late-2',
        status: 'tx_dispatched',
        stagedExclusiveObjects: [{ bucket: 'offer-images', objectPath: 'exclusive/late-commit.webp' }],
        cleanupStatus: 'preserved_unknown_outcome',
        unresolvedCleanupObligations: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        resolvedAt: null
      },
      attemptJournalPath
    )

    // Initially no row -> blocked
    await expect(
      svc.publishApprovedCatalogBatch({
        manifest,
        offers: [offer],
        context: 'DEVELOPMENT_TEST',
        operatorId: 'fault_tester',
        referenceDateIso: '2026-12-03',
        allowIsolatedTestDb: true,
        pgClient: db.primaryClient,
        reconcilePgClientFactory: db.reconcileClientFactory,
        storageAdapter: storage,
        attemptJournalPath
      })
    ).rejects.toThrow(/PUBLICATION_UNRESOLVED_ATTEMPT_BLOCKED/i)

    // Original in-flight TX now completes & commits journal row
    await db.primaryClient.query(
      'INSERT INTO public.publication_operations (publish_operation_id, idempotency_key, status, created_products_count, reused_products_count, inserted_offers_count, updated_offers_count) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      ['op-late-commit-2', 'idemp-late-commit-2', 'completed', 1, 0, 1, 0]
    )

    const res = await svc.publishApprovedCatalogBatch({
      manifest,
      offers: [offer],
      context: 'DEVELOPMENT_TEST',
      operatorId: 'fault_tester',
      referenceDateIso: '2026-12-03',
      allowIsolatedTestDb: true,
      pgClient: db.primaryClient,
      reconcilePgClientFactory: db.reconcileClientFactory,
      storageAdapter: storage,
      attemptJournalPath
    })
    expect(res.success).toBe(true)
    expect(res.reconciledAfterLostAck).toBe(true)
    expect(res.publishOperationId).toBe('op-late-commit-2')
    expect(res.cleanupStatus).toBe('preserved_committed')
    expect(storage.storedObjects.size).toBe(1)
  })

  it('Reconciliation 3: Definitively established rollback (terminal failed journal row) cleans assets and permits clean retry', async () => {
    const crop = buildSampleCropFile(tmpRoot, 'rec3.webp')
    const offer = buildOffer(crop)
    const manifest = buildManifest(offer)
    const storage = createInMemoryStorageAdapter()
    const attemptJournalPath = path.join(tmpRoot, 'attempts-rec3.json')
    const db = createFaultDbHarness()
    const svc = new CatalogPublicationService()

    await storage.uploadObject({
      bucket: 'offer-images',
      objectPath: 'exclusive/failed-op.webp',
      buffer: Buffer.from('staged-bytes'),
      contentType: 'image/webp'
    })
    await db.primaryClient.query(
      'INSERT INTO public.publication_operations (publish_operation_id, idempotency_key, status, created_products_count, reused_products_count, inserted_offers_count, updated_offers_count) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      ['op-failed-3', 'idemp-failed-3', 'failed', 0, 0, 0, 0]
    )
    writeAttemptRecord(
      {
        publishOperationId: 'op-failed-3',
        batchId: offer.batchId,
        context: 'DEVELOPMENT_TEST:isolated' as any,
        idempotencyKey: 'idemp-failed-3',
        payloadFingerprint: 'fp-failed-3',
        status: 'unknown_outcome',
        stagedExclusiveObjects: [{ bucket: 'offer-images', objectPath: 'exclusive/failed-op.webp' }],
        cleanupStatus: 'preserved_unknown_outcome',
        unresolvedCleanupObligations: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        resolvedAt: null
      },
      attemptJournalPath
    )

    // Read-only preflight MUST NOT prematurely clear unknown_outcome or delete assets
    const pre = await svc.assessPublicationPreflight({
      manifest,
      offers: [offer],
      context: 'DEVELOPMENT_TEST',
      referenceDateIso: '2026-12-03',
      allowIsolatedTestDb: true,
      pgClient: db.reconcileClientFactory() as any,
      reconcilePgClientFactory: db.reconcileClientFactory,
      attemptJournalPath,
      runDatabaseReconciliation: false
    })
    expect(pre.ready).toBe(false)
    expect(storage.storedObjects.size).toBe(1)

    // Publication execution sees definitive 'failed' row -> cleans old exclusive staged asset & proceeds cleanly
    const res = await svc.publishApprovedCatalogBatch({
      manifest,
      offers: [offer],
      context: 'DEVELOPMENT_TEST',
      operatorId: 'fault_tester',
      referenceDateIso: '2026-12-03',
      allowIsolatedTestDb: true,
      pgClient: db.primaryClient,
      reconcilePgClientFactory: db.reconcileClientFactory,
      storageAdapter: storage,
      attemptJournalPath
    })
    expect(res.success).toBe(true)
    expect(res.transactionOutcome).toBe('confirmed_commit')
    expect(storage.storedObjects.has('offer-images/exclusive/failed-op.webp')).toBe(false)
  })

  it('Reconciliation 4: Corrupted or malformed persistent attempt journal fails closed and is never replaced with an empty ledger', async () => {
    const crop = buildSampleCropFile(tmpRoot, 'rec4.webp')
    const offer = buildOffer(crop)
    const manifest = buildManifest(offer)
    const attemptJournalPath = path.join(tmpRoot, 'attempts-corrupt.json')
    const corruptRaw = '{ "schemaVersion": 1, "attempts": CORRUPT_JSON'
    fs.writeFileSync(attemptJournalPath, corruptRaw, 'utf8')

    expect(() => readAttemptRecord(offer.batchId, 'DEVELOPMENT_TEST:isolated', attemptJournalPath)).toThrow(
      /PUBLICATION_ATTEMPT_JOURNAL_CORRUPTED/i
    )
    expect(() =>
      writeAttemptRecord(
        {
          publishOperationId: 'op-new',
          batchId: offer.batchId,
          context: 'DEVELOPMENT_TEST:isolated' as any,
          idempotencyKey: 'idemp-new',
          payloadFingerprint: 'fp-new',
          status: 'tx_dispatched',
          stagedExclusiveObjects: [],
          cleanupStatus: 'not_needed',
          unresolvedCleanupObligations: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          resolvedAt: null
        },
        attemptJournalPath
      )
    ).toThrow(/PUBLICATION_ATTEMPT_JOURNAL_CORRUPTED/i)
    // Corrupted file on disk MUST remain untouched (never replaced with empty ledger)
    expect(fs.readFileSync(attemptJournalPath, 'utf8')).toBe(corruptRaw)

    // Preflight also blocks cleanly on corrupted journal
    const svc = new CatalogPublicationService()
    const pre = await svc.assessPublicationPreflight({
      manifest,
      offers: [offer],
      context: 'DEVELOPMENT_TEST',
      referenceDateIso: '2026-12-03',
      allowIsolatedTestDb: true,
      attemptJournalPath,
      runDatabaseReconciliation: false
    })
    expect(pre.ready).toBe(false)
    expect(pre.blockingReasons.join(' ')).toMatch(/PUBLICATION_ATTEMPT_JOURNAL_CORRUPTED/i)
  })
})
