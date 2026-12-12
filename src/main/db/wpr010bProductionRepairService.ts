import crypto from 'crypto'
import type { DatabaseContext } from './databaseEnvironmentResolver'
import type { SqlQueryable } from './schemaCompatibilityService'
import { sanitizePublicConsumerImageUrl } from '../../shared/utils/nonCatalogPublicationPolicy'
import { isAllowedDisplayImageRightsBasis } from '../../shared/utils/consumerImagePolicy'
import { detectImageMimeType } from './productImageEnrichmentService'
import {
  OWNER_AUTHORIZED_OFFER_CROP_RIGHTS_BASIS,
  PRIVATE_EVIDENCE_BUCKET,
  PUBLIC_OFFER_DISPLAY_IMAGES_BUCKET
} from './catalogPublicationService'
import {
  buildContentAddressedStoragePath,
  type StorageLifecycleAdapter
} from '../storage/stagedStorageLifecycleService'
import {
  computePublishPayloadFingerprint,
  recordJournalMutationsBatch,
  type BatchJournalMutationEntry
} from './publicationJournalAndUndoService'

export const WPR010B_REPAIR_SOURCE_KIND = 'promotional_leaflet_crop' as const
export const WPR010B_REPAIR_RIGHTS_BASIS = OWNER_AUTHORIZED_OFFER_CROP_RIGHTS_BASIS

export interface ClassificationRepairCandidate {
  offerId: string
  sourceOfferId: string
  sourceItemNumber: string | null
  titleEn: string | null
  fromAssortmentStatus: string
  toAssortmentStatus: 'single_sku'
  resolutionScope: string
  resolutionCoverage: string
  productId: string
  productNameEn: string | null
  productIdentityType: string
  productIdentityQuality: string
  associationQuality: string
  exactIdentityCandidate: boolean
  isSplitChild: boolean
  projectedTier: 'confirmed_exact' | 'likely_same_product'
  reason: string
}

export interface ClassificationRepairAssessment {
  totalPublishedOffers: number
  beforeComparisonTierCounts: Record<string, number>
  projectedAfterComparisonTierCounts: Record<string, number>
  totalRepairCandidatesCount: number
  confirmedExactUpgradeCount: number
  likelySameProductUpgradeCount: number
  breakdownByFromStatusAndTier: Array<{
    fromAssortmentStatus: string
    projectedTier: 'confirmed_exact' | 'likely_same_product'
    productIdentityType: string
    count: number
  }>
  preservedUntouchedCounts: {
    alreadySingleSku: number
    unassociatedOffers: number
    genuineAssortmentsAndBundles: number
    otherRestrictedSingleOffers: number
  }
  whiteSwanAndSunwhite: Array<{
    offerId: string
    sourceItemNumber: string | null
    titleEn: string | null
    offerPrice: number
    productId: string | null
    currentAssortmentStatus: string | null
    projectedAssortmentStatus: string | null
    currentComparisonTier: string | null
    projectedComparisonTier: string | null
  }>
  candidates: ClassificationRepairCandidate[]
}

export interface LocalCropEvidenceRecord {
  sourceItemNumber: string
  localCropPath: string
  contentSha256: string
  mimeType: string
  byteSize: number
}

export interface StorageCapacityCheckResult {
  passed: boolean
  estimatedNewStorageBytes: number
  existingDisplayBucketBytes: number | null
  maxBackfillBytesLimit: number
  bucketFileSizeLimitBytes: number | null
  maxSingleObjectBytes: number
  reason: string | null
}

export interface BackfillOfferCropPlan {
  offerId: string
  sourceOfferId: string
  sourceItemNumber: string | null
  titleEn: string | null
  resolutionType: 'direct_pso' | 'split_sibling_pso' | 'same_op_hash_verified'
  sourceBucket: string
  sourceObjectPath: string
  targetBucket: string
  targetObjectPath: string
  contentSha256: string
  mimeType: string
  byteSize: number
  targetPublicUrl: string
}

export interface UnavailableBackfillOffer {
  offerId: string
  sourceOfferId: string
  sourceItemNumber: string | null
  titleEn: string | null
  reason: string
}

export interface ImageBackfillAssessment {
  evidenceBucket: string
  evidenceBucketIsPublic: boolean | null
  displayBucket: string
  displayBucketIsPublic: boolean | null
  schemaSupportsPromotionalCrop: boolean
  rightsBasisAllowed: boolean
  totalPublishedOffers: number
  offersAlreadyApprovedDisplayCount: number
  eligibleOffersToBackfillCount: number
  matchedDirectPsoCount: number
  matchedSplitSiblingPsoCount: number
  matchedSameOpHashVerifiedCount: number
  ambiguousSiblingSkippedCount: number
  unavailableCount: number
  uniqueDisplayObjectsRequired: number
  alreadyPresentInDisplayBucketCount: number
  newDisplayObjectsToCopyCount: number
  estimatedNewStorageBytes: number
  expectedTotalDisplayImageRowsAfter: number
  capacityCheck: StorageCapacityCheckResult
  plans: BackfillOfferCropPlan[]
  unavailableOffers: UnavailableBackfillOffer[]
  whiteSwanImages: Array<{
    offerId: string
    sourceItemNumber: string | null
    hasCropPlan: boolean
    sourceObjectPath: string | null
    targetObjectPath: string | null
    targetPublicUrl: string | null
    contentSha256: string | null
    byteSize: number | null
  }>
}

export interface Wpr010bDryRunAssessment {
  targetContext: DatabaseContext | 'ISOLATED_TEST'
  targetProjectRef: string
  classificationRepair: ClassificationRepairAssessment
  imageBackfill: ImageBackfillAssessment
  procedures: {
    executionCommand: string
    rollbackCommandTemplate: string
    resumptionGuarantee: string
  }
}

export interface Wpr010bRepairExecutionResult {
  dryRun: boolean
  classificationOperationId: string | null
  imageBackfillOperationId: string | null
  classificationUpdatedCount: number
  classificationVerifiedAfter: Record<string, number>
  imageBackfillStats: {
    eligibleOffersCount: number
    insertedDisplayImageRows: number
    skippedAlreadyHadDisplayImage: number
    uniqueObjectsChecked: number
    uniqueObjectsCopied: number
    uniqueObjectsReused: number
    storageUploadRequests: number
    storageBytesCopied: number
    storageFailures: Array<{ objectPath: string; error: string }>
    unavailableOffersCount: number
  }
  errors: string[]
}

function resolveTargetExtensionAndMime(
  mimeRaw: string | null | undefined,
  objectPath: string
): { mimeType: string; ext: 'webp' | 'png' | 'jpg' } {
  const lowerMime = String(mimeRaw || '').trim().toLowerCase()
  if (lowerMime === 'image/png' || objectPath.toLowerCase().endsWith('.png')) {
    return { mimeType: 'image/png', ext: 'png' }
  }
  if (lowerMime === 'image/jpeg' || lowerMime === 'image/jpg' || /\.jpe?g$/i.test(objectPath)) {
    return { mimeType: 'image/jpeg', ext: 'jpg' }
  }
  return { mimeType: 'image/webp', ext: 'webp' }
}

function buildDisplayObjectPath(sha256: string, ext: string): string {
  return buildContentAddressedStoragePath({
    scopePrefix: 'offers',
    contentSha256: sha256,
    extension: ext
  })
}

async function mapWithBoundedConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return []
  const limit = Math.max(1, Math.min(concurrency, items.length))
  const results = new Array<R>(items.length)
  let nextIdx = 0
  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      const idx = nextIdx++
      if (idx >= items.length) break
      results[idx] = await worker(items[idx], idx)
    }
  })
  await Promise.all(runners)
  return results
}

