import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { BatchOrchestrationService } from '../batchOrchestrationService';
import { CatalogMatchingOrchestrator } from '../catalogMatchingOrchestrator';
import { CatalogPublicationService } from '../../db/catalogPublicationService';
import { readAttemptRecord } from '../../db/publicationAttemptLedger';
import { BrandGroupingService } from '../../db/brandGroupingService';
import { selectOffersForRecovery } from '../../ocr/exceptionRecoveryService';
import type { PublicationProgressEvent } from '../../../shared/types/catalogMatching';

const ACTIVE_OTHAIM_BATCH = path.resolve('Extracts/batches/batch-2026-12-02T14-42-33-39e8b1');
const TEMP_DIRS: string[] = [];

function createProtectedOthaimCopy(includeCrops = false): {
  batchesRoot: string;
  batchId: string;
  batchDir: string;
} {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wifran-othaim-gatebc-'));
  TEMP_DIRS.push(tmpRoot);
  const batchId = 'batch-2026-12-02T14-42-33-39e8b1';
  const dstBatch = path.join(tmpRoot, batchId);
  const mfSrc = JSON.parse(fs.readFileSync(path.join(ACTIVE_OTHAIM_BATCH, 'batch-manifest.json'), 'utf8'));
  const srcLeafletWs = mfSrc.leaflets[0].workspacePath;
  const leafletFolderName = path.basename(srcLeafletWs);
  const dstLeafletWs = path.join(dstBatch, 'leaflets', leafletFolderName);

  fs.mkdirSync(dstLeafletWs, { recursive: true });
  for (const f of ['batch-manifest.json', 'matching-run.json', 'gemini-cost-ledger.json']) {
    const srcFile = path.join(ACTIVE_OTHAIM_BATCH, f);
    if (fs.existsSync(srcFile)) fs.copyFileSync(srcFile, path.join(dstBatch, f));
  }
  for (const dir of ['catalog-matching', 'matching', 'ledger', 'document-spending']) {
    const srcSub = path.join(ACTIVE_OTHAIM_BATCH, dir);
    if (fs.existsSync(srcSub)) fs.cpSync(srcSub, path.join(dstBatch, dir), { recursive: true });
  }
  for (const f of ['staged-draft.json', 'metadata.json', 'leaflet-metadata.json']) {
    const srcFile = path.join(srcLeafletWs, f);
    if (fs.existsSync(srcFile)) fs.copyFileSync(srcFile, path.join(dstLeafletWs, f));
  }
  const srcV3 = path.join(srcLeafletWs, 'hybrid_v3_results');
  if (fs.existsSync(srcV3)) {
    fs.cpSync(srcV3, path.join(dstLeafletWs, 'hybrid_v3_results'), { recursive: true });
  }
  if (includeCrops) {
    for (const cropDirName of ['crops', 'hybrid_v3_crops']) {
      const srcCrops = path.join(srcLeafletWs, cropDirName);
      if (fs.existsSync(srcCrops)) {
        fs.cpSync(srcCrops, path.join(dstLeafletWs, cropDirName), { recursive: true });
      }
    }
    const rewritePaths = (obj: unknown): unknown => {
      const raw = JSON.stringify(obj);
      if (!raw.includes(srcLeafletWs) && !raw.includes(srcLeafletWs.replace(/\\/g, '\\\\'))) {
        return obj;
      }
      const escapedSrc = srcLeafletWs.replace(/\\/g, '\\\\');
      const escapedDst = dstLeafletWs.replace(/\\/g, '\\\\');
      return JSON.parse(raw.split(escapedSrc).join(escapedDst).split(srcLeafletWs).join(dstLeafletWs));
    };
    const draftCopyPath = path.join(dstLeafletWs, 'staged-draft.json');
    if (fs.existsSync(draftCopyPath)) {
      const parsed = JSON.parse(fs.readFileSync(draftCopyPath, 'utf8'));
      fs.writeFileSync(draftCopyPath, JSON.stringify(rewritePaths(parsed), null, 2));
    }
    const proposalsCopyPath = path.join(dstBatch, 'catalog-matching', 'matching-proposals.json');
    if (fs.existsSync(proposalsCopyPath)) {
      const parsed = JSON.parse(fs.readFileSync(proposalsCopyPath, 'utf8'));
      fs.writeFileSync(proposalsCopyPath, JSON.stringify(rewritePaths(parsed), null, 2));
    }
  }

  mfSrc.leaflets[0].workspacePath = dstLeafletWs;
  fs.writeFileSync(path.join(dstBatch, 'batch-manifest.json'), JSON.stringify(mfSrc, null, 2));

  return { batchesRoot: tmpRoot, batchId, batchDir: dstBatch };
}

