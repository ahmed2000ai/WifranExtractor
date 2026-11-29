import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { syncPreparedOffers } from '../../db/offerSyncService';
import { publishStagedLeafletDraftToDb } from '../../db/stagedLeafletDraftService';
import { LeafletMetadataService } from '../../metadata/leafletMetadataService';
import { LeafletMetadataCacheService } from '../../metadata/leafletMetadataCacheService';
import { BatchOrchestrationService } from '../batchOrchestrationService';
import { CatalogPublicationService } from '../../db/catalogPublicationService';
import { VerifiedMatchCacheService } from '../../db/verifiedMatchCacheService';
import { ensureConfirmedSupermarketExistsInDb } from '../../db/supermarketRegionResolutionService';
import { createIsolatedWifranPostgres } from '../../db/__tests__/isolatedPostgresHarness008';
import { createInMemoryStorageAdapter } from '../../storage/stagedStorageLifecycleService';
import { buildPendingSupermarketCatalogEntry } from '../../../shared/utils/supermarketCandidateUtils';
import type { MatchingRunManifest } from '../../../shared/types/catalogMatching';
import type { UnifiedBatchOffer } from '../../../shared/types/batchExtraction';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows cleanup timing
    }
  }
});

describe('UAT Bug 001 Addendum — Arabic Retailer Persistence & Publication Safety', () => {
  it('1. Persists separate English and Arabic pending retailer names across save, restart, reload, edit, and backward-compatible legacy batches', async () => {
    const tmpRoot = makeTempDir('wifran-ar-persist-');
    const batchesDir = path.join(tmpRoot, 'batches');
    const pdfPath = path.join(tmpRoot, 'makkah-hypermarket-796804069-jeddah.pdf');
    fs.writeFileSync(pdfPath, '%PDF-1.4\n%test', 'utf8');

    const svc1 = new BatchOrchestrationService(batchesDir);
    const created = await svc1.createBatch({
      files: [{ path: pdfPath, name: 'makkah-hypermarket-796804069-jeddah.pdf', pageCount: 1 }],
      extractionPipelineMode: 'hybrid_v3'
    });
    const leaflet = created.leaflets[0];

    // Mark leaflet completed so getUnifiedBatchOffers reads its staged draft
    const initialManifestPath = path.join(batchesDir, created.batchId, 'batch-manifest.json');
    const initialManifestJson = JSON.parse(fs.readFileSync(initialManifestPath, 'utf8'));
    initialManifestJson.leaflets[0].status = 'completed';
    fs.writeFileSync(initialManifestPath, JSON.stringify(initialManifestJson, null, 2), 'utf8');

    // Seed staged-draft.json to verify header propagation & getUnifiedBatchOffers
    fs.mkdirSync(leaflet.workspacePath, { recursive: true });
    fs.writeFileSync(
      path.join(leaflet.workspacePath, 'staged-draft.json'),
      JSON.stringify(
        {
          pdfFileName: leaflet.fileName,
          leafletHash: leaflet.fileFingerprint,
          header: {
            supermarketId: null,
            headerModifiedByOperator: false
          },
          items: [
            {
              id: 'o1',
              sourceOfferId: 'doc_makkah:p001:i001:s01',
              pageNumber: 1,
              titleEn: 'Noor Sunflower Oil 1.5L',
              titleAr: 'زيت نور دوار الشمس ١.٥ لتر',
              brand: 'Noor',
              priceAfter: 14.95,
              priceBefore: 19.95,
              each_size_value: 1.5,
              each_size_unit: 'l',
              inner_pack_count: 1,
              sale_unit_type: 'bottle'
            }
          ]
        },
        null,
        2
      ),
      'utf8'
    );

    const pendingId = '99999999-aaaa-4bbb-8ccc-111111111111';

    // Phase A: Save English-only pending supermarket (Arabic intentionally blank/optional)
    await svc1.updateLeafletMetadata({
      batchId: created.batchId,
      leafletId: leaflet.leafletId,
      verified: true,
      operatorId: 'op_test',
      metadata: {
        supermarketId: pendingId,
        supermarketName: 'Makkah Hypermarket',
        supermarketNameAr: null,
        retailerPendingCatalogCreation: true,
        offerStartDate: '2026-11-18',
        offerEndDate: '2026-11-24',
        locationScope: 'national',
        locationSlug: 'national',
        locationLabel: 'National'
      }
    });

    // Restart simulation with fresh service instance
    const svc2 = new BatchOrchestrationService(batchesDir);
    const reloadedEnOnly = await svc2.loadBatchManifest(created.batchId);
    expect(reloadedEnOnly?.leaflets[0].metadata.supermarketName).toBe('Makkah Hypermarket');
    expect(reloadedEnOnly?.leaflets[0].metadata.supermarketNameAr).toBeNull();
    expect(reloadedEnOnly?.leaflets[0].metadata.retailerPendingCatalogCreation).toBe(true);

    const confirmedAfterEnOnly = JSON.parse(
      fs.readFileSync(path.join(leaflet.workspacePath, 'metadata', 'confirmed_metadata.json'), 'utf8')
    );
    expect(confirmedAfterEnOnly.record.retailer.resolvedNameEn).toBe('Makkah Hypermarket');
    expect(confirmedAfterEnOnly.record.retailer.resolvedNameAr).toBeNull();
    expect(confirmedAfterEnOnly.record.retailer.pendingCatalogCreation).toBe(true);

    // Phase B: Operator edits later to add Arabic name -> persists across restart into manifest, confirmed_metadata, staged-draft, and offers
    await svc2.updateLeafletMetadata({
      batchId: created.batchId,
      leafletId: leaflet.leafletId,
      verified: true,
      operatorId: 'op_test',
      metadata: {
        supermarketId: pendingId,
        supermarketName: 'Makkah Hypermarket',
        supermarketNameAr: 'مكة هايبرماركت',
        retailerPendingCatalogCreation: true,
        offerStartDate: '2026-11-18',
        offerEndDate: '2026-11-24',
        locationScope: 'national',
        locationSlug: 'national',
        locationLabel: 'National'
      }
    });

    const svc3 = new BatchOrchestrationService(batchesDir);
    const reloadedBilingual = await svc3.loadBatchManifest(created.batchId);
    expect(reloadedBilingual?.leaflets[0].metadata.supermarketName).toBe('Makkah Hypermarket');
    expect(reloadedBilingual?.leaflets[0].metadata.supermarketNameAr).toBe('مكة هايبرماركت');

    const draftAfterBilingual = JSON.parse(
      fs.readFileSync(path.join(leaflet.workspacePath, 'staged-draft.json'), 'utf8')
    );
    expect(draftAfterBilingual.header.supermarketNameAr).toBe('مكة هايبرماركت');

    const offersAfterRestart = await svc3.getUnifiedBatchOffers(created.batchId);
    expect(offersAfterRestart).toHaveLength(1);
    expect(offersAfterRestart[0].supermarketName).toBe('Makkah Hypermarket');
    expect(offersAfterRestart[0].supermarketNameAr).toBe('مكة هايبرماركت');
    expect(offersAfterRestart[0].retailerPendingCatalogCreation).toBe(true);

    // Backward compatibility: legacy batch-manifest.json & staged-draft.json missing `supermarketNameAr`
    const manifestPath = path.join(batchesDir, created.batchId, 'batch-manifest.json');
    const legacyManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    delete legacyManifest.leaflets[0].metadata.supermarketNameAr;
    fs.writeFileSync(manifestPath, JSON.stringify(legacyManifest, null, 2), 'utf8');
    delete draftAfterBilingual.header.supermarketNameAr;
    fs.writeFileSync(
      path.join(leaflet.workspacePath, 'staged-draft.json'),
      JSON.stringify(draftAfterBilingual, null, 2),
      'utf8'
    );

    const legacyOffers = await svc3.getUnifiedBatchOffers(created.batchId);
    expect(legacyOffers[0].supermarketName).toBe('Makkah Hypermarket');
    expect(legacyOffers[0].supermarketNameAr).toBeNull();
  });

  it('2. ensureConfirmedSupermarketExistsInDb rejects blank name_ar on new creation without copying English, yet reuses existing DB records safely', async () => {
    const dbRows: any[] = [];
    const inserts: any[] = [];

    const mockSupabase: any = {
      from: (table: string) => ({
        select: () => {
          const filters: Record<string, string> = {};
          const builder: any = {
            eq: (col: string, val: string) => {
              filters[col] = val;
              return builder;
            },
            limit: async () => {
              if (table !== 'supermarkets') return { data: [], error: null };
              const matched = dbRows.filter((r) =>
                Object.entries(filters).every(([k, v]) => r[k] === v)
              );
              return { data: matched, error: null };
            }
          };
          return builder;
        },
        insert: async (rows: any[]) => {
          inserts.push(...rows);
          dbRows.push(...rows);
          return { data: rows, error: null };
        },
        upsert: async (rows: any[]) => {
          inserts.push(...rows);
          dbRows.push(...rows);
          return { data: rows, error: null };
        }
      })
    };

    const newSmId = 'aaaaaaaa-1111-4111-8111-111111111111';

    // Blank name_ar on brand-new supermarket -> RETAILER_ARABIC_NAME_REQUIRED, ZERO writes
    await expect(
      ensureConfirmedSupermarketExistsInDb(
        {
          id: newSmId,
          slug: 'makkah-hypermarket',
          name_en: 'Makkah Hypermarket',
          name_ar: null
        },
        { supabaseClient: mockSupabase }
      )
    ).rejects.toThrow(/RETAILER_ARABIC_NAME_REQUIRED/i);
    expect(inserts).toHaveLength(0);

    // Completed Arabic name -> inserts exact bilingual values cleanly
    const created = await ensureConfirmedSupermarketExistsInDb(
      {
        id: newSmId,
        slug: 'makkah-hypermarket',
        name_en: 'Makkah Hypermarket',
        name_ar: 'مكة هايبرماركت'
      },
      { supabaseClient: mockSupabase }
    );
    expect(created.created).toBe(true);
    expect(created.name_en).toBe('Makkah Hypermarket');
    expect(created.name_ar).toBe('مكة هايبرماركت');
    expect(inserts).toHaveLength(1);

    // Reusing existing DB record by slug succeeds cleanly even if caller omits name_ar
    const reused = await ensureConfirmedSupermarketExistsInDb(
      {
        id: 'bbbbbbbb-2222-4222-8222-222222222222',
        slug: 'makkah-hypermarket',
        name_en: 'Makkah Hypermarket',
        name_ar: null
      },
      { supabaseClient: mockSupabase }
    );
    expect(reused.created).toBe(false);
    expect(reused.supermarketId).toBe(newSmId);
    expect(reused.name_ar).toBe('مكة هايبرماركت');
    expect(inserts).toHaveLength(1);
  });

  it('3. buildPendingSupermarketCatalogEntry prevents duplicates across pending/catalog and preserves explicit bilingual edits without English-into-Arabic copy', () => {
    const { entry: first } = buildPendingSupermarketCatalogEntry({
      detectedName: 'Makkah Hypermarket',
      resolvedNameEn: 'Makkah Hypermarket',
      resolvedNameAr: '',
      preferExplicitNames: true,
      preserveBlankArabic: true,
      existingCatalog: []
    });
    expect(first.name_en).toBe('Makkah Hypermarket');
    expect(first.name_ar).toBe('');
    expect(first.pendingCatalogCreation).toBe(true);

    // Completing Arabic for the same pending entry reuses ID and attaches Arabic name cleanly
    const { entry: completed, alreadyInCatalog } = buildPendingSupermarketCatalogEntry({
      detectedName: 'Makkah Hypermarket',
      resolvedNameEn: 'Makkah Hypermarket',
      resolvedNameAr: 'مكة هايبرماركت',
      preferExplicitNames: true,
      preserveBlankArabic: true,
      existingCatalog: [first]
    });
    expect(alreadyInCatalog).toBe(true);
    expect(completed.id).toBe(first.id);
    expect(completed.name_ar).toBe('مكة هايبرماركت');

    // Re-matching by Arabic name also deduplicates against the completed pending entry
    const { entry: byArabic, alreadyInCatalog: matchedByAr } = buildPendingSupermarketCatalogEntry({
      detectedName: 'مكة هايبرماركت',
      resolvedNameEn: 'Makkah Hypermarket',
      resolvedNameAr: 'مكة هايبرماركت',
      preferExplicitNames: true,
      preserveBlankArabic: true,
      existingCatalog: [completed]
    });
    expect(matchedByAr).toBe(true);
    expect(byArabic.id).toBe(first.id);
  });

  it('4. CatalogPublicationService blocks pending supermarket missing Arabic before DB write, and inserts bilingual row once Arabic is completed', async () => {
    const tmp = makeTempDir('wifran-pub-ar-');
    const pg = await createIsolatedWifranPostgres({ upToMigration: 10 });
    try {
      const prodRes = await pg.client.query<{ id: string }>(
        `INSERT INTO public.products (name_en, name_ar, brand_name, each_size_value, each_size_unit, inner_pack_count, verification_status)
         VALUES ('Noor Sunflower Oil 1.5L', 'زيت نور دوار الشمس ١.٥ لتر', 'Noor', 1.5, 'l', 1, 'verified')
         RETURNING id::text`
      );
      const prodId = prodRes.rows[0].id;
      const pubService = new CatalogPublicationService(new VerifiedMatchCacheService(tmp, 'development'));
      const storage = createInMemoryStorageAdapter();
      const pendingSmId = '77777777-aaaa-4bbb-8ccc-777777777777';

      const baseOffer: UnifiedBatchOffer = {
        batchOfferKey: 'b_ar:l1:1:o1',
        batchId: 'b_ar',
        leafletId: 'l1',
        sourceDocumentId: 'doc_makkah_01',
        sourceFileName: 'makkah-hypermarket.pdf',
        sourcePdfPath: '/tmp/makkah-hypermarket.pdf',
        sourceFileFingerprint: 'aaaa0000111122223333444455556666777788889999aaaabbbbccccddddeeee',
        sourcePage: 1,
        sourceOfferId: 'doc_makkah_01:p001:i001:s01',
        sourceOfferAnchor: 'anc_1',
        supermarketId: pendingSmId,
        supermarketName: 'Makkah Hypermarket',
        supermarketNameAr: null,
        retailerPendingCatalogCreation: true,
        locationScope: 'city',
        locationLabel: 'Jeddah',
        cityId: 'a6f7b140-0002-4444-a000-000000000002',
        regionId: null,
        offerStartDate: '2026-11-18',
        offerEndDate: '2026-11-24',
        titleAr: 'زيت نور دوار الشمس ١.٥ لتر',
        titleEn: 'Noor Sunflower Oil 1.5L',
        brand: 'Noor',
        brandAr: 'نور',
        brandEn: 'Noor',
        promoPrice: 14.95,
        originalPrice: 19.95,
        discountPercent: 25,
        promoNotes: null,
        sizeOrWeight: '1.5L',
        each_size_value: 1.5,
        each_size_unit: 'l',
        inner_pack_count: 1,
        sale_unit_type: 'bottle',
        total_content_value: 1.5,
        total_content_unit: 'l',
        free_units_text: null,
        customer_limit: null,
        productThumbCropPath: null,
        offerCardCropPath: null,
        metadataVerified: true,
        metadataStatus: 'operator_verified',
        status: 'ready_for_publication',
        confidence: 'high'
      };

      const manifest: MatchingRunManifest = {
        schemaVersion: '1.0',
        runId: 'run_ar_test',
        batchId: 'b_ar',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: 'completed',
        model: 'gemini-3.8-flash',
        thinkingLevel: 'MEDIUM',
        executionMode: 'flex',
        matchingDatabaseContext: 'DEVELOPMENT_TEST',
        totals: {} as any,
        proposals: {
          [baseOffer.batchOfferKey]: {
            batchOfferKey: baseOffer.batchOfferKey,
            sourceOfferId: baseOffer.sourceOfferId,
            sourcePage: 1,
            leafletId: 'l1',
            supermarketName: 'Makkah Hypermarket',
            decision: 'existing',
            matchedProductId: prodId,
            matchedDatabaseContext: 'DEVELOPMENT_TEST',
            matchedProduct: null,
            temporaryId: null,
            confidence: 'high',
            matchMethod: 'deterministic',
            validationIssues: [],
            operatorDecision: 'approved',
            updatedAt: new Date().toISOString()
          }
        },
        temporaryProducts: {},
        brandSummaries: {}
      };

      // A) Pending brand-new supermarket with blank Arabic -> blocked cleanly by preflight, ZERO DB rows inserted
      const blockedPreflight = await pubService.assessPublicationPreflight({
        manifest,
        offers: [baseOffer],
        context: 'DEVELOPMENT_TEST',
        enforceMetadataVerification: true,
        pgClient: pg.client,
        allowIsolatedTestDb: true
      });
      expect(blockedPreflight.ready).toBe(false);
      expect(blockedPreflight.blockingReasons.some((r) => r.includes('RETAILER_ARABIC_NAME_REQUIRED'))).toBe(true);

      const smCheckBefore = await pg.client.query(`SELECT id FROM public.supermarkets WHERE id = $1`, [pendingSmId]);
      expect(smCheckBefore.rows).toHaveLength(0);

      // B) Operator completes Arabic supermarket name -> preflight passes & DB inserts exact bilingual record + offer
      const completedOffer: UnifiedBatchOffer = {
        ...baseOffer,
        supermarketNameAr: 'مكة هايبرماركت'
      };
      const readyPreflight = await pubService.assessPublicationPreflight({
        manifest,
        offers: [completedOffer],
        context: 'DEVELOPMENT_TEST',
        enforceMetadataVerification: true,
        pgClient: pg.client,
        allowIsolatedTestDb: true
      });
      expect(readyPreflight.ready).toBe(true);

      const pubRes = await pubService.publishApprovedCatalogBatch({
        manifest,
        offers: [completedOffer],
        context: 'DEVELOPMENT_TEST',
        operatorId: 'op_test',
        pgClient: pg.client,
        storageAdapter: storage,
        allowIsolatedTestDb: true,
        enforceMetadataVerification: true
      });
      expect(pubRes.success).toBe(true);
      expect(pubRes.insertedOffersCount).toBe(1);

      const smRow = await pg.client.query<{ id: string; name_en: string; name_ar: string; slug: string }>(
        `SELECT id, name_en, name_ar, slug FROM public.supermarkets WHERE id = $1`,
        [pendingSmId]
      );
      expect(smRow.rows).toHaveLength(1);
      expect(smRow.rows[0].name_en).toBe('Makkah Hypermarket');
      expect(smRow.rows[0].name_ar).toBe('مكة هايبرماركت');
      expect(smRow.rows[0].slug).toBe('makkah');

      // C) Existing DB supermarket referenced by a different pending ID & missing Arabic still reuses DB row cleanly
      const aliasPendingOffer: UnifiedBatchOffer = {
        ...baseOffer,
        batchOfferKey: 'b_ar:l1:1:o2',
        sourceOfferId: 'doc_makkah_02:p001:i002:s01',
        sourceOfferAnchor: 'anc_2',
        supermarketId: '88888888-bbbb-4ccc-8ddd-888888888888',
        supermarketNameAr: null,
        titleEn: 'Noor Canola Oil 1.5L'
      };
      const manifest2: MatchingRunManifest = {
        ...manifest,
        runId: 'run_ar_test_2',
        proposals: {
          [aliasPendingOffer.batchOfferKey]: {
            ...manifest.proposals[baseOffer.batchOfferKey],
            batchOfferKey: aliasPendingOffer.batchOfferKey,
            sourceOfferId: aliasPendingOffer.sourceOfferId
          }
        }
      };
      const reusePreflight = await pubService.assessPublicationPreflight({
        manifest: manifest2,
        offers: [aliasPendingOffer],
        context: 'DEVELOPMENT_TEST',
        enforceMetadataVerification: true,
        pgClient: pg.client,
        allowIsolatedTestDb: true
      });
      expect(reusePreflight.ready).toBe(true);
    } finally {
      await pg.client.end?.();
    }
  }, 30000);

  it('5. offerSyncService and stagedLeafletDraftService never pass English detectedName into name_ar and fail cleanly until Arabic is completed', async () => {
    const tmpWs = makeTempDir('wifran-sync-no-en-ar-');
    const pdfBytes = Buffer.from('%PDF-1.4\n%arabic-safety-sync-test\n', 'utf8');
    fs.writeFileSync(path.join(tmpWs, 'original.pdf'), pdfBytes);
    const cache = new LeafletMetadataCacheService(path.join(tmpWs, 'global-cache'));
    const metadataSvc = new LeafletMetadataService(cache);
    const fp = cache.computeFingerprint(pdfBytes);

    const pendingId = '55555555-aaaa-4bbb-8ccc-555555555555';
    fs.mkdirSync(path.join(tmpWs, 'metadata'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpWs, 'metadata', 'confirmed_metadata.json'),
      JSON.stringify(
        {
          schemaVersion: '1.0',
          record: {
            schemaVersion: '1.0',
            leafletFingerprint: fp,
            retailer: {
              detectedName: 'Makkah Hypermarket',
              resolvedRetailerId: pendingId,
              resolvedSlug: 'makkah-hypermarket',
              resolvedNameEn: 'Makkah Hypermarket',
              resolvedNameAr: null,
              pendingCatalogCreation: true,
              status: 'confirmed',
              confidence: 1,
              sourcePage: 1
            },
            validity: {
              startDate: '2026-11-18',
              endDate: '2026-11-24',
              rawPrintedText: '2026-11-18 to 2026-11-24',
              status: 'confirmed',
              sourcePage: 1,
              calendarType: 'gregorian',
              confidence: 1,
              isAmbiguous: false
            },
            locationScope: 'national',
            conflictingValidity: [],
            pageExceptions: [],
            operatorConfirmed: true,
            confirmedBy: 'op_test',
            confirmedAt: new Date().toISOString(),
            discoveryMethod: 'operator_manual',
            rawEvidence: []
          }
        },
        null,
        2
      ),
      'utf8'
    );

    fs.writeFileSync(
      path.join(tmpWs, 'staged-draft.json'),
      JSON.stringify(
        {
          pdfFileName: 'makkah-hypermarket.pdf',
          leafletHash: fp,
          header: {
            supermarketId: pendingId,
            supermarketName: 'Makkah Hypermarket',
            supermarketNameAr: null,
            locationScope: 'national',
            region: 'National',
            validFrom: '2026-11-18',
            validTo: '2026-11-24',
            headerModifiedByOperator: true
          },
          items: [
            {
              id: 'item-1',
              sourceOfferId: 'doc_mk:p001:i001:s01',
              pageNumber: 1,
              titleEn: 'Almarai Milk 1L',
              titleAr: 'حليب المراعي ١ لتر',
              priceAfter: 5.5,
              priceBefore: 7.0,
              each_size_value: 1,
              each_size_unit: 'l',
              inner_pack_count: 1,
              sale_unit_type: 'bottle',
              croppedEvidenceLocalPath: null,
              isOperatorModified: false,
              operatorEditedFields: [],
              isAiCorrected: false,
              originalOcr: {}
            }
          ]
        },
        null,
        2
      ),
      'utf8'
    );

    fs.writeFileSync(
      path.join(tmpWs, 'manifest.json'),
      JSON.stringify({
        pre_publish_preview: { status: 'approved' }
      }),
      'utf8'
    );

    const insertedSupermarkets: any[] = [];
    const mockSupabase: any = {
      from: (table: string) => ({
        select: () => {
          const builder: any = {
            eq: () => builder,
            limit: async () => ({ data: [], error: null })
          };
          return builder;
        },
        insert: async (rows: any[]) => {
          if (table === 'supermarkets') insertedSupermarkets.push(...rows);
          return { data: rows, error: null };
        },
        upsert: async (rows: any[]) => {
          if (table === 'supermarkets') insertedSupermarkets.push(...rows);
          return { data: rows, error: null };
        }
      })
    };

    const draftPubRes = await publishStagedLeafletDraftToDb(tmpWs, {
      operatorConfirmedPublish: true,
      supabaseClient: mockSupabase
    });
    expect(draftPubRes.ok).toBe(false);
    expect(draftPubRes.errors.some((e) => e.includes('RETAILER_ARABIC_NAME_REQUIRED'))).toBe(true);
    expect(insertedSupermarkets).toHaveLength(0);

    await expect(
      syncPreparedOffers({
        supermarketId: pendingId,
        supermarketSlug: 'makkah-hypermarket',
        locationScope: 'national',
        locationSlug: 'national',
        cityId: null,
        regionId: null,
        offerStartDate: '2026-11-18',
        offerEndDate: '2026-11-24',
        leafletId: fp,
        storageBucket: 'offer-images',
        rows: [
          {
            rowId: 'item-1',
            pageNumber: 1,
            status: 'prepared',
            preparedPayload: { title_en: 'Almarai Milk 1L', title_ar: 'حليب المراعي ١ لتر', offer_price: 5.5 },
            normalizedData: {},
            localImagePath: null,
            localThumbnailPath: null
          }
        ],
        options: {
          requireImageForDraft: false,
          defaultOfferStatus: 'published',
          importDefaultStatus: 'published',
          allowNeedsReviewFallback: true,
          publishWarningsAllowed: true,
          requirePrePublishApproval: false,
          extractionPackagePath: tmpWs,
          dryRun: false,
          supabaseClient: mockSupabase
        } as any
      })
    ).rejects.toThrow(/RETAILER_ARABIC_NAME_REQUIRED/i);
    expect(insertedSupermarkets).toHaveLength(0);
    expect(metadataSvc).toBeDefined();
  });
});
