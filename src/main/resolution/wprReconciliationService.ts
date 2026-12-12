import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { UnifiedBatchOffer } from '../../shared/types/batchExtraction'
import type {
  MatchingProposal,
  MatchingRunManifest,
  TemporaryProductGroup
} from '../../shared/types/catalogMatching'
import {
  WPR_OUTPUT_SCHEMA_VERSION,
  type WprInputOfferRecord,
  type WprNewProductV2,
  type WprNonItemExclusionRecord,
  type WprOutputV2Payload,
  type WprReconciledOfferDecision,
  type WprReconciliationSummary,
  type WprResolutionSessionState
} from '../../shared/types/productResolutionV2'
import { evaluateOfferCommercialSafeguards } from '../../shared/utils/packageQuantitySafeguards'
import type { SqlQueryable } from '../db/schemaCompatibilityService'
import { loadActiveCatalogSnapshotFromDb, sharedWprBatchExportService, type WprCatalogSnapshotData } from './wprBatchExportService'
import {
  areCatalogRowAndWprIdentityCompatible,
  buildStrictWprIdentityKey,
  newProductV2ToIdentityFields,
  normWprCompact
} from './wprIdentityCompatibility'
import { parseStrictJsonNoDuplicateKeys, sha256Hex } from './pythonCompatibleSerializer'
import { parseAndValidateWprOutputJson } from './wprOutputValidator'
import { getCommonTaxonomyCategory, isNonGroceryTaxonomyId, taxonomyIdToDeterministicUuid } from './taxonomyV1Registry'
import { countUnexportedWprOffers } from '../../shared/utils/batchWorkflowState'
import { evaluateBatchEpochStaleness, loadSystemRuntimeState } from './wprSessionEpochGuard'

export class WprReconciliationService {
  private loadBatchSourceOffers(batchDir: string, resBatchId: string): Map<string, WprInputOfferRecord> | undefined {
    try {
      // Read offers.json from persisted session directory or cached input archive if needed
      const offersJsonPath = path.join(batchDir, 'wpr-v2', 'batches', resBatchId, 'offers.json')
      if (fs.existsSync(offersJsonPath)) {
        const arr = JSON.parse(fs.readFileSync(offersJsonPath, 'utf8')) as WprInputOfferRecord[]
        return new Map(arr.map((o) => [o.offer_unique_id, o]))
      }
    } catch {
      // optional
    }
    return undefined
  }