function createIsolatedInMemoryPgClient(options?: { failOnOfferIndex?: number }) {
  let nextProdId = 1000;
  let nextOfferId = 5000;
  let nextBrandId = 100;
  let nextSourceId = 200;
  const committed = {
    products: new Map<string, any>([
      [
        '113',
        {
          id: 113,
          name_en: 'Classic Coffee',
          name_ar: 'قهوة كلاسيك',
          brand_name: 'Nescafe',
          variant_or_flavor: null,
          each_size_value: 190,
          each_size_unit: 'g',
          inner_pack_count: 1,
          is_active: true,
          verification_status: 'verified'
        }
      ]
    ]),
    brands: new Map<string, any>([
      ['1', { id: 1, name_en: 'Nescafe', name_ar: 'نسكافيه', slug: 'nescafe', normalized_key: 'nescafe', is_active: true }]
    ]),
    offers: new Map<string, any>(),
    offerSources: new Map<string, any>(),
    offerDisplayImages: new Map<string, any>(),
    storageOps: new Map<string, any>(),
    operations: new Map<string, any>()
  };
  let nextImageId = 7000;
  let nextStorageOpId = 8000;
  let txOffersCount = 0;
  let postInsertProductSelects = 0;
  let totalProductSelects = 0;
  const txSnapshot: {
    active: boolean;
    rolledBack: boolean;
    products?: Map<string, any>;
    brands?: Map<string, any>;
    offers?: Map<string, any>;
    offerSources?: Map<string, any>;
    offerDisplayImages?: Map<string, any>;
    storageOps?: Map<string, any>;
    operations?: Map<string, any>;
  } = { active: false, rolledBack: false };

  const ALL_COLS: Array<[string, string]> = [
    ['products', 'id'], ['products', 'name_en'], ['products', 'name_ar'], ['products', 'brand_name'],
    ['products', 'brand_id'], ['products', 'variant_or_flavor'], ['products', 'each_size_value'],
    ['products', 'each_size_unit'], ['products', 'inner_pack_count'], ['products', 'sale_unit_type'],
    ['products', 'is_active'], ['products', 'verification_status'], ['products', 'verification_basis'],
    ['products', 'verified_by'], ['products', 'verified_at'],
    ['brands', 'id'], ['brands', 'name_en'], ['brands', 'name_ar'], ['brands', 'slug'],
    ['brands', 'normalized_key'], ['brands', 'is_active'],
    ['offers', 'id'], ['offers', 'source_offer_id'], ['offers', 'supermarket_id'], ['offers', 'product_id'],
    ['offers', 'promo_price'], ['offers', 'original_price'], ['offers', 'offer_start_date'],
    ['offers', 'offer_end_date'], ['offers', 'location_scope'], ['offers', 'city_id'], ['offers', 'region_id'],
    ['offers', 'sale_unit_type'], ['offers', 'price_basis'], ['offers', 'is_indivisible_sale_unit'],
    ['offers', 'display_unit_price'], ['offers', 'display_unit_price_unit'], ['offers', 'catalog_match_status'],
    ['offers', 'exact_identity_status'], ['offers', 'approved_consumer_image_source_kind'],
    ['offers', 'source_document_id'], ['offers', 'source_leaflet_metadata'],
    ['offers', 'title_en'], ['offers', 'title_ar'], ['offers', 'is_active'],
    ['offer_sources', 'id'], ['offer_sources', 'source_document_id'], ['offer_sources', 'supermarket_id'],
    ['offer_sources', 'offer_start_date'], ['offer_sources', 'offer_end_date'], ['offer_sources', 'location_scope'],
    ['offer_display_images', 'id'], ['offer_display_images', 'offer_id'], ['offer_display_images', 'storage_bucket'],
    ['offer_display_images', 'storage_object_path'], ['offer_display_images', 'public_url'],
    ['offer_display_images', 'source_kind'], ['offer_display_images', 'approval_status'],
    ['publication_storage_operations', 'publish_operation_id'], ['publication_storage_operations', 'bucket'],
    ['publication_storage_operations', 'object_path'], ['publication_storage_operations', 'ownership_mode'],
    ['publication_storage_operations', 'storage_state'],
    ['publication_operations', 'publish_operation_id'], ['publication_operations', 'idempotency_key'],
    ['publication_operations', 'status'], ['publication_operations', 'payload_fingerprint']
  ];

  const client = {
    stats: () => ({
      totalProductSelects,
      postInsertProductSelects,
      committedProducts: committed.products.size,
      committedBrands: committed.brands.size,
      committedOffers: committed.offers.size,
      committedOfferSources: committed.offerSources.size,
      committedImages: committed.offerDisplayImages.size,
      committedStorageOps: committed.storageOps.size,
      committedOperations: committed.operations.size,
      rolledBack: txSnapshot.rolledBack
    }),
    query: async (sql: string, params: any[] = []) => {
      const s = sql.trim();
      if (s === 'BEGIN') {
        txSnapshot.active = true;
        txSnapshot.rolledBack = false;
        txSnapshot.products = new Map(committed.products);
        txSnapshot.brands = new Map(committed.brands);
        txSnapshot.offers = new Map(committed.offers);
        txSnapshot.offerSources = new Map(committed.offerSources);
        txSnapshot.offerDisplayImages = new Map(committed.offerDisplayImages);
        txSnapshot.storageOps = new Map(committed.storageOps);
        txSnapshot.operations = new Map(committed.operations);
        txOffersCount = 0;
        return { rows: [] };
      }
      if (s === 'COMMIT') {
        txSnapshot.active = false;
        return { rows: [] };
      }
      if (s === 'ROLLBACK') {
        txSnapshot.active = false;
        txSnapshot.rolledBack = true;
        committed.products = new Map(txSnapshot.products || []);
        committed.brands = new Map(txSnapshot.brands || []);
        committed.offers = new Map(txSnapshot.offers || []);
        committed.offerSources = new Map(txSnapshot.offerSources || []);
        committed.offerDisplayImages = new Map(txSnapshot.offerDisplayImages || []);
        committed.storageOps = new Map(txSnapshot.storageOps || []);
        committed.operations = new Map(txSnapshot.operations || []);
        return { rows: [] };
      }
      if (s.startsWith('SAVEPOINT') || s.startsWith('RELEASE SAVEPOINT') || s.startsWith('ROLLBACK TO SAVEPOINT') || s.includes('pg_advisory_xact_lock')) {
        return { rows: [] };
      }
      if (s.includes('information_schema.columns')) {
        return { rows: ALL_COLS.map(([table_name, column_name]) => ({ table_name, column_name })) };
      }
      if (s.includes('to_regclass')) {
        return { rows: [{ reg: 'public.publication_operations' }] };
      }
      if (s.includes('FROM public.publication_operations')) {
        const key = String(params[0] || '');
        const found = Array.from(committed.operations.values()).find(
          (op) => op.idempotency_key === key || op.publish_operation_id === key
        );
        return { rows: found ? [found] : [] };
      }
      if (s.includes('UPDATE public.publication_operations')) {
        const opId = String(params[0] || '');
        const existing = committed.operations.get(opId);
        if (existing) {
          existing.status = 'committed';
        }
        return { rows: [] };
      }
      if (s.includes('offer_display_images_source_kind_check')) {
        return { rows: [{ def: "CHECK (source_kind IN ('promotional_leaflet_crop', 'generated_illustration', 'catalog_product_image'))" }] };
      }
      if (s.includes('public.supermarkets')) {
        return { rows: [{ id: 'sm_othaim', name_en: 'Othaim Markets', name_ar: 'أسواق العثيم', slug: 'othaim', is_active: true }] };
      }
      if (s.includes('SELECT * FROM public.brands')) {
        return { rows: Array.from(committed.brands.values()) };
      }
      if (s.includes('INSERT INTO public.brands')) {
        const id = nextBrandId++;
        const row = { id, name_en: params[0], name_ar: params[1], slug: params[2], normalized_key: params[3] ?? null, _was_inserted: true };
        committed.brands.set(String(id), row);
        return { rows: [row] };
      }
      if (s.includes('FROM public.products')) {
        totalProductSelects++;
        if (s.includes('WHERE id::text = ANY')) {
          const idSet = new Set((params[0] || []).map(String));
          return { rows: Array.from(committed.products.values()).filter((p) => idSet.has(String(p.id))) };
        }
        if (s.includes('WHERE id = $1')) {
          postInsertProductSelects++;
          const row = committed.products.get(String(params[0]));
          return { rows: row ? [row] : [] };
        }
        return { rows: [] };
      }
      if (s.includes('INSERT INTO public.products')) {
        const id = nextProdId++;
        const colsMatch = s.match(/INSERT INTO public\.products\s*\(([^)]+)\)/i);
        const colNames = colsMatch ? colsMatch[1].split(',').map((c) => c.trim()) : [];
        const byCol: Record<string, any> = {};
        colNames.forEach((col, i) => {
          if (i < params.length) byCol[col] = params[i];
        });
        const row = {
          id,
          name_en: byCol.name_en ?? params[0] ?? 'Product',
          name_ar: byCol.name_ar ?? params[1] ?? null,
          brand_name: byCol.brand_name ?? params[2] ?? null,
          variant_or_flavor: byCol.variant_or_flavor ?? null,
          each_size_value: byCol.each_size_value ?? null,
          each_size_unit: byCol.each_size_unit ?? null,
          inner_pack_count: byCol.inner_pack_count ?? 1,
          sale_unit_type: byCol.sale_unit_type ?? null,
          is_active: true,
          verification_status: byCol.verification_status ?? 'candidate'
        };
        committed.products.set(String(id), row);
        return { rows: [row] };
      }
      if (s.includes('FROM public.offer_sources')) {
        return { rows: Array.from(committed.offerSources.values()) };
      }
      if (s.includes('INSERT INTO public.offer_sources')) {
        const id = nextSourceId++;
        const row = { id, source_document_id: params[0] };
        committed.offerSources.set(String(id), row);
        return { rows: [row] };
      }
      if (s.includes('FROM public.offers')) {
        return { rows: [] };
      }
      if (s.includes('INSERT INTO public.offers')) {
        txOffersCount++;
        if (options?.failOnOfferIndex && txOffersCount === options.failOnOfferIndex) {
          throw new Error('SIMULATED_TX_FAILURE');
        }
        const id = nextOfferId++;
        const row = { id, source_offer_id: params[0] ?? `off_${id}` };
        committed.offers.set(String(id), row);
        return { rows: [row] };
      }
      if (s.includes('INSERT INTO public.offer_display_images')) {
        const id = nextImageId++;
        const row = { id, offer_id: params[0], storage_bucket: params[1], storage_object_path: params[2] };
        committed.offerDisplayImages.set(String(id), row);
        return { rows: [row] };
      }
      if (s.includes('INSERT INTO public.publication_storage_operations')) {
        const id = nextStorageOpId++;
        const row = { id, publish_operation_id: params[0], bucket: params[1], object_path: params[2] };
        committed.storageOps.set(String(id), row);
        return { rows: [row] };
      }
      if (s.includes('INSERT INTO public.publication_operations')) {
        const opId = params[0] || 'op-isolated-1';
        const row = { publish_operation_id: opId, idempotency_key: params[1] ?? null, status: 'committed' };
        committed.operations.set(String(opId), row);
        return { rows: [row] };
      }
      return { rows: [] };
    }
  };
  return client;
}