export async function assessWpr010bProductionRepair(params: {
  pgClient: SqlQueryable
  storageAdapter: StorageLifecycleAdapter
  context: DatabaseContext | 'ISOLATED_TEST'
  targetProjectRef: string
  includeCandidateDetails?: boolean
  localCropEvidenceBySourceItem?: Map<string, LocalCropEvidenceRecord | LocalCropEvidenceRecord[]>
  maxBackfillBytesLimit?: number
}): Promise<Wpr010bDryRunAssessment> {
  const { pgClient, storageAdapter, context, targetProjectRef } = params
  const maxBackfillBytesLimit = params.maxBackfillBytesLimit ?? 500 * 1024 * 1024

  // -------------------------------------------------------------------------
  // 1. Classification Repair Assessment (Read-Only)
  // -------------------------------------------------------------------------
  const tierRes = await pgClient.query<{ comparison_tier: string; cnt: number }>(`
    SELECT comparison_tier, COUNT(*)::int AS cnt
    FROM public.v_consumer_offers
    GROUP BY comparison_tier
    ORDER BY cnt DESC
  `)
  const beforeComparisonTierCounts: Record<string, number> = {}
  for (const r of tierRes.rows) {
    beforeComparisonTierCounts[r.comparison_tier] = Number(r.cnt)
  }

  const offersFullRes = await pgClient.query<{
    offer_id: string
    source_offer_id: string
    source_item_number: string | null
    source_id: string
    source_offer_anchor: string | null
    last_publish_operation_id: string | null
    title_en: string | null
    offer_price: string
    status: string
    assortment_status: string | null
    resolution_scope: string | null
    resolution_coverage: string | null
    known_options_len: number
    current_comparison_tier: string | null
    assoc_cnt: number
    product_id: string | null
    product_name_en: string | null
    product_identity_type: string | null
    product_identity_quality: string | null
    product_is_active: boolean | null
    product_moderation_status: string | null
    primary_assoc_quality: string | null
    primary_exact_candidate: boolean | null
  }>(`
    WITH assoc AS (
      SELECT
        opa.offer_id,
        COUNT(*)::int AS assoc_cnt,
        MAX(opa.product_id::text) FILTER (WHERE opa.is_primary = true) AS primary_product_id,
        MAX(opa.association_quality) FILTER (WHERE opa.is_primary = true) AS primary_assoc_quality,
        BOOL_OR(opa.exact_identity_candidate) FILTER (WHERE opa.is_primary = true) AS primary_exact_candidate
      FROM public.offer_product_associations opa
      GROUP BY opa.offer_id
    )
    SELECT
      o.id::text AS offer_id,
      o.source_offer_id,
      o.source_item_number,
      o.source_id::text AS source_id,
      o.source_offer_anchor,
      o.last_publish_operation_id::text AS last_publish_operation_id,
      o.title_en,
      o.offer_price::text AS offer_price,
      o.status,
      o.assortment_status,
      o.resolution_scope,
      o.resolution_coverage,
      COALESCE(jsonb_array_length(o.known_options), 0)::int AS known_options_len,
      vco.comparison_tier AS current_comparison_tier,
      COALESCE(a.assoc_cnt, 0)::int AS assoc_cnt,
      a.primary_product_id AS product_id,
      p.name_en AS product_name_en,
      p.identity_type AS product_identity_type,
      p.identity_quality AS product_identity_quality,
      COALESCE(p.is_active, true) AS product_is_active,
      COALESCE(p.moderation_status, 'clear') AS product_moderation_status,
      a.primary_assoc_quality,
      COALESCE(a.primary_exact_candidate, false) AS primary_exact_candidate
    FROM public.offers o
    LEFT JOIN assoc a ON a.offer_id = o.id
    LEFT JOIN public.products p ON p.id::text = a.primary_product_id
    LEFT JOIN public.v_consumer_offers vco ON vco.id = o.id
    WHERE o.status = 'published'
    ORDER BY o.source_item_number NULLS LAST, o.id::text
  `)

  const candidates: ClassificationRepairCandidate[] = []
  const breakdownMap = new Map<
    string,
    { fromAssortmentStatus: string; projectedTier: 'confirmed_exact' | 'likely_same_product'; productIdentityType: string; count: number }
  >()
  let alreadySingleSku = 0
  let unassociatedOffers = 0
  let genuineAssortmentsAndBundles = 0
  let otherRestrictedSingleOffers = 0
  let confirmedExactUpgradeCount = 0
  let likelySameProductUpgradeCount = 0

  const projectedAfterComparisonTierCounts: Record<string, number> = {
    confirmed_exact: 0,
    likely_same_product: 0,
    comparable_alternatives: 0
  }

  const candidateByOfferId = new Map<string, ClassificationRepairCandidate>()

  for (const row of offersFullRes.rows) {
    const isSingleCompleteAssociated =
      row.resolution_scope === 'single' &&
      row.resolution_coverage === 'complete' &&
      row.assoc_cnt === 1 &&
      row.product_id !== null &&
      row.product_is_active === true &&
      row.product_moderation_status !== 'rejected' &&
      row.product_moderation_status !== 'disputed' &&
      row.known_options_len === 0

    const needsRepair =
      isSingleCompleteAssociated &&
      (row.assortment_status === 'unknown_composition' || row.assortment_status === 'multiple_variants')

    if (needsRepair) {
      const canConfirmExact =
        row.primary_assoc_quality === 'supported' &&
        row.primary_exact_candidate === true &&
        row.product_identity_quality === 'supported'
      const projectedTier: 'confirmed_exact' | 'likely_same_product' = canConfirmExact
        ? 'confirmed_exact'
        : 'likely_same_product'

      if (canConfirmExact) confirmedExactUpgradeCount++
      else likelySameProductUpgradeCount++
      projectedAfterComparisonTierCounts[projectedTier]++

      const fromStatus = row.assortment_status || 'unknown_composition'
      const idType = row.product_identity_type || 'unknown'
      const bKey = `${fromStatus}|${projectedTier}|${idType}`
      const existingGroup = breakdownMap.get(bKey)
      if (existingGroup) existingGroup.count++
      else {
        breakdownMap.set(bKey, {
          fromAssortmentStatus: fromStatus,
          projectedTier,
          productIdentityType: idType,
          count: 1
        })
      }

      const cand: ClassificationRepairCandidate = {
        offerId: row.offer_id,
        sourceOfferId: row.source_offer_id,
        sourceItemNumber: row.source_item_number,
        titleEn: row.title_en,
        fromAssortmentStatus: fromStatus,
        toAssortmentStatus: 'single_sku',
        resolutionScope: row.resolution_scope!,
        resolutionCoverage: row.resolution_coverage!,
        productId: row.product_id!,
        productNameEn: row.product_name_en,
        productIdentityType: idType,
        productIdentityQuality: row.product_identity_quality || 'provisional',
        associationQuality: row.primary_assoc_quality || 'likely',
        exactIdentityCandidate: Boolean(row.primary_exact_candidate),
        isSplitChild: Boolean(row.source_item_number?.includes('::')),
        projectedTier,
        reason:
          fromStatus === 'unknown_composition'
            ? `Single-SKU complete WPR resolution (${idType}, ${row.product_identity_quality}) dropped confirmed_single_sku -> unknown_composition.`
            : `Single-SKU resolved child/title (${idType}, ${row.product_identity_quality}) retained stale parent/regex multiple_variants despite scope='single', coverage='complete', assoc_cnt=1.`
      }
      candidates.push(cand)
      candidateByOfferId.set(row.offer_id, cand)
    } else {
      const curTier = row.current_comparison_tier || 'comparable_alternatives'
      projectedAfterComparisonTierCounts[curTier] = (projectedAfterComparisonTierCounts[curTier] || 0) + 1
      if (row.assortment_status === 'single_sku' || row.assortment_status === 'single_item') {
        alreadySingleSku++
      } else if (row.assoc_cnt === 0) {
        unassociatedOffers++
      } else if (row.resolution_scope === 'assortment' || row.resolution_scope === 'bundle') {
        genuineAssortmentsAndBundles++
      } else {
        otherRestrictedSingleOffers++
      }
    }
  }

  const whiteSwanTargetIds = new Set([
    '8825661a-b925-41c2-8b9d-f0d5adade153',
    '9325e0f9-ad6b-491b-863d-6e786e4dab4e'
  ])
  const whiteSwanAndSunwhite = offersFullRes.rows
    .filter(
      (r) =>
        whiteSwanTargetIds.has(r.offer_id) ||
        r.product_id === '1079' ||
        (r.title_en || '').toLowerCase().includes('sunwhite') ||
        (r.product_name_en || '').toLowerCase().includes('calrose')
    )
    .map((r) => {
      const repairCand = candidateByOfferId.get(r.offer_id)
      return {
        offerId: r.offer_id,
        sourceItemNumber: r.source_item_number,
        titleEn: r.title_en,
        offerPrice: Number(r.offer_price),
        productId: r.product_id,
        currentAssortmentStatus: r.assortment_status,
        projectedAssortmentStatus: repairCand ? repairCand.toAssortmentStatus : r.assortment_status,
        currentComparisonTier: r.current_comparison_tier,
        projectedComparisonTier: repairCand ? repairCand.projectedTier : r.current_comparison_tier
      }
    })

  // -------------------------------------------------------------------------
  // 2. Image Backfill Assessment (Read-Only)
  // -------------------------------------------------------------------------
  const evidenceBucket = PRIVATE_EVIDENCE_BUCKET
  const displayBucket = PUBLIC_OFFER_DISPLAY_IMAGES_BUCKET
  const evidenceBucketIsPublic = storageAdapter.getBucketVisibility
    ? await storageAdapter.getBucketVisibility(evidenceBucket)
    : false
  const displayBucketIsPublic = storageAdapter.getBucketVisibility
    ? await storageAdapter.getBucketVisibility(displayBucket)
    : true

  let schemaSupportsPromotionalCrop = false
  try {
    const cRes = await pgClient.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def
       FROM pg_constraint
       WHERE conname = 'offer_display_images_source_kind_check'
       LIMIT 1`
    )
    schemaSupportsPromotionalCrop = Boolean(
      cRes.rows.length > 0 && cRes.rows[0].def.includes(WPR010B_REPAIR_SOURCE_KIND)
    )
  } catch {
    schemaSupportsPromotionalCrop = false
  }
  const rightsBasisAllowed = isAllowedDisplayImageRightsBasis(WPR010B_REPAIR_RIGHTS_BASIS)

  const approvedOdiRes = await pgClient.query<{ offer_id: string }>(`
    SELECT offer_id::text AS offer_id
    FROM public.offer_display_images
    WHERE approval_status = 'approved'
  `)
  const alreadyApprovedSet = new Set(approvedOdiRes.rows.map((r) => r.offer_id))

  // Load authoritative committed offer-images PSO links (ignoring staged/rolled_back/failed ops)
  let psoRows: Array<{
    publish_operation_id: string
    linked_offer_id: string
    object_path: string
    content_sha256: string
    source_id: string
    source_item_number: string | null
    source_offer_anchor: string | null
    mime_type: string | null
    byte_size: number | null
  }> = []
  try {
    const psoQ = await pgClient.query<any>(`
      SELECT
        pso.publish_operation_id::text AS publish_operation_id,
        pso.linked_offer_id::text AS linked_offer_id,
        pso.object_path,
        pso.content_sha256,
        o.source_id::text AS source_id,
        o.source_item_number,
        o.source_offer_anchor,
        (so.metadata->>'mimetype')::text AS mime_type,
        (so.metadata->>'size')::bigint AS byte_size
      FROM public.publication_storage_operations pso
      JOIN public.offers o ON o.id = pso.linked_offer_id
      LEFT JOIN public.publication_operations po ON po.publish_operation_id = pso.publish_operation_id
      LEFT JOIN storage.objects so ON so.bucket_id = pso.bucket AND so.name = pso.object_path
      WHERE pso.bucket = $1
        AND pso.linked_offer_id IS NOT NULL
        AND pso.storage_state = 'committed'
        AND pso.content_sha256 IS NOT NULL
        AND (po.status IS NULL OR po.status = 'completed')
    `, [evidenceBucket])
    psoRows = psoQ.rows
  } catch {
    // Isolated PGlite fallback (no Supabase storage.objects table)
    const psoQ = await pgClient.query<any>(`
      SELECT
        pso.publish_operation_id::text AS publish_operation_id,
        pso.linked_offer_id::text AS linked_offer_id,
        pso.object_path,
        pso.content_sha256,
        o.source_id::text AS source_id,
        o.source_item_number,
        o.source_offer_anchor,
        NULL::text AS mime_type,
        NULL::bigint AS byte_size
      FROM public.publication_storage_operations pso
      JOIN public.offers o ON o.id = pso.linked_offer_id
      LEFT JOIN public.publication_operations po ON po.publish_operation_id = pso.publish_operation_id
      WHERE pso.bucket = $1
        AND pso.linked_offer_id IS NOT NULL
        AND pso.storage_state = 'committed'
        AND pso.content_sha256 IS NOT NULL
        AND (po.status IS NULL OR po.status = 'completed')
    `, [evidenceBucket])
    psoRows = psoQ.rows
  }

  const directByOfferId = new Map<string, (typeof psoRows)[number]>()
  const siblingBaseCandidates = new Map<string, { row: (typeof psoRows)[number]; shas: Set<string> }>()
  const siblingAnchorCandidates = new Map<string, { row: (typeof psoRows)[number]; shas: Set<string> }>()
  const committedPsoByOpAndSha = new Map<string, (typeof psoRows)[number]>()
  for (const r of psoRows) {
    if (!directByOfferId.has(r.linked_offer_id)) directByOfferId.set(r.linked_offer_id, r)
    const opShaKey = `${r.publish_operation_id}::${r.content_sha256}`
    if (!committedPsoByOpAndSha.has(opShaKey)) committedPsoByOpAndSha.set(opShaKey, r)
    if (r.source_item_number) {
      const baseItem = r.source_item_number.replace(/::.*$/, '')
      const k = `${r.source_id}::${baseItem}`
      const entry = siblingBaseCandidates.get(k) || { row: r, shas: new Set<string>() }
      entry.shas.add(r.content_sha256)
      siblingBaseCandidates.set(k, entry)
    }
    if (r.source_offer_anchor) {
      const ak = `${r.source_id}::${r.source_offer_anchor}`
      const entry = siblingAnchorCandidates.get(ak) || { row: r, shas: new Set<string>() }
      entry.shas.add(r.content_sha256)
      siblingAnchorCandidates.set(ak, entry)
    }
  }

  // Prefetch existing display bucket object paths & capacity metadata if storage schema is available
  const existingDisplayPathSet = new Set<string>()
  let hasStorageObjectsTable = false
  let existingDisplayBucketBytes: number | null = null
  let bucketFileSizeLimitBytes: number | null = null
  try {
    const bktRes = await pgClient.query<{ file_size_limit: string | number | null }>(
      `SELECT file_size_limit FROM storage.buckets WHERE id = $1 LIMIT 1`,
      [displayBucket]
    )
    if (bktRes.rows[0]?.file_size_limit != null) {
      bucketFileSizeLimitBytes = Number(bktRes.rows[0].file_size_limit)
    }
    const dispObjs = await pgClient.query<{ name: string; size_bytes: string | number | null }>(
      `SELECT name, (metadata->>'size')::bigint AS size_bytes FROM storage.objects WHERE bucket_id = $1`,
      [displayBucket]
    )
    hasStorageObjectsTable = true
    let totalBytes = 0
    for (const r of dispObjs.rows) {
      existingDisplayPathSet.add(r.name)
      if (r.size_bytes != null && Number.isFinite(Number(r.size_bytes))) {
        totalBytes += Number(r.size_bytes)
      }
    }
    existingDisplayBucketBytes = totalBytes
  } catch {
    hasStorageObjectsTable = false
  }

  const plans: BackfillOfferCropPlan[] = []
  const unavailableOffers: UnavailableBackfillOffer[] = []
  let matchedDirectPsoCount = 0
  let matchedSplitSiblingPsoCount = 0
  let matchedSameOpHashVerifiedCount = 0
  let ambiguousSiblingSkippedCount = 0
  const uniqueTargetMap = new Map<
    string,
    { targetObjectPath: string; sourceObjectPath: string; contentSha256: string; byteSize: number; alreadyExists: boolean }
  >()

  for (const row of offersFullRes.rows) {
    if (alreadyApprovedSet.has(row.offer_id)) continue
    let pso = directByOfferId.get(row.offer_id)
    let resolutionType: BackfillOfferCropPlan['resolutionType'] = 'direct_pso'
    let ambiguousReason: string | null = null
    if (!pso) {
      const baseItem = row.source_item_number ? row.source_item_number.replace(/::.*$/, '') : ''
      const baseKey = baseItem ? `${row.source_id}::${baseItem}` : ''
      const anchorKey = row.source_offer_anchor ? `${row.source_id}::${row.source_offer_anchor}` : ''
      const baseEntry = baseKey ? siblingBaseCandidates.get(baseKey) : undefined
      const anchorEntry = anchorKey ? siblingAnchorCandidates.get(anchorKey) : undefined
      if (baseEntry && baseEntry.shas.size === 1) {
        pso = baseEntry.row
        resolutionType = 'split_sibling_pso'
      } else if (baseEntry && baseEntry.shas.size > 1) {
        ambiguousReason = 'AMBIGUOUS_SIBLING_BASE_ITEM_CROPS'
      } else if (anchorEntry && anchorEntry.shas.size === 1) {
        pso = anchorEntry.row
        resolutionType = 'split_sibling_pso'
      } else if (anchorEntry && anchorEntry.shas.size > 1) {
        ambiguousReason = 'AMBIGUOUS_SIBLING_ANCHOR_CROPS'
      }
    }
    if (!pso && !ambiguousReason && row.source_item_number && row.last_publish_operation_id && params.localCropEvidenceBySourceItem) {
      const localEvRaw = params.localCropEvidenceBySourceItem.get(row.source_item_number)
      const localEvList = Array.isArray(localEvRaw) ? localEvRaw : localEvRaw ? [localEvRaw] : []
      for (const localEv of localEvList) {
        const verifiedPso = committedPsoByOpAndSha.get(`${row.last_publish_operation_id}::${localEv.contentSha256}`)
        if (verifiedPso) {
          pso = {
            ...verifiedPso,
            mime_type: verifiedPso.mime_type || localEv.mimeType,
            byte_size: verifiedPso.byte_size || localEv.byteSize
          }
          resolutionType = 'same_op_hash_verified'
          break
        }
      }
    }
    if (!pso) {
      if (ambiguousReason) ambiguousSiblingSkippedCount++
      unavailableOffers.push({
        offerId: row.offer_id,
        sourceOfferId: row.source_offer_id,
        sourceItemNumber: row.source_item_number,
        titleEn: row.title_en,
        reason: ambiguousReason
          ? `${ambiguousReason}: Multiple distinct private crop hashes matched without direct offer link.`
          : 'NO_PRIVATE_OFFER_CROP_RECORDED: Offer and sibling source items have no committed crop in offer-images.'
      })
      continue
    }

    if (resolutionType === 'direct_pso') matchedDirectPsoCount++
    else if (resolutionType === 'split_sibling_pso') matchedSplitSiblingPsoCount++
    else matchedSameOpHashVerifiedCount++

    const { mimeType, ext } = resolveTargetExtensionAndMime(pso.mime_type, pso.object_path)
    const targetObjectPath = buildDisplayObjectPath(pso.content_sha256, ext)
    const rawPublicUrl = storageAdapter.getPublicUrl(displayBucket, targetObjectPath)
    const targetPublicUrl =
      context === 'ISOLATED_TEST'
        ? rawPublicUrl
        : sanitizePublicConsumerImageUrl(
            rawPublicUrl,
            context === 'PRODUCTION_UI' ? 'PRODUCTION' : 'DEVELOPMENT_TEST'
          ) || rawPublicUrl

    const localEvLookup = row.source_item_number && params.localCropEvidenceBySourceItem
      ? (() => {
          const r = params.localCropEvidenceBySourceItem!.get(row.source_item_number!)
          return Array.isArray(r) ? r[0] : r
        })()
      : undefined
    const byteSize = Number(pso.byte_size || localEvLookup?.byteSize || 0)
    plans.push({
      offerId: row.offer_id,
      sourceOfferId: row.source_offer_id,
      sourceItemNumber: row.source_item_number,
      titleEn: row.title_en,
      resolutionType,
      sourceBucket: evidenceBucket,
      sourceObjectPath: pso.object_path,
      targetBucket: displayBucket,
      targetObjectPath,
      contentSha256: pso.content_sha256,
      mimeType,
      byteSize,
      targetPublicUrl
    })

    if (!uniqueTargetMap.has(targetObjectPath)) {
      const existsInDisplay = hasStorageObjectsTable
        ? existingDisplayPathSet.has(targetObjectPath)
        : await storageAdapter.objectExists(displayBucket, targetObjectPath)
      uniqueTargetMap.set(targetObjectPath, {
        targetObjectPath,
        sourceObjectPath: pso.object_path,
        contentSha256: pso.content_sha256,
        byteSize,
        alreadyExists: existsInDisplay
      })
    }
  }

  let alreadyPresentInDisplayBucketCount = 0
  let newDisplayObjectsToCopyCount = 0
  let estimatedNewStorageBytes = 0
  let maxSingleObjectBytes = 0
  for (const u of uniqueTargetMap.values()) {
    if (u.byteSize > maxSingleObjectBytes) maxSingleObjectBytes = u.byteSize
    if (u.alreadyExists) {
      alreadyPresentInDisplayBucketCount++
    } else {
      newDisplayObjectsToCopyCount++
      estimatedNewStorageBytes += u.byteSize
    }
  }

  let capacityReason: string | null = null
  let capacityPassed = true
  if (estimatedNewStorageBytes > maxBackfillBytesLimit) {
    capacityPassed = false
    capacityReason = `ESTIMATED_STORAGE_EXCEEDS_LIMIT: ${estimatedNewStorageBytes} bytes > limit ${maxBackfillBytesLimit} bytes.`
  } else if (bucketFileSizeLimitBytes !== null && bucketFileSizeLimitBytes > 0 && maxSingleObjectBytes > bucketFileSizeLimitBytes) {
    capacityPassed = false
    capacityReason = `OBJECT_EXCEEDS_BUCKET_FILE_SIZE_LIMIT: max object ${maxSingleObjectBytes} bytes > limit ${bucketFileSizeLimitBytes} bytes.`
  }
  const capacityCheck: StorageCapacityCheckResult = {
    passed: capacityPassed,
    estimatedNewStorageBytes,
    existingDisplayBucketBytes,
    maxBackfillBytesLimit,
    bucketFileSizeLimitBytes,
    maxSingleObjectBytes,
    reason: capacityReason
  }

  const planByOfferId = new Map(plans.map((p) => [p.offerId, p]))
  const whiteSwanImages = Array.from(whiteSwanTargetIds).map((id) => {
    const p = planByOfferId.get(id)
    const row = offersFullRes.rows.find((r) => r.offer_id === id)
    return {
      offerId: id,
      sourceItemNumber: row?.source_item_number ?? p?.sourceItemNumber ?? null,
      hasCropPlan: Boolean(p),
      sourceObjectPath: p?.sourceObjectPath ?? null,
      targetObjectPath: p?.targetObjectPath ?? null,
      targetPublicUrl: p?.targetPublicUrl ?? null,
      contentSha256: p?.contentSha256 ?? null,
      byteSize: p ? p.byteSize : null
    }
  })

  return {
    targetContext: context,
    targetProjectRef,
    classificationRepair: {
      totalPublishedOffers: offersFullRes.rows.length,
      beforeComparisonTierCounts,
      projectedAfterComparisonTierCounts,
      totalRepairCandidatesCount: candidates.length,
      confirmedExactUpgradeCount,
      likelySameProductUpgradeCount,
      breakdownByFromStatusAndTier: Array.from(breakdownMap.values()).sort((a, b) => b.count - a.count),
      preservedUntouchedCounts: {
        alreadySingleSku,
        unassociatedOffers,
        genuineAssortmentsAndBundles,
        otherRestrictedSingleOffers
      },
      whiteSwanAndSunwhite,
      candidates: params.includeCandidateDetails === false ? [] : candidates
    },
    imageBackfill: {
      evidenceBucket,
      evidenceBucketIsPublic,
      displayBucket,
      displayBucketIsPublic,
      schemaSupportsPromotionalCrop,
      rightsBasisAllowed,
      totalPublishedOffers: offersFullRes.rows.length,
      offersAlreadyApprovedDisplayCount: alreadyApprovedSet.size,
      eligibleOffersToBackfillCount: plans.length,
      matchedDirectPsoCount,
      matchedSplitSiblingPsoCount,
      matchedSameOpHashVerifiedCount,
      ambiguousSiblingSkippedCount,
      unavailableCount: unavailableOffers.length,
      uniqueDisplayObjectsRequired: uniqueTargetMap.size,
      alreadyPresentInDisplayBucketCount,
      newDisplayObjectsToCopyCount,
      estimatedNewStorageBytes,
      expectedTotalDisplayImageRowsAfter: alreadyApprovedSet.size + plans.length,
      capacityCheck,
      plans,
      unavailableOffers,
      whiteSwanImages
    },
    procedures: {
      executionCommand: `npx tsx scripts/wpr010b-prod-repair-and-backfill.ts --execute-authorized-repair --confirm-project=${targetProjectRef}`,
      rollbackCommandTemplate: `Execute LIFO undo via publicationJournalAndUndoService.undoLastPublish (context="${context}", publishOperationId="<operation_id>") twice if both classification and backfill ran.`,
      resumptionGuarantee: 'Idempotent per-offer check skips already-approved offer_display_images; prior interrupted in_progress ops have unreferenced exclusive_created storage cleaned up automatically before resuming.'
    }
  }
}

export async function executeWpr010bProductionRepair(params: {
  pgClient: SqlQueryable
  storageAdapter: StorageLifecycleAdapter
  context: DatabaseContext | 'ISOLATED_TEST'
  targetProjectRef: string
  operatorId?: string
  dryRun?: boolean
  executeClassificationRepair?: boolean
  executeImageBackfill?: boolean
  storageConcurrency?: number
  localCropEvidenceBySourceItem?: Map<string, LocalCropEvidenceRecord | LocalCropEvidenceRecord[]>
  maxBackfillBytesLimit?: number
}): Promise<Wpr010bRepairExecutionResult> {
  const dryRun = params.dryRun !== false
  const runClassification = params.executeClassificationRepair !== false
  const runBackfill = params.executeImageBackfill !== false
  const operatorId = (params.operatorId || '').trim() || 'wpr010b_repair_operator'

  const assessment = await assessWpr010bProductionRepair({
    pgClient: params.pgClient,
    storageAdapter: params.storageAdapter,
    context: params.context,
    targetProjectRef: params.targetProjectRef,
    includeCandidateDetails: true,
    localCropEvidenceBySourceItem: params.localCropEvidenceBySourceItem,
    maxBackfillBytesLimit: params.maxBackfillBytesLimit
  })

  const errors: string[] = []
  if (assessment.imageBackfill.evidenceBucketIsPublic === true) {
    errors.push(`EVIDENCE_IMAGE_BUCKET_MUST_BE_PRIVATE: "${assessment.imageBackfill.evidenceBucket}" is public=true.`)
  }
  if (runBackfill && assessment.imageBackfill.displayBucketIsPublic === false) {
    errors.push(`CONSUMER_IMAGE_BUCKET_NOT_PUBLIC: "${assessment.imageBackfill.displayBucket}" is public=false.`)
  }
  if (runBackfill && !assessment.imageBackfill.schemaSupportsPromotionalCrop) {
    errors.push(`SCHEMA_CONSTRAINT_UNSUPPORTED: offer_display_images_source_kind_check lacks '${WPR010B_REPAIR_SOURCE_KIND}'.`)
  }
  if (runBackfill && !assessment.imageBackfill.rightsBasisAllowed) {
    errors.push(`RIGHTS_BASIS_REJECTED: '${WPR010B_REPAIR_RIGHTS_BASIS}' is not allowlisted.`)
  }
  if (runBackfill && !assessment.imageBackfill.capacityCheck.passed) {
    errors.push(assessment.imageBackfill.capacityCheck.reason || 'STORAGE_CAPACITY_CHECK_FAILED')
  }
  if (errors.length > 0) {
    return {
      dryRun,
      classificationOperationId: null,
      imageBackfillOperationId: null,
      classificationUpdatedCount: 0,
      classificationVerifiedAfter: assessment.classificationRepair.beforeComparisonTierCounts,
      imageBackfillStats: {
        eligibleOffersCount: assessment.imageBackfill.eligibleOffersToBackfillCount,
        insertedDisplayImageRows: 0,
        skippedAlreadyHadDisplayImage: assessment.imageBackfill.offersAlreadyApprovedDisplayCount,
        uniqueObjectsChecked: assessment.imageBackfill.uniqueDisplayObjectsRequired,
        uniqueObjectsCopied: 0,
        uniqueObjectsReused: 0,
        storageUploadRequests: 0,
        storageBytesCopied: 0,
        storageFailures: [],
        unavailableOffersCount: assessment.imageBackfill.unavailableCount
      },
      errors
    }
  }

  if (dryRun) {
    return {
      dryRun: true,
      classificationOperationId: null,
      imageBackfillOperationId: null,
      classificationUpdatedCount: runClassification ? assessment.classificationRepair.totalRepairCandidatesCount : 0,
      classificationVerifiedAfter: assessment.classificationRepair.projectedAfterComparisonTierCounts,
      imageBackfillStats: {
        eligibleOffersCount: assessment.imageBackfill.eligibleOffersToBackfillCount,
        insertedDisplayImageRows: runBackfill ? assessment.imageBackfill.eligibleOffersToBackfillCount : 0,
        skippedAlreadyHadDisplayImage: assessment.imageBackfill.offersAlreadyApprovedDisplayCount,
        uniqueObjectsChecked: assessment.imageBackfill.uniqueDisplayObjectsRequired,
        uniqueObjectsCopied: assessment.imageBackfill.newDisplayObjectsToCopyCount,
        uniqueObjectsReused: assessment.imageBackfill.alreadyPresentInDisplayBucketCount,
        storageUploadRequests: runBackfill ? assessment.imageBackfill.newDisplayObjectsToCopyCount : 0,
        storageBytesCopied: runBackfill ? assessment.imageBackfill.estimatedNewStorageBytes : 0,
        storageFailures: [],
        unavailableOffersCount: assessment.imageBackfill.unavailableCount
      },
      errors: []
    }
  }

  // -------------------------------------------------------------------------
  // LIVE / ISOLATED TRANSACTIONAL EXECUTION (DryRun = false)
  // -------------------------------------------------------------------------
  const client = params.pgClient
  let classificationOperationId: string | null = null
  let classificationUpdatedCount = 0

  if (runClassification && assessment.classificationRepair.candidates.length > 0) {
    const opId = crypto.randomUUID()
    const candIds = assessment.classificationRepair.candidates.map((c) => c.offerId)
    const idempKey = `wpr010b_class_repair_${computePublishPayloadFingerprint({ offerIds: candIds })}`
    const fp = computePublishPayloadFingerprint({ kind: 'classification_repair', count: candIds.length })
    const journalBatch: BatchJournalMutationEntry[] = []

    await client.query('BEGIN')
    try {
      await client.query(`SET LOCAL lock_timeout = '5s'`)
      await client.query(`SET LOCAL statement_timeout = '60s'`)

      const preRowsRes = await client.query<Record<string, any>>(
        `SELECT * FROM public.offers WHERE id::text = ANY($1::text[]) AND assortment_status IN ('unknown_composition', 'multiple_variants')`,
        [candIds]
      )
      const preMap = new Map(preRowsRes.rows.map((r) => [String(r.id), r]))
      const actualIds = Array.from(preMap.keys())

      await client.query(
        `INSERT INTO public.publication_operations (
           publish_operation_id, idempotency_key, payload_fingerprint, target_project_ref,
           environment_context, batch_id, source_document_ids, operator_id, status,
           requested_offers_count, updated_offers_count, undo_eligible, started_at, completed_at
         ) VALUES ($1, $2, $3, $4, $5, $6, '[]'::jsonb, $7, 'in_progress', $8, $8, true, clock_timestamp(), NULL)`,
        [
          opId,
          idempKey,
          fp,
          params.targetProjectRef,
          params.context,
          'wpr010b-classification-repair',
          operatorId,
          actualIds.length
        ]
      )

      const CHUNK = 200
      for (let i = 0; i < actualIds.length; i += CHUNK) {
        const chunkIds = actualIds.slice(i, i + CHUNK)
        const updRes = await client.query<Record<string, any>>(
          `UPDATE public.offers
           SET assortment_status = 'single_sku',
               last_publish_operation_id = $2,
               updated_at = now()
           WHERE id::text = ANY($1::text[])
             AND assortment_status IN ('unknown_composition', 'multiple_variants')
           RETURNING *`,
          [chunkIds, opId]
        )
        for (const postRow of updRes.rows) {
          const preRow = preMap.get(String(postRow.id)) || null
          classificationUpdatedCount++
          journalBatch.push({
            tableName: 'offers',
            recordPk: String(postRow.id),
            mutationType: 'update',
            preState: preRow,
            postState: postRow
          })
        }
      }

      if (journalBatch.length > 0) {
        await recordJournalMutationsBatch({
          client,
          publishOperationId: opId,
          sequenceNo: 1,
          entries: journalBatch
        })
      }

      await client.query(
        `UPDATE public.publication_operations
         SET status = 'completed', updated_offers_count = $2, completed_at = clock_timestamp(), updated_at = clock_timestamp()
         WHERE publish_operation_id = $1`,
        [opId, classificationUpdatedCount]
      )
      await client.query('COMMIT')
      classificationOperationId = opId
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      throw err
    }
  }

  let imageBackfillOperationId: string | null = null
  if (runClassification && runBackfill && classificationUpdatedCount > 0) {
    // Ensure distinct millisecond timestamp ordering between repair operations for strict LIFO undo
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  let insertedDisplayImageRows = 0
  let uniqueObjectsCopied = 0
  let uniqueObjectsReused = 0
  let storageUploadRequests = 0
  let storageBytesCopied = 0
  const storageFailures: Array<{ objectPath: string; error: string }> = []
  const exclusiveStagedForRollback: Array<{ bucket: string; objectPath: string }> = []

  const cleanupUnreferencedExclusiveObjects = async (
    targets: Array<{ bucket: string; objectPath: string }>
  ): Promise<{ deletedPaths: Set<string>; skippedPaths: Set<string>; failedPaths: Map<string, string> }> => {
    const deletedPaths = new Set<string>()
    const skippedPaths = new Set<string>()
    const failedPaths = new Map<string, string>()
    if (targets.length === 0) return { deletedPaths, skippedPaths, failedPaths }

    const uniqueByKey = new Map<string, { bucket: string; objectPath: string }>()
    for (const t of targets) {
      uniqueByKey.set(`${t.bucket}::${t.objectPath}`, t)
    }

    const byBucket = new Map<string, string[]>()
    for (const item of uniqueByKey.values()) {
      const arr = byBucket.get(item.bucket) ?? []
      arr.push(item.objectPath)
      byBucket.set(item.bucket, arr)
    }

    for (const [bkt, candidatePaths] of byBucket.entries()) {
      const refOdiRes = await client.query<{ storage_object_path: string }>(
        `SELECT DISTINCT storage_object_path
         FROM public.offer_display_images
         WHERE storage_bucket = $1 AND storage_object_path = ANY($2::text[])`,
        [bkt, candidatePaths]
      )
      const refPsoRes = await client.query<{ object_path: string }>(
        `SELECT DISTINCT object_path
         FROM public.publication_storage_operations
         WHERE bucket = $1 AND object_path = ANY($2::text[]) AND storage_state = 'committed'`,
        [bkt, candidatePaths]
      )
      const referenced = new Set<string>([
        ...refOdiRes.rows.map((r) => r.storage_object_path),
        ...refPsoRes.rows.map((r) => r.object_path)
      ])
      const deletable: string[] = []
      for (const p of candidatePaths) {
        if (referenced.has(p)) skippedPaths.add(p)
        else deletable.push(p)
      }
      if (deletable.length > 0 && params.storageAdapter) {
        try {
          await params.storageAdapter.deleteObjects(bkt, deletable)
          for (const p of deletable) deletedPaths.add(p)
        } catch (delErr: any) {
          const msg = delErr?.message || String(delErr)
          for (const p of deletable) failedPaths.set(p, msg)
        }
      }
    }
    return { deletedPaths, skippedPaths, failedPaths }
  }

  if (runBackfill && assessment.imageBackfill.plans.length > 0) {
    if (!params.storageAdapter.downloadObject) {
      throw new Error('STORAGE_DOWNLOAD_NOT_SUPPORTED: StorageLifecycleAdapter must implement downloadObject for backfill.')
    }

    // Reconcile any interrupted prior in_progress backfill operations before staging new objects
    const staleOpsRes = await client.query<{ publish_operation_id: string }>(
      `SELECT publish_operation_id::text AS publish_operation_id
       FROM public.publication_operations
       WHERE batch_id = 'wpr010b-offer-display-image-backfill'
         AND status = 'in_progress'`
    )
    for (const staleOp of staleOpsRes.rows) {
      const stalePsoRes = await client.query<{ bucket: string; object_path: string }>(
        `SELECT bucket, object_path
         FROM public.publication_storage_operations
         WHERE publish_operation_id = $1::uuid
           AND ownership_mode = 'exclusive_created'
           AND storage_state = 'staged'`,
        [staleOp.publish_operation_id]
      )
      const cleanupRes = await cleanupUnreferencedExclusiveObjects(
        stalePsoRes.rows.map((r) => ({ bucket: r.bucket, objectPath: r.object_path }))
      )
      for (const r of stalePsoRes.rows) {
        const nextState = cleanupRes.deletedPaths.has(r.object_path)
          ? 'cleaned_up'
          : cleanupRes.skippedPaths.has(r.object_path)
            ? 'cleanup_skipped_referenced'
            : 'cleanup_failed'
        const errTxt = cleanupRes.failedPaths.get(r.object_path) || null
        await client.query(
          `UPDATE public.publication_storage_operations
           SET storage_state = $3, cleanup_error = $4, updated_at = clock_timestamp()
           WHERE publish_operation_id = $1::uuid AND object_path = $2`,
          [staleOp.publish_operation_id, r.object_path, nextState, errTxt]
        )
      }
      await client.query(
        `UPDATE public.publication_operations
         SET status = 'failed', undo_eligible = false, updated_at = clock_timestamp()
         WHERE publish_operation_id = $1::uuid`,
        [staleOp.publish_operation_id]
      )
    }

    // Group plans by unique targetObjectPath so each image is downloaded/uploaded ONCE
    const byTargetPath = new Map<string, BackfillOfferCropPlan[]>()
    for (const p of assessment.imageBackfill.plans) {
      const list = byTargetPath.get(p.targetObjectPath) || []
      list.push(p)
      byTargetPath.set(p.targetObjectPath, list)
    }

    const uniqueJobs = Array.from(byTargetPath.entries()).map(([targetObjectPath, linkedPlans]) => ({
      targetObjectPath,
      representative: linkedPlans[0],
      linkedPlans
    }))

    const opId = crypto.randomUUID()
    const idempKey = `wpr010b_img_backfill_${computePublishPayloadFingerprint({
      offers: assessment.imageBackfill.plans.map((p) => p.offerId),
      nonce: opId
    })}`
    const fp = computePublishPayloadFingerprint({ kind: 'image_backfill', count: assessment.imageBackfill.plans.length })

    // Open durable in_progress tracking record before storage transfers
    await client.query(
      `INSERT INTO public.publication_operations (
         publish_operation_id, idempotency_key, payload_fingerprint, target_project_ref,
         environment_context, batch_id, source_document_ids, operator_id, status,
         requested_offers_count, storage_objects_uploaded, storage_objects_reused, undo_eligible, started_at
       ) VALUES ($1, $2, $3, $4, $5, $6, '[]'::jsonb, $7, 'in_progress', $8, 0, 0, false, clock_timestamp())`,
      [
        opId,
        idempKey,
        fp,
        params.targetProjectRef,
        params.context,
        'wpr010b-offer-display-image-backfill',
        operatorId,
        assessment.imageBackfill.plans.length
      ]
    )

    const verifiedTargetMeta = new Map<
      string,
      { mimeType: string; byteSize: number; contentSha256: string; ownershipMode: 'exclusive_created' | 'reused_existing' }
    >()

    const verifyExistingDestination = async (rep: BackfillOfferCropPlan): Promise<{
      mimeType: string
      byteSize: number
      contentSha256: string
    } | null> => {
      const destBuf = await params.storageAdapter.downloadObject!(rep.targetBucket, rep.targetObjectPath)
      if (!destBuf || destBuf.length === 0) {
        storageFailures.push({
          objectPath: rep.targetObjectPath,
          error: 'TARGET_OBJECT_UNREADABLE: Existing object in destination bucket returned empty buffer.'
        })
        return null
      }
      const destDet = detectImageMimeType(destBuf)
      if (!destDet) {
        storageFailures.push({
          objectPath: rep.targetObjectPath,
          error: 'TARGET_OBJECT_INVALID_RASTER: Existing destination object failed raster magic-byte check.'
        })
        return null
      }
      const destSha = crypto.createHash('sha256').update(destBuf).digest('hex')
      if (destSha !== rep.contentSha256) {
        storageFailures.push({
          objectPath: rep.targetObjectPath,
          error: `TARGET_OBJECT_HASH_MISMATCH: expected ${rep.contentSha256}, got ${destSha}.`
        })
        return null
      }
      return {
        mimeType: destDet.mimeType,
        byteSize: destBuf.length,
        contentSha256: destSha
      }
    }

    await mapWithBoundedConcurrency(
      uniqueJobs,
      params.storageConcurrency ?? 6,
      async (job) => {
        const rep = job.representative
        try {
          // Always verify original source bytes & hash integrity first
          const rawBuf = await params.storageAdapter.downloadObject!(rep.sourceBucket, rep.sourceObjectPath)
          if (!rawBuf || rawBuf.length === 0) {
            storageFailures.push({ objectPath: rep.sourceObjectPath, error: 'Downloaded empty source buffer.' })
            return
          }
          const detected = detectImageMimeType(rawBuf)
          if (!detected) {
            storageFailures.push({
              objectPath: rep.sourceObjectPath,
              error: 'INVALID_IMAGE_BYTES: Source magic-byte verification failed.'
            })
            return
          }
          const actualSha = crypto.createHash('sha256').update(rawBuf).digest('hex')
          if (actualSha !== rep.contentSha256) {
            storageFailures.push({
              objectPath: rep.sourceObjectPath,
              error: `SHA256_MISMATCH: expected ${rep.contentSha256}, got ${actualSha}.`
            })
            return
          }
          if (rep.byteSize > 0 && rawBuf.length !== rep.byteSize) {
            storageFailures.push({
              objectPath: rep.sourceObjectPath,
              error: `BYTE_SIZE_MISMATCH: expected ${rep.byteSize}, got ${rawBuf.length}.`
            })
            return
          }

          const alreadyExists = await params.storageAdapter.objectExists(rep.targetBucket, job.targetObjectPath)
          if (alreadyExists) {
            const verifiedDest = await verifyExistingDestination(rep)
            if (!verifiedDest) return
            uniqueObjectsReused++
            verifiedTargetMeta.set(job.targetObjectPath, {
              ...verifiedDest,
              ownershipMode: 'reused_existing'
            })
            return
          }

          storageUploadRequests++
          const upRes = await params.storageAdapter.uploadObject({
            bucket: rep.targetBucket,
            objectPath: job.targetObjectPath,
            buffer: rawBuf,
            contentType: detected.mimeType
          })
          if (upRes.error) {
            storageFailures.push({ objectPath: job.targetObjectPath, error: upRes.error })
            return
          }
          if (upRes.alreadyExists) {
            const verifiedDest = await verifyExistingDestination(rep)
            if (!verifiedDest) return
            uniqueObjectsReused++
            verifiedTargetMeta.set(job.targetObjectPath, {
              ...verifiedDest,
              ownershipMode: 'reused_existing'
            })
          } else {
            uniqueObjectsCopied++
            storageBytesCopied += rawBuf.length
            exclusiveStagedForRollback.push({ bucket: rep.targetBucket, objectPath: job.targetObjectPath })
            verifiedTargetMeta.set(job.targetObjectPath, {
              mimeType: detected.mimeType,
              byteSize: rawBuf.length,
              contentSha256: actualSha,
              ownershipMode: 'exclusive_created'
            })
          }
        } catch (err: any) {
          storageFailures.push({ objectPath: job.targetObjectPath, error: err?.message || String(err) })
        }
      }
    )

    // Persist durable 'staged' tracking rows immediately after storage transfers
    const readyPlans = assessment.imageBackfill.plans.filter((p) => verifiedTargetMeta.has(p.targetObjectPath))
    const seenStorageOpPaths = new Set<string>()
    const pendingStorageOps: Array<{
      objectPath: string
      sha: string
      ownershipMode: 'exclusive_created' | 'reused_existing'
      offerId: string
    }> = []
    for (const p of readyPlans) {
      const meta = verifiedTargetMeta.get(p.targetObjectPath)!
      if (!seenStorageOpPaths.has(p.targetObjectPath)) {
        seenStorageOpPaths.add(p.targetObjectPath)
        pendingStorageOps.push({
          objectPath: p.targetObjectPath,
          sha: meta.contentSha256,
          ownershipMode: meta.ownershipMode,
          offerId: p.offerId
        })
      }
    }
    for (let i = 0; i < pendingStorageOps.length; i += 200) {
      const chunk = pendingStorageOps.slice(i, i + 200)
      await client.query(
        `INSERT INTO public.publication_storage_operations (
           publish_operation_id, bucket, object_path, content_sha256, ownership_mode, storage_state, linked_offer_id
         )
         SELECT $1, $2, u.object_path, u.sha, u.ownership_mode, 'staged', u.offer_id
         FROM unnest($3::text[], $4::text[], $5::text[], $6::uuid[])
           AS u(object_path, sha, ownership_mode, offer_id)
         ON CONFLICT (publish_operation_id, bucket, object_path) DO NOTHING`,
        [
          opId,
          PUBLIC_OFFER_DISPLAY_IMAGES_BUCKET,
          chunk.map((c) => c.objectPath),
          chunk.map((c) => c.sha),
          chunk.map((c) => c.ownershipMode),
          chunk.map((c) => c.offerId)
        ]
      )
    }

    const markFailedAndCleanupStaged = async () => {
      const cleanupRes = await cleanupUnreferencedExclusiveObjects(exclusiveStagedForRollback)
      for (const s of pendingStorageOps) {
        if (s.ownershipMode === 'exclusive_created') {
          const nextState = cleanupRes.deletedPaths.has(s.objectPath)
            ? 'cleaned_up'
            : cleanupRes.skippedPaths.has(s.objectPath)
              ? 'cleanup_skipped_referenced'
              : 'cleanup_failed'
          const errTxt = cleanupRes.failedPaths.get(s.objectPath) || null
          await client.query(
            `UPDATE public.publication_storage_operations
             SET storage_state = $3, cleanup_error = $4, updated_at = clock_timestamp()
             WHERE publish_operation_id = $1::uuid AND object_path = $2`,
            [opId, s.objectPath, nextState, errTxt]
          ).catch(() => {})
        }
      }
      await client.query(
        `UPDATE public.publication_operations
         SET status = 'failed',
             storage_objects_uploaded = $2,
             storage_objects_reused = $3,
             undo_eligible = false,
             updated_at = clock_timestamp()
         WHERE publish_operation_id = $1::uuid`,
        [opId, uniqueObjectsCopied, uniqueObjectsReused]
      ).catch(() => {})
    }

    if (storageFailures.length > 0) {
      await markFailedAndCleanupStaged()
      throw new Error(
        `BACKFILL_STORAGE_INTEGRITY_FAILED: ${storageFailures.length} storage object(s) failed verification/upload (${storageFailures[0].objectPath}: ${storageFailures[0].error}). Exclusive objects were rolled back cleanly.`
      )
    }

    if (readyPlans.length > 0) {
      const journalBatch: BatchJournalMutationEntry[] = []

      await client.query('BEGIN')
      try {
        await client.query(`SET LOCAL lock_timeout = '5s'`)
        await client.query(`SET LOCAL statement_timeout = '60s'`)

        await client.query(
          `UPDATE public.publication_storage_operations
           SET storage_state = 'committed', updated_at = clock_timestamp()
           WHERE publish_operation_id = $1::uuid AND storage_state = 'staged'`,
          [opId]
        )

        // Idempotent check for any already-approved offers
        const existingAppRes = await client.query<{ offer_id: string }>(
          `SELECT offer_id::text AS offer_id FROM public.offer_display_images WHERE offer_id::text = ANY($1::text[]) AND approval_status = 'approved'`,
          [readyPlans.map((p) => p.offerId)]
        )
        const existingAppSet = new Set(existingAppRes.rows.map((r) => r.offer_id))
        const toInsert = readyPlans.filter((p) => !existingAppSet.has(p.offerId))

        const CHUNK = 100
        for (let i = 0; i < toInsert.length; i += CHUNK) {
          const chunk = toInsert.slice(i, i + CHUNK)
          const sqlParams: any[] = []
          const tuples: string[] = []
          for (const p of chunk) {
            const meta = verifiedTargetMeta.get(p.targetObjectPath)!
            const b = sqlParams.length
            sqlParams.push(
              p.offerId,
              p.targetBucket,
              p.targetObjectPath,
              p.targetPublicUrl,
              meta.mimeType,
              meta.byteSize,
              meta.contentSha256,
              WPR010B_REPAIR_SOURCE_KIND,
              p.sourceOfferId,
              WPR010B_REPAIR_RIGHTS_BASIS,
              params.operatorId || 'operator'
            )
            tuples.push(
              `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 8}, $${b + 9}, 'approved', $${b + 10}, $${b + 11})`
            )
          }
          const insRes = await client.query<Record<string, any>>(
            `INSERT INTO public.offer_display_images (
               offer_id, storage_bucket, storage_object_path, public_url,
               mime_type, byte_size, content_sha256, source_kind, visual_subject_key,
               approval_status, rights_basis, reviewed_by
             ) VALUES ${tuples.join(', ')}
             RETURNING *`,
            sqlParams
          )
          for (const row of insRes.rows) {
            insertedDisplayImageRows++
            journalBatch.push({
              tableName: 'offer_display_images',
              recordPk: String(row.id),
              mutationType: 'insert',
              preState: null,
              postState: row
            })
          }
        }

        if (journalBatch.length > 0) {
          await recordJournalMutationsBatch({
            client,
            publishOperationId: opId,
            sequenceNo: 1,
            entries: journalBatch
          })
        }

        await client.query(
          `UPDATE public.publication_operations
           SET status = 'completed',
               storage_objects_uploaded = $2,
               storage_objects_reused = $3,
               undo_eligible = true,
               completed_at = clock_timestamp(),
               updated_at = clock_timestamp()
           WHERE publish_operation_id = $1::uuid`,
          [opId, uniqueObjectsCopied, uniqueObjectsReused]
        )
        await client.query('COMMIT')
        imageBackfillOperationId = opId
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        await markFailedAndCleanupStaged()
        throw err
      }
    }
  }

  const afterTierRes = await client.query<{ comparison_tier: string; cnt: number }>(`
    SELECT comparison_tier, COUNT(*)::int AS cnt
    FROM public.v_consumer_offers
    GROUP BY comparison_tier
    ORDER BY cnt DESC
  `)
  const classificationVerifiedAfter: Record<string, number> = {}
  for (const r of afterTierRes.rows) {
    classificationVerifiedAfter[r.comparison_tier] = Number(r.cnt)
  }

  return {
    dryRun: false,
    classificationOperationId,
    imageBackfillOperationId,
    classificationUpdatedCount,
    classificationVerifiedAfter,
    imageBackfillStats: {
      eligibleOffersCount: assessment.imageBackfill.eligibleOffersToBackfillCount,
      insertedDisplayImageRows,
      skippedAlreadyHadDisplayImage: assessment.imageBackfill.offersAlreadyApprovedDisplayCount,
      uniqueObjectsChecked: assessment.imageBackfill.uniqueDisplayObjectsRequired,
      uniqueObjectsCopied,
      uniqueObjectsReused,
      storageUploadRequests,
      storageBytesCopied,
      storageFailures,
      unavailableOffersCount: assessment.imageBackfill.unavailableCount
    },
    errors
  }
}
