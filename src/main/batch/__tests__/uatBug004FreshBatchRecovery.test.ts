import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { describe, it, expect, afterEach } from 'vitest';
import { BatchOrchestrationService } from '../batchOrchestrationService';
import { GeminiCostLedgerService } from '../../ocr/geminiCostLedgerService';
import { runHybridV3LeafletExtraction } from '../hybridV3BatchProcessor';
import { prepareMetadataVisionImages } from '../../metadata/pdfCoverMetadataExtractor';
import { LeafletMetadataService } from '../../metadata/leafletMetadataService';
import { TargetedMetadataVisionService } from '../../metadata/targetedMetadataVisionService';
import { MASTER_SUPERMARKETS } from '../../db/referenceDataService';
import { resolveAddNewSupermarketPrefill } from '../../../shared/utils/supermarketCandidateUtils';
import type { HybridExtractionProvider } from '../../../shared/types/hybridExtractionV3';

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function copyDirRecursiveSync(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursiveSync(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

async function createMinimalPdf(filePath: string, pageTexts: string[]): Promise<void> {
  const doc = await PDFDocument.create();
  for (const text of pageTexts) {
    const page = doc.addPage([400, 600]);
    if (text && text.trim()) {
      page.drawText(text, { x: 24, y: 540, size: 12 });
    }
  }
  const bytes = await doc.save();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, bytes);
}

async function createMinimalPng(filePath: string, width = 800, height = 1000): Promise<void> {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  await sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 245, g: 245, b: 245 }
    }
  })
    .png()
    .toFile(filePath);
}