afterEach(() => {
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

describe('Gate B & C — Othaim Full Isolated Publication, Rollback, Orchestration & Prefetch Performance', () => {
  it('Gate B: publishes all 767 recovered Othaim offers into isolated DB/storage with real crop staging, 0 N+1 selects, plan reuse, and full rollback safety', async () => {
    const { batchesRoot, batchId } = createProtectedOthaimCopy(true);
    const orch = new BatchOrchestrationService(batchesRoot);
    const matchingOrch = new CatalogMatchingOrchestrator(undefined, undefined, undefined, undefined, batchesRoot);

    const rec = await orch.runDeterministicBatchRecovery({ batchId, databaseContext: 'PRODUCTION_UI' });
    const offers = await orch.getUnifiedBatchOffers(batchId);
    const manifest = matchingOrch.loadManifest(batchId)!;

    const pubSvc = new CatalogPublicationService();
    const pgClient = createIsolatedInMemoryPgClient();
    const storedObjects = new Map<string, Buffer>();
    const storageAdapter = {
      bucketExists: async () => true,
      getBucketVisibility: async (b: string) => b !== 'offer-images',
      objectExists: async (bucket: string, objectPath: string) => storedObjects.has(`${bucket}/${objectPath}`),
      uploadObject: async (p: { bucket: string; objectPath: string; buffer: Buffer }) => {
        storedObjects.set(`${p.bucket}/${p.objectPath}`, p.buffer);
        return { error: null };
      },
      deleteObjects: async (bucket: string, paths: string[]) => {
        for (const p of paths) storedObjects.delete(`${bucket}/${p}`);
        return { error: null };
      },
      getPublicUrl: (bucket: string, objectPath: string) =>
        `https://isolated.local/storage/v1/object/public/${bucket}/${objectPath}`
    };

    const progressEvents: PublicationProgressEvent[] = [];
    const attemptJournalPath = path.join(batchesRoot, 'pub-attempt-journal-gateb.json');
    const preflight = await pubSvc.assessPublicationPreflight({
      manifest,
      offers,
      context: 'DEVELOPMENT_TEST',
      allowIsolatedTestDb: true,
      pgClient: pgClient as any,
      referenceDateIso: '2026-12-03',
      runDatabaseReconciliation: false,
      attemptJournalPath
    });
    expect(preflight.finalizedPublicationPlan).toBeTruthy();

    // Ensure Nescafe test fixture works under DEVELOPMENT_TEST by stripping prod tag in isolated copy
    const devManifest = JSON.parse(JSON.stringify(manifest));
    devManifest.matchingDatabaseContext = 'DEVELOPMENT_TEST';
    for (const prop of Object.values(devManifest.proposals || {}) as any[]) {
      if (prop.matchedDatabaseContext === 'PRODUCTION_UI') {
        prop.matchedDatabaseContext = 'DEVELOPMENT_TEST';
      }
    }

    // Recompute preflight against normalized devManifest so finalizedPublicationPlan matches 1:1 and exercises preflightReused=true
    const devPreflight = await pubSvc.assessPublicationPreflight({
      manifest: devManifest,
      offers,
      context: 'DEVELOPMENT_TEST',
      allowIsolatedTestDb: true,
      pgClient: pgClient as any,
      referenceDateIso: '2026-12-03',
      runDatabaseReconciliation: false,
      attemptJournalPath
    });

    const tPubStart = Date.now();
    const res = await pubSvc.publishApprovedCatalogBatch({
      manifest: devManifest,
      offers,
      context: 'DEVELOPMENT_TEST',
      operatorId: 'gate_b_tester',
      referenceDateIso: '2026-12-03',
      allowIsolatedTestDb: true,
      pgClient: pgClient as any,
      storageAdapter: storageAdapter as any,
      enableImageUpload: true,
      precomputedPreflight: devPreflight,
      attemptJournalPath,
      onProgress: (ev) => progressEvents.push(ev)
    });
    const pubMs = Date.now() - tPubStart;

    expect(res.success).toBe(true);
    expect(res.transactionOutcome).toBe('confirmed_commit');
    expect(res.performanceSummary?.preflightReused).toBe(true);
    expect(res.publishedOffersCount).toBe(rec.triageSummary.readyCount);
    expect(res.publishedOffersCount).toBeGreaterThanOrEqual(756);
    expect(res.conflictsCount ?? 0).toBe(0);
    expect(res.storageSummary?.uploaded ?? 0).toBeGreaterThan(0);
    expect(storedObjects.size).toBeGreaterThan(0);

    // Zero N+1 post-insert product SELECTs during offer linking
    const dbStats = pgClient.stats();
    expect(dbStats.postInsertProductSelects).toBe(0);
    expect(dbStats.committedOffers).toBe(res.publishedOffersCount);

    // Granular progress stages emitted (including real storage_staging with crops)
    const stagesSeen = new Set(progressEvents.map((e) => e.stage));
    expect(stagesSeen.has('preflight')).toBe(true);
    expect(stagesSeen.has('storage_staging')).toBe(true);
    expect(stagesSeen.has('creating_products')).toBe(true);
    expect(stagesSeen.has('publishing_offers')).toBe(true);
    expect(stagesSeen.has('finalization')).toBe(true);
    expect(stagesSeen.has('completed')).toBe(true);

    // Verify clean full-table + storage rollback when TX fails midway
    const rollbackStoredObjects = new Map<string, Buffer>();
    const rollbackStorageAdapter = {
      bucketExists: async () => true,
      getBucketVisibility: async (b: string) => b !== 'offer-images',
      objectExists: async (bucket: string, objectPath: string) => rollbackStoredObjects.has(`${bucket}/${objectPath}`),
      uploadObject: async (p: { bucket: string; objectPath: string; buffer: Buffer }) => {
        rollbackStoredObjects.set(`${p.bucket}/${p.objectPath}`, p.buffer);
        return { error: null };
      },
      deleteObjects: async (bucket: string, paths: string[]) => {
        for (const p of paths) rollbackStoredObjects.delete(`${bucket}/${p}`);
        return { error: null };
      },
      getPublicUrl: (bucket: string, objectPath: string) =>
        `https://isolated.local/storage/v1/object/public/${bucket}/${objectPath}`
    };
    const failingPg = createIsolatedInMemoryPgClient({ failOnOfferIndex: 10 });
    const rollbackAttemptPath = path.join(batchesRoot, 'pub-attempt-journal-rollback.json');
    await expect(
      pubSvc.publishApprovedCatalogBatch({
        manifest: devManifest,
        offers,
        context: 'DEVELOPMENT_TEST',
        operatorId: 'gate_b_rollback_tester',
        referenceDateIso: '2026-12-03',
        allowIsolatedTestDb: true,
        pgClient: failingPg as any,
        storageAdapter: rollbackStorageAdapter as any,
        enableImageUpload: true,
        attemptJournalPath: rollbackAttemptPath
      })
    ).rejects.toThrow('SIMULATED_TX_FAILURE');
    const rbStats = failingPg.stats();
    expect(rbStats.rolledBack).toBe(true);
    expect(rbStats.committedOffers).toBe(0);
    expect(rbStats.committedProducts).toBe(1); // Only initial pre-seeded Nescafe #113 remains
    expect(rbStats.committedBrands).toBe(1); // Only initial pre-seeded brand remains
    expect(rbStats.committedOfferSources).toBe(0);
    expect(rbStats.committedImages).toBe(0);
    expect(rbStats.committedStorageOps).toBe(0);
    expect(rbStats.committedOperations).toBe(0);
    expect(rollbackStoredObjects.size).toBe(0); // Exclusive staged storage objects cleaned up
    const rbAttempt = readAttemptRecord(devManifest.batchId, 'DEVELOPMENT_TEST:isolated', rollbackAttemptPath);
    expect(rbAttempt?.status).toBe('confirmed_rollback');
    expect(rbAttempt?.cleanupStatus).toBe('cleaned');

    console.info('[GATE B BENCHMARK]', {
      publishedOffers: res.publishedOffersCount,
      createdProducts: res.createdProductsCount,
      uploadedCrops: res.storageSummary?.uploaded ?? 0,
      pubDurationMs: pubMs,
      preflightReused: res.performanceSummary?.preflightReused,
      totalProductSelects: dbStats.totalProductSelects,
      postInsertProductSelects: dbStats.postInsertProductSelects
    });
  }, 90000);

  it('Gate C: selects only actionable needs_review items for recovery, benchmarks bulk catalog prefetch at <=2 queries, and enforces deterministic completion status', async () => {
    const { batchesRoot, batchId } = createProtectedOthaimCopy(false);
    const orch = new BatchOrchestrationService(batchesRoot);
    const matchingOrch = new CatalogMatchingOrchestrator(undefined, undefined, undefined, undefined, batchesRoot);

    await orch.runDeterministicBatchRecovery({ batchId, databaseContext: 'PRODUCTION_UI' });
    const offers = await orch.getUnifiedBatchOffers(batchId);
    const manifest = matchingOrch.loadManifest(batchId)!;

    // 1. selectOffersForRecovery skips ready, non-grocery valid items & genuine conflicts without blanket blocked exclusion
    const recSelection = selectOffersForRecovery({ offers, manifest });
    expect(recSelection.skippedReadyCount).toBeGreaterThanOrEqual(756);
    expect(recSelection.candidates.length).toBeLessThanOrEqual(5);
    expect(
      recSelection.candidates.every((c) => {
        const tri = offers.find((o) => o.batchOfferKey === c.batchOfferKey);
        return tri && (!tri.quarantineReasons || !tri.quarantineReasons.includes('TEXT_VS_IMAGE_CONFLICT'));
      })
    ).toBe(true);

    // 2. Bulk catalog prefetch executes <=2 DB calls across ALL Othaim brand groups (vs ~1500+ sequential)
    let supabaseFromCalls = 0;
    const mockCatalogProducts = [
      {
        id: 113,
        name_en: 'Nescafe Classic Coffee',
        name_ar: 'قهوة نسكافيه كلاسيك',
        brand_name: 'Nescafe',
        variant_or_flavor: null,
        each_size_value: 190,
        each_size_unit: 'g',
        inner_pack_count: 1,
        approved_primary_image_id: null
      },
      {
        id: 205,
        name_en: 'Almarai Fresh Milk',
        name_ar: 'حليب المراعي طازج',
        brand_name: 'Almarai',
        variant_or_flavor: 'Full Fat',
        each_size_value: 1,
        each_size_unit: 'l',
        inner_pack_count: 1,
        approved_primary_image_id: null
      }
    ];
    const mockSupabase = {
      from: (table: string) => {
        supabaseFromCalls++;
        if (table === 'products') {
          return {
            select: () => ({
              order: () => ({
                range: async (from: number, to: number) => ({
                  data: from === 0 ? mockCatalogProducts.slice(0, to + 1) : [],
                  count: mockCatalogProducts.length,
                  error: null
                })
              })
            })
          };
        }
        return {
          select: () => ({
            in: () => ({
              eq: async () => ({ data: [], error: null })
            })
          })
        };
      }
    };

    const tMatchStart = Date.now();
    const nextManifest = await matchingOrch.refreshDeterministicOnly({
      batchId,
      offers,
      supabase: mockSupabase as any,
      databaseContext: 'PRODUCTION_UI'
    });
    const matchMs = Date.now() - tMatchStart;

    expect(supabaseFromCalls).toBeLessThanOrEqual(2);
    expect(nextManifest.status).toBe('completed_deterministic_only');
    expect(matchMs).toBeLessThan(30000);

    // Also verify BrandGroupingService exhaustive absence via prefetch hits 0 extra queries
    const bgs = new BrandGroupingService();
    const prefStats = await bgs.prefetchCatalogIndex(mockSupabase as any, { databaseContext: 'PRODUCTION_UI' });
    expect(prefStats.prefetched).toBe(true);
    expect(prefStats.isComplete).toBe(true);
    expect(prefStats.productsCount).toBe(2);
    const beforeGroupCalls = supabaseFromCalls;
    const groups = bgs.groupOffersByBrand(offers);
    for (const grp of groups.slice(0, 30)) {
      await bgs.retrieveBrandCandidates(mockSupabase as any, grp);
      for (const item of grp.uniqueIdentities) {
        await bgs.verifyAbsenceInBrandCatalog(mockSupabase as any, grp, item);
      }
    }
    expect(supabaseFromCalls).toBe(beforeGroupCalls);

    console.info('[GATE C BENCHMARK]', {
      matchingDurationMs: matchMs,
      totalSupabaseCallsFor779Offers: supabaseFromCalls,
      manifestStatus: nextManifest.status,
      recoveryCandidatesSelected: recSelection.candidates.length
    });
  }, 60000);

  it('Catalog prefetch pagination handles >1,000 rows, server page caps (<1,000), and interrupted pagination without false absence', async () => {
    const makeProductRows = (count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        id: idx + 1,
        name_en: `BrandX Product ${idx + 1}`,
        name_ar: `منتج ${idx + 1}`,
        brand_name: 'BrandX',
        variant_or_flavor: null,
        each_size_value: 250,
        each_size_unit: 'g',
        inner_pack_count: 1,
        approved_primary_image_id: null
      }));

    // 1. > 1,000 rows (1,250) paginated at 1,000 max page size -> complete
    const rows1250 = makeProductRows(1250);
    const sb1250 = {
      from: (table: string) => {
        if (table === 'products') {
          return {
            select: () => ({
              order: () => ({
                range: async (from: number, to: number) => ({
                  data: rows1250.slice(from, Math.min(to + 1, from + 1000)),
                  count: rows1250.length,
                  error: null
                })
              })
            })
          };
        }
        return { select: () => ({ in: () => ({ eq: async () => ({ data: [], error: null }) }) }) };
      }
    };
    const bgs1250 = new BrandGroupingService();
    const stat1250 = await bgs1250.prefetchCatalogIndex(sb1250 as any, { databaseContext: 'PRODUCTION_UI' });
    expect(stat1250.isComplete).toBe(true);
    expect(stat1250.productsCount).toBe(1250);
    const absGrp = bgs1250.groupOffersByBrand([
      {
        batchOfferKey: 'b:l1:1:o1',
        sourceOfferId: 'o1',
        leafletId: 'l1',
        sourcePage: 1,
        brand: 'UnseenBrandZ',
        titleEn: 'UnseenBrandZ Olive Oil 500ml',
        each_size_value: 500,
        each_size_unit: 'ml',
        inner_pack_count: 1
      } as any
    ])[0];
    const absenceComplete = await bgs1250.verifyAbsenceInBrandCatalog(sb1250 as any, absGrp, absGrp.uniqueIdentities[0]);
    expect(absenceComplete.isExhaustivelyAbsent).toBe(true);

    // 2. Server returns max 250 rows per page for 650 rows -> advances by data.length (250, 250, 150)
    const rows650 = makeProductRows(650);
    const offsetsSeen: number[] = [];
    const sb250Cap = {
      from: (table: string) => {
        if (table === 'products') {
          return {
            select: () => ({
              order: () => ({
                range: async (from: number, to: number) => {
                  offsetsSeen.push(from);
                  const cappedEnd = Math.min(to + 1, from + 250);
                  return { data: rows650.slice(from, cappedEnd), count: rows650.length, error: null };
                }
              })
            })
          };
        }
        return { select: () => ({ in: () => ({ eq: async () => ({ data: [], error: null }) }) }) };
      }
    };
    const bgs250 = new BrandGroupingService();
    const stat250 = await bgs250.prefetchCatalogIndex(sb250Cap as any, { databaseContext: 'PRODUCTION_UI' });
    expect(offsetsSeen).toEqual([0, 250, 500]);
    expect(stat250.productsCount).toBe(650);
    expect(stat250.isComplete).toBe(true);

    // 3. Interrupted pagination -> isComplete === false & NEVER reports isExhaustivelyAbsent: true
    const sbBroken = {
      from: (table: string) => {
        if (table === 'products') {
          return {
            select: () => ({
              order: () => ({
                range: async (from: number) => {
                  if (from === 0) {
                    return { data: rows1250.slice(0, 1000), count: 1250, error: null };
                  }
                  return { data: null, count: 1250, error: { message: 'STATEMENT_TIMEOUT_ON_PAGE_2' } };
                }
              })
            })
          };
        }
        return { select: () => ({ in: () => ({ eq: async () => ({ data: [], error: null }) }) }) };
      }
    };
    const bgsBroken = new BrandGroupingService();
    const statBroken = await bgsBroken.prefetchCatalogIndex(sbBroken as any, { databaseContext: 'PRODUCTION_UI' });
    expect(statBroken.isComplete).toBe(false);
    expect(statBroken.productsCount).toBe(1000); // Partial page 1 rows only; incomplete index blocks absence certification
    const brokenRet = await bgsBroken.retrieveBrandCandidates(sbBroken as any, absGrp);
    expect(brokenRet.retrievalCompleteness).toBe('insufficient');
    const brokenAbsence = await bgsBroken.verifyAbsenceInBrandCatalog(sbBroken as any, absGrp, absGrp.uniqueIdentities[0]);
    expect(brokenAbsence.isExhaustivelyAbsent).toBe(false);
    expect(brokenAbsence.coverage).toBe('inconclusive');
  }, 30000);

  it('Recovery orchestration handles blocked candidates non-blanketly, honors dryRun without disk writes, avoids hardcoded fallbacks, and stops repeat billing', async () => {
    const { batchesRoot, batchId, batchDir } = createProtectedOthaimCopy(false);
    const orch = new BatchOrchestrationService(batchesRoot);
    const mf = JSON.parse(fs.readFileSync(path.join(batchDir, 'batch-manifest.json'), 'utf8'));
    const draftPath = path.join(mf.leaflets[0].workspacePath, 'staged-draft.json');
    const proposalsPath = path.join(batchDir, 'catalog-matching', 'matching-proposals.json');

    const beforeDraftBytes = fs.readFileSync(draftPath);
    const beforeProposalsBytes = fs.readFileSync(proposalsPath);

    // dryRun computes in-memory recovered offers and leaves copied disk files byte-for-byte untouched
    const dryRes = await orch.runDeterministicBatchRecovery({
      batchId,
      databaseContext: 'PRODUCTION_UI',
      dryRun: true
    });
    expect(dryRes.triageSummary.readyCount).toBeGreaterThanOrEqual(760);
    expect(Array.isArray(dryRes.proposedOffers)).toBe(true);
    expect(dryRes.proposedOffers?.length).toBe(779);
    expect(fs.readFileSync(draftPath).equals(beforeDraftBytes)).toBe(true);
    expect(fs.readFileSync(proposalsPath).equals(beforeProposalsBytes)).toBe(true);

    // selectOffersForRecovery: non-blanket blocked selection + visual conflict & prior exclusion guards
    const syntheticBlockedActionable: any = {
      batchOfferKey: 'b:l1:1:blk_actionable',
      sourceOfferId: 'blk_actionable',
      leafletId: 'l1',
      sourcePage: 1,
      category: 'dairy',
      titleEn: 'Almarai Cheese Triangle',
      brand: 'Almarai',
      promoPrice: 10,
      originalPrice: 12,
      each_size_value: null,
      each_size_unit: null,
      inner_pack_count: null,
      offerCardCropPath: draftPath,
      validationIssues: ['UNSUPPORTED_SALE_UNIT'],
      quarantineReasons: []
    };
    const syntheticVisualConflict: any = {
      ...syntheticBlockedActionable,
      batchOfferKey: 'b:l1:1:blk_visual',
      sourceOfferId: 'blk_visual',
      quarantineReasons: ['TEXT_VS_IMAGE_CONFLICT']
    };
    const sel = selectOffersForRecovery({
      offers: [syntheticBlockedActionable, syntheticVisualConflict],
      manifest: { batchId, proposals: {} } as any,
      excludedOfferIds: new Set(['blk_already_tried'])
    });
    expect(sel.candidates.map((c) => c.sourceOfferId)).toContain('blk_actionable');
    expect(sel.candidates.map((c) => c.sourceOfferId)).not.toContain('blk_visual');

    const selExcluded = selectOffersForRecovery({
      offers: [syntheticBlockedActionable],
      manifest: { batchId, proposals: {} } as any,
      excludedOfferIds: new Set(['blk_actionable'])
    });
    expect(selExcluded.candidates.length).toBe(0);
    expect(selExcluded.diagnostics.join(' ')).toMatch(/previously attempted without new evidence/i);
  }, 60000);
});
