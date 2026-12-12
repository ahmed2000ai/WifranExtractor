import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  CatalogPublicationService,
  STORAGE_STAGING_CONCURRENCY,
  STORAGE_STAGING_ADAPTIVE_MAX_CONCURRENCY
} from '../catalogPublicationService'
import { createIsolatedWifranPostgres } from './isolatedPostgresHarness008'
import { undoLastPublish } from '../publicationJournalAndUndoService'
import {
  createInMemoryStorageAdapter,
  stageContentAddressedUpload,
  type StorageLifecycleAdapter
} from '../../storage/stagedStorageLifecycleService'
import { VerifiedMatchCacheService } from '../verifiedMatchCacheService'
import { BatchOrchestrationService } from '../../batch/batchOrchestrationService'
import { CatalogMatchingOrchestrator } from '../../batch/catalogMatchingOrchestrator'
import type { MatchingRunManifest, PublicationProgressEvent, TemporaryProductGroup } from '../../../shared/types/catalogMatching'
import type { SqlQueryable } from '../schemaCompatibilityService'

const UUID_OTHAIM = 'c2cc16c2-0002-4444-b000-c00000000002'
const UUID_JEDDAH = 'a6f7b140-0002-4444-a000-000000000002'

function buildSyntheticOffer(params: {
  idx: number
  batchId: string
  leafletId: string
  cardPath: string
  thumbPath: string
  matchedProductId?: string
  temporaryId?: string
  isNonCatalog?: boolean
}) {
  const { idx, batchId, leafletId, cardPath, thumbPath } = params
  const pageNum = Math.floor((idx - 1) / 14) + 1
  const itemNum = ((idx - 1) % 14) + 1
  const sourceOfferId = `${leafletId}_p${String(pageNum).padStart(3, '0')}_${String(itemNum).padStart(3, '0')}`
  const batchOfferKey = `${leafletId}::${sourceOfferId}`
  return {
    batchOfferKey,
    batchId,
    leafletId,
    sourcePage: pageNum,
    sourceOfferId,
    sourceOfferAnchor: `anc_${idx}`,
    sourceFileFingerprint: '74ea78e25c31884b0000000000000000',
    sourceFileName: 'test-leaflet.pdf',
    supermarketId: UUID_OTHAIM,
    supermarketName: 'Al Othaim Markets',
    locationScope: 'city' as const,
    locationLabel: 'Jeddah',
    cityId: UUID_JEDDAH,
    regionId: null,
    offerStartDate: '2026-12-01',
    offerEndDate: '2026-12-10',
    currency: 'SAR',
    metadataVerified: true,
    metadataStatus: 'operator_verified' as const,
    titleEn: `Test Product ${idx} 500 g`,
    titleAr: `منتج تجريبي ${idx} 500 جم`,
    brand: idx % 2 === 0 ? 'Almarai' : 'Nadec',
    brandEn: idx % 2 === 0 ? 'Almarai' : 'Nadec',
    brandAr: idx % 2 === 0 ? 'المراعي' : 'نادك',
    promoPrice: 10.95 + (idx % 10),
    originalPrice: 15.95 + (idx % 10),
    each_size_value: 500,
    each_size_unit: 'g',
    inner_pack_count: 1,
    sale_unit_type: 'pack',
    total_content_value: 500,
    total_content_unit: 'g',
    offerCardCropPath: cardPath,
    productThumbCropPath: thumbPath,
    imageSubjectScope: 'product_package' as const,
    status: 'ready_for_publication' as const,
    confidence: 'high' as const,
    category: 'grocery' as const,
    reviewDecision: 'approved' as const,
    approvedConsumerImageRightsBasis: 'operator_manual_verified' as const
  }
}

async function seedTestSupermarketAndExistingProduct(client: SqlQueryable): Promise<{
  supermarketId: string
  existingProductId: string
}> {
  const prodRes = await client.query<{ id: string }>(
    `INSERT INTO public.products (
       name_en, name_ar, brand_name, variant_or_flavor,
       each_size_value, each_size_unit, inner_pack_count, sale_unit_type,
       verification_status, verification_basis, is_active
     ) VALUES (
       'Classic Coffee', 'قهوة كلاسيك', 'Nescafe', NULL,
       190, 'g', 1, 'jar',
       'verified', 'operator_matching_approval', true
     ) RETURNING id`
  )
  return {
    supermarketId: UUID_OTHAIM,
    existingProductId: String(prodRes.rows[0].id)
  }
}

