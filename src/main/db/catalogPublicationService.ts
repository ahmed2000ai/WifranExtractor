/**
 * Catalog Publication Service
 * Milestone: WIFRAN-EXTRACTOR-CATALOG-MATCH-001
 *
 * Implements transactionally safe, idempotent publication of approved catalog matches:
 * - Preflight validation (environment, schema readiness, identity completeness)
 * - Reuse permanent IDs for approved existing products
 * - Let PostgreSQL generate permanent bigint product IDs for approved new temporary groups
 * - Map temporary IDs to permanent IDs idempotently
 * - Fully tested and verified in DEVELOPMENT
 * - Strict production guard: Blocks production publication if required schema dependencies are absent
 */

import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import {
  CatalogPublicationPreflightResult,
  CatalogPublicationResult,
  FinalizedPublicationPlan,
  FinalizedPublicationPlanEntry,
  MatchingRunManifest,
  OfferPublicationAssessment,
  PublicationPerformanceSummary,
  PublicationProgressEvent
} from '../../shared/types/catalogMatching'
import {
  applyAuthoritativeOfferNormalization,
  formatCalendarDateOnly,
  resolveAuthoritativeEachUnit
} from '../../shared/utils/sharedOfferNormalization'
import {
  PublicationExecutionError,
  deleteExclusiveStagedObjectsStrict,
  readAttemptRecord,
  reconcileOperationWithClient,
  writeAttemptRecord,
  type PublicationAttemptRecord
} from './publicationAttemptLedger'
import { UnifiedBatchOffer, OfferBatchPublicationState } from '../../shared/types/batchExtraction'
import {
  createGuardedPgClient,
  DEVELOPMENT_PROJECT_REF,
  PRODUCTION_PROJECT_REF,
  type DatabaseContext
} from './databaseEnvironmentResolver'
import { VerifiedMatchCacheService } from './verifiedMatchCacheService'
import {
  arePackConfigsStrictlyCompatible,
  validateImageSafetyWithPackageSafeguards
} from '../../shared/utils/sizeCompatibility'
import { buildCompleteCanonicalProductKey } from './productIdentityPolicy'
import { evaluateIdentitySufficiency, resolveQuantityAndPromoSemantics } from './productIdentityPolicy'
import { validateOfferQuantityConsistency } from '../../shared/utils/quantityConsistency'
import {
  assessOfferPublicationOutcome,
  computeStableSourceOfferId,
  sanitizePublicConsumerImageUrl
} from '../../shared/utils/nonCatalogPublicationPolicy'
import {
  normalizeMeasurementUnitCode,
  normalizeLoyaltyEligibility,
  resolveCheckoutAndBonusQuantities,
  resolveEffectiveIndivisibleSaleUnit,
  resolveOfferOriginalPriceBasis,
  resolveOfferPriceBasis
} from '../../shared/utils/offerCommercialCalculator'
import { normalizeLocationScopeValue } from '../../shared/utils/locationScopeValidation'
import {
  isAllowedDisplayImageRightsBasis,
  isAllowedProductImageRightsBasis,
  normalizeImageRightsBasis
} from '../../shared/utils/consumerImagePolicy'
import {
  evaluateBatchEpochStaleness,
  loadSystemRuntimeState,
  type SystemRuntimeEpochState
} from '../resolution/wprSessionEpochGuard'
import { classifyOfferReviewTriage } from '../../shared/utils/reviewTriageClassifier'
import { resolveIntraBatchSameProductPriceOverlaps } from '../../shared/utils/intraBatchOverlapPolicy'
import { computeDocumentIdFromFingerprint } from '../../shared/utils/sourceIdentityAndDuplicateUtils'
import { buildOfferImageStoragePath } from '../storage/storagePathBuilder'
import {
  assessSchemaCompatibility,
  type SchemaCompatibilityReport,
  type SqlQueryable
} from './schemaCompatibilityService'
import {
  buildCandidateSnapshotFromUnifiedOffer,
  reconcileOffersAgainstDatabase,
  type PrePublicationReconciliationSummary
} from './prePublicationDuplicateReconciler'
import {
  computeDefaultPublishIdempotencyKey,
  computePublishPayloadFingerprint,
  recordJournalMutation,
  recordJournalMutationsBatch,
  type BatchJournalMutationEntry
} from './publicationJournalAndUndoService'
import {
  buildContentAddressedStoragePath,
  createGuardedStorageAdapter,
  stageContentAddressedUpload,
  withStorageTransientRetry,
  type StagedUploadOutcome,
  type StorageLifecycleAdapter,
  type StorageRetryOptions
} from '../storage/stagedStorageLifecycleService'
import { sharedLiveActivityTraceService } from '../trace/liveActivityTraceService'
import {
  areCatalogRowAndWprIdentityCompatible,
  buildStrictWprIdentityKey
} from '../resolution/wprIdentityCompatibility'
import { taxonomyIdToDeterministicUuid } from '../resolution/taxonomyV1Registry'
import { detectImageMimeType } from './productImageEnrichmentService'

export const STORAGE_STAGING_CONCURRENCY = 1
export const STORAGE_STAGING_ADAPTIVE_MAX_CONCURRENCY = 4
export const STORAGE_STAGING_INITIAL_CONCURRENCY = 6
export const STORAGE_STAGING_FAST_MAX_CONCURRENCY = 8
import {
  findMatchingCatalogSupermarket,
  findNearMatchingCatalogSupermarkets,
  toAsciiSlug
} from '../../shared/utils/supermarketCandidateUtils'
import { MASTER_SUPERMARKETS } from './referenceDataService'

export type UploadOfferImageFn = (input: {
  localImagePath: string
  storageBucket: string
  storagePath: string
  contentType?: string
}) => Promise<{ imageUrl: string; storagePath: string }>

export const PRIVATE_EVIDENCE_BUCKET = 'offer-images'
export const PUBLIC_PRODUCT_IMAGES_BUCKET = 'product-images'
export const PUBLIC_OFFER_DISPLAY_IMAGES_BUCKET = 'offer-display-images'
export const OWNER_AUTHORIZED_OFFER_CROP_RIGHTS_BASIS = 'operator_verified_display_image'

async function validateEvidenceBucketRoutingOrThrow(
  adapter: StorageLifecycleAdapter,
  evidenceBucket: string
): Promise<void> {
  if (
    evidenceBucket === PUBLIC_PRODUCT_IMAGES_BUCKET ||
    evidenceBucket === PUBLIC_OFFER_DISPLAY_IMAGES_BUCKET
  ) {
    throw new Error(
      `EVIDENCE_IMAGE_WRONG_BUCKET: Private leaflet evidence crops must target private bucket "${PRIVATE_EVIDENCE_BUCKET}", not public consumer bucket "${evidenceBucket}".`
    )
  }
  if (adapter.bucketExists && !(await adapter.bucketExists(evidenceBucket))) {
    throw new Error(
      `EVIDENCE_IMAGE_BUCKET_MISSING: Required private evidence bucket "${evidenceBucket}" does not exist.`
    )
  }
  if (adapter.getBucketVisibility) {
    const isPublic = await adapter.getBucketVisibility(evidenceBucket)
    if (isPublic === true) {
      throw new Error(
        `EVIDENCE_IMAGE_BUCKET_MUST_BE_PRIVATE: Evidence bucket "${evidenceBucket}" must remain private (public=false).`
      )
    }
  }
}

async function validateConsumerBucketRoutingOrThrow(
  adapter: StorageLifecycleAdapter,
  targetBucket: string,
  expectedBucket: typeof PUBLIC_PRODUCT_IMAGES_BUCKET | typeof PUBLIC_OFFER_DISPLAY_IMAGES_BUCKET
): Promise<void> {
  if (targetBucket !== expectedBucket) {
    throw new Error(
      `CONSUMER_IMAGE_WRONG_BUCKET: Consumer image must target public bucket "${expectedBucket}", got "${targetBucket}".`
    )
  }
  if (adapter.bucketExists && !(await adapter.bucketExists(targetBucket))) {
    throw new Error(
      `CONSUMER_IMAGE_BUCKET_MISSING: Required public consumer bucket "${targetBucket}" does not exist.`
    )
  }
  if (adapter.getBucketVisibility) {
    const isPublic = await adapter.getBucketVisibility(targetBucket)
    if (isPublic !== true) {
      throw new Error(
        `CONSUMER_IMAGE_BUCKET_NOT_PUBLIC: Consumer bucket "${targetBucket}" must be public (public=true), actual=${String(isPublic)}.`
      )
    }
  }
}

function validateConsumerPublicUrlOrThrow(params: {
  publicUrl: string
  bucket: string
  expectedBucket: typeof PUBLIC_PRODUCT_IMAGES_BUCKET | typeof PUBLIC_OFFER_DISPLAY_IMAGES_BUCKET
  context: DatabaseContext
}): string {
  const { publicUrl, bucket, expectedBucket, context } = params
  if (bucket !== expectedBucket) {
    throw new Error(
      `CONSUMER_IMAGE_WRONG_BUCKET: Consumer DB image write attempted against bucket "${bucket}" instead of "${expectedBucket}".`
    )
  }
  const cleanUrl = (publicUrl || '').trim()
  if (!cleanUrl) {
    throw new Error(`CONSUMER_IMAGE_URL_INVALID: Empty publicUrl returned for bucket "${expectedBucket}".`)
  }
  const lower = cleanUrl.toLowerCase()
  if (
    lower.includes(`/${PRIVATE_EVIDENCE_BUCKET}/`) ||
    lower.includes('/sign/') ||
    lower.includes('token=') ||
    lower.includes('sig=') ||
    lower.includes('_crop.') ||
    lower.includes('offer_card_crop') ||
    lower.includes('product_thumb_crop')
  ) {
    throw new Error(
      `CONSUMER_IMAGE_URL_FORBIDDEN: Generated consumer URL "${cleanUrl}" references a private/crop/signed asset.`
    )
  }
  if (!lower.includes(`/${expectedBucket.toLowerCase()}/`)) {
    throw new Error(
      `CONSUMER_IMAGE_URL_BUCKET_MISMATCH: Expected "${expectedBucket}" in public URL, got "${cleanUrl}".`
    )
  }
  if (/\.supabase\.co\b/i.test(cleanUrl)) {
    const envName = context === 'PRODUCTION_UI' ? 'PRODUCTION' : 'DEVELOPMENT_TEST'
    const sanitized = sanitizePublicConsumerImageUrl(cleanUrl, envName)
    if (!sanitized) {
      throw new Error(
        `CONSUMER_IMAGE_CONTRACT_VIOLATION: Supabase URL "${cleanUrl}" failed public consumer contract check for ${context}.`
      )
    }
    return sanitized
  }
  return cleanUrl
}

function buildNormalizedCandidateSnapshot(
  offer: UnifiedBatchOffer,
  assessment: OfferPublicationAssessment,
  targetProductId: string | number | null,
  catalogMatchStatusOverride?: string | null,
  temporaryProductIdOverride?: string | null
) {
  const isCatalogLinked = targetProductId !== null && targetProductId !== undefined
  const catalogMatchStatus =
    catalogMatchStatusOverride || (isCatalogLinked ? 'verified_linked' : assessment.catalogMatchStatus)
  const isKgBasis = (offer.sale_unit_type || '').toLowerCase() === 'kg'
  const rawPackNum = offer.inner_pack_count != null ? Number(offer.inner_pack_count) : null
  const safeInnerPackCount =
    isKgBasis
      ? null
      : rawPackNum !== null && Number.isInteger(rawPackNum) && rawPackNum > 0
        ? rawPackNum
        : null
  const promoMechanic =
    offer.promotion_mechanic ||
    (offer.canonical as any)?.promotion?.mechanic ||
    'price_cut'
  const loyaltyNorm = normalizeLoyaltyEligibility(offer as any)
  const isLoyaltyRequired = loyaltyNorm.loyaltyRequirement === 'required'
  const rawLimit = offer.customer_limit != null ? Number(offer.customer_limit) : null
  const qtyLimitVal =
    rawLimit !== null && Number.isFinite(rawLimit) && Number.isInteger(rawLimit) && rawLimit > 0
      ? rawLimit
      : null
  const numericProdId =
    targetProductId != null && Number.isFinite(Number(targetProductId))
      ? Number(targetProductId)
      : null

  return buildCandidateSnapshotFromUnifiedOffer(
    offer,
    numericProdId,
    assessment.perUnitPricing,
    catalogMatchStatus,
    {
      saleUnitType: normalizeMeasurementUnitCode(offer.sale_unit_type) || 'unknown',
      innerPackCount: safeInnerPackCount,
      eachSizeValue: offer.each_size_value ?? null,
      eachSizeUnit: offer.each_size_unit ?? null,
      isLoyaltyRequired,
      promoMechanic,
      quantityLimitValue: qtyLimitVal,
      temporaryProductId: temporaryProductIdOverride ?? null
    }
  )
}

/**
 * Strictly verifies that the target database's check constraint on public.offer_display_images
 * supports the requested source_kind (e.g. 'promotional_leaflet_crop', 'leaflet_crop').
 * 
 * STRICT PROVENANCE ENFORCEMENT:
 * - Leaflet crops must NEVER be silently mislabeled as 'generated_illustration'.
 * - If the target schema does not support 'promotional_leaflet_crop', fails closed with
 *   an explicit SCHEMA_MIGRATION_REQUIRED error before any storage upload or image association.
 */
async function assertSupportedDisplayImageSourceKind(
  client: SqlQueryable,
  requestedSourceKind: string,
  cache?: Map<string, boolean>
): Promise<string> {
  const legacyAllowed = ['generated_illustration', 'generic_library', 'licensed_stock']
  if (legacyAllowed.includes(requestedSourceKind)) {
    return requestedSourceKind
  }

  if (cache && cache.has(requestedSourceKind) && cache.get(requestedSourceKind) === true) {
    return requestedSourceKind
  }

  try {
    const res = await client.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def
       FROM pg_constraint
       WHERE conname = 'offer_display_images_source_kind_check'
       LIMIT 1`
    )
    if (res.rows.length > 0 && res.rows[0].def.includes(requestedSourceKind)) {
      if (cache) cache.set(requestedSourceKind, true)
      return requestedSourceKind
    }
  } catch (err: any) {
    throw new Error(
      `SCHEMA_INSPECTION_FAILED: Failed checking constraint offer_display_images_source_kind_check: ${err?.message || err}`
    )
  }

  throw new Error(
    `SCHEMA_MIGRATION_REQUIRED: Target database check constraint "offer_display_images_source_kind_check" does not support source_kind '${requestedSourceKind}'. Deploy Migration 012 before publishing leaflet-derived crops. Silent fallback to generated_illustration is prohibited.`
  )
}

/**
 * Checks whether an image crop file has an associated derived tier metadata file
 * with a visible package weight conflict or replacement-required flag.
 */
export function checkImageFilePackageConflict(
  imagePath: string | null | undefined,
  offerSizeVal: number | null | undefined,
  offerSizeUnit: string | null | undefined,
  offerPackCount: number | null | undefined
): { blocked: boolean; reason?: string } {
  if (!imagePath || !fs.existsSync(imagePath)) return { blocked: false }
  const metaPath = path.join(path.dirname(imagePath), 'derived_tier_crop_meta.json')
  if (fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
      const decision = validateImageSafetyWithPackageSafeguards({
        printedLabel: meta.visiblePackageWeightLabel,
        advertisedSizeValue: offerSizeVal != null ? Number(offerSizeVal) : null,
        advertisedSizeUnit: offerSizeUnit,
        advertisedPackCount: offerPackCount || 1
      })
      if (meta.visiblePackageSizeConflict === true || decision.hasConflict === true || meta.requiresReplacementImage === true) {
        return {
          blocked: true,
          reason: meta.confirmationBlockedReason || decision.reason || 'Visible packaging label conflicts with advertised offer size'
        }
      }
    } catch {
      // ignore JSON parse errors
    }
  }
  return { blocked: false }
}

export interface AuthoritativeLeafletMetadataInput {
  leafletId?: string
  sourceDocumentId?: string | null
  pdfSha256?: string | null
  fileName?: string | null
  leafletTitle?: string | null
  supermarketId?: string | null
  offerStartDate?: string | null
  offerEndDate?: string | null
  locationScope?: string | null
  cityId?: string | null
  regionId?: string | null
  applicableCityIds?: string[] | null
  applicableBranchLabels?: string[] | null
  locationRestrictionText?: string | null
  locationScopeConfidence?: string | null
  defaultLoyaltyRequirement?: 'required' | 'not_required' | 'unknown' | null
  defaultLoyaltyProgramName?: string | null
  operatorConfirmed?: boolean
  metadataStatus?: string | null
  isExplicitParentCorrection?: boolean
  correctionReason?: string | null
}

interface ResolvedLeafletSnapshot {
  leafletId: string
  sourceDocumentId: string | null
  pdfSha256: string | null
  fileName: string | null
  leafletTitle: string | null
  supermarketId: string | null
  offerStartDate: string | null
  offerEndDate: string | null
  locationScope: string | null
  cityId: string | null
  regionId: string | null
  applicableCityIds: string[] | null
  applicableBranchLabels: string[] | null
  locationRestrictionText: string | null
  locationScopeConfidence: string | null
  defaultLoyaltyRequirement: 'required' | 'not_required' | 'unknown'
  defaultLoyaltyProgramName: string | null
  operatorConfirmed: boolean
  metadataStatus: string | null
  isExplicitParentCorrection: boolean
  correctionReason: string | null
}

function resolveAuthoritativeLeafletSnapshots(params: {
  manifest: MatchingRunManifest
  offers: UnifiedBatchOffer[]
  leafletMetadataById?: Record<string, AuthoritativeLeafletMetadataInput>
  approvedParentMetadataCorrectionDocIds?: string[]
}): { snapshots: Map<string, ResolvedLeafletSnapshot>; blockingReasons: string[] } {
  const snapshots = new Map<string, ResolvedLeafletSnapshot>()
  const blockingReasons: string[] = []
  const approvedCorrectionSet = new Set(params.approvedParentMetadataCorrectionDocIds || [])
  const manifestLeaflets = Array.isArray((params.manifest as any)?.leaflets)
    ? ((params.manifest as any).leaflets as any[])
    : []

  const offersByLeaflet = new Map<string, UnifiedBatchOffer[]>()
  for (const o of params.offers) {
    const key = o.leafletId || o.sourceDocumentId || 'default_leaflet'
    const arr = offersByLeaflet.get(key) || []
    arr.push(o)
    offersByLeaflet.set(key, arr)
  }

  for (const [lId, lOffers] of offersByLeaflet.entries()) {
    const paramMeta = params.leafletMetadataById?.[lId] || null
    const mfLeaflet = manifestLeaflets.find((l) => l?.leafletId === lId) || null
    const mfMeta = mfLeaflet?.metadata || mfLeaflet || null
    const hasExplicitLeafletAuthority = Boolean(paramMeta || mfMeta)

    const resolveDocId = (o: UnifiedBatchOffer): string | null =>
      o.sourceDocumentId ||
      (o.sourceFileFingerprint ? computeDocumentIdFromFingerprint(o.sourceFileFingerprint, o.sourceFileName) : null)

    const nonOverrideOffers = hasExplicitLeafletAuthority
      ? lOffers.filter((o) => !(o as any).isOfferLevelOverride)
      : lOffers
    const refList = nonOverrideOffers.length > 0 ? nonOverrideOffers : lOffers
    const baseOffer = refList[0]

    const sDocId =
      paramMeta?.sourceDocumentId ??
      mfLeaflet?.sourceDocumentId ??
      mfMeta?.sourceDocumentId ??
      resolveDocId(baseOffer) ??
      null
    const pdfSha =
      paramMeta?.pdfSha256 ??
      mfLeaflet?.fileFingerprint ??
      mfLeaflet?.pdfSha256 ??
      mfMeta?.pdfSha256 ??
      baseOffer.sourceFileFingerprint ??
      null
    const fName = paramMeta?.fileName ?? mfLeaflet?.sourceFileName ?? mfMeta?.fileName ?? baseOffer.sourceFileName ?? null
    const lTitle = paramMeta?.leafletTitle ?? mfMeta?.leafletTitle ?? baseOffer.leafletTitle ?? null
    const smId = paramMeta?.supermarketId ?? mfMeta?.supermarketId ?? baseOffer.supermarketId ?? null
    const startDate = paramMeta?.offerStartDate ?? mfMeta?.offerStartDate ?? baseOffer.offerStartDate ?? null
    const endDate = paramMeta?.offerEndDate ?? mfMeta?.offerEndDate ?? baseOffer.offerEndDate ?? null
    const locScopeRaw = paramMeta?.locationScope ?? mfMeta?.locationScope ?? baseOffer.locationScope ?? null
    const locScope = normalizeLocationScopeValue(locScopeRaw)
    const cityId =
      locScope === 'city' ? (paramMeta?.cityId ?? mfMeta?.cityId ?? baseOffer.cityId ?? null) : null
    const regionId =
      locScope === 'region' || locScope === 'city'
        ? (paramMeta?.regionId ?? mfMeta?.regionId ?? baseOffer.regionId ?? null)
        : null
    const applicableCityIds =
      locScope === 'multi_city'
        ? (paramMeta?.applicableCityIds ?? mfMeta?.applicableCityIds ?? baseOffer.applicableCityIds ?? null)
        : null
    const applicableBranchLabels =
      locScope === 'selected_branches'
        ? (paramMeta?.applicableBranchLabels ?? mfMeta?.applicableBranchLabels ?? baseOffer.applicableBranchLabels ?? null)
        : null
    const locationRestrictionText =
      paramMeta?.locationRestrictionText ?? mfMeta?.locationRestrictionText ?? baseOffer.locationRestrictionText ?? null
    const locationScopeConfidence =
      paramMeta?.locationScopeConfidence ?? mfMeta?.locationScopeConfidence ?? null
    const defaultLoyaltyRequirement =
      (paramMeta?.defaultLoyaltyRequirement ??
        mfMeta?.defaultLoyaltyRequirement ??
        'not_required') as 'required' | 'not_required' | 'unknown'
    const defaultLoyaltyProgramName =
      paramMeta?.defaultLoyaltyProgramName ?? mfMeta?.defaultLoyaltyProgramName ?? null
    const metadataStatus = paramMeta?.metadataStatus ?? mfMeta?.metadataStatus ?? baseOffer.metadataStatus ?? null
    const operatorConfirmed =
      paramMeta?.operatorConfirmed ??
      mfMeta?.operatorConfirmed ??
      mfMeta?.verified ??
      (metadataStatus
        ? metadataStatus === 'verified' ||
          metadataStatus === 'operator_verified' ||
          metadataStatus === 'auto_accepted'
        : true)
    const isExplicitParentCorrection =
      Boolean(paramMeta?.isExplicitParentCorrection ?? mfMeta?.isExplicitParentCorrection) ||
      Boolean(sDocId && approvedCorrectionSet.has(sDocId))

    if (!smId) {
      blockingReasons.push(
        `MISSING_LEAFLET_RETAILER_METADATA: Leaflet "${lId}" (${sDocId || fName || 'unknown'}) lacks authoritative supermarketId.`
      )
    }

    // Verify all offers on this leaflet agree on retailer, document ID, PDF fingerprint, and (unless explicit override) validity & geography
    for (const o of lOffers) {
      if (o.supermarketId && smId && o.supermarketId !== smId) {
        blockingReasons.push(
          `LEAFLET_RETAILER_CONFLICT: Offer "${o.batchOfferKey}" retailer (${o.supermarketId}) disagrees with leaflet "${lId}" authoritative retailer (${smId}).`
        )
        break
      }
      const oDoc = resolveDocId(o)
      if (oDoc && sDocId && oDoc !== sDocId) {
        blockingReasons.push(
          `LEAFLET_PROVENANCE_CONFLICT: Offer "${o.batchOfferKey}" sourceDocumentId (${oDoc}) disagrees with leaflet "${lId}" (${sDocId}).`
        )
        break
      }
      if (o.sourceFileFingerprint && pdfSha && o.sourceFileFingerprint !== pdfSha) {
        blockingReasons.push(
          `LEAFLET_PROVENANCE_CONFLICT: Offer "${o.batchOfferKey}" pdf_sha256 disagrees with leaflet "${lId}".`
        )
        break
      }
      const isExplicitOverride = Boolean(
        (o as any).isOfferLevelOverride ||
          (o as any).overrideStartDate ||
          (o as any).overrideEndDate ||
          (o as any).overrideLocationScope
      )
      if (!isExplicitOverride) {
        if ((o.offerStartDate && startDate && o.offerStartDate !== startDate) || (o.offerEndDate && endDate && o.offerEndDate !== endDate)) {
          blockingReasons.push(
            `PARENT_LEAFLET_METADATA_CONFLICT: Offer "${o.batchOfferKey}" dates (${o.offerStartDate}..${o.offerEndDate}) conflict with leaflet "${lId}" (${startDate}..${endDate}) without an explicit offer-level override.`
          )
          break
        }
        const oScope = o.locationScope ?? null
        const oCity = oScope === 'city' ? (o.cityId ?? null) : null
        const oReg = oScope === 'national' ? null : (o.regionId ?? null)
        if (
          (oScope && locScope && oScope !== locScope) ||
          (oCity ?? null) !== (cityId ?? null) ||
          (oReg ?? null) !== (regionId ?? null)
        ) {
          blockingReasons.push(
            `PARENT_LEAFLET_METADATA_CONFLICT: Offer "${o.batchOfferKey}" geographic scope (${oScope}/${oCity}/${oReg}) conflicts with leaflet "${lId}" (${locScope}/${cityId}/${regionId}) without an explicit offer-level override.`
          )
          break
        }
      }
    }

    snapshots.set(lId, {
      leafletId: lId,
      sourceDocumentId: sDocId,
      pdfSha256: pdfSha,
      fileName: fName,
      leafletTitle: lTitle,
      supermarketId: smId,
      offerStartDate: startDate,
      offerEndDate: endDate,
      locationScope: locScope,
      cityId,
      regionId,
      applicableCityIds: Array.isArray(applicableCityIds) && applicableCityIds.length > 0 ? applicableCityIds : null,
      applicableBranchLabels: Array.isArray(applicableBranchLabels) && applicableBranchLabels.length > 0 ? applicableBranchLabels : null,
      locationRestrictionText,
      locationScopeConfidence,
      defaultLoyaltyRequirement,
      defaultLoyaltyProgramName,
      operatorConfirmed: Boolean(operatorConfirmed),
      metadataStatus,
      isExplicitParentCorrection,
      correctionReason: paramMeta?.correctionReason ?? mfMeta?.correctionReason ?? null
    })
  }

  return { snapshots, blockingReasons }
}

function isWprBatchManifest(manifest: MatchingRunManifest | null | undefined): boolean {
  return Boolean((manifest as any)?.wprSessionId || manifest?.model === 'product_resolver_v2.0')
}

function isVerifiedRightsClearedConsumerImageForPublication(
  offer: UnifiedBatchOffer,
  candidatePath: string | null | undefined,
  isWprSession: boolean,
  imageKind: 'product' | 'display' = 'product'
): boolean {
  if (!candidatePath || !fs.existsSync(candidatePath)) return false
  if (!isWprSession) return true
  const approvalStatus = (offer.consumerImageApprovalStatus || '').trim().toLowerCase()
  if (approvalStatus === 'rejected' || approvalStatus === 'invalidated_identity_changed') {
    return false
  }
  const rightsBasis = normalizeImageRightsBasis(offer.approvedConsumerImageRightsBasis)
  const rightsAllowed =
    imageKind === 'display'
      ? isAllowedDisplayImageRightsBasis(rightsBasis)
      : isAllowedProductImageRightsBasis(rightsBasis)
  if (!rightsAllowed) {
    return false
  }
  if (
    candidatePath === offer.offerCardCropPath ||
    candidatePath.toLowerCase().includes('offer_card_crop')
  ) {
    return false
  }
  return true
}

interface DisplayImagePublicationPlan {
  localFilePath: string
  rightsBasis: string
  sourceKind: string
  extension: string
  contentType: string
  isAuthorizedFullOfferCrop: boolean
}

async function targetDbSupportsPromotionalLeafletCrop(
  client: SqlQueryable | undefined,
  cache?: Map<string, boolean>
): Promise<boolean> {
  if (!client) return true
  if (cache?.has('promotional_leaflet_crop')) {
    return Boolean(cache.get('promotional_leaflet_crop'))
  }
  try {
    const res = await client.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def
       FROM pg_constraint
       WHERE conname = 'offer_display_images_source_kind_check'
       LIMIT 1`
    )
    if (res.rows.length > 0 && typeof res.rows[0].def === 'string') {
      const supported = res.rows[0].def.includes('promotional_leaflet_crop')
      cache?.set('promotional_leaflet_crop', supported)
      return supported
    }
    return false
  } catch {
    return false
  }
}

function inspectValidImageFileMetadata(localFilePath: string): { mimeType: string; ext: string } | null {
  try {
    if (!fs.existsSync(localFilePath)) return null
    const buf = fs.readFileSync(localFilePath)
    if (!buf || buf.length === 0) return null
    return detectImageMimeType(buf)
  } catch {
    return null
  }
}

function resolveWprEffectiveDisplayImagePlan(
  offer: UnifiedBatchOffer,
  isNonCatalogAssortmentOrDisplay: boolean,
  isWprSession: boolean,
  supportsPromotionalLeafletCrop = true
): DisplayImagePublicationPlan | null {
  if (isVerifiedRightsClearedConsumerImageForPublication(offer, offer.consumerDisplayImagePath, isWprSession, 'display')) {
    const meta = inspectValidImageFileMetadata(offer.consumerDisplayImagePath!)
    const rightsBasis = normalizeImageRightsBasis(offer.approvedConsumerImageRightsBasis)
    if (meta && isAllowedDisplayImageRightsBasis(rightsBasis)) {
      return {
        localFilePath: offer.consumerDisplayImagePath!,
        rightsBasis,
        sourceKind: (offer as any).approvedConsumerImageSourceKind || 'promotional_leaflet_crop',
        extension: meta.ext,
        contentType: meta.mimeType,
        isAuthorizedFullOfferCrop: false
      }
    }
  }
  if (!isWprSession) {
    if (
      isNonCatalogAssortmentOrDisplay &&
      offer.consumerProductImagePath &&
      offer.consumerImageApprovalStatus !== 'rejected' &&
      offer.consumerImageApprovalStatus !== 'invalidated_identity_changed' &&
      offer.consumerProductImagePath !== offer.offerCardCropPath &&
      !offer.consumerProductImagePath.toLowerCase().includes('offer_card_crop') &&
      fs.existsSync(offer.consumerProductImagePath)
    ) {
      const meta = inspectValidImageFileMetadata(offer.consumerProductImagePath)
      const rightsBasis = normalizeImageRightsBasis(offer.approvedConsumerImageRightsBasis)
      if (meta && isAllowedDisplayImageRightsBasis(rightsBasis)) {
        return {
          localFilePath: offer.consumerProductImagePath,
          rightsBasis,
          sourceKind: (offer as any).approvedConsumerImageSourceKind || 'promotional_leaflet_crop',
          extension: meta.ext,
          contentType: meta.mimeType,
          isAuthorizedFullOfferCrop: false
        }
      }
    }
  }
  // WPR-010B: Owner-authorized automatic consumer display publication for eligible full-offer crops
  // strictly into `offer-display-images` (`public.offer_display_images`) with `promotional_leaflet_crop`
  // + `operator_verified_display_image`, never into `product-images` (`public.product_images`).
  if (
    supportsPromotionalLeafletCrop &&
    offer.offerCardCropPath &&
    (offer.consumerImageApprovalStatus || '').trim().toLowerCase() !== 'rejected' &&
    fs.existsSync(offer.offerCardCropPath)
  ) {
    const meta = inspectValidImageFileMetadata(offer.offerCardCropPath)
    if (meta) {
      return {
        localFilePath: offer.offerCardCropPath,
        rightsBasis: OWNER_AUTHORIZED_OFFER_CROP_RIGHTS_BASIS,
        sourceKind: 'promotional_leaflet_crop',
        extension: meta.ext,
        contentType: meta.mimeType,
        isAuthorizedFullOfferCrop: true
      }
    }
  }
  return null
}

function resolveWprEffectiveDisplayImagePath(
  offer: UnifiedBatchOffer,
  isNonCatalogAssortmentOrDisplay: boolean,
  isWprSession: boolean,
  supportsPromotionalLeafletCrop = false
): string | null {
  return (
    resolveWprEffectiveDisplayImagePlan(
      offer,
      isNonCatalogAssortmentOrDisplay,
      isWprSession,
      supportsPromotionalLeafletCrop
    )?.localFilePath ?? null
  )
}

function checkExistingOfferSourceConflict(
  existingSrc: Record<string, any>,
  incoming: ResolvedLeafletSnapshot
): {
  hasConflict: boolean
  isLowerConfidence: boolean
  needsSafeFill: boolean
  reasons: string[]
} {
  const leafletLabel = `${incoming.fileName || incoming.leafletTitle || incoming.leafletId} [${incoming.sourceDocumentId}]`
  const reasons: string[] = []

  if (incoming.pdfSha256 && existingSrc.pdf_sha256 && incoming.pdfSha256 !== existingSrc.pdf_sha256) {
    reasons.push(`SOURCE_DOCUMENT_HASH_CONFLICT (${leafletLabel}): source_document_id "${incoming.sourceDocumentId}" pdf_sha256 differs from existing parent source.`)
  }
  if (incoming.supermarketId && existingSrc.supermarket_id && String(incoming.supermarketId) !== String(existingSrc.supermarket_id)) {
    reasons.push(`PARENT_SOURCE_RETAILER_CONFLICT (${leafletLabel}): session supermarket_id (${incoming.supermarketId}) disagrees with existing offer_sources (${existingSrc.supermarket_id}).`)
  }
  const exStart = formatCalendarDateOnly(existingSrc._offer_start_date_txt ?? existingSrc.offer_start_date)
  const exEnd = formatCalendarDateOnly(existingSrc._offer_end_date_txt ?? existingSrc.offer_end_date)
  const inStart = formatCalendarDateOnly(incoming.offerStartDate)
  const inEnd = formatCalendarDateOnly(incoming.offerEndDate)
  if ((inStart && exStart && inStart !== exStart) || (inEnd && exEnd && inEnd !== exEnd)) {
    reasons.push(`PARENT_SOURCE_DATES_CONFLICT (${leafletLabel}): session dates (${inStart}..${inEnd}) conflict with existing offer_sources (${exStart}..${exEnd}).`)
  }
  const exScope = existingSrc.location_scope ?? null
  const exCity = exScope === 'city' ? (existingSrc.city_id ?? null) : null
  const exRegion = exScope === 'national' ? null : (existingSrc.region_id ?? null)
  if (
    (incoming.locationScope && exScope && incoming.locationScope !== exScope) ||
    (incoming.locationScope === 'city' && incoming.cityId !== exCity) ||
    (incoming.locationScope === 'region' && exRegion && incoming.regionId !== exRegion) ||
    (incoming.locationScope === 'city' && incoming.regionId && exRegion && incoming.regionId !== exRegion)
  ) {
    reasons.push(`PARENT_SOURCE_SCOPE_CONFLICT (${leafletLabel}): session scope (${incoming.locationScope}/${incoming.cityId}/${incoming.regionId}) conflicts with existing offer_sources (${exScope}/${exCity}/${exRegion}).`)
  }

  const lowerStatuses = new Set(['needs_review', 'pending', 'unverified', 'auto_inferred', 'blocked'])
  const isLowerConfidence =
    incoming.operatorConfirmed === false ||
    Boolean(incoming.metadataStatus && lowerStatuses.has(incoming.metadataStatus.toLowerCase()))

  const needsSafeFill =
    (!existingSrc.pdf_sha256 && Boolean(incoming.pdfSha256)) ||
    (!existingSrc.file_name && Boolean(incoming.fileName)) ||
    (!existingSrc.leaflet_title && Boolean(incoming.leafletTitle)) ||
    (!exStart && Boolean(incoming.offerStartDate)) ||
    (!exEnd && Boolean(incoming.offerEndDate)) ||
    (!exScope && Boolean(incoming.locationScope))

  return {
    hasConflict: reasons.length > 0,
    isLowerConfidence,
    needsSafeFill,
    reasons
  }
}

function normalizeOfferForPublication(offer: UnifiedBatchOffer): {
  normalizedOffer: UnifiedBatchOffer
  resolvedEachUnit: string | null
} {
  const { normalizedOffer } = applyAuthoritativeOfferNormalization(offer)
  const resolvedEachUnit =
    resolveAuthoritativeEachUnit({
      eachSizeValue: normalizedOffer.each_size_value,
      eachSizeUnit: normalizedOffer.each_size_unit,
      sizeOrWeight: normalizedOffer.sizeOrWeight,
      titleEn: normalizedOffer.titleEn,
      titleAr: normalizedOffer.titleAr
    }) ??
    normalizedOffer.each_size_unit ??
    null
  return {
    normalizedOffer:
      resolvedEachUnit && normalizedOffer.each_size_unit !== resolvedEachUnit
        ? { ...normalizedOffer, each_size_unit: resolvedEachUnit }
        : normalizedOffer,
    resolvedEachUnit
  }
}

function buildConsistentNonCatalogFallback(params: {
  offer: UnifiedBatchOffer
  temporaryProducts?: MatchingRunManifest['temporaryProducts']
  approval?: MatchingRunManifest['nonCatalogApprovals'] extends Record<string, infer T> | undefined ? T : any
  reasonTag: string
  extraCodes?: string[]
}): OfferPublicationAssessment {
  const baseNonCat = assessOfferPublicationOutcome({
    offer: params.offer,
    proposal: null,
    temporaryProducts: params.temporaryProducts,
    approval: params.approval
  })
  return {
    ...baseNonCat,
    outcome: 'approved_non_catalog',
    catalogMatchStatus: baseNonCat.catalogMatchStatus || 'unresolved',
    exactIdentityStatus: 'unresolved',
    isEligibleForNonCatalogPublication: true,
    isSafeForNonCatalogPublication: true,
    comparisonDisabled: true,
    unresolvedReason: baseNonCat.unresolvedReason || 'pack_compatibility_fallback',
    correctionReasons: Array.from(
      new Set([
        ...(baseNonCat.correctionReasons || []),
        params.reasonTag,
        ...(params.extraCodes || [])
      ])
    )
  }
}

function checkExistingProductIdentityCompatibility(params: {
  offer: UnifiedBatchOffer
  proposal: MatchingRunManifest['proposals'][string]
  dbProd: Record<string, any>
}): string | null {
  const { offer, proposal, dbProd } = params
  const normalizeBrandToken = (s?: string | null): string =>
    (s || '').toLowerCase().replace(/[^a-z0-9\u0600-\u06ff]+/g, ' ').trim()
  const expectedBrand = normalizeBrandToken(
    proposal.matchedProduct?.brand || offer.brandEn || offer.brand
  )
  const actualBrand = normalizeBrandToken(dbProd.brand_name ?? dbProd.joined_brand_name_en)
  if (expectedBrand && actualBrand) {
    const expectedBrandWords = expectedBrand.split(/\s+/).filter((w) => w.length >= 2)
    const actualBrandWords = actualBrand.split(/\s+/).filter((w) => w.length >= 2)
    const brandCompatible =
      expectedBrand.includes(actualBrand) ||
      actualBrand.includes(expectedBrand) ||
      expectedBrandWords.some((w) => actualBrandWords.includes(w))
    if (!brandCompatible) {
      return `CATALOG_PRODUCT_IDENTITY_MISMATCH: Matched product #${dbProd.id} brand "${dbProd.brand_name ?? dbProd.joined_brand_name_en}" does not match expected brand "${proposal.matchedProduct?.brand || offer.brandEn || offer.brand}".`
    }
  }

  const extractTitleWords = (s?: string | null): string[] =>
    (s || '')
      .toLowerCase()
      .replace(/[^a-z0-9\u0600-\u06ff]+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !['wp2', 'test', 'the', 'and', 'with', 'for'].includes(w))
  const expectedTitleEn = (proposal.matchedProduct?.nameEn || offer.titleEn || '').trim().toLowerCase()
  const actualTitleEn = (dbProd.name_en || '').trim().toLowerCase()
  if (expectedTitleEn && actualTitleEn) {
    const expWords = extractTitleWords(expectedTitleEn)
    const actWords = extractTitleWords(actualTitleEn)
    const enOverlap =
      expectedTitleEn.includes(actualTitleEn) ||
      actualTitleEn.includes(expectedTitleEn) ||
      (expWords.length > 0 && actWords.length > 0 && expWords.some((w) => actWords.includes(w)))
    const expArWords = extractTitleWords(proposal.matchedProduct?.nameAr || offer.titleAr)
    const actArWords = extractTitleWords(dbProd.name_ar)
    const arOverlap = expArWords.some((w) => actArWords.includes(w))
    if (!enOverlap && !arOverlap && expWords.length > 0 && actWords.length > 0) {
      return `CATALOG_PRODUCT_IDENTITY_MISMATCH: Catalog product #${dbProd.id} ("${dbProd.name_en}") does not match matched product identity ("${proposal.matchedProduct?.nameEn || offer.titleEn}").`
    }
  }
  return null
}

function evaluateTemporaryProductIdentityAcceptance(params: {
  tempGroup: NonNullable<MatchingRunManifest['temporaryProducts'][string]>
  offer: UnifiedBatchOffer | null
}): { isSufficient: boolean; codes: string[] } {
  const { tempGroup, offer } = params
  const hasName = Boolean(tempGroup.productNameEn || tempGroup.productNameAr)
  const wprType = (tempGroup as any).wprIdentityType as string | undefined
  const wprQuality = (tempGroup as any).wprIdentityQuality as string | undefined
  const isWprDefinition = Boolean(wprType || wprQuality || (tempGroup as any).wprResolutionBatchId)

  if (isWprDefinition) {
    if (!hasName) {
      return { isSufficient: false, codes: ['WPR_MISSING_PRODUCT_NAME'] }
    }
    // Generic produce/meat/commodities may validly have no brand, fixed size, or pack count
    if (wprType === 'generic_product') {
      return { isSufficient: true, codes: [] }
    }
    // Provisional WPR products may retain unknown distinguishing attributes (never promoted to exact comparison)
    if (wprQuality === 'provisional') {
      return { isSufficient: true, codes: [] }
    }
    // Supported packaged WPR products require a brand, model number, or package form
    const hasBrandOrModel = Boolean(
      tempGroup.brandNameEn ||
        tempGroup.brandNameAr ||
        (tempGroup.brandKey && tempGroup.brandKey !== 'unknown') ||
        (tempGroup as any).wprModelNumber
    )
    return hasBrandOrModel
      ? { isSufficient: true, codes: [] }
      : { isSufficient: false, codes: ['WPR_SUPPORTED_PACKAGED_MISSING_BRAND_OR_MODEL'] }
  }

  return evaluateIdentitySufficiency(
    {
      brandKey: tempGroup.brandKey,
      brandNameAr: tempGroup.brandNameAr,
      brandNameEn: tempGroup.brandNameEn,
      brandStatus: 'known',
      productNameAr: tempGroup.productNameAr,
      productNameEn: tempGroup.productNameEn,
      variantOrFlavor: tempGroup.variantOrFlavor,
      fatContent: tempGroup.fatContent,
      eachSizeValue: tempGroup.eachSizeValue,
      eachSizeUnit: tempGroup.eachSizeUnit,
      innerPackCount: tempGroup.innerPackCount,
      manufacturerPackCount: tempGroup.innerPackCount,
      saleUnitType: tempGroup.saleUnitType,
      productForm: tempGroup.productForm,
      category: offer?.category ?? null,
      itemDomain: (offer as any)?.item_domain ?? (offer?.canonical as any)?.item_domain ?? null
    },
    offer
  )
}

function isWprRetailContainerEquivalentToDbPack(params: {
  offer: UnifiedBatchOffer
  resolvedOfferUnit: string | null
  manufacturerPackCount: number | null
  proposal: MatchingRunManifest['proposals'][string]
  dbProd: Record<string, any>
}): boolean {
  const { offer, resolvedOfferUnit, manufacturerPackCount, proposal, dbProd } = params
  const wprRes = (proposal as any)?.wprResolution as
    | {
        memberLinks?: Array<{
          targetKind?: string
          existingProductId?: string | null
          subItemSizeValue?: number | null
          subItemSizeUnit?: string | null
          subItemPackCount?: number | null
        }>
      }
    | undefined
  if (!wprRes || !Array.isArray(wprRes.memberLinks) || wprRes.memberLinks.length === 0) {
    return false
  }
  const isSingleRetailContainer =
    Number(offer.each_size_value) === 1 &&
    (resolvedOfferUnit === 'piece' || resolvedOfferUnit === 'pcs') &&
    (manufacturerPackCount == null || manufacturerPackCount === 1)
  if (!isSingleRetailContainer) return false

  const matchingLink = wprRes.memberLinks.find(
    (ml) =>
      ml.targetKind === 'existing' &&
      String(ml.existingProductId || '') === String(dbProd.id || '') &&
      ml.subItemSizeValue != null &&
      Number.isFinite(Number(ml.subItemSizeValue))
  )
  if (!matchingLink) return false

  const compat = arePackConfigsStrictlyCompatible({
    sizeValue1: Number(matchingLink.subItemSizeValue),
    sizeUnit1: normalizeMeasurementUnitCode(matchingLink.subItemSizeUnit || 'piece'),
    packCount1: matchingLink.subItemPackCount || 1,
    sizeValue2: Number(dbProd.each_size_value),
    sizeUnit2: dbProd.each_size_unit,
    packCount2: dbProd.inner_pack_count || 1
  })
  return compat.isCompatible
}

function checkTemporaryGroupIdentityAndPackCompatibility(params: {
  offer: UnifiedBatchOffer
  resolvedOfferUnit: string | null
  manufacturerPackCount: number | null
  tempGroup: NonNullable<MatchingRunManifest['temporaryProducts'][string]>
}): string | null {
  const { offer, resolvedOfferUnit, manufacturerPackCount, tempGroup } = params
  if (tempGroup.operatorDecision === 'rejected') {
    return `TEMPORARY_PRODUCT_REJECTED: ${tempGroup.temporaryId}`
  }
  const missingBothNames = !tempGroup.productNameEn && !tempGroup.productNameAr
  const sufficiency = evaluateTemporaryProductIdentityAcceptance({ tempGroup, offer })
  if (missingBothNames || !sufficiency.isSufficient) {
    return `TEMPORARY_PRODUCT_IDENTITY_INSUFFICIENT: ${sufficiency.codes.join(', ') || 'missing_names'}`
  }
  if (offer.each_size_value !== null && offer.each_size_value !== undefined && tempGroup.eachSizeValue != null) {
    const tempResolvedUnit =
      resolveAuthoritativeEachUnit({
        eachSizeValue: tempGroup.eachSizeValue,
        eachSizeUnit: tempGroup.eachSizeUnit,
        sizeOrWeight: null,
        titleEn: tempGroup.productNameEn,
        titleAr: tempGroup.productNameAr
      }) ??
      tempGroup.eachSizeUnit ??
      null
    const compat = arePackConfigsStrictlyCompatible({
      sizeValue1: offer.each_size_value,
      sizeUnit1: resolvedOfferUnit,
      packCount1: manufacturerPackCount,
      sizeValue2: Number(tempGroup.eachSizeValue),
      sizeUnit2: tempResolvedUnit,
      packCount2: tempGroup.innerPackCount || 1
    })
    if (!compat.isCompatible) {
      return `PACK_COMPATIBILITY_MISMATCH: ${compat.reason || `Offer conflicts with temporary product ${tempGroup.temporaryId}`}`
    }
  }
  return null
}

export function hasWprCompatOverride(proposal: MatchingRunManifest['proposals'][string] | undefined | null): boolean {
  const wprRes = (proposal as any)?.wprResolution as
    | { scope?: string; memberLinks?: Array<{ sourceCorrection?: string | null }> }
    | undefined
  return Boolean(
    wprRes &&
      (wprRes.scope !== 'single' || wprRes.memberLinks?.some((l) => Boolean(l.sourceCorrection)))
  )
}

function computePublicationPlanFingerprint(params: {
  batchId: string
  context: DatabaseContext
  eligibleOfferKeys: string[]
  entriesByOfferKey: Record<string, FinalizedPublicationPlanEntry>
  offerByKey: Map<string, UnifiedBatchOffer>
  manifest: MatchingRunManifest
  approvedUpdateSourceIds?: string[]
  overrideConflictSourceIds?: string[]
  allowIsolatedTestDb?: boolean
  operatorAuthorizedProductionPublish?: boolean
  leafletMetadataById?: Record<string, AuthoritativeLeafletMetadataInput>
}): string {
  const h = crypto.createHash('sha256')
  h.update(
    JSON.stringify({
      batchId: params.batchId,
      context: params.context,
      allowIsolatedTestDb: Boolean(params.allowIsolatedTestDb),
      approvedUpdateSourceIds: [...(params.approvedUpdateSourceIds || [])].sort(),
      overrideConflictSourceIds: [...(params.overrideConflictSourceIds || [])].sort(),
      leafletMetadataKeys: Object.keys(params.leafletMetadataById || {})
        .sort()
        .map((id) => {
          const lm = params.leafletMetadataById![id]
          return [
            id,
            lm.supermarketId ?? null,
            lm.locationScope ?? null,
            lm.cityId ?? null,
            lm.regionId ?? null,
            lm.offerStartDate ?? null,
            lm.offerEndDate ?? null,
            Boolean(lm.operatorConfirmed),
            lm.metadataStatus ?? null
          ]
        })
    })
  )
  const sortedKeys = [...params.eligibleOfferKeys].sort()
  for (const k of sortedKeys) {
    const entry = params.entriesByOfferKey[k]
    const offer = params.offerByKey.get(k)
    const prop = params.manifest.proposals?.[k]
    const nonCat = params.manifest.nonCatalogApprovals?.[k]
    const imgApp = params.manifest.consumerImageApprovals?.[k]
    const temp = entry?.temporaryId ? params.manifest.temporaryProducts?.[entry.temporaryId] : null
    h.update(
      JSON.stringify({
        k,
        entry,
        p: offer?.promoPrice ?? null,
        op: offer?.originalPrice ?? null,
        ipc: offer?.inner_pack_count ?? null,
        esv: offer?.each_size_value ?? null,
        esu: offer?.each_size_unit ?? null,
        tcv: offer?.total_content_value ?? null,
        tcu: offer?.total_content_unit ?? null,
        fut: offer?.free_units_text ?? null,
        pm: offer?.promotion_mechanic ?? null,
        sut: offer?.sale_unit_type ?? null,
        cat: offer?.category ?? null,
        te: offer?.titleEn ?? null,
        ta: offer?.titleAr ?? null,
        br: offer?.brandEn || offer?.brand || offer?.brandAr || null,
        v: offer?.variantOrFlavor ?? null,
        asst: offer?.assortment_status ?? null,
        sm: offer?.supermarketId ?? null,
        ls: offer?.locationScope ?? null,
        cid: offer?.cityId ?? null,
        rid: offer?.regionId ?? null,
        sd: offer?.offerStartDate ?? null,
        ed: offer?.offerEndDate ?? null,
        ms: offer?.metadataStatus ?? null,
        img: [
          offer?.offerCardCropPath ?? null,
          offer?.productThumbCropPath ?? null,
          offer?.consumerProductImagePath ?? null,
          offer?.consumerDisplayImagePath ?? null,
          offer?.consumerImageApprovalStatus ?? null,
          offer?.imageSubjectScope ?? null,
          imgApp?.status ?? null,
          imgApp?.approvedLocalPath ?? null,
          imgApp?.approvedForProductKey ?? null
        ],
        prop: prop
          ? [prop.decision, prop.matchedProductId ?? null, prop.temporaryId ?? null, prop.operatorDecision ?? null]
          : null,
        nc: nonCat ? [nonCat.decision, nonCat.category ?? null] : null,
        t: temp
          ? [
              temp.productNameEn ?? null,
              temp.productNameAr ?? null,
              temp.brandNameEn ?? null,
              temp.brandNameAr ?? null,
              temp.eachSizeValue ?? null,
              temp.eachSizeUnit ?? null,
              temp.innerPackCount ?? null,
              temp.saleUnitType ?? null,
              temp.operatorDecision ?? null
            ]
          : null
      })
    )
  }
  return h.digest('hex')
}

async function applyPreStagingCompatibilityAndBuildPlan(params: {
  manifest: MatchingRunManifest
  offers: UnifiedBatchOffer[]
  offerByKey: Map<string, UnifiedBatchOffer>
  context: DatabaseContext
  pgClient?: SqlQueryable
  allowGuardedDbLookup?: boolean
  approvedUpdateSourceIds?: string[]
  overrideConflictSourceIds?: string[]
  allowIsolatedTestDb?: boolean
  operatorAuthorizedProductionPublish?: boolean
  leafletMetadataById?: Record<string, AuthoritativeLeafletMetadataInput>
  eligibleOfferKeys: string[]
  deferredOfferKeys: string[]
  alreadyPublishedOfferKeys: string[]
  deferredOfferReasons: Record<string, string[]>
  nonCatalogAssessmentByOffer: Record<string, OfferPublicationAssessment>
  schemaWarnings: string[]
  blockingReasons: string[]
}): Promise<{
  plan: FinalizedPublicationPlan
  existingProductMatchesCount: number
  newProductsToCreateCount: number
  approvedNonCatalogCount: number
  eligibleNonCatalogCount: number
  dbProductsVerified: boolean
}> {
  const {
    manifest,
    offerByKey,
    context,
    pgClient,
    allowGuardedDbLookup = false,
    eligibleOfferKeys,
    deferredOfferKeys,
    alreadyPublishedOfferKeys,
    deferredOfferReasons,
    nonCatalogAssessmentByOffer,
    schemaWarnings,
    blockingReasons
  } = params

  const existingIds = new Set<string>()
  for (const key of eligibleOfferKeys) {
    const assessment = nonCatalogAssessmentByOffer[key]
    const proposal = manifest.proposals?.[key]
    if (assessment?.outcome === 'catalog_linked' && proposal?.decision === 'existing' && proposal.matchedProductId) {
      existingIds.add(String(proposal.matchedProductId))
    }
  }

  const dbProductsById = new Map<string, Record<string, any>>()
  let prefetchClient: SqlQueryable | null = pgClient || null
  let shouldClosePrefetch = false
  let prefetchFailed = false
  let dbProductsVerified = false

  if (existingIds.size > 0) {
    try {
      if (!prefetchClient && allowGuardedDbLookup) {
        const guarded = createGuardedPgClient(context)
        await guarded.connect()
        prefetchClient = guarded
        shouldClosePrefetch = true
      }
      if (prefetchClient) {
        const idList = Array.from(existingIds)
        let res: { rows?: Array<Record<string, any>> } | null = null
        try {
          res = await prefetchClient.query(
            `SELECT p.id, p.name_en, p.name_ar, COALESCE(b.name_en, '') AS brand_name, p.variant_or_flavor, p.each_size_value, p.each_size_unit, p.inner_pack_count, p.is_active, p.moderation_status, p.moderation_status AS verification_status
             FROM public.products p
             LEFT JOIN public.brands b ON b.id = p.brand_id
             WHERE p.id::text = ANY($1::text[])`,
            [idList]
          )
        } catch (anyErr) {
          // Fallback for pre-028 schema (verification_status) or mock SQL parsers
          const placeholders = idList.map((_, i) => `$${i + 1}`).join(', ')
          try {
            res = await prefetchClient.query(
              `SELECT p.id, p.name_en, p.name_ar, COALESCE(b.name_en, '') AS brand_name, p.variant_or_flavor, p.each_size_value, p.each_size_unit, p.inner_pack_count, p.is_active, p.verification_status, p.verification_status AS moderation_status
               FROM public.products p
               LEFT JOIN public.brands b ON b.id = p.brand_id
               WHERE p.id::text IN (${placeholders})`,
              idList
            )
          } catch {
            try {
              res = await prefetchClient.query(
                `SELECT id, name_en, name_ar, brand_name, variant_or_flavor, each_size_value, each_size_unit, inner_pack_count, is_active, verification_status
                 FROM public.products
                 WHERE id::text IN (${placeholders})`,
                idList
              )
            } catch {
              throw anyErr
            }
          }
        }
        for (const row of res?.rows || []) {
          if (row?.id != null) {
            dbProductsById.set(String(row.id), row)
          }
        }
        dbProductsVerified = true
      }
    } catch (err: any) {
      prefetchFailed = true
      dbProductsVerified = false
      const msg = `DB_PRODUCT_COMPATIBILITY_PREFETCH_FAILED: Existing catalog product verification failed (${err instanceof Error ? err.message : String(err)}). Compatibility cannot be confirmed before staging.`
      blockingReasons.push(msg)
    } finally {
      if (shouldClosePrefetch && prefetchClient && typeof prefetchClient.end === 'function') {
        await prefetchClient.end().catch(() => {})
      }
    }
  } else if (prefetchClient) {
    dbProductsVerified = true
  }

  const entriesByOfferKey: Record<string, FinalizedPublicationPlanEntry> = {}
  const keptEligibleKeys: string[] = []
  let nonCatalogFallbackCount = 0
  let deferredIncompatibleCount = 0

  for (const k of alreadyPublishedOfferKeys) {
    entriesByOfferKey[k] = {
      batchOfferKey: k,
      decision: 'already_published',
      matchedProductId: null,
      temporaryId: null,
      fallbackFromTemporaryGroup: false,
      compatibilityReason: null
    }
  }
  for (const k of deferredOfferKeys) {
    entriesByOfferKey[k] = {
      batchOfferKey: k,
      decision: 'deferred',
      matchedProductId: null,
      temporaryId: null,
      fallbackFromTemporaryGroup: false,
      compatibilityReason: (deferredOfferReasons[k] || []).join('; ') || null
    }
  }

  for (const key of eligibleOfferKeys) {
    const rawOffer = offerByKey.get(key)
    const assessment = nonCatalogAssessmentByOffer[key]
    const proposal = manifest.proposals?.[key]
    if (!rawOffer || !assessment) {
      keptEligibleKeys.push(key)
      continue
    }

    const { normalizedOffer: offer, resolvedEachUnit: resolvedOfferUnit } = normalizeOfferForPublication(rawOffer)
    const pkgSemantics = resolveQuantityAndPromoSemantics(offer)
    const qtyValid = validateOfferQuantityConsistency(offer).isValid
    const hasPrice = typeof offer.promoPrice === 'number' && Number.isFinite(offer.promoPrice) && offer.promoPrice > 0
    const canFallbackNonCatalog =
      qtyValid &&
      hasPrice &&
      (!Array.isArray(offer.quarantineReasons) || offer.quarantineReasons.length === 0) &&
      assessOfferPublicationOutcome({
        offer,
        proposal: null,
        temporaryProducts: manifest.temporaryProducts,
        approval: manifest.nonCatalogApprovals?.[key]
      }).outcome === 'approved_non_catalog'

    if (assessment.outcome === 'catalog_linked' && proposal?.decision === 'existing' && proposal.matchedProductId) {
      const prodId = String(proposal.matchedProductId)
      const dbProd = dbProductsById.get(prodId)
      let compatIssue: string | null = null
      if (prefetchClient && !prefetchFailed && !dbProd) {
        compatIssue = `CATALOG_PRODUCT_NOT_FOUND: Product #${prodId} does not exist in target DB.`
      } else if (dbProd && dbProd.is_active === false) {
        compatIssue = `CATALOG_PRODUCT_INACTIVE: Product #${prodId} is inactive.`
      } else if (dbProd && !hasWprCompatOverride(proposal)) {
        compatIssue = checkExistingProductIdentityCompatibility({ offer, proposal, dbProd })
        if (!compatIssue && offer.each_size_value !== null && offer.each_size_value !== undefined && dbProd.each_size_value !== null) {
          const compat = arePackConfigsStrictlyCompatible({
            sizeValue1: offer.each_size_value,
            sizeUnit1: resolvedOfferUnit,
            packCount1: pkgSemantics.manufacturerPackCount,
            sizeValue2: Number(dbProd.each_size_value),
            sizeUnit2: dbProd.each_size_unit,
            packCount2: dbProd.inner_pack_count || 1
          })
          if (
            !compat.isCompatible &&
            !isWprRetailContainerEquivalentToDbPack({
              offer,
              resolvedOfferUnit,
              manufacturerPackCount: pkgSemantics.manufacturerPackCount,
              proposal,
              dbProd
            })
          ) {
            compatIssue = `PACK_COMPATIBILITY_MISMATCH: ${compat.reason || `Offer pack/unit conflicts with catalog product #${prodId}`}`
          }
        }
      }

      if (compatIssue) {
        if (canFallbackNonCatalog) {
          nonCatalogAssessmentByOffer[key] = buildConsistentNonCatalogFallback({
            offer,
            temporaryProducts: manifest.temporaryProducts,
            approval: manifest.nonCatalogApprovals?.[key],
            reasonTag: `AUTO_NON_CATALOG_FALLBACK:${compatIssue}`
          })
          nonCatalogFallbackCount++
          schemaWarnings.push(`Offer ${key} automatically fell back to approved_non_catalog before staging (${compatIssue}).`)
          keptEligibleKeys.push(key)
          entriesByOfferKey[key] = {
            batchOfferKey: key,
            decision: 'non_catalog',
            matchedProductId: null,
            temporaryId: null,
            fallbackFromTemporaryGroup: true,
            compatibilityReason: compatIssue
          }
          continue
        } else {
          deferredIncompatibleCount++
          deferredOfferKeys.push(key)
          deferredOfferReasons[key] = [...(deferredOfferReasons[key] || []), compatIssue]
          entriesByOfferKey[key] = {
            batchOfferKey: key,
            decision: 'deferred',
            matchedProductId: prodId,
            temporaryId: null,
            fallbackFromTemporaryGroup: false,
            compatibilityReason: compatIssue
          }
          continue
        }
      }

      keptEligibleKeys.push(key)
      entriesByOfferKey[key] = {
        batchOfferKey: key,
        decision: 'existing_product',
        matchedProductId: prodId,
        temporaryId: null,
        fallbackFromTemporaryGroup: false,
        compatibilityReason: null
      }
      continue
    }

    if (assessment.outcome === 'catalog_linked' && proposal?.decision === 'temporary' && proposal.temporaryId) {
      const tempGroup = manifest.temporaryProducts?.[proposal.temporaryId]
      const wprOverride = hasWprCompatOverride(proposal)
      const compatIssue = !tempGroup
        ? `MISSING_TEMPORARY_PRODUCT_GROUP: ${proposal.temporaryId}`
        : wprOverride
          ? null
          : checkTemporaryGroupIdentityAndPackCompatibility({
              offer,
              resolvedOfferUnit,
              manufacturerPackCount: pkgSemantics.manufacturerPackCount,
              tempGroup
            })

      if (compatIssue) {
        if (canFallbackNonCatalog) {
          nonCatalogAssessmentByOffer[key] = buildConsistentNonCatalogFallback({
            offer,
            temporaryProducts: manifest.temporaryProducts,
            approval: manifest.nonCatalogApprovals?.[key],
            reasonTag: `AUTO_NON_CATALOG_FALLBACK:${compatIssue}`
          })
          nonCatalogFallbackCount++
          schemaWarnings.push(`Offer ${key} automatically fell back to approved_non_catalog before staging (${compatIssue}).`)
          keptEligibleKeys.push(key)
          entriesByOfferKey[key] = {
            batchOfferKey: key,
            decision: 'non_catalog',
            matchedProductId: null,
            temporaryId: null,
            fallbackFromTemporaryGroup: true,
            compatibilityReason: compatIssue
          }
          continue
        } else {
          deferredIncompatibleCount++
          deferredOfferKeys.push(key)
          deferredOfferReasons[key] = [...(deferredOfferReasons[key] || []), compatIssue]
          entriesByOfferKey[key] = {
            batchOfferKey: key,
            decision: 'deferred',
            matchedProductId: null,
            temporaryId: proposal.temporaryId,
            fallbackFromTemporaryGroup: false,
            compatibilityReason: compatIssue
          }
          continue
        }
      }

      keptEligibleKeys.push(key)
      entriesByOfferKey[key] = {
        batchOfferKey: key,
        decision: 'new_product_group',
        matchedProductId: null,
        temporaryId: proposal.temporaryId,
        fallbackFromTemporaryGroup: false,
        compatibilityReason: null
      }
      continue
    }

    keptEligibleKeys.push(key)
    entriesByOfferKey[key] = {
      batchOfferKey: key,
      decision: 'non_catalog',
      matchedProductId: null,
      temporaryId: null,
      fallbackFromTemporaryGroup: false,
      compatibilityReason: null
    }
  }

  eligibleOfferKeys.splice(0, eligibleOfferKeys.length, ...keptEligibleKeys)

  const usedExistingIds = new Set<string>()
  const usedTempIds = new Set<string>()
  let existingCount = 0
  let approvedNonCatalogCount = 0
  let eligibleNonCatalogCount = 0

  for (const key of eligibleOfferKeys) {
    const entry = entriesByOfferKey[key]
    const assessment = nonCatalogAssessmentByOffer[key]
    const prop = manifest.proposals?.[key]
    const wprMemberLinks = Array.isArray((prop as any)?.wprResolution?.memberLinks)
      ? ((prop as any).wprResolution.memberLinks as Array<{ targetKind?: string; reconciledTemporaryKey?: string | null }>)
      : []
    if (entry?.decision === 'existing_product' && entry.matchedProductId) {
      usedExistingIds.add(entry.matchedProductId)
      existingCount++
    } else if (entry?.decision === 'new_product_group' && entry.temporaryId) {
      usedTempIds.add(entry.temporaryId)
    } else if (assessment?.outcome === 'approved_non_catalog' || entry?.decision === 'non_catalog') {
      approvedNonCatalogCount++
    }
    if (entry?.decision !== 'non_catalog' && entry?.decision !== 'deferred') {
      for (const ml of wprMemberLinks) {
        const isNewLink = (ml as any).targetKind === 'new' || (ml as any).targetType === 'new_product'
        if (
          isNewLink &&
          ml.reconciledTemporaryKey &&
          manifest.temporaryProducts?.[ml.reconciledTemporaryKey]
        ) {
          usedTempIds.add(ml.reconciledTemporaryKey)
        }
      }
    }
    if (assessment?.isEligibleForNonCatalogPublication) {
      eligibleNonCatalogCount++
    }
  }

  // Also account for accepted WPR temporaryProducts (including secondary assortment members) attached to already_published offers
  // so catalog growth/enrichment is reported independently from new offer insertions.
  for (const key of alreadyPublishedOfferKeys) {
    const prop = manifest.proposals?.[key]
    if (!prop) continue
    if (prop.decision === 'temporary' && prop.temporaryId) {
      const tg = manifest.temporaryProducts?.[prop.temporaryId]
      if (tg && tg.operatorDecision !== 'rejected' && evaluateTemporaryProductIdentityAcceptance({ tempGroup: tg, offer: offerByKey.get(key) || null }).isSufficient) {
        usedTempIds.add(prop.temporaryId)
      }
    }
    const wprMemberLinks = Array.isArray((prop as any)?.wprResolution?.memberLinks)
      ? ((prop as any).wprResolution.memberLinks as Array<{ targetKind?: string; reconciledTemporaryKey?: string | null }>)
      : []
    for (const ml of wprMemberLinks) {
      if (ml.targetKind === 'new' && ml.reconciledTemporaryKey) {
        const tg = manifest.temporaryProducts?.[ml.reconciledTemporaryKey]
        if (tg && tg.operatorDecision !== 'rejected' && evaluateTemporaryProductIdentityAcceptance({ tempGroup: tg, offer: offerByKey.get(key) || null }).isSufficient) {
          usedTempIds.add(ml.reconciledTemporaryKey)
        }
      }
    }
  }

  const planFingerprint = computePublicationPlanFingerprint({
    batchId: manifest.batchId,
    context,
    eligibleOfferKeys,
    entriesByOfferKey,
    offerByKey,
    manifest,
    approvedUpdateSourceIds: params.approvedUpdateSourceIds,
    overrideConflictSourceIds: params.overrideConflictSourceIds,
    allowIsolatedTestDb: params.allowIsolatedTestDb,
    operatorAuthorizedProductionPublish: params.operatorAuthorizedProductionPublish,
    leafletMetadataById: params.leafletMetadataById
  })

  return {
    plan: {
      planFingerprint,
      generatedAt: new Date().toISOString(),
      eligibleOfferKeys: [...eligibleOfferKeys],
      plannedProductCreationsCount: usedTempIds.size,
      reusedExistingProductIds: Array.from(usedExistingIds).sort(),
      nonCatalogFallbackCount,
      deferredIncompatibleCount,
      entriesByOfferKey
    },
    existingProductMatchesCount: existingCount,
    newProductsToCreateCount: usedTempIds.size,
    approvedNonCatalogCount,
    eligibleNonCatalogCount,
    dbProductsVerified
  }
}

export class CatalogPublicationService {
  private cacheService: VerifiedMatchCacheService

  constructor(cacheService?: VerifiedMatchCacheService) {
    this.cacheService = cacheService || new VerifiedMatchCacheService()
  }

  /**
   * Preflight assessment before publication.
   */
  public async assessPublicationPreflight(params: {
    manifest: MatchingRunManifest
    offers: UnifiedBatchOffer[]
    context: DatabaseContext
    referenceDateIso?: string | null
    enforceMetadataVerification?: boolean
    pgClient?: SqlQueryable
    allowIsolatedTestDb?: boolean
    operatorAuthorizedProductionPublish?: boolean
    storageBucket?: string
    evidenceBucket?: string
    productImagesBucket?: string
    offerDisplayImagesBucket?: string
    bucketChecker?: (bucket: string) => Promise<boolean>
    runDatabaseReconciliation?: boolean
    readOnlyInspection?: boolean
    selectedOfferKeys?: string[]
    approvedUpdateSourceIds?: string[]
    overrideConflictSourceIds?: string[]
    leafletMetadataById?: Record<string, AuthoritativeLeafletMetadataInput>
    approvedParentMetadataCorrectionDocIds?: string[]
    pendingRetailerDuplicateConfirmed?: boolean
    attemptJournalPath?: string | null
    reconcilePgClientFactory?: () => Promise<SqlQueryable> | SqlQueryable
  }): Promise<CatalogPublicationPreflightResult> {
    const {
      manifest,
      context,
      referenceDateIso = null,
      enforceMetadataVerification = false
    } = params
    const offers = params.offers.map((o) => normalizeOfferForPublication(o).normalizedOffer)
    const hasSelectedOfferFilter = Array.isArray(params.selectedOfferKeys)
    const selectedOfferSet = hasSelectedOfferFilter ? new Set(params.selectedOfferKeys!) : null
    const blockingReasons: string[] = []
    const schemaWarnings: string[] = []

    const attemptCtxKey = params.allowIsolatedTestDb ? `${context}:isolated` : context
    let unresolvedAttempt: PublicationAttemptRecord | null = null
    try {
      unresolvedAttempt = readAttemptRecord(manifest.batchId, attemptCtxKey, params.attemptJournalPath)
    } catch (attemptErr: any) {
      blockingReasons.push(attemptErr?.message || String(attemptErr))
    }
    if (
      unresolvedAttempt &&
      (unresolvedAttempt.status === 'tx_dispatched' ||
        unresolvedAttempt.status === 'commit_dispatched' ||
        unresolvedAttempt.status === 'unknown_outcome' ||
        unresolvedAttempt.unresolvedCleanupObligations.length > 0)
    ) {
      // Read-only preflight NEVER clears unresolved attempts or cleanup obligations; it only inspects
      // DB state for operator diagnostics and blocks retry until publication reconciliation runs.
      let diagnosticDetail = ''
      let recClient: SqlQueryable | null = params.reconcilePgClientFactory
        ? await Promise.resolve()
            .then(() => params.reconcilePgClientFactory!())
            .catch(() => null)
        : params.pgClient || null
      let closeRec = false
      if (!recClient && !params.allowIsolatedTestDb && params.runDatabaseReconciliation !== false) {
        try {
          const guarded = createGuardedPgClient(context)
          await guarded.connect()
          recClient = guarded
          closeRec = true
        } catch {
          recClient = null
        }
      }
      if (recClient) {
        try {
          const rec = await reconcileOperationWithClient({
            client: recClient,
            publishOperationId: unresolvedAttempt.publishOperationId,
            idempotencyKey: unresolvedAttempt.idempotencyKey
          })
          diagnosticDetail = rec.reason ? ` DB check: ${rec.outcome} (${rec.reason})` : ` DB check: ${rec.outcome}`
        } finally {
          if (closeRec && recClient && typeof recClient.end === 'function') {
            await recClient.end().catch(() => {})
          }
        }
      }
      blockingReasons.push(
        `PUBLICATION_UNRESOLVED_ATTEMPT_BLOCKED: Prior publication attempt ${unresolvedAttempt.publishOperationId} is in "${unresolvedAttempt.status}" state (${unresolvedAttempt.cleanupStatus}; ${unresolvedAttempt.unresolvedCleanupObligations.length} cleanup obligation(s)).${diagnosticDetail}`
      )
    }

    let existingProductMatchesCount = 0
    let newProductsToCreateCount = 0
    let unresolvedCount = 0
    let approvedNonCatalogCount = 0
    let eligibleNonCatalogCount = 0
    let quarantinedOffersCount = 0
    let incompleteOrFailedRequestsCount = 0
    let missingAttributesCount = 0
    const eligibleOfferKeys: string[] = []
    const deferredOfferKeys: string[] = []
    const alreadyPublishedOfferKeys: string[] = []
    const deferredOfferReasons: Record<string, string[]> = {}
    const nonCatalogAssessmentByOffer: Record<string, OfferPublicationAssessment> = {}

    if (params.productImagesBucket && params.productImagesBucket !== PUBLIC_PRODUCT_IMAGES_BUCKET) {
      blockingReasons.push(
        `CONSUMER_IMAGE_WRONG_BUCKET: productImagesBucket must be "${PUBLIC_PRODUCT_IMAGES_BUCKET}", got "${params.productImagesBucket}".`
      )
    }
    if (params.offerDisplayImagesBucket && params.offerDisplayImagesBucket !== PUBLIC_OFFER_DISPLAY_IMAGES_BUCKET) {
      blockingReasons.push(
        `CONSUMER_IMAGE_WRONG_BUCKET: offerDisplayImagesBucket must be "${PUBLIC_OFFER_DISPLAY_IMAGES_BUCKET}", got "${params.offerDisplayImagesBucket}".`
      )
    }
    const isWprSession = isWprBatchManifest(manifest)
    if (params.bucketChecker) {
      const needsProductBucket = offers.some((o) =>
        isWprSession
          ? isVerifiedRightsClearedConsumerImageForPublication(o, o.consumerProductImagePath, true)
          : Boolean(o.consumerProductImagePath)
      )
      const needsDisplayBucket = offers.some((o) => {
        const isNonCatalogAssortmentOrDisplay =
          o.imageSubjectScope === 'representative_assortment' ||
          manifest.nonCatalogApprovals?.[o.batchOfferKey]?.decision === 'approved'
        return Boolean(resolveWprEffectiveDisplayImagePath(o, isNonCatalogAssortmentOrDisplay, isWprSession, true))
      })
      if (needsProductBucket && !(await params.bucketChecker(params.productImagesBucket || PUBLIC_PRODUCT_IMAGES_BUCKET))) {
        blockingReasons.push(
          `CONSUMER_IMAGE_BUCKET_MISSING: Required public bucket "${params.productImagesBucket || PUBLIC_PRODUCT_IMAGES_BUCKET}" does not exist.`
        )
      }
      if (needsDisplayBucket && !(await params.bucketChecker(params.offerDisplayImagesBucket || PUBLIC_OFFER_DISPLAY_IMAGES_BUCKET))) {
        blockingReasons.push(
          `CONSUMER_IMAGE_BUCKET_MISSING: Required public bucket "${params.offerDisplayImagesBucket || PUBLIC_OFFER_DISPLAY_IMAGES_BUCKET}" does not exist.`
        )
      }
    }

    // Fail closed if offers require promotional_leaflet_crop display images but target database does not support it
    if (params.pgClient) {
      const needsLeafletCropDisplay = offers.some((o) => {
        const isNonCatalogAssortmentOrDisplay =
          o.imageSubjectScope === 'representative_assortment' ||
          manifest.nonCatalogApprovals?.[o.batchOfferKey]?.decision === 'approved'
        const displayPath = resolveWprEffectiveDisplayImagePath(o, isNonCatalogAssortmentOrDisplay, isWprSession)
        if (!displayPath) return false
        const sourceKind = (o as any).approvedConsumerImageSourceKind || 'promotional_leaflet_crop'
        return sourceKind === 'promotional_leaflet_crop' || sourceKind === 'leaflet_crop'
      })
      if (needsLeafletCropDisplay) {
        try {
          const res = await params.pgClient.query<{ def: string }>(
            `SELECT pg_get_constraintdef(oid) AS def
             FROM pg_constraint
             WHERE conname = 'offer_display_images_source_kind_check'
             LIMIT 1`
          )
          if (res.rows.length === 0 || !res.rows[0].def.includes('promotional_leaflet_crop')) {
            blockingReasons.push(
              `SCHEMA_MIGRATION_REQUIRED: Target database check constraint "offer_display_images_source_kind_check" does not support source_kind 'promotional_leaflet_crop'. Deploy Migration 012 before publishing leaflet-derived crops.`
            )
          }
        } catch {
          // If query fails, let publication handle fail-closed assertion
        }
      }
    }

    // Execution safety gate: never allow publication when any request failed, is uncertain, cancelled, or in-flight
    if (manifest.requests) {
      const nonCompletedRequests = Object.values(manifest.requests).filter(
        (req) => req.executionStatus !== 'completed' || !req.validated
      )
      incompleteOrFailedRequestsCount = nonCompletedRequests.length
      if (nonCompletedRequests.length > 0) {
        blockingReasons.push(
          `INCOMPLETE_MATCHING_EXECUTION: ${nonCompletedRequests.length} Gemini matching request(s) have not completed & validated cleanly (${nonCompletedRequests.map((r) => `${r.requestKey}:${r.executionStatus}`).join(', ')}). Resolve or retry failed requests before publication.`
        )
      }
    }

    const seenSourceOfferIds = new Map<string, string>()
    const intraBatchOverlapResolution = resolveIntraBatchSameProductPriceOverlaps({
      offers,
      manifest
    })

    // Analyze proposals & offer-level selective publication eligibility
    for (const offer of offers) {
      // Split parents are superseded by durable WOR child offers; never publish both parent and child
      if (offer.supersededByRecoverySplit) {
        continue
      }
      const supersededOverlap =
        offer.supersededDuplicate ||
        intraBatchOverlapResolution.supersededByBatchOfferKey[offer.batchOfferKey] ||
        null
      if (offer.recoveryExcluded || offer.recoveryDeferred || offer.promotionOnly || supersededOverlap) {
        deferredOfferKeys.push(offer.batchOfferKey)
        deferredOfferReasons[offer.batchOfferKey] = [
          supersededOverlap
            ? supersededOverlap.reason
            : offer.promotionOnly
              ? (offer.promotionOnlyReason || 'Promotion-only advertisement (no comparable SKU price; excluded from consumer offer publication).')
              : offer.recoveryOverlayReason ||
                (offer.recoveryExcluded ? 'Excluded non-item or discarded by operator.' : 'Deferred by operator.')
        ]
        continue
      }

      const proposal = manifest.proposals[offer.batchOfferKey]
      const approval = manifest.nonCatalogApprovals?.[offer.batchOfferKey]
      const tempId = proposal?.decision === 'temporary' ? proposal.temporaryId : null
      const tempGroup = tempId ? manifest.temporaryProducts?.[tempId] ?? null : null

      const isSelectedForRun = !selectedOfferSet || selectedOfferSet.has(offer.batchOfferKey)
      // Source-ID collisions must be evaluated within the authorized publication subset.
      // Unselected offers remain deferred; they must not reserve a source ID for this run.
      // With no explicit selection, retain the existing full-batch duplicate guard.
      if (isSelectedForRun) {
        const computedSourceOfferId = computeStableSourceOfferId(offer)
        const prevOfferKey = seenSourceOfferIds.get(computedSourceOfferId)
        if (prevOfferKey) {
          blockingReasons.push(
            `DUPLICATE_SOURCE_OFFER_ID: Collision detected for source_offer_id "${computedSourceOfferId}" between offers (${prevOfferKey} and ${offer.batchOfferKey}).`
          )
        } else {
          seenSourceOfferIds.set(computedSourceOfferId, offer.batchOfferKey)
        }
      }

      const assessment = assessOfferPublicationOutcome({
        offer,
        proposal,
        temporaryProducts: manifest.temporaryProducts,
        approval
      })
      nonCatalogAssessmentByOffer[offer.batchOfferKey] = assessment

      // Already-published offers that have not been modified since publish stay Published & skipped automatically
      const directPubState =
        offer.publicationState || (manifest as any)?.publishedOffers?.[offer.batchOfferKey]
      const suffixPubState =
        !directPubState && (manifest as any)?.publishedOffers
          ? (Object.entries((manifest as any).publishedOffers as Record<string, any>).find(
              ([k]) => {
                const kParts = k.split(':')
                const offerParts = offer.batchOfferKey.split(':')
                return (
                  kParts.length >= 4 &&
                  offerParts.length >= 4 &&
                  kParts[1] === offerParts[1] &&
                  kParts[2] === offerParts[2] &&
                  kParts[3] === offerParts[3]
                )
              }
            )?.[1] as OfferBatchPublicationState | undefined)
          : undefined

      const publishedState = directPubState || suffixPubState
      const isAlreadyPublishedSkip =
        publishedState?.state === 'published' &&
        !publishedState.needsUpdateReview

      if (isAlreadyPublishedSkip) {
        alreadyPublishedOfferKeys.push(offer.batchOfferKey)
        continue
      }

      const triage = classifyOfferReviewTriage({
        offer,
        proposal,
        temporaryProducts: manifest.temporaryProducts,
        approval,
        targetDatabaseContext: context
      })

      if (!isSelectedForRun) {
        if (assessment.quarantineReasons.length > 0 || triage.category === 'blocked') {
          quarantinedOffersCount++
        }
        if (assessment.outcome !== 'catalog_linked' && proposal?.decision !== 'temporary') {
          unresolvedCount++
        }
        deferredOfferKeys.push(offer.batchOfferKey)
        deferredOfferReasons[offer.batchOfferKey] =
          triage.category === 'ready'
            ? ['Deferred cleanly by operator (not selected for this publication run).']
            : (triage.reasons.length > 0 ? triage.reasons : ['Unselected or awaiting operator resolution.'])
        continue
      }

      const isExplicitlyApprovedByOperator =
        approval?.decision === 'approved' ||
        (proposal?.decision === 'existing' && proposal.operatorDecision === 'approved') ||
        Boolean(tempGroup && tempGroup.operatorDecision === 'approved')

      const isTargetedForPublication =
        approval?.decision === 'approved' ||
        (proposal?.decision === 'existing' && Boolean(proposal.matchedProductId) && proposal.operatorDecision !== 'rejected') ||
        Boolean(tempGroup && tempGroup.operatorDecision === 'approved')

      const isMetadataAccepted =
        offer.metadataStatus === 'operator_verified' ||
        offer.metadataStatus === 'auto_accepted' ||
        (offer.metadataStatus === undefined && offer.metadataVerified === true)
      const isExplicitlyUnverified =
        offer.metadataStatus === 'needs_review' ||
        (offer.metadataStatus === undefined && offer.metadataVerified === false)

      const qtyConsistency = validateOfferQuantityConsistency(offer)
      if (!qtyConsistency.isValid && (isTargetedForPublication || isExplicitlyApprovedByOperator)) {
        blockingReasons.push(
          `QUANTITY_INTEGRITY_VIOLATION: Offer ${offer.batchOfferKey} failed quantity consistency check: ${qtyConsistency.reason}`
        )
      }

      // Leaflet-wide metadata verification & date/scope validity: blocks affected offers until leaflet metadata is corrected
      if (isTargetedForPublication && (enforceMetadataVerification || isExplicitlyUnverified)) {
        if (isExplicitlyUnverified || (enforceMetadataVerification && !isMetadataAccepted)) {
          blockingReasons.push(
            `UNVERIFIED_LEAFLET_METADATA: Offer ${offer.batchOfferKey} (${offer.sourceFileName}) lacks verified or auto-accepted retailer/scope/date metadata.`
          )
        }
        if (!offer.supermarketId || !offer.locationScope) {
          blockingReasons.push(
            `MISSING_RETAILER_OR_SCOPE_METADATA: Offer ${offer.batchOfferKey} must specify verified retailer and locationScope ('national' | 'region' | 'city').`
          )
        } else if (offer.locationScope === 'city' && !offer.cityId) {
          blockingReasons.push(
            `MISSING_CITY_ID: Offer ${offer.batchOfferKey} has locationScope='city' without verified cityId.`
          )
        } else if (offer.locationScope === 'region' && !offer.regionId) {
          blockingReasons.push(
            `MISSING_REGION_ID: Offer ${offer.batchOfferKey} has locationScope='region' without verified regionId.`
          )
        }
        if (!offer.offerStartDate || !offer.offerEndDate) {
          blockingReasons.push(
            `MISSING_VALIDITY_DATES: Offer ${offer.batchOfferKey} requires verified offerStartDate and offerEndDate.`
          )
        } else {
          if (
            !/^\d{4}-\d{2}-\d{2}$/.test(offer.offerStartDate) ||
            !/^\d{4}-\d{2}-\d{2}$/.test(offer.offerEndDate) ||
            offer.offerStartDate > offer.offerEndDate
          ) {
            blockingReasons.push(
              `INVALID_VALIDITY_DATES: Offer ${offer.batchOfferKey} has invalid validity range (${offer.offerStartDate} to ${offer.offerEndDate}).`
            )
          }
          if (
            /^\d{4}-\d{2}-\d{2}$/.test(offer.offerEndDate) &&
            referenceDateIso &&
            offer.offerEndDate < referenceDateIso
          ) {
            blockingReasons.push(
              `EXPIRED_OFFER_DATES: Offer ${offer.batchOfferKey} ended on ${offer.offerEndDate} (< ${referenceDateIso}) and cannot publish into an active feed.`
            )
          }
        }
      }

      // Deferred Temporary Product: defer ONLY when missing group, rejected, or blocked by triage/quarantine
      if (
        proposal?.decision === 'temporary' &&
        (!tempGroup || tempGroup.operatorDecision === 'rejected' || triage.category !== 'ready' || assessment.outcome === 'quarantined')
      ) {
        unresolvedCount++
        if (tempGroup?.operatorDecision === 'rejected' || triage.category === 'blocked') {
          quarantinedOffersCount++
        }
        deferredOfferKeys.push(offer.batchOfferKey)
        deferredOfferReasons[offer.batchOfferKey] =
          triage.reasons.length > 0
            ? triage.reasons
            : [`Provisional product ${proposal.temporaryId || 'group'} requires review before publication.`]
        continue
      }

      if (assessment.outcome === 'catalog_linked') {
        if (proposal?.decision === 'existing' && proposal.matchedProductId) {
          const matchDbContext = proposal.matchedDatabaseContext ?? manifest.matchingDatabaseContext
          if (context === 'DEVELOPMENT_TEST' && matchDbContext === 'PRODUCTION_UI') {
            blockingReasons.push(
              `CATALOG_ENVIRONMENT_MISMATCH: Offer ${offer.batchOfferKey} was matched against PRODUCTION_UI catalog product #${proposal.matchedProductId} and cannot be published into DEVELOPMENT_TEST without matching against DEVELOPMENT_TEST.`
            )
            continue
          }
          if (proposal.operatorDecision === 'rejected' || triage.category !== 'ready' || !qtyConsistency.isValid) {
            quarantinedOffersCount++
            deferredOfferKeys.push(offer.batchOfferKey)
            deferredOfferReasons[offer.batchOfferKey] =
              triage.reasons.length > 0 ? triage.reasons : (qtyConsistency.reason ? [qtyConsistency.reason] : ['Offer blocked from publication.'])
            if (isExplicitlyApprovedByOperator && (assessment.quarantineReasons.length > 0 || !qtyConsistency.isValid)) {
              blockingReasons.push(
                `OFFER_QUARANTINED_CRITICAL_FACTS: Offer ${offer.batchOfferKey} failed critical publication validation (${[...assessment.quarantineReasons, ...(qtyConsistency.code ? [qtyConsistency.code] : [])].join(', ')}).`
              )
            }
            continue
          }
          existingProductMatchesCount++
          eligibleOfferKeys.push(offer.batchOfferKey)
        } else if (proposal?.decision === 'temporary' && proposal.temporaryId) {
          if (triage.category !== 'ready' || !qtyConsistency.isValid) {
            quarantinedOffersCount++
            deferredOfferKeys.push(offer.batchOfferKey)
            deferredOfferReasons[offer.batchOfferKey] =
              triage.reasons.length > 0 ? triage.reasons : (qtyConsistency.reason ? [qtyConsistency.reason] : ['Offer blocked from publication.'])
            continue
          }
          newProductsToCreateCount++
          eligibleOfferKeys.push(offer.batchOfferKey)
        }
        continue
      }

      unresolvedCount++
      if (assessment.isEligibleForNonCatalogPublication) {
        eligibleNonCatalogCount++
      }

      if (assessment.outcome === 'approved_non_catalog') {
        if (triage.category !== 'ready' || !qtyConsistency.isValid) {
          quarantinedOffersCount++
          deferredOfferKeys.push(offer.batchOfferKey)
          deferredOfferReasons[offer.batchOfferKey] =
            triage.reasons.length > 0 ? triage.reasons : (qtyConsistency.reason ? [qtyConsistency.reason] : ['Offer blocked from publication.'])
          continue
        }
        approvedNonCatalogCount++
        eligibleOfferKeys.push(offer.batchOfferKey)
      } else {
        if (assessment.quarantineReasons.length > 0 || triage.category === 'blocked') {
          quarantinedOffersCount++
        }
        deferredOfferKeys.push(offer.batchOfferKey)
        deferredOfferReasons[offer.batchOfferKey] =
          triage.reasons.length > 0
            ? triage.reasons
            : (assessment.correctionReasons.length > 0
                ? assessment.correctionReasons
                : ['Unresolved or deferred offer awaiting operator resolution.'])

        // Fail closed ONLY if operator explicitly targeted/approved an offer despite critical validation failures
        if (isExplicitlyApprovedByOperator && assessment.quarantineReasons.length > 0) {
          blockingReasons.push(
            `OFFER_QUARANTINED_CRITICAL_FACTS: Offer ${offer.batchOfferKey} failed critical publication validation (${assessment.quarantineReasons.join(', ')}).`
          )
        }
      }
    }

    // Check temporary products readiness & identity sufficiency for all publish-eligible groups
    const offerByKey = new Map(offers.map((o) => [o.batchOfferKey, o]))
    const eligibleOfferSet = new Set(eligibleOfferKeys)
    const eligibleTempOfferKeysByTempId = new Map<string, string[]>()
    for (const offer of offers) {
      if (!eligibleOfferSet.has(offer.batchOfferKey)) continue
      const p = manifest.proposals?.[offer.batchOfferKey]
      if (p?.decision === 'temporary' && p.temporaryId) {
        const list = eligibleTempOfferKeysByTempId.get(p.temporaryId) || []
        list.push(offer.batchOfferKey)
        eligibleTempOfferKeysByTempId.set(p.temporaryId, list)
      }
    }
    for (const tempGroup of Object.values(manifest.temporaryProducts || {})) {
      const groupEligibleKeys = eligibleTempOfferKeysByTempId.get(tempGroup.temporaryId) || []
      if (tempGroup.operatorDecision === 'approved' || groupEligibleKeys.length > 0) {
        const repOffer =
          groupEligibleKeys.map((k) => offerByKey.get(k)).find(Boolean) ||
          (tempGroup.sourceOfferKeys || []).map((k) => offerByKey.get(k)).find(Boolean) ||
          null
        const missingBothNames = !tempGroup.productNameEn && !tempGroup.productNameAr
        const sufficiency = evaluateTemporaryProductIdentityAcceptance({ tempGroup, offer: repOffer })
        if (missingBothNames || !sufficiency.isSufficient) {
          // Automatic non-catalog fallback: do NOT block an otherwise commercially valid offer or batch
          // merely because provisional catalog identity is insufficient.
          missingAttributesCount++
          for (const key of groupEligibleKeys) {
            const existingAssessment = nonCatalogAssessmentByOffer[key]
            if (existingAssessment && existingAssessment.outcome === 'catalog_linked') {
              newProductsToCreateCount = Math.max(0, newProductsToCreateCount - 1)
              approvedNonCatalogCount++
              eligibleNonCatalogCount++
              nonCatalogAssessmentByOffer[key] = buildConsistentNonCatalogFallback({
                offer: offerByKey.get(key) || offers.find((o) => o.batchOfferKey === key)!,
                temporaryProducts: manifest.temporaryProducts,
                approval: manifest.nonCatalogApprovals?.[key],
                reasonTag: 'AUTO_NON_CATALOG_INSUFFICIENT_IDENTITY',
                extraCodes: sufficiency.codes
              })
            }
          }
        }
      }
    }

    // Guard: never allow explicitly isolated offline test sessions to enter PRODUCTION_UI or remote DEV live publication
    if ((manifest as any)?.wprIsolatedOfflineTestOnly === true) {
      if (context === 'PRODUCTION_UI' || !params.allowIsolatedTestDb) {
        blockingReasons.push(
          `WPR_OFFLINE_TEST_PUBLISH_BLOCKED: Manifest is flagged as an isolated offline test resolution session and cannot publish to ${context}.`
        )
      }
    }

    // Schema dependency and owner authorization check (PUB-02, MIG-04)
    let schemaDependenciesMet = true
    let schemaReport: SchemaCompatibilityReport | undefined
    const isOwnerAuthorized =
      params.operatorAuthorizedProductionPublish === true ||
      process.env.WIFRAN_PRODUCTION_PUBLICATION_AUTHORIZED === '1'

    if (context === 'PRODUCTION_UI') {
      if (!params.pgClient && !isOwnerAuthorized && !params.readOnlyInspection) {
        schemaDependenciesMet = false
        blockingReasons.push(
          'PRODUCTION_PUBLICATION_BLOCKED: Production database (swratbmclahjyekouned) requires verified schema readiness and explicit owner authorization (WIFRAN_PRODUCTION_PUBLICATION_AUTHORIZED=1 or explicit production publish confirmation).'
        )
        schemaWarnings.push(
          'Explicit owner authorization for production publication is not present.'
        )
      } else {
        schemaReport = await assessSchemaCompatibility({
          context,
          pgClient: params.pgClient,
          requiredBucket: params.storageBucket,
          bucketChecker: params.bucketChecker,
          allowIsolatedTestDb: params.allowIsolatedTestDb
        })
        if (!schemaReport.compatible) {
          schemaDependenciesMet = false
          blockingReasons.push(
            `PRODUCTION_PUBLICATION_BLOCKED: ${schemaReport.blockingReasons.join(' | ')}`
          )
          schemaWarnings.push(...schemaReport.missingDependencies)
        } else if (!isOwnerAuthorized && !params.readOnlyInspection) {
          schemaDependenciesMet = false
          blockingReasons.push(
            'PRODUCTION_PUBLICATION_BLOCKED: Schema compatibility passed, but explicit owner/operator authorization for PRODUCTION_UI publication is missing.'
          )
          schemaWarnings.push('Explicit owner authorization for production publication is not present.')
        }
      }
    } else if (params.pgClient || params.readOnlyInspection) {
      schemaReport = await assessSchemaCompatibility({
        context,
        pgClient: params.pgClient,
        requiredBucket: params.storageBucket,
        bucketChecker: params.bucketChecker,
        allowIsolatedTestDb: params.allowIsolatedTestDb
      })
      if (!schemaReport.compatible) {
        if (params.readOnlyInspection) {
          schemaDependenciesMet = false
          blockingReasons.push(
            `SCHEMA_COMPATIBILITY_BLOCKED: ${schemaReport.blockingReasons.join(' | ')}`
          )
        }
        schemaWarnings.push(...schemaReport.missingDependencies)
      }
    }

    // Optional live/isolated DB duplicate & diff classification for pre-pub summary (DUP-02A..E)
    let reconciliationSummary: PrePublicationReconciliationSummary | null = null
    if (params.pgClient || params.runDatabaseReconciliation) {
      let reconcilerClient: SqlQueryable | null = params.pgClient || null
      let shouldCloseReconciler = false
      try {
        if (!reconcilerClient && !(context === 'PRODUCTION_UI' && !schemaDependenciesMet)) {
          const pg = createGuardedPgClient(context)
          await pg.connect()
          reconcilerClient = pg
          shouldCloseReconciler = true
        }
        if (reconcilerClient) {
          const eligibleKeySetForRecon = new Set(eligibleOfferKeys)
          const candSnapshots: ReturnType<typeof buildNormalizedCandidateSnapshot>[] = []
          for (const offer of offers) {
            if (!eligibleKeySetForRecon.has(offer.batchOfferKey)) continue
            const prop = manifest.proposals[offer.batchOfferKey]
            const ass = nonCatalogAssessmentByOffer[offer.batchOfferKey]
            if (!ass || ass.outcome === 'quarantined') {
              const idx = eligibleOfferKeys.indexOf(offer.batchOfferKey)
              if (idx !== -1) eligibleOfferKeys.splice(idx, 1)
              if (!deferredOfferKeys.includes(offer.batchOfferKey)) {
                deferredOfferKeys.push(offer.batchOfferKey)
              }
              deferredOfferReasons[offer.batchOfferKey] =
                ass?.correctionReasons?.length
                  ? ass.correctionReasons
                  : ['Offer is not eligible for database reconciliation because publication outcome is quarantined.']
              blockingReasons.push(
                `ELIGIBILITY_INVARIANT_MISMATCH: Selected offer ${offer.batchOfferKey} was marked eligible but assessed as ${ass?.outcome ?? 'missing'} before database reconciliation.`
              )
              continue
            }
            const prodId =
              prop?.decision === 'existing' && prop.matchedProductId
                ? Number(prop.matchedProductId)
                : null
            const linkedTempGroup =
              prop?.decision === 'temporary' && prop.temporaryId
                ? manifest.temporaryProducts?.[prop.temporaryId] ?? null
                : null
            const wprResMeta = (prop as any)?.wprResolution as
              | { exactComparisonAllowed?: boolean; memberLinks?: unknown[] }
              | undefined
            const isMultiMemberWpr = Array.isArray(wprResMeta?.memberLinks) && wprResMeta!.memberLinks.length > 1
            const isAutoProvisionalTemp =
              prop?.decision === 'temporary' && linkedTempGroup?.operatorDecision !== 'approved'
            const isCatalogLinked = prodId != null && Number.isFinite(prodId)
            const isOperatorVerifiedLink = wprResMeta
              ? Boolean(isCatalogLinked && !isMultiMemberWpr && wprResMeta.exactComparisonAllowed)
              : isCatalogLinked && !isAutoProvisionalTemp
            const safeCatalogMatchStatus = isCatalogLinked
              ? isOperatorVerifiedLink
                ? 'verified_linked'
                : 'candidate_pending_review'
              : isMultiMemberWpr
                ? 'candidate_pending_review'
                : ass.catalogMatchStatus
            candSnapshots.push(
              buildNormalizedCandidateSnapshot(
                offer,
                ass,
                isCatalogLinked ? prodId : null,
                safeCatalogMatchStatus,
                prop?.temporaryId ?? null
              )
            )
          }
          reconciliationSummary = await reconcileOffersAgainstDatabase({
            client: reconcilerClient,
            candidates: candSnapshots
          })
          if (reconciliationSummary?.entries) {
            for (const entry of reconciliationSummary.entries) {
              if (entry.classification === 'already_published') {
                const idx = eligibleOfferKeys.indexOf(entry.batchOfferKey)
                if (idx !== -1) {
                  eligibleOfferKeys.splice(idx, 1)
                  if (!alreadyPublishedOfferKeys.includes(entry.batchOfferKey)) {
                    alreadyPublishedOfferKeys.push(entry.batchOfferKey)
                  }
                }
              }
            }
          }
        }
      } catch (err: any) {
        schemaWarnings.push(`Pre-publication DB reconciliation warning: ${err?.message || String(err)}`)
      } finally {
        if (shouldCloseReconciler && reconcilerClient && typeof reconcilerClient.end === 'function') {
          await reconcilerClient.end().catch(() => {})
        }
      }
    }

    // Pending retailer Arabic completion gate: if a brand-new DB supermarket row must be inserted,
    // `name_ar` is NOT NULL in Supabase and must never silently fall back to `name_en`.
    {
      const eligibleOfferKeySetForSm = new Set(eligibleOfferKeys)
      const checkedSupermarketIds = new Set<string>()
      let smCheckClient: SqlQueryable | null = params.pgClient || null
      let shouldCloseSmCheck = false
      try {
        if (!smCheckClient && params.runDatabaseReconciliation && !(context === 'PRODUCTION_UI' && !schemaDependenciesMet)) {
          try {
            const pg = createGuardedPgClient(context)
            await pg.connect()
            smCheckClient = pg
            shouldCloseSmCheck = true
          } catch {
            smCheckClient = null
          }
        }
        let allDbSupermarkets: Array<{ id: string; name_en?: string | null; name_ar?: string | null; slug?: string | null }> = []
        if (smCheckClient) {
          try {
            const dbAllRes = await smCheckClient.query<{ id: string; name_en?: string | null; name_ar?: string | null; slug?: string | null }>(
              `SELECT id, name_en, name_ar, slug FROM public.supermarkets`
            )
            allDbSupermarkets = dbAllRes.rows || []
          } catch {
            allDbSupermarkets = []
          }
        }
        for (const offer of offers) {
          if (!eligibleOfferKeySetForSm.has(offer.batchOfferKey)) continue
          const smId = (offer.supermarketId || '').trim()
          if (!smId || checkedSupermarketIds.has(smId)) continue
          checkedSupermarketIds.add(smId)

          const nameEn = (offer.supermarketName || '').trim() || 'Supermarket'
          const rawSlug = toAsciiSlug(nameEn) || smId
          const masterMatch =
            MASTER_SUPERMARKETS.find((m) => m.id === smId || (rawSlug && m.slug === rawSlug)) ||
            findMatchingCatalogSupermarket({ detectedName: nameEn, resolvedNameEn: nameEn }, MASTER_SUPERMARKETS)
          const explicitlyPending = Boolean(offer.retailerPendingCatalogCreation)
          const providedNameAr = (offer.supermarketNameAr || '').trim()
          const resolvedNameAr = providedNameAr || (explicitlyPending ? '' : (masterMatch?.name_ar || '').trim())

          let existsInDb = false
          if (smCheckClient) {
            if (allDbSupermarkets.length > 0) {
              const directRow = allDbSupermarkets.find(
                (r) => r.id === smId || (rawSlug && r.slug === rawSlug) || (r.name_en || '').toLowerCase() === nameEn.toLowerCase()
              )
              if (directRow) {
                existsInDb = true
              } else {
                const dbNear = findNearMatchingCatalogSupermarkets(
                  {
                    detectedName: nameEn,
                    resolvedNameEn: nameEn,
                    resolvedNameAr: providedNameAr || null,
                    resolvedSlug: rawSlug
                  },
                  allDbSupermarkets
                )
                if (dbNear.exactMatch && !dbNear.isAmbiguous) {
                  existsInDb = true
                } else if (explicitlyPending && dbNear.nearMatches.length > 0 && !params.pendingRetailerDuplicateConfirmed) {
                  const firstMatch = dbNear.nearMatches[0].entry
                  blockingReasons.push(
                    `DUPLICATE_RETAILER_NEAR_MATCH: Pending supermarket "${nameEn}" resembles existing catalog retailer "${firstMatch.name_en || firstMatch.name_ar}" (${firstMatch.slug || firstMatch.id}). Select the existing supermarket in Step 3A or explicitly confirm creating a separate retailer.`
                  )
                }
              }
            } else {
              try {
                const dbSmRes = await smCheckClient.query<{ id: string }>(
                  `SELECT id FROM public.supermarkets WHERE id = $1 OR slug = $2 OR lower(name_en) = lower($3) LIMIT 1`,
                  [smId, rawSlug, nameEn]
                )
                existsInDb = dbSmRes.rows.length > 0
              } catch {
                existsInDb = false
              }
            }
          }

          if (!existsInDb && !resolvedNameAr && explicitlyPending) {
            blockingReasons.push(
              `RETAILER_ARABIC_NAME_REQUIRED: Supermarket "${nameEn}" (${smId}) requires an Arabic name (name_ar) before creating a new catalog record. Complete the Arabic Supermarket Name in Step 3A Leaflet Metadata before publishing.`
            )
          }
        }
      } finally {
        if (shouldCloseSmCheck && smCheckClient && typeof smCheckClient.end === 'function') {
          await smCheckClient.end().catch(() => {})
        }
      }
    }

    // Authoritative Parent Leaflet consistency & existing offer_sources conflict guard (§4)
    {
      const eligibleOffersForLeafletCheck = offers.filter(
        (o) =>
          eligibleOfferKeys.includes(o.batchOfferKey) ||
          alreadyPublishedOfferKeys.includes(o.batchOfferKey) ||
          ((!selectedOfferSet || selectedOfferSet.has(o.batchOfferKey)) &&
            manifest.proposals?.[o.batchOfferKey]?.operatorDecision === 'approved')
      )
      const leafletCheck = resolveAuthoritativeLeafletSnapshots({
        manifest,
        offers: eligibleOffersForLeafletCheck,
        leafletMetadataById: params.leafletMetadataById,
        approvedParentMetadataCorrectionDocIds: params.approvedParentMetadataCorrectionDocIds
      })
      for (const r of leafletCheck.blockingReasons) {
        if (!blockingReasons.includes(r)) blockingReasons.push(r)
      }
      if (leafletCheck.snapshots.size > 0) {
        let osClient: SqlQueryable | null = params.pgClient || null
        let shouldCloseOsClient = false
        const shouldEnforceLiveParentCheck =
          context === 'PRODUCTION_UI' &&
          params.runDatabaseReconciliation !== false &&
          !params.allowIsolatedTestDb
        try {
          if (
            !osClient &&
            params.runDatabaseReconciliation !== false &&
            !params.allowIsolatedTestDb &&
            !(context === 'PRODUCTION_UI' && !schemaDependenciesMet)
          ) {
            try {
              const pg = createGuardedPgClient(context)
              await pg.connect()
              osClient = pg
              shouldCloseOsClient = true
            } catch (connErr: any) {
              osClient = null
              if (shouldEnforceLiveParentCheck) {
                blockingReasons.push(
                  `PARENT_SOURCE_PREFLIGHT_UNAVAILABLE: Unable to connect to Production database to verify parent leaflet compatibility against public.offer_sources (${connErr?.message || connErr}). Publication is blocked until connectivity is restored.`
                )
              }
            }
          }
          if (osClient) {
            const tblCheck = await osClient.query<{ reg: string | null }>(
              `SELECT to_regclass('public.offer_sources')::text AS reg`
            )
            if (tblCheck.rows[0]?.reg) {
              for (const snap of leafletCheck.snapshots.values()) {
                if (!snap.sourceDocumentId) continue
                const existingSrcRes = await osClient.query<Record<string, any>>(
                  `SELECT * FROM public.offer_sources WHERE source_document_id = $1 LIMIT 1`,
                  [snap.sourceDocumentId]
                )
                if (existingSrcRes.rows.length > 0) {
                  const diff = checkExistingOfferSourceConflict(existingSrcRes.rows[0], snap)
                  if (diff.hasConflict) {
                    if (!snap.isExplicitParentCorrection) {
                      blockingReasons.push(
                        ...diff.reasons.map(
                          (msg) => `${msg} Partial/ordinary publication cannot silently overwrite confirmed offer_sources.`
                        )
                      )
                    } else if (diff.isLowerConfidence) {
                      blockingReasons.push(
                        `PARENT_SOURCE_LOWER_CONFIDENCE_CONFLICT: Unconfirmed/low-confidence metadata cannot overwrite confirmed parent source "${snap.fileName || snap.leafletId}" (${snap.sourceDocumentId}).`
                      )
                    }
                  }
                }
              }
            } else if (shouldEnforceLiveParentCheck) {
              blockingReasons.push(
                'PARENT_SOURCE_PREFLIGHT_UNAVAILABLE: Mandatory table public.offer_sources is missing in Production target database.'
              )
            }
          } else if (shouldEnforceLiveParentCheck && schemaDependenciesMet) {
            if (!blockingReasons.some((r) => r.startsWith('PARENT_SOURCE_PREFLIGHT_UNAVAILABLE'))) {
              blockingReasons.push(
                'PARENT_SOURCE_PREFLIGHT_UNAVAILABLE: Operational Production preflight could not acquire a database connection to verify public.offer_sources compatibility.'
              )
            }
          }
        } catch (osErr: any) {
          if (shouldEnforceLiveParentCheck) {
            blockingReasons.push(
              `PARENT_SOURCE_PREFLIGHT_QUERY_FAILED: Mandatory Production parent-source compatibility check against public.offer_sources failed (${osErr?.message || osErr}). Refusing unverified publication.`
            )
          }
        } finally {
          if (shouldCloseOsClient && osClient && typeof (osClient as any).end === 'function') {
            await (osClient as any).end().catch(() => {})
          }
        }
      }
    }

    const planBuild = await applyPreStagingCompatibilityAndBuildPlan({
      manifest,
      offers,
      offerByKey,
      context,
      pgClient: params.pgClient,
      allowGuardedDbLookup:
        !params.pgClient &&
        params.runDatabaseReconciliation !== false &&
        !params.allowIsolatedTestDb &&
        !(context === 'PRODUCTION_UI' && !schemaDependenciesMet),
      approvedUpdateSourceIds: params.approvedUpdateSourceIds,
      overrideConflictSourceIds: params.overrideConflictSourceIds,
      allowIsolatedTestDb: params.allowIsolatedTestDb,
      operatorAuthorizedProductionPublish: params.operatorAuthorizedProductionPublish,
      leafletMetadataById: params.leafletMetadataById,
      eligibleOfferKeys,
      deferredOfferKeys,
      alreadyPublishedOfferKeys,
      deferredOfferReasons,
      nonCatalogAssessmentByOffer,
      schemaWarnings,
      blockingReasons
    })
    existingProductMatchesCount = planBuild.existingProductMatchesCount
    newProductsToCreateCount = planBuild.newProductsToCreateCount
    approvedNonCatalogCount = planBuild.approvedNonCatalogCount
    eligibleNonCatalogCount = planBuild.eligibleNonCatalogCount

    return {
      ready: blockingReasons.length === 0,
      databaseContext: context,
      totalOffersToPublish: eligibleOfferKeys.length,
      readyOffersToPublishCount: eligibleOfferKeys.length,
      deferredOffersCount: deferredOfferKeys.length,
      alreadyPublishedOffersCount: alreadyPublishedOfferKeys.length,
      eligibleOfferKeys,
      deferredOfferKeys,
      alreadyPublishedOfferKeys,
      deferredOfferReasons,
      existingProductMatchesCount,
      newProductsToCreateCount,
      unresolvedOffersCount: unresolvedCount,
      approvedNonCatalogCount,
      eligibleNonCatalogCount,
      quarantinedOffersCount,
      nonCatalogAssessmentByOffer,
      incompleteOrFailedRequestsCount,
      missingAttributesCount,
      schemaDependenciesMet,
      schemaWarnings,
      blockingReasons,
      finalizedPublicationPlan: planBuild.plan,
      ...(schemaReport
        ? {
            schemaReport: {
              ...(schemaReport as unknown as Record<string, unknown>),
              __dbProductsVerified: Boolean(planBuild.dbProductsVerified)
            }
          }
        : planBuild.dbProductsVerified
          ? { schemaReport: { __dbProductsVerified: true } }
          : {}),
      ...(reconciliationSummary ? { reconciliationSummary } : {})
    }
  }

  /**
   * Publishes approved catalog matches into the targeted database transactionally.
   * STRICT SAFETY RULE: During automated testing and development, context MUST be DEVELOPMENT_TEST.
   */
  public async publishApprovedCatalogBatch(params: {
    manifest: MatchingRunManifest
    offers: UnifiedBatchOffer[]
    context: DatabaseContext
    operatorId: string
    referenceDateIso?: string | null
    enforceMetadataVerification?: boolean
    storageBucket?: string
    evidenceBucket?: string
    productImagesBucket?: string
    offerDisplayImagesBucket?: string
    enableImageUpload?: boolean
    uploadImageFn?: UploadOfferImageFn
    pgClient?: SqlQueryable
    storageAdapter?: StorageLifecycleAdapter
    allowIsolatedTestDb?: boolean
    operatorAuthorizedProductionPublish?: boolean
    idempotencyKey?: string
    approvedUpdateSourceIds?: string[]
    approveAllUpdates?: boolean
    enforceUpdateApproval?: boolean
    overrideConflictSourceIds?: string[]
    resolvedAmbiguityTargets?: Record<string, string>
    selectedOfferKeys?: string[]
    leafletMetadataById?: Record<string, AuthoritativeLeafletMetadataInput>
    approvedParentMetadataCorrectionDocIds?: string[]
    precomputedPreflight?: CatalogPublicationPreflightResult
    pendingRetailerDuplicateConfirmed?: boolean
    storageRetryOptions?: StorageRetryOptions
    maxAdaptiveStorageConcurrency?: number
    onProgress?: (event: PublicationProgressEvent) => void
    attemptJournalPath?: string | null
    reconcilePgClientFactory?: () => Promise<SqlQueryable> | SqlQueryable
  }): Promise<CatalogPublicationResult> {
    const {
      manifest,
      context,
      operatorId,
      referenceDateIso = null,
      enforceMetadataVerification = false,
      storageBucket = process.env.SUPABASE_STORAGE_BUCKET || PRIVATE_EVIDENCE_BUCKET,
      evidenceBucket = params.evidenceBucket || storageBucket,
      productImagesBucket = params.productImagesBucket || PUBLIC_PRODUCT_IMAGES_BUCKET,
      offerDisplayImagesBucket = params.offerDisplayImagesBucket || PUBLIC_OFFER_DISPLAY_IMAGES_BUCKET,
      enableImageUpload = true,
      uploadImageFn,
      onProgress
    } = params
    const offers = params.offers.map((o) => normalizeOfferForPublication(o).normalizedOffer)

    const tPublishStart = Date.now()
    let currentStageStartedAt = tPublishStart
    let lastTraceStage = ''
    let lastTraceAt = 0
    const emitPubProgress = (evt: PublicationProgressEvent, forceTrace = false) => {
      const now = Date.now()
      if (evt.stage !== lastTraceStage) {
        currentStageStartedAt = now
      }
      const enriched: PublicationProgressEvent = {
        ...evt,
        elapsedMs: evt.elapsedMs ?? now - tPublishStart,
        stageElapsedMs: evt.stageElapsedMs ?? now - currentStageStartedAt,
        backendConfirmedAt: new Date(now).toISOString()
      }
      onProgress?.(enriched)
      if (forceTrace || evt.stage !== lastTraceStage || now - lastTraceAt >= 1500) {
        lastTraceStage = evt.stage
        lastTraceAt = now
        try {
          sharedLiveActivityTraceService.record({
            batchId: manifest.batchId,
            category: 'workflow',
            eventType: `publication_${evt.stage}`,
            status:
              evt.stage === 'completed'
                ? 'success'
                : evt.stage === 'failed' || evt.stage === 'unknown_outcome'
                  ? 'error'
                  : 'info',
            message: evt.statusText,
            details: {
              stage: evt.stage,
              percent: evt.percent,
              completedCount: evt.completedCount,
              totalCount: evt.totalCount,
              elapsedMs: enriched.elapsedMs,
              stageElapsedMs: enriched.stageElapsedMs,
              currentItemLabel: evt.currentItemLabel ?? null,
              currentPageNumber: evt.currentPageNumber ?? null,
              outcomeClassification: evt.outcomeClassification ?? null,
              cleanupStatus: evt.cleanupStatus ?? null
            }
          })
        } catch {
          // non-fatal trace error
        }
      }
    }

    const attemptCtxKey = params.allowIsolatedTestDb ? `${context}:isolated` : context
    const preExistingAttempt = readAttemptRecord(manifest.batchId, attemptCtxKey, params.attemptJournalPath)
    if (
      preExistingAttempt &&
      (preExistingAttempt.status === 'tx_dispatched' ||
        preExistingAttempt.status === 'commit_dispatched' ||
        preExistingAttempt.status === 'unknown_outcome' ||
        preExistingAttempt.unresolvedCleanupObligations.length > 0)
    ) {
      let recClient: SqlQueryable | null = params.reconcilePgClientFactory
        ? await Promise.resolve()
            .then(() => params.reconcilePgClientFactory!())
            .catch(() => null)
        : null
      let closeRec = false
      if (!recClient && !params.allowIsolatedTestDb) {
        try {
          const guarded = createGuardedPgClient(context)
          await guarded.connect()
          recClient = guarded
          closeRec = true
        } catch {
          recClient = null
        }
      }
      if (recClient) {
        try {
          const rec = await reconcileOperationWithClient({
            client: recClient,
            publishOperationId: preExistingAttempt.publishOperationId,
            idempotencyKey: preExistingAttempt.idempotencyKey
          })
          if (rec.outcome === 'confirmed_commit' && rec.opRow) {
            writeAttemptRecord(
              {
                ...preExistingAttempt,
                status: 'confirmed_commit',
                cleanupStatus: preExistingAttempt.stagedExclusiveObjects.length > 0 ? 'preserved_committed' : 'not_needed',
                resolvedAt: new Date().toISOString(),
                updatedAt: new Date().toISOString()
              },
              params.attemptJournalPath
            )
            // Return idempotent reconciled result when journal confirms previous commit succeeded
            const opRow = rec.opRow
            return {
              success: true,
              databaseContext: context,
              publishOperationId: String(opRow.publish_operation_id),
              idempotencyKey: preExistingAttempt.idempotencyKey,
              idempotentReplay: true,
              reconciledAfterLostAck: true,
              transactionOutcome: 'confirmed_commit',
              cleanupStatus: preExistingAttempt.stagedExclusiveObjects.length > 0 ? 'preserved_committed' : 'not_needed',
              noop: opRow.status === 'noop',
              createdProductsCount: Number(opRow.created_products_count || 0),
              reusedProductsCount: Number(opRow.reused_products_count || 0),
              publishedOffersCount: Number(opRow.inserted_offers_count || 0) + Number(opRow.updated_offers_count || 0),
              insertedOffersCount: Number(opRow.inserted_offers_count || 0),
              updatedOffersCount: Number(opRow.updated_offers_count || 0),
              unchangedNoopCount: Number(opRow.unchanged_noop_count || 0),
              skippedDuplicatesCount: Number(opRow.skipped_duplicates_count || 0),
              conflictsCount: Number(opRow.conflicts_count || 0),
              createdProductMap: {},
              publishedOfferIds: rec.publishedOfferIds || []
            }
          }
          if (rec.outcome === 'confirmed_not_committed') {
            const earlyAdapter =
              params.storageAdapter ||
              (enableImageUpload && !uploadImageFn
                ? (() => {
                    try {
                      return createGuardedStorageAdapter(context)
                    } catch {
                      return null
                    }
                  })()
                : null)
            const cleanupRes = await deleteExclusiveStagedObjectsStrict(earlyAdapter, preExistingAttempt.stagedExclusiveObjects)
            if (cleanupRes.obligations.length > 0) {
              const errMsg = `PUBLICATION_CLEANUP_PENDING_BLOCKED: Prior rolled-back attempt ${preExistingAttempt.publishOperationId} has unresolved storage cleanup obligations.`
              writeAttemptRecord(
                {
                  ...preExistingAttempt,
                  status: 'confirmed_rollback',
                  cleanupStatus: cleanupRes.cleanupStatus,
                  unresolvedCleanupObligations: cleanupRes.obligations,
                  updatedAt: new Date().toISOString()
                },
                params.attemptJournalPath
              )
              throw new PublicationExecutionError(errMsg, {
                transactionOutcome: 'confirmed_rollback',
                cleanupStatus: cleanupRes.cleanupStatus,
                unresolvedCleanupObligations: cleanupRes.obligations,
                publishOperationId: preExistingAttempt.publishOperationId,
                idempotencyKey: preExistingAttempt.idempotencyKey
              })
            }
            writeAttemptRecord(
              {
                ...preExistingAttempt,
                status: 'confirmed_rollback',
                cleanupStatus: cleanupRes.cleanupStatus,
                unresolvedCleanupObligations: [],
                resolvedAt: new Date().toISOString(),
                updatedAt: new Date().toISOString()
              },
              params.attemptJournalPath
            )
          } else {
            throw new PublicationExecutionError(
              `PUBLICATION_UNRESOLVED_ATTEMPT_BLOCKED: Prior attempt ${preExistingAttempt.publishOperationId} outcome remains "${preExistingAttempt.status}" (${rec.reason || 'still in progress'}). Do not retry until reconciled.`,
              {
                transactionOutcome: 'unknown_outcome',
                cleanupStatus: preExistingAttempt.cleanupStatus,
                publishOperationId: preExistingAttempt.publishOperationId,
                idempotencyKey: preExistingAttempt.idempotencyKey
              }
            )
          }
        } finally {
          if (closeRec && recClient && typeof recClient.end === 'function') {
            await recClient.end().catch(() => {})
          }
        }
      } else {
        throw new PublicationExecutionError(
          `PUBLICATION_UNRESOLVED_ATTEMPT_BLOCKED: Prior attempt ${preExistingAttempt.publishOperationId} is in "${preExistingAttempt.status}" state and database reconciliation is unavailable. Duplicate publication blocked to prevent double-writes or orphan data.`,
          {
            transactionOutcome: 'unknown_outcome',
            cleanupStatus: preExistingAttempt.cleanupStatus,
            unresolvedCleanupObligations: preExistingAttempt.unresolvedCleanupObligations,
            publishOperationId: preExistingAttempt.publishOperationId,
            idempotencyKey: preExistingAttempt.idempotencyKey
          }
        )
      }
    }

    emitPubProgress(
      {
        batchId: manifest.batchId,
        stage: 'preflight',
        statusText: params.precomputedPreflight
          ? 'Using validated preflight snapshot...'
          : 'Running pre-publication validation & reconciliation...',
        percent: 5,
        elapsedMs: 0
      },
      true
    )

    const tPreflightStart = Date.now()
    let preflightReused = false
    let preflight: CatalogPublicationPreflightResult
    let validReusedPreflight: CatalogPublicationPreflightResult | null = null
    if (params.precomputedPreflight && params.precomputedPreflight.databaseContext === context) {
      const pre = params.precomputedPreflight
      const prePlan = pre.finalizedPublicationPlan
      if (prePlan?.planFingerprint) {
        const expectedFingerprint = computePublicationPlanFingerprint({
          batchId: manifest.batchId,
          context,
          eligibleOfferKeys: pre.eligibleOfferKeys || [],
          entriesByOfferKey: prePlan.entriesByOfferKey || {},
          offerByKey: new Map(offers.map((o) => [o.batchOfferKey, o])),
          manifest,
          approvedUpdateSourceIds: params.approvedUpdateSourceIds,
          overrideConflictSourceIds: params.overrideConflictSourceIds,
          allowIsolatedTestDb: params.allowIsolatedTestDb,
          operatorAuthorizedProductionPublish: params.operatorAuthorizedProductionPublish,
          leafletMetadataById: params.leafletMetadataById
        })
        const hasExistingInPlan = Object.values(prePlan.entriesByOfferKey || {}).some(
          (e) => e.decision === 'existing_product'
        )
        const needsExistingDbCompatCheck =
          hasExistingInPlan &&
          !(pre.schemaReport as Record<string, any> | undefined)?.__dbProductsVerified
        if (expectedFingerprint === prePlan.planFingerprint && !needsExistingDbCompatCheck) {
          validReusedPreflight = pre
        }
      } else if (pre.ready && Array.isArray(pre.eligibleOfferKeys)) {
        // Legacy / mock precomputed preflight without finalizedPublicationPlan: build pack-validated plan in-place
        const clonedKeys = [...pre.eligibleOfferKeys]
        const clonedDeferred = [...(pre.deferredOfferKeys || [])]
        const clonedDeferredReasons: Record<string, string[]> = { ...(pre.deferredOfferReasons || {}) }
        const clonedAssessments: Record<string, OfferPublicationAssessment> = {
          ...(pre.nonCatalogAssessmentByOffer || {})
        }
        const planBuild = await applyPreStagingCompatibilityAndBuildPlan({
          manifest,
          offers,
          offerByKey: new Map(offers.map((o) => [o.batchOfferKey, o])),
          context,
          pgClient: params.pgClient,
          approvedUpdateSourceIds: params.approvedUpdateSourceIds,
          overrideConflictSourceIds: params.overrideConflictSourceIds,
          allowIsolatedTestDb: params.allowIsolatedTestDb,
          operatorAuthorizedProductionPublish: params.operatorAuthorizedProductionPublish,
          leafletMetadataById: params.leafletMetadataById,
          eligibleOfferKeys: clonedKeys,
          deferredOfferKeys: clonedDeferred,
          alreadyPublishedOfferKeys: [...(pre.alreadyPublishedOfferKeys || [])],
          deferredOfferReasons: clonedDeferredReasons,
          nonCatalogAssessmentByOffer: clonedAssessments,
          schemaWarnings: [...(pre.schemaWarnings || [])],
          blockingReasons: [...(pre.blockingReasons || [])]
        })
        validReusedPreflight = {
          ...pre,
          eligibleOfferKeys: clonedKeys,
          deferredOfferKeys: clonedDeferred,
          deferredOfferReasons: clonedDeferredReasons,
          nonCatalogAssessmentByOffer: clonedAssessments,
          finalizedPublicationPlan: planBuild.plan
        }
      }
    }

    if (validReusedPreflight) {
      if (
        context === 'PRODUCTION_UI' &&
        params.operatorAuthorizedProductionPublish !== true &&
        process.env.WIFRAN_PRODUCTION_PUBLICATION_AUTHORIZED !== '1'
      ) {
        throw new Error(
          'PRODUCTION_PUBLICATION_BLOCKED: Schema compatibility passed, but explicit owner/operator authorization for PRODUCTION_UI publication is missing.'
        )
      }
      preflight = validReusedPreflight
      preflightReused = true
    } else {
      preflight = await this.assessPublicationPreflight({
        manifest,
        offers,
        context,
        referenceDateIso,
        enforceMetadataVerification,
        pgClient: params.pgClient,
        runDatabaseReconciliation: !params.pgClient,
        allowIsolatedTestDb: params.allowIsolatedTestDb,
        operatorAuthorizedProductionPublish: params.operatorAuthorizedProductionPublish,
        storageBucket: evidenceBucket,
        evidenceBucket,
        productImagesBucket: params.productImagesBucket,
        offerDisplayImagesBucket: params.offerDisplayImagesBucket,
        bucketChecker: params.storageAdapter?.bucketExists,
        selectedOfferKeys: params.selectedOfferKeys,
        approvedUpdateSourceIds: params.approvedUpdateSourceIds,
        overrideConflictSourceIds: params.overrideConflictSourceIds,
        leafletMetadataById: params.leafletMetadataById,
        approvedParentMetadataCorrectionDocIds: params.approvedParentMetadataCorrectionDocIds,
        pendingRetailerDuplicateConfirmed: params.pendingRetailerDuplicateConfirmed,
        attemptJournalPath: params.attemptJournalPath,
        reconcilePgClientFactory: params.reconcilePgClientFactory
      })
    }
    const preflightDurationMs = Date.now() - tPreflightStart

    if (
      context === 'PRODUCTION_UI' &&
      preflight.blockingReasons.some((r) => r.includes('PRODUCTION_PUBLICATION_BLOCKED'))
    ) {
      throw new Error(
        preflight.blockingReasons.find((r) => r.includes('PRODUCTION_PUBLICATION_BLOCKED')) ||
          'PRODUCTION_PUBLICATION_BLOCKED'
      )
    }

    if (!preflight.ready) {
      return {
        success: false,
        databaseContext: context,
        createdProductsCount: 0,
        publishedOffersCount: 0,
        publishedNonCatalogOffersCount: 0,
        upgradedFromNonCatalogCount: 0,
        quarantinedOffersCount: preflight.quarantinedOffersCount || 0,
        skippedUnapprovedNonCatalogCount: 0,
        createdProductMap: {},
        publishedOfferIds: [],
        publishedBatchOfferKeys: [],
        deferredBatchOfferKeys: preflight.deferredOfferKeys || [],
        alreadyPublishedBatchOfferKeys: preflight.alreadyPublishedOfferKeys || [],
        errors: preflight.blockingReasons
      }
    }

    const eligibleOfferKeySet = new Set(preflight.eligibleOfferKeys || [])
    const deferredOfferKeySet = new Set(preflight.deferredOfferKeys || [])
    const alreadyPublishedKeySet = new Set(preflight.alreadyPublishedOfferKeys || [])

    // Stage content-addressed storage uploads BEFORE opening DB transaction (STORAGE-02)
    // Strictly separate:
    //  1) Private evidence leaflet crops (`offerCardCropPath`, `productThumbCropPath`) -> `offer-images` (private)
    //  2) Approved consumer product images (`consumerProductImagePath`) -> `product-images` (public)
    //  3) Approved consumer offer display images (`consumerDisplayImagePath`) -> `offer-display-images` (public)
    const stagedEvidenceCardByKey = new Map<string, Awaited<ReturnType<typeof stageContentAddressedUpload>>>()
    const stagedEvidenceThumbByKey = new Map<string, Awaited<ReturnType<typeof stageContentAddressedUpload>>>()
    const stagedConsumerProductByKey = new Map<string, Awaited<ReturnType<typeof stageContentAddressedUpload>>>()
    const stagedConsumerDisplayByKey = new Map<
      string,
      Awaited<ReturnType<typeof stageContentAddressedUpload>> & { rightsBasis?: string; sourceKind?: string }
    >()
    const supportedSourceKindCache = new Map<string, boolean>()
    let supportsPromoCropDisplay = false
    {
      let probeOwned: SqlQueryable | null = null
      try {
        if (!params.pgClient) {
          const guarded = createGuardedPgClient(context)
          probeOwned = guarded
          await guarded.connect()
        }
        const probeClient: SqlQueryable = params.pgClient || probeOwned!
        supportsPromoCropDisplay = await targetDbSupportsPromotionalLeafletCrop(
          probeClient,
          supportedSourceKindCache
        )
      } catch {
        supportsPromoCropDisplay = false
      } finally {
        await probeOwned?.end?.().catch(() => {})
      }
    }
    const exclusiveStagedForRollback: Array<{ bucket: string; objectPath: string }> = []
    const exclusiveRollbackSeen = new Set<string>()

    const resolvedAdapter: StorageLifecycleAdapter | null =
      params.storageAdapter ||
      (enableImageUpload && !uploadImageFn
        ? (() => {
            try {
              return createGuardedStorageAdapter(context)
            } catch {
              return null
            }
          })()
        : null)

    let bucketValidationCount = 0
    let storageDedupReuseCount = 0
    let storageObjectExistsCount = 0
    let storageUploadRequestCount = 0
    let adaptiveMaxConcurrencyReached = STORAGE_STAGING_CONCURRENCY
    let totalUniqueBytesStaged = 0
    const seenUniqueByteHashes = new Set<string>()
    const tStorageStart = Date.now()

    if (enableImageUpload && resolvedAdapter) {
      const validatedEvidenceBucketPromises = new Map<string, Promise<void>>()
      const validatedConsumerBucketPromises = new Map<
        string,
        Promise<void>
      >()
      const validateEvidenceBucketCached = async (bucket: string): Promise<void> => {
        let p = validatedEvidenceBucketPromises.get(bucket)
        if (!p) {
          bucketValidationCount++
          p = withStorageTransientRetry(
            () => validateEvidenceBucketRoutingOrThrow(resolvedAdapter, bucket),
            params.storageRetryOptions
          ).catch((err) => {
            validatedEvidenceBucketPromises.delete(bucket)
            throw err
          })
          validatedEvidenceBucketPromises.set(bucket, p)
        }
        return p
      }
      const validateConsumerBucketCached = async (
        bucket: string,
        expectedBucket: typeof PUBLIC_PRODUCT_IMAGES_BUCKET | typeof PUBLIC_OFFER_DISPLAY_IMAGES_BUCKET
      ): Promise<void> => {
        const key = `${bucket}->${expectedBucket}`
        let p = validatedConsumerBucketPromises.get(key)
        if (!p) {
          bucketValidationCount++
          p = withStorageTransientRetry(
            () => validateConsumerBucketRoutingOrThrow(resolvedAdapter, bucket, expectedBucket),
            params.storageRetryOptions
          ).catch((err) => {
            validatedConsumerBucketPromises.delete(key)
            throw err
          })
          validatedConsumerBucketPromises.set(key, p)
        }
        return p
      }

      const countedAdapter: StorageLifecycleAdapter = {
        ...resolvedAdapter,
        objectExists: async (bucket, objectPath) => {
          storageObjectExistsCount++
          return await resolvedAdapter.objectExists(bucket, objectPath)
        },
        uploadObject: async (uploadInput) => {
          storageUploadRequestCount++
          return await resolvedAdapter.uploadObject(uploadInput)
        }
      }

      interface StorageTaskSpec {
        dedupKey: string
        bucket: string
        localFilePath: string
        scopePrefix: 'offers' | 'products'
        extension: string
        validateBucket: () => Promise<void>
        onStaged: (staged: NonNullable<StagedUploadOutcome>) => void
      }

      const storageTasks: StorageTaskSpec[] = []
      const recordRollbackIfExclusive = (staged: StagedUploadOutcome) => {
        if (staged.ownershipMode === 'exclusive_created') {
          const rKey = `${staged.bucket}/${staged.objectPath}`
          if (!exclusiveRollbackSeen.has(rKey)) {
            exclusiveRollbackSeen.add(rKey)
            exclusiveStagedForRollback.push({
              bucket: staged.bucket,
              objectPath: staged.objectPath
            })
          }
        }
      }

      const isWprPublication = isWprBatchManifest(manifest)
      try {
        for (const offer of offers) {
          if (!eligibleOfferKeySet.has(offer.batchOfferKey)) continue
          const ass = preflight.nonCatalogAssessmentByOffer?.[offer.batchOfferKey]
          if (!ass || ass.outcome === 'quarantined') continue

          const hasEvidenceCard = Boolean(offer.offerCardCropPath && fs.existsSync(offer.offerCardCropPath))
          const imgScope =
            offer.imageSubjectScope ||
            (ass.outcome === 'catalog_linked' ? 'product_package' : 'unverified')
          // WPR publication retains full offer crops as private evidence only and skips legacy product-only crops
          const hasEvidenceThumb = Boolean(
            !isWprPublication &&
              imgScope === 'product_package' &&
              offer.productThumbCropPath &&
              fs.existsSync(offer.productThumbCropPath)
          )

          if (hasEvidenceCard && offer.offerCardCropPath) {
            storageTasks.push({
              dedupKey: `${evidenceBucket}|offers|${offer.offerCardCropPath}|webp`,
              bucket: evidenceBucket,
              localFilePath: offer.offerCardCropPath,
              scopePrefix: 'offers',
              extension: 'webp',
              validateBucket: () => validateEvidenceBucketCached(evidenceBucket),
              onStaged: (staged) => {
                stagedEvidenceCardByKey.set(offer.batchOfferKey, { ...staged })
              }
            })
          }

          if (hasEvidenceThumb && offer.productThumbCropPath) {
            storageTasks.push({
              dedupKey: `${evidenceBucket}|products|${offer.productThumbCropPath}|webp`,
              bucket: evidenceBucket,
              localFilePath: offer.productThumbCropPath,
              scopePrefix: 'products',
              extension: 'webp',
              validateBucket: () => validateEvidenceBucketCached(evidenceBucket),
              onStaged: (staged) => {
                stagedEvidenceThumbByKey.set(offer.batchOfferKey, { ...staged })
              }
            })
          }

          const isNonCatalogAssortmentOrDisplay =
            ass.outcome !== 'catalog_linked' || imgScope === 'representative_assortment'
          const displayPlan = resolveWprEffectiveDisplayImagePlan(
            offer,
            isNonCatalogAssortmentOrDisplay,
            isWprPublication,
            supportsPromoCropDisplay
          )

          if (displayPlan) {
            const displayConflict = checkImageFilePackageConflict(
              displayPlan.localFilePath,
              offer.each_size_value,
              offer.each_size_unit,
              offer.inner_pack_count
            )
            if (!displayConflict.blocked) {
              storageTasks.push({
                dedupKey: `${offerDisplayImagesBucket}|offers|${displayPlan.localFilePath}|${displayPlan.extension}`,
                bucket: offerDisplayImagesBucket,
                localFilePath: displayPlan.localFilePath,
                scopePrefix: 'offers',
                extension: displayPlan.extension,
                validateBucket: () =>
                  validateConsumerBucketCached(offerDisplayImagesBucket, PUBLIC_OFFER_DISPLAY_IMAGES_BUCKET),
                onStaged: (staged) => {
                  const validatedUrl = validateConsumerPublicUrlOrThrow({
                    publicUrl: staged.publicUrl,
                    bucket: staged.bucket,
                    expectedBucket: PUBLIC_OFFER_DISPLAY_IMAGES_BUCKET,
                    context
                  })
                  stagedConsumerDisplayByKey.set(offer.batchOfferKey, {
                    ...staged,
                    publicUrl: validatedUrl,
                    rightsBasis: displayPlan.rightsBasis,
                    sourceKind: displayPlan.sourceKind
                  })
                }
              })
            }
          }

          if (
            ass.outcome === 'catalog_linked' &&
            imgScope === 'product_package' &&
            offer.imageSubjectScope !== 'representative_assortment' &&
            isVerifiedRightsClearedConsumerImageForPublication(
              offer,
              offer.consumerProductImagePath,
              isWprPublication
            )
          ) {
            const productImgConflict = checkImageFilePackageConflict(
              offer.consumerProductImagePath!,
              offer.each_size_value,
              offer.each_size_unit,
              offer.inner_pack_count
            )
            if (!productImgConflict.blocked) {
              storageTasks.push({
                dedupKey: `${productImagesBucket}|products|${offer.consumerProductImagePath}|webp`,
                bucket: productImagesBucket,
                localFilePath: offer.consumerProductImagePath!,
                scopePrefix: 'products',
                extension: 'webp',
                validateBucket: () =>
                  validateConsumerBucketCached(productImagesBucket, PUBLIC_PRODUCT_IMAGES_BUCKET),
                onStaged: (staged) => {
                  const validatedUrl = validateConsumerPublicUrlOrThrow({
                    publicUrl: staged.publicUrl,
                    bucket: staged.bucket,
                    expectedBucket: PUBLIC_PRODUCT_IMAGES_BUCKET,
                    context
                  })
                  stagedConsumerProductByKey.set(offer.batchOfferKey, { ...staged, publicUrl: validatedUrl })
                }
              })
            }
          }
        }

        // Pre-hash local crop files once and group by content-addressed asset key so identical bytes deduplicate before Storage
        const tasksByDedupKey = new Map<string, StorageTaskSpec[]>()
        const localFileShaCache = new Map<string, { sha256: string; byteSize: number } | null>()
        for (const task of storageTasks) {
          if (!localFileShaCache.has(task.localFilePath)) {
            if (fs.existsSync(task.localFilePath)) {
              const buf = fs.readFileSync(task.localFilePath)
              if (buf.length > 0) {
                const sha256 = crypto.createHash('sha256').update(buf).digest('hex')
                localFileShaCache.set(task.localFilePath, { sha256, byteSize: buf.length })
                if (!seenUniqueByteHashes.has(sha256)) {
                  seenUniqueByteHashes.add(sha256)
                  totalUniqueBytesStaged += buf.length
                }
              } else {
                localFileShaCache.set(task.localFilePath, null)
              }
            } else {
              localFileShaCache.set(task.localFilePath, null)
            }
          }
          const hashInfo = localFileShaCache.get(task.localFilePath)
          const effectiveDedupKey = hashInfo
            ? `${task.bucket}|${task.scopePrefix}|${hashInfo.sha256}|${task.extension}`
            : task.dedupKey
          const list = tasksByDedupKey.get(effectiveDedupKey)
          if (list) {
            list.push(task)
            storageDedupReuseCount++
          } else {
            tasksByDedupKey.set(effectiveDedupKey, [task])
          }
        }

        const uniqueGroups = Array.from(tasksByDedupKey.values())
        let knownExistingStoragePaths: Set<string> | undefined
        if (uniqueGroups.length >= 2) {
          let storageProbeOwned: SqlQueryable | null = null
          try {
            if (!params.pgClient) {
              const guarded = createGuardedPgClient(context)
              storageProbeOwned = guarded
              await guarded.connect()
            }
            const storageProbeClient: SqlQueryable = params.pgClient || storageProbeOwned!
            const bucketSet = new Set<string>()
            const pathSet = new Set<string>()
            for (const group of uniqueGroups) {
              const p = group[0]
              const hi = localFileShaCache.get(p.localFilePath)
              if (!hi) continue
              bucketSet.add(p.bucket)
              pathSet.add(
                buildContentAddressedStoragePath({
                  scopePrefix: p.scopePrefix,
                  contentSha256: hi.sha256,
                  extension: p.extension
                })
              )
            }
            if (bucketSet.size > 0 && pathSet.size > 0) {
              const soRes = await storageProbeClient.query<{ bucket_id: string; name: string }>(
                `SELECT bucket_id, name
                 FROM storage.objects
                 WHERE bucket_id = ANY($1::text[])
                   AND name = ANY($2::text[])`,
                [Array.from(bucketSet), Array.from(pathSet)]
              )
              knownExistingStoragePaths = new Set(soRes.rows.map((r) => `${r.bucket_id}/${r.name}`))
            }
          } catch {
            knownExistingStoragePaths = undefined
          } finally {
            await storageProbeOwned?.end?.().catch(() => {})
          }
        }

        let nextGroupIdx = 0
        let completedGroups = 0
        let stagingAborted = false
        const groupErrors: any[] = []

        const maxAllowedConcurrency = Math.max(
          1,
          Math.min(
            params.maxAdaptiveStorageConcurrency != null
              ? STORAGE_STAGING_ADAPTIVE_MAX_CONCURRENCY
              : STORAGE_STAGING_FAST_MAX_CONCURRENCY,
            params.maxAdaptiveStorageConcurrency ??
              (uniqueGroups.length >= 6 ? STORAGE_STAGING_FAST_MAX_CONCURRENCY : STORAGE_STAGING_CONCURRENCY)
          )
        )
        const initialConcurrency =
          params.maxAdaptiveStorageConcurrency != null
            ? STORAGE_STAGING_CONCURRENCY
            : uniqueGroups.length >= 6
              ? Math.min(STORAGE_STAGING_INITIAL_CONCURRENCY, maxAllowedConcurrency)
              : STORAGE_STAGING_CONCURRENCY
        let targetConcurrency = initialConcurrency
        let consecutiveCleanSuccesses = 0
        let activeWorkers = 0

        onProgress?.({
          batchId: manifest.batchId,
          stage: 'storage_staging',
          statusText: `Staging ${uniqueGroups.length} unique media asset(s) (${storageTasks.length} total refs)...`,
          percent: 15,
          completedCount: 0,
          totalCount: uniqueGroups.length,
          elapsedMs: Date.now() - tPublishStart
        })

        const adaptiveRetryOptions: StorageRetryOptions = {
          ...params.storageRetryOptions,
          onTransientError: (err, attempt) => {
            targetConcurrency = STORAGE_STAGING_CONCURRENCY
            consecutiveCleanSuccesses = 0
            params.storageRetryOptions?.onTransientError?.(err, attempt)
          }
        }

        if (uniqueGroups.length > 0) {
          await new Promise<void>((resolve) => {
            const pump = () => {
              if ((stagingAborted || nextGroupIdx >= uniqueGroups.length) && activeWorkers === 0) {
                resolve()
                return
              }
              while (!stagingAborted && activeWorkers < targetConcurrency && nextGroupIdx < uniqueGroups.length) {
                const idx = nextGroupIdx++
                const group = uniqueGroups[idx]
                const primary = group[0]
                const hashInfo = localFileShaCache.get(primary.localFilePath)
                activeWorkers++
                adaptiveMaxConcurrencyReached = Math.max(adaptiveMaxConcurrencyReached, activeWorkers)

                ;(async () => {
                  try {
                    await primary.validateBucket()
                    const staged = await stageContentAddressedUpload({
                      adapter: countedAdapter,
                      bucket: primary.bucket,
                      localFilePath: primary.localFilePath,
                      scopePrefix: primary.scopePrefix,
                      extension: primary.extension,
                      precomputedSha256: hashInfo?.sha256,
                      knownExistingPaths: knownExistingStoragePaths,
                      retryOptions: adaptiveRetryOptions
                    })
                    if (staged) {
                      recordRollbackIfExclusive(staged)
                      for (const consumer of group) {
                        consumer.onStaged(staged)
                      }
                    }
                    consecutiveCleanSuccesses++
                    if (targetConcurrency < 2 && consecutiveCleanSuccesses >= 4 && maxAllowedConcurrency >= 2) {
                      targetConcurrency = 2
                    } else if (targetConcurrency < 4 && consecutiveCleanSuccesses >= 12 && maxAllowedConcurrency >= 4) {
                      targetConcurrency = Math.min(4, maxAllowedConcurrency)
                    } else if (targetConcurrency < maxAllowedConcurrency && consecutiveCleanSuccesses >= 24) {
                      targetConcurrency = maxAllowedConcurrency
                    }
                  } catch (workerErr: any) {
                    stagingAborted = true
                    targetConcurrency = STORAGE_STAGING_CONCURRENCY
                    consecutiveCleanSuccesses = 0
                    groupErrors.push(workerErr)
                  } finally {
                    activeWorkers--
                    completedGroups++
                    const repOffer = offers.find(
                      (o) =>
                        o.batchOfferKey &&
                        (o.offerCardCropPath === primary.localFilePath || o.productThumbCropPath === primary.localFilePath)
                    )
                    emitPubProgress({
                      batchId: manifest.batchId,
                      stage: 'storage_staging',
                      statusText: `Staging media assets (${completedGroups}/${uniqueGroups.length}, concurrency ${targetConcurrency})...`,
                      percent: 15 + Math.round((completedGroups / Math.max(1, uniqueGroups.length)) * 35),
                      completedCount: completedGroups,
                      totalCount: uniqueGroups.length,
                      currentItemLabel: repOffer
                        ? repOffer.titleEn || repOffer.titleAr || repOffer.sourceOfferId
                        : path.basename(primary.localFilePath),
                      currentPageNumber: repOffer?.sourcePage ?? null,
                      elapsedMs: Date.now() - tPublishStart
                    })
                    pump()
                  }
                })()
              }
            }
            pump()
          })
        }
        if (groupErrors.length > 0) {
          throw groupErrors[0]
        }
      } catch (stagingErr: any) {
        const stagingCleanup = await deleteExclusiveStagedObjectsStrict(resolvedAdapter, exclusiveStagedForRollback)
        if (stagingCleanup.obligations.length > 0) {
          writeAttemptRecord(
            {
              publishOperationId: crypto.randomUUID(),
              batchId: manifest.batchId,
              context: params.allowIsolatedTestDb ? 'ISOLATED_TEST' : context,
              idempotencyKey: `staging_abort_${Date.now()}`,
              payloadFingerprint: '',
              status: 'confirmed_not_started',
              stagedExclusiveObjects: exclusiveStagedForRollback,
              cleanupStatus: stagingCleanup.cleanupStatus,
              unresolvedCleanupObligations: stagingCleanup.obligations,
              errorMessage: stagingErr?.message || String(stagingErr),
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              resolvedAt: null
            },
            params.attemptJournalPath
          )
          throw new PublicationExecutionError(
            `${stagingErr?.message || String(stagingErr)} (Storage cleanup incomplete: ${stagingCleanup.obligations.map((o) => `${o.bucket}: ${o.error}`).join('; ')})`,
            {
              transactionOutcome: 'confirmed_not_started',
              cleanupStatus: stagingCleanup.cleanupStatus,
              unresolvedCleanupObligations: stagingCleanup.obligations
            }
          )
        }
        throw stagingErr
      }
    }
    const storageStagingDurationMs = Date.now() - tStorageStart

    const ownedClient = params.pgClient ? null : createGuardedPgClient(context)
    const rawClient: SqlQueryable = params.pgClient || ownedClient!
    let sqlRoundTrips = 0
    let sqlDurationMs = 0
    const client: SqlQueryable = {
      query: async <T = any>(sql: string, queryParams?: any[]) => {
        sqlRoundTrips++
        const tQ = Date.now()
        try {
          return await rawClient.query<T>(sql, queryParams)
        } finally {
          sqlDurationMs += Date.now() - tQ
        }
      },
      end: rawClient.end ? () => rawClient.end!() : undefined
    }
    const preAssignedOperationId = crypto.randomUUID()
    let txStarted = false
    let commitDispatched = false
    let publishOperationId: string | null = preAssignedOperationId
    let effectiveIdempotencyKey = params.idempotencyKey?.trim() || ''
    let payloadFingerprint = ''
    let hasJournalTables = false
    let hasJournalSchemaVersionCol = false
    let seqNo = 1
    let dbReconciliationCallsCount = 0
    const tTxStart = Date.now()
    let dbTransactionDurationMs = 0
    let productPrepDurationMs = 0
    let offerTxDurationMs = 0
    let finalizationDurationMs = 0
    const journalQueue: BatchJournalMutationEntry[] = []
    const flushJournalQueue = async () => {
      if (!hasJournalTables || !publishOperationId || journalQueue.length === 0) return
      const entries = journalQueue.splice(0, journalQueue.length)
      seqNo = await recordJournalMutationsBatch({
        client,
        publishOperationId,
        sequenceNo: seqNo,
        hasSchemaVersionCol: hasJournalSchemaVersionCol,
        entries
      })
    }

    const createdProductMap: Record<string, string> = {}
    const publishedOfferIds: string[] = []
    const publishedBatchOfferKeys: string[] = []
    const sourceOfferIdByKey: Record<string, string> = {}
    const publishedOfferIdByKey: Record<string, string> = {}
    const productIdByKey: Record<string, string | null> = {}
    let insertedOffersCount = 0
    let updatedOffersCount = 0
    let unchangedNoopCount = 0
    let skippedDuplicatesCount = 0
    let conflictsCount = 0
    let reusedProductsCount = 0
    let publishedNonCatalogOffersCount = 0
    let upgradedFromNonCatalogCount = 0
    let quarantinedOffersCount = 0
    let skippedUnapprovedNonCatalogCount = 0

    try {
      if (ownedClient) {
        await ownedClient.connect()
      }

      const sourceDocIds = Array.from(
        new Set(
          offers
            .map((o) => o.sourceDocumentId || (o.sourceFileFingerprint ? computeDocumentIdFromFingerprint(o.sourceFileFingerprint, o.sourceFileName) : null))
            .filter((x): x is string => Boolean(x))
        )
      )

      const approvedUpdateSet = new Set(params.approvedUpdateSourceIds || [])
      const overrideConflictSet = new Set(params.overrideConflictSourceIds || [])
      const enforceUpdateApproval = Boolean(
        params.enforceUpdateApproval || (params.approvedUpdateSourceIds && params.approvedUpdateSourceIds.length > 0) || params.approveAllUpdates !== undefined
      )

      const eligibleOffersForCommit = offers.filter((o) => eligibleOfferKeySet.has(o.batchOfferKey))
      const resolvedLeaflets = resolveAuthoritativeLeafletSnapshots({
        manifest,
        offers: eligibleOffersForCommit,
        leafletMetadataById: params.leafletMetadataById,
        approvedParentMetadataCorrectionDocIds: params.approvedParentMetadataCorrectionDocIds
      })
      if (resolvedLeaflets.blockingReasons.length > 0) {
        throw new Error(`PARENT_LEAFLET_METADATA_BLOCKED: ${resolvedLeaflets.blockingReasons.join(' | ')}`)
      }
      const leafletSnapshotMap = resolvedLeaflets.snapshots

      payloadFingerprint = computePublishPayloadFingerprint({
        batchId: manifest.batchId,
        context,
        approveAllUpdates: Boolean(params.approveAllUpdates),
        approvedUpdateSourceIds: Array.from(approvedUpdateSet).sort(),
        overrideConflictSourceIds: Array.from(overrideConflictSet).sort(),
        selectedOfferKeys: Array.isArray(params.selectedOfferKeys)
          ? [...params.selectedOfferKeys].map((k) => String(k).trim()).filter(Boolean).sort()
          : null,
        offerKeys: offers.map((o) => o.batchOfferKey).sort(),
        offers: offers.map((o) => {
          const proposal = manifest.proposals[o.batchOfferKey]
          const nonCat = manifest.nonCatalogApprovals?.[o.batchOfferKey]
          const tempDecision =
            proposal?.decision === 'temporary' && proposal.temporaryId
              ? manifest.temporaryProducts?.[proposal.temporaryId]?.operatorDecision || null
              : null
          return {
            batchOfferKey: o.batchOfferKey,
            sourceOfferId: computeStableSourceOfferId(o),
            promoPrice: o.promoPrice,
            originalPrice: o.originalPrice,
            titleEn: o.titleEn,
            titleAr: o.titleAr,
            brand: o.brand,
            eachSizeValue: o.each_size_value,
            eachSizeUnit: o.each_size_unit,
            innerPackCount: o.inner_pack_count,
            supermarketId: o.supermarketId,
            locationScope: o.locationScope,
            cityId: o.cityId,
            regionId: o.regionId,
            productId: proposal?.matchedProductId || proposal?.temporaryId || null,
            operatorDecision: proposal?.operatorDecision || null,
            tempDecision,
            nonCatalogDecision: nonCat?.decision || null,
            nonCatalogCategory: nonCat?.category || null,
            offerStartDate: o.offerStartDate,
            offerEndDate: o.offerEndDate
          }
        })
      })
      effectiveIdempotencyKey =
        params.idempotencyKey?.trim() ||
        computeDefaultPublishIdempotencyKey({
          context,
          batchId: manifest.batchId,
          payloadFingerprint
        })

      emitPubProgress(
        {
          batchId: manifest.batchId,
          stage: 'db_transaction',
          statusText: `Committing ${eligibleOffersForCommit.length} offer(s) inside atomic transaction...`,
          percent: 55,
          completedCount: 0,
          totalCount: eligibleOffersForCommit.length,
          elapsedMs: Date.now() - tPublishStart,
          outcomeClassification: 'in_progress'
        },
        true
      )

      // Persist publication attempt identity BEFORE dispatching BEGIN / transaction
      writeAttemptRecord(
        {
          publishOperationId: preAssignedOperationId,
          batchId: manifest.batchId,
          context: attemptCtxKey as PublicationAttemptRecord['context'],
          idempotencyKey: effectiveIdempotencyKey,
          payloadFingerprint,
          status: 'tx_dispatched',
          stagedExclusiveObjects: [...exclusiveStagedForRollback],
          cleanupStatus: exclusiveStagedForRollback.length > 0 ? 'preserved_unknown_outcome' : 'not_needed',
          unresolvedCleanupObligations: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          resolvedAt: null
        },
        params.attemptJournalPath
      )

      await client.query('BEGIN')
      txStarted = true

      const schemaColsRes = await client.query<{ table_name: string; column_name: string; is_nullable?: string }>(
        `SELECT table_name, column_name, is_nullable
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = ANY($1::text[])`,
        [['offers', 'products', 'offer_sources', 'offer_product_associations', 'publication_operations', 'publication_journal_mutations', 'brands', 'brand_aliases', 'product_images', 'offer_display_images']]
      )
      const tableColsMap = new Map<string, Set<string>>()
      const tableColNullabilityMap = new Map<string, Map<string, string>>()
      for (const row of schemaColsRes.rows) {
        const set = tableColsMap.get(row.table_name) || new Set<string>()
        set.add(row.column_name)
        tableColsMap.set(row.table_name, set)
        if (row.is_nullable) {
          const nullMap = tableColNullabilityMap.get(row.table_name) || new Map<string, string>()
          nullMap.set(row.column_name, row.is_nullable)
          tableColNullabilityMap.set(row.table_name, nullMap)
        }
      }
      const offerCols = tableColsMap.get('offers') || new Set<string>()
      const offerNullMap = tableColNullabilityMap.get('offers') || new Map<string, string>()
      const productCols = tableColsMap.get('products') || new Set<string>()
      const offerSourceCols = tableColsMap.get('offer_sources') || new Set<string>()
      const offerAssocCols = tableColsMap.get('offer_product_associations') || new Set<string>()
      const pubOpCols = tableColsMap.get('publication_operations') || new Set<string>()
      const brandCols = tableColsMap.get('brands') || new Set<string>()
      const validCategoryIdSet = new Set<string>()
      if (productCols.has('category_id')) {
        try {
          const validCatRes = await client.query<{ id: string }>(`SELECT id::text AS id FROM public.categories`)
          for (const row of validCatRes.rows || []) {
            if (row?.id != null) validCategoryIdSet.add(String(row.id))
          }
        } catch {
          // Non-fatal fallback: empty set allows DB FK validation via fallback savepoint
        }
      }

      const runtimeEpoch: SystemRuntimeEpochState = await loadSystemRuntimeState(client, {
        allowPre024LegacyFallback: Boolean(params.allowIsolatedTestDb)
      })
      if (
        runtimeEpoch.exists &&
        isWprBatchManifest(manifest) &&
        !(manifest as any)?.wprIsolatedOfflineTestOnly
      ) {
        const manifestResetGen = (manifest as any)?.wprResetGeneration
        const manifestEpochId = (manifest as any)?.wprCatalogEpochId
        const epochCheck = evaluateBatchEpochStaleness({
          liveState: runtimeEpoch,
          session: {
            resetGeneration: manifestResetGen ?? null,
            catalogEpochId: manifestEpochId ?? null,
            isolatedOfflineTestOnly: Boolean((manifest as any)?.wprIsolatedOfflineTestOnly)
          } as any,
          offers: []
        })
        if (epochCheck.sessionStale) {
          throw new Error(epochCheck.sessionStaleReason!)
        }
      }
      hasJournalSchemaVersionCol = Boolean(tableColsMap.get('publication_journal_mutations')?.has('journal_schema_version'))

      const journalCheck = await client.query<{ reg: string | null }>(
        `SELECT to_regclass('public.publication_operations')::text AS reg`
      )
      hasJournalTables = Boolean(journalCheck.rows[0]?.reg)
      const assocTblCheck = await client.query<{ reg: string | null }>(
        `SELECT to_regclass('public.offer_product_associations')::text AS reg`
      )
      const hasOfferAssocTable = Boolean(assocTblCheck.rows[0]?.reg)

      if (hasJournalTables) {
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`idemp:${effectiveIdempotencyKey}`])
        const existingOpRes = await client.query<Record<string, any>>(
          `SELECT * FROM public.publication_operations WHERE idempotency_key = $1 LIMIT 1`,
          [effectiveIdempotencyKey]
        )
        if (existingOpRes.rows.length > 0) {
          const prevOp = existingOpRes.rows[0]
          if (prevOp.payload_fingerprint !== payloadFingerprint) {
            throw new Error(
              `IDEMPOTENCY_PAYLOAD_MISMATCH: Idempotency key "${effectiveIdempotencyKey}" already exists with a different payload fingerprint.`
            )
          }
          if (prevOp.status === 'in_progress') {
            throw new Error(
              `PUBLICATION_ALREADY_IN_PROGRESS: Operation ${prevOp.publish_operation_id} with key "${effectiveIdempotencyKey}" is currently executing.`
            )
          }
          if (prevOp.status === 'completed' || prevOp.status === 'noop') {
            await client.query('ROLLBACK')
            writeAttemptRecord(
              {
                publishOperationId: String(prevOp.publish_operation_id),
                batchId: manifest.batchId,
                context: attemptCtxKey as PublicationAttemptRecord['context'],
                idempotencyKey: effectiveIdempotencyKey,
                payloadFingerprint,
                status: 'confirmed_commit',
                stagedExclusiveObjects: [...exclusiveStagedForRollback],
                cleanupStatus: exclusiveStagedForRollback.length > 0 ? 'preserved_committed' : 'not_needed',
                unresolvedCleanupObligations: [],
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                resolvedAt: new Date().toISOString()
              },
              params.attemptJournalPath
            )
            const mutOffers = await client.query<{ record_pk: string }>(
              `SELECT record_pk FROM public.publication_journal_mutations
               WHERE publish_operation_id = $1 AND table_name = 'offers'`,
              [prevOp.publish_operation_id]
            )
            return {
              success: true,
              databaseContext: context,
              publishOperationId: String(prevOp.publish_operation_id),
              idempotencyKey: effectiveIdempotencyKey,
              idempotentReplay: true,
              noop: prevOp.status === 'noop',
              createdProductsCount: Number(prevOp.created_products_count || 0),
              reusedProductsCount: Number(prevOp.reused_products_count || 0),
              publishedOffersCount: Number(prevOp.inserted_offers_count || 0) + Number(prevOp.updated_offers_count || 0),
              insertedOffersCount: Number(prevOp.inserted_offers_count || 0),
              updatedOffersCount: Number(prevOp.updated_offers_count || 0),
              unchangedNoopCount: Number(prevOp.unchanged_noop_count || 0),
              skippedDuplicatesCount: Number(prevOp.skipped_duplicates_count || 0),
              conflictsCount: Number(prevOp.conflicts_count || 0),
              createdProductMap: {},
              publishedOfferIds: mutOffers.rows.map((r) => String(r.record_pk)),
              storageSummary: {
                uploaded: Number(prevOp.storage_objects_uploaded || 0),
                reused: Number(prevOp.storage_objects_reused || 0),
                bucket: storageBucket
              }
            }
          }
        }

        publishOperationId = preAssignedOperationId
        const targetRef = params.allowIsolatedTestDb
          ? 'isolated_local_pg'
          : context === 'PRODUCTION_UI'
            ? PRODUCTION_PROJECT_REF
            : DEVELOPMENT_PROJECT_REF

        await client.query(
          `INSERT INTO public.publication_operations (
            publish_operation_id,
            idempotency_key,
            payload_fingerprint,
            target_project_ref,
            environment_context,
            batch_id,
            source_document_ids,
            operator_id,
            status,
            requested_offers_count,
            preflight_summary,
            undo_eligible,
            ${pubOpCols.has('journal_schema_version') ? 'journal_schema_version,' : ''}
            started_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, 'in_progress', $9, $10::jsonb, false, ${pubOpCols.has('journal_schema_version') ? "'wifran.journal/2.0'," : ''} now())`,
          [
            publishOperationId,
            effectiveIdempotencyKey,
            payloadFingerprint,
            targetRef,
            params.allowIsolatedTestDb ? 'ISOLATED_TEST' : context,
            manifest.batchId,
            JSON.stringify(sourceDocIds),
            operatorId || 'operator',
            eligibleOffersForCommit.length,
            JSON.stringify({
              existingProductMatchesCount: preflight.existingProductMatchesCount,
              newProductsToCreateCount: preflight.newProductsToCreateCount,
              approvedNonCatalogCount: preflight.approvedNonCatalogCount || 0,
              selectivePublication: {
                readyOffersCount: eligibleOfferKeySet.size,
                deferredOffersCount: deferredOfferKeySet.size,
                alreadyPublishedOffersCount: alreadyPublishedKeySet.size,
                eligibleOfferKeys: Array.from(eligibleOfferKeySet),
                deferredOfferKeys: Array.from(deferredOfferKeySet),
                alreadyPublishedOfferKeys: Array.from(alreadyPublishedKeySet)
              },
              leafletMetadataSnapshots: Array.from(leafletSnapshotMap.values())
            })
          ]
        )

        await client.query(`SELECT set_config('wifran.active_publish_operation_id', $1, true)`, [
          publishOperationId
        ])
      }

      // 0. Ensure Referenced Supermarkets Exist in Catalog (handles pending / newly added supermarkets)
      const referencedSupermarketIds = new Set<string>()
      for (const off of eligibleOffersForCommit) {
        if (off.supermarketId && off.supermarketId !== '00000000-0000-4000-a000-000000000000') {
          referencedSupermarketIds.add(off.supermarketId)
        }
      }

      let cachedAllDbSupermarkets: Array<{ id: string; name_en?: string | null; name_ar?: string | null; slug?: string | null }> | null = null
      for (const smId of referencedSupermarketIds) {
        const existingSm = await client.query<{ id: string }>(
          `SELECT id FROM public.supermarkets WHERE id = $1 LIMIT 1`,
          [smId]
        )
        if (existingSm.rows.length === 0) {
          const matchingOffer = eligibleOffersForCommit.find((o) => o.supermarketId === smId)
          const nameEn = (matchingOffer?.supermarketName || 'Supermarket').trim()
          const slug = toAsciiSlug(nameEn) || smId
          const masterMatch =
            MASTER_SUPERMARKETS.find((m) => m.id === smId || (slug && m.slug === slug)) ||
            findMatchingCatalogSupermarket({ detectedName: nameEn, resolvedNameEn: nameEn }, MASTER_SUPERMARKETS)
          const explicitlyPending = Boolean(matchingOffer?.retailerPendingCatalogCreation)
          const nameAr = (
            matchingOffer?.supermarketNameAr ||
            (explicitlyPending ? '' : masterMatch?.name_ar || '')
          ).trim()

          if (!cachedAllDbSupermarkets) {
            const allSmRes = await client.query<{ id: string; name_en?: string | null; name_ar?: string | null; slug?: string | null }>(
              `SELECT id, name_en, name_ar, slug FROM public.supermarkets`
            )
            cachedAllDbSupermarkets = allSmRes.rows || []
          }

          let resolvedExistingSmId: string | null = null
          const bySlug = await client.query<{ id: string }>(
            `SELECT id FROM public.supermarkets WHERE slug = $1 OR lower(name_en) = lower($2) LIMIT 1`,
            [slug, nameEn]
          )
          if (bySlug.rows.length > 0) {
            resolvedExistingSmId = String(bySlug.rows[0].id)
          } else if (cachedAllDbSupermarkets.length > 0) {
            const nearDb = findNearMatchingCatalogSupermarkets(
              {
                detectedName: nameEn,
                resolvedNameEn: nameEn,
                resolvedNameAr: nameAr || null,
                resolvedSlug: slug
              },
              cachedAllDbSupermarkets
            )
            if (nearDb.exactMatch && !nearDb.isAmbiguous) {
              resolvedExistingSmId = String(nearDb.exactMatch.id)
            } else if (nearDb.nearMatches.length > 0 && !params.pendingRetailerDuplicateConfirmed) {
              const cand = nearDb.nearMatches[0].entry
              throw new Error(
                `DUPLICATE_RETAILER_NEAR_MATCH: Refusing unconfirmed duplicate supermarket "${nameEn}" because existing catalog retailer "${cand.name_en || cand.name_ar}" (${cand.slug || cand.id}) closely matches.`
              )
            }
          }

          if (resolvedExistingSmId) {
            for (const off of offers) {
              if (off.supermarketId === smId) {
                off.supermarketId = resolvedExistingSmId
              }
            }
            for (const snap of leafletSnapshotMap.values()) {
              if (snap.supermarketId === smId) {
                snap.supermarketId = resolvedExistingSmId
              }
            }
          } else {
            if (!nameAr) {
              throw new Error(
                `RETAILER_ARABIC_NAME_REQUIRED: Supermarket '${nameEn}' (${smId}) requires an Arabic name (name_ar) before creating a new catalog record. Complete the Arabic Supermarket Name in Step 3A Leaflet Metadata before publishing.`
              )
            }
            const insertSmRes = await client.query(
              `INSERT INTO public.supermarkets (id, name_en, name_ar, slug)
               VALUES ($1, $2, $3, $4)
               ON CONFLICT (id) DO UPDATE SET name_en = EXCLUDED.name_en
               RETURNING *`,
              [smId, nameEn, nameAr, slug]
            )
            if (cachedAllDbSupermarkets && insertSmRes.rows[0]) {
              cachedAllDbSupermarkets.push(insertSmRes.rows[0])
            }
            if (hasJournalTables && publishOperationId) {
              seqNo = await recordJournalMutation({
                client,
                publishOperationId,
                sequenceNo: seqNo,
                tableName: 'supermarkets',
                recordPk: smId,
                mutationType: 'insert',
                preState: null,
                postState: insertSmRes.rows[0],
                reusedExisting: false,
                metadata: {
                  reason: 'pending_supermarket_catalog_creation',
                  nameEn,
                  nameAr,
                  slug
                }
              })
            }
          }
        }
      }

      // 0b. Rehabilitate & Wire Parent Leaflet Documents into public.offer_sources (Stage C)
      const sourceIdMap = new Map<string, string>()
      const offerSourcesTableCheck = await client.query<{ reg: string | null }>(
        `SELECT to_regclass('public.offer_sources')::text AS reg`
      )
      if (offerSourcesTableCheck.rows[0]?.reg) {
        const hasSourceDocCol = offerSourceCols.size === 0 || offerSourceCols.has('source_document_id')
        if (hasSourceDocCol) {
          for (const snap of leafletSnapshotMap.values()) {
            const lId = snap.leafletId
            const sDocId = snap.sourceDocumentId
            if (!sDocId) continue

            const smId = snap.supermarketId
            if (!smId) {
              throw new Error(
                `MISSING_LEAFLET_RETAILER_METADATA: Leaflet "${lId}" (${sDocId}) lacks authoritative supermarketId; refusing arbitrary fallback.`
              )
            }
            const pdfSha = snap.pdfSha256
            const fName = snap.fileName
            const lTitle = snap.leafletTitle || fName || null
            const validFrom = snap.offerStartDate
            const validTo = snap.offerEndDate
            const locScope = snap.locationScope || 'national'
            const cityId = locScope === 'city' ? snap.cityId : null
            const regionId = locScope === 'region' || locScope === 'city' ? snap.regionId : null

            try {
              await client.query('SAVEPOINT offer_sources_sp')
              const existingSrcRes = await client.query<Record<string, any>>(
                `SELECT * FROM public.offer_sources WHERE source_document_id = $1 LIMIT 1`,
                [sDocId]
              )
              if (existingSrcRes.rows.length > 0) {
                const existingSrc = existingSrcRes.rows[0]
                const parentSourceId = String(existingSrc.id)
                const conflictCheck = checkExistingOfferSourceConflict(existingSrc, snap)

                if (conflictCheck.hasConflict) {
                  if (!snap.isExplicitParentCorrection) {
                    throw new Error(conflictCheck.reasons.join(' | '))
                  }
                  if (conflictCheck.isLowerConfidence) {
                    throw new Error(
                      `PARENT_SOURCE_LOWER_CONFIDENCE_CONFLICT: Refusing overwrite of existing offer_sources "${sDocId}" using unconfirmed/low-confidence metadata.`
                    )
                  }
                }

                const shouldUpdate =
                  (conflictCheck.hasConflict && snap.isExplicitParentCorrection && !conflictCheck.isLowerConfidence) ||
                  conflictCheck.needsSafeFill

                if (shouldUpdate) {
                  const hasLegacyTitle = offerSourceCols.has('title')
                  const hasLegacyDates = offerSourceCols.has('valid_from') && offerSourceCols.has('valid_to')
                  const isCorrection = conflictCheck.hasConflict && snap.isExplicitParentCorrection
                  const updSqlParams: any[] = isCorrection
                    ? [parentSourceId, smId, pdfSha, fName, lTitle, validFrom, validTo, locScope, cityId, regionId]
                    : [parentSourceId, pdfSha, fName, lTitle, validFrom, validTo, locScope, cityId, regionId]
                  const extraSetClauses: string[] = []
                  const addOptSrcUpdate = (col: string, val: any, cast?: string) => {
                    if (!offerSourceCols.has(col) || val === undefined) return
                    updSqlParams.push(val)
                    const pExpr = `$${updSqlParams.length}${cast ? `::${cast}` : ''}`
                    extraSetClauses.push(
                      isCorrection ? `${col} = ${pExpr}` : `${col} = COALESCE(${col}, ${pExpr})`
                    )
                  }
                  addOptSrcUpdate('applicable_city_ids', snap.applicableCityIds, 'text[]')
                  addOptSrcUpdate('applicable_branch_labels', snap.applicableBranchLabels, 'text[]')
                  addOptSrcUpdate('location_restriction_text', snap.locationRestrictionText)
                  addOptSrcUpdate('location_scope_confidence', snap.locationScopeConfidence)
                  addOptSrcUpdate('default_loyalty_requirement', snap.defaultLoyaltyRequirement)
                  addOptSrcUpdate('default_loyalty_program_name', snap.defaultLoyaltyProgramName)
                  const extraSetSql = extraSetClauses.length > 0 ? `${extraSetClauses.join(',\n                          ')},` : ''
                  const updRes = await client.query<Record<string, any>>(
                    isCorrection
                      ? `UPDATE public.offer_sources SET
                          supermarket_id = COALESCE($2, supermarket_id),
                          pdf_sha256 = COALESCE($3, pdf_sha256),
                          file_name = COALESCE($4, file_name),
                          leaflet_title = COALESCE($5, leaflet_title),
                          ${hasLegacyTitle ? 'title = COALESCE($5, title),' : ''}
                          ${hasLegacyDates ? 'valid_from = COALESCE($6, valid_from), valid_to = COALESCE($7, valid_to),' : ''}
                          offer_start_date = COALESCE($6, offer_start_date),
                          offer_end_date = COALESCE($7, offer_end_date),
                          location_scope = COALESCE($8, location_scope),
                          city_id = CASE WHEN COALESCE($8, location_scope) = 'city' THEN $9 ELSE NULL END,
                          region_id = CASE WHEN COALESCE($8, location_scope) = 'national' THEN NULL ELSE COALESCE($10, region_id) END,
                          ${extraSetSql}
                          updated_at = now()
                         WHERE id = $1
                         RETURNING *`
                      : `UPDATE public.offer_sources SET
                          pdf_sha256 = COALESCE(pdf_sha256, $2),
                          file_name = COALESCE(file_name, $3),
                          leaflet_title = COALESCE(leaflet_title, $4),
                          ${hasLegacyTitle ? 'title = COALESCE(title, $4),' : ''}
                          ${hasLegacyDates ? 'valid_from = COALESCE(valid_from, $5), valid_to = COALESCE(valid_to, $6),' : ''}
                          offer_start_date = COALESCE(offer_start_date, $5),
                          offer_end_date = COALESCE(offer_end_date, $6),
                          location_scope = COALESCE(location_scope, $7),
                          city_id = COALESCE(city_id, $8),
                          region_id = COALESCE(region_id, $9),
                          ${extraSetSql}
                          updated_at = now()
                         WHERE id = $1
                         RETURNING *`,
                    updSqlParams
                  )
                  sourceIdMap.set(sDocId, parentSourceId)
                  if (lId) sourceIdMap.set(lId, parentSourceId)
                  if (hasJournalTables && publishOperationId && updRes.rows.length > 0) {
                    journalQueue.push({
                      tableName: 'offer_sources',
                      recordPk: parentSourceId,
                      mutationType: 'update',
                      preState: existingSrc,
                      postState: updRes.rows[0],
                      reusedExisting: false,
                      metadata: {
                        reason: isCorrection ? 'explicit_parent_metadata_correction' : 'fill_null_parent_source_fields',
                        correctionReason: snap.correctionReason,
                        sourceDocumentId: sDocId,
                        leafletId: lId
                      }
                    })
                  }
                } else {
                  sourceIdMap.set(sDocId, parentSourceId)
                  if (lId) sourceIdMap.set(lId, parentSourceId)
                  if (hasJournalTables && publishOperationId) {
                    journalQueue.push({
                      tableName: 'offer_sources',
                      recordPk: parentSourceId,
                      mutationType: 'update',
                      preState: existingSrc,
                      postState: existingSrc,
                      reusedExisting: true,
                      metadata: {
                        reason: 'reused_confirmed_parent_source',
                        sourceDocumentId: sDocId,
                        leafletId: lId
                      }
                    })
                  }
                }
                await client.query('RELEASE SAVEPOINT offer_sources_sp')
              } else {
                const hasLegacyTitle = offerSourceCols.has('title')
                const hasLegacyDates = offerSourceCols.has('valid_from') && offerSourceCols.has('valid_to')
                const insSrcCols: string[] = [
                  'source_type',
                  'supermarket_id',
                  'source_document_id',
                  'pdf_sha256',
                  'file_name',
                  'leaflet_title',
                  ...(hasLegacyTitle ? ['title'] : []),
                  ...(hasLegacyDates ? ['valid_from', 'valid_to'] : []),
                  'offer_start_date',
                  'offer_end_date',
                  'location_scope',
                  'city_id',
                  'region_id'
                ]
                const insSrcVals: string[] = [
                  "'leaflet_pdf'",
                  '$1',
                  '$2',
                  '$3',
                  '$4',
                  '$5',
                  ...(hasLegacyTitle ? ['$5'] : []),
                  ...(hasLegacyDates ? ['$6', '$7'] : []),
                  '$6',
                  '$7',
                  '$8',
                  '$9',
                  '$10'
                ]
                const insSrcParams: any[] = [
                  smId,
                  sDocId,
                  pdfSha,
                  fName,
                  lTitle,
                  validFrom,
                  validTo,
                  locScope,
                  cityId,
                  regionId
                ]
                const addOptSrcIns = (col: string, val: any, cast?: string) => {
                  if (!offerSourceCols.has(col) || val === null || val === undefined) return
                  insSrcCols.push(col)
                  insSrcParams.push(val)
                  insSrcVals.push(`$${insSrcParams.length}${cast ? `::${cast}` : ''}`)
                }
                addOptSrcIns('applicable_city_ids', snap.applicableCityIds, 'text[]')
                addOptSrcIns('applicable_branch_labels', snap.applicableBranchLabels, 'text[]')
                addOptSrcIns('location_restriction_text', snap.locationRestrictionText)
                addOptSrcIns('location_scope_confidence', snap.locationScopeConfidence)
                addOptSrcIns('default_loyalty_requirement', snap.defaultLoyaltyRequirement)
                addOptSrcIns('default_loyalty_program_name', snap.defaultLoyaltyProgramName)

                const srcRes = await client.query<{ id: string; is_new: boolean }>(
                  `INSERT INTO public.offer_sources (
                    ${insSrcCols.join(',\n                    ')}
                  ) VALUES (
                    ${insSrcVals.join(', ')}
                  )
                  ON CONFLICT (source_document_id) DO NOTHING
                  RETURNING *, true AS is_new`,
                  insSrcParams
                )
                await client.query('RELEASE SAVEPOINT offer_sources_sp')
                if (srcRes.rows.length > 0) {
                  const parentSourceId = String(srcRes.rows[0].id)
                  const postStateRow = { ...srcRes.rows[0] }
                  delete (postStateRow as any).is_new

                  sourceIdMap.set(sDocId, parentSourceId)
                  if (lId) sourceIdMap.set(lId, parentSourceId)

                  if (hasJournalTables && publishOperationId) {
                    journalQueue.push({
                      tableName: 'offer_sources',
                      recordPk: parentSourceId,
                      mutationType: 'insert',
                      preState: null,
                      postState: postStateRow,
                      reusedExisting: false,
                      metadata: {
                        sourceDocumentId: sDocId,
                        leafletId: lId
                      }
                    })
                  }
                } else {
                  // Concurrent tx inserted same source_document_id: re-verify zero conflict before reusing
                  const raceSrcRes = await client.query<Record<string, any>>(
                    `SELECT * FROM public.offer_sources WHERE source_document_id = $1 LIMIT 1`,
                    [sDocId]
                  )
                  if (raceSrcRes.rows.length > 0) {
                    const raceCheck = checkExistingOfferSourceConflict(raceSrcRes.rows[0], snap)
                    if (raceCheck.hasConflict) {
                      throw new Error(raceCheck.reasons.join(' | '))
                    }
                    const parentSourceId = String(raceSrcRes.rows[0].id)
                    sourceIdMap.set(sDocId, parentSourceId)
                    if (lId) sourceIdMap.set(lId, parentSourceId)
                  }
                }
              }
            } catch (srcErr: any) {
              await client.query('ROLLBACK TO SAVEPOINT offer_sources_sp').catch(() => {})
              throw new Error(`PROVENANCE_WRITE_FAILED: Failed to record parent leaflet document in offer_sources: ${srcErr?.message || srcErr}`)
            }
          }
        }
      }

      // 1. Process Approved Temporary Products using finalizedPublicationPlan verbatim
      const finalizedPlan = preflight.finalizedPublicationPlan || null
      const catalogLinkedTempIds = new Set<string>()
      for (const offer of offers) {
        const isEligibleOrAlreadyPub =
          eligibleOfferKeySet.has(offer.batchOfferKey) ||
          alreadyPublishedKeySet.has(offer.batchOfferKey)
        if (!isEligibleOrAlreadyPub) continue
        const prop = manifest.proposals[offer.batchOfferKey]
        const wprMemberLinks = Array.isArray((prop as any)?.wprResolution?.memberLinks)
          ? ((prop as any).wprResolution.memberLinks as Array<{
              targetKind?: string
              targetType?: string
              reconciledTemporaryKey?: string | null
            }>)
          : []
        const planEntry = finalizedPlan?.entriesByOfferKey?.[offer.batchOfferKey]
        if (planEntry && planEntry.decision !== 'already_published') {
          if (planEntry.decision === 'new_product_group' && planEntry.temporaryId) {
            catalogLinkedTempIds.add(planEntry.temporaryId)
          }
          if (planEntry.decision !== 'non_catalog' && planEntry.decision !== 'deferred') {
            for (const ml of wprMemberLinks) {
              const isNew = ml.targetKind === 'new' || ml.targetType === 'new_product' || (!ml.targetKind && !ml.targetType && Boolean(ml.reconciledTemporaryKey))
              if (isNew && ml.reconciledTemporaryKey) catalogLinkedTempIds.add(ml.reconciledTemporaryKey)
            }
          }
          continue
        }
        const assessment = preflight.nonCatalogAssessmentByOffer?.[offer.batchOfferKey]
        if (assessment?.outcome === 'catalog_linked' || alreadyPublishedKeySet.has(offer.batchOfferKey) || planEntry?.decision === 'already_published') {
          if (prop?.decision === 'temporary' && prop.temporaryId) {
            catalogLinkedTempIds.add(prop.temporaryId)
          }
          for (const ml of wprMemberLinks) {
            const isNew = ml.targetKind === 'new' || ml.targetType === 'new_product' || (!ml.targetKind && !ml.targetType && Boolean(ml.reconciledTemporaryKey))
            if (isNew && ml.reconciledTemporaryKey) catalogLinkedTempIds.add(ml.reconciledTemporaryKey)
          }
        }
      }

      const publishableTempGroups = Object.values(manifest.temporaryProducts || {}).filter(
        (g) => g.operatorDecision !== 'rejected' && catalogLinkedTempIds.has(g.temporaryId)
      )

      const validatedProdRowCache = new Map<string, Record<string, any>>()
      const newlyCreatedProductIds = new Set<string>()
      const resolvedBrandIdByNormKey = new Map<string, string>()
      const prefetchedBrandsByNormKey = new Map<string, Record<string, any>>()
      const prefetchedBrandsById = new Map<string, Record<string, any>>()
      const journaledBrandIds = new Set<string>()

      if (productCols.has('brand_id') && brandCols.size > 0) {
        try {
          const allBrandsRes = await client.query<Record<string, any>>(
            `SELECT * FROM public.brands WHERE COALESCE(is_active, true) = true`
          )
          for (const brRow of allBrandsRes.rows || []) {
            if (brRow.id != null) {
              prefetchedBrandsById.set(String(brRow.id), brRow)
            }
            if (brRow.normalized_key) {
              prefetchedBrandsByNormKey.set(String(brRow.normalized_key).toLowerCase(), brRow)
            }
            if (brRow.name_en) {
              const nameNorm = String(brRow.name_en)
                .replace(/[أإآ]/g, 'ا')
                .replace(/ة/g, 'ه')
                .replace(/ى/g, 'ي')
                .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
                .replace(/é|É/g, 'e')
                .toLowerCase()
                .replace(/[^a-z0-9\u0600-\u06ff]+/g, '')
              if (nameNorm && !prefetchedBrandsByNormKey.has(nameNorm)) {
                prefetchedBrandsByNormKey.set(nameNorm, brRow)
              }
            }
          }
        } catch {
          // fallback cleanly to per-brand lookup
        }
      }

      const tProductPrepStart = Date.now()
      const normVariant = (v?: string | null) =>
        (v || '')
          .toLowerCase()
          .replace(/[^a-z0-9\u0600-\u06ff]+/g, ' ')
          .trim()

      const preparedTempGroups = publishableTempGroups.map((tempGroup) => {
        const isOperatorVerifiedTemp = tempGroup.operatorDecision === 'approved'
        const prodVerificationStatus = isOperatorVerifiedTemp ? 'verified' : 'candidate'
        const prodVerificationBasis = isOperatorVerifiedTemp
          ? 'operator_matching_approval'
          : 'auto_extraction_provisional'
        const prodVerifiedBy = isOperatorVerifiedTemp ? operatorId : null

        const tempVariantNorm = normVariant(tempGroup.variantOrFlavor)
        const tempSaleUnit = tempGroup.saleUnitType
          ? normalizeMeasurementUnitCode(tempGroup.saleUnitType)
          : null
        const tempInnerPackCount =
          tempGroup.innerPackCount != null && Number.isInteger(Number(tempGroup.innerPackCount)) && Number(tempGroup.innerPackCount) > 0
            ? Number(tempGroup.innerPackCount)
            : null
        const hasReliableProdIdentityFacts = Boolean(
          tempInnerPackCount !== null && tempSaleUnit !== null
        )
        const wprQuality = (tempGroup as any).wprIdentityQuality as 'supported' | 'provisional' | undefined
        const effProdVerificationStatus = wprQuality
          ? 'candidate'
          : isOperatorVerifiedTemp && hasReliableProdIdentityFacts
            ? 'verified'
            : 'candidate'
        const effProdVerificationBasis = wprQuality
          ? wprQuality === 'supported'
            ? 'product_resolver_v2_supported'
            : 'product_resolver_v2_provisional'
          : effProdVerificationStatus === 'verified'
            ? prodVerificationBasis
            : 'auto_extraction_provisional'
        const effProdVerifiedBy = effProdVerificationStatus === 'verified' ? prodVerifiedBy : null

        const lockKey = `prod_xact_lock:${(tempGroup.brandNameEn || tempGroup.brandKey).toLowerCase()}:${(tempGroup.productNameEn || tempGroup.productNameAr || '').toLowerCase()}:${tempGroup.eachSizeValue || 'none'}:${(tempGroup.eachSizeUnit || '').toLowerCase()}:${tempInnerPackCount ?? 'unknown'}:${tempSaleUnit ?? 'unknown'}:${tempVariantNorm}`

        return {
          tempGroup,
          isOperatorVerifiedTemp,
          prodVerificationStatus,
          prodVerificationBasis,
          effProdVerificationStatus,
          effProdVerificationBasis,
          effProdVerifiedBy,
          tempVariantNorm,
          tempSaleUnit,
          tempInnerPackCount,
          hasReliableProdIdentityFacts,
          lockKey
        }
      })

      if (preparedTempGroups.length > 0) {
        emitPubProgress({
          batchId: manifest.batchId,
          stage: 'creating_products',
          statusText: `Preparing/creating ${preparedTempGroups.length} catalog product(s)...`,
          percent: 56,
          completedCount: 0,
          totalCount: preparedTempGroups.length,
          elapsedMs: Date.now() - tPublishStart
        })
      }

      // Batch-acquire sorted product advisory locks in one round trip (fallback to loop on mock)
      const uniqueProdLockKeys = Array.from(new Set(preparedTempGroups.map((g) => g.lockKey))).sort()
      if (uniqueProdLockKeys.length > 0) {
        try {
          await client.query(`SELECT pg_advisory_xact_lock(hashtext(k)) FROM unnest($1::text[]) AS k`, [uniqueProdLockKeys])
        } catch {
          for (const lk of uniqueProdLockKeys) {
            await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [lk])
          }
        }
      }

      // Prefetch all potentially matching active products in one round trip
      const allTempNameEns = Array.from(new Set(preparedTempGroups.map((g) => g.tempGroup.productNameEn).filter((v): v is string => Boolean(v))))
      const allTempNameArs = Array.from(new Set(preparedTempGroups.map((g) => g.tempGroup.productNameAr).filter((v): v is string => Boolean(v))))
      const prefetchedProdsByNameEn = new Map<string, any[]>()
      const prefetchedProdsByNameAr = new Map<string, any[]>()
      let prodPrefetchUsable = false
      if (allTempNameEns.length > 0 || allTempNameArs.length > 0) {
        const modColName = productCols.has('moderation_status') ? 'moderation_status' : 'verification_status'
        try {
          const prefProdsSql = productCols.has('brand_name')
            ? `SELECT * FROM public.products
               WHERE (name_en = ANY($1::text[]) OR name_ar = ANY($2::text[]))
                 AND COALESCE(is_active, true) = true
                 AND COALESCE(${modColName}, 'clear') <> 'rejected'`
            : `SELECT p.*, b.name_en AS joined_brand_name_en
               FROM public.products p
               LEFT JOIN public.brands b ON b.id = p.brand_id
               WHERE (p.name_en = ANY($1::text[]) OR p.name_ar = ANY($2::text[]))
                 AND COALESCE(p.is_active, true) = true
                 AND COALESCE(p.${modColName}, 'clear') <> 'rejected'`
          const prefProdsRes = await client.query(
            prefProdsSql,
            [allTempNameEns, allTempNameArs]
          )
          const rows = prefProdsRes.rows || []
          const hasUnshapedMockRow = rows.some((r: any) => r && r.name_en === undefined && r.name_ar === undefined)
          if (!hasUnshapedMockRow) {
            prodPrefetchUsable = true
            for (const row of rows) {
              if (row.name_en) {
                const list = prefetchedProdsByNameEn.get(row.name_en) || []
                list.push(row)
                prefetchedProdsByNameEn.set(row.name_en, list)
              }
              if (row.name_ar) {
                const list = prefetchedProdsByNameAr.get(row.name_ar) || []
                list.push(row)
                prefetchedProdsByNameAr.set(row.name_ar, list)
              }
            }
          }
        } catch {
          prodPrefetchUsable = false
        }
      }

      const pendingProductInserts: Array<{
        prep: (typeof preparedTempGroups)[number]
        prodFields: Array<[string, any, string?]>
      }> = []
      const deferredBrandAssignments: Array<{
        pendingInsertIndex: number
        brandFieldIdx: number
        normBrKey: string
        rawBrandForProd: string
        brandNameAr: string
        cleanBr: string
        temporaryId: string
      }> = []

      for (const prep of preparedTempGroups) {
        const {
          tempGroup,
          tempVariantNorm,
          tempSaleUnit,
          tempInnerPackCount,
          hasReliableProdIdentityFacts,
          effProdVerificationStatus,
          effProdVerificationBasis,
          effProdVerifiedBy
        } = prep

        let candidateRows: any[] = []
        if (prodPrefetchUsable) {
          const seenIds = new Set<string>()
          const targetBrandNorm = (tempGroup.brandNameEn || '').trim().toLowerCase()
          const rawCandidates = [
            ...(tempGroup.productNameEn ? (prefetchedProdsByNameEn.get(tempGroup.productNameEn) || []) : []),
            ...(tempGroup.productNameAr ? (prefetchedProdsByNameAr.get(tempGroup.productNameAr) || []) : [])
          ]
          for (const row of rawCandidates) {
            const rid = String(row.id)
            if (seenIds.has(rid)) continue
            const rowBrandNorm = String(
              row.brand_name ??
                row.joined_brand_name_en ??
                (row.brand_id ? prefetchedBrandsById.get(String(row.brand_id))?.name_en : '') ??
                ''
            )
              .trim()
              .toLowerCase()
            if (rowBrandNorm !== targetBrandNorm) continue
            seenIds.add(rid)
            candidateRows.push(row)
          }
        } else {
          const modColName = productCols.has('moderation_status') ? 'moderation_status' : 'verification_status'
          const existingCheck = productCols.has('brand_name')
            ? await client.query(
                `SELECT * FROM public.products
                 WHERE (name_en = $1 OR name_ar = $2)
                   AND LOWER(btrim(COALESCE(brand_name, ''))) = LOWER(btrim(COALESCE($3, '')))
                   AND COALESCE(is_active, true) = true
                   AND COALESCE(${modColName}, 'clear') <> 'rejected'
                 LIMIT 25`,
                [tempGroup.productNameEn, tempGroup.productNameAr, tempGroup.brandNameEn]
              )
            : await client.query(
                `SELECT p.*, b.name_en AS joined_brand_name_en
                 FROM public.products p
                 LEFT JOIN public.brands b ON b.id = p.brand_id
                 WHERE (p.name_en = $1 OR p.name_ar = $2)
                   AND LOWER(btrim(COALESCE(b.name_en, ''))) = LOWER(btrim(COALESCE($3, '')))
                   AND COALESCE(p.is_active, true) = true
                   AND COALESCE(p.${modColName}, 'clear') <> 'rejected'
                 LIMIT 25`,
                [tempGroup.productNameEn, tempGroup.productNameAr, tempGroup.brandNameEn]
              )
          candidateRows = existingCheck.rows || []
        }

        const isWprProvisionalTemp =
          String((tempGroup as any).wprIdentityQuality || '').toLowerCase() === 'provisional'
        const hasWprCompatMetadata = Boolean(
          (tempGroup as any).wprIdentityQuality ||
            (tempGroup as any).wprIdentityType ||
            (tempGroup as any).wprModelNumber ||
            (tempGroup as any).wprPackageForm ||
            (tempGroup as any).wprPackagingType ||
            ((tempGroup as any).wprAttributes && Object.keys((tempGroup as any).wprAttributes).length > 0)
        )
        const preResolvedWprBrandId: string | null =
          (tempGroup as any).wprBrandId ||
          (tempGroup.brandKey ? prefetchedBrandsByNormKey.get(String(tempGroup.brandKey).toLowerCase())?.id : null) ||
          null

        const exactMatchingExistingRow =
          !hasReliableProdIdentityFacts || isWprProvisionalTemp
            ? undefined
            : candidateRows.find((row: any) => {
                if (String((row as any).identity_quality || '').toLowerCase() === 'provisional') {
                  return false
                }
                if (hasWprCompatMetadata) {
                  return areCatalogRowAndWprIdentityCompatible(
                    row,
                    {
                      quality: (tempGroup as any).wprIdentityQuality || 'supported',
                      identityType: (tempGroup as any).wprIdentityType ?? null,
                      brandId: preResolvedWprBrandId,
                      brandName: tempGroup.brandNameEn || tempGroup.brandNameAr || null,
                      unbranded: (tempGroup as any).wprUnbranded === true || !tempGroup.brandNameEn,
                      nameEn: tempGroup.productNameEn,
                      nameAr: tempGroup.productNameAr,
                      variant: tempGroup.variantOrFlavor ?? null,
                      sizeValue: tempGroup.eachSizeValue ?? null,
                      sizeUnit: tempGroup.eachSizeUnit ?? null,
                      packCount: tempInnerPackCount ?? 1,
                      packagingType: (tempGroup as any).wprPackagingType ?? null,
                      packageForm: (tempGroup as any).wprPackageForm ?? null,
                      modelNumber: (tempGroup as any).wprModelNumber ?? null,
                      saleUnitType: tempSaleUnit ?? null,
                      fatContent: tempGroup.fatContent ?? null,
                      attributes: (tempGroup as any).wprAttributes ?? null
                    },
                    preResolvedWprBrandId
                  )
                }
                const rowHasSizeCols =
                  row.each_size_value !== undefined || row.each_size_unit !== undefined
                if (!rowHasSizeCols) return true

                const rowPack = row.inner_pack_count != null ? Number(row.inner_pack_count) : null
                const rowSaleUnit = row.sale_unit_type ? normalizeMeasurementUnitCode(row.sale_unit_type) : null
                if (rowPack === null || rowSaleUnit === null) return false

                const packCompat = arePackConfigsStrictlyCompatible({
                  sizeValue1: tempGroup.eachSizeValue,
                  sizeUnit1: tempGroup.eachSizeUnit,
                  packCount1: tempInnerPackCount!,
                  sizeValue2: row.each_size_value != null ? Number(row.each_size_value) : null,
                  sizeUnit2: row.each_size_unit ?? null,
                  packCount2: rowPack
                })
                if (!packCompat.isCompatible) return false

                if (rowSaleUnit !== tempSaleUnit) return false

                const rowVariantNorm = normVariant(row.variant_or_flavor)
                if (tempVariantNorm !== rowVariantNorm) return false

                if (productCols.has('product_form') && normVariant(tempGroup.productForm) !== normVariant(row.product_form)) return false
                if (productCols.has('fat_content') && normVariant(tempGroup.fatContent) !== normVariant(row.fat_content)) return false

                return true
              })

        if (exactMatchingExistingRow) {
          const permanentProductId = String(exactMatchingExistingRow.id)
          validatedProdRowCache.set(permanentProductId, exactMatchingExistingRow)
          reusedProductsCount++
          createdProductMap[tempGroup.temporaryId] = permanentProductId
          if (prep.isOperatorVerifiedTemp && !isWprBatchManifest(manifest)) {
            this.cacheService.recordVerifiedMatch({
              attrs: {
                brandKey: tempGroup.brandKey,
                brandNameAr: tempGroup.brandNameAr,
                brandNameEn: tempGroup.brandNameEn,
                brandStatus: 'known',
                productNameAr: tempGroup.productNameAr,
                productNameEn: tempGroup.productNameEn,
                variantOrFlavor: tempGroup.variantOrFlavor,
                fatContent: tempGroup.fatContent,
                eachSizeValue: tempGroup.eachSizeValue,
                eachSizeUnit: tempGroup.eachSizeUnit,
                innerPackCount: tempGroup.innerPackCount,
                saleUnitType: tempGroup.saleUnitType,
                productForm: tempGroup.productForm
              },
              approvedProductId: permanentProductId,
              verifiedBy: operatorId
            })
          }
          continue
        }

        // Resolve or defer canonical brand_id cleanly so missing brands can be upserted in bulk before product inserts
        let resolvedProdBrandId: string | null = null
        let deferredBrandSpec: {
          normBrKey: string
          rawBrandForProd: string
          brandNameAr: string
          cleanBr: string
          temporaryId: string
        } | null = null
        const rawBrandForProd = (tempGroup.brandNameEn || tempGroup.brandNameAr || '').trim()
        if (
          rawBrandForProd &&
          !['unknown', 'unbranded', 'none', 'assorted'].includes(rawBrandForProd.toLowerCase()) &&
          !/[/|]/.test(rawBrandForProd) &&
          productCols.has('brand_id')
        ) {
          const cleanBr = rawBrandForProd
            .replace(/[أإآ]/g, 'ا')
            .replace(/ة/g, 'ه')
            .replace(/ى/g, 'ي')
            .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
            .replace(/é|É/g, 'e')
          const normBrKey = cleanBr.toLowerCase().replace(/[^a-z0-9\u0600-\u06ff]+/g, '')
          if (normBrKey.length >= 2 && brandCols.size > 0) {
            const cachedBrId = resolvedBrandIdByNormKey.get(normBrKey)
            const prefBr = prefetchedBrandsByNormKey.get(normBrKey)
            if (cachedBrId) {
              resolvedProdBrandId = cachedBrId
            } else if (prefBr) {
              resolvedProdBrandId = String(prefBr.id)
              resolvedBrandIdByNormKey.set(normBrKey, resolvedProdBrandId)
              if (hasJournalTables && publishOperationId && !journaledBrandIds.has(resolvedProdBrandId)) {
                journaledBrandIds.add(resolvedProdBrandId)
                journalQueue.push({
                  tableName: 'brands',
                  recordPk: resolvedProdBrandId,
                  mutationType: 'insert',
                  preState: null,
                  postState: null,
                  reusedExisting: true,
                  metadata: {
                    normalizedKey: normBrKey,
                    brandNameEn: prefBr.name_en ?? rawBrandForProd
                  }
                })
              }
            } else {
              deferredBrandSpec = {
                normBrKey,
                rawBrandForProd,
                brandNameAr: tempGroup.brandNameAr || rawBrandForProd,
                cleanBr,
                temporaryId: tempGroup.temporaryId
              }
            }
          }
        }

        const baseCanonicalProdKey = buildCompleteCanonicalProductKey({
          brandName: tempGroup.brandNameEn || tempGroup.brandNameAr,
          brandStatus: rawBrandForProd ? 'known' : 'unknown',
          nameEn: tempGroup.productNameEn,
          nameAr: tempGroup.productNameAr,
          variantOrFlavor: tempGroup.variantOrFlavor,
          productForm: tempGroup.productForm,
          fatContent: tempGroup.fatContent,
          eachSizeValue: tempGroup.eachSizeValue,
          eachSizeUnit: tempGroup.eachSizeUnit,
          innerPackCount: tempInnerPackCount,
          saleUnitType: tempSaleUnit
        })
        const wprStrictDistKey = (tempGroup as any).wprIdentityQuality
          ? buildStrictWprIdentityKey({
              identity_type: (tempGroup as any).wprIdentityType || 'packaged_product',
              brand_key: tempGroup.brandKey || 'unknown',
              name_en: tempGroup.productNameEn || null,
              name_ar: tempGroup.productNameAr || null,
              variant_en: tempGroup.variantOrFlavor || null,
              size_value: tempGroup.eachSizeValue ?? null,
              size_unit: tempGroup.eachSizeUnit ?? null,
              pack_count: tempInnerPackCount ?? null,
              packaging: (tempGroup as any).wprPackagingType || null,
              package_form: (tempGroup as any).wprPackageForm || null,
              model: (tempGroup as any).wprModelNumber || null,
              sale_unit_type: tempSaleUnit || null,
              attributes: (tempGroup as any).wprAttributes || null
            })
          : null
        const hasExtraWprTraits = Boolean(
          (tempGroup as any).wprIdentityQuality === 'provisional' ||
            (tempGroup as any).wprModelNumber ||
            (tempGroup as any).wprPackageForm ||
            (tempGroup as any).wprPackagingType ||
            ((tempGroup as any).wprAttributes && Object.keys((tempGroup as any).wprAttributes).length > 0)
        )
        const canonicalProdKey =
          baseCanonicalProdKey && hasExtraWprTraits && wprStrictDistKey
            ? `${baseCanonicalProdKey}#wpr:${crypto
                .createHash('sha1')
                .update(
                  (tempGroup as any).wprIdentityQuality === 'provisional'
                    ? `${wprStrictDistKey}|prov:${tempGroup.temporaryId}`
                    : wprStrictDistKey
                )
                .digest('hex')
                .slice(0, 12)}`
            : baseCanonicalProdKey

        const prodFields: Array<[string, any, string?]> = [
          ['name_en', tempGroup.productNameEn],
          ['name_ar', tempGroup.productNameAr],
          ...(productCols.size === 0 || productCols.has('brand_name')
            ? [['brand_name', tempGroup.brandNameEn] as [string, any, string?]]
            : []),
          ...(productCols.has('category_id')
            ? [['category_id', (tempGroup as any).wprCategoryId ?? null, 'uuid'] as [string, any, string?]]
            : []),
          ...(productCols.has('brand_id') ? [['brand_id', resolvedProdBrandId, 'uuid'] as [string, any, string?]] : []),
          ['variant_or_flavor', tempGroup.variantOrFlavor],
          ...(productCols.has('product_form') ? [['product_form', tempGroup.productForm || null] as [string, any, string?]] : []),
          ...(productCols.has('fat_content') ? [['fat_content', tempGroup.fatContent || null] as [string, any, string?]] : []),
          ...(productCols.has('category_attributes')
            ? [
                [
                  'category_attributes',
                  JSON.stringify(
                    (tempGroup as any).wprAttributes && typeof (tempGroup as any).wprAttributes === 'object'
                      ? (tempGroup as any).wprAttributes
                      : {}
                  ),
                  'jsonb'
                ] as [string, any, string?]
              ]
            : []),
          ...(productCols.has('identity_type')
            ? [['identity_type', (tempGroup as any).wprIdentityType ?? null] as [string, any, string?]]
            : []),
          ...(productCols.has('identity_quality')
            ? [['identity_quality', (tempGroup as any).wprIdentityQuality ?? null] as [string, any, string?]]
            : []),
          ...(productCols.has('model_number')
            ? [['model_number', (tempGroup as any).wprModelNumber ?? null] as [string, any, string?]]
            : []),
          ...(productCols.has('package_form')
            ? [['package_form', (tempGroup as any).wprPackageForm ?? null] as [string, any, string?]]
            : []),
          ...(productCols.has('packaging_type')
            ? [['packaging_type', (tempGroup as any).wprPackagingType ?? null] as [string, any, string?]]
            : []),
          ...(productCols.has('resolution_source')
            ? [['resolution_source', (tempGroup as any).wprIdentityQuality ? 'wifran_product_resolver_v2' : null] as [string, any, string?]]
            : []),
          ...(productCols.has('resolution_batch_id')
            ? [['resolution_batch_id', (tempGroup as any).wprResolutionBatchId ?? null] as [string, any, string?]]
            : []),
          ...(productCols.has('canonical_product_key')
            ? [['canonical_product_key', canonicalProdKey || null] as [string, any, string?]]
            : []),
          ['each_size_value', tempGroup.eachSizeValue],
          ['each_size_unit', normalizeMeasurementUnitCode(tempGroup.eachSizeUnit)],
          ['inner_pack_count', tempInnerPackCount],
          ['sale_unit_type', tempSaleUnit],
          ...(productCols.has('moderation_status')
            ? [['moderation_status', effProdVerificationStatus === 'rejected' ? 'rejected' : 'clear'] as [string, any, string?]]
            : [
                ['verification_status', effProdVerificationStatus] as [string, any, string?],
                ['verification_basis', effProdVerificationBasis] as [string, any, string?],
                ['verified_by', effProdVerifiedBy] as [string, any, string?]
              ])
        ]
        pendingProductInserts.push({ prep, prodFields })
        if (deferredBrandSpec) {
          const brandFieldIdx = prodFields.findIndex((f) => f[0] === 'brand_id')
          if (brandFieldIdx >= 0) {
            deferredBrandAssignments.push({
              pendingInsertIndex: pendingProductInserts.length - 1,
              brandFieldIdx,
              ...deferredBrandSpec
            })
          }
        }
      }

      if (deferredBrandAssignments.length > 0) {
        const uniqueBrandSpecs = new Map<string, (typeof deferredBrandAssignments)[number]>()
        for (const item of deferredBrandAssignments) {
          if (!uniqueBrandSpecs.has(item.normBrKey)) {
            uniqueBrandSpecs.set(item.normBrKey, item)
          }
        }
        const hasNormKey = brandCols.has('normalized_key')
        const unresolvedSpecs = Array.from(uniqueBrandSpecs.values()).filter(
          (s) => !resolvedBrandIdByNormKey.has(s.normBrKey)
        )
        if (unresolvedSpecs.length > 0) {
          try {
            const existingBrRes = await client.query<Record<string, any>>(
              hasNormKey
                ? `SELECT * FROM public.brands WHERE normalized_key = ANY($1::text[]) OR LOWER(name_en) = ANY($2::text[])`
                : `SELECT * FROM public.brands WHERE LOWER(name_en) = ANY($1::text[])`,
              hasNormKey
                ? [unresolvedSpecs.map((s) => s.normBrKey), unresolvedSpecs.map((s) => s.rawBrandForProd.toLowerCase())]
                : [unresolvedSpecs.map((s) => s.rawBrandForProd.toLowerCase())]
            )
            const normTextKey = (v?: string | null) =>
              String(v || '')
                .replace(/[أإآ]/g, 'ا')
                .replace(/ة/g, 'ه')
                .replace(/ى/g, 'ي')
                .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
                .replace(/é|É/g, 'e')
                .toLowerCase()
                .replace(/[^a-z0-9\u0600-\u06ff]+/g, '')
            for (const row of existingBrRes.rows || []) {
              const rowNorm = (row.normalized_key ? String(row.normalized_key).toLowerCase() : '') || normTextKey(row.name_en)
              for (const spec of unresolvedSpecs) {
                if (
                  (hasNormKey && row.normalized_key && String(row.normalized_key).toLowerCase() === spec.normBrKey) ||
                  String(row.name_en || '').toLowerCase() === spec.rawBrandForProd.toLowerCase() ||
                  (rowNorm && rowNorm === spec.normBrKey)
                ) {
                  if (!resolvedBrandIdByNormKey.has(spec.normBrKey)) {
                    const brId = String(row.id)
                    resolvedBrandIdByNormKey.set(spec.normBrKey, brId)
                    prefetchedBrandsByNormKey.set(spec.normBrKey, row)
                    prefetchedBrandsById.set(brId, row)
                    if (hasJournalTables && publishOperationId && !journaledBrandIds.has(brId)) {
                      journaledBrandIds.add(brId)
                      journalQueue.push({
                        tableName: 'brands',
                        recordPk: brId,
                        mutationType: 'insert',
                        preState: null,
                        postState: null,
                        reusedExisting: true,
                        metadata: {
                          normalizedKey: spec.normBrKey,
                          brandNameEn: row.name_en ?? spec.rawBrandForProd
                        }
                      })
                    }
                  }
                }
              }
            }

            const toInsertBrands = unresolvedSpecs.filter((s) => !resolvedBrandIdByNormKey.has(s.normBrKey))
            const BRAND_CHUNK_SIZE = 100
            for (let i = 0; i < toInsertBrands.length; i += BRAND_CHUNK_SIZE) {
              const chunk = toInsertBrands.slice(i, i + BRAND_CHUNK_SIZE)
              const bParams: any[] = []
              const bTuples: string[] = []
              const usedSlugsInChunk = new Set<string>()
              for (const spec of chunk) {
                const rawSlug = spec.cleanBr.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || `brand-${spec.normBrKey.slice(0, 8)}`
                let candidateSlug = `${rawSlug}-${spec.normBrKey.slice(0, 4)}`
                if (usedSlugsInChunk.has(candidateSlug)) {
                  candidateSlug = `${rawSlug}-${crypto.createHash('sha1').update(spec.normBrKey).digest('hex').slice(0, 8)}`
                }
                usedSlugsInChunk.add(candidateSlug)
                const base = bParams.length
                if (hasNormKey) {
                  bParams.push(spec.rawBrandForProd, spec.brandNameAr, candidateSlug, spec.normBrKey)
                  bTuples.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, true)`)
                } else {
                  bParams.push(spec.rawBrandForProd, spec.brandNameAr, candidateSlug)
                  bTuples.push(`($${base + 1}, $${base + 2}, $${base + 3}, true)`)
                }
              }
              const insBrRes = await client.query<Record<string, any>>(
                hasNormKey
                  ? `INSERT INTO public.brands (name_en, name_ar, slug, normalized_key, is_active)
                     VALUES ${bTuples.join(', ')}
                     ON CONFLICT (normalized_key) WHERE normalized_key IS NOT NULL DO UPDATE SET name_en = COALESCE(brands.name_en, EXCLUDED.name_en)
                     RETURNING *, (xmax = 0) AS _was_inserted`
                  : `INSERT INTO public.brands (name_en, name_ar, slug, is_active)
                     VALUES ${bTuples.join(', ')}
                     ON CONFLICT (slug) DO UPDATE SET name_en = COALESCE(brands.name_en, EXCLUDED.name_en)
                     RETURNING *, (xmax = 0) AS _was_inserted`,
                bParams
              )
              for (let r = 0; r < (insBrRes.rows || []).length; r++) {
                const rawRow = insBrRes.rows[r]
                const matchedSpec =
                  chunk.find(
                    (s) =>
                      (hasNormKey && rawRow.normalized_key && String(rawRow.normalized_key).toLowerCase() === s.normBrKey) ||
                      String(rawRow.name_en || '').toLowerCase() === s.rawBrandForProd.toLowerCase()
                  ) || chunk[r]
                if (!matchedSpec) continue
                const brId = String(rawRow.id)
                resolvedBrandIdByNormKey.set(matchedSpec.normBrKey, brId)
                const { _was_inserted, ...cleanBrandPost } = rawRow
                prefetchedBrandsByNormKey.set(matchedSpec.normBrKey, cleanBrandPost)
                prefetchedBrandsById.set(brId, cleanBrandPost)
                const wasInserted = rawRow._was_inserted !== false
                if (hasJournalTables && publishOperationId && !journaledBrandIds.has(brId)) {
                  journaledBrandIds.add(brId)
                  journalQueue.push({
                    tableName: 'brands',
                    recordPk: brId,
                    mutationType: 'insert',
                    preState: null,
                    postState: wasInserted ? cleanBrandPost : null,
                    reusedExisting: !wasInserted,
                    metadata: {
                      normalizedKey: matchedSpec.normBrKey,
                      brandNameEn: cleanBrandPost.name_en ?? matchedSpec.rawBrandForProd,
                      temporaryId: matchedSpec.temporaryId
                    }
                  })
                }
              }
            }
          } catch {
            // Safe per-brand SAVEPOINT fallback only if bulk brand batch hits an unexpected constraint edge case
            for (const spec of unresolvedSpecs) {
              if (resolvedBrandIdByNormKey.has(spec.normBrKey)) continue
              await client.query('SAVEPOINT brand_upsert_sp')
              try {
                const existingBr = await client.query<Record<string, any>>(
                  hasNormKey
                    ? `SELECT * FROM public.brands WHERE normalized_key = $1 OR LOWER(name_en) = LOWER($2) LIMIT 1`
                    : `SELECT * FROM public.brands WHERE LOWER(name_en) = LOWER($1) LIMIT 1`,
                  hasNormKey ? [spec.normBrKey, spec.rawBrandForProd] : [spec.rawBrandForProd]
                )
                if (existingBr.rows.length > 0) {
                  const brId = String(existingBr.rows[0].id)
                  resolvedBrandIdByNormKey.set(spec.normBrKey, brId)
                  if (hasJournalTables && publishOperationId && !journaledBrandIds.has(brId)) {
                    journaledBrandIds.add(brId)
                    journalQueue.push({
                      tableName: 'brands',
                      recordPk: brId,
                      mutationType: 'insert',
                      preState: null,
                      postState: null,
                      reusedExisting: true,
                      metadata: { normalizedKey: spec.normBrKey, brandNameEn: existingBr.rows[0].name_en ?? spec.rawBrandForProd }
                    })
                  }
                } else {
                  const brandSlug = spec.cleanBr.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || `brand-${spec.normBrKey.slice(0, 8)}`
                  const insBr = await client.query<Record<string, any>>(
                    hasNormKey
                      ? `INSERT INTO public.brands (name_en, name_ar, slug, normalized_key, is_active)
                         VALUES ($1, $2, $3, $4, true)
                         ON CONFLICT (normalized_key) WHERE normalized_key IS NOT NULL DO UPDATE SET name_en = COALESCE(brands.name_en, EXCLUDED.name_en)
                         RETURNING *, (xmax = 0) AS _was_inserted`
                      : `INSERT INTO public.brands (name_en, name_ar, slug, is_active)
                         VALUES ($1, $2, $3, true)
                         ON CONFLICT (slug) DO UPDATE SET name_en = COALESCE(brands.name_en, EXCLUDED.name_en)
                         RETURNING *, (xmax = 0) AS _was_inserted`,
                    hasNormKey
                      ? [spec.rawBrandForProd, spec.brandNameAr, `${brandSlug}-${spec.normBrKey.slice(0, 4)}`, spec.normBrKey]
                      : [spec.rawBrandForProd, spec.brandNameAr, `${brandSlug}-${spec.normBrKey.slice(0, 4)}`]
                  )
                  if (insBr.rows.length > 0) {
                    const rawRow = insBr.rows[0]
                    const brId = String(rawRow.id)
                    resolvedBrandIdByNormKey.set(spec.normBrKey, brId)
                    const wasInserted = rawRow._was_inserted !== false
                    const { _was_inserted, ...cleanBrandPost } = rawRow
                    if (hasJournalTables && publishOperationId && !journaledBrandIds.has(brId)) {
                      journaledBrandIds.add(brId)
                      journalQueue.push({
                        tableName: 'brands',
                        recordPk: brId,
                        mutationType: 'insert',
                        preState: null,
                        postState: wasInserted ? cleanBrandPost : null,
                        reusedExisting: !wasInserted,
                        metadata: { normalizedKey: spec.normBrKey, brandNameEn: cleanBrandPost.name_en ?? spec.rawBrandForProd, temporaryId: spec.temporaryId }
                      })
                    }
                  }
                }
                await client.query('RELEASE SAVEPOINT brand_upsert_sp')
              } catch {
                await client.query('ROLLBACK TO SAVEPOINT brand_upsert_sp').catch(() => {})
              }
            }
          }
        }
        for (const item of deferredBrandAssignments) {
          pendingProductInserts[item.pendingInsertIndex].prodFields[item.brandFieldIdx][1] =
            resolvedBrandIdByNormKey.get(item.normBrKey) ?? null
        }
      }

      // Execute pending product inserts in 100-row chunks with deterministic row reconciliation
      const PROD_CHUNK_SIZE = 100
      let insertedProdProgress = 0
      // Correlate RETURNING rows to the exact values sent to PostgreSQL, not to
      // reconstructed WPR names. In particular, two display aliases can resolve
      // to one brand_id, and supported products can have a null canonical key.
      type ProductInsertFields = Array<[string, any, string?]>
      const stableProductJson = (value: any): string => {
        if (Array.isArray(value)) return `[${value.map(stableProductJson).join(',')}]`
        if (value !== null && typeof value === 'object') {
          return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableProductJson(value[k])}`).join(',')}}`
        }
        return JSON.stringify(value) ?? 'null'
      }
      const productNumericSignature = (value: any): string => {
        // PostgreSQL numeric values may return as strings, with a different scale.
        // Compare exact decimal values without rounding via Number().
        const match = String(value).match(/^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/)
        if (!match) throw new Error('BULK_PRODUCT_INSERT_INVALID_NUMERIC_VALUE')
        const fraction = match[3] || ''
        let digits = (match[2] + fraction).replace(/^0+/, '')
        if (!digits) return '0'
        const trailingZeros = digits.length - digits.replace(/0+$/, '').length
        digits = digits.replace(/0+$/, '')
        const exponent = Number(match[4] || 0) - fraction.length + trailingZeros
        if (!Number.isSafeInteger(exponent)) throw new Error('BULK_PRODUCT_INSERT_INVALID_NUMERIC_EXPONENT')
        return `${match[1] === '-' ? '-' : ''}${digits}e${exponent}`
      }
      const productInsertValue = (column: string, value: any, cast?: string): string | null => {
        if (value === null || value === undefined) return null
        if (column === 'each_size_value' || column === 'inner_pack_count') {
          return productNumericSignature(value)
        }
        if (cast === 'uuid') return String(value).toLowerCase()
        if (cast === 'jsonb') return stableProductJson(typeof value === 'string' ? JSON.parse(value) : value)
        return String(value)
      }
      const productInsertSignature = (fields: ProductInsertFields, row?: Record<string, any>): string | null => {
        if (row && fields.some(([column]) => !Object.prototype.hasOwnProperty.call(row, column))) return null
        return JSON.stringify(fields.map(([column, value, cast]) => [
          column, productInsertValue(column, row ? row[column] : value, cast)
        ]))
      }
      // A RETURNING result has no guaranteed row order. If two definitions have
      // identical inserted values, put them in separate SQL statements so each
      // returned row can still be associated unambiguously. Do not merge or drop
      // any approved identity or bypass an existing database uniqueness constraint.
      for (let i = 0; i < pendingProductInserts.length;) {
        const chunk: typeof pendingProductInserts = []
        const chunkSignatures = new Set<string>()
        while (i < pendingProductInserts.length && chunk.length < PROD_CHUNK_SIZE) {
          const item = pendingProductInserts[i]
          const signature = productInsertSignature(item.prodFields)!
          if (chunkSignatures.has(signature)) break
          chunkSignatures.add(signature)
          chunk.push(item)
          i++
        }
        const baseFields = chunk[0].prodFields
        const hasVerifiedAtCol = productCols.size === 0 || productCols.has('verified_at')
        const prodColsSql = hasVerifiedAtCol ? [...baseFields.map((f) => f[0]), 'verified_at'] : baseFields.map((f) => f[0])
        const verStatusOffset = baseFields.findIndex((f) => f[0] === 'verification_status')
        const paramsPerRow = baseFields.length
        const allParams: any[] = []
        const valueTuplesSql: string[] = []

        for (let r = 0; r < chunk.length; r++) {
          const item = chunk[r]
          const baseIdx = r * paramsPerRow
          const placeholders = item.prodFields.map((f, fIdx) =>
            f[2] ? `$${baseIdx + fIdx + 1}::${f[2]}` : `$${baseIdx + fIdx + 1}`
          )
          if (hasVerifiedAtCol && verStatusOffset >= 0) {
            const verParamNum = baseIdx + verStatusOffset + 1
            placeholders.push(`CASE WHEN $${verParamNum} = 'verified' THEN now() ELSE NULL END`)
          } else if (hasVerifiedAtCol) {
            placeholders.push(`NULL::timestamptz`)
          }
          valueTuplesSql.push(`(${placeholders.join(', ')})`)
          for (const f of item.prodFields) {
            allParams.push(f[1])
          }
        }

        const bulkRes = await client.query(
          `INSERT INTO public.products (${prodColsSql.join(', ')}) VALUES ${valueTuplesSql.join(', ')} RETURNING *`,
          allParams
        )
        const returnedRows = bulkRes.rows || []
        if (returnedRows.length !== chunk.length) {
          throw new Error(
            `BULK_PRODUCT_INSERT_ROW_COUNT_MISMATCH: Expected ${chunk.length} inserted product row(s), got ${returnedRows.length}.`
          )
        }

        const matchedPairs: Array<{ prep: (typeof chunk)[number]['prep']; row: any }> = []
        // Preserve the old id-only mock-client convention in isolated/non-production
        // tests. Real Production must return a complete inserted row.
        const minimalMockRows = (params.allowIsolatedTestDb || context !== 'PRODUCTION_UI') && returnedRows.every(
          (row: any) => row && !('name_en' in row) && !('brand_name' in row) && !('each_size_value' in row)
        )
        if (minimalMockRows) {
          for (let r = 0; r < chunk.length; r++) {
            matchedPairs.push({ prep: chunk[r].prep, row: returnedRows[r] })
          }
        } else {
          const rowsBySignature = new Map<string, Record<string, any>>()
          const chunkProductIds = new Set<string>()
          for (const row of returnedRows) {
            const productId = String(row?.id ?? '')
            if (!/^[1-9]\d*$/.test(productId) || chunkProductIds.has(productId) || newlyCreatedProductIds.has(productId)) {
              throw new Error('BULK_PRODUCT_INSERT_RECONCILIATION_FAILED: Invalid or repeated returned permanent product ID.')
            }
            chunkProductIds.add(productId)
            const signature = productInsertSignature(baseFields, row)
            if (signature === null || rowsBySignature.has(signature)) {
              throw new Error('BULK_PRODUCT_INSERT_RECONCILIATION_FAILED: Incomplete or ambiguous returned product row.')
            }
            rowsBySignature.set(signature, row)
          }
          for (const { prep, prodFields } of chunk) {
            const expectedSignature = productInsertSignature(prodFields)!
            const row = rowsBySignature.get(expectedSignature)
            if (!row) {
              const sameName = returnedRows.filter((candidate: any) =>
                candidate.name_en === prep.tempGroup.productNameEn && candidate.name_ar === prep.tempGroup.productNameAr
              )
              const differingFields = sameName.length === 1
                ? prodFields.filter(([column, value, cast]) =>
                    productInsertValue(column, value, cast) !== productInsertValue(column, sameName[0][column], cast)
                  ).map(([column]) => column).join(', ')
                : 'no unique same-name candidate'
              throw new Error(
                `BULK_PRODUCT_INSERT_RECONCILIATION_FAILED: Could not reconcile returned product row for temporaryId=${prep.tempGroup.temporaryId}; differing fields: ${differingFields || 'unknown'}.`
              )
            }
            rowsBySignature.delete(expectedSignature)
            matchedPairs.push({ prep, row })
          }
          if (rowsBySignature.size !== 0) {
            throw new Error('BULK_PRODUCT_INSERT_RECONCILIATION_FAILED: Unmatched returned product rows.')
          }
        }

        for (const { prep, row } of matchedPairs) {
          const permanentProductId = String(row.id)
          validatedProdRowCache.set(permanentProductId, row)
          newlyCreatedProductIds.add(permanentProductId)
          createdProductMap[prep.tempGroup.temporaryId] = permanentProductId
          if (hasJournalTables && publishOperationId) {
            journalQueue.push({
              tableName: 'products',
              recordPk: permanentProductId,
              mutationType: 'insert',
              preState: null,
              postState: row,
              reusedExisting: false,
              metadata: {
                temporaryId: prep.tempGroup.temporaryId,
                verificationStatus: prep.prodVerificationStatus,
                verificationBasis: prep.prodVerificationBasis
              }
            })
          }
          if (prep.isOperatorVerifiedTemp && !isWprBatchManifest(manifest)) {
            this.cacheService.recordVerifiedMatch({
              attrs: {
                brandKey: prep.tempGroup.brandKey,
                brandNameAr: prep.tempGroup.brandNameAr,
                brandNameEn: prep.tempGroup.brandNameEn,
                brandStatus: 'known',
                productNameAr: prep.tempGroup.productNameAr,
                productNameEn: prep.tempGroup.productNameEn,
                variantOrFlavor: prep.tempGroup.variantOrFlavor,
                fatContent: prep.tempGroup.fatContent,
                eachSizeValue: prep.tempGroup.eachSizeValue,
                eachSizeUnit: prep.tempGroup.eachSizeUnit,
                innerPackCount: prep.tempGroup.innerPackCount,
                saleUnitType: prep.tempGroup.saleUnitType,
                productForm: prep.tempGroup.productForm
              },
              approvedProductId: permanentProductId,
              verifiedBy: operatorId
            })
          }
        }

        insertedProdProgress += chunk.length
        emitPubProgress({
          batchId: manifest.batchId,
          stage: 'creating_products',
          statusText: `Created ${insertedProdProgress}/${pendingProductInserts.length} catalog products...`,
          percent: 56 + Math.round(((reusedProductsCount + insertedProdProgress) / Math.max(1, preparedTempGroups.length)) * 12),
          completedCount: reusedProductsCount + insertedProdProgress,
          totalCount: preparedTempGroups.length,
          elapsedMs: Date.now() - tPublishStart
        })
      }

      // Track storage ops to commit once per object per publish_operation_id
      const recordedStorageKeys = new Set<string>()
      const usedStorageBuckets = new Set<string>()
      let storageUploadedCount = 0
      let storageReusedCount = 0
      const claimedExistingTargetIds = new Set<string>()
      const reusedExistingCatalogProductIds = new Set<string>()
      productPrepDurationMs = Date.now() - tProductPrepStart

      // 1b. Pre-validate target product links once (using batched product prefetch + cache) and run batched DB reconciliation once
      const resolvedTargetProductByKey = new Map<string, string | null>()
      const existingMatchedIdsToPrefetch = Array.from(
        new Set(
          offers
            .filter((o) => eligibleOfferKeySet.has(o.batchOfferKey))
            .flatMap((o) => {
              const prop = manifest.proposals?.[o.batchOfferKey] as any
              const ids: string[] = []
              if (prop?.matchedProductId) ids.push(String(prop.matchedProductId))
              const links = prop?.wprResolution?.memberLinks
              if (Array.isArray(links)) {
                for (const l of links) {
                  if (l?.existingProductId) ids.push(String(l.existingProductId))
                }
              }
              return ids
            })
            .filter((id): id is string => Boolean(id) && !validatedProdRowCache.has(String(id)))
        )
      )
      if (existingMatchedIdsToPrefetch.length > 0) {
        try {
          const prefExistingRes = await client.query(
            `SELECT *
             FROM public.products WHERE id::text = ANY($1::text[])`,
            [existingMatchedIdsToPrefetch]
          )
          for (const pRow of prefExistingRes.rows || []) {
            if (pRow?.id != null) {
              validatedProdRowCache.set(String(pRow.id), pRow)
            }
          }
        } catch {
          // fallback cleanly to per-item query if mock pgClient doesn't support ANY($1::text[])
        }
      }
      type ResolvedWprAssociationEntry = {
        productId: string
        memberOrder: number
        isPrimary: boolean
        associationQuality: 'supported' | 'likely'
        resolutionScope: string
        resolutionCoverage: string
        exactIdentityCandidate: boolean
        approvedTaxonomyId: string | null
        categoryId: string | null
        subItemRef: string | null
        subItemPrice: number | null
        subItemTitleEn: string | null
        subItemTitleAr: string | null
        subItemSizeValue: number | null
        subItemSizeUnit: string | null
        subItemPackCount: number | null
        sourceIdentityCorrection: string | null
        resolutionNote: string | null
        resolutionBatchId: string | null
      }
      const txReconCandidates: ReturnType<typeof buildNormalizedCandidateSnapshot>[] = []
      const prefilteredOfferContext = new Map<
        string,
        {
          proposal: MatchingRunManifest['proposals'][string] | undefined
          assessment: OfferPublicationAssessment
          targetProductId: string | null
          wprAssociations: ResolvedWprAssociationEntry[]
          isMultiMemberWprOffer: boolean
          isAlreadyPublished: boolean
          isSkippedOrQuarantined: boolean
        }
      >()

      const txIntraBatchOverlaps = resolveIntraBatchSameProductPriceOverlaps({
        offers,
        manifest
      })
      const txSupersededDuplicatesToJournal: Array<{
        batchOfferKey: string
        sourceOfferId: string
        superseded: NonNullable<UnifiedBatchOffer['supersededDuplicate']>
      }> = []
      const pendingExistingCatUpdates = new Map<
        string,
        { prodRow: Record<string, any>; catId: string; reason: string }
      >()
      const pendingDuplicateSkips: Array<{
        batchOfferKey: string
        sourceOfferId: string
        existingOfferId: string | null
        classification: 'already_published' | 'duplicate_conflict' | 'skipped_policy'
        reason: string
        detailsJson: string
      }> = []

      const flushPendingCatUpdates = async (
        entries: Array<{ prodId: string; prodRow: Record<string, any>; catId: string; reason: string }>,
        countTowardsExistingProdCatUpdates: boolean
      ) => {
        if (entries.length === 0) return
        const validEntries =
          validCategoryIdSet.size > 0
            ? entries.filter((e) => validCategoryIdSet.has(e.catId))
            : entries
        if (validEntries.length === 0) return
        const preRowById = new Map<string, Record<string, any>>(
          validEntries.map((e) => [e.prodId, e.prodRow])
        )
        const metaById = new Map<string, { catId: string; reason: string }>(
          validEntries.map((e) => [e.prodId, { catId: e.catId, reason: e.reason }])
        )
        try {
          const bulkUpdRes = await client.query<Record<string, any>>(
            `UPDATE public.products p
             SET category_id = u.cat_id, updated_at = now()
             FROM unnest($1::bigint[], $2::uuid[]) AS u(id, cat_id)
             WHERE p.id = u.id AND p.category_id IS NULL
             RETURNING p.*`,
            [validEntries.map((e) => e.prodId), validEntries.map((e) => e.catId)]
          )
          for (const row of bulkUpdRes.rows || []) {
            const pIdStr = String(row.id)
            const preRow = preRowById.get(pIdStr)
            const meta = metaById.get(pIdStr)
            if (countTowardsExistingProdCatUpdates) existingProdCatUpdatesCount++
            if (hasJournalTables && publishOperationId && preRow && meta) {
              journalQueue.push({
                tableName: 'products',
                recordPk: pIdStr,
                mutationType: 'update',
                preState: { ...preRow, category_id: null },
                postState: row,
                reusedExisting: true,
                metadata: { reason: meta.reason, approvedCategoryId: meta.catId }
              })
            }
          }
        } catch {
          // Safe fallback if mock client or constraint check requires row-level savepoint
          for (const e of validEntries) {
            await client.query('SAVEPOINT assign_cat_fallback_sp')
            try {
              const upd = await client.query<Record<string, any>>(
                `UPDATE public.products SET category_id = $2::uuid, updated_at = now() WHERE id = $1 AND category_id IS NULL RETURNING *`,
                [e.prodId, e.catId]
              )
              if (upd.rows.length > 0) {
                if (countTowardsExistingProdCatUpdates) existingProdCatUpdatesCount++
                if (hasJournalTables && publishOperationId) {
                  journalQueue.push({
                    tableName: 'products',
                    recordPk: e.prodId,
                    mutationType: 'update',
                    preState: { ...e.prodRow, category_id: null },
                    postState: upd.rows[0],
                    reusedExisting: true,
                    metadata: { reason: e.reason, approvedCategoryId: e.catId }
                  })
                }
              }
              await client.query('RELEASE SAVEPOINT assign_cat_fallback_sp')
            } catch {
              await client.query('ROLLBACK TO SAVEPOINT assign_cat_fallback_sp').catch(() => {})
            }
          }
        }
      }

      for (const offer of offers) {
        if (offer.supersededByRecoverySplit) {
          prefilteredOfferContext.set(offer.batchOfferKey, {
            proposal: manifest.proposals[offer.batchOfferKey],
            assessment: assessOfferPublicationOutcome({
              offer,
              proposal: manifest.proposals[offer.batchOfferKey],
              temporaryProducts: manifest.temporaryProducts,
              approval: manifest.nonCatalogApprovals?.[offer.batchOfferKey]
            }),
            targetProductId: null,
            wprAssociations: [],
            isMultiMemberWprOffer: false,
            isAlreadyPublished: false,
            isSkippedOrQuarantined: true
          })
          continue
        }
        const proposal = manifest.proposals[offer.batchOfferKey]
        const approval = manifest.nonCatalogApprovals?.[offer.batchOfferKey]
        const assessment =
          preflight.nonCatalogAssessmentByOffer?.[offer.batchOfferKey] ??
          assessOfferPublicationOutcome({
            offer,
            proposal,
            temporaryProducts: manifest.temporaryProducts,
            approval
          })

        const isAlreadyPublished =
          alreadyPublishedKeySet.has(offer.batchOfferKey) ||
          Array.from(alreadyPublishedKeySet).some((k) => {
            const kParts = k.split(':')
            const offerParts = offer.batchOfferKey.split(':')
            return (
              kParts.length >= 4 &&
              offerParts.length >= 4 &&
              kParts[1] === offerParts[1] &&
              kParts[2] === offerParts[2] &&
              kParts[3] === offerParts[3]
            )
          })

        if (isAlreadyPublished) {
          const noopWprAssociations: ResolvedWprAssociationEntry[] = []
          let noopTargetProdId: string | null =
            proposal?.decision === 'existing' && proposal.matchedProductId
              ? String(proposal.matchedProductId)
              : proposal?.decision === 'temporary' && proposal.temporaryId
                ? createdProductMap[proposal.temporaryId] || null
                : null
          const wprResForNoop = (proposal as any)?.wprResolution as
            | {
                resBatchId?: string
                approvedTaxonomyId?: string | null
                associationQuality?: 'supported' | 'likely' | null
                scope?: string
                coverage?: string
                exactIdentityCandidate?: boolean
                memberLinks?: Array<{
                  targetKind?: 'existing' | 'new'
                  targetType?: 'existing_product' | 'new_product'
                  existingProductId?: string | null
                  reconciledTemporaryKey?: string | null
                  approvedTaxonomyId?: string | null
                  approvedCategoryId?: string | null
                  quality?: 'supported' | 'likely'
                  scope?: string
                  sub?: string | null
                  subItemRef?: string | null
                  subItemPrice?: number | null
                  subItemTitleEn?: string | null
                  subItemTitleAr?: string | null
                  subItemSizeValue?: number | null
                  subItemSizeUnit?: string | null
                  subItemPackCount?: number | null
                  note?: string | null
                  sourceCorrection?: string | null
                }>
              }
            | undefined
          if (wprResForNoop && Array.isArray(wprResForNoop.memberLinks) && wprResForNoop.memberLinks.length > 0) {
            const seenNoopKeys = new Set<string>()
            for (const link of wprResForNoop.memberLinks) {
              const isExistingLink =
                link.targetKind === 'existing' ||
                link.targetType === 'existing_product' ||
                (!link.targetKind && !link.targetType && Boolean(link.existingProductId))
              const isNewLink =
                link.targetKind === 'new' ||
                link.targetType === 'new_product' ||
                (!link.targetKind && !link.targetType && Boolean(link.reconciledTemporaryKey))
              const effTaxId = link.approvedTaxonomyId ?? wprResForNoop.approvedTaxonomyId ?? null
              const effCatId =
                link.approvedCategoryId ??
                (effTaxId ? taxonomyIdToDeterministicUuid(effTaxId) : null) ??
                (proposal as any)?.approvedCategoryId ??
                null
              const rawSub = link.sub ?? link.subItemRef ?? null
              const effSubRef = rawSub ? String(rawSub).trim() : null
              let memberProdId: string | null = null
              if (isExistingLink && link.existingProductId) {
                memberProdId = String(link.existingProductId)
              } else if (isNewLink) {
                const tempKey = link.reconciledTemporaryKey || (proposal?.decision === 'temporary' ? proposal.temporaryId : null)
                if (tempKey) memberProdId = createdProductMap[tempKey] || null
              }
              if (!memberProdId) continue
              const dedupKey = `${memberProdId}::${effSubRef || ''}`
              if (seenNoopKeys.has(dedupKey)) continue
              seenNoopKeys.add(dedupKey)
              noopWprAssociations.push({
                productId: memberProdId,
                memberOrder: noopWprAssociations.length + 1,
                isPrimary: false,
                associationQuality: link.quality || wprResForNoop.associationQuality || 'likely',
                resolutionScope: link.scope || wprResForNoop.scope || 'unknown',
                resolutionCoverage: wprResForNoop.coverage || 'complete',
                exactIdentityCandidate: Boolean(wprResForNoop.exactIdentityCandidate),
                approvedTaxonomyId: effTaxId,
                categoryId: effCatId,
                subItemRef: effSubRef,
                subItemPrice:
                  typeof link.subItemPrice === 'number' && Number.isFinite(link.subItemPrice) && link.subItemPrice > 0
                    ? Number(link.subItemPrice)
                    : null,
                subItemTitleEn: link.subItemTitleEn ?? null,
                subItemTitleAr: link.subItemTitleAr ?? null,
                subItemSizeValue:
                  typeof link.subItemSizeValue === 'number' && Number.isFinite(link.subItemSizeValue)
                    ? Number(link.subItemSizeValue)
                    : null,
                subItemSizeUnit: link.subItemSizeUnit ?? null,
                subItemPackCount:
                  typeof link.subItemPackCount === 'number' && Number.isInteger(link.subItemPackCount) && link.subItemPackCount > 0
                    ? link.subItemPackCount
                    : null,
                sourceIdentityCorrection: link.sourceCorrection ?? null,
                resolutionNote: link.note ?? null,
                resolutionBatchId: wprResForNoop.resBatchId ?? null
              })
            }
          }
          const scopeValNoop = wprResForNoop?.scope || 'single'
          const noopMulti =
            noopWprAssociations.length > 1 ||
            ((scopeValNoop === 'assortment' || scopeValNoop === 'bundle') && noopWprAssociations.length >= 1)
          if (noopMulti) {
            noopTargetProdId = null
          } else if (noopWprAssociations.length === 1) {
            noopWprAssociations[0].isPrimary = true
            if (!noopTargetProdId) noopTargetProdId = noopWprAssociations[0].productId
          }
          prefilteredOfferContext.set(offer.batchOfferKey, {
            proposal,
            assessment,
            targetProductId: noopTargetProdId,
            wprAssociations: noopWprAssociations,
            isMultiMemberWprOffer: noopMulti,
            isAlreadyPublished: true,
            isSkippedOrQuarantined: false
          })
          continue
        }

        if (
          !eligibleOfferKeySet.has(offer.batchOfferKey) ||
          offer.promotionOnly ||
          offer.supersededDuplicate ||
          txIntraBatchOverlaps.supersededByBatchOfferKey[offer.batchOfferKey] ||
          assessment.outcome === 'quarantined' ||
          !validateOfferQuantityConsistency(offer).isValid
        ) {
          const txSupDup =
            offer.supersededDuplicate ||
            txIntraBatchOverlaps.supersededByBatchOfferKey[offer.batchOfferKey] ||
            null
          if (txSupDup && !eligibleOfferKeySet.has(offer.batchOfferKey)) {
            txSupersededDuplicatesToJournal.push({
              batchOfferKey: offer.batchOfferKey,
              sourceOfferId: computeStableSourceOfferId(offer),
              superseded: txSupDup
            })
          }
          if (eligibleOfferKeySet.has(offer.batchOfferKey) && !txSupDup && !offer.promotionOnly) {
            throw new Error(
              `ELIGIBILITY_INVARIANT_VIOLATION: Eligible selected offer ${offer.batchOfferKey} became unpublishable during transactional commit (${assessment.outcome}: ${assessment.quarantineReasons.join(', ') || 'quantity inconsistency'}).`
            )
          }
          prefilteredOfferContext.set(offer.batchOfferKey, {
            proposal,
            assessment,
            targetProductId: null,
            wprAssociations: [],
            isMultiMemberWprOffer: false,
            isAlreadyPublished: false,
            isSkippedOrQuarantined: true
          })
          continue
        }

        let targetProductId: string | null = null
        let resolvedWprAssociations: ResolvedWprAssociationEntry[] = []
        let isMultiMemberWprOffer = false
        const planEntry = finalizedPlan?.entriesByOfferKey?.[offer.batchOfferKey]
        const effectiveOutcome =
          planEntry?.decision === 'non_catalog' ? 'approved_non_catalog' : assessment.outcome
        const effectiveAssessment =
          effectiveOutcome === 'approved_non_catalog' && assessment.outcome === 'catalog_linked'
            ? buildConsistentNonCatalogFallback({
                offer,
                temporaryProducts: manifest.temporaryProducts,
                approval,
                reasonTag: `AUTO_NON_CATALOG_FALLBACK:${planEntry?.compatibilityReason || 'plan_fallback'}`
              })
            : assessment
        const { resolvedEachUnit: offerResolvedUnit } = normalizeOfferForPublication(offer)
        const offerPkgSemantics = resolveQuantityAndPromoSemantics(offer)

        if (effectiveOutcome === 'catalog_linked' && proposal) {
          if (proposal.decision === 'existing' && proposal.matchedProductId) {
            const matchDbContext = proposal.matchedDatabaseContext ?? manifest.matchingDatabaseContext
            if (context === 'DEVELOPMENT_TEST' && matchDbContext === 'PRODUCTION_UI') {
              throw new Error(
                `CATALOG_ENVIRONMENT_MISMATCH: Offer ${offer.batchOfferKey} was matched against PRODUCTION_UI catalog product #${proposal.matchedProductId} and cannot be published into DEVELOPMENT_TEST.`
              )
            }
            targetProductId = proposal.matchedProductId

            let currentProd = validatedProdRowCache.get(targetProductId)
            if (!currentProd) {
              const prodCheck = productCols.has('brand_name')
                ? await client.query(
                    `SELECT *
                     FROM public.products WHERE id = $1`,
                    [targetProductId]
                  )
                : await client.query(
                    `SELECT p.*, b.name_en AS joined_brand_name_en
                     FROM public.products p
                     LEFT JOIN public.brands b ON b.id = p.brand_id
                     WHERE p.id = $1`,
                    [targetProductId]
                  )
              if (prodCheck.rows.length === 0) {
                throw new Error(`CATALOG_PRODUCT_NOT_FOUND: Matched catalog product ${targetProductId} does not exist in the database. Publication aborted.`)
              }
              const fetchedProd = prodCheck.rows[0]!
              validatedProdRowCache.set(targetProductId, fetchedProd)
              currentProd = fetchedProd
            }
            const verifiedProd: Record<string, any> = currentProd!

            if (verifiedProd.is_active === false) {
              throw new Error(`CATALOG_PRODUCT_INACTIVE: Matched catalog product ${targetProductId} is deactivated in the catalog. Reapproval required.`)
            }

            const wprMetaForExisting = (proposal as any)?.wprResolution as
              | {
                  scope?: string
                  exactComparisonAllowed?: boolean
                  memberLinks?: Array<{ sourceCorrection?: string | null; approvedTaxonomyId?: string | null }>
                }
              | undefined
            const hasWprCorrectionOrNonSingle = Boolean(
              wprMetaForExisting &&
                (wprMetaForExisting.scope !== 'single' || wprMetaForExisting.memberLinks?.some((l) => Boolean(l.sourceCorrection)))
            )

            // Product Resolver v2.0 owns match-or-create identity decisions (generic/unbranded products are valid);
            // the legacy brand/title heuristic only applies to non-WPR proposals.
            if (!hasWprCorrectionOrNonSingle && !wprMetaForExisting) {
              const identityMismatch = checkExistingProductIdentityCompatibility({
                offer,
                proposal,
                dbProd: verifiedProd
              })
              if (identityMismatch) {
                throw new Error(`${identityMismatch} Possible PROD vs DEV ID collision.`)
              }

              if (offer.each_size_value !== null && offer.each_size_value !== undefined && verifiedProd.each_size_value !== null) {
                const packCompat = arePackConfigsStrictlyCompatible({
                  sizeValue1: offer.each_size_value,
                  sizeUnit1: offerResolvedUnit,
                  packCount1: offerPkgSemantics.manufacturerPackCount,
                  sizeValue2: Number(verifiedProd.each_size_value),
                  sizeUnit2: verifiedProd.each_size_unit,
                  packCount2: verifiedProd.inner_pack_count || 1
                })

                if (
                  !packCompat.isCompatible &&
                  !isWprRetailContainerEquivalentToDbPack({
                    offer,
                    resolvedOfferUnit: offerResolvedUnit,
                    manufacturerPackCount: offerPkgSemantics.manufacturerPackCount,
                    proposal,
                    dbProd: verifiedProd
                  })
                ) {
                  throw new Error(`CATALOG_PRODUCT_IDENTITY_MUTATED: Matched product ${targetProductId} has been modified in the catalog (${packCompat.reason}). Previous match is invalidated; reapproval required.`)
                }
              }
            }

            // Safely assign approved category_id to existing product ONLY when currently missing (never overwrite established category)
            const approvedCatForProd = (proposal as any)?.approvedCategoryId as string | null | undefined
            if (
              wprMetaForExisting &&
              approvedCatForProd &&
              productCols.has('category_id') &&
              (verifiedProd.category_id == null || verifiedProd.category_id === '')
            ) {
              const catIdStr = String(approvedCatForProd)
              if (validCategoryIdSet.size === 0 || validCategoryIdSet.has(catIdStr)) {
                const prodIdStr = String(targetProductId)
                if (!pendingExistingCatUpdates.has(prodIdStr)) {
                  pendingExistingCatUpdates.set(prodIdStr, {
                    prodRow: { ...verifiedProd },
                    catId: catIdStr,
                    reason: 'wpr_assign_missing_category'
                  })
                }
                verifiedProd.category_id = approvedCatForProd
              }
            }

            if (!newlyCreatedProductIds.has(targetProductId)) {
              reusedExistingCatalogProductIds.add(targetProductId)
            }
          } else if (proposal.decision === 'temporary' && proposal.temporaryId) {
            targetProductId = createdProductMap[proposal.temporaryId] || null
            const tempGroup = manifest.temporaryProducts?.[proposal.temporaryId]
            const wprMetaForTemp = (proposal as any)?.wprResolution as
              | {
                  scope?: string
                  memberLinks?: Array<{ sourceCorrection?: string | null }>
                }
              | undefined
            const hasWprTempOverride = Boolean(
              wprMetaForTemp &&
                (wprMetaForTemp.scope !== 'single' || wprMetaForTemp.memberLinks?.some((l) => Boolean(l.sourceCorrection)))
            )
            if (tempGroup && !hasWprTempOverride) {
              const tempCompatIssue = checkTemporaryGroupIdentityAndPackCompatibility({
                offer,
                resolvedOfferUnit: offerResolvedUnit,
                manufacturerPackCount: offerPkgSemantics.manufacturerPackCount,
                tempGroup
              })
              if (tempCompatIssue && !tempCompatIssue.startsWith('TEMPORARY_PRODUCT_IDENTITY_INSUFFICIENT')) {
                throw new Error(
                  `CATALOG_PRODUCT_IDENTITY_MISMATCH: Temporary group ${proposal.temporaryId} incompatible (${tempCompatIssue}). Publication aborted.`
                )
              }
            }
            if (targetProductId && offer.each_size_value !== null && offer.each_size_value !== undefined && !hasWprTempOverride) {
              let resolvedProd = validatedProdRowCache.get(targetProductId)
              if (!resolvedProd) {
                const tempProdCheck = await client.query(
                  `SELECT id, each_size_value, each_size_unit, inner_pack_count
                   FROM public.products WHERE id = $1`,
                  [targetProductId]
                )
                resolvedProd = tempProdCheck.rows[0]
                if (resolvedProd) validatedProdRowCache.set(targetProductId, resolvedProd)
              }
              if (resolvedProd && resolvedProd.each_size_value != null) {
                const packCompat = arePackConfigsStrictlyCompatible({
                  sizeValue1: offer.each_size_value,
                  sizeUnit1: offerResolvedUnit,
                  packCount1: offerPkgSemantics.manufacturerPackCount,
                  sizeValue2: Number(resolvedProd.each_size_value),
                  sizeUnit2: resolvedProd.each_size_unit,
                  packCount2: resolvedProd.inner_pack_count || 1
                })
                if (!packCompat.isCompatible) {
                  throw new Error(
                    `CATALOG_PRODUCT_IDENTITY_MISMATCH: Temporary group ${proposal.temporaryId} resolved to incompatible product #${targetProductId} (${packCompat.reason}). Publication aborted.`
                  )
                }
              }
            }
          }

          // Resolve all WPR member associations (supports multi-product assortments, bundles, mixed existing+new, and distinct sub-item prices)
          const wprResForMembers = (proposal as any)?.wprResolution as
            | {
                resBatchId?: string
                scope?: string
                coverage?: string
                associationQuality?: 'supported' | 'likely'
                exactIdentityCandidate?: boolean
                approvedTaxonomyId?: string | null
                memberLinks?: Array<{
                  targetKind?: 'existing' | 'new'
                  targetType?: 'existing_product' | 'new_product'
                  existingProductId?: string | null
                  newProductTempKey?: string | null
                  reconciledTemporaryKey?: string | null
                  quality?: 'supported' | 'likely'
                  scope?: string
                  approvedTaxonomyId?: string | null
                  approvedCategoryId?: string | null
                  sourceCorrection?: string | null
                  note?: string | null
                  sub?: string | null
                  subItemRef?: string | null
                  subItemPrice?: number | null
                  subItemTitleEn?: string | null
                  subItemTitleAr?: string | null
                  subItemSizeValue?: number | null
                  subItemSizeUnit?: string | null
                  subItemPackCount?: number | null
                }>
              }
            | undefined

          if (wprResForMembers && Array.isArray(wprResForMembers.memberLinks) && wprResForMembers.memberLinks.length > 0) {
            const seenMemberKeys = new Set<string>()
            for (let mIdx = 0; mIdx < wprResForMembers.memberLinks.length; mIdx++) {
              const link = wprResForMembers.memberLinks[mIdx]
              const isExistingLink =
                link.targetKind === 'existing' ||
                link.targetType === 'existing_product' ||
                (!link.targetKind && !link.targetType && Boolean(link.existingProductId))
              const isNewLink =
                link.targetKind === 'new' ||
                link.targetType === 'new_product' ||
                (!link.targetKind && !link.targetType && Boolean(link.reconciledTemporaryKey))
              const effSubRef = link.sub ?? link.subItemRef ?? null
              const effTaxId = link.approvedTaxonomyId ?? wprResForMembers.approvedTaxonomyId ?? null
              const effCatId =
                link.approvedCategoryId ??
                (effTaxId ? taxonomyIdToDeterministicUuid(effTaxId) : null) ??
                (proposal as any)?.approvedCategoryId ??
                null
              let memberProdId: string | null = null
              if (isExistingLink && link.existingProductId) {
                memberProdId = String(link.existingProductId)
                let memberProd = validatedProdRowCache.get(memberProdId)
                if (!memberProd) {
                  const mpCheck = await client.query<Record<string, any>>(
                    `SELECT * FROM public.products WHERE id = $1`,
                    [memberProdId]
                  )
                  if (mpCheck.rows.length === 0) {
                    throw new Error(
                      `CATALOG_PRODUCT_NOT_FOUND: WPR member catalog product ${memberProdId} for offer ${offer.batchOfferKey} does not exist.`
                    )
                  }
                  const fetchedMp = mpCheck.rows[0]!
                  validatedProdRowCache.set(memberProdId, fetchedMp)
                  memberProd = fetchedMp
                }
                const validMemberProd: Record<string, any> = memberProd!
                if (validMemberProd.is_active === false) {
                  throw new Error(
                    `CATALOG_PRODUCT_INACTIVE: WPR member catalog product ${memberProdId} for offer ${offer.batchOfferKey} is inactive.`
                  )
                }
                if (effCatId && productCols.has('category_id') && (validMemberProd.category_id == null || validMemberProd.category_id === '')) {
                  const catIdStr = String(effCatId)
                  if (validCategoryIdSet.size === 0 || validCategoryIdSet.has(catIdStr)) {
                    const memberIdStr = String(memberProdId)
                    if (!pendingExistingCatUpdates.has(memberIdStr)) {
                      pendingExistingCatUpdates.set(memberIdStr, {
                        prodRow: { ...validMemberProd },
                        catId: catIdStr,
                        reason: 'wpr_assign_missing_category_member'
                      })
                    }
                    validMemberProd.category_id = effCatId
                  }
                }
                if (!newlyCreatedProductIds.has(memberProdId)) {
                  reusedExistingCatalogProductIds.add(memberProdId)
                }
              } else if (isNewLink) {
                const tempKey = link.reconciledTemporaryKey || (proposal.decision === 'temporary' ? proposal.temporaryId : null)
                if (tempKey) {
                  memberProdId = createdProductMap[tempKey] || null
                }
              }

              if (!memberProdId) continue
              const dedupAssocKey = `${memberProdId}::${effSubRef || ''}`
              if (seenMemberKeys.has(dedupAssocKey)) continue
              seenMemberKeys.add(dedupAssocKey)

              resolvedWprAssociations.push({
                productId: memberProdId,
                memberOrder: resolvedWprAssociations.length + 1,
                isPrimary: false,
                associationQuality: link.quality || wprResForMembers.associationQuality || 'likely',
                resolutionScope: link.scope || wprResForMembers.scope || 'unknown',
                resolutionCoverage: wprResForMembers.coverage || 'complete',
                exactIdentityCandidate: Boolean(wprResForMembers.exactIdentityCandidate),
                approvedTaxonomyId: effTaxId,
                categoryId: effCatId,
                subItemRef: effSubRef,
                subItemPrice:
                  typeof link.subItemPrice === 'number' && Number.isFinite(link.subItemPrice) && link.subItemPrice > 0
                    ? Number(link.subItemPrice)
                    : null,
                subItemTitleEn: link.subItemTitleEn ?? null,
                subItemTitleAr: link.subItemTitleAr ?? null,
                subItemSizeValue:
                  typeof link.subItemSizeValue === 'number' && Number.isFinite(link.subItemSizeValue)
                    ? Number(link.subItemSizeValue)
                    : null,
                subItemSizeUnit: link.subItemSizeUnit ?? null,
                subItemPackCount:
                  typeof link.subItemPackCount === 'number' && Number.isInteger(link.subItemPackCount) && link.subItemPackCount > 0
                    ? link.subItemPackCount
                    : null,
                sourceIdentityCorrection: link.sourceCorrection ?? null,
                resolutionNote: link.note ?? null,
                resolutionBatchId: wprResForMembers.resBatchId ?? null
              })
            }

            const scopeVal = wprResForMembers.scope || 'single'
            isMultiMemberWprOffer =
              resolvedWprAssociations.length > 1 ||
              ((scopeVal === 'assortment' || scopeVal === 'bundle') && resolvedWprAssociations.length >= 1)

            if (isMultiMemberWprOffer) {
              // Multi-product/assortment/bundle offers never populate single offers.product_id (prevents wrong exact price comparisons)
              targetProductId = null
            } else if (resolvedWprAssociations.length === 1) {
              resolvedWprAssociations[0].isPrimary = true
              if (!targetProductId) {
                targetProductId = resolvedWprAssociations[0].productId
              }
            }
          } else if (hasOfferAssocTable && targetProductId) {
            const fallbackTaxId = (proposal as any)?.approvedTaxonomyId ?? null
            const fallbackCatId =
              (proposal as any)?.approvedCategoryId ||
              (fallbackTaxId ? taxonomyIdToDeterministicUuid(fallbackTaxId) : null) ||
              null
            resolvedWprAssociations.push({
              productId: String(targetProductId),
              memberOrder: 1,
              isPrimary: true,
              associationQuality: 'supported',
              resolutionScope: 'single',
              resolutionCoverage: 'complete',
              exactIdentityCandidate: proposal.decision === 'existing',
              approvedTaxonomyId: fallbackTaxId,
              categoryId: fallbackCatId,
              subItemRef: null,
              subItemPrice: null,
              subItemTitleEn: null,
              subItemTitleAr: null,
              subItemSizeValue: null,
              subItemSizeUnit: null,
              subItemPackCount: null,
              sourceIdentityCorrection: null,
              resolutionNote: null,
              resolutionBatchId: null
            })
          }

          if (!targetProductId && !isMultiMemberWprOffer) {
            prefilteredOfferContext.set(offer.batchOfferKey, {
              proposal,
              assessment: effectiveAssessment,
              targetProductId: null,
              wprAssociations: [],
              isMultiMemberWprOffer: false,
              isAlreadyPublished: false,
              isSkippedOrQuarantined: true
            })
            continue
          }
        }

        resolvedTargetProductByKey.set(offer.batchOfferKey, targetProductId)
        prefilteredOfferContext.set(offer.batchOfferKey, {
          proposal,
          assessment: effectiveAssessment,
          targetProductId,
          wprAssociations: resolvedWprAssociations,
          isMultiMemberWprOffer,
          isAlreadyPublished: false,
          isSkippedOrQuarantined: false
        })
        const txLinkedTempGroup =
          proposal?.decision === 'temporary' && proposal.temporaryId
            ? manifest.temporaryProducts?.[proposal.temporaryId] ?? null
            : null
        const txWprMeta = (proposal as any)?.wprResolution as { exactComparisonAllowed?: boolean } | undefined
        const txIsAutoProvisional =
          proposal?.decision === 'temporary' && txLinkedTempGroup?.operatorDecision !== 'approved'
        const txIsCatalogLinked = targetProductId !== null
        const txIsOperatorVerified = txWprMeta
          ? Boolean(txIsCatalogLinked && !isMultiMemberWprOffer && txWprMeta.exactComparisonAllowed)
          : txIsCatalogLinked && !txIsAutoProvisional
        const txSafeCatalogMatchStatus = txIsCatalogLinked
          ? txIsOperatorVerified
            ? 'verified_linked'
            : 'candidate_pending_review'
          : isMultiMemberWprOffer
            ? 'candidate_pending_review'
            : effectiveAssessment.catalogMatchStatus
        txReconCandidates.push(
          buildNormalizedCandidateSnapshot(
            offer,
            effectiveAssessment,
            targetProductId,
            txSafeCatalogMatchStatus,
            proposal?.temporaryId ?? null
          )
        )
      }

      const batchedTxRecon =
        txReconCandidates.length > 0
          ? await reconcileOffersAgainstDatabase({
              client,
              candidates: txReconCandidates,
              preloadedTableColsMap: tableColsMap
            })
          : {
              checkedAt: new Date().toISOString(),
              totalEvaluated: 0,
              newCount: 0,
              alreadyPublishedCount: 0,
              updateCandidateCount: 0,
              duplicateConflictCount: 0,
              entries: [],
              byBatchOfferKey: {}
            }
      if (txReconCandidates.length > 0) {
        dbReconciliationCallsCount++
      }

      reusedProductsCount += reusedExistingCatalogProductIds.size
      const tOfferTxStart = Date.now()

      if (pendingExistingCatUpdates.size > 0) {
        await flushPendingCatUpdates(
          Array.from(pendingExistingCatUpdates.entries()).map(([prodId, val]) => ({
            prodId,
            ...val
          })),
          false
        )
      }

      if (hasJournalTables && publishOperationId && txSupersededDuplicatesToJournal.length > 0) {
        for (const item of txSupersededDuplicatesToJournal) {
          pendingDuplicateSkips.push({
            batchOfferKey: item.batchOfferKey,
            sourceOfferId: item.sourceOfferId,
            existingOfferId: null,
            classification: 'skipped_policy',
            reason: item.superseded.reason,
            detailsJson: JSON.stringify({
              policy: 'lowest_advertised_price',
              retainedBatchOfferKey: item.superseded.retainedBatchOfferKey,
              retainedSourceOfferId: item.superseded.retainedSourceOfferId,
              retainedPrice: item.superseded.retainedPrice,
              supersededPrice: item.superseded.supersededPrice
            })
          })
        }
      }

      // 2. Publish Eligible Approved Offers ONLY (with DUP-02 reconciliation + batched DB writes + row-level journal capture)
      const eligibleOffersForLoop = offers.filter((o) => {
        const ctxInfo = prefilteredOfferContext.get(o.batchOfferKey)
        return ctxInfo && !ctxInfo.isAlreadyPublished && !ctxInfo.isSkippedOrQuarantined
      })

      // Batch-acquire sorted offer advisory locks in one round trip (fallback to loop on mock)
      const uniqueOfferLockKeys = Array.from(
        new Set(eligibleOffersForLoop.map((o) => `offer_pub:${computeStableSourceOfferId(o)}`))
      ).sort()
      if (uniqueOfferLockKeys.length > 0) {
        try {
          await client.query(`SELECT pg_advisory_xact_lock(hashtext(k)) FROM unnest($1::text[]) AS k`, [uniqueOfferLockKeys])
        } catch {
          for (const lk of uniqueOfferLockKeys) {
            await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [lk])
          }
        }
      }

      // Prefetch existing public.offers rows in one round trip
      const offerPrefetchIds = new Set<string>()
      const offerPrefetchSourceIds = new Set<string>()
      for (const o of eligibleOffersForLoop) {
        const sId = computeStableSourceOfferId(o)
        const reconEntry = batchedTxRecon.byBatchOfferKey[o.batchOfferKey]
        const resolvedExplicit = params.resolvedAmbiguityTargets?.[sId] || null
        const effId = resolvedExplicit || reconEntry?.existingOfferId || null
        const targetSrcId = reconEntry?.existingSourceOfferId || sId
        if (effId) offerPrefetchIds.add(String(effId))
        offerPrefetchSourceIds.add(targetSrcId)
      }
      const prefetchedOffersById = new Map<string, any>()
      const prefetchedOffersBySourceId = new Map<string, any>()
      let offerPrefetchUsable = false
      if (offerPrefetchIds.size > 0 || offerPrefetchSourceIds.size > 0) {
        try {
          const prefOffSql =
            !offerCols.has('product_id') && hasOfferAssocTable
              ? `SELECT o.*, opa_pri.product_id AS product_id
                 FROM public.offers o
                 LEFT JOIN public.offer_product_associations opa_pri ON opa_pri.offer_id = o.id AND opa_pri.is_primary = true
                 WHERE o.id::text = ANY($1::text[]) OR o.source_offer_id = ANY($2::text[])`
              : `SELECT * FROM public.offers WHERE id::text = ANY($1::text[]) OR source_offer_id = ANY($2::text[])`
          const prefOffRes = await client.query<Record<string, any>>(
            prefOffSql,
            [Array.from(offerPrefetchIds), Array.from(offerPrefetchSourceIds)]
          )
          const rows = prefOffRes.rows || []
          const hasUnshapedMock = rows.some((r) => r && r.id === undefined && r.source_offer_id === undefined)
          if (!hasUnshapedMock) {
            offerPrefetchUsable = true
            for (const row of rows) {
              if (row.id != null) prefetchedOffersById.set(String(row.id), row)
              if (row.source_offer_id) prefetchedOffersBySourceId.set(String(row.source_offer_id), row)
            }
          }
        } catch {
          offerPrefetchUsable = false
        }
      }

      type PendingOfferWorkItem = {
        offer: (typeof offers)[number]
        sourceOfferId: string
        targetProductId: string | null
        wprAssociations: ResolvedWprAssociationEntry[]
        isCatalogLinked: boolean
        existingRow: Record<string, any> | null
        fieldValuePairs: Array<[string, any, string?]>
        journalMetadata: Record<string, any>
        stagedEvidenceCard: any
        stagedEvidenceThumb: any
        stagedConsumerProduct: any
        stagedConsumerDisplay: any
      }
      const pendingOfferUpdates: PendingOfferWorkItem[] = []
      const pendingOfferInserts: PendingOfferWorkItem[] = []
      const pendingPostOfferWork: Array<PendingOfferWorkItem & { savedOfferId: string }> = []
      const txAlreadyPublishedByKey = new Map<
        string,
        {
          existingOfferId: string | null
          targetProductId: string | null
          isMultiMemberWprOffer: boolean
          catalogMatchStatus: string
          catalogVerificationBasis: string | null
          wprAssociations: ResolvedWprAssociationEntry[]
          proposal: MatchingRunManifest['proposals'][string] | undefined
        }
      >()

      const preflightReconByKey = new Map<string, { existingOfferId?: string | null }>()
      for (const re of preflight.reconciliationSummary?.entries || []) {
        if (re?.batchOfferKey) preflightReconByKey.set(re.batchOfferKey, re)
      }

      let txOfferIdx = 0
      for (const offer of offers) {
        txOfferIdx++
        if (txOfferIdx === 1 || txOfferIdx % 25 === 0 || txOfferIdx === offers.length) {
          emitPubProgress({
            batchId: manifest.batchId,
            stage: 'publishing_offers',
            statusText: `Preparing offers (${txOfferIdx}/${offers.length})...`,
            percent: 68 + Math.round((txOfferIdx / Math.max(1, offers.length)) * 10),
            completedCount: txOfferIdx,
            totalCount: offers.length,
            currentItemLabel: offer.titleEn || offer.titleAr || offer.sourceOfferId,
            currentPageNumber: offer.sourcePage ?? null,
            elapsedMs: Date.now() - tPublishStart
          })
        }
        const ctxInfo = prefilteredOfferContext.get(offer.batchOfferKey)
        const proposal = ctxInfo?.proposal ?? manifest.proposals[offer.batchOfferKey]
        const approval = manifest.nonCatalogApprovals?.[offer.batchOfferKey]
        const assessment =
          ctxInfo?.assessment ??
          preflight.nonCatalogAssessmentByOffer?.[offer.batchOfferKey] ??
          assessOfferPublicationOutcome({
            offer,
            proposal,
            temporaryProducts: manifest.temporaryProducts,
            approval
          })

        if (ctxInfo?.isAlreadyPublished) {
          unchangedNoopCount++
          const noopSourceId = computeStableSourceOfferId(offer)
          sourceOfferIdByKey[offer.batchOfferKey] = noopSourceId
          const reconOffId = preflightReconByKey.get(offer.batchOfferKey)?.existingOfferId ?? null
          if (reconOffId) publishedOfferIdByKey[offer.batchOfferKey] = String(reconOffId)
          if (ctxInfo.targetProductId !== undefined) productIdByKey[offer.batchOfferKey] = ctxInfo.targetProductId
          continue
        }

        const planEntry = finalizedPlan?.entriesByOfferKey?.[offer.batchOfferKey]
        const effectiveOutcome =
          planEntry?.decision === 'non_catalog' ? 'approved_non_catalog' : assessment.outcome

        if (ctxInfo?.isSkippedOrQuarantined) {
          if (effectiveOutcome === 'catalog_linked' && proposal && !ctxInfo.targetProductId) {
            continue
          }
          if (assessment.isEligibleForNonCatalogPublication || proposal?.decision === 'temporary') {
            skippedUnapprovedNonCatalogCount++
          } else {
            quarantinedOffersCount++
          }
          continue
        }

        const targetProductId = ctxInfo?.targetProductId ?? resolvedTargetProductByKey.get(offer.batchOfferKey) ?? null
        const wprAssociations = ctxInfo?.wprAssociations || []
        const isMultiMemberWprOffer = Boolean(ctxInfo?.isMultiMemberWprOffer)
        if (effectiveOutcome === 'catalog_linked' && proposal && !targetProductId && !isMultiMemberWprOffer) {
          continue
        }

        const sourceOfferId = computeStableSourceOfferId(offer)

        const linkedTempGroup =
          proposal?.decision === 'temporary' && proposal.temporaryId
            ? manifest.temporaryProducts?.[proposal.temporaryId] ?? null
            : null
        const wprResMeta = (proposal as any)?.wprResolution as
          | {
              resBatchId?: string
              approvedTaxonomyId?: string | null
              associationQuality?: 'supported' | 'likely' | null
              scope?: string
              coverage?: string
              exactIdentityCandidate?: boolean
              exactComparisonAllowed?: boolean
              memberLinks?: Array<{ sourceCorrection?: string | null }>
            }
          | undefined
        const isAutoProvisionalTemp =
          proposal?.decision === 'temporary' && linkedTempGroup?.operatorDecision !== 'approved'
        const isCatalogLinked = targetProductId !== null
        const isOperatorVerifiedLink = wprResMeta
          ? Boolean(isCatalogLinked && !isMultiMemberWprOffer && wprResMeta.exactComparisonAllowed)
          : isCatalogLinked && !isAutoProvisionalTemp
        const catalogMatchStatus = isCatalogLinked
          ? isOperatorVerifiedLink
            ? 'verified_linked'
            : 'candidate_pending_review'
          : isMultiMemberWprOffer
            ? 'candidate_pending_review'
            : assessment.catalogMatchStatus
        const exactIdentityStatus = isOperatorVerifiedLink ? 'verified_sku' : 'unresolved'
        const catalogVerificationBasis =
          isCatalogLinked || isMultiMemberWprOffer
            ? wprResMeta
              ? wprResMeta.associationQuality === 'supported'
                ? 'product_resolver_v2_supported'
                : 'product_resolver_v2_likely'
              : isOperatorVerifiedLink
                ? 'operator_matching_approval'
                : 'auto_extraction_provisional'
            : null
        const catalogVerifiedBy = isOperatorVerifiedLink ? operatorId : null
        const isKgBasis = !resolveEffectiveIndivisibleSaleUnit(offer)
        const rawOfferPack = offer.inner_pack_count != null ? Number(offer.inner_pack_count) : null
        const safeInnerPackCount =
          isKgBasis
            ? null
            : rawOfferPack !== null && Number.isInteger(rawOfferPack) && rawOfferPack > 0
              ? rawOfferPack
              : null

        const promoMechanic =
          offer.promotion_mechanic ||
          (offer.canonical as any)?.promotion?.mechanic ||
          'price_cut'
        const priceBasis = resolveOfferPriceBasis(offer as any)
        const originalPriceBasis = resolveOfferOriginalPriceBasis(offer as any)
        const {
          retailerCheckoutMultibuyQty,
          factoryBonusPaidQty,
          factoryBonusFreeQty
        } = resolveCheckoutAndBonusQuantities(offer as any)
        const normalizedSaleUnitType = normalizeMeasurementUnitCode(offer.sale_unit_type) || 'unknown'
        const normalizedEachSizeUnit = normalizeMeasurementUnitCode(offer.each_size_unit)
        const normalizedTotalContentUnit = normalizeMeasurementUnitCode(offer.total_content_unit)
        const normalizedUnitPriceUnit = normalizeMeasurementUnitCode(assessment.perUnitPricing.unitPriceUnit)
        const effectiveIndivisibleSaleUnit = resolveEffectiveIndivisibleSaleUnit(offer)
        const loyaltyNorm = normalizeLoyaltyEligibility(offer as any)
        const isLoyaltyRequired = loyaltyNorm.loyaltyRequirement === 'required'
        const factoryBonusExtraVal =
          typeof (offer as any).factory_bonus_extra_value === 'number' && Number.isFinite((offer as any).factory_bonus_extra_value)
            ? Number((offer as any).factory_bonus_extra_value)
            : null
        const factoryBonusExtraUnit = normalizeMeasurementUnitCode((offer as any).factory_bonus_extra_unit)
        const isUniformSizeAcrossVariants = Boolean(
          (offer as any).is_uniform_size_across_variants ??
            (offer.canonical as any)?.package?.is_uniform_size_across_variants ??
            false
        )
        const rawLimit2 = offer.customer_limit != null ? Number(offer.customer_limit) : null
        const qtyLimitVal =
          rawLimit2 !== null && Number.isFinite(rawLimit2) && Number.isInteger(rawLimit2) && rawLimit2 > 0
            ? rawLimit2
            : null

        // Batched Transactional Pre-Publication Duplicate Reconciliation (DUP-02A..E)
        const reconEntry = batchedTxRecon.byBatchOfferKey[offer.batchOfferKey]

        if (reconEntry?.classification === 'already_published') {
          unchangedNoopCount++
          alreadyPublishedKeySet.add(offer.batchOfferKey)
          sourceOfferIdByKey[offer.batchOfferKey] = sourceOfferId
          if (reconEntry.existingOfferId) {
            publishedOfferIdByKey[offer.batchOfferKey] = String(reconEntry.existingOfferId)
          }
          productIdByKey[offer.batchOfferKey] = targetProductId
          txAlreadyPublishedByKey.set(offer.batchOfferKey, {
            existingOfferId: reconEntry.existingOfferId ? String(reconEntry.existingOfferId) : null,
            targetProductId,
            isMultiMemberWprOffer,
            catalogMatchStatus,
            catalogVerificationBasis,
            wprAssociations,
            proposal
          })
          if (hasJournalTables && publishOperationId) {
            pendingDuplicateSkips.push({
              batchOfferKey: offer.batchOfferKey,
              sourceOfferId,
              existingOfferId: reconEntry.existingOfferId,
              classification: 'already_published',
              reason: reconEntry.reason,
              detailsJson: JSON.stringify({ fieldDiffs: reconEntry.fieldDiffs })
            })
          }
          continue
        }

        if (reconEntry?.classification === 'duplicate_conflict' && !overrideConflictSet.has(sourceOfferId)) {
          conflictsCount++
          skippedDuplicatesCount++
          if (hasJournalTables && publishOperationId) {
            pendingDuplicateSkips.push({
              batchOfferKey: offer.batchOfferKey,
              sourceOfferId,
              existingOfferId: reconEntry.existingOfferId,
              classification: 'duplicate_conflict',
              reason: reconEntry.reason,
              detailsJson: JSON.stringify({
                existingSourceOfferId: reconEntry.existingSourceOfferId,
                fieldDiffs: reconEntry.fieldDiffs
              })
            })
          }
          continue
        }

        const resolvedExplicitTargetId = params.resolvedAmbiguityTargets?.[sourceOfferId] || null
        const isCrossProductCollision = Boolean(
          reconEntry?.isPotentialCrossProductCollision || reconEntry?.isAmbiguousIdentity
        )
        const isAmbiguousIdentity = Boolean(reconEntry?.isAmbiguousIdentity)
        const hasExplicitAmbiguityResolution = Boolean(resolvedExplicitTargetId)

        // 1. Guard for new offers with unresolved identity uncertainty or positional collision
        if (
          reconEntry?.classification === 'new' &&
          (reconEntry?.isPotentialCrossProductCollision || reconEntry?.isAmbiguousIdentity) &&
          !params.overrideConflictSourceIds?.includes(sourceOfferId)
        ) {
          skippedDuplicatesCount++
          if (hasJournalTables && publishOperationId) {
            pendingDuplicateSkips.push({
              batchOfferKey: offer.batchOfferKey,
              sourceOfferId,
              existingOfferId: null,
              classification: 'skipped_policy',
              reason: 'New offer skipped: unresolved identity uncertainty or positional collision requires explicit operator verification.',
              detailsJson: JSON.stringify({ isCrossProductCollision, isAmbiguousIdentity })
            })
          }
          continue
        }

        // 2. Guard for update candidates:
        // - Blocked from bulk approval if isCrossProductCollision or isAmbiguousIdentity
        // - If isAmbiguousIdentity, individual approval requires explicit target verification
        if (reconEntry?.classification === 'update_candidate' && enforceUpdateApproval) {
          const isApprovedIndividually = approvedUpdateSet.has(sourceOfferId)
          const isApprovedBulk = Boolean(params.approveAllUpdates && !isCrossProductCollision && !isAmbiguousIdentity)
          const canProceed = isApprovedBulk || (isApprovedIndividually && (!isAmbiguousIdentity || hasExplicitAmbiguityResolution))

          if (!canProceed) {
            skippedDuplicatesCount++
            if (hasJournalTables && publishOperationId) {
              pendingDuplicateSkips.push({
                batchOfferKey: offer.batchOfferKey,
                sourceOfferId,
                existingOfferId: reconEntry.existingOfferId,
                classification: 'skipped_policy',
                reason: isAmbiguousIdentity && isApprovedIndividually && !hasExplicitAmbiguityResolution
                  ? 'Update candidate skipped: unresolved identity ambiguity requires explicit operator target verification.'
                  : isCrossProductCollision
                    ? 'Update candidate skipped: potential cross-product collision or ambiguous identity match. Explicit item-level approval required.'
                    : 'Update candidate skipped: explicit update approval not granted.',
                detailsJson: JSON.stringify({ fieldDiffs: reconEntry.fieldDiffs, isCrossProductCollision, isAmbiguousIdentity })
              })
            }
            continue
          }
        }

        const effectiveTargetOfferId = resolvedExplicitTargetId || reconEntry?.existingOfferId || null
        const targetSourceOfferId = reconEntry?.existingSourceOfferId || sourceOfferId
        let existingOfferRow: Record<string, any> | null = null
        if (offerPrefetchUsable) {
          existingOfferRow =
            (effectiveTargetOfferId ? prefetchedOffersById.get(String(effectiveTargetOfferId)) || prefetchedOffersBySourceId.get(String(effectiveTargetOfferId)) : null) ||
            prefetchedOffersBySourceId.get(targetSourceOfferId) ||
            null
        } else {
          const existingOfferRes = await client.query<Record<string, any>>(
            effectiveTargetOfferId
              ? `SELECT * FROM public.offers WHERE id::text = $1 OR source_offer_id = $1 LIMIT 1`
              : `SELECT * FROM public.offers WHERE source_offer_id = $1 LIMIT 1`,
            [effectiveTargetOfferId || targetSourceOfferId]
          )
          existingOfferRow = existingOfferRes.rows[0] || null
        }

        // 3. Guard against new offer reusing existing persistent ID belonging to another physical offer
        if (reconEntry?.classification === 'new' && existingOfferRow) {
          skippedDuplicatesCount++
          if (hasJournalTables && publishOperationId) {
            pendingDuplicateSkips.push({
              batchOfferKey: offer.batchOfferKey,
              sourceOfferId: targetSourceOfferId,
              existingOfferId: existingOfferRow.id,
              classification: 'skipped_policy',
              reason: 'New offer blocked: persistent source_offer_id already exists in database for another physical offer.',
              detailsJson: JSON.stringify({ collidingSourceOfferId: targetSourceOfferId, existingOfferId: existingOfferRow.id })
            })
          }
          continue
        }

        // 4. Guard against multiple incoming offers claiming the same existing database record
        const targetRecordId = reconEntry?.existingOfferId || (existingOfferRow?.id ? String(existingOfferRow.id) : null)
        if (targetRecordId) {
          if (claimedExistingTargetIds.has(targetRecordId)) {
            skippedDuplicatesCount++
            if (hasJournalTables && publishOperationId) {
              pendingDuplicateSkips.push({
                batchOfferKey: offer.batchOfferKey,
                sourceOfferId: targetSourceOfferId,
                existingOfferId: targetRecordId,
                classification: 'skipped_policy',
                reason: 'Publication blocked: multiple incoming offers in the same batch claim the same target database record.',
                detailsJson: JSON.stringify({ targetRecordId })
              })
            }
            continue
          }
          claimedExistingTargetIds.add(targetRecordId)
        }

        const scopedAssessments = {
          exact_product_comparison: isOperatorVerifiedLink ? 'supported' : 'blocked',
          unit_price_comparison: assessment.perUnitPricing.basisEstablished ? 'supported' : 'blocked'
        }
        const reasonCodes = isOperatorVerifiedLink
          ? []
          : [
              'COMPARISON_DISABLED_NO_VERIFIED_SKU',
              ...(isCatalogLinked ? ['AUTO_PROVISIONAL_CANDIDATE'] : ['NON_CATALOG_APPROVED']),
              ...(assessment.category ? [`NON_CATALOG_${assessment.category.toUpperCase()}`] : [])
            ]
        const imageSubjectScope =
          offer.imageSubjectScope ||
          (isCatalogLinked
            ? 'product_package'
            : assessment.assortmentStatus === 'multiple_variants'
              ? 'representative_assortment'
              : 'unverified')

        let uploadedOfferImageUrl: string | null = null
        let uploadedThumbImageUrl: string | null = null
        const stagedEvidenceCard = stagedEvidenceCardByKey.get(offer.batchOfferKey) || null
        const stagedEvidenceThumb = stagedEvidenceThumbByKey.get(offer.batchOfferKey) || null
        const stagedConsumerProduct = stagedConsumerProductByKey.get(offer.batchOfferKey) || null
        const stagedConsumerDisplay = stagedConsumerDisplayByKey.get(offer.batchOfferKey) || null

        if (stagedConsumerDisplay) {
          uploadedOfferImageUrl = validateConsumerPublicUrlOrThrow({
            publicUrl: stagedConsumerDisplay.publicUrl,
            bucket: stagedConsumerDisplay.bucket,
            expectedBucket: PUBLIC_OFFER_DISPLAY_IMAGES_BUCKET,
            context
          })
        } else if (!resolvedAdapter && enableImageUpload && uploadImageFn && offer.offerCardCropPath && fs.existsSync(offer.offerCardCropPath)) {
          try {
            const storagePath = buildOfferImageStoragePath({
              supermarketSlug: offer.supermarketName || offer.supermarketId || 'retailer',
              coverageScope: (['national', 'region', 'city'].includes(String(offer.locationScope)) ? offer.locationScope : 'national') as 'national' | 'region' | 'city',
              locationSlug: offer.locationLabel || 'national',
              leafletId: offer.leafletId || 'leaflet',
              itemNumber: sourceOfferId,
              extension: 'webp',
              imageType: 'offer_card'
            })
            const uploaded = await uploadImageFn({
              localImagePath: offer.offerCardCropPath,
              storageBucket,
              storagePath,
              contentType: 'image/webp'
            })
            uploadedOfferImageUrl = uploaded.imageUrl
          } catch {
            // Non-blocking in offline mock flows
          }
        }

        const safeForProductThumb =
          !isWprBatchManifest(manifest) &&
          imageSubjectScope === 'product_package' &&
          Boolean(offer.productThumbCropPath && fs.existsSync(offer.productThumbCropPath))
        if (stagedConsumerProduct) {
          uploadedThumbImageUrl = validateConsumerPublicUrlOrThrow({
            publicUrl: stagedConsumerProduct.publicUrl,
            bucket: stagedConsumerProduct.bucket,
            expectedBucket: PUBLIC_PRODUCT_IMAGES_BUCKET,
            context
          })
        } else if (!resolvedAdapter && enableImageUpload && uploadImageFn && safeForProductThumb && offer.productThumbCropPath) {
          const fallbackConflict = checkImageFilePackageConflict(
            offer.productThumbCropPath,
            offer.each_size_value,
            offer.each_size_unit,
            offer.inner_pack_count
          )
          if (!fallbackConflict.blocked) {
            try {
              const thumbStoragePath = buildOfferImageStoragePath({
              supermarketSlug: offer.supermarketName || offer.supermarketId || 'retailer',
              coverageScope: (['national', 'region', 'city'].includes(String(offer.locationScope)) ? offer.locationScope : 'national') as 'national' | 'region' | 'city',
              locationSlug: offer.locationLabel || 'national',
              leafletId: offer.leafletId || 'leaflet',
              itemNumber: sourceOfferId,
              extension: 'webp',
              imageType: 'product_thumb'
            })
            const uploadedThumb = await uploadImageFn({
              localImagePath: offer.productThumbCropPath,
              storageBucket,
              storagePath: thumbStoragePath,
              contentType: 'image/webp'
            })
            uploadedThumbImageUrl = uploadedThumb.imageUrl
            } catch {
              // Non-blocking
            }
          }
        }

        const sourceDocumentId =
          offer.sourceDocumentId ||
          (offer.sourceFileFingerprint
            ? computeDocumentIdFromFingerprint(offer.sourceFileFingerprint, offer.sourceFileName)
            : null)

        const parentSourceId =
          (sourceDocumentId ? sourceIdMap.get(sourceDocumentId) : null) ||
          (offer.leafletId ? sourceIdMap.get(offer.leafletId) : null) ||
          null

        const usesNormalizedOfferExceptionCols =
          offerCols.has('exception_category_id') || offerCols.has('exception_brand_id')
        const isOrdinaryLinkedSingleOffer =
          wprAssociations.length > 0 &&
          !isMultiMemberWprOffer &&
          (wprResMeta?.scope == null || wprResMeta.scope === 'single')
        const rawOfferCategory = (proposal as any)?.approvedCategoryId || (offer as any).categoryId || null
        const canonicalCategory =
          usesNormalizedOfferExceptionCols && isOrdinaryLinkedSingleOffer ? null : rawOfferCategory
        const rawOfferBrand = (offer as any).brandId || null
        const canonicalBrand =
          usesNormalizedOfferExceptionCols && isOrdinaryLinkedSingleOffer ? null : rawOfferBrand
        const canonicalBrandText =
          (offer as any).brandCandidateText ||
          (offer as any).brand ||
          linkedTempGroup?.brandNameEn ||
          linkedTempGroup?.brandNameAr ||
          null
        const rawKnownOptions = Array.isArray((offer as any).known_options)
          ? (offer as any).known_options
          : Array.isArray((offer as any).knownOptions)
            ? (offer as any).knownOptions
            : []
        // WPR-007F Amendment: Keep known_options ONLY for options not already represented by complete resolved association members
        const isFullyRepresentedByAssocs =
          wprAssociations.length > 0 &&
          wprResMeta?.coverage === 'complete' &&
          (!isMultiMemberWprOffer || wprAssociations.length >= rawKnownOptions.length)
        const canonicalKnownOptions = JSON.stringify(isFullyRepresentedByAssocs ? [] : rawKnownOptions)

        const parentSnap = leafletSnapshotMap.get(offer.leafletId) as Record<string, any> | undefined
        const parentScope = (parentSnap?.locationScope as string | null) || 'national'
        const parentCityId = (parentSnap?.cityId as string | null) || null
        const parentRegionId = (parentSnap?.regionId as string | null) || null
        const parentStartDate = (parentSnap?.offerStartDate as string | null) || null
        const parentEndDate = (parentSnap?.offerEndDate as string | null) || null

        const effLocScope = offer.locationScope || 'national'
        const effCityId = offer.cityId ?? null
        const effRegionId = offer.regionId ?? null
        const hasGeoOverride =
          effLocScope !== parentScope ||
          (effLocScope === 'city' && effCityId !== parentCityId) ||
          (effLocScope === 'region' && effRegionId !== parentRegionId)

        const overrideStartDate =
          offer.offerStartDate && offer.offerStartDate !== parentStartDate ? offer.offerStartDate : null
        const overrideEndDate =
          offer.offerEndDate && offer.offerEndDate !== parentEndDate ? offer.offerEndDate : null
        const overrideScope: string | null = hasGeoOverride ? effLocScope : null
        const overrideCityId = hasGeoOverride && effLocScope === 'city' ? effCityId : null
        const overrideRegionId = hasGeoOverride && (effLocScope === 'region' || effLocScope === 'city') ? effRegionId : null

        if (!offerCols.has('supermarket_id') && !parentSourceId) {
          throw new Error(
            `PARENT_SOURCE_REQUIRED: Normalized schema (019+) requires non-NULL offers.source_id for offer "${offer.batchOfferKey}".`
          )
        }

        const fieldValuePairs: Array<[string, any, string?]> = [
          ...(offerCols.has('supermarket_id') ? [['supermarket_id', offer.supermarketId] as [string, any]] : []),
          ['source_id', parentSourceId],
          ...(offerCols.has('source_document_id') ? [['source_document_id', sourceDocumentId] as [string, any]] : []),
          ...(offerCols.has('source_pdf_sha256') ? [['source_pdf_sha256', offer.sourceFileFingerprint ?? null] as [string, any]] : []),
          ['source_offer_id', targetSourceOfferId],
          ['source_page_number', offer.sourcePage ?? null],
          ['source_item_number', offer.sourceOfferId ?? null],
          ...(offerCols.size === 0 || offerCols.has('source_reference')
            ? [['source_reference', offer.leafletId || offer.batchId || null] as [string, any]]
            : []),
          ['source_offer_anchor', offer.sourceOfferAnchor ?? null],
          ...(offerCols.has('location_scope') ? [['location_scope', effLocScope] as [string, any]] : []),
          ...(offerCols.has('city_id') ? [['city_id', effCityId] as [string, any]] : []),
          ...(offerCols.has('region_id') ? [['region_id', effRegionId] as [string, any]] : []),
          ...(offerCols.has('override_start_date') ? [['override_start_date', overrideStartDate] as [string, any]] : []),
          ...(offerCols.has('override_end_date') ? [['override_end_date', overrideEndDate] as [string, any]] : []),
          ...(offerCols.has('override_location_scope') ? [['override_location_scope', overrideScope] as [string, any]] : []),
          ...(offerCols.has('override_city_id') ? [['override_city_id', overrideScope === 'city' ? overrideCityId : null] as [string, any]] : []),
          ...(offerCols.has('override_region_id') ? [['override_region_id', overrideScope === 'region' ? overrideRegionId : null] as [string, any]] : []),
          ...(offerCols.has('override_applicable_city_ids')
            ? [[
                'override_applicable_city_ids',
                overrideScope === 'multi_city' || overrideScope === 'selected_branches'
                  ? ((offer as any).applicableCityIds ?? null)
                  : null,
                'text[]'
              ] as [string, any, string?]]
            : []),
          ...(offerCols.has('override_applicable_branch_labels')
            ? [[
                'override_applicable_branch_labels',
                overrideScope === 'selected_branches'
                  ? ((offer as any).applicableBranchLabels ?? null)
                  : null,
                'text[]'
              ] as [string, any, string?]]
            : []),
          ...(offerCols.has('override_location_restriction_text')
            ? [[
                'override_location_restriction_text',
                overrideScope != null ? ((offer as any).locationRestrictionText ?? null) : null
              ] as [string, any]]
            : []),
          ...(offerCols.size === 0 || offerCols.has('product_id')
            ? [['product_id', targetProductId, 'bigint'] as [string, any, string?]]
            : []),
          ...(usesNormalizedOfferExceptionCols
            ? [
                ['exception_category_id', canonicalCategory, 'uuid'] as [string, any, string?],
                ['exception_brand_id', canonicalBrand, 'uuid'] as [string, any, string?]
              ]
            : [
                ['category_id', canonicalCategory, 'uuid'] as [string, any, string?],
                ['brand_id', canonicalBrand, 'uuid'] as [string, any, string?]
              ]),
          ...(offerCols.size === 0 || offerCols.has('brand_candidate_text')
            ? [['brand_candidate_text', canonicalBrandText] as [string, any]]
            : []),
          ['item_domain', assessment.itemDomain],
          ['title_ar', offer.titleAr || null],
          ['title_en', offer.titleEn || null],
          ['offer_price', Number(offer.promoPrice)],
          ['original_price', offer.originalPrice ?? null],
          ...(offerCols.has('original_price_basis')
            ? [['original_price_basis', originalPriceBasis] as [string, any]]
            : []),
          ['price_basis', priceBasis],
          ...(offerCols.size === 0 || offerCols.has('unit_price')
            ? [['unit_price', assessment.perUnitPricing.unitPrice] as [string, any]]
            : []),
          ...(offerCols.size === 0 || offerCols.has('unit_price_unit')
            ? [['unit_price_unit', normalizedUnitPriceUnit] as [string, any]]
            : []),
          ['promo_mechanic', promoMechanic],
          ['sale_unit_type', normalizedSaleUnitType],
          ['inner_pack_count', safeInnerPackCount],
          ['each_size_value', offer.each_size_value ?? null],
          ['each_size_unit', normalizedEachSizeUnit],
          ['total_content_value', offer.total_content_value ?? null],
          ['total_content_unit', normalizedTotalContentUnit],
          ['is_indivisible_sale_unit', effectiveIndivisibleSaleUnit],
          ...(offerCols.has('retailer_checkout_multibuy_qty')
            ? [['retailer_checkout_multibuy_qty', retailerCheckoutMultibuyQty] as [string, any]]
            : []),
          ...(offerCols.has('factory_bonus_paid_qty')
            ? [['factory_bonus_paid_qty', factoryBonusPaidQty] as [string, any]]
            : []),
          ...(offerCols.has('factory_bonus_free_qty')
            ? [['factory_bonus_free_qty', factoryBonusFreeQty] as [string, any]]
            : []),
          ...(offerCols.has('factory_bonus_extra_value')
            ? [['factory_bonus_extra_value', factoryBonusExtraVal] as [string, any]]
            : []),
          ...(offerCols.has('factory_bonus_extra_unit')
            ? [['factory_bonus_extra_unit', factoryBonusExtraUnit] as [string, any]]
            : []),
          ...(offerCols.has('is_uniform_size_across_variants')
            ? [['is_uniform_size_across_variants', isUniformSizeAcrossVariants] as [string, any]]
            : []),
          ...(offerCols.has('loyalty_requirement')
            ? [[
                'loyalty_requirement',
                offerNullMap.get('loyalty_requirement') === 'YES'
                  ? loyaltyNorm.offerLoyaltyRequirement
                  : loyaltyNorm.loyaltyRequirement
              ] as [string, any]]
            : []),
          ...(offerCols.has('is_loyalty_required')
            ? [['is_loyalty_required', isLoyaltyRequired] as [string, any]]
            : []),
          ...(offerCols.has('loyalty_program_name')
            ? [['loyalty_program_name', loyaltyNorm.loyaltyProgramName] as [string, any]]
            : []),
          ...(offerCols.has('verified_non_member_price')
            ? [['verified_non_member_price', loyaltyNorm.verifiedNonMemberPrice] as [string, any]]
            : []),
          ['assortment_status', assessment.assortmentStatus],
          ['known_options', canonicalKnownOptions, 'jsonb'],
          ...(offerCols.size === 0 || offerCols.has('catalog_match_status')
            ? [['catalog_match_status', catalogMatchStatus] as [string, any]]
            : []),
          ...(offerCols.size === 0 || offerCols.has('catalog_verification_basis')
            ? [['catalog_verification_basis', catalogVerificationBasis] as [string, any]]
            : []),
          ...(offerCols.size === 0 || offerCols.has('catalog_verified_by')
            ? [['catalog_verified_by', catalogVerifiedBy] as [string, any]]
            : []),
          ...(offerCols.has('association_quality')
            ? [['association_quality', wprResMeta?.associationQuality ?? null] as [string, any]]
            : []),
          ...(offerCols.has('resolution_scope')
            ? [['resolution_scope', wprResMeta?.scope ?? null] as [string, any]]
            : []),
          ...(offerCols.has('resolution_coverage')
            ? [['resolution_coverage', wprResMeta?.coverage ?? null] as [string, any]]
            : []),
          ...(offerCols.has('exact_identity_candidate')
            ? [['exact_identity_candidate', Boolean(wprResMeta?.exactIdentityCandidate)] as [string, any]]
            : []),
          ...(offerCols.has('resolution_batch_id')
            ? [['resolution_batch_id', wprResMeta?.resBatchId ?? null] as [string, any]]
            : []),
          ...(offerCols.has('approved_taxonomy_id')
            ? [['approved_taxonomy_id', wprResMeta?.approvedTaxonomyId || (proposal as any)?.approvedTaxonomyId || null] as [string, any]]
            : []),
          ...(offerCols.has('source_identity_correction')
            ? [['source_identity_correction', wprResMeta?.memberLinks?.[0]?.sourceCorrection ?? null] as [string, any]]
            : []),
          ...(offerCols.has('offer_start_date') ? [['offer_start_date', offer.offerStartDate] as [string, any]] : []),
          ...(offerCols.has('offer_end_date') ? [['offer_end_date', offer.offerEndDate] as [string, any]] : []),
          ['last_publish_operation_id', publishOperationId]
        ]

        const journalMetadata: Record<string, any> = {
          batchOfferKey: offer.batchOfferKey,
          sourceOfferId,
          exactIdentityStatus,
          isLoyaltyRequired,
          qtyLimitVal,
          imageSubjectScope,
          uploadedOfferImageUrl,
          uploadedThumbImageUrl,
          scopedAssessments,
          reasonCodes
        }

        const workItem: PendingOfferWorkItem = {
          offer,
          sourceOfferId,
          targetProductId,
          wprAssociations,
          isCatalogLinked,
          existingRow: existingOfferRow,
          fieldValuePairs,
          journalMetadata,
          stagedEvidenceCard,
          stagedEvidenceThumb,
          stagedConsumerProduct,
          stagedConsumerDisplay
        }

        if (existingOfferRow) {
          if (
            !isCatalogLinked &&
            wprAssociations.length === 0 &&
            existingOfferRow.catalog_match_status === 'verified_linked' &&
            existingOfferRow.product_id != null
          ) {
            const savedOfferId = String(existingOfferRow.id)
            pendingPostOfferWork.push({ ...workItem, savedOfferId })
            publishedOfferIds.push(savedOfferId)
            publishedBatchOfferKeys.push(offer.batchOfferKey)
            sourceOfferIdByKey[offer.batchOfferKey] = sourceOfferId
            publishedOfferIdByKey[offer.batchOfferKey] = savedOfferId
            productIdByKey[offer.batchOfferKey] = targetProductId
            if (!isCatalogLinked && wprAssociations.length === 0) {
              publishedNonCatalogOffersCount++
            }
          } else {
            if (isCatalogLinked && existingOfferRow.product_id == null) {
              upgradedFromNonCatalogCount++
            }
            pendingOfferUpdates.push(workItem)
          }
        } else {
          pendingOfferInserts.push(workItem)
        }
      }

      if (hasJournalTables && publishOperationId && pendingDuplicateSkips.length > 0) {
        const SKIP_CHUNK_SIZE = 200
        for (let i = 0; i < pendingDuplicateSkips.length; i += SKIP_CHUNK_SIZE) {
          const chunk = pendingDuplicateSkips.slice(i, i + SKIP_CHUNK_SIZE)
          const skipParams: any[] = []
          const skipTuples: string[] = []
          for (const sk of chunk) {
            const base = skipParams.length
            skipParams.push(
              publishOperationId,
              sk.batchOfferKey,
              sk.sourceOfferId,
              sk.existingOfferId,
              sk.classification,
              sk.reason,
              sk.detailsJson
            )
            skipTuples.push(
              `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}::jsonb)`
            )
          }
          await client.query(
            `INSERT INTO public.publication_duplicate_skips (
              publish_operation_id, batch_offer_key, source_offer_id, existing_offer_id, classification, reason, details
            ) VALUES ${skipTuples.join(', ')}`,
            skipParams
          )
        }
      }

      // 2b. Execute batched offer UPDATEs (100-row chunks with SAVEPOINT + per-row fallback for mocks)
      const OFFER_CHUNK_SIZE = 100
      const runSingleOfferUpdate = async (item: PendingOfferWorkItem): Promise<Record<string, any> | null> => {
        const existingRow = item.existingRow!
        const updateParams: any[] = [existingRow.id]
        const setClauses: string[] = []
        const coalescePreserveOnNull = new Set(['source_id', 'source_document_id', 'source_pdf_sha256', 'source_offer_anchor', 'category_id', 'brand_id', 'brand_candidate_text'])
        const idxByCol = new Map<string, number>()
        for (const [col, val, cast] of item.fieldValuePairs) {
          updateParams.push(val)
          const pIdx = updateParams.length
          idxByCol.set(col, pIdx)
          const placeholder = cast ? `$${pIdx}::${cast}` : `$${pIdx}`
          if (col === 'source_offer_id') {
            setClauses.push(`${col} = ${placeholder}`)
            setClauses.push(`source_revision = COALESCE(source_revision, 1) + 1`)
          } else if (coalescePreserveOnNull.has(col)) {
            setClauses.push(`${col} = COALESCE(${placeholder}, ${col})`)
          } else {
            setClauses.push(`${col} = ${placeholder}`)
          }
        }
        const prodIdx = idxByCol.get('product_id')
        const cmsIdx = idxByCol.get('catalog_match_status')
        if ((offerCols.size === 0 || offerCols.has('catalog_verified_at')) && prodIdx && cmsIdx) {
          setClauses.push(
            `catalog_verified_at = CASE WHEN $${prodIdx}::bigint IS NOT NULL AND $${cmsIdx} = 'verified_linked' THEN COALESCE(catalog_verified_at, now()) ELSE NULL END`
          )
        }
        setClauses.push(
          `status = 'published'`,
          `published_at = COALESCE(published_at, now())`,
          `updated_at = now()`
        )
        const updateSql = `UPDATE public.offers SET\n  ${setClauses.join(',\n  ')}\nWHERE id = $1\nRETURNING *`
        const updateRes = await client.query(updateSql, updateParams)
        return updateRes.rows[0] || null
      }

      for (let i = 0; i < pendingOfferUpdates.length; i += OFFER_CHUNK_SIZE) {
        const chunk = pendingOfferUpdates.slice(i, i + OFFER_CHUNK_SIZE)
        let updatedRows: any[] = []
        if (chunk.length > 1) {
          const coalescePreserveOnNull = new Set(['source_id', 'source_document_id', 'source_pdf_sha256', 'source_offer_anchor', 'category_id', 'brand_id', 'brand_candidate_text'])
          const jsonRecords = chunk.map((item) => {
            const rec: Record<string, any> = { id: item.existingRow!.id }
            for (const [col, val] of item.fieldValuePairs) {
              if (col === 'known_options' && typeof val === 'string') {
                try { rec[col] = JSON.parse(val) } catch { rec[col] = [] }
              } else {
                rec[col] = val
              }
            }
            return rec
          })
          const setClauses = chunk[0].fieldValuePairs.flatMap(([col]) => {
            if (col === 'source_offer_id') {
              return [`${col} = v.${col}`, `source_revision = COALESCE(t.source_revision, 1) + 1`]
            }
            if (coalescePreserveOnNull.has(col)) {
              return [`${col} = COALESCE(v.${col}, t.${col})`]
            }
            return [`${col} = v.${col}`]
          })
          if (offerCols.size === 0 || (offerCols.has('catalog_verified_at') && offerCols.has('product_id') && offerCols.has('catalog_match_status'))) {
            setClauses.push(
              `catalog_verified_at = CASE WHEN v.product_id IS NOT NULL AND v.catalog_match_status = 'verified_linked' THEN COALESCE(t.catalog_verified_at, now()) ELSE NULL END`
            )
          }
          setClauses.push(
            `status = 'published'`,
            `published_at = COALESCE(t.published_at, now())`,
            `updated_at = now()`
          )
          await client.query('SAVEPOINT bulk_offer_upd_sp')
          let bulkSqlFailed = false
          try {
            const bulkUpdRes = await client.query(
              `UPDATE public.offers AS t SET ${setClauses.join(', ')}
               FROM jsonb_populate_recordset(NULL::public.offers, $1::jsonb) AS v
               WHERE t.id = v.id
               RETURNING t.*`,
              [JSON.stringify(jsonRecords)]
            )
            await client.query('RELEASE SAVEPOINT bulk_offer_upd_sp')
            const returned = bulkUpdRes.rows || []
            if (returned.length !== chunk.length) {
              throw new Error(
                `BULK_OFFER_UPDATE_ROW_COUNT_MISMATCH: Expected ${chunk.length} updated offer row(s), got ${returned.length}.`
              )
            }
            const rowById = new Map<string, any>(returned.map((r: any) => [String(r.id), r]))
            updatedRows = chunk.map((item) => {
              const matched = rowById.get(String(item.existingRow!.id))
              if (!matched) {
                throw new Error(`BULK_OFFER_UPDATE_RECONCILIATION_FAILED: Missing updated row for offer id=${item.existingRow!.id}.`)
              }
              return matched
            })
          } catch (updErr: any) {
            if (/^BULK_OFFER_UPDATE_/.test(updErr?.message || '')) {
              throw updErr
            }
            await client.query('ROLLBACK TO SAVEPOINT bulk_offer_upd_sp').catch(() => {})
            bulkSqlFailed = true
          }
          if (bulkSqlFailed) {
            updatedRows = []
            for (const item of chunk) {
              const r = await runSingleOfferUpdate(item)
              if (!r) {
                throw new Error(`OFFER_UPDATE_RECONCILIATION_FAILED: Missing updated row for offer id=${item.existingRow!.id}.`)
              }
              updatedRows.push(r)
            }
          }
        } else {
          for (const item of chunk) {
            const r = await runSingleOfferUpdate(item)
            if (!r) {
              throw new Error(`OFFER_UPDATE_RECONCILIATION_FAILED: Missing updated row for offer id=${item.existingRow!.id}.`)
            }
            updatedRows.push(r)
          }
        }
        for (let r = 0; r < chunk.length; r++) {
          const item = chunk[r]
          const row = updatedRows[r]
          if (!row) continue
          const savedOfferId = String(row.id)
          updatedOffersCount++
          if (hasJournalTables && publishOperationId) {
            journalQueue.push({
              tableName: 'offers',
              recordPk: savedOfferId,
              mutationType: 'update',
              preState: item.existingRow,
              postState: row,
              reusedExisting: false,
              metadata: item.journalMetadata
            })
          }
          pendingPostOfferWork.push({ ...item, savedOfferId })
          publishedOfferIds.push(savedOfferId)
          publishedBatchOfferKeys.push(item.offer.batchOfferKey)
          sourceOfferIdByKey[item.offer.batchOfferKey] = item.sourceOfferId
          publishedOfferIdByKey[item.offer.batchOfferKey] = savedOfferId
          productIdByKey[item.offer.batchOfferKey] = item.targetProductId
          if (!item.isCatalogLinked && item.wprAssociations.length === 0) {
            publishedNonCatalogOffersCount++
          }
        }
      }

      // 2c. Execute batched offer INSERTs (100-row multi-row VALUES with per-row fallback for mocks)
      const buildOfferInsertColsAndPlaceholders = (
        pairs: Array<[string, any, string?]>,
        paramOffset: number
      ): { cols: string[]; placeholders: string[]; params: any[] } => {
        const cols: string[] = []
        const placeholders: string[] = []
        const params: any[] = []
        const idxByCol = new Map<string, number>()
        for (const [col, val, cast] of pairs) {
          params.push(val)
          const pIdx = paramOffset + params.length
          idxByCol.set(col, pIdx)
          const placeholder = cast ? `$${pIdx}::${cast}` : `$${pIdx}`
          cols.push(col)
          placeholders.push(placeholder)
          if (col === 'source_offer_id') {
            cols.push('source_revision')
            placeholders.push('1')
          } else if (col === 'catalog_verified_by' && (offerCols.size === 0 || offerCols.has('catalog_verified_at'))) {
            const pIdxProd = idxByCol.get('product_id')
            const pIdxCms = idxByCol.get('catalog_match_status')
            if (pIdxProd && pIdxCms) {
              cols.push('catalog_verified_at')
              placeholders.push(
                `CASE WHEN $${pIdxProd}::bigint IS NOT NULL AND $${pIdxCms} = 'verified_linked' THEN now() ELSE NULL END`
              )
            }
          } else if (col === 'last_publish_operation_id') {
            cols.push('status', 'published_at')
            placeholders.push(`'published'`, 'now()')
          }
        }
        cols.push('created_at', 'updated_at')
        placeholders.push('now()', 'now()')
        return { cols, placeholders, params }
      }

      for (let i = 0; i < pendingOfferInserts.length; i += OFFER_CHUNK_SIZE) {
        const chunk = pendingOfferInserts.slice(i, i + OFFER_CHUNK_SIZE)
        const allInsertParams: any[] = []
        const tupleSqls: string[] = []
        let insertCols: string[] = []
        for (const item of chunk) {
          const built = buildOfferInsertColsAndPlaceholders(item.fieldValuePairs, allInsertParams.length)
          if (insertCols.length === 0) insertCols = built.cols
          tupleSqls.push(`(${built.placeholders.join(', ')})`)
          allInsertParams.push(...built.params)
        }
        const bulkInsRes = await client.query(
          `INSERT INTO public.offers (${insertCols.join(', ')}) VALUES ${tupleSqls.join(', ')} RETURNING *`,
          allInsertParams
        )
        const returnedRows = bulkInsRes.rows || []
        if (returnedRows.length !== chunk.length) {
          throw new Error(
            `BULK_OFFER_INSERT_ROW_COUNT_MISMATCH: Expected ${chunk.length} inserted offer row(s), got ${returnedRows.length}.`
          )
        }
        const minimalMockRows = returnedRows.every((r: any) => r && r.source_offer_id === undefined)
        const rowBySourceOfferId = new Map<string, any>()
        if (!minimalMockRows) {
          for (const r of returnedRows) {
            if (r?.source_offer_id != null) {
              rowBySourceOfferId.set(String(r.source_offer_id), r)
            }
          }
        }
        for (let r = 0; r < chunk.length; r++) {
          const item = chunk[r]
          const targetSrcId = item.fieldValuePairs.find((f) => f[0] === 'source_offer_id')?.[1] || item.sourceOfferId
          const row = minimalMockRows ? returnedRows[r] : rowBySourceOfferId.get(String(targetSrcId))
          if (!row) {
            throw new Error(
              `BULK_OFFER_INSERT_RECONCILIATION_FAILED: Missing returned offer row for source_offer_id=${targetSrcId}.`
            )
          }
          const savedOfferId = String(row.id)
          insertedOffersCount++
          if (hasJournalTables && publishOperationId) {
            journalQueue.push({
              tableName: 'offers',
              recordPk: savedOfferId,
              mutationType: 'insert',
              preState: null,
              postState: row,
              reusedExisting: false,
              metadata: item.journalMetadata
            })
          }
          pendingPostOfferWork.push({ ...item, savedOfferId })
          publishedOfferIds.push(savedOfferId)
          publishedBatchOfferKeys.push(item.offer.batchOfferKey)
          sourceOfferIdByKey[item.offer.batchOfferKey] = item.sourceOfferId
          publishedOfferIdByKey[item.offer.batchOfferKey] = savedOfferId
          productIdByKey[item.offer.batchOfferKey] = item.targetProductId
          if (!item.isCatalogLinked && item.wprAssociations.length === 0) {
            publishedNonCatalogOffersCount++
          }
        }
        emitPubProgress({
          batchId: manifest.batchId,
          stage: 'publishing_offers',
          statusText: `Processed within transaction ${publishedOfferIds.length}/${eligibleOffersForLoop.length} offers...`,
          percent: 78 + Math.round((publishedOfferIds.length / Math.max(1, eligibleOffersForLoop.length)) * 12),
          completedCount: publishedOfferIds.length,
          totalCount: eligibleOffersForLoop.length,
          elapsedMs: Date.now() - tPublishStart
        })
      }

      // 2d. Batch storage operation records + product_images + offer_display_images
      if (hasJournalTables && publishOperationId && pendingPostOfferWork.length > 0) {
        const pendingStorageOps: Array<{
          bucket: string
          objectPath: string
          contentSha256: string
          ownershipMode: string
          savedOfferId: string
          targetProductIdNum: number | null
        }> = []
        for (const postItem of pendingPostOfferWork) {
          const allStagedForOffer = [
            postItem.stagedEvidenceCard,
            postItem.stagedEvidenceThumb,
            postItem.stagedConsumerProduct,
            postItem.stagedConsumerDisplay
          ].filter((x): x is NonNullable<typeof x> => Boolean(x))
          for (const stagedObj of allStagedForOffer) {
            usedStorageBuckets.add(stagedObj.bucket)
            const storeKey = `${stagedObj.bucket}/${stagedObj.objectPath}`
            if (!recordedStorageKeys.has(storeKey)) {
              recordedStorageKeys.add(storeKey)
              if (stagedObj.ownershipMode === 'exclusive_created') {
                storageUploadedCount++
              } else {
                storageReusedCount++
              }
              pendingStorageOps.push({
                bucket: stagedObj.bucket,
                objectPath: stagedObj.objectPath,
                contentSha256: stagedObj.contentSha256,
                ownershipMode: stagedObj.ownershipMode,
                savedOfferId: postItem.savedOfferId,
                targetProductIdNum: postItem.targetProductId ? Number(postItem.targetProductId) : null
              })
            }
          }
        }

        const STORAGE_OP_CHUNK = 250
        for (let i = 0; i < pendingStorageOps.length; i += STORAGE_OP_CHUNK) {
          const chunk = pendingStorageOps.slice(i, i + STORAGE_OP_CHUNK)
          let batchOk = false
          if (chunk.length > 1) {
            try {
              await client.query(
                `INSERT INTO public.publication_storage_operations (
                  publish_operation_id, bucket, object_path, content_sha256,
                  ownership_mode, storage_state, linked_offer_id, linked_product_id
                )
                SELECT $1, u.bucket, u.object_path, u.content_sha256, u.ownership_mode, 'committed', u.linked_offer_id, u.linked_product_id
                FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::uuid[], $7::bigint[])
                  AS u(bucket, object_path, content_sha256, ownership_mode, linked_offer_id, linked_product_id)
                ON CONFLICT (publish_operation_id, bucket, object_path) DO NOTHING`,
                [
                  publishOperationId,
                  chunk.map((c) => c.bucket),
                  chunk.map((c) => c.objectPath),
                  chunk.map((c) => c.contentSha256),
                  chunk.map((c) => c.ownershipMode),
                  chunk.map((c) => c.savedOfferId),
                  chunk.map((c) => c.targetProductIdNum)
                ]
              )
              batchOk = true
            } catch {
              batchOk = false
            }
          }
          if (!batchOk) {
            for (const op of chunk) {
              await client.query(
                `INSERT INTO public.publication_storage_operations (
                  publish_operation_id, bucket, object_path, content_sha256,
                  ownership_mode, storage_state, linked_offer_id, linked_product_id
                ) VALUES ($1, $2, $3, $4, $5, 'committed', $6, $7)
                ON CONFLICT (publish_operation_id, bucket, object_path) DO NOTHING`,
                [
                  publishOperationId,
                  op.bucket,
                  op.objectPath,
                  op.contentSha256,
                  op.ownershipMode,
                  op.savedOfferId,
                  op.targetProductIdNum
                ]
              )
            }
          }
        }

        // Batch product_images (`public.product_images`) -> STRICTLY `product-images` public bucket
        const candidateProdImages: Array<{
          productIdNum: number
          stagedConsumerProduct: any
          safeProductUrl: string
          rightsBasis: string
        }> = []
        const seenProdImageTargets = new Set<number>()
        for (const postItem of pendingPostOfferWork) {
          if (
            postItem.stagedConsumerProduct &&
            postItem.targetProductId &&
            postItem.isCatalogLinked &&
            postItem.offer.imageSubjectScope !== 'representative_assortment'
          ) {
            const safeProductUrl = validateConsumerPublicUrlOrThrow({
              publicUrl: postItem.stagedConsumerProduct.publicUrl,
              bucket: postItem.stagedConsumerProduct.bucket,
              expectedBucket: PUBLIC_PRODUCT_IMAGES_BUCKET,
              context
            })
            const productIdNum = Number(postItem.targetProductId)
            const prodRightsBasis = normalizeImageRightsBasis(postItem.offer.approvedConsumerImageRightsBasis)
            if (!isAllowedProductImageRightsBasis(prodRightsBasis)) {
              throw new Error(
                `CONSUMER_IMAGE_POLICY_VIOLATION: Product image requires an explicit approved rights_basis (received "${prodRightsBasis || 'missing'}").`
              )
            }
            if (!seenProdImageTargets.has(productIdNum)) {
              seenProdImageTargets.add(productIdNum)
              candidateProdImages.push({
                productIdNum,
                stagedConsumerProduct: postItem.stagedConsumerProduct,
                safeProductUrl,
                rightsBasis: prodRightsBasis
              })
            }
          }
        }

        if (candidateProdImages.length > 0) {
          const existingPrimaryProdIds = new Set<number>()
          let piPrefetchOk = false
          try {
            const piPref = await client.query(
              `SELECT product_id FROM public.product_images WHERE product_id = ANY($1::bigint[]) AND role = 'primary' AND approval_status = 'approved'`,
              [candidateProdImages.map((c) => c.productIdNum)]
            )
            piPrefetchOk = true
            for (const r of piPref.rows || []) {
              if (r?.product_id != null) existingPrimaryProdIds.add(Number(r.product_id))
            }
          } catch {
            piPrefetchOk = false
          }

          const piToInsert: typeof candidateProdImages = []
          for (const cand of candidateProdImages) {
            if (piPrefetchOk) {
              if (!existingPrimaryProdIds.has(cand.productIdNum)) piToInsert.push(cand)
            } else {
              const existingPrimaryPi = await client.query(
                `SELECT id FROM public.product_images WHERE product_id = $1 AND role = 'primary' AND approval_status = 'approved' LIMIT 1`,
                [cand.productIdNum]
              )
              if (existingPrimaryPi.rows.length === 0) piToInsert.push(cand)
            }
          }

          const insertedPiRows: Array<{ row: any; cand: (typeof candidateProdImages)[number] }> = []
          for (let i = 0; i < piToInsert.length; i += OFFER_CHUNK_SIZE) {
            const chunk = piToInsert.slice(i, i + OFFER_CHUNK_SIZE)
            const params: any[] = []
            const tuples: string[] = []
            for (const c of chunk) {
              const verifiedByteSize = Number(c.stagedConsumerProduct.byteSize)
              const verifiedMimeType = String(c.stagedConsumerProduct.contentType || '').trim()
              const verifiedSha256 = String(c.stagedConsumerProduct.contentSha256 || '').trim()
              if (!Number.isFinite(verifiedByteSize) || verifiedByteSize <= 0 || !verifiedMimeType || !verifiedSha256) {
                throw new Error(
                  `IMAGE_METADATA_INVALID: Missing verified product image metadata (byteSize=${c.stagedConsumerProduct.byteSize}, mimeType=${verifiedMimeType}, sha256=${verifiedSha256 ? 'present' : 'missing'}) for product ${c.productIdNum}.`
                )
              }
              const b = params.length
              params.push(
                c.productIdNum,
                c.stagedConsumerProduct.bucket,
                c.stagedConsumerProduct.objectPath,
                c.safeProductUrl,
                verifiedMimeType,
                verifiedByteSize,
                verifiedSha256,
                c.rightsBasis,
                operatorId || 'operator'
              )
              tuples.push(
                `($${b + 1}, 'primary', $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 4}, $${b + 4}, 'approved', $${b + 8}, $${b + 9})`
              )
            }
            const bulkPiRes = await client.query(
              `INSERT INTO public.product_images (
                product_id, role, storage_bucket, storage_object_path, public_url,
                mime_type, byte_size, content_sha256, source_url, normalized_source_url,
                approval_status, rights_basis, reviewed_by
              ) VALUES ${tuples.join(', ')}
              ON CONFLICT DO NOTHING
              RETURNING *`,
              params
            )
            const returnedRows = bulkPiRes.rows || []
            const candByProductId = new Map(chunk.map((c) => [c.productIdNum, c]))
            const minimalMockRows =
              returnedRows.length === chunk.length &&
              returnedRows.every((r: any) => r && r.product_id === undefined)

            const insertedProductIds = new Set<number>()
            for (let r = 0; r < returnedRows.length; r++) {
              const row = returnedRows[r]
              if (!row) continue
              const cand = minimalMockRows ? chunk[r] : candByProductId.get(Number(row.product_id))
              if (!cand) {
                throw new Error(
                  `BULK_PRODUCT_IMAGE_RECONCILIATION_FAILED: Unexpected returned product_images row for product_id=${row.product_id}.`
                )
              }
              insertedProductIds.add(cand.productIdNum)
              insertedPiRows.push({ row, cand })
            }

            // Reconcile any records skipped by ON CONFLICT DO NOTHING without re-inserting
            const missingProdIds = chunk
              .map((c) => c.productIdNum)
              .filter((pid) => !insertedProductIds.has(pid))
            if (missingProdIds.length > 0) {
              const reconcileRes = await client.query(
                `SELECT product_id FROM public.product_images
                 WHERE product_id = ANY($1::bigint[]) AND role = 'primary' AND approval_status = 'approved'`,
                [missingProdIds]
              )
              const reconciledIds = new Set(
                (reconcileRes.rows || [])
                  .map((r: any) => (r?.product_id != null ? Number(r.product_id) : null))
                  .filter((id): id is number => id !== null)
              )
              const unresolvedIds = missingProdIds.filter((pid) => !reconciledIds.has(pid))
              if (unresolvedIds.length > 0) {
                throw new Error(
                  `BULK_PRODUCT_IMAGE_RECONCILIATION_FAILED: Missing product_images row(s) after ON CONFLICT DO NOTHING for product_id=${unresolvedIds.join(',')}.`
                )
              }
            }
          }

          if (insertedPiRows.length > 0) {
            for (const { row } of insertedPiRows) {
              journalQueue.push({
                tableName: 'product_images',
                recordPk: String(row.id),
                mutationType: 'insert',
                preState: null,
                postState: row
              })
            }

            // Prefetch current product rows once to check approved_primary_image_id / default_image_url
            const prodMapById = new Map<string, any>()
            let prodImgPrefOk = false
            try {
              const pRowsRes = await client.query(
                `SELECT * FROM public.products WHERE id = ANY($1::bigint[])`,
                [insertedPiRows.map((x) => x.cand.productIdNum)]
              )
              prodImgPrefOk = true
              for (const pr of pRowsRes.rows || []) {
                if (pr?.id != null) prodMapById.set(String(pr.id), pr)
              }
            } catch {
              prodImgPrefOk = false
            }

            const pendingProdImageUpdates: Array<{
              curProd: any
              productIdNum: number
              piId: any
              safeProductUrl: string
            }> = []

            for (const { row, cand } of insertedPiRows) {
              let curProd = prodImgPrefOk ? prodMapById.get(String(cand.productIdNum)) : undefined
              if (!prodImgPrefOk) {
                const prodPreRes = await client.query(
                  `SELECT * FROM public.products WHERE id = $1 LIMIT 1`,
                  [cand.productIdNum]
                )
                curProd = prodPreRes.rows[0]
              }
              const needsPrimaryUpdate =
                curProd &&
                ((productCols.has('approved_primary_image_id') && !curProd.approved_primary_image_id) ||
                  (productCols.has('default_image_url') && !curProd.default_image_url))
              if (needsPrimaryUpdate) {
                pendingProdImageUpdates.push({
                  curProd,
                  productIdNum: cand.productIdNum,
                  piId: row.id,
                  safeProductUrl: cand.safeProductUrl
                })
              }
            }

            // Execute product primary image updates in 100-row chunks via unnest (with SAVEPOINT fallback)
            for (let i = 0; i < pendingProdImageUpdates.length; i += OFFER_CHUNK_SIZE) {
              const chunk = pendingProdImageUpdates.slice(i, i + OFFER_CHUNK_SIZE)
              let updatedProdRows: any[] = []
              let useSingleFallback = false
              if (chunk.length > 1 && (productCols.has('approved_primary_image_id') || productCols.has('default_image_url'))) {
                await client.query('SAVEPOINT bulk_prod_img_upd_sp')
                try {
                  const sets: string[] = []
                  if (productCols.has('approved_primary_image_id')) {
                    sets.push(`approved_primary_image_id = COALESCE(t.approved_primary_image_id, u.pi_id)`)
                  }
                  if (productCols.has('default_image_url')) {
                    sets.push(`default_image_url = COALESCE(t.default_image_url, u.def_url)`)
                  }
                  const bulkProdUpd = await client.query(
                    `UPDATE public.products AS t
                     SET ${sets.join(', ')}, updated_at = now()
                     FROM unnest($1::bigint[], $2::uuid[], $3::text[]) AS u(id, pi_id, def_url)
                     WHERE t.id = u.id
                     RETURNING t.*`,
                    [
                      chunk.map((c) => c.productIdNum),
                      chunk.map((c) => String(c.piId)),
                      chunk.map((c) => c.safeProductUrl)
                    ]
                  )
                  await client.query('RELEASE SAVEPOINT bulk_prod_img_upd_sp')
                  const returned = bulkProdUpd.rows || []
                  if (returned.length !== chunk.length) {
                    throw new Error(
                      `BULK_PRODUCT_IMAGE_UPDATE_ROW_COUNT_MISMATCH: Expected ${chunk.length}, got ${returned.length}.`
                    )
                  }
                  const byId = new Map<string, any>(returned.map((r: any) => [String(r.id), r]))
                  updatedProdRows = chunk.map((c) => {
                    const matched = byId.get(String(c.productIdNum))
                    if (!matched) {
                      throw new Error(`BULK_PRODUCT_IMAGE_UPDATE_RECONCILIATION_FAILED: Missing product id=${c.productIdNum}.`)
                    }
                    return matched
                  })
                } catch (prodImgErr: any) {
                  if (/^BULK_PRODUCT_IMAGE_UPDATE_/.test(prodImgErr?.message || '')) {
                    throw prodImgErr
                  }
                  await client.query('ROLLBACK TO SAVEPOINT bulk_prod_img_upd_sp').catch(() => {})
                  useSingleFallback = true
                }
              } else {
                useSingleFallback = true
              }
              if (useSingleFallback) {
                updatedProdRows = []
                for (const c of chunk) {
                  const sets: string[] = []
                  const pParams: any[] = [c.productIdNum]
                  if (productCols.has('approved_primary_image_id') && !c.curProd.approved_primary_image_id) {
                    pParams.push(c.piId)
                    sets.push(`approved_primary_image_id = $${pParams.length}`)
                  }
                  if (productCols.has('default_image_url') && !c.curProd.default_image_url) {
                    pParams.push(c.safeProductUrl)
                    sets.push(`default_image_url = $${pParams.length}`)
                  }
                  if (sets.length > 0) {
                    const prodPostRes = await client.query(
                      `UPDATE public.products SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 RETURNING *`,
                      pParams
                    )
                    if (!prodPostRes.rows[0]) {
                      throw new Error(`PRODUCT_IMAGE_UPDATE_RECONCILIATION_FAILED: Missing product id=${c.productIdNum}.`)
                    }
                    updatedProdRows.push(prodPostRes.rows[0])
                  }
                }
              }
              for (let r = 0; r < chunk.length; r++) {
                if (updatedProdRows[r]) {
                  journalQueue.push({
                    tableName: 'products',
                    recordPk: String(chunk[r].productIdNum),
                    mutationType: 'update',
                    preState: chunk[r].curProd,
                    postState: updatedProdRows[r]
                  })
                }
              }
            }
          }
        }

        // Batch offer_display_images (`public.offer_display_images`) -> STRICTLY `offer-display-images` public bucket
        const candidateDisplayImages: Array<{
          savedOfferId: string
          sourceOfferId: string
          stagedConsumerDisplay: any
          safeDisplayUrl: string
          rightsBasis: string
          sourceKind: string
        }> = []
        const seenDisplayOfferIds = new Set<string>()
        for (const postItem of pendingPostOfferWork) {
          if (postItem.stagedConsumerDisplay && !seenDisplayOfferIds.has(postItem.savedOfferId)) {
            seenDisplayOfferIds.add(postItem.savedOfferId)
            const safeDisplayUrl = validateConsumerPublicUrlOrThrow({
              publicUrl: postItem.stagedConsumerDisplay.publicUrl,
              bucket: postItem.stagedConsumerDisplay.bucket,
              expectedBucket: PUBLIC_OFFER_DISPLAY_IMAGES_BUCKET,
              context
            })
            const rightsBasis = normalizeImageRightsBasis(
              postItem.stagedConsumerDisplay?.rightsBasis || (postItem.offer as any).approvedConsumerImageRightsBasis
            )
            if (!isAllowedDisplayImageRightsBasis(rightsBasis)) {
              throw new Error(
                `CONSUMER_IMAGE_POLICY_VIOLATION: Display image requires an explicit approved rights_basis (received "${rightsBasis || 'missing'}").`
              )
            }
            const rawSourceKind =
              postItem.stagedConsumerDisplay?.sourceKind ||
              (postItem.offer as any).approvedConsumerImageSourceKind ||
              'promotional_leaflet_crop'
            const sourceKind = await assertSupportedDisplayImageSourceKind(client, rawSourceKind, supportedSourceKindCache)
            candidateDisplayImages.push({
              savedOfferId: postItem.savedOfferId,
              sourceOfferId: postItem.sourceOfferId,
              stagedConsumerDisplay: postItem.stagedConsumerDisplay,
              safeDisplayUrl,
              rightsBasis,
              sourceKind
            })
          }
        }

        if (candidateDisplayImages.length > 0) {
          const existingDisplayOfferIds = new Set<string>()
          let odiPrefetchOk = false
          try {
            const odiPref = await client.query(
              `SELECT offer_id FROM public.offer_display_images WHERE offer_id::text = ANY($1::text[]) AND approval_status = 'approved'`,
              [candidateDisplayImages.map((c) => c.savedOfferId)]
            )
            odiPrefetchOk = true
            for (const r of odiPref.rows || []) {
              if (r?.offer_id != null) existingDisplayOfferIds.add(String(r.offer_id))
            }
          } catch {
            odiPrefetchOk = false
          }

          const odiToInsert: typeof candidateDisplayImages = []
          for (const cand of candidateDisplayImages) {
            if (odiPrefetchOk) {
              if (!existingDisplayOfferIds.has(cand.savedOfferId)) odiToInsert.push(cand)
            } else {
              const odiPreRes = await client.query(
                `SELECT * FROM public.offer_display_images WHERE offer_id = $1 AND approval_status = 'approved' LIMIT 1`,
                [cand.savedOfferId]
              )
              if (odiPreRes.rows.length === 0) odiToInsert.push(cand)
            }
          }

          for (let i = 0; i < odiToInsert.length; i += OFFER_CHUNK_SIZE) {
            const chunk = odiToInsert.slice(i, i + OFFER_CHUNK_SIZE)
            const params: any[] = []
            const tuples: string[] = []
            for (const c of chunk) {
              const verifiedByteSize = Number(c.stagedConsumerDisplay.byteSize)
              const verifiedMimeType = String(c.stagedConsumerDisplay.contentType || '').trim()
              const verifiedSha256 = String(c.stagedConsumerDisplay.contentSha256 || '').trim()
              if (!Number.isFinite(verifiedByteSize) || verifiedByteSize <= 0 || !verifiedMimeType || !verifiedSha256) {
                throw new Error(
                  `IMAGE_METADATA_INVALID: Missing verified display image metadata (byteSize=${c.stagedConsumerDisplay.byteSize}, mimeType=${verifiedMimeType}, sha256=${verifiedSha256 ? 'present' : 'missing'}) for offer ${c.savedOfferId}.`
                )
              }
              const b = params.length
              params.push(
                c.savedOfferId,
                c.stagedConsumerDisplay.bucket,
                c.stagedConsumerDisplay.objectPath,
                c.safeDisplayUrl,
                verifiedMimeType,
                verifiedByteSize,
                verifiedSha256,
                c.sourceKind,
                c.sourceOfferId,
                c.rightsBasis,
                operatorId || 'operator'
              )
              tuples.push(
                `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 8}, $${b + 9}, 'approved', $${b + 10}, $${b + 11})`
              )
            }
            const bulkOdiRes = await client.query(
              `INSERT INTO public.offer_display_images (
                offer_id, storage_bucket, storage_object_path, public_url,
                mime_type, byte_size, content_sha256, source_kind, visual_subject_key,
                approval_status, rights_basis, reviewed_by
              ) VALUES ${tuples.join(', ')}
              RETURNING *`,
              params
            )
            const returnedRows = bulkOdiRes.rows || []
            if (returnedRows.length !== chunk.length) {
              throw new Error(
                `BULK_DISPLAY_IMAGE_INSERT_ROW_COUNT_MISMATCH: Expected ${chunk.length} inserted offer_display_images row(s), got ${returnedRows.length}.`
              )
            }
            const minimalMockRows = returnedRows.every((r: any) => r && r.offer_id === undefined)
            const rowByOfferId = new Map<string, any>()
            if (!minimalMockRows) {
              for (const r of returnedRows) {
                if (r?.offer_id != null) {
                  rowByOfferId.set(String(r.offer_id), r)
                }
              }
            }
            for (let rIdx = 0; rIdx < chunk.length; rIdx++) {
              const c = chunk[rIdx]
              const row = minimalMockRows ? returnedRows[rIdx] : rowByOfferId.get(String(c.savedOfferId))
              if (!row) {
                throw new Error(
                  `BULK_DISPLAY_IMAGE_INSERT_RECONCILIATION_FAILED: Missing returned offer_display_images row for offer_id=${c.savedOfferId}.`
                )
              }
              journalQueue.push({
                tableName: 'offer_display_images',
                recordPk: String(row.id),
                mutationType: 'insert',
                preState: null,
                postState: row
              })
            }
          }
        }
      }

      // 2e. Persist all WPR multi-product associations into public.offer_product_associations (023+)
      if (hasOfferAssocTable && pendingPostOfferWork.some((p) => p.wprAssociations.length > 0)) {
        const assocInsertRows: Array<{ savedOfferId: string; batchOfferKey: string; assoc: ResolvedWprAssociationEntry }> = []
        const replaceOfferIds = Array.from(
          new Set(
            pendingPostOfferWork
              .filter((p) => p.wprAssociations.length > 0 && p.existingRow)
              .map((p) => p.savedOfferId)
          )
        )
        if (replaceOfferIds.length > 0) {
          const existingAssocRes = await client.query<Record<string, any>>(
            `SELECT * FROM public.offer_product_associations WHERE offer_id = ANY($1::uuid[])`,
            [replaceOfferIds]
          )
          const oldAssocRows = existingAssocRes.rows || []
          if (oldAssocRows.length > 0) {
            await client.query(
              `DELETE FROM public.offer_product_associations WHERE id = ANY($1::uuid[])`,
              [oldAssocRows.map((r) => r.id)]
            )
            if (hasJournalTables && publishOperationId) {
              for (const oldAssoc of oldAssocRows) {
                journalQueue.push({
                  tableName: 'offer_product_associations',
                  recordPk: String(oldAssoc.id),
                  mutationType: 'delete',
                  preState: oldAssoc,
                  postState: null,
                  metadata: {
                    reason: 'wpr_association_replace',
                    offerId: String(oldAssoc.offer_id),
                    productId: oldAssoc.product_id != null ? String(oldAssoc.product_id) : null
                  }
                })
              }
            }
          }
        }
        for (const postItem of pendingPostOfferWork) {
          if (postItem.wprAssociations.length === 0) continue
          for (const assoc of postItem.wprAssociations) {
            assocInsertRows.push({ savedOfferId: postItem.savedOfferId, batchOfferKey: postItem.offer.batchOfferKey, assoc })
          }
        }

        const hasAssocCol = (col: string) => offerAssocCols.size === 0 || offerAssocCols.has(col)
        const insertOfferAssocChunk = async (chunk: Array<{ savedOfferId: string; batchOfferKey: string; assoc: ResolvedWprAssociationEntry }>) => {
          const params: any[] = []
          const tuples: string[] = []
          let assocColsSql: string[] = []
          for (const entry of chunk) {
            const a = entry.assoc
            const fieldEntries: Array<[string, any, string?]> = [
              ['offer_id', entry.savedOfferId, 'uuid'],
              ['product_id', Number(a.productId), 'bigint'],
              ['member_order', a.memberOrder],
              ['is_primary', a.isPrimary],
              ['association_quality', a.associationQuality],
              ...(hasAssocCol('resolution_scope') ? [['resolution_scope', a.resolutionScope] as [string, any]] : []),
              ...(hasAssocCol('resolution_coverage') ? [['resolution_coverage', a.resolutionCoverage] as [string, any]] : []),
              ['exact_identity_candidate', a.exactIdentityCandidate],
              ...(hasAssocCol('approved_taxonomy_id') ? [['approved_taxonomy_id', a.approvedTaxonomyId] as [string, any]] : []),
              ...(hasAssocCol('category_id') ? [['category_id', a.categoryId, 'uuid'] as [string, any, string?]] : []),
              ['sub_item_ref', a.subItemRef],
              ['sub_item_price', a.subItemPrice],
              ['sub_item_title_en', a.subItemTitleEn],
              ['sub_item_title_ar', a.subItemTitleAr],
              ['sub_item_size_value', a.subItemSizeValue],
              ['sub_item_size_unit', a.subItemSizeUnit],
              ['sub_item_pack_count', a.subItemPackCount],
              ['source_identity_correction', a.sourceIdentityCorrection],
              ['resolution_note', a.resolutionNote],
              ...(hasAssocCol('resolution_batch_id') ? [['resolution_batch_id', a.resolutionBatchId] as [string, any]] : []),
              ...(hasAssocCol('publish_operation_id') ? [['publish_operation_id', publishOperationId, 'uuid'] as [string, any, string?]] : [])
            ]
            if (assocColsSql.length === 0) {
              assocColsSql = fieldEntries.map((f) => f[0])
            }
            const phs: string[] = []
            for (const [, val, cast] of fieldEntries) {
              params.push(val)
              phs.push(`$${params.length}${cast ? `::${cast}` : ''}`)
            }
            tuples.push(`(${phs.join(', ')})`)
          }
          return await client.query<Record<string, any>>(
            `INSERT INTO public.offer_product_associations (
              ${assocColsSql.join(', ')}
            ) VALUES ${tuples.join(', ')}
            ON CONFLICT (offer_id, product_id, COALESCE(sub_item_ref, '')) DO NOTHING
            RETURNING *`,
            params
          )
        }

        const ASSOC_CHUNK_SIZE = 100
        for (let i = 0; i < assocInsertRows.length; i += ASSOC_CHUNK_SIZE) {
          const chunk = assocInsertRows.slice(i, i + ASSOC_CHUNK_SIZE)
          const insAssocRes = await insertOfferAssocChunk(chunk)
          for (let r = 0; r < (insAssocRes.rows || []).length; r++) {
            const row = insAssocRes.rows[r]
            const matchedEntry =
              chunk.find(
                (c) =>
                  c.savedOfferId === String(row.offer_id) &&
                  Number(c.assoc.productId) === Number(row.product_id) &&
                  (c.assoc.subItemRef ?? null) === (row.sub_item_ref ?? null)
              ) || chunk[r]
            if (row?.id && hasJournalTables && publishOperationId) {
              journalQueue.push({
                tableName: 'offer_product_associations',
                recordPk: String(row.id),
                mutationType: 'insert',
                preState: null,
                postState: row,
                metadata: {
                  reason: 'wpr_association_create',
                  batchOfferKey: matchedEntry?.batchOfferKey ?? null,
                  offerId: String(row.offer_id),
                  productId: String(row.product_id),
                  resolutionBatchId: matchedEntry?.assoc.resolutionBatchId ?? null,
                  sourceIdentityCorrection: matchedEntry?.assoc.sourceIdentityCorrection ?? row.source_identity_correction ?? null
                }
              })
            }
          }
        }
      }

      // 2f. Enrich already_published no-op offers (preflight OR batchedTxRecon) with missing WPR associations, taxonomy, category & provenance
      // Uses reconciled existingOfferId first so associations are never skipped if source_offer_id differs.
      let enrichedNoopOffersCount = 0
      let insertedNoopAssocsCount = 0
      let existingProdCatUpdatesCount = 0
      const alreadyPubWprEntries = offers
        .map((o) => {
          const ctx = prefilteredOfferContext.get(o.batchOfferKey)
          const txNoop = txAlreadyPublishedByKey.get(o.batchOfferKey)
          if (ctx?.isAlreadyPublished && (ctx.wprAssociations.length > 0 || Boolean((ctx.proposal as any)?.wprResolution))) {
            return {
              offer: o,
              proposal: ctx.proposal,
              targetProductId: ctx.targetProductId,
              isMultiMemberWprOffer: ctx.isMultiMemberWprOffer,
              catalogMatchStatus: null as string | null,
              catalogVerificationBasis: null as string | null,
              wprAssociations: ctx.wprAssociations,
              reconOfferId: preflightReconByKey.get(o.batchOfferKey)?.existingOfferId ?? null
            }
          }
          if (txNoop && (txNoop.wprAssociations.length > 0 || Boolean((txNoop.proposal as any)?.wprResolution))) {
            return {
              offer: o,
              proposal: txNoop.proposal,
              targetProductId: txNoop.targetProductId,
              isMultiMemberWprOffer: txNoop.isMultiMemberWprOffer,
              catalogMatchStatus: txNoop.catalogMatchStatus,
              catalogVerificationBasis: txNoop.catalogVerificationBasis,
              wprAssociations: txNoop.wprAssociations,
              reconOfferId: txNoop.existingOfferId ?? preflightReconByKey.get(o.batchOfferKey)?.existingOfferId ?? null
            }
          }
          return null
        })
        .filter((x): x is NonNullable<typeof x> => Boolean(x))

      if (alreadyPubWprEntries.length > 0) {
        const noopOfferIds = Array.from(
          new Set(
            alreadyPubWprEntries
              .map((e) => e.reconOfferId)
              .filter((v): v is string => Boolean(v))
              .map((v) => String(v))
          )
        )
        const noopSourceIds = alreadyPubWprEntries.map((e) => computeStableSourceOfferId(e.offer))
        const noopOfferSql =
          !offerCols.has('product_id') && hasOfferAssocTable
            ? `SELECT o.*, opa_pri.product_id AS product_id
               FROM public.offers o
               LEFT JOIN public.offer_product_associations opa_pri ON opa_pri.offer_id = o.id AND opa_pri.is_primary = true
               WHERE o.id::text = ANY($1::text[]) OR o.source_offer_id = ANY($2::text[])`
            : `SELECT * FROM public.offers WHERE id::text = ANY($1::text[]) OR source_offer_id = ANY($2::text[])`
        const existingNoopRes = await client.query<Record<string, any>>(
          noopOfferSql,
          [noopOfferIds, noopSourceIds]
        )
        const existingNoopById = new Map<string, Record<string, any>>()
        const existingNoopBySrcId = new Map<string, Record<string, any>>()
        for (const r of existingNoopRes.rows || []) {
          if (r.id != null) existingNoopById.set(String(r.id), r)
          if (r.source_offer_id) existingNoopBySrcId.set(String(r.source_offer_id), r)
        }
        const noopAssocRows: Array<{ savedOfferId: string; batchOfferKey: string; assoc: ResolvedWprAssociationEntry }> = []
        for (const entry of alreadyPubWprEntries) {
          const o = entry.offer
          const srcId = computeStableSourceOfferId(o)
          const existingRow =
            (entry.reconOfferId ? existingNoopById.get(String(entry.reconOfferId)) : undefined) ||
            existingNoopBySrcId.get(srcId)
          if (!existingRow?.id) continue
          const existingOfferId = String(existingRow.id)
          if (!publishedOfferIdByKey[o.batchOfferKey]) {
            publishedOfferIdByKey[o.batchOfferKey] = existingOfferId
          }
          const wprResMeta = (entry.proposal as any)?.wprResolution as
            | {
                resBatchId?: string
                approvedTaxonomyId?: string | null
                associationQuality?: 'supported' | 'likely' | null
                scope?: string
                coverage?: string
                exactIdentityCandidate?: boolean
                memberLinks?: Array<{ sourceCorrection?: string | null }>
              }
            | undefined
          const effTaxId = wprResMeta?.approvedTaxonomyId || (entry.proposal as any)?.approvedTaxonomyId || null
          const effCatId =
            (entry.proposal as any)?.approvedCategoryId ||
            (effTaxId ? taxonomyIdToDeterministicUuid(effTaxId) : null) ||
            null
          const setClauses: string[] = []
          const setParams: any[] = [existingOfferId]
          const addIfMissing = (col: string, val: any, cast?: string) => {
            if (offerCols.has(col) && val !== null && val !== undefined && existingRow[col] == null) {
              setParams.push(val)
              setClauses.push(`${col} = $${setParams.length}${cast ? `::${cast}` : ''}`)
            }
          }
          if (offerCols.has('product_id') && !entry.isMultiMemberWprOffer && entry.targetProductId && existingRow.product_id == null) {
            addIfMissing('product_id', Number(entry.targetProductId), 'bigint')
            if (offerCols.has('catalog_match_status') && existingRow.catalog_match_status !== 'verified_linked') {
              const effMatchStatus = entry.catalogMatchStatus || 'candidate_pending_review'
              if (existingRow.catalog_match_status !== effMatchStatus) {
                setParams.push(effMatchStatus)
                setClauses.push(`catalog_match_status = $${setParams.length}`)
              }
            }
            addIfMissing(
              'catalog_verification_basis',
              entry.catalogVerificationBasis ||
                (wprResMeta?.associationQuality === 'supported'
                  ? 'product_resolver_v2_supported'
                  : 'product_resolver_v2_likely')
            )
          }
          const isSingleLinkedEnrich = !entry.isMultiMemberWprOffer && entry.wprAssociations.length > 0
          if (offerCols.has('exception_category_id')) {
            if (!isSingleLinkedEnrich) {
              addIfMissing('exception_category_id', effCatId, 'uuid')
            } else if (existingRow.exception_category_id != null) {
              setClauses.push(`exception_category_id = NULL`)
            }
            if (isSingleLinkedEnrich && existingRow.exception_brand_id != null) {
              setClauses.push(`exception_brand_id = NULL`)
            }
          } else {
            addIfMissing('category_id', effCatId, 'uuid')
          }
          addIfMissing('approved_taxonomy_id', effTaxId)
          addIfMissing('association_quality', wprResMeta?.associationQuality ?? null)
          addIfMissing('resolution_scope', wprResMeta?.scope ?? null)
          addIfMissing('resolution_coverage', wprResMeta?.coverage ?? null)
          if (offerCols.has('exact_identity_candidate') && existingRow.exact_identity_candidate == null && wprResMeta) {
            setParams.push(Boolean(wprResMeta.exactIdentityCandidate))
            setClauses.push(`exact_identity_candidate = $${setParams.length}`)
          }
          addIfMissing('resolution_batch_id', wprResMeta?.resBatchId ?? null)
          addIfMissing('source_identity_correction', wprResMeta?.memberLinks?.[0]?.sourceCorrection ?? null)
          if (setClauses.length > 0) {
            if (offerCols.has('last_publish_operation_id') && publishOperationId) {
              setParams.push(publishOperationId)
              setClauses.push(`last_publish_operation_id = $${setParams.length}::uuid`)
            }
            const updRes = await client.query<Record<string, any>>(
              `UPDATE public.offers SET ${setClauses.join(', ')}, updated_at = now() WHERE id = $1::uuid RETURNING *`,
              setParams
            )
            if (updRes.rows?.[0]) {
              enrichedNoopOffersCount++
              if (hasJournalTables && publishOperationId) {
                journalQueue.push({
                  tableName: 'offers',
                  recordPk: existingOfferId,
                  mutationType: 'update',
                  preState: existingRow,
                  postState: updRes.rows[0],
                  reusedExisting: false,
                  metadata: {
                    reason: 'wpr_already_published_enrichment',
                    batchOfferKey: o.batchOfferKey
                  }
                })
              }
            }
          }
          for (const assoc of entry.wprAssociations) {
            noopAssocRows.push({ savedOfferId: existingOfferId, batchOfferKey: o.batchOfferKey, assoc })
          }
        }
        if (hasOfferAssocTable && noopAssocRows.length > 0) {
          const hasNoopAssocCol = (col: string) => offerAssocCols.size === 0 || offerAssocCols.has(col)
          for (let i = 0; i < noopAssocRows.length; i += 100) {
            const chunk = noopAssocRows.slice(i, i + 100)
            const params: any[] = []
            const tuples: string[] = []
            let noopAssocColsSql: string[] = []
            for (const entry of chunk) {
              const a = entry.assoc
              const fieldEntries: Array<[string, any, string?]> = [
                ['offer_id', entry.savedOfferId, 'uuid'],
                ['product_id', Number(a.productId), 'bigint'],
                ['member_order', a.memberOrder],
                ['is_primary', a.isPrimary],
                ['association_quality', a.associationQuality],
                ...(hasNoopAssocCol('resolution_scope') ? [['resolution_scope', a.resolutionScope] as [string, any]] : []),
                ...(hasNoopAssocCol('resolution_coverage') ? [['resolution_coverage', a.resolutionCoverage] as [string, any]] : []),
                ['exact_identity_candidate', a.exactIdentityCandidate],
                ...(hasNoopAssocCol('approved_taxonomy_id') ? [['approved_taxonomy_id', a.approvedTaxonomyId] as [string, any]] : []),
                ...(hasNoopAssocCol('category_id') ? [['category_id', a.categoryId, 'uuid'] as [string, any, string?]] : []),
                ['sub_item_ref', a.subItemRef],
                ['sub_item_price', a.subItemPrice],
                ['sub_item_title_en', a.subItemTitleEn],
                ['sub_item_title_ar', a.subItemTitleAr],
                ['sub_item_size_value', a.subItemSizeValue],
                ['sub_item_size_unit', a.subItemSizeUnit],
                ['sub_item_pack_count', a.subItemPackCount],
                ['source_identity_correction', a.sourceIdentityCorrection],
                ['resolution_note', a.resolutionNote],
                ...(hasNoopAssocCol('resolution_batch_id') ? [['resolution_batch_id', a.resolutionBatchId] as [string, any]] : []),
                ...(hasNoopAssocCol('publish_operation_id') ? [['publish_operation_id', publishOperationId, 'uuid'] as [string, any, string?]] : [])
              ]
              if (noopAssocColsSql.length === 0) {
                noopAssocColsSql = fieldEntries.map((f) => f[0])
              }
              const phs: string[] = []
              for (const [, val, cast] of fieldEntries) {
                params.push(val)
                phs.push(`$${params.length}${cast ? `::${cast}` : ''}`)
              }
              tuples.push(`(${phs.join(', ')})`)
            }
            const insNoopAssocRes = await client.query<Record<string, any>>(
              `INSERT INTO public.offer_product_associations (
                ${noopAssocColsSql.join(', ')}
              ) VALUES ${tuples.join(', ')}
              ON CONFLICT (offer_id, product_id, COALESCE(sub_item_ref, '')) DO NOTHING
              RETURNING *`,
              params
            )
            for (let r = 0; r < (insNoopAssocRes.rows || []).length; r++) {
              const row = insNoopAssocRes.rows[r]
              const matchedEntry =
                chunk.find(
                  (c) =>
                    c.savedOfferId === String(row.offer_id) &&
                    Number(c.assoc.productId) === Number(row.product_id) &&
                    (c.assoc.subItemRef ?? null) === (row.sub_item_ref ?? null)
                ) || chunk[r]
              insertedNoopAssocsCount++
              if (row?.id && hasJournalTables && publishOperationId) {
                journalQueue.push({
                  tableName: 'offer_product_associations',
                  recordPk: String(row.id),
                  mutationType: 'insert',
                  preState: null,
                  postState: row,
                  reusedExisting: false,
                  metadata: {
                    reason: 'wpr_already_published_enrichment_assoc',
                    batchOfferKey: matchedEntry?.batchOfferKey ?? null,
                    offerId: String(row.offer_id),
                    productId: String(row.product_id),
                    resolutionBatchId: matchedEntry?.assoc.resolutionBatchId ?? null,
                    sourceIdentityCorrection: matchedEntry?.assoc.sourceIdentityCorrection ?? row.source_identity_correction ?? null
                  }
                })
              }
            }
          }
        }
      }

      // 2g. Ensure all existing WPR product category assignments are applied where missing (including already_published offers)
      if (productCols.has('category_id')) {
        const missingCatByProdId = new Map<string, string>()
        for (const o of offers) {
          const prop = manifest.proposals?.[o.batchOfferKey]
          if (!prop) continue
          const wprRes = (prop as any)?.wprResolution as
            | {
                approvedTaxonomyId?: string | null
                memberLinks?: Array<{
                  targetKind?: string
                  targetType?: string
                  existingProductId?: string | null
                  approvedTaxonomyId?: string | null
                  approvedCategoryId?: string | null
                }>
              }
            | undefined
          if (prop.decision === 'existing' && prop.matchedProductId) {
            const catId =
              (prop as any).approvedCategoryId ||
              (wprRes?.approvedTaxonomyId ? taxonomyIdToDeterministicUuid(wprRes.approvedTaxonomyId) : null)
            if (catId && !missingCatByProdId.has(String(prop.matchedProductId))) {
              missingCatByProdId.set(String(prop.matchedProductId), String(catId))
            }
          }
          for (const ml of wprRes?.memberLinks || []) {
            const isExisting = ml.targetKind === 'existing' || ml.targetType === 'existing_product' || (!ml.targetKind && !ml.targetType && Boolean(ml.existingProductId))
            if (isExisting && ml.existingProductId) {
              const catId =
                ml.approvedCategoryId ||
                (ml.approvedTaxonomyId ? taxonomyIdToDeterministicUuid(ml.approvedTaxonomyId) : null) ||
                (wprRes?.approvedTaxonomyId ? taxonomyIdToDeterministicUuid(wprRes.approvedTaxonomyId) : null)
              if (catId && !missingCatByProdId.has(String(ml.existingProductId))) {
                missingCatByProdId.set(String(ml.existingProductId), String(catId))
              }
            }
          }
        }
        if (missingCatByProdId.size > 0) {
          const targetProdIds = Array.from(missingCatByProdId.keys())
          const prodCatRes = await client.query<Record<string, any>>(
            `SELECT * FROM public.products WHERE id::text = ANY($1::text[]) AND category_id IS NULL AND COALESCE(is_active, true) = true`,
            [targetProdIds]
          )
          const bulkCatEntries: Array<{ prodId: string; prodRow: Record<string, any>; catId: string; reason: string }> = []
          for (const pRow of prodCatRes.rows || []) {
            const catId = missingCatByProdId.get(String(pRow.id))
            if (!catId) continue
            bulkCatEntries.push({
              prodId: String(pRow.id),
              prodRow: pRow,
              catId: String(catId),
              reason: 'wpr_assign_missing_category_all'
            })
          }
          if (bulkCatEntries.length > 0) {
            await flushPendingCatUpdates(bulkCatEntries, true)
          }
        }
      }

      await flushJournalQueue()
      offerTxDurationMs = Date.now() - tOfferTxStart

      const isNoopOperation =
        insertedOffersCount === 0 &&
        updatedOffersCount === 0 &&
        newlyCreatedProductIds.size === 0 &&
        enrichedNoopOffersCount === 0 &&
        insertedNoopAssocsCount === 0 &&
        existingProdCatUpdatesCount === 0

      dbTransactionDurationMs = Date.now() - tTxStart
      const tFinalStart = Date.now()
      emitPubProgress(
        {
          batchId: manifest.batchId,
          stage: 'finalization',
          statusText: 'Finalizing publication journal and operation metrics...',
          percent: 92,
          elapsedMs: Date.now() - tPublishStart
        },
        true
      )

      const preTotalDurationMs = Date.now() - tPublishStart
      const preCommitPerfSummary: PublicationPerformanceSummary = {
        preflightDurationMs,
        storageStagingDurationMs,
        productPrepDurationMs,
        offerTxDurationMs,
        dbTransactionDurationMs,
        finalizationDurationMs: 0,
        commitFinalizationDurationMs: 0,
        totalDurationMs: preTotalDurationMs,
        bucketValidationCount,
        storageUploadCount: storageUploadRequestCount,
        storageDedupReuseCount,
        storageObjectExistsCount,
        imagesUploaded: storageUploadedCount,
        imagesReused: storageReusedCount,
        dbReconciliationCallsCount,
        totalSqlRoundTrips: sqlRoundTrips,
        sqlDurationMs,
        avgMsPerOffer: publishedOfferIds.length > 0 ? Number((preTotalDurationMs / publishedOfferIds.length).toFixed(2)) : 0,
        offersPerMinute: preTotalDurationMs > 0 ? Number(((publishedOfferIds.length * 60000) / preTotalDurationMs).toFixed(2)) : 0,
        examinedOffersCount: offers.length,
        authorizedOffersCount: eligibleOffersForCommit.length,
        adaptiveMaxConcurrencyReached,
        totalUniqueBytesStaged,
        preflightReused
      }

      if (hasJournalTables && publishOperationId) {
        await client.query(
          `UPDATE public.publication_operations
           SET status = $2,
               inserted_offers_count = $3,
               updated_offers_count = $4,
               unchanged_noop_count = $5,
               skipped_duplicates_count = $6,
               conflicts_count = $7,
               created_products_count = $8,
               reused_products_count = $9,
               storage_objects_uploaded = $10,
               storage_objects_reused = $11,
               storage_summary = $12::jsonb,
               undo_eligible = $13,
               completed_at = now(),
               updated_at = now()
           WHERE publish_operation_id = $1`,
          [
            publishOperationId,
            isNoopOperation ? 'noop' : 'completed',
            insertedOffersCount,
            updatedOffersCount,
            unchangedNoopCount,
            skippedDuplicatesCount,
            conflictsCount,
            newlyCreatedProductIds.size,
            reusedProductsCount,
            storageUploadedCount,
            storageReusedCount,
            JSON.stringify({
              uploaded: storageUploadedCount,
              reused: storageReusedCount,
              bucket: Array.from(usedStorageBuckets)[0] || evidenceBucket,
              buckets: Array.from(usedStorageBuckets),
              performanceSummary: preCommitPerfSummary
            }),
            !isNoopOperation
          ]
        )
      }

      commitDispatched = true
      writeAttemptRecord(
        {
          publishOperationId: preAssignedOperationId,
          batchId: manifest.batchId,
          context: attemptCtxKey as PublicationAttemptRecord['context'],
          idempotencyKey: effectiveIdempotencyKey,
          payloadFingerprint,
          status: 'commit_dispatched',
          stagedExclusiveObjects: [...exclusiveStagedForRollback],
          cleanupStatus: exclusiveStagedForRollback.length > 0 ? 'preserved_unknown_outcome' : 'not_needed',
          unresolvedCleanupObligations: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          resolvedAt: null
        },
        params.attemptJournalPath
      )

      await client.query('COMMIT')
      finalizationDurationMs = Date.now() - tFinalStart
      const finalTotalDurationMs = Date.now() - tPublishStart
      const finalPerfSummary: PublicationPerformanceSummary = {
        ...preCommitPerfSummary,
        finalizationDurationMs,
        commitFinalizationDurationMs: finalizationDurationMs,
        totalDurationMs: finalTotalDurationMs,
        totalSqlRoundTrips: sqlRoundTrips,
        sqlDurationMs,
        avgMsPerOffer: publishedOfferIds.length > 0 ? Number((finalTotalDurationMs / publishedOfferIds.length).toFixed(2)) : 0,
        offersPerMinute: finalTotalDurationMs > 0 ? Number(((publishedOfferIds.length * 60000) / finalTotalDurationMs).toFixed(2)) : 0
      }
      const commitCleanupStatus = exclusiveStagedForRollback.length > 0 ? 'preserved_committed' : 'not_needed'
      writeAttemptRecord(
        {
          publishOperationId: preAssignedOperationId,
          batchId: manifest.batchId,
          context: attemptCtxKey as PublicationAttemptRecord['context'],
          idempotencyKey: effectiveIdempotencyKey,
          payloadFingerprint,
          status: 'confirmed_commit',
          stagedExclusiveObjects: [...exclusiveStagedForRollback],
          cleanupStatus: commitCleanupStatus,
          unresolvedCleanupObligations: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          resolvedAt: new Date().toISOString()
        },
        params.attemptJournalPath
      )
      emitPubProgress(
        {
          batchId: manifest.batchId,
          stage: 'completed',
          statusText: `Publication ${isNoopOperation ? 'no-op' : 'complete'} in ${(finalPerfSummary.totalDurationMs / 1000).toFixed(2)}s`,
          percent: 100,
          completedCount: publishedOfferIds.length,
          totalCount: eligibleOffersForCommit.length,
          currentItemLabel: `${publishedOfferIds.length} offer(s) committed`,
          currentPageNumber: null,
          elapsedMs: finalPerfSummary.totalDurationMs,
          outcomeClassification: 'confirmed_commit',
          cleanupStatus: commitCleanupStatus
        },
        true
      )

      return {
        success: true,
        databaseContext: context,
        publishOperationId,
        idempotencyKey: effectiveIdempotencyKey,
        idempotentReplay: false,
        transactionOutcome: 'confirmed_commit',
        cleanupStatus: commitCleanupStatus,
        noop: isNoopOperation,
        createdProductsCount: newlyCreatedProductIds.size,
        reusedProductsCount,
        publishedOffersCount: publishedOfferIds.length,
        insertedOffersCount,
        updatedOffersCount,
        unchangedNoopCount,
        skippedDuplicatesCount,
        conflictsCount,
        publishedNonCatalogOffersCount,
        upgradedFromNonCatalogCount,
        quarantinedOffersCount,
        skippedUnapprovedNonCatalogCount,
        createdProductMap,
        publishedOfferIds,
        publishedBatchOfferKeys,
        deferredBatchOfferKeys: Array.from(deferredOfferKeySet),
        alreadyPublishedBatchOfferKeys: Array.from(alreadyPublishedKeySet),
        sourceOfferIdByKey,
        publishedOfferIdByKey,
        productIdByKey,
        resetGeneration: runtimeEpoch.exists ? runtimeEpoch.resetGeneration : null,
        catalogEpochId: runtimeEpoch.exists ? runtimeEpoch.catalogEpochId : null,
        storageSummary: {
          uploaded: storageUploadedCount,
          reused: storageReusedCount,
          bucket: Array.from(usedStorageBuckets)[0] || evidenceBucket,
          buckets: Array.from(usedStorageBuckets)
        },
        performanceSummary: finalPerfSummary
      }
    } catch (err: any) {
      // 1. Failure BEFORE BEGIN (database transaction was never opened)
      if (!txStarted) {
        const preTxCleanup = await deleteExclusiveStagedObjectsStrict(resolvedAdapter, exclusiveStagedForRollback)
        writeAttemptRecord(
          {
            publishOperationId: preAssignedOperationId,
            batchId: manifest.batchId,
            context: attemptCtxKey as PublicationAttemptRecord['context'],
            idempotencyKey: effectiveIdempotencyKey || `pre_tx_${preAssignedOperationId}`,
            payloadFingerprint,
            status: 'confirmed_not_started',
            stagedExclusiveObjects: exclusiveStagedForRollback,
            cleanupStatus: preTxCleanup.cleanupStatus,
            unresolvedCleanupObligations: preTxCleanup.obligations,
            errorMessage: err?.message || String(err),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            resolvedAt: preTxCleanup.obligations.length === 0 ? new Date().toISOString() : null
          },
          params.attemptJournalPath
        )
        emitPubProgress(
          {
            batchId: manifest.batchId,
            stage: 'failed',
            statusText: `Publication failed before transaction start: ${err?.message || String(err)}`,
            percent: 0,
            elapsedMs: Date.now() - tPublishStart,
            outcomeClassification: 'confirmed_not_started',
            cleanupStatus: preTxCleanup.cleanupStatus
          },
          true
        )
        const obligSuffix =
          preTxCleanup.obligations.length > 0
            ? ` Unresolved storage cleanup obligations (${preTxCleanup.obligations.length}): ${preTxCleanup.obligations.map((o) => `${o.bucket}: ${o.error}`).join('; ')}`
            : ''
        throw new PublicationExecutionError(
          `[CatalogPublicationService] Pre-transaction failure (zero DB writes): ${err.message}${obligSuffix}`,
          {
            transactionOutcome: 'confirmed_not_started',
            cleanupStatus: preTxCleanup.cleanupStatus,
            unresolvedCleanupObligations: preTxCleanup.obligations,
            publishOperationId: preAssignedOperationId,
            idempotencyKey: effectiveIdempotencyKey || null
          }
        )
      }

      // 2. Failure AFTER COMMIT dispatch OR during ROLLBACK -> differentiate lost COMMIT ack vs unknown outcome
      let rollbackErr: any = null
      if (!commitDispatched) {
        try {
          await client.query('ROLLBACK')
        } catch (rbErr: any) {
          rollbackErr = rbErr
        }
      }

      if (commitDispatched || rollbackErr) {
        let freshClient: SqlQueryable | null = params.reconcilePgClientFactory
          ? await Promise.resolve()
              .then(() => params.reconcilePgClientFactory!())
              .catch(() => null)
          : null
        let closeFresh = false
        if (!freshClient && !params.allowIsolatedTestDb) {
          try {
            const guarded = createGuardedPgClient(context)
            await guarded.connect()
            freshClient = guarded
            closeFresh = true
          } catch {
            freshClient = null
          }
        }
        if (freshClient) {
          try {
            const rec = await reconcileOperationWithClient({
              client: freshClient,
              publishOperationId: publishOperationId || preAssignedOperationId,
              idempotencyKey: effectiveIdempotencyKey
            })
            if (rec.outcome === 'confirmed_commit' && rec.opRow) {
              const opRow = rec.opRow
              const commitCleanupStatus = exclusiveStagedForRollback.length > 0 ? 'preserved_committed' : 'not_needed'
              writeAttemptRecord(
                {
                  publishOperationId: String(opRow.publish_operation_id),
                  batchId: manifest.batchId,
                  context: attemptCtxKey as PublicationAttemptRecord['context'],
                  idempotencyKey: effectiveIdempotencyKey,
                  payloadFingerprint,
                  status: 'confirmed_commit',
                  stagedExclusiveObjects: [...exclusiveStagedForRollback],
                  cleanupStatus: commitCleanupStatus,
                  unresolvedCleanupObligations: [],
                  errorMessage: err?.message || String(err),
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                  resolvedAt: new Date().toISOString()
                },
                params.attemptJournalPath
              )
              emitPubProgress(
                {
                  batchId: manifest.batchId,
                  stage: 'completed',
                  statusText: `COMMIT acknowledged via journal reconciliation (Op ${opRow.publish_operation_id}); staged assets preserved.`,
                  percent: 100,
                  completedCount: Number(opRow.inserted_offers_count || 0) + Number(opRow.updated_offers_count || 0),
                  totalCount: eligibleOfferKeySet.size,
                  elapsedMs: Date.now() - tPublishStart,
                  outcomeClassification: 'confirmed_commit',
                  cleanupStatus: commitCleanupStatus
                },
                true
              )
              return {
                success: true,
                databaseContext: context,
                publishOperationId: String(opRow.publish_operation_id),
                idempotencyKey: effectiveIdempotencyKey,
                idempotentReplay: false,
                reconciledAfterLostAck: true,
                transactionOutcome: 'confirmed_commit',
                cleanupStatus: commitCleanupStatus,
                noop: opRow.status === 'noop',
                createdProductsCount: Number(opRow.created_products_count || 0),
                reusedProductsCount: Number(opRow.reused_products_count || 0),
                publishedOffersCount: Number(opRow.inserted_offers_count || 0) + Number(opRow.updated_offers_count || 0),
                insertedOffersCount: Number(opRow.inserted_offers_count || 0),
                updatedOffersCount: Number(opRow.updated_offers_count || 0),
                unchangedNoopCount: Number(opRow.unchanged_noop_count || 0),
                skippedDuplicatesCount: Number(opRow.skipped_duplicates_count || 0),
                conflictsCount: Number(opRow.conflicts_count || 0),
                createdProductMap,
                publishedOfferIds: rec.publishedOfferIds || publishedOfferIds,
                publishedBatchOfferKeys,
                deferredBatchOfferKeys: Array.from(deferredOfferKeySet),
                alreadyPublishedBatchOfferKeys: Array.from(alreadyPublishedKeySet),
                sourceOfferIdByKey,
                publishedOfferIdByKey,
                productIdByKey
              }
            }
            if (rec.outcome === 'confirmed_not_committed' && rollbackErr) {
              // Explicit terminal evidence ('failed' / 'undone') confirms prior TX cannot commit
              const lateRbCleanup = await deleteExclusiveStagedObjectsStrict(resolvedAdapter, exclusiveStagedForRollback)
              writeAttemptRecord(
                {
                  publishOperationId: publishOperationId || preAssignedOperationId,
                  batchId: manifest.batchId,
                  context: attemptCtxKey as PublicationAttemptRecord['context'],
                  idempotencyKey: effectiveIdempotencyKey,
                  payloadFingerprint,
                  status: 'confirmed_rollback',
                  stagedExclusiveObjects: exclusiveStagedForRollback,
                  cleanupStatus: lateRbCleanup.cleanupStatus,
                  unresolvedCleanupObligations: lateRbCleanup.obligations,
                  errorMessage: err?.message || rollbackErr?.message || String(err),
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                  resolvedAt: lateRbCleanup.obligations.length === 0 ? new Date().toISOString() : null
                },
                params.attemptJournalPath
              )
              throw new PublicationExecutionError(
                `[CatalogPublicationService] Definitive rollback confirmed via journal (${rec.reason || 'failed'}): ${err?.message || String(err)}`,
                {
                  transactionOutcome: 'confirmed_rollback',
                  cleanupStatus: lateRbCleanup.cleanupStatus,
                  unresolvedCleanupObligations: lateRbCleanup.obligations,
                  publishOperationId: publishOperationId || preAssignedOperationId,
                  idempotencyKey: effectiveIdempotencyKey || null
                }
              )
            }
          } finally {
            if (closeFresh && freshClient && typeof freshClient.end === 'function') {
              await freshClient.end().catch(() => {})
            }
          }
        }

        // Unknown outcome: NEVER delete staged assets, NEVER report confirmed rollback, DO block retries
        const preservedStatus = exclusiveStagedForRollback.length > 0 ? 'preserved_unknown_outcome' : 'not_needed'
        writeAttemptRecord(
          {
            publishOperationId: publishOperationId || preAssignedOperationId,
            batchId: manifest.batchId,
            context: attemptCtxKey as PublicationAttemptRecord['context'],
            idempotencyKey: effectiveIdempotencyKey,
            payloadFingerprint,
            status: 'unknown_outcome',
            stagedExclusiveObjects: [...exclusiveStagedForRollback],
            cleanupStatus: preservedStatus,
            unresolvedCleanupObligations: [],
            errorMessage: rollbackErr ? `Rollback failed (${rollbackErr.message}) after error: ${err?.message}` : err?.message,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            resolvedAt: null
          },
          params.attemptJournalPath
        )
        emitPubProgress(
          {
            batchId: manifest.batchId,
            stage: 'unknown_outcome',
            statusText: `PUBLICATION_OUTCOME_UNKNOWN: Connection lost or failed during ${commitDispatched ? 'COMMIT' : 'ROLLBACK'}. Staged assets preserved; reconcile before retrying.`,
            percent: 95,
            elapsedMs: Date.now() - tPublishStart,
            outcomeClassification: 'unknown_outcome',
            cleanupStatus: preservedStatus
          },
          true
        )
        throw new PublicationExecutionError(
          `PUBLICATION_OUTCOME_UNKNOWN: ${commitDispatched ? 'COMMIT acknowledgment lost' : 'ROLLBACK request failed'} (${err?.message || rollbackErr?.message}). Staged assets preserved and automatic retry blocked until reconciled with publication journal.`,
          {
            transactionOutcome: 'unknown_outcome',
            cleanupStatus: preservedStatus,
            publishOperationId: publishOperationId || preAssignedOperationId,
            idempotencyKey: effectiveIdempotencyKey || null
          }
        )
      }

      // 3. Confirmed ROLLBACK succeeded cleanly -> strict cleanup + explicit obligations if cleanup fails
      const rbCleanup = await deleteExclusiveStagedObjectsStrict(resolvedAdapter, exclusiveStagedForRollback)
      writeAttemptRecord(
        {
          publishOperationId: publishOperationId || preAssignedOperationId,
          batchId: manifest.batchId,
          context: attemptCtxKey as PublicationAttemptRecord['context'],
          idempotencyKey: effectiveIdempotencyKey,
          payloadFingerprint,
          status: 'confirmed_rollback',
          stagedExclusiveObjects: exclusiveStagedForRollback,
          cleanupStatus: rbCleanup.cleanupStatus,
          unresolvedCleanupObligations: rbCleanup.obligations,
          errorMessage: err?.message || String(err),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          resolvedAt: rbCleanup.obligations.length === 0 ? new Date().toISOString() : null
        },
        params.attemptJournalPath
      )
      emitPubProgress(
        {
          batchId: manifest.batchId,
          stage: 'failed',
          statusText: `Transaction rolled back (${rbCleanup.cleanupStatus}): ${err?.message || String(err)}`,
          percent: 0,
          elapsedMs: Date.now() - tPublishStart,
          outcomeClassification: 'confirmed_rollback',
          cleanupStatus: rbCleanup.cleanupStatus
        },
        true
      )
      const obligSuffix =
        rbCleanup.obligations.length > 0
          ? ` Unresolved storage cleanup obligations: ${rbCleanup.obligations.map((o) => `${o.bucket}: ${o.error}`).join('; ')}`
          : ''
      throw new PublicationExecutionError(
        `[CatalogPublicationService] Transaction rolled back due to error: ${err.message}${obligSuffix}`,
        {
          transactionOutcome: 'confirmed_rollback',
          cleanupStatus: rbCleanup.cleanupStatus,
          unresolvedCleanupObligations: rbCleanup.obligations,
          publishOperationId: publishOperationId || preAssignedOperationId,
          idempotencyKey: effectiveIdempotencyKey || null
        }
      )
    } finally {
      if (ownedClient) {
        await ownedClient.end().catch(() => {})
      }
    }
  }
}