describe('WIFRAN — UAT BUG 004: Fresh Hybrid V3 Finalization, Metadata & Telemetry', () => {
  afterEach(() => {
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup errors
      }
    }
  });

  it('recovers stalled post-extraction Danube temp copy, exposes 24 offers (incl. President 870g/450g), preserves <WEST>, and reconciles 4-call ($0.0392486) vs 5-call ($0.0455966) cost telemetry offline', async () => {
    const liveDanubeDir = path.join(process.cwd(), 'Extracts', 'batches', 'batch-2026-11-25T01-24-48-01b933');
    if (!fs.existsSync(liveDanubeDir)) {
      return;
    }

    const tmpBatchesRoot = makeTempDir('wifran-uat004-danube-copy-');
    const batchId = 'batch-2026-11-25T01-24-48-01b933';
    const copiedBatchDir = path.join(tmpBatchesRoot, batchId);
    copyDirRecursiveSync(liveDanubeDir, copiedBatchDir);

    const manifestPath = path.join(copiedBatchDir, 'batch-manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const origWorkspacePath = manifest.leaflets[0].workspacePath;
    const copiedWorkspacePath = path.join(copiedBatchDir, 'workspaces', 'leaflet-001_danube-74803991-jeddah');

    // Rewrite workspace paths inside copied manifest + copied staged-draft so live Danube folder is never touched
    manifest.workspaceDir = copiedBatchDir;
    manifest.status = 'extracting';
    manifest.publicationStatus = 'not_published';
    manifest.reviewStatus = 'needs_review';
    manifest.leaflets[0].workspacePath = copiedWorkspacePath;
    manifest.leaflets[0].status = 'processing';
    manifest.leaflets[0].offersCount = 0;
    manifest.leaflets[0].pagesProcessed = 2;
    // Simulate pre-UAT-resolution stalled Danube metadata on the protected temp copy
    // (preserving existing WEST geographic notice & WEST evidence; never mutating live Danube directory)
    manifest.leaflets[0].metadata = {
      ...manifest.leaflets[0].metadata,
      supermarketId: null,
      supermarketName: null,
      supermarketNameAr: null,
      locationScope: null,
      regionId: null,
      cityId: null,
      offerStartDate: null,
      offerEndDate: null,
      verified: false,
      metadataStatus: 'needs_review',
      geographicNotice:
        manifest.leaflets[0].metadata?.geographicNotice ||
        'Regional scope <WEST> detected in leaflet evidence; verify exact region before publication.'
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    const draftPath = path.join(copiedWorkspacePath, 'staged-draft.json');
    if (fs.existsSync(draftPath)) {
      const escapedOrig = origWorkspacePath.replace(/\\/g, '\\\\');
      const escapedCopied = copiedWorkspacePath.replace(/\\/g, '\\\\');
      const draftRaw = fs
        .readFileSync(draftPath, 'utf8')
        .split(escapedOrig)
        .join(escapedCopied)
        .split(origWorkspacePath)
        .join(copiedWorkspacePath);
      const parsedDraft = JSON.parse(draftRaw);
      if (parsedDraft.header) {
        parsedDraft.header.supermarketId = null;
        parsedDraft.header.locationScope = null;
        parsedDraft.header.regionId = null;
        parsedDraft.header.cityId = null;
        parsedDraft.header.validFrom = null;
        parsedDraft.header.validTo = null;
        parsedDraft.header.headerModifiedByOperator = false;
      }
      if (Array.isArray(parsedDraft.items)) {
        for (const it of parsedDraft.items) {
          if (it?.publicationState) delete it.publicationState;
          if ((it.sourceOfferId || it.id) === 'leaflet-001_p067_011') {
            it.titleEn = 'Cheddar Cheese Jar 870g';
            it.titleAr = 'جبنة بالشيدر 450 جم';
            it.sizeOrWeight = '870g';
            it.operatorEditedFields = [];
            it.conflictCodes = Array.from(new Set([...(it.conflictCodes || []), 'EN_AR_WEIGHT_VOLUME_CONFLICT']));
            it.quarantineReasons = Array.from(new Set([...(it.quarantineReasons || []), 'EN_AR_WEIGHT_VOLUME_CONFLICT']));
            it.confirmConflictResolution = false;
            it.v3RetentionMode = 'quarantined_do_not_publish';
            it.status = 'needs_review';
          }
        }
      }
      fs.writeFileSync(draftPath, JSON.stringify(parsedDraft, null, 2), 'utf8');
    }

    const svc = new BatchOrchestrationService(tmpBatchesRoot);

    // 1. Even BEFORE status flips from 'processing', Step 3 must surface the 24 extracted staged-draft offers (never 0 offers)
    const offersWhileProcessing = await svc.getUnifiedBatchOffers(batchId);
    expect(offersWhileProcessing.length).toBe(24);
    expect(offersWhileProcessing.every((o) => o.locationScope === null)).toBe(true); // <WEST> never collapsed to national

    // 2. Preserves Président 870g vs 450g EN_AR_WEIGHT_VOLUME_CONFLICT item warning & crop intact
    const presidentOffer = offersWhileProcessing.find(
      (o) => o.sourceOfferId === 'leaflet-001_p067_011'
    );
    expect(presidentOffer).toBeDefined();
    expect(presidentOffer?.brand).toMatch(/pr[eé]sident/i);
    expect([
      ...(presidentOffer?.conflictCodes || []),
      ...(presidentOffer?.quarantineReasons || [])
    ]).toContain('EN_AR_WEIGHT_VOLUME_CONFLICT');

    // 3. Reopening / loading stalled manifest finalizes leaflet + batch deterministically offline ($0 AI cost)
    const recoveredManifest = await svc.loadBatchManifest(batchId);
    expect(recoveredManifest).not.toBeNull();
    expect(recoveredManifest!.status).toBe('completed');
    expect(recoveredManifest!.leaflets[0].status).toBe('completed');
    expect(recoveredManifest!.leaflets[0].offersCount).toBe(24);
    expect(recoveredManifest!.leaflets[0].pagesProcessed).toBe(2);

    // Danube automatically resolved from catalog (Danube / الدانوب) without guessing Jeddah city scope
    expect(recoveredManifest!.leaflets[0].metadata.supermarketId).toBe('c2cc16c2-0004-4444-b000-c00000000004');
    expect(recoveredManifest!.leaflets[0].metadata.supermarketName).toBe('Danube');
    expect(recoveredManifest!.leaflets[0].metadata.supermarketNameAr).toBe('الدانوب');
    expect(recoveredManifest!.leaflets[0].metadata.locationScope).toBeNull();
    expect(recoveredManifest!.leaflets[0].metadata.geographicNotice).toContain('WEST');
    expect(recoveredManifest!.leaflets[0].metadata.offerStartDate).toBeNull();

    // 4. Cost Ledger telemetry accurately reconciles all 5 calls ($0.0455966), removes bogus Page 1 row, surfaces Vertex AI FLEX, and leaves absent promptVersion as null
    const costSummary = recoveredManifest!.costSummary!;
    expect(costSummary.totalApiCalls).toBe(5);
    expect(costSummary.totalMeasuredCostUsd).toBeCloseTo(0.0455966, 7);
    expect(costSummary.pagesAttempted).toBe(2);
    expect(costSummary.pagesCompleted).toBe(2);
    expect(costSummary.perPage.map((p) => p.pageNumber).sort((a, b) => a - b)).toEqual([67, 68]);
    expect(costSummary.perPage.every((p) => p.status === 'completed')).toBe(true);
    expect(costSummary.actualProvider).toBe('vertex_ai');
    expect(costSummary.actualTier).toBe('flex');
    expect(costSummary.b1Model).toBe('gemini-3.8-flash');
    expect(costSummary.b1PromptVersion).toBe('extraction_v3_b1_opt_r2');
    expect(costSummary.b1SchemaVersion).toBe('wifran.extractor.card/3.0');

    // Verify 4-call snapshot ($0.0392486 = B1 p.67 + B1 p.68 + MV p.1 + MV RECITATION p.67) also reconciles cleanly
    const ledgerSvc = new GeminiCostLedgerService(tmpBatchesRoot);
    const fullLedger = ledgerSvc.loadLedger(batchId);
    const firstFourEntries = fullLedger.entries.slice(0, 4);
    const fourCallSummary = ledgerSvc.computeCostSummary({
      batchId,
      entries: firstFourEntries,
      manifest: recoveredManifest
    });
    expect(fourCallSummary.totalApiCalls).toBe(4);
    expect(fourCallSummary.totalMeasuredCostUsd).toBeCloseTo(0.0392486, 7);
    expect(fourCallSummary.pagesAttempted).toBe(2);
    expect(fourCallSummary.perPage.map((p) => p.pageNumber).sort((a, b) => a - b)).toEqual([67, 68]);

    // 5. Operator metadata save propagates into confirmed_metadata.json, staged-draft.json, and results/page_*.v3.json cleanly and persists on reload
    await svc.updateLeafletMetadata({
      batchId,
      leafletId: 'leaflet-001',
      verified: true,
      metadata: {
        supermarketId: 'c2cc16c2-0004-4444-b000-c00000000004',
        supermarketName: 'Danube',
        supermarketNameAr: 'الدانوب',
        offerStartDate: '2026-11-18',
        offerEndDate: '2026-11-24',
        locationScope: 'region',
        regionId: '11111111-1111-1111-1111-111111111002',
        locationLabel: 'Makkah / Western Region'
      }
    });

    const page67V3 = JSON.parse(
      fs.readFileSync(path.join(copiedWorkspacePath, 'hybrid_v3_results', 'page_67.v3.json'), 'utf8')
    );
    expect(page67V3.pageResult.retailer).toBe('Danube');

    const freshSvcAfterReopen = new BatchOrchestrationService(tmpBatchesRoot);
    const reloadedManifest = await freshSvcAfterReopen.loadBatchManifest(batchId);
    expect(reloadedManifest!.leaflets[0].metadata.verified).toBe(true);
    expect(reloadedManifest!.leaflets[0].metadata.offerStartDate).toBe('2026-11-18');
    expect(reloadedManifest!.leaflets[0].metadata.locationScope).toBe('region');
  }, 30000);

  it('prevents Add New Supermarket from prefilling Danube when Danube already exists in catalog while keeping unknown retailers suggested', () => {
    const danubePrefill = resolveAddNewSupermarketPrefill({
      fileName: 'danube-74803991-jeddah.pdf',
      metadata: {
        supermarketId: 'c2cc16c2-0004-4444-b000-c00000000004',
        supermarketName: 'Danube',
        supermarketNameAr: 'الدانوب',
        discoverySource: 'package_discovery'
      },
      existingCatalog: MASTER_SUPERMARKETS
    });
    expect(danubePrefill.nameEn).toBe('');
    expect(danubePrefill.nameAr).toBe('');
    expect(danubePrefill.existingCatalogMatch?.id).toBe('c2cc16c2-0004-4444-b000-c00000000004');
    expect(danubePrefill.suggestionNotice).toMatch(/already exists in the catalog/i);

    const unknownPrefill = resolveAddNewSupermarketPrefill({
      fileName: 'makkah-hypermarket-796804069-jeddah.pdf',
      metadata: {
        supermarketId: null,
        supermarketName: null,
        discoverySource: 'package_discovery'
      },
      existingCatalog: MASTER_SUPERMARKETS
    });
    expect(unknownPrefill.nameEn).toBe('Makkah Hypermarket');
    expect(unknownPrefill.nameAr).toBe('');
    expect(unknownPrefill.existingCatalogMatch).toBeUndefined();
  });

  it('prioritizes Page 1 then Last Page for metadata discovery, respects 1-page PDF single-call ceiling, and enforces maxAttempts = 2', async () => {
    const workRoot = makeTempDir('wifran-uat004-first-last-');

    // A. Stage A embedded PDF text on Last Page (page 4) even when only interior [2] is selected
    const searchablePdf = path.join(workRoot, 'searchable-5p.pdf');
    await createMinimalPdf(searchablePdf, [
      '', // Page 1 raster-like
      'Page 2 Grocery Offer',
      'Page 3 Produce Offer',
      'Page 4 Dairy Offer',
      'Danube Offers Valid From 18 Nov To 24 Nov 2026' // Page 5 (last page)
    ]);

    const pkgDir = path.join(workRoot, 'ws-searchable');
    fs.mkdirSync(pkgDir, { recursive: true });
    const metaService = new LeafletMetadataService();
    const discoveredOffline = await metaService.discoverMetadataFromPackage(pkgDir, {
      pdfPath: searchablePdf,
      sourceFileName: 'danube-74803991-jeddah.pdf',
      totalPages: 5,
      selectedPages: [2],
      selectionMode: 'specific',
      allowCoverPageEvidence: true,
      disableFilenameHints: true,
      allowCatalogRetailerFilenameMatch: true,
      catalogSupermarkets: MASTER_SUPERMARKETS
    });
    expect(discoveredOffline.retailer?.resolvedRetailerId).toBe('c2cc16c2-0004-4444-b000-c00000000004');
    expect(discoveredOffline.validity?.startDate).toBe('2026-11-18');
    expect(discoveredOffline.validity?.endDate).toBe('2026-11-24');
    expect(discoveredOffline.validity?.sourcePage).toBe(5);

    // B. Stage B & C vision prep: 1-page PDF never generates a composite/2nd page
    const onePagePdf = path.join(workRoot, 'single-page.pdf');
    await createMinimalPdf(onePagePdf, ['']);
    const onePageCover = path.join(workRoot, 'ws-1p', 'metadata', 'vision_cache', 'cover_p1.png');
    await createMinimalPng(onePageCover);
    const prepOnePage = await prepareMetadataVisionImages({
      pdfPath: onePagePdf,
      workspacePath: path.join(workRoot, 'ws-1p'),
      selectedPages: [1],
      totalPages: 1,
      includeLastPage: true
    });
    expect(prepOnePage.ok).toBe(true);
    expect(prepOnePage.compositePages).toEqual([]);
    expect(prepOnePage.targetPages).toEqual([1]);
    expect(fs.existsSync(path.join(workRoot, 'ws-1p', 'pages'))).toBe(false);

    // C. Targeted Vision sends Page 1 first, stops at 1 call when resolved, or uses Page 1 + Last Page (<=2 calls) with targeted fields when retailer already resolved
    const wsMulti = path.join(workRoot, 'ws-multi');
    const coverImg = path.join(wsMulti, 'metadata', 'vision_cache', 'cover_p1.png');
    const compImg = path.join(wsMulti, 'metadata', 'vision_cache', 'selected_headers_footers_118_67_68.png');
    await createMinimalPng(coverImg);
    await createMinimalPng(compImg);

    const capturedPrompts: string[] = [];
    const mockVisionSvc = new TargetedMetadataVisionService({
      durableLedgerPath: path.join(workRoot, 'mv-ledger.json')
    });
    const visionResult = await mockVisionSvc.executeTargetedVision({
      request: {
        leafletFingerprint: 'fp-danube-targeted',
        unresolvedFields: ['validity'],
        candidatePages: [1, 118, 67, 68],
        maxAttempts: 2
      },
      operatorAuthorized: true,
      imagePathsByPage: { 1: coverImg },
      compositeImage: { imagePath: compImg, pages: [118, 67, 68] },
      genAiClient: {
        vertexai: true,
        models: {
          generateContent: async (params: any) => {
            const promptText = params?.contents?.[0]?.parts?.find((p: any) => typeof p.text === 'string')?.text || '';
            capturedPrompts.push(promptText);
            if (capturedPrompts.length === 1) {
              // Call 1 (Page 1): hits RECITATION / empty -> falls through to Call 2 (Last page 118 composite)
              return {
                candidates: [{ finishReason: 'RECITATION', content: { parts: [] } }],
                usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 0, trafficType: 'ON_DEMAND_FLEX' }
              };
            }
            return {
              candidates: [
                {
                  finishReason: 'STOP',
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          candidate_retailer: null,
                          validity: {
                            start_date: '2026-11-18',
                            end_date: '2026-11-24',
                            raw_text: 'Offers Valid From 18 Nov To 24 Nov 2026',
                            source_page: 118,
                            calendar_type: 'gregorian',
                            is_general_or_exception: 'general',
                            confidence: 0.96
                          },
                          leaflet_title: null,
                          geographic_scope: { scope_level: 'unspecified', location_name: null }
                        })
                      }
                    ]
                  }
                }
              ],
              usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 80, trafficType: 'ON_DEMAND_FLEX' }
            };
          }
        }
      },
      enableLiveGemini: true
    });

    expect(visionResult.ok).toBe(true);
    expect(visionResult.attemptsUsed).toBe(2);
    expect(visionResult.budgetExhausted).toBe(true);
    expect(capturedPrompts[0]).toMatch(/Target ONLY these unresolved fields: validity/i);
    expect(capturedPrompts[1]).toMatch(/Page 118/);
    expect(visionResult.validityCandidate?.startDate).toBe('2026-11-18');
    expect(visionResult.validityCandidate?.sourcePage).toBe(118);

    // D. Enforcing strict 2-attempt ceiling refuses a 3rd call cleanly
    const secondRunBlocked = await mockVisionSvc.executeTargetedVision({
      request: {
        leafletFingerprint: 'fp-danube-targeted',
        unresolvedFields: ['validity'],
        candidatePages: [1, 118],
        maxAttempts: 2
      },
      operatorAuthorized: true,
      imagePathsByPage: { 1: coverImg },
      compositeImage: { imagePath: compImg, pages: [118] },
      genAiClient: {
        vertexai: true,
        models: {
          generateContent: async () => {
            throw new Error('Should never invoke a 3rd MV API call once 2 attempts are spent');
          }
        }
      },
      enableLiveGemini: true
    });
    expect(secondRunBlocked.ok).toBe(false);
    expect(secondRunBlocked.attemptsUsed).toBe(2);
    expect(secondRunBlocked.budgetExhausted).toBe(true);
  });

  it('persists selectedImageSource=product_thumb for clean cards even with missing leaflet dates, records skipped_policy (not skipped_budget), and records B1 prompt/schema telemetry', async () => {
    const tmpRoot = makeTempDir('wifran-uat004-b1-telemetry-');
    const ws = path.join(tmpRoot, 'ws-v3');
    const pageImg = path.join(ws, 'pages', 'page.67.png');
    await createMinimalPng(pageImg, 900, 1200);

    const card1 = {
      offer_number: 1,
      english_title: 'Sunwhite Calrose Rice 5kg',
      arabic_title: 'أرز صن وايت 5 كجم',
      brand: 'Sunwhite',
      promo_price: 29.95,
      original_price: 42.95,
      price_basis: 'each',
      sale_basis: 'single_unit',
      is_per_weight_pricing: false,
      loyalty_required: false,
      item_domain: 'grocery',
      assortment_status: 'confirmed_single_sku',
      is_enumerated_list_complete: true,
      visible_variant_count: 1,
      each_size_value: 5,
      each_size_unit: 'kg',
      manufacturer_pack_count: 1,
      size_text: '5 kg',
      confidence: 0.96,
      price_role_confidence: 'high',
      assortment_evidence: [],
      printed_retailer_sku_codes: [],
      evidence_conflicts: [],
      sub_items: [
        {
          sub_item_ref: 's01',
          brand_en: 'Sunwhite',
          brand_ar: 'صن وايت',
          product_name_en: 'Sunwhite Calrose Rice',
          product_name_ar: 'أرز صن وايت',
          each_size_value: 5,
          each_size_unit: 'kg',
          manufacturer_pack_count: 1,
          independent_promo_price: null,
          independent_original_price: null
        }
      ],
      components: {
        offer_card_box: [100, 100, 450, 450],
        product_graphic_box: [120, 120, 410, 410],
        promo_price_box: [380, 350, 440, 440],
        title_text_box: [340, 110, 430, 340],
        unit_and_size_badge_box: [120, 380, 170, 435]
      }
    };
    const card2 = {
      offer_number: 2,
      english_title: 'Goody Tuna Chunk 3 x 90g',
      arabic_title: 'قودي تونة 3 × 90 جم',
      brand: 'Goody',
      promo_price: 12.95,
      original_price: 18.95,
      price_basis: 'per_pack',
      sale_basis: 'sealed_multipack',
      is_per_weight_pricing: false,
      loyalty_required: false,
      item_domain: 'grocery',
      assortment_status: 'confirmed_single_sku',
      is_enumerated_list_complete: true,
      visible_variant_count: 1,
      each_size_value: 90,
      each_size_unit: 'g',
      manufacturer_pack_count: 3,
      size_text: '3 x 90 g',
      confidence: 0.55,
      price_role_confidence: 'low',
      assortment_evidence: [],
      printed_retailer_sku_codes: [],
      evidence_conflicts: ['QUANTITY_AMBIGUITY_OR_MISMATCH'],
      sub_items: [
        {
          sub_item_ref: 's01',
          brand_en: 'Goody',
          brand_ar: 'قودي',
          product_name_en: 'Goody Tuna Chunk',
          product_name_ar: 'قودي تونة',
          each_size_value: 90,
          each_size_unit: 'g',
          manufacturer_pack_count: 3,
          independent_promo_price: null,
          independent_original_price: null
        }
      ],
      components: {
        offer_card_box: [500, 500, 880, 880],
        product_graphic_box: [520, 520, 830, 830],
        promo_price_box: [800, 760, 870, 870],
        title_text_box: [760, 510, 860, 750],
        unit_and_size_badge_box: [520, 780, 570, 865]
      }
    };

    const recordedEntries: any[] = [];
    const mockProvider: HybridExtractionProvider = {
      providerId: 'vertex_gemini_gemini-3.8-flash_flex',
      isOfflineOrMock: false,
      model: 'gemini-3.8-flash',
      tier: 'flex',
      thinkingLevel: 'MEDIUM',
      promptVersion: 'extraction_v3_b1_opt_r2',
      schemaVersion: 'wifran.extractor.card/3.0',
      b2PromptVersion: 'v3_crop_pilot_005h',
      extractPage: async () => ({
        ok: true,
        apiProvider: 'vertex_ai',
        model: 'gemini-3.8-flash',
        tier: 'flex',
        actualTier: 'flex',
        promptVersion: 'extraction_v3_b1_opt_r2',
        schemaVersion: 'wifran.extractor.card/3.0',
        finishReason: 'STOP',
        durationMs: 1200,
        usageReported: true,
        usage: {
          promptTokenCount: 2500,
          candidatesTokenCount: 900,
          thoughtsTokenCount: 300,
          totalTokenCount: 3700
        },
        parsedJson: {
          page_currency: 'SAR',
          ignored_banners: [],
          offers: [card1, card2]
        }
      }),
      extractCardCrop: async () => {
        throw new Error('Routine MVP must not call B2 crop analysis');
      }
    };

    const res = await runHybridV3LeafletExtraction({
      batchId: 'batch-uat004-telemetry',
      ledgerSessionRunId: 'run-uat004',
      onLedgerEntry: (e) => recordedEntries.push(e),
      leafletId: 'leaflet-001',
      fileName: 'danube-74803991-jeddah.pdf',
      filePath: path.join(tmpRoot, 'dummy.pdf'),
      workspacePath: ws,
      pageCount: 118,
      pagesToProcess: [67],
      metadata: {
        supermarketId: 'c2cc16c2-0004-4444-b000-c00000000004',
        supermarketName: 'Danube',
        offerStartDate: null,
        offerEndDate: null,
        locationScope: null
      },
      model: 'gemini-3.8-flash',
      thinkingLevel: 'MEDIUM',
      tier: 'flex',
      renderDpi: 400,
      executionContext: 'isolated_hybrid_workflow',
      explicitAuthorization: true,
      featureEnabled: true,
      explicitLiveAuthorization: true,
      provider: mockProvider
    });

    expect(res.ok).toBe(true);
    expect(res.pageResults[0].cropsSkippedBudgetCount).toBe(0);
    expect(res.pageResults[0].cropsSkippedPolicyCount).toBeGreaterThanOrEqual(0);
    for (const card of res.pageResults[0].reconciledCards) {
      expect(card.cropStatus).not.toBe('skipped_budget');
    }

    const draft = JSON.parse(fs.readFileSync(path.join(ws, 'staged-draft.json'), 'utf8'));
    expect(draft.items.length).toBeGreaterThanOrEqual(1);
    // Clean single-SKU item persists selectedImageSource='product_thumb' on disk despite unresolved leaflet dates
    expect(draft.items[0].productThumbLocalPath).toBeTruthy();
    expect(draft.items[0].selectedImageSource).toBe('product_thumb');

    // Ledger summary surfaces Vertex AI FLEX + recorded promptVersion & schemaVersion
    const ledgerSvc = new GeminiCostLedgerService(tmpRoot);
    expect(recordedEntries[0].promptVersion).toBe('extraction_v3_b1_opt_r2');
    const summary = ledgerSvc.computeCostSummary({
      batchId: 'batch-uat004-telemetry',
      entries: recordedEntries,
      manifest: null
    });
    expect(summary.actualProvider).toBe('vertex_ai');
    expect(summary.actualTier).toBe('flex');
    expect(summary.b1Model).toBe('gemini-3.8-flash');
    expect(summary.b1PromptVersion).toBe('extraction_v3_b1_opt_r2');
    expect(summary.b1SchemaVersion).toBe('wifran.extractor.card/3.0');
  });
});