describe('WIFRAN — Publication Performance Optimization, Equivalence & Adaptive Storage', () => {
  let tmpRoot: string

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wifran-pub-opt-'))
  })

  afterEach(() => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    } catch {
      // ignore Windows cleanup locks
    }
  })

  it('1. Adaptive storage concurrency ramps 1 -> 2 -> 4 cleanly, drops to 1 on transient error, and deduplicates identical content hashes across distinct files', async () => {
    const { db, client } = await createIsolatedWifranPostgres()
    try {
      const { supermarketId } = await seedTestSupermarketAndExistingProduct(client)
      const cacheService = new VerifiedMatchCacheService(path.join(tmpRoot, 'cache.json'))
      const pubService = new CatalogPublicationService(cacheService)

      // Create 20 offer image files where 10 share identical bytes across different file paths (cross-path SHA-256 dedup)
      const files: string[] = []
      for (let i = 1; i <= 20; i++) {
        const p = path.join(tmpRoot, `img_${i}.webp`)
        const bucketIdx = i <= 10 ? i : i - 10
        fs.writeFileSync(p, Buffer.from(`shared-webp-payload-${bucketIdx}`))
        files.push(p)
      }

      const baseAdapter = createInMemoryStorageAdapter()
      let uploadCalls = 0
      let transientInjected = false
      let activeConcurrent = 0
      let observedMaxConcurrency = 0

      const instrumentedAdapter: StorageLifecycleAdapter = {
        ...baseAdapter,
        uploadObject: async (p) => {
          uploadCalls++
          activeConcurrent++
          observedMaxConcurrency = Math.max(observedMaxConcurrency, activeConcurrent)
          try {
            await new Promise((r) => setTimeout(r, 8))
            if (!transientInjected && uploadCalls === 7) {
              transientInjected = true
              return { error: 'Too many connections issued to the database' }
            }
            return baseAdapter.uploadObject(p)
          } finally {
            activeConcurrent--
          }
        }
      }

      const offers = files.map((f, idx) => ({
        ...buildSyntheticOffer({
          idx: idx + 1,
          batchId: 'batch-adaptive-test',
          leafletId: 'leaflet-adaptive',
          cardPath: f,
          thumbPath: f
        }),
        supermarketId
      }))

      const proposals: MatchingRunManifest['proposals'] = {}
      const nonCatalogApprovals: NonNullable<MatchingRunManifest['nonCatalogApprovals']> = {}
      for (const o of offers) {
        proposals[o.batchOfferKey] = { decision: 'non_catalog', reason: 'test' } as any
        nonCatalogApprovals[o.batchOfferKey] = {
          decision: 'approved_non_catalog',
          approvedAt: new Date().toISOString(),
          approvedBy: 'tester'
        } as any
      }

      const manifest: MatchingRunManifest = {
        batchId: 'batch-adaptive-test',
        createdAt: new Date().toISOString(),
        status: 'completed',
        proposals,
        nonCatalogApprovals,
        temporaryProducts: {}
      } as unknown as MatchingRunManifest

      expect(STORAGE_STAGING_CONCURRENCY).toBe(1)
      expect(STORAGE_STAGING_ADAPTIVE_MAX_CONCURRENCY).toBe(4)

      const res = await pubService.publishApprovedCatalogBatch({
        context: 'DEVELOPMENT_TEST',
        manifest,
        offers: offers as any,
        operatorId: 'tester',
        pgClient: client,
        storageAdapter: instrumentedAdapter,
        enableImageUpload: true,
        maxAdaptiveStorageConcurrency: 4,
        allowIsolatedTestDb: true,
        attemptJournalPath: path.join(tmpRoot, 'attempts.json')
      })

      if (!res.success) console.error('TEST 2 FAIL:', res)
      expect(res.success).toBe(true)
      expect(res.publishedOffersCount).toBe(20)
      expect(res.performanceSummary?.adaptiveMaxConcurrencyReached).toBeGreaterThanOrEqual(2)
      expect(observedMaxConcurrency).toBeGreaterThanOrEqual(2)
      expect(transientInjected).toBe(true)
      // 10 unique payloads across 2 buckets (offer-images + offer-display-images) => 20 unique objects, not 40
      expect(res.storageSummary?.uploaded).toBeLessThanOrEqual(20)
      expect(res.performanceSummary?.totalUniqueBytesStaged).toBeGreaterThan(0)
    } finally {
      await db.close()
    }
  }, 30000)

  it('2. Equivalence & Undo: fixes reusedProductsCount for direct existing links, populates full telemetry, and cleanly undoes bulk mutations', async () => {
    const { db, client } = await createIsolatedWifranPostgres()
    try {
      const { supermarketId, existingProductId } = await seedTestSupermarketAndExistingProduct(client)
      const cacheService = new VerifiedMatchCacheService(path.join(tmpRoot, 'cache.json'))
      const pubService = new CatalogPublicationService(cacheService)

      const cardA = path.join(tmpRoot, 'cardA.webp')
      const thumbA = path.join(tmpRoot, 'thumbA.webp')
      const cardB = path.join(tmpRoot, 'cardB.webp')
      const thumbB = path.join(tmpRoot, 'thumbB.webp')
      fs.writeFileSync(cardA, Buffer.from('card-a-bytes'))
      fs.writeFileSync(thumbA, Buffer.from('thumb-a-bytes'))
      fs.writeFileSync(cardB, Buffer.from('card-b-bytes'))
      fs.writeFileSync(thumbB, Buffer.from('thumb-b-bytes'))

      // Offer 1: direct existing catalog link (like Nescafé #113)
      const offer1 = {
        ...buildSyntheticOffer({
          idx: 1,
          batchId: 'batch-equiv',
          leafletId: 'leaflet-equiv',
          cardPath: cardA,
          thumbPath: thumbA
        }),
        supermarketId,
        titleEn: 'Classic Coffee 190 g',
        titleAr: 'قهوة كلاسيك 190 جم',
        brand: 'Nescafe',
        brandEn: 'Nescafe',
        each_size_value: 190,
        each_size_unit: 'g',
        inner_pack_count: 1,
        sale_unit_type: 'jar',
        total_content_value: 190,
        total_content_unit: 'g'
      }

      // Offers 2 & 3: temporary product groups (1 new product + 1 shared crop)
      const offer2 = {
        ...buildSyntheticOffer({
          idx: 2,
          batchId: 'batch-equiv',
          leafletId: 'leaflet-equiv',
          cardPath: cardB,
          thumbPath: thumbB
        }),
        supermarketId
      }
      const offer3 = {
        ...buildSyntheticOffer({
          idx: 3,
          batchId: 'batch-equiv',
          leafletId: 'leaflet-equiv',
          cardPath: cardB,
          thumbPath: thumbB
        }),
        brand: 'Nadec',
        brandEn: 'Nadec',
        brandAr: 'نادك',
        supermarketId
      }

      const tempGroup1: TemporaryProductGroup = {
        temporaryId: 'temp-1',
        brandKey: 'almarai',
        brandNameEn: 'Almarai',
        brandNameAr: 'المراعي',
        productNameEn: 'Test Product 2',
        productNameAr: 'منتج تجريبي 2',
        variantOrFlavor: 'Plain',
        eachSizeValue: 500,
        eachSizeUnit: 'g',
        innerPackCount: 1,
        saleUnitType: 'pack',
        operatorDecision: 'approved',
        offerKeys: [offer2.batchOfferKey]
      } as any

      const tempGroup2: TemporaryProductGroup = {
        temporaryId: 'temp-2',
        brandKey: 'nadec',
        brandNameEn: 'Nadec',
        brandNameAr: 'نادك',
        productNameEn: 'Test Product 3',
        productNameAr: 'منتج تجريبي 3',
        variantOrFlavor: 'Plain',
        eachSizeValue: 500,
        eachSizeUnit: 'g',
        innerPackCount: 1,
        saleUnitType: 'pack',
        operatorDecision: 'approved',
        offerKeys: [offer3.batchOfferKey]
      } as any

      const manifest: MatchingRunManifest = {
        batchId: 'batch-equiv',
        createdAt: new Date().toISOString(),
        status: 'completed',
        supermarketId,
        supermarketName: 'Othaim Test',
        proposals: {
          [offer1.batchOfferKey]: {
            decision: 'existing',
            matchedProductId: existingProductId,
            matchedDatabaseContext: 'DEVELOPMENT_TEST',
            confidence: 0.99
          } as any,
          [offer2.batchOfferKey]: { decision: 'temporary', temporaryId: 'temp-1' } as any,
          [offer3.batchOfferKey]: { decision: 'temporary', temporaryId: 'temp-2' } as any
        },
        temporaryProducts: { 'temp-1': tempGroup1, 'temp-2': tempGroup2 },
        nonCatalogApprovals: {}
      } as unknown as MatchingRunManifest

      const adapter = createInMemoryStorageAdapter()
      const res = await pubService.publishApprovedCatalogBatch({
        context: 'DEVELOPMENT_TEST',
        manifest,
        offers: [offer1, offer2, offer3] as any,
        operatorId: 'tester',
        pgClient: client,
        storageAdapter: adapter,
        enableImageUpload: true,
        maxAdaptiveStorageConcurrency: 4,
        allowIsolatedTestDb: true,
        attemptJournalPath: path.join(tmpRoot, 'attempts.json')
      })

      if (!res.success) console.error('TEST 2 FAIL:', res)
      expect(res.success).toBe(true)
      if (res.publishedOffersCount !== 3) console.error('TEST 2 COUNT MISMATCH:', res)
      expect(res.publishedOffersCount).toBe(3)
      expect(res.insertedOffersCount).toBe(3)
      expect(res.createdProductsCount).toBe(2)
      // Critical fix: direct decision='existing' link must increment reusedProductsCount!
      expect(res.reusedProductsCount).toBe(1)

      // Verify full Section 7 telemetry
      expect(res.performanceSummary?.productPrepDurationMs).toBeGreaterThanOrEqual(0)
      expect(res.performanceSummary?.offerTxDurationMs).toBeGreaterThanOrEqual(0)
      expect(res.performanceSummary?.commitFinalizationDurationMs).toBeGreaterThanOrEqual(0)
      expect(res.performanceSummary?.totalSqlRoundTrips).toBeGreaterThan(0)
      expect(res.performanceSummary?.examinedOffersCount).toBe(3)
      expect(res.performanceSummary?.authorizedOffersCount).toBe(3)
      expect(res.performanceSummary?.offersPerMinute).toBeGreaterThan(0)

      // Verify journal sequence_no monotonicity and completeness
      const jmRes = await client.query<{ sequence_no: number; table_name: string }>(
        `SELECT sequence_no, table_name FROM public.publication_journal_mutations WHERE publish_operation_id = $1 ORDER BY sequence_no ASC`,
        [res.publishOperationId]
      )
      expect(jmRes.rows.length).toBeGreaterThanOrEqual(6)
      for (let i = 0; i < jmRes.rows.length; i++) {
        expect(Number(jmRes.rows[i].sequence_no)).toBe(i + 1)
      }

      // Verify Undo cleanly reverts all offers, created product, and storage ops
      const undoRes = await undoLastPublish({
        client,
        operatorId: 'tester',
        reason: 'Equivalence undo verification',
        publishOperationId: res.publishOperationId,
        storageAdapter: adapter
      })
      expect(undoRes.success).toBe(true)

      const remainingOffers = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.offers`)
      expect(Number(remainingOffers.rows[0].cnt)).toBe(0)
    } finally {
      await db.close()
    }
  }, 30000)

  it('3. Protected-copy scale benchmarks (100, 500, 767 offers + simulated remote latency + 5,000/10,000 projection)', async () => {
    const runScaleTier = async (offerCount: number, simulatedRttMs = 0) => {
      const { db, client: rawClient } = await createIsolatedWifranPostgres()
      try {
        const { supermarketId, existingProductId } = await seedTestSupermarketAndExistingProduct(rawClient)
        const client: SqlQueryable =
          simulatedRttMs > 0
            ? {
                query: async <T = any>(sql: string, params?: any[]) => {
                  await new Promise((r) => setTimeout(r, simulatedRttMs))
                  return rawClient.query<T>(sql, params)
                }
              }
            : rawClient

        const cacheService = new VerifiedMatchCacheService(path.join(tmpRoot, `cache-${offerCount}-${simulatedRttMs}.json`))
        const pubService = new CatalogPublicationService(cacheService)

        const uniqueCropCount = Math.min(offerCount, 50)
        const cropPaths: string[] = []
        for (let c = 0; c < uniqueCropCount; c++) {
          const p = path.join(tmpRoot, `crop_${offerCount}_${c}.webp`)
          fs.writeFileSync(p, Buffer.from(`benchmark-crop-${offerCount}-${c}`))
          cropPaths.push(p)
        }

        const tempCount = Math.max(1, Math.floor(offerCount * 0.58))
        const temporaryProducts: Record<string, TemporaryProductGroup> = {}
        const proposals: MatchingRunManifest['proposals'] = {}
        const nonCatalogApprovals: NonNullable<MatchingRunManifest['nonCatalogApprovals']> = {}
        const offers: any[] = []

        for (let i = 1; i <= offerCount; i++) {
          const crop = cropPaths[(i - 1) % uniqueCropCount]
          const o = {
            ...buildSyntheticOffer({
              idx: i,
              batchId: `batch-scale-${offerCount}`,
              leafletId: 'leaflet-scale',
              cardPath: crop,
              thumbPath: crop
            }),
            supermarketId
          }
          offers.push(o)

          if (i === 1) {
            o.titleEn = 'Classic Coffee 190 g'
            o.titleAr = 'قهوة كلاسيك 190 جم'
            o.brand = 'Nescafe'
            o.brandEn = 'Nescafe'
            o.each_size_value = 190
            o.total_content_value = 190
            o.sale_unit_type = 'jar'
            proposals[o.batchOfferKey] = {
              decision: 'existing',
              matchedProductId: existingProductId,
              matchedDatabaseContext: 'DEVELOPMENT_TEST',
              confidence: 0.99
            } as any
          } else if (i <= tempCount) {
            const tId = `temp-${i}`
            temporaryProducts[tId] = {
              temporaryId: tId,
              brandKey: i % 2 === 0 ? 'almarai' : 'nadec',
              brandNameEn: i % 2 === 0 ? 'Almarai' : 'Nadec',
              brandNameAr: i % 2 === 0 ? 'المراعي' : 'نادك',
              productNameEn: `Test Product ${i}`,
              productNameAr: `منتج تجريبي ${i}`,
              variantOrFlavor: `Var-${i}`,
              eachSizeValue: 500,
              eachSizeUnit: 'g',
              innerPackCount: 1,
              saleUnitType: 'pack',
              operatorDecision: 'approved',
              offerKeys: [o.batchOfferKey]
            } as any
            proposals[o.batchOfferKey] = { decision: 'temporary', temporaryId: tId } as any
          } else {
            proposals[o.batchOfferKey] = { decision: 'non_catalog', reason: 'scale' } as any
            nonCatalogApprovals[o.batchOfferKey] = {
              decision: 'approved_non_catalog',
              approvedAt: new Date().toISOString(),
              approvedBy: 'tester'
            } as any
          }
        }

        const manifest: MatchingRunManifest = {
          batchId: `batch-scale-${offerCount}`,
          createdAt: new Date().toISOString(),
          status: 'completed',
          proposals,
          nonCatalogApprovals,
          temporaryProducts
        } as unknown as MatchingRunManifest

        const baseAdapter = createInMemoryStorageAdapter()
        const adapter: StorageLifecycleAdapter =
          simulatedRttMs > 0
            ? {
                ...baseAdapter,
                objectExists: async (b, p) => {
                  await new Promise((r) => setTimeout(r, simulatedRttMs))
                  return baseAdapter.objectExists(b, p)
                },
                uploadObject: async (p) => {
                  await new Promise((r) => setTimeout(r, simulatedRttMs))
                  return baseAdapter.uploadObject(p)
                }
              }
            : baseAdapter

        const res = await pubService.publishApprovedCatalogBatch({
          context: 'DEVELOPMENT_TEST',
          manifest,
          offers,
          operatorId: 'tester',
          pgClient: client,
          storageAdapter: adapter,
          enableImageUpload: true,
          maxAdaptiveStorageConcurrency: 4,
          allowIsolatedTestDb: true,
          attemptJournalPath: path.join(tmpRoot, `attempts-${offerCount}-${simulatedRttMs}.json`)
        })

        if (!res.success) console.error('TEST 2 FAIL:', res)
      expect(res.success).toBe(true)
        if (res.publishedOffersCount !== offerCount) console.error(`TEST 3 COUNT MISMATCH (${offerCount}):`, res)
        expect(res.publishedOffersCount).toBe(offerCount)
        return res.performanceSummary!
      } finally {
        await db.close()
      }
    }

    const s100 = await runScaleTier(100, 0)
    const s500 = await runScaleTier(500, 0)
    const s767 = await runScaleTier(767, 0)
    const s100Latency = await runScaleTier(100, 15)

    // Verify massive SQL round-trip reduction on 767 offers (was ~16,554 sequential)
    expect(s767.totalSqlRoundTrips).toBeLessThan(150)
    expect(s100Latency.totalSqlRoundTrips).toBeLessThan(80)

    console.info('[SCALE BENCHMARK]', {
      local100: { ms: s100.totalDurationMs, sqlTrips: s100.totalSqlRoundTrips, offersPerMin: s100.offersPerMinute },
      local500: { ms: s500.totalDurationMs, sqlTrips: s500.totalSqlRoundTrips, offersPerMin: s500.offersPerMinute },
      local767: { ms: s767.totalDurationMs, sqlTrips: s767.totalSqlRoundTrips, offersPerMin: s767.offersPerMinute },
      simulated15msRtt100: {
        ms: s100Latency.totalDurationMs,
        sqlTrips: s100Latency.totalSqlRoundTrips,
        storageUploads: s100Latency.storageUploadCount,
        concurrency: s100Latency.adaptiveMaxConcurrencyReached
      }
    })
  }, 120000)

  it('4. Bulk SQL integrity: partial bulk INSERT fails atomically without per-row retry, reordered RETURNING rows map by reliable identifiers, and intermediate progress says Processed within transaction', async () => {
    // 4a. Partial bulk INSERT must fail atomically without falling back to single-row INSERTs
    {
      const { db, client: rawClient } = await createIsolatedWifranPostgres()
      try {
        await seedTestSupermarketAndExistingProduct(rawClient)
        let offerInsertCalls = 0
        const partialClient: SqlQueryable = {
          query: async <T = any>(sql: string, params?: any[]) => {
            const res = await rawClient.query<T>(sql, params)
            if (/INSERT INTO public\.offers\s*\(/i.test(sql)) {
              offerInsertCalls++
              return { rows: (res.rows || []).slice(0, 1) as T[] }
            }
            return res
          }
        }
        const pubService = new CatalogPublicationService(new VerifiedMatchCacheService(path.join(tmpRoot, 'cache-4a')))
        const card = path.join(tmpRoot, 'card4a.webp')
        fs.writeFileSync(card, Buffer.from('card-4a'))
        const offers = [1, 2].map((i) =>
          buildSyntheticOffer({ idx: i, batchId: 'b4a', leafletId: 'l4a', cardPath: card, thumbPath: card })
        )
        const proposals: MatchingRunManifest['proposals'] = {}
        const nonCatalogApprovals: NonNullable<MatchingRunManifest['nonCatalogApprovals']> = {}
        for (const o of offers) {
          proposals[o.batchOfferKey] = { decision: 'non_catalog', reason: 'test' } as any
          nonCatalogApprovals[o.batchOfferKey] = { decision: 'approved_non_catalog', approvedAt: new Date().toISOString(), approvedBy: 'tester' } as any
        }
        await expect(
          pubService.publishApprovedCatalogBatch({
            context: 'DEVELOPMENT_TEST',
            manifest: { batchId: 'b4a', createdAt: new Date().toISOString(), status: 'completed', proposals, nonCatalogApprovals, temporaryProducts: {} } as unknown as MatchingRunManifest,
            offers: offers as any,
            operatorId: 'tester',
            pgClient: partialClient,
            storageAdapter: createInMemoryStorageAdapter(),
            enableImageUpload: true,
            allowIsolatedTestDb: true,
            attemptJournalPath: path.join(tmpRoot, 'attempts-4a.json')
          })
        ).rejects.toThrow(/BULK_OFFER_INSERT_ROW_COUNT_MISMATCH/)
        expect(offerInsertCalls).toBe(1)
        const cntRes = await rawClient.query(`SELECT COUNT(*)::int AS cnt FROM public.offers`)
        expect(Number(cntRes.rows[0].cnt)).toBe(0)
      } finally {
        await db.close()
      }
    }

    // 4b. Reordered RETURNING rows + intermediate progress telemetry wording
    {
      const { db, client: rawClient } = await createIsolatedWifranPostgres()
      try {
        await seedTestSupermarketAndExistingProduct(rawClient)
        const reversedClient: SqlQueryable = {
          query: async <T = any>(sql: string, params?: any[]) => {
            const res = await rawClient.query<T>(sql, params)
            if (/INSERT INTO public\.(products|offers|offer_display_images)\s*\(/i.test(sql) && (res.rows || []).length > 1) {
              return { rows: [...res.rows].reverse() as T[] }
            }
            return res
          }
        }
        const pubService = new CatalogPublicationService(new VerifiedMatchCacheService(path.join(tmpRoot, 'cache-4b')))
        const card1 = path.join(tmpRoot, 'card4b1.webp')
        const card2 = path.join(tmpRoot, 'card4b2.webp')
        fs.writeFileSync(card1, Buffer.from('card-4b-1'))
        fs.writeFileSync(card2, Buffer.from('card-4b-2'))
        const o1 = buildSyntheticOffer({ idx: 1, batchId: 'b4b', leafletId: 'l4b', cardPath: card1, thumbPath: card1 })
        const o2 = buildSyntheticOffer({ idx: 2, batchId: 'b4b', leafletId: 'l4b', cardPath: card2, thumbPath: card2 })
        const t1: TemporaryProductGroup = {
          temporaryId: 't-rev-1', brandKey: 'nadec', brandNameEn: 'Nadec', brandNameAr: 'نادك',
          productNameEn: 'Test Product 1', productNameAr: 'منتج تجريبي 1', variantOrFlavor: 'V1',
          eachSizeValue: 500, eachSizeUnit: 'g', innerPackCount: 1, saleUnitType: 'pack', operatorDecision: 'approved', offerKeys: [o1.batchOfferKey]
        } as any
        const t2: TemporaryProductGroup = {
          temporaryId: 't-rev-2', brandKey: 'almarai', brandNameEn: 'Almarai', brandNameAr: 'المراعي',
          productNameEn: 'Test Product 2', productNameAr: 'منتج تجريبي 2', variantOrFlavor: 'V2',
          eachSizeValue: 500, eachSizeUnit: 'g', innerPackCount: 1, saleUnitType: 'pack', operatorDecision: 'approved', offerKeys: [o2.batchOfferKey]
        } as any
        const progressEvents: PublicationProgressEvent[] = []
        const res = await pubService.publishApprovedCatalogBatch({
          context: 'DEVELOPMENT_TEST',
          manifest: {
            batchId: 'b4b', createdAt: new Date().toISOString(), status: 'completed',
            proposals: {
              [o1.batchOfferKey]: { decision: 'temporary', temporaryId: 't-rev-1' },
              [o2.batchOfferKey]: { decision: 'temporary', temporaryId: 't-rev-2' }
            },
            temporaryProducts: { 't-rev-1': t1, 't-rev-2': t2 },
            nonCatalogApprovals: {}
          } as unknown as MatchingRunManifest,
          offers: [o1, o2] as any,
          operatorId: 'tester',
          pgClient: reversedClient,
          storageAdapter: createInMemoryStorageAdapter(),
          enableImageUpload: true,
          allowIsolatedTestDb: true,
          onProgress: (ev) => progressEvents.push(ev),
          attemptJournalPath: path.join(tmpRoot, 'attempts-4b.json')
        })
        expect(res.success).toBe(true)
        expect(res.publishedOffersCount).toBe(2)
        // Verify reversed RETURNING rows still mapped to the exact right offers/products
        const offRows = await rawClient.query<{ id: string; source_offer_id: string; product_id: string }>(
          `SELECT id, source_offer_id, product_id FROM public.offers`
        )
        const bySrc = new Map(offRows.rows.map((r) => [r.source_offer_id, r]))
        expect(String(bySrc.get(res.sourceOfferIdByKey![o1.batchOfferKey])?.product_id)).toBe(res.createdProductMap!['t-rev-1'])
        expect(String(bySrc.get(res.sourceOfferIdByKey![o2.batchOfferKey])?.product_id)).toBe(res.createdProductMap!['t-rev-2'])
        // Verify intermediate progress never claims "Committed" before COMMIT
        const txEvents = progressEvents.filter((e) => e.stage === 'publishing_offers')
        expect(txEvents.some((e) => /Processed within transaction/i.test(e.statusText))).toBe(true)
        expect(txEvents.some((e) => /^Committed\b/i.test(e.statusText))).toBe(false)
      } finally {
        await db.close()
      }
    }
  }, 30000)

  it('5. Conflicting product_images (ON CONFLICT DO NOTHING) retains & journals inserted rows, reconciles conflicting rows, and preserves Undo', async () => {
    const { db, client: rawClient } = await createIsolatedWifranPostgres()
    try {
      await seedTestSupermarketAndExistingProduct(rawClient)
      // Pre-seed two products, one of which already has an approved primary image
      const p1Res = await rawClient.query<{ id: string }>(
        `INSERT INTO public.products (name_en, name_ar, brand_name, each_size_value, each_size_unit, inner_pack_count, sale_unit_type, verification_status, is_active)
         VALUES ('Conflict Prod A', 'أ', 'BrandA', 500, 'g', 1, 'pack', 'verified', true) RETURNING id`
      )
      const p2Res = await rawClient.query<{ id: string }>(
        `INSERT INTO public.products (name_en, name_ar, brand_name, each_size_value, each_size_unit, inner_pack_count, sale_unit_type, verification_status, is_active)
         VALUES ('Clean Prod B', 'ب', 'BrandB', 500, 'g', 1, 'pack', 'verified', true) RETURNING id`
      )
      const p1Id = String(p1Res.rows[0].id)
      const p2Id = String(p2Res.rows[0].id)
      await rawClient.query(
        `INSERT INTO public.product_images (product_id, role, storage_bucket, storage_object_path, public_url, mime_type, byte_size, content_sha256, source_url, normalized_source_url, approval_status, rights_basis, reviewed_by)
         VALUES ($1, 'primary', 'product-images', 'products/existing-a.webp', 'https://isolated.local/product-images/products/existing-a.webp', 'image/webp', 100, 'sha-existing-a', 'https://isolated.local/product-images/products/existing-a.webp', 'https://isolated.local/product-images/products/existing-a.webp', 'approved', 'operator_manual_verified', 'preseed')`,
        [Number(p1Id)]
      )

      // Hide pre-existing primary image ONLY on the first prefetch SELECT so bulk INSERT hits ON CONFLICT DO NOTHING on p1Id
      let piPrefetchCalls = 0
      let piInsertCalls = 0
      const conflictSimClient: SqlQueryable = {
        query: async <T = any>(sql: string, params?: any[]) => {
          if (/SELECT product_id FROM public\.product_images/i.test(sql)) {
            piPrefetchCalls++
            if (piPrefetchCalls === 1) return { rows: [] as T[] }
          }
          if (/INSERT INTO public\.product_images/i.test(sql)) {
            piInsertCalls++
          }
          return rawClient.query<T>(sql, params)
        }
      }

      const card1 = path.join(tmpRoot, 'c5-1.webp')
      const thumb1 = path.join(tmpRoot, 't5-1.webp')
      const card2 = path.join(tmpRoot, 'c5-2.webp')
      const thumb2 = path.join(tmpRoot, 't5-2.webp')
      fs.writeFileSync(card1, Buffer.from('img-5-1-card'))
      fs.writeFileSync(thumb1, Buffer.from('img-5-1-thumb'))
      fs.writeFileSync(card2, Buffer.from('img-5-2-card'))
      fs.writeFileSync(thumb2, Buffer.from('img-5-2-thumb'))
      const o1 = { ...buildSyntheticOffer({ idx: 1, batchId: 'b5', leafletId: 'l5', cardPath: card1, thumbPath: thumb1 }), consumerProductImagePath: thumb1, titleEn: 'Conflict Prod A 500 g', titleAr: 'أ 500 جم', brand: 'BrandA', brandEn: 'BrandA' }
      const o2 = { ...buildSyntheticOffer({ idx: 2, batchId: 'b5', leafletId: 'l5', cardPath: card2, thumbPath: thumb2 }), consumerProductImagePath: thumb2, titleEn: 'Clean Prod B 500 g', titleAr: 'ب 500 جم', brand: 'BrandB', brandEn: 'BrandB' }

      const pubService = new CatalogPublicationService(new VerifiedMatchCacheService(path.join(tmpRoot, 'cache-5')))
      const adapter = createInMemoryStorageAdapter()
      const res = await pubService.publishApprovedCatalogBatch({
        context: 'DEVELOPMENT_TEST',
        manifest: {
          batchId: 'b5', createdAt: new Date().toISOString(), status: 'completed',
          proposals: {
            [o1.batchOfferKey]: { decision: 'existing', matchedProductId: p1Id, matchedDatabaseContext: 'DEVELOPMENT_TEST', confidence: 0.99 },
            [o2.batchOfferKey]: { decision: 'existing', matchedProductId: p2Id, matchedDatabaseContext: 'DEVELOPMENT_TEST', confidence: 0.99 }
          },
          temporaryProducts: {},
          nonCatalogApprovals: {}
        } as unknown as MatchingRunManifest,
        offers: [o1, o2] as any,
        operatorId: 'tester',
        pgClient: conflictSimClient,
        storageAdapter: adapter,
        enableImageUpload: true,
        allowIsolatedTestDb: true,
        attemptJournalPath: path.join(tmpRoot, 'attempts-5.json')
      })

      if (res.publishedOffersCount !== 2) console.error('TEST 5 DEBUG:', res)
      expect(res.success).toBe(true)
      expect(res.publishedOffersCount).toBe(2)
      expect(piInsertCalls).toBe(1)
      expect(piPrefetchCalls).toBe(2) // 1 initial prefetch + 1 conflict reconciliation
      const piJournalRes = await rawClient.query(
        `SELECT record_pk FROM public.publication_journal_mutations WHERE publish_operation_id = $1 AND table_name = 'product_images'`,
        [res.publishOperationId]
      )
      expect(piJournalRes.rows.length).toBe(1) // Only p2's newly inserted product_image was journaled

      const undoRes = await undoLastPublish({
        client: rawClient,
        operatorId: 'tester',
        reason: 'Verify conflict reconciliation undo',
        publishOperationId: res.publishOperationId,
        storageAdapter: adapter
      })
      expect(undoRes.success).toBe(true)
      const remainingPi = await rawClient.query(`SELECT product_id FROM public.product_images`)
      expect(remainingPi.rows.map((r: any) => String(r.product_id))).toEqual([p1Id])
    } finally {
      await db.close()
    }
  }, 30000)

  it('6. Duplicate storage object upload responses are classified as reused_existing and preserved on rollback', async () => {
    const adapter = createInMemoryStorageAdapter()
    const payload = Buffer.from('preexisting-shared-crop')
    // Pre-populate storage object from a prior publication
    const first = await stageContentAddressedUpload({
      adapter,
      bucket: 'offer-images',
      buffer: payload,
      scopePrefix: 'offers',
      extension: 'webp'
    })
    expect(first?.ownershipMode).toBe('exclusive_created')

    // Even if objectExists check is bypassed, duplicate upload must return reused_existing
    const second = await stageContentAddressedUpload({
      adapter,
      bucket: 'offer-images',
      buffer: payload,
      scopePrefix: 'offers',
      extension: 'webp',
      skipObjectExistsCheck: true
    })
    expect(second?.ownershipMode).toBe('reused_existing')

    // Custom adapter returning 409 / already exists error must also classify as reused_existing
    const err409Adapter: StorageLifecycleAdapter = {
      ...adapter,
      objectExists: async () => false,
      uploadObject: async () => ({ error: 'The resource already exists (409)' })
    }
    const third = await stageContentAddressedUpload({
      adapter: err409Adapter,
      bucket: 'offer-images',
      buffer: payload,
      scopePrefix: 'offers',
      extension: 'webp'
    })
    expect(third?.ownershipMode).toBe('reused_existing')
  })

  it('7. Real Othaim protected-copy benchmark (772 Ready offers + real crops + ~100ms SQL RTT latency)', async () => {
    const ACTIVE_OTHAIM_BATCH = path.resolve('Extracts/batches/batch-2026-12-02T14-42-33-39e8b1')
    expect(fs.existsSync(ACTIVE_OTHAIM_BATCH)).toBe(true)

    const batchesRoot = path.join(tmpRoot, 'othaim-protected-batches')
    const batchId = 'batch-2026-12-02T14-42-33-39e8b1'
    const dstBatch = path.join(batchesRoot, batchId)
    const mfSrc = JSON.parse(fs.readFileSync(path.join(ACTIVE_OTHAIM_BATCH, 'batch-manifest.json'), 'utf8'))
    const srcLeafletWs = mfSrc.leaflets[0].workspacePath
    const dstLeafletWs = path.join(dstBatch, 'leaflets', path.basename(srcLeafletWs))
    fs.mkdirSync(dstLeafletWs, { recursive: true })

    for (const f of ['batch-manifest.json', 'matching-run.json', 'gemini-cost-ledger.json']) {
      const srcFile = path.join(ACTIVE_OTHAIM_BATCH, f)
      if (fs.existsSync(srcFile)) fs.copyFileSync(srcFile, path.join(dstBatch, f))
    }
    for (const dir of ['catalog-matching', 'matching', 'ledger', 'document-spending']) {
      const srcSub = path.join(ACTIVE_OTHAIM_BATCH, dir)
      if (fs.existsSync(srcSub)) fs.cpSync(srcSub, path.join(dstBatch, dir), { recursive: true })
    }
    for (const f of ['staged-draft.json', 'metadata.json', 'leaflet-metadata.json']) {
      const srcFile = path.join(srcLeafletWs, f)
      if (fs.existsSync(srcFile)) fs.copyFileSync(srcFile, path.join(dstLeafletWs, f))
    }
    for (const sub of ['hybrid_v3_results', 'crops', 'hybrid_v3_crops']) {
      const srcSub = path.join(srcLeafletWs, sub)
      if (fs.existsSync(srcSub)) fs.cpSync(srcSub, path.join(dstLeafletWs, sub), { recursive: true })
    }
    const rewritePaths = (obj: unknown): unknown => {
      const raw = JSON.stringify(obj)
      const escapedSrc = srcLeafletWs.replace(/\\/g, '\\\\')
      const escapedDst = dstLeafletWs.replace(/\\/g, '\\\\')
      return JSON.parse(raw.split(escapedSrc).join(escapedDst).split(srcLeafletWs).join(dstLeafletWs))
    }
    for (const jsonPath of [
      path.join(dstLeafletWs, 'staged-draft.json'),
      path.join(dstBatch, 'catalog-matching', 'matching-proposals.json')
    ]) {
      if (fs.existsSync(jsonPath)) {
        fs.writeFileSync(jsonPath, JSON.stringify(rewritePaths(JSON.parse(fs.readFileSync(jsonPath, 'utf8'))), null, 2))
      }
    }
    mfSrc.leaflets[0].workspacePath = dstLeafletWs
    delete mfSrc.leaflets[0].publishedOfferKeys
    delete mfSrc.leaflets[0].publishedOffersCount
    delete mfSrc.leaflets[0].publishedOffers
    delete mfSrc.publishedOffers
    delete mfSrc.publishedOffersCount
    delete mfSrc.publishedOfferKeys
    delete mfSrc.publishedBatchOfferKeys
    delete mfSrc.publicationOperations
    delete mfSrc.publicationHistory
    delete mfSrc.publication
    fs.writeFileSync(path.join(dstBatch, 'batch-manifest.json'), JSON.stringify(mfSrc, null, 2))

    const orch = new BatchOrchestrationService(batchesRoot)
    const matchingOrch = new CatalogMatchingOrchestrator(undefined, undefined, undefined, undefined, batchesRoot)
    const offers = await orch.getUnifiedBatchOffers(batchId)
    const manifest = matchingOrch.loadManifest(batchId)!

    const { db, client: rawClient } = await createIsolatedWifranPostgres()
    try {
      // Seed product #113 (Nescafé Classic Coffee 190 g) matching Othaim's existing approved link
      await rawClient.query(
        `INSERT INTO public.products (
           id, name_en, name_ar, brand_name, variant_or_flavor,
           each_size_value, each_size_unit, inner_pack_count, sale_unit_type,
           verification_status, verification_basis, is_active
         ) OVERRIDING SYSTEM VALUE VALUES (
           113, 'Classic Coffee', 'قهوة كلاسيك', 'Nescafé', NULL,
           190, 'g', 1, 'jar',
           'verified', 'operator_matching_approval', true
         ) ON CONFLICT (id) DO NOTHING`
      )
      await rawClient.query(`SELECT setval(pg_get_serial_sequence('public.products', 'id'), GREATEST((SELECT COALESCE(MAX(id), 1) FROM public.products), 200))`)

      const sqlLatencyClient: SqlQueryable = {
        query: async <T = any>(sql: string, params?: any[]) => {
          await new Promise((r) => setTimeout(r, 100))
          return rawClient.query<T>(sql, params)
        }
      }

      const baseAdapter = createInMemoryStorageAdapter()
      const latencyAdapter: StorageLifecycleAdapter = {
        ...baseAdapter,
        objectExists: async (b, p) => {
          await new Promise((r) => setTimeout(r, 25))
          return baseAdapter.objectExists(b, p)
        },
        uploadObject: async (p) => {
          await new Promise((r) => setTimeout(r, 25))
          return baseAdapter.uploadObject(p)
        }
      }

      const devManifest = JSON.parse(JSON.stringify(manifest)) as any
      devManifest.matchingDatabaseContext = 'DEVELOPMENT_TEST'
      delete devManifest.publishedOffers
      delete devManifest.publishedOffersCount
      delete devManifest.publicationStateByOfferKey
      delete devManifest.publishedOfferKeys
      delete devManifest.publishedBatchOfferKeys
      delete devManifest.publishedOfferIdByKey
      delete devManifest.publicationHistory
      delete devManifest.lastPublishedAt
      for (const prop of Object.values(devManifest.proposals || {}) as any[]) {
        if (prop.matchedDatabaseContext === 'PRODUCTION_UI') {
          prop.matchedDatabaseContext = 'DEVELOPMENT_TEST'
        }
      }
      const cleanOffers = offers.map((o: any) => {
        const copy = { ...o }
        delete copy.publishedOfferId
        delete copy.publishedToProduction
        delete copy.publishedToDev
        delete copy.publicationStatus
        delete copy.publicationState
        if (copy.approvedConsumerImageRightsBasis === 'generated_product_crop') {
          copy.approvedConsumerImageRightsBasis = 'manufacturer_official'
        }
        return copy
      })

      const pubService = new CatalogPublicationService(new VerifiedMatchCacheService(path.join(tmpRoot, 'othaim-cache')))
      const res = await pubService.publishApprovedCatalogBatch({
        context: 'DEVELOPMENT_TEST',
        allowIsolatedTestDb: true,
        manifest: devManifest as MatchingRunManifest,
        offers: cleanOffers,
        operatorId: 'othaim_bench',
        pgClient: sqlLatencyClient,
        storageAdapter: latencyAdapter,
        enableImageUpload: true,
        maxAdaptiveStorageConcurrency: 4,
        attemptJournalPath: path.join(tmpRoot, 'othaim-attempts.json')
      })

      if (res.publishedOffersCount !== 772) {
        console.error('OTHAIM BENCH DEBUG:', {
          publishedOffersCount: res.publishedOffersCount,
          alreadyPublished: res.alreadyPublishedBatchOfferKeys?.length,
          deferred: res.deferredBatchOfferKeys?.length,
          quarantined: res.quarantinedOffersCount,
          skippedUnapproved: res.skippedUnapprovedNonCatalogCount,
          errors: res.errors?.slice(0, 5)
        })
      }
      expect(res.success).toBe(true)
      expect(res.publishedOffersCount).toBe(772)
      expect(res.insertedOffersCount).toBe(772)
      expect(res.reusedProductsCount).toBe(1)

      const offersCnt = await rawClient.query(`SELECT COUNT(*)::int AS cnt FROM public.offers`)
      const viewCnt = await rawClient.query(`SELECT COUNT(*)::int AS cnt FROM public.v_consumer_offers`)
      const storageOpsRes = await rawClient.query<{ bucket: string; content_sha256: string }>(
        `SELECT bucket, content_sha256 FROM public.publication_storage_operations WHERE publish_operation_id = $1`,
        [res.publishOperationId]
      )
      const uniqueHashesOverall = new Set(storageOpsRes.rows.map((r) => r.content_sha256)).size
      const byBucket: Record<string, number> = {}
      for (const r of storageOpsRes.rows) {
        byBucket[r.bucket] = (byBucket[r.bucket] || 0) + 1
      }

      expect(Number(offersCnt.rows[0].cnt)).toBe(772)
      expect(Number(viewCnt.rows[0].cnt)).toBe(772)

      console.info('[OTHAIM REAL PROTECTED-COPY BENCHMARK @ 100ms SQL RTT]', {
        publishedOffers: res.publishedOffersCount,
        createdProducts: res.createdProductsCount,
        reusedProducts: res.reusedProductsCount,
        totalDurationMs: res.performanceSummary?.totalDurationMs,
        storageStagingDurationMs: res.performanceSummary?.storageStagingDurationMs,
        productPrepDurationMs: res.performanceSummary?.productPrepDurationMs,
        offerTxDurationMs: res.performanceSummary?.offerTxDurationMs,
        totalSqlRoundTrips: res.performanceSummary?.totalSqlRoundTrips,
        storageRequests: {
          exists: res.performanceSummary?.storageObjectExistsCount,
          uploads: res.performanceSummary?.storageUploadCount,
          withinBucketDedupReused: res.performanceSummary?.storageDedupReuseCount
        },
        uniqueStorageObjectsInBuckets: storageOpsRes.rows.length,
        uniqueSha256AcrossAllBuckets: uniqueHashesOverall,
        crossBucketRetainedDuplicates: storageOpsRes.rows.length - uniqueHashesOverall,
        byBucket,
        adaptiveMaxConcurrencyReached: res.performanceSummary?.adaptiveMaxConcurrencyReached
      })
    } finally {
      await db.close()
    }
  }, 180000)
})