  public async importResolutionJson(params: {
    batchDir: string
    rawJsonText: string
    fileName?: string | null
    offers: UnifiedBatchOffer[]
    catalogSnapshot?: WprCatalogSnapshotData | null
    pgClient?: SqlQueryable | null
    allowConflictReplacement?: boolean
    allowIsolatedTestDb?: boolean
  }): Promise<{
    outcome: 'accepted' | 'idempotent_replay' | 'rejected'
    resBatchId: string | null
    importOperationId: string
    errors: string[]
    warnings: string[]
    session: WprResolutionSessionState | null
  }> {
    const session = sharedWprBatchExportService.loadSession(params.batchDir)
    const importOperationId = crypto.randomUUID()
    const nowIso = new Date().toISOString()
    const resultSha = sha256Hex(Buffer.from(params.rawJsonText, 'utf8'))

    if (!session) {
      return {
        outcome: 'rejected',
        resBatchId: null,
        importOperationId,
        errors: ['SESSION_NOT_FOUND: No exported WPR v2.0 resolution session exists for this extraction batch.'],
        warnings: [],
        session: null
      }
    }

    let peek: any
    try {
      peek = parseStrictJsonNoDuplicateKeys<any>(params.rawJsonText)
    } catch (err: any) {
      const errors = [`INVALID_JSON: ${err?.message || String(err)}`]
      session.imports.push({
        importOperationId,
        resBatchId: 'unknown',
        batchVersion: 0,
        fileName: params.fileName ?? null,
        resultSha256: resultSha,
        outcome: 'rejected',
        errors,
        importedAt: nowIso
      })
      sharedWprBatchExportService.saveSessionAtomic(params.batchDir, session)
      return { outcome: 'rejected', resBatchId: null, importOperationId, errors, warnings: [], session }
    }

    if (peek && (peek.checkpoint_version || peek.schema_version === 'wpr.catalog_checkpoint/2.0')) {
      const errors = [
        `CHECKPOINT_REJECTED: Uploaded file "${params.fileName || 'JSON'}" is a checkpoint (${peek.checkpoint_version || peek.schema_version}). Upload the final consolidated "${WPR_OUTPUT_SCHEMA_VERSION}" result JSON.`
      ]
      return { outcome: 'rejected', resBatchId: null, importOperationId, errors, warnings: [], session }
    }

    const incomingBatchId = typeof peek?.batch_id === 'string' ? peek.batch_id : null
    if (!incomingBatchId) {
      const errors = ['MISSING_BATCH_ID: Imported JSON does not contain a valid batch_id field.']
      return { outcome: 'rejected', resBatchId: null, importOperationId, errors, warnings: [], session }
    }

    // Match solely by persisted batch_id (never filename!)
    const targetBatch = session.batches.find((b) => b.resBatchId === incomingBatchId && b.status !== 'superseded')
    if (!targetBatch) {
      const superseded = session.batches.find((b) => b.resBatchId === incomingBatchId && b.status === 'superseded')
      const errors = [
        superseded
          ? `STALE_BATCH_VERSION: Batch "${incomingBatchId}" has been superseded by a newer export version. Download and resolve the active batch ZIP.`
          : `UNKNOWN_BATCH_ID: Batch "${incomingBatchId}" does not match any active resolution batch in this extraction session.`
      ]
      session.imports.push({
        importOperationId,
        resBatchId: incomingBatchId,
        batchVersion: superseded?.batchVersion ?? 0,
        fileName: params.fileName ?? null,
        resultSha256: resultSha,
        outcome: 'rejected',
        errors,
        importedAt: nowIso
      })
      sharedWprBatchExportService.saveSessionAtomic(params.batchDir, session)
      return { outcome: 'rejected', resBatchId: incomingBatchId, importOperationId, errors, warnings: [], session }
    }

    // Idempotency check
    if ((targetBatch.status === 'imported' || targetBatch.status === 'reconciled') && targetBatch.importedResultSha256) {
      if (targetBatch.importedResultSha256 === resultSha) {
        session.imports.push({
          importOperationId,
          resBatchId: targetBatch.resBatchId,
          batchVersion: targetBatch.batchVersion,
          fileName: params.fileName ?? null,
          resultSha256: resultSha,
          outcome: 'idempotent_replay',
          errors: [],
          importedAt: nowIso
        })
        sharedWprBatchExportService.saveSessionAtomic(params.batchDir, session)
        return {
          outcome: 'idempotent_replay',
          resBatchId: targetBatch.resBatchId,
          importOperationId,
          errors: [],
          warnings: ['IDEMPOTENT_REPLAY: Identical result already imported for this batch.'],
          session
        }
      }
      if (!params.allowConflictReplacement) {
        const errors = [
          `CONFLICTING_BATCH_RESULT: Batch "${targetBatch.resBatchId}" already accepted result ${targetBatch.importedResultSha256.slice(0, 12)}. Conflicting replacement (${resultSha.slice(0, 12)}) rejected to preserve accepted state.`
        ]
        session.imports.push({
          importOperationId,
          resBatchId: targetBatch.resBatchId,
          batchVersion: targetBatch.batchVersion,
          fileName: params.fileName ?? null,
          resultSha256: resultSha,
          outcome: 'rejected',
          errors,
          importedAt: nowIso
        })
        sharedWprBatchExportService.saveSessionAtomic(params.batchDir, session)
        return { outcome: 'rejected', resBatchId: targetBatch.resBatchId, importOperationId, errors, warnings: [], session }
      }
    }

    // Always validate product_id references against the batch's ORIGINAL persisted snapshot
    // (never substitute newer post-export DB rows as if they existed at ZIP creation time!)
    let persistedSnapshot: WprCatalogSnapshotData | null = null
    try {
      persistedSnapshot = sharedWprBatchExportService.loadPersistedBatchCatalogSnapshot(
        params.batchDir,
        targetBatch.resBatchId,
        targetBatch.catalogSnapshotSha256
      )
    } catch (snapErr: any) {
      const errors = [snapErr?.message || String(snapErr)]
      session.imports.push({
        importOperationId,
        resBatchId: targetBatch.resBatchId,
        batchVersion: targetBatch.batchVersion,
        fileName: params.fileName ?? null,
        resultSha256: resultSha,
        outcome: 'rejected',
        errors,
        importedAt: nowIso
      })
      sharedWprBatchExportService.saveSessionAtomic(params.batchDir, session)
      return { outcome: 'rejected', resBatchId: targetBatch.resBatchId, importOperationId, errors, warnings: [], session }
    }

    const validationSnapshot = persistedSnapshot ?? params.catalogSnapshot
    const validation = parseAndValidateWprOutputJson({
      rawJsonText: params.rawJsonText,
      batch: targetBatch,
      sourceOffersById: this.loadBatchSourceOffers(params.batchDir, targetBatch.resBatchId),
      catalogSnapshot: validationSnapshot
    })

    if (!validation.valid || !validation.payload) {
      session.imports.push({
        importOperationId,
        resBatchId: targetBatch.resBatchId,
        batchVersion: targetBatch.batchVersion,
        fileName: params.fileName ?? null,
        resultSha256: resultSha,
        outcome: 'rejected',
        errors: validation.errors,
        importedAt: nowIso
      })
      sharedWprBatchExportService.saveSessionAtomic(params.batchDir, session)
      return {
        outcome: 'rejected',
        resBatchId: targetBatch.resBatchId,
        importOperationId,
        errors: validation.errors,
        warnings: validation.warnings,
        session
      }
    }

    // Persist validated result atomically
    const resDir = path.join(sharedWprBatchExportService.getWprDir(params.batchDir), 'batches', targetBatch.resBatchId)
    fs.mkdirSync(resDir, { recursive: true })
    const resultPath = path.join(resDir, 'result.json')
    const tmpResultPath = `${resultPath}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmpResultPath, JSON.stringify(validation.payload, null, 2), 'utf8')
    fs.renameSync(tmpResultPath, resultPath)

    targetBatch.status = 'imported'
    targetBatch.importedAt = nowIso
    targetBatch.importedOperationId = importOperationId
    targetBatch.importedResultSha256 = resultSha
    targetBatch.importedFileName = params.fileName ?? null
    targetBatch.validationResult = {
      valid: true,
      errors: [],
      warnings: validation.warnings,
      recalculatedSummary: validation.recalculatedSummary
    }

    session.imports.push({
      importOperationId,
      resBatchId: targetBatch.resBatchId,
      batchVersion: targetBatch.batchVersion,
      fileName: params.fileName ?? null,
      resultSha256: resultSha,
      outcome: 'accepted',
      errors: [],
      importedAt: nowIso
    })
    session.reconciliation = null // Recompute if replaced or all batches now complete

    if (params.pgClient) {
      try {
        await params.pgClient.query(
          `INSERT INTO public.wpr_resolution_imports (
             import_operation_id, batch_id, extraction_session_id, result_sha256, schema_version, status, reconciled_summary
           ) VALUES ($1,$2,$3,$4,$5,'validated',$6::jsonb)
           ON CONFLICT (batch_id, result_sha256) DO NOTHING`,
          [
            importOperationId,
            targetBatch.resBatchId,
            session.extractionSessionId,
            resultSha,
            WPR_OUTPUT_SCHEMA_VERSION,
            JSON.stringify(validation.recalculatedSummary || {})
          ]
        )
        await params.pgClient.query(
          `UPDATE public.wpr_resolution_batches SET status = 'imported', updated_at = now() WHERE batch_id = $1`,
          [targetBatch.resBatchId]
        )
      } catch {
        // Ignore gracefully if pre-022 DB schema
      }
    }

    sharedWprBatchExportService.saveSessionAtomic(params.batchDir, session)

    // Auto-reconcile as soon as all active batches are validated!
    const refreshed = sharedWprBatchExportService.loadSession(params.batchDir)!
    if (refreshed.completenessGate.allBatchesValidated) {
      await this.reconcileSessionBatches({
        batchDir: params.batchDir,
        offers: params.offers,
        pgClient: params.pgClient,
        liveCatalogSnapshot: params.catalogSnapshot,
        allowIsolatedTestDb: params.allowIsolatedTestDb
      })
    }

    return {
      outcome: 'accepted',
      resBatchId: targetBatch.resBatchId,
      importOperationId,
      errors: [],
      warnings: validation.warnings,
      session: sharedWprBatchExportService.loadSession(params.batchDir)
    }
  }

  public async reconcileSessionBatches(params: {
    batchDir: string
    offers: UnifiedBatchOffer[]
    pgClient?: SqlQueryable | null
    liveCatalogSnapshot?: WprCatalogSnapshotData | null
    allowIsolatedTestDb?: boolean
  }): Promise<{
    session: WprResolutionSessionState
    matchingManifest: MatchingRunManifest
    reconciliation: WprReconciliationSummary
  }> {
    const session = sharedWprBatchExportService.loadSession(params.batchDir)
    if (!session) {
      throw new Error('WPR_SESSION_MISSING: Cannot reconcile without an active WPR resolution session.')
    }
    const activeBatches = session.batches.filter((b) => b.status !== 'superseded')
    if (
      activeBatches.length === 0 ||
      activeBatches.some((b) => b.status !== 'imported' && b.status !== 'reconciled')
    ) {
      throw new Error('WPR_INCOMPLETE_BATCHES: All active resolution batches must be imported and validated before reconciliation.')
    }
    const unexportedCount = countUnexportedWprOffers({ currentOffers: params.offers, wprSession: session })
    if (unexportedCount > 0) {
      throw new Error(
        `WPR_SUPPLEMENTAL_EXPORT_REQUIRED: ${unexportedCount} eligible extracted offer(s) are not yet covered by active WPR batches. Export and resolve the supplemental WPR batch before final reconciliation.`
      )
    }

    // Load latest live catalog snapshot if pgClient supplied (required for operational live_db sessions!)
    if (!params.pgClient && session.catalogSourceMode !== 'explicit_offline_test' && !session.isolatedOfflineTestOnly && !params.liveCatalogSnapshot) {
      throw new Error(
        'WPR_LIVE_CATALOG_REQUIRED_FOR_RECONCILIATION: Live database connection is required to revalidate current catalog state during reconciliation.'
      )
    }
    const runtimeEpoch = await loadSystemRuntimeState(params.pgClient, {
      allowPre024LegacyFallback: Boolean(
        params.allowIsolatedTestDb ||
          (!params.pgClient && (session.isolatedOfflineTestOnly || session.catalogSourceMode === 'explicit_offline_test'))
      )
    })
    if (runtimeEpoch.exists && !session.isolatedOfflineTestOnly && session.catalogSourceMode !== 'explicit_offline_test') {
      const epochCheck = evaluateBatchEpochStaleness({
        liveState: runtimeEpoch,
        session,
        offers: params.offers
      })
      if (epochCheck.sessionStale) {
        session.staleEpochReason = epochCheck.sessionStaleReason
        sharedWprBatchExportService.saveSessionAtomic(params.batchDir, session)
        throw new Error(epochCheck.sessionStaleReason!)
      }
      session.resetGeneration = runtimeEpoch.resetGeneration
      session.catalogEpochId = runtimeEpoch.catalogEpochId
      session.staleEpochReason = null
    }
    const liveCatalog =
      params.pgClient
        ? await loadActiveCatalogSnapshotFromDb(params.pgClient)
        : params.liveCatalogSnapshot || { brands: [], products: [] }

    // Map taxonomy IDs -> live DB category UUIDs (preferring live DB categories.taxonomy_id if present)
    const dbCategoryUuidByTaxId = new Map<string, string>()
    if (params.pgClient) {
      try {
        const catRes = await params.pgClient.query<{ id: string; taxonomy_id?: string | null }>(
          `SELECT id, taxonomy_id FROM public.categories WHERE taxonomy_id IS NOT NULL`
        )
        for (const r of catRes.rows || []) {
          if (r.taxonomy_id && r.id) dbCategoryUuidByTaxId.set(r.taxonomy_id, String(r.id))
        }
      } catch {
        // pre-022 fallback uses deterministic UUIDs
      }
    }
    const resolveDbCategoryId = (taxId: string | null): string | null => {
      if (!taxId) return null
      return dbCategoryUuidByTaxId.get(taxId) || taxonomyIdToDeterministicUuid(taxId)
    }

    const dbProdById = new Map<string, any>()
    for (const p of liveCatalog.products) {
      dbProdById.set(String(p.id), p)
    }

    const brandIndex = new Map<string, { id: string; name_en: string | null; name_ar: string | null }>()
    for (const b of liveCatalog.brands) {
      if (b.is_active === false) continue
      for (const candidateName of [b.normalized_key, b.name_en, b.name_ar]) {
        const nk = normWprCompact(candidateName)
        if (nk && !brandIndex.has(nk)) {
          brandIndex.set(nk, { id: b.id, name_en: b.name_en, name_ar: b.name_ar })
        }
      }
    }

    const offersByKey = new Map<string, UnifiedBatchOffer>(params.offers.map((o) => [o.batchOfferKey, o]))
    const reconciledNewKeyMap = new Map<
      string,
      {
        reconciledKey: string
        dbReuseProductId: string | null
        tempGroup: TemporaryProductGroup
        taxonomyId: string
        sourceBatches: Set<string>
        representativeNewProduct: WprNewProductV2
      }
    >()
    const qualifiedRefToReconciledKey = new Map<string, { kind: 'existing' | 'temporary'; id: string; quality: 'supported' | 'provisional' }>()
    const decisionsByOfferKey: Record<string, WprReconciledOfferDecision> = {}
    const proposals: Record<string, MatchingProposal> = {}
    const temporaryProducts: Record<string, TemporaryProductGroup> = {}
    const nonItemExclusions: WprNonItemExclusionRecord[] = []
    const warnings: string[] = []
    const stagedBrandKeys = new Set<string>()
    const reusedBrandIds = new Set<string>()
    const existingCatVotes = new Map<string, Array<{ cat: string; supported: boolean; sourceBatch: string }>>()
    const existingCatTracker = new Map<string, string>()

    let mappedOffersCount = 0
    let nonItemOffersCount = 0
    let unidentifiedOffersCount = 0
    let existingMatchesCount = 0
    let newProductsMergedAcrossBatchesCount = 0
    let newProductsDeduplicatedAgainstDbCount = 0
    let supportedNewProductsCount = 0
    let provisionalNewProductsCount = 0
    let categoryConflictsResolvedCount = 0
    let publicationReadyOffersCount = 0
    let exceptionalReviewOffersCount = 0
    let autoExcludedNonItemCount = 0

    // Load all batch results first
    const batchPayloads: Array<{ batch: (typeof activeBatches)[number]; payload: WprOutputV2Payload }> = []
    for (const b of activeBatches) {
      const resultPath = path.join(sharedWprBatchExportService.getWprDir(params.batchDir), 'batches', b.resBatchId, 'result.json')
      const payload = JSON.parse(fs.readFileSync(resultPath, 'utf8')) as WprOutputV2Payload
      batchPayloads.push({ batch: b, payload })
    }

    // 1. Reconcile all new_products across batches and against live DB catalog
    for (const { batch, payload } of batchPayloads) {
      for (const np of payload.new_products || []) {
        const qualifiedRef = `${batch.resBatchId}::${np.new_ref}`

        // Resolve brand cleanly against registry
        let matchedBrandId: string | null = np.brand_id || null
        if (!matchedBrandId && !np.unbranded) {
          for (const candidateBrand of [np.brand_en, np.brand_ar]) {
            const bk = normWprCompact(candidateBrand)
            if (bk && brandIndex.has(bk)) {
              matchedBrandId = brandIndex.get(bk)!.id
              break
            }
          }
        }
        if (matchedBrandId) {
          reusedBrandIds.add(matchedBrandId)
        } else if (!np.unbranded && (np.brand_en || np.brand_ar)) {
          stagedBrandKeys.add(normWprCompact(np.brand_en || np.brand_ar))
        }

        const brandKey = matchedBrandId
          ? `brand:${matchedBrandId}`
          : np.unbranded
            ? 'unbranded'
            : normWprCompact(np.brand_en || np.brand_ar) || 'unknown'

        // Check if an identical supported product already exists in live DB catalog (using strict shared identity rules!)
        if (np.quality === 'supported' && liveCatalog.products.length > 0) {
          const identityFields = newProductV2ToIdentityFields(np)
          const matchingDbProd = liveCatalog.products.find((dbProd) =>
            areCatalogRowAndWprIdentityCompatible(dbProd, identityFields, matchedBrandId)
          )
          if (matchingDbProd) {
            newProductsDeduplicatedAgainstDbCount++
            qualifiedRefToReconciledKey.set(qualifiedRef, {
              kind: 'existing',
              id: String(matchingDbProd.id),
              quality: matchingDbProd.identity_quality === 'provisional' ? 'provisional' : 'supported'
            })
            continue
          }
        }

        // Compute strict reconciliation key: supported merges compatible defs; provisional stays batch+ref scoped!
        const canonicalDedupKey =
          np.quality === 'supported'
            ? `sup:${buildStrictWprIdentityKey({
                identity_type: np.identity_type,
                brand_key: brandKey,
                name_en: np.name_en,
                name_ar: np.name_ar,
                variant_en: np.variant_en,
                variant_ar: np.variant_ar,
                size_value: np.size_value,
                size_unit: np.size_unit,
                pack_count: np.pack_count,
                packaging: np.packaging,
                package_form: np.package_form,
                model: np.model,
                sale_unit_type: np.sale_unit_type,
                attributes: np.attributes
              })}`
            : `prov:${qualifiedRef}`

        const existingStaged = reconciledNewKeyMap.get(canonicalDedupKey)
        if (existingStaged) {
          if (!existingStaged.sourceBatches.has(batch.resBatchId)) {
            newProductsMergedAcrossBatchesCount++
            existingStaged.sourceBatches.add(batch.resBatchId)
          }
          qualifiedRefToReconciledKey.set(qualifiedRef, {
            kind: 'temporary',
            id: existingStaged.reconciledKey,
            quality: np.quality
          })
          continue
        }

        const tempId =
          np.quality === 'supported'
            ? `TEMP_${sha256Hex(canonicalDedupKey).slice(0, 12)}`
            : `TEMP_${batch.resBatchId}_${np.new_ref}`

        const tempGroup: TemporaryProductGroup = {
          temporaryId: tempId,
          canonicalFingerprint: canonicalDedupKey,
          brandKey,
          brandNameEn: np.brand_en ?? (matchedBrandId ? liveCatalog.brands.find((b) => b.id === matchedBrandId)?.name_en ?? null : null),
          brandNameAr: np.brand_ar ?? (matchedBrandId ? liveCatalog.brands.find((b) => b.id === matchedBrandId)?.name_ar ?? null : null),
          productNameEn: np.name_en,
          productNameAr: np.name_ar,
          variantOrFlavor: np.variant_en || np.variant_ar || null,
          eachSizeValue: np.size_value,
          eachSizeUnit: np.size_unit,
          innerPackCount: np.pack_count ?? 1,
          saleUnitType: np.sale_unit_type || 'unknown',
          productForm: np.package_form || null,
          fatContent: typeof np.attributes?.fat_content === 'string' ? np.attributes.fat_content : null,
          sourceOfferKeys: [],
          retailers: [],
          sampleThumbCropPath: null,
          operatorDecision: 'proposed',
          validationWarnings: np.quality === 'provisional' ? ['PROVISIONAL_IDENTITY_QUALITY'] : [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }

        // Attach WPR v2.0 provenance fields on temporary group
        ;(tempGroup as any).wprIdentityType = np.identity_type
        ;(tempGroup as any).wprIdentityQuality = np.quality
        ;(tempGroup as any).wprModelNumber = np.model
        ;(tempGroup as any).wprPackageForm = np.package_form
        ;(tempGroup as any).wprPackagingType = np.packaging
        ;(tempGroup as any).wprApprovedTaxonomyId = np.category
        ;(tempGroup as any).wprCategoryId = resolveDbCategoryId(np.category)
        ;(tempGroup as any).wprBrandId = matchedBrandId
        ;(tempGroup as any).wprResolutionBatchId = batch.resBatchId
        ;(tempGroup as any).wprAttributes = np.attributes

        if (np.quality === 'supported') supportedNewProductsCount++
        else provisionalNewProductsCount++

        reconciledNewKeyMap.set(canonicalDedupKey, {
          reconciledKey: tempId,
          dbReuseProductId: null,
          tempGroup,
          taxonomyId: np.category,
          sourceBatches: new Set([batch.resBatchId]),
          representativeNewProduct: np
        })
        temporaryProducts[tempId] = tempGroup
        qualifiedRefToReconciledKey.set(qualifiedRef, {
          kind: 'temporary',
          id: tempId,
          quality: np.quality
        })
      }
    }

    // 2. Reconcile every offer decision against live catalog + reconciled new definitions + commercial safeguards
    for (const { batch, payload } of batchPayloads) {
      for (const om of payload.offer_matches || []) {
        const batchOfferKey = batch.offerKeyByUniqueId[om.id]
        const offer = offersByKey.get(batchOfferKey)
        if (!batchOfferKey || !offer) {
          warnings.push(`OFFER_KEY_MISSING_FOR_RECONCILIATION:${om.id}`)
          continue
        }

        const reviewReasons: string[] = []
        // Run authoritative commercial quantity safeguards (preserving B1 prices/dates/quantities!)
        const commSafeguard = evaluateOfferCommercialSafeguards(offer)
        const hasPrice = typeof offer.promoPrice === 'number' && Number.isFinite(offer.promoPrice) && offer.promoPrice > 0
        if (!hasPrice) reviewReasons.push('MISSING_OR_INVALID_PROMO_PRICE')

        if (om.status === 'non_item' || om.status === 'unidentified') {
          const isNonItem = om.status === 'non_item'
          if (isNonItem) {
            nonItemOffersCount++
            autoExcludedNonItemCount++
            nonItemExclusions.push({
              offerUniqueId: om.id,
              batchOfferKey,
              resBatchId: batch.resBatchId,
              sourceOfferId: offer.sourceOfferId,
              leafletId: offer.leafletId,
              pageNumber: offer.sourcePage || 1,
              titleAr: offer.titleAr ?? null,
              titleEn: offer.titleEn ?? null,
              offerCardCropPath: offer.offerCardCropPath ?? null,
              basis: om.basis,
              scope: om.scope,
              coverage: om.coverage,
              exclusionReason: om.note || 'non_item_promotion',
              excludedAt: new Date().toISOString()
            })
          } else {
            unidentifiedOffersCount++
            exceptionalReviewOffersCount++
            reviewReasons.push(`UNIDENTIFIED_OFFER:${om.note || 'unidentified'}`)
          }

          decisionsByOfferKey[batchOfferKey] = {
            offerUniqueId: om.id,
            batchOfferKey,
            resBatchId: batch.resBatchId,
            status: om.status,
            scope: om.scope,
            coverage: om.coverage,
            basis: om.basis,
            note: om.note ?? null,
            approvedTaxonomyId: om.category ?? null,
            primaryMatchType: om.status,
            reconciledTemporaryKey: null,
            existingProductId: null,
            associationQuality: null,
            exactIdentityCandidate: false,
            exactComparisonAllowed: false,
            publicationReady: false,
            autoExcludedNonItem: isNonItem,
            requiresExceptionalReview: !isNonItem,
            reviewReasons: isNonItem ? [`AUTO_EXCLUDED_NON_ITEM:${om.note || 'non_item'}`] : reviewReasons,
            memberLinks: []
          }

          proposals[batchOfferKey] = {
            batchOfferKey,
            sourceOfferId: offer.sourceOfferId,
            sourcePage: offer.sourcePage,
            leafletId: offer.leafletId,
            supermarketName: offer.supermarketName ?? null,
            decision: 'unresolved',
            matchMethod: 'gemini_medium',
            matchedProductId: null,
            matchedProduct: null,
            temporaryId: null,
            confidence: 'low',
            // Valid non_item promotions are auto-classified as excluded ('deferred') via wprResolution with zero manual review!
            operatorDecision: 'proposed',
            operatorNotes: isNonItem ? `Auto-excluded non-item promotion: ${om.note || 'non_item'}` : undefined,
            matchedDatabaseContext: session.databaseContext,
            validationIssues: (isNonItem ? [`AUTO_EXCLUDED_NON_ITEM:${om.note || 'non_item'}`] : reviewReasons).map((code) => ({
              severity: (isNonItem ? 'info' : 'warning') as 'info' | 'warning',
              code,
              message: code
            })),
            updatedAt: new Date().toISOString()
          }
          ;(proposals[batchOfferKey] as any).wprResolution = decisionsByOfferKey[batchOfferKey]
          continue
        }

        mappedOffersCount++
        const memberLinks: WprReconciledOfferDecision['memberLinks'] = []
        let primaryExistingId: string | null = null
        let primaryTempKey: string | null = null
        let primaryQual: 'supported' | 'likely' = 'likely'
        let primaryNewQual: 'supported' | 'provisional' | null = null
        let exactIdentityCandidate = false
        let exactComparisonAllowed = false
        let primaryTaxonomy = om.category || null

        const rawSubItems: any[] = Array.isArray((offer as any).sub_items)
          ? (offer as any).sub_items
          : Array.isArray((offer.canonical as any)?.reconciled_v3?.sub_items)
            ? (offer.canonical as any).reconciled_v3.sub_items
            : []
        const subItemByRef = new Map<string, any>(
          rawSubItems
            .filter((s) => s && typeof s.sub_item_ref === 'string')
            .map((s) => [s.sub_item_ref, s])
        )
        const extractSubMeta = (subRef: string | null) => {
          const s = subRef ? subItemByRef.get(subRef) : undefined
          const rawSubPrice = s ? Number(s.promo_price ?? s.sub_item_price ?? s.offer_price ?? NaN) : NaN
          return {
            subItemPrice: Number.isFinite(rawSubPrice) && rawSubPrice > 0 ? rawSubPrice : null,
            subItemTitleEn: typeof s?.product_name_en === 'string' ? s.product_name_en : null,
            subItemTitleAr: typeof s?.product_name_ar === 'string' ? s.product_name_ar : null,
            subItemSizeValue: typeof s?.each_size_value === 'number' && Number.isFinite(s.each_size_value) ? s.each_size_value : null,
            subItemSizeUnit: typeof s?.each_size_unit === 'string' ? s.each_size_unit : null,
            subItemPackCount: typeof s?.manufacturer_pack_count === 'number' && Number.isInteger(s.manufacturer_pack_count) && s.manufacturer_pack_count > 0 ? s.manufacturer_pack_count : null
          }
        }

        for (const link of om.matches) {
          const subRef = link.sub ?? null
          const subMeta = extractSubMeta(subRef)
          if (link.product_id !== undefined && link.product_id !== null) {
            const pidStr = String(link.product_id)
            const liveProd = dbProdById.get(pidStr)
            const liveModStatus = String(liveProd?.moderation_status ?? liveProd?.verification_status ?? 'clear').toLowerCase()
            if (!liveProd || liveProd.is_active === false || liveModStatus === 'rejected' || liveModStatus === 'disputed') {
              reviewReasons.push(`EXISTING_PRODUCT_MISSING_OR_INACTIVE:${pidStr}`)
            } else {
              const votes = existingCatVotes.get(pidStr) || []
              votes.push({ cat: link.category, supported: link.quality === 'supported', sourceBatch: batch.resBatchId })
              existingCatVotes.set(pidStr, votes)
              existingCatTracker.set(pidStr, liveProd.category_unique_id || link.category)
            }

            if (!primaryExistingId && !primaryTempKey) {
              primaryExistingId = pidStr
              primaryQual = link.quality
              primaryTaxonomy = primaryTaxonomy || link.category
              existingMatchesCount++
            }
            if (link.exact_identity_candidate) exactIdentityCandidate = true
            const isSufficientExistingIdentity =
              Boolean(liveProd) &&
              liveProd?.is_active !== false &&
              liveModStatus !== 'rejected' &&
              liveModStatus !== 'disputed' &&
              (liveProd?.identity_quality === 'supported' ||
                (liveProd?.identity_quality == null && liveProd?.verification_status === 'verified'))
            // Conservative exact comparison check (single product only; multi-product assortment/bundle keeps comparisonDisabled!)
            if (
              link.quality === 'supported' &&
              link.exact_identity_candidate &&
              om.scope === 'single' &&
              om.coverage === 'complete' &&
              om.matches.length === 1 &&
              !link.source_correction &&
              isSufficientExistingIdentity &&
              !commSafeguard.suppressUnitPrice
            ) {
              exactComparisonAllowed = true
            }

            memberLinks.push({
              targetKind: 'existing',
              existingProductId: pidStr,
              reconciledTemporaryKey: null,
              qualifiedNewRef: null,
              approvedTaxonomyId: link.category,
              quality: link.quality,
              sub: subRef,
              ...subMeta,
              note: link.note ?? null,
              sourceCorrection: link.source_correction ?? null,
              exactIdentityCandidate: Boolean(link.exact_identity_candidate)
            })
          } else if (link.new_ref) {
            const qRef = `${batch.resBatchId}::${link.new_ref}`
            const target = qualifiedRefToReconciledKey.get(qRef)
            if (!target) {
              reviewReasons.push(`UNRECONCILED_NEW_REF:${qRef}`)
            } else if (target.kind === 'existing') {
              const reusedLive = dbProdById.get(target.id)
              const reusedModStatus = String(reusedLive?.moderation_status ?? reusedLive?.verification_status ?? 'clear').toLowerCase()
              if (!reusedLive || reusedLive.is_active === false || reusedModStatus === 'rejected' || reusedModStatus === 'disputed') {
                reviewReasons.push(`EXISTING_PRODUCT_MISSING_OR_INACTIVE:${target.id}`)
              }
              if (!primaryExistingId && !primaryTempKey) {
                primaryExistingId = target.id
                primaryQual = link.quality
                primaryTaxonomy = primaryTaxonomy || link.category
                existingMatchesCount++
              }
              if (link.exact_identity_candidate && om.matches.length === 1 && om.scope === 'single') {
                exactIdentityCandidate = true
              }
              const isSufficientReusedIdentity =
                Boolean(reusedLive) &&
                reusedLive?.is_active !== false &&
                reusedModStatus !== 'rejected' &&
                reusedModStatus !== 'disputed' &&
                (reusedLive?.identity_quality === 'supported' ||
                  (reusedLive?.identity_quality == null && reusedLive?.verification_status === 'verified'))
              if (
                link.quality === 'supported' &&
                link.exact_identity_candidate &&
                om.scope === 'single' &&
                om.coverage === 'complete' &&
                om.matches.length === 1 &&
                !link.source_correction &&
                isSufficientReusedIdentity &&
                !commSafeguard.suppressUnitPrice
              ) {
                exactComparisonAllowed = true
              }
              memberLinks.push({
                targetKind: 'existing',
                existingProductId: target.id,
                reconciledTemporaryKey: null,
                qualifiedNewRef: qRef,
                approvedTaxonomyId: link.category,
                quality: link.quality,
                sub: subRef,
                ...subMeta,
                note: link.note ?? null,
                sourceCorrection: link.source_correction ?? null,
                exactIdentityCandidate: Boolean(link.exact_identity_candidate)
              })
            } else {
              const tempGrp = temporaryProducts[target.id]
              if (tempGrp) {
                if (!tempGrp.sourceOfferKeys.includes(batchOfferKey)) {
                  tempGrp.sourceOfferKeys.push(batchOfferKey)
                }
                if (offer.supermarketName && !tempGrp.retailers.includes(offer.supermarketName)) {
                  tempGrp.retailers.push(offer.supermarketName)
                }
                if (!tempGrp.sampleThumbCropPath && offer.offerCardCropPath) {
                  tempGrp.sampleThumbCropPath = offer.offerCardCropPath
                }
              }
              if (!primaryExistingId && !primaryTempKey) {
                primaryTempKey = target.id
                primaryQual = link.quality
                primaryNewQual = target.quality
                primaryTaxonomy = primaryTaxonomy || link.category
              }
              if (link.exact_identity_candidate && om.matches.length === 1 && om.scope === 'single') {
                exactIdentityCandidate = true
              }
              // Newly created supported single-SKU catalog products are eligible for exact comparison
              // whenever association quality, scope, coverage, and unit-pricing checks are all satisfied.
              const isSupportedNewProduct = target.quality === 'supported'
              if (
                link.quality === 'supported' &&
                link.exact_identity_candidate &&
                om.scope === 'single' &&
                om.coverage === 'complete' &&
                om.matches.length === 1 &&
                !link.source_correction &&
                isSupportedNewProduct &&
                !commSafeguard.suppressUnitPrice
              ) {
                exactComparisonAllowed = true
              }
              memberLinks.push({
                targetKind: 'new',
                existingProductId: null,
                reconciledTemporaryKey: target.id,
                qualifiedNewRef: qRef,
                approvedTaxonomyId: link.category,
                quality: link.quality,
                sub: subRef,
                ...subMeta,
                note: link.note ?? null,
                sourceCorrection: link.source_correction ?? null,
                exactIdentityCandidate: Boolean(link.exact_identity_candidate)
              })
            }
          }
        }

        const primaryMatchType: WprReconciledOfferDecision['primaryMatchType'] = primaryExistingId
          ? 'existing'
          : primaryNewQual === 'supported'
            ? 'new_supported'
            : 'new_provisional'

        const requiresExceptionalReview = reviewReasons.length > 0
        const publicationReady = !requiresExceptionalReview && memberLinks.length > 0 && hasPrice
        if (publicationReady) publicationReadyOffersCount++
        else exceptionalReviewOffersCount++

        decisionsByOfferKey[batchOfferKey] = {
          offerUniqueId: om.id,
          batchOfferKey,
          resBatchId: batch.resBatchId,
          status: om.status,
          scope: om.scope,
          coverage: om.coverage,
          basis: om.basis,
          note: om.note ?? null,
          approvedTaxonomyId: primaryTaxonomy,
          primaryMatchType,
          reconciledTemporaryKey: primaryTempKey,
          existingProductId: primaryExistingId,
          associationQuality: primaryQual,
          exactIdentityCandidate: !requiresExceptionalReview && exactIdentityCandidate,
          exactComparisonAllowed: !requiresExceptionalReview && exactComparisonAllowed,
          publicationReady,
          requiresExceptionalReview,
          reviewReasons,
          memberLinks
        }

        const primaryLiveProd = primaryExistingId ? dbProdById.get(primaryExistingId) : null
        proposals[batchOfferKey] = {
          batchOfferKey,
          sourceOfferId: offer.sourceOfferId,
          sourcePage: offer.sourcePage,
          leafletId: offer.leafletId,
          supermarketName: offer.supermarketName ?? null,
          decision: requiresExceptionalReview ? 'unresolved' : primaryExistingId ? 'existing' : 'temporary',
          matchMethod: 'deterministic',
          matchedProductId: primaryExistingId,
          matchedProduct: primaryLiveProd
            ? {
                id: String(primaryLiveProd.id),
                brand: primaryLiveProd.brand_name || '',
                nameAr: primaryLiveProd.name_ar || '',
                nameEn: primaryLiveProd.name_en || '',
                variant: primaryLiveProd.variant_or_flavor ?? null,
                sizeValue: primaryLiveProd.each_size_value ?? null,
                sizeUnit: primaryLiveProd.each_size_unit ?? null,
                packCount: primaryLiveProd.inner_pack_count ?? null
              }
            : null,
          temporaryId: primaryTempKey,
          confidence: primaryQual === 'supported' ? 'high' : 'medium',
          // Accept reasonably supported likely & provisional associations with minimal operator review!
          operatorDecision: requiresExceptionalReview ? 'proposed' : 'approved',
          matchedDatabaseContext: session.databaseContext,
          validationIssues: reviewReasons.map((code) => ({
            severity: 'warning' as const,
            code,
            message: code
          })),
          updatedAt: new Date().toISOString()
        }
        // Store WPR v2.0 provenance on proposal for CatalogPublicationService
        ;(proposals[batchOfferKey] as any).wprResolution = decisionsByOfferKey[batchOfferKey]
        ;(proposals[batchOfferKey] as any).approvedTaxonomyId = primaryTaxonomy
        ;(proposals[batchOfferKey] as any).approvedCategoryId = resolveDbCategoryId(primaryTaxonomy)
        ;(proposals[batchOfferKey] as any).isNonGrocery = isNonGroceryTaxonomyId(primaryTaxonomy)
      }
    }

    // Deterministic resolution of any conflicting proposed category assignments across batches
    for (const [pidStr, votes] of existingCatVotes.entries()) {
      const distinctCats = Array.from(new Set(votes.map((v) => v.cat)))
      if (distinctCats.length <= 1) {
        if (distinctCats[0]) existingCatTracker.set(pidStr, distinctCats[0])
        continue
      }
      categoryConflictsResolvedCount++
      const liveProd = dbProdById.get(pidStr)
      if (liveProd?.category_unique_id && distinctCats.includes(liveProd.category_unique_id)) {
        existingCatTracker.set(pidStr, liveProd.category_unique_id)
        warnings.push(
          `CATEGORY_CONFLICT_RESOLVED_LIVE_DB:${pidStr}:${distinctCats.join(',')}=>${liveProd.category_unique_id}`
        )
        continue
      }
      // Vote deterministically by supported-link count -> frequency -> lexicographical order (or common ancestor if all fail)
      const scoreByCat = new Map<string, { supported: number; total: number }>()
      for (const v of votes) {
        const cur = scoreByCat.get(v.cat) || { supported: 0, total: 0 }
        if (v.supported) cur.supported++
        cur.total++
        scoreByCat.set(v.cat, cur)
      }
      const sorted = [...distinctCats].sort((a, b) => {
        const sa = scoreByCat.get(a)!
        const sb = scoreByCat.get(b)!
        if (sb.supported !== sa.supported) return sb.supported - sa.supported
        if (sb.total !== sa.total) return sb.total - sa.total
        return a.localeCompare(b)
      })
      const common = getCommonTaxonomyCategory(distinctCats)
      const winner = sorted[0] || common || distinctCats[0]
      existingCatTracker.set(pidStr, winner)
      warnings.push(`CATEGORY_CONFLICT_RESOLVED_DETERMINISTIC:${pidStr}:${distinctCats.join(',')}=>${winner}`)
    }

    const reconciliation: WprReconciliationSummary = {
      reconciledAt: new Date().toISOString(),
      totalReconciledOffers: Object.keys(decisionsByOfferKey).length,
      mappedOffersCount,
      nonItemOffersCount,
      unidentifiedOffersCount,
      existingMatchesCount,
      newProductDefinitionsTotal: Object.keys(temporaryProducts).length,
      newProductsMergedAcrossBatchesCount,
      newProductsDeduplicatedAgainstDbCount,
      supportedNewProductsCount,
      provisionalNewProductsCount,
      newBrandsStagedCount: stagedBrandKeys.size,
      reusedBrandsCount: reusedBrandIds.size,
      categoryAssignmentsCount: existingCatTracker.size,
      categoryConflictsResolvedCount,
      publicationReadyOffersCount,
      exceptionalReviewOffersCount,
      autoExcludedNonItemCount,
      nonItemExclusions,
      decisionsByOfferKey,
      warnings
    }

    for (const b of activeBatches) {
      b.status = 'reconciled'
      if (params.pgClient) {
        try {
          await params.pgClient.query(
            `UPDATE public.wpr_resolution_batches SET status = 'reconciled', updated_at = now() WHERE batch_id = $1`,
            [b.resBatchId]
          )
          const rec023Check = await params.pgClient.query<{ column_name: string }>(
            `SELECT column_name FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'wpr_resolution_batches'
               AND column_name = 'non_item_exclusions'`
          )
          if (rec023Check.rows.length > 0) {
            const batchNonItems = nonItemExclusions.filter((n) => n.resBatchId === b.resBatchId)
            await params.pgClient.query(
              `UPDATE public.wpr_resolution_batches
               SET non_item_exclusions = $2::jsonb, updated_at = now()
               WHERE batch_id = $1`,
              [b.resBatchId, JSON.stringify(batchNonItems)]
            )
          }
        } catch {
          // non-blocking in offline/partial-schema tests
        }
      }
    }

    session.reconciliation = reconciliation
    sharedWprBatchExportService.saveSessionAtomic(params.batchDir, session)

    const runId = `wpr_v2_${Date.now()}`
    const matchingManifest: MatchingRunManifest = {
      schemaVersion: '1.0',
      batchId: session.batchId,
      runId,
      status: 'completed',
      model: 'product_resolver_v2.0',
      thinkingLevel: 'MEDIUM',
      executionMode: 'flex',
      matchingDatabaseContext: session.databaseContext,
      createdAt: session.createdAt,
      updatedAt: reconciliation.reconciledAt,
      requestOrder: [],
      requests: {},
      proposals,
      temporaryProducts,
      brandSummaries: {},
      totals: {
        totalExtractedOffers: session.totalExtractedOffers,
        uniqueIdentitiesCount: Object.keys(temporaryProducts).length + existingMatchesCount,
        cacheMatchesCount: 0,
        deterministicMatchesCount: mappedOffersCount,
        geminiEvaluatedCount: 0,
        proposedExistingCount: existingMatchesCount,
        proposedTemporaryCount: Object.keys(temporaryProducts).length,
        unresolvedCount: exceptionalReviewOffersCount,
        validationWarningsCount: warnings.length,
        actualCostUsd: 0,
        estimatedCostUsd: 0,
        geminiRequestsCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0
      },
      runHistory: [
        {
          runId,
          mode: 'full',
          startedAt: session.createdAt,
          finishedAt: reconciliation.reconciledAt,
          status: 'completed',
          approvedMaxBudgetUsd: 0
        }
      ]
    }
    ;(matchingManifest as any).wprSessionId = session.extractionSessionId
    ;(matchingManifest as any).wprIsolatedOfflineTestOnly = Boolean(session.isolatedOfflineTestOnly)
    ;(matchingManifest as any).wprCompletenessGate = session.completenessGate
    ;(matchingManifest as any).wprResetGeneration = session.resetGeneration ?? null
    ;(matchingManifest as any).wprCatalogEpochId = session.catalogEpochId ?? null

    const matchManifestPath = path.join(params.batchDir, 'catalog-matching-manifest.json')
    const tmpMatchPath = `${matchManifestPath}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmpMatchPath, JSON.stringify(matchingManifest, null, 2), 'utf8')
    fs.renameSync(tmpMatchPath, matchManifestPath)

    // Also persist to canonical catalog-matching/matching-proposals.json used by Step 4 & publication
    const canonicalDir = path.join(params.batchDir, 'catalog-matching')
    if (!fs.existsSync(canonicalDir)) {
      fs.mkdirSync(canonicalDir, { recursive: true })
    }
    const canonicalPath = path.join(canonicalDir, 'matching-proposals.json')
    const tmpCanonicalPath = `${canonicalPath}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmpCanonicalPath, JSON.stringify(matchingManifest, null, 2), 'utf8')
    fs.renameSync(tmpCanonicalPath, canonicalPath)

    return {
      session: sharedWprBatchExportService.loadSession(params.batchDir)!,
      matchingManifest,
      reconciliation
    }
  }
}

export const sharedWprReconciliationService = new WprReconciliationService()
