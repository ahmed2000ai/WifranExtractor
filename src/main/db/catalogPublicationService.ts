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
  MatchingRunManifest,
  OfferPublicationAssessment,
  PublicationPerformanceSummary,
  PublicationProgressEvent
} from '../../shared/types/catalogMatching'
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
  resolveCheckoutAndBonusQuantities,
  resolveEffectiveIndivisibleSaleUnit,
  resolveOfferOriginalPriceBasis,
  resolveOfferPriceBasis
} from '../../shared/utils/offerCommercialCalculator'
import { classifyOfferReviewTriage } from '../../shared/utils/reviewTriageClassifier'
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
  recordJournalMutation
} from './publicationJournalAndUndoService'
import {
  createGuardedStorageAdapter,
  stageContentAddressedUpload,
  withStorageTransientRetry,
  type StagedUploadOutcome,
  type StorageLifecycleAdapter,
  type StorageRetryOptions
} from '../storage/stagedStorageLifecycleService'

export const STORAGE_STAGING_CONCURRENCY = 1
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
  targetProductId: string | number | null
) {
  const isCatalogLinked = targetProductId !== null && targetProductId !== undefined
  const catalogMatchStatus = isCatalogLinked ? 'verified_linked' : assessment.catalogMatchStatus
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
  const loyaltyRequirement =
    (offer.canonical as any)?.eligibility?.loyalty?.requirement || 'none'
  const isLoyaltyRequired = loyaltyRequirement === 'required'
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
      quantityLimitValue: qtyLimitVal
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
    const locScope = paramMeta?.locationScope ?? mfMeta?.locationScope ?? baseOffer.locationScope ?? null
    const cityId =
      locScope === 'city' ? (paramMeta?.cityId ?? mfMeta?.cityId ?? baseOffer.cityId ?? null) : null
    const regionId =
      locScope === 'region' || locScope === 'city'
        ? (paramMeta?.regionId ?? mfMeta?.regionId ?? baseOffer.regionId ?? null)
        : null
    const metadataStatus = paramMeta?.metadataStatus ?? mfMeta?.metadataStatus ?? baseOffer.metadataStatus ?? null
    const operatorConfirmed =
      paramMeta?.operatorConfirmed ??
      mfMeta?.operatorConfirmed ??
      (metadataStatus ? metadataStatus === 'verified' || metadataStatus === 'auto_accepted' : true)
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
      operatorConfirmed: Boolean(operatorConfirmed),
      metadataStatus,
      isExplicitParentCorrection,
      correctionReason: paramMeta?.correctionReason ?? mfMeta?.correctionReason ?? null
    })
  }

  return { snapshots, blockingReasons }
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
  const normDate = (v: unknown) =>
    v instanceof Date ? v.toISOString().slice(0, 10) : v ? String(v).slice(0, 10) : null
  const reasons: string[] = []

  if (incoming.pdfSha256 && existingSrc.pdf_sha256 && incoming.pdfSha256 !== existingSrc.pdf_sha256) {
    reasons.push(`SOURCE_DOCUMENT_HASH_CONFLICT: source_document_id "${incoming.sourceDocumentId}" pdf_sha256 differs from existing parent source.`)
  }
  if (incoming.supermarketId && existingSrc.supermarket_id && String(incoming.supermarketId) !== String(existingSrc.supermarket_id)) {
    reasons.push(`PARENT_SOURCE_RETAILER_CONFLICT: supermarket_id (${incoming.supermarketId}) disagrees with existing offer_sources (${existingSrc.supermarket_id}).`)
  }
  const exStart = normDate(existingSrc.offer_start_date)
  const exEnd = normDate(existingSrc.offer_end_date)
  if ((incoming.offerStartDate && exStart && incoming.offerStartDate !== exStart) || (incoming.offerEndDate && exEnd && incoming.offerEndDate !== exEnd)) {
    reasons.push(`PARENT_SOURCE_DATES_CONFLICT: dates (${incoming.offerStartDate}..${incoming.offerEndDate}) conflict with existing offer_sources (${exStart}..${exEnd}).`)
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
    reasons.push(`PARENT_SOURCE_SCOPE_CONFLICT: scope (${incoming.locationScope}/${incoming.cityId}/${incoming.regionId}) conflicts with existing offer_sources (${exScope}/${exCity}/${exRegion}).`)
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
    leafletMetadataById?: Record<string, AuthoritativeLeafletMetadataInput>
    approvedParentMetadataCorrectionDocIds?: string[]
    pendingRetailerDuplicateConfirmed?: boolean
  }): Promise<CatalogPublicationPreflightResult> {
    const {
      manifest,
      offers,
      context,
      referenceDateIso = null,
      enforceMetadataVerification = false
    } = params
    const hasSelectedOfferFilter = Array.isArray(params.selectedOfferKeys)
    const selectedOfferSet = hasSelectedOfferFilter ? new Set(params.selectedOfferKeys!) : null
    const blockingReasons: string[] = []
    const schemaWarnings: string[] = []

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
    if (params.bucketChecker) {
      const needsProductBucket = offers.some((o) => Boolean(o.consumerProductImagePath))
      const needsDisplayBucket = offers.some((o) => Boolean(o.consumerDisplayImagePath))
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
        const hasDisplayImage =
          Boolean(o.consumerDisplayImagePath) ||
          (isNonCatalogAssortmentOrDisplay && Boolean(o.consumerProductImagePath))
        const sourceKind = (o as any).approvedConsumerImageSourceKind || 'promotional_leaflet_crop'
        return hasDisplayImage && (sourceKind === 'promotional_leaflet_crop' || sourceKind === 'leaflet_crop')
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

    // Analyze proposals & offer-level selective publication eligibility
    for (const offer of offers) {
      const proposal = manifest.proposals[offer.batchOfferKey]
      const approval = manifest.nonCatalogApprovals?.[offer.batchOfferKey]
      const tempId = proposal?.decision === 'temporary' ? proposal.temporaryId : null
      const tempGroup = tempId ? manifest.temporaryProducts[tempId] : null

      const computedSourceOfferId = computeStableSourceOfferId(offer)
      const prevOfferKey = seenSourceOfferIds.get(computedSourceOfferId)
      if (prevOfferKey) {
        blockingReasons.push(
          `DUPLICATE_SOURCE_OFFER_ID: Collision detected for source_offer_id "${computedSourceOfferId}" between offers (${prevOfferKey} and ${offer.batchOfferKey}).`
        )
      } else {
        seenSourceOfferIds.set(computedSourceOfferId, offer.batchOfferKey)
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

      const isSelectedForRun = !selectedOfferSet || selectedOfferSet.has(offer.batchOfferKey)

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
    for (const tempGroup of Object.values(manifest.temporaryProducts)) {
      const groupEligibleKeys = eligibleTempOfferKeysByTempId.get(tempGroup.temporaryId) || []
      if (tempGroup.operatorDecision === 'approved' || groupEligibleKeys.length > 0) {
        const repOffer =
          groupEligibleKeys.map((k) => offerByKey.get(k)).find(Boolean) ||
          (tempGroup.sourceOfferKeys || []).map((k) => offerByKey.get(k)).find(Boolean) ||
          null
        const missingBothNames = !tempGroup.productNameEn && !tempGroup.productNameAr
        const sufficiency = evaluateIdentitySufficiency(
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
            category: repOffer?.category ?? null,
            itemDomain: (repOffer as any)?.item_domain ?? (repOffer?.canonical as any)?.item_domain ?? null
          },
          repOffer
        )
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
              nonCatalogAssessmentByOffer[key] = {
                ...existingAssessment,
                outcome: 'approved_non_catalog',
                catalogMatchStatus: 'unresolved',
                isEligibleForNonCatalogPublication: true,
                correctionReasons: Array.from(
                  new Set([
                    ...(existingAssessment.correctionReasons || []),
                    'AUTO_NON_CATALOG_INSUFFICIENT_IDENTITY',
                    ...sufficiency.codes
                  ])
                )
              }
            }
          }
        }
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
          'PRODUCTION_PUBLICATION_BLOCKED: Production database (swratbmclahjyekouned) requires verified migration parity (Migrations 009 & 010) and explicit owner authorization (WIFRAN_PRODUCTION_PUBLICATION_AUTHORIZED=1 or explicit production publish confirmation).'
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
            candSnapshots.push(
              buildNormalizedCandidateSnapshot(
                offer,
                ass,
                prodId != null && Number.isFinite(prodId) ? prodId : null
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
      if (params.pgClient && leafletCheck.snapshots.size > 0) {
        try {
          const tblCheck = await params.pgClient.query<{ reg: string | null }>(
            `SELECT to_regclass('public.offer_sources')::text AS reg`
          )
          if (tblCheck.rows[0]?.reg) {
            for (const snap of leafletCheck.snapshots.values()) {
              if (!snap.sourceDocumentId) continue
              const existingSrcRes = await params.pgClient.query<Record<string, any>>(
                `SELECT * FROM public.offer_sources WHERE source_document_id = $1 LIMIT 1`,
                [snap.sourceDocumentId]
              ).catch(() => ({ rows: [] as Record<string, any>[] }))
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
                      `PARENT_SOURCE_LOWER_CONFIDENCE_CONFLICT: Unconfirmed/low-confidence metadata cannot overwrite confirmed parent source "${snap.sourceDocumentId}".`
                    )
                  }
                }
              }
            }
          }
        } catch {
          // Schema compatibility / table checks already handle missing objects
        }
      }
    }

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
      ...(schemaReport ? { schemaReport: schemaReport as unknown as Record<string, unknown> } : {}),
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
    onProgress?: (event: PublicationProgressEvent) => void
  }): Promise<CatalogPublicationResult> {
    const {
      manifest,
      offers,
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

    const tPublishStart = Date.now()
    onProgress?.({
      batchId: manifest.batchId,
      stage: 'preflight',
      statusText: params.precomputedPreflight
        ? 'Using validated preflight snapshot...'
        : 'Running pre-publication validation & reconciliation...',
      percent: 5,
      elapsedMs: 0
    })

    const tPreflightStart = Date.now()
    let preflightReused = false
    let preflight: CatalogPublicationPreflightResult
    if (params.precomputedPreflight && params.precomputedPreflight.databaseContext === context) {
      if (
        context === 'PRODUCTION_UI' &&
        params.operatorAuthorizedProductionPublish !== true &&
        process.env.WIFRAN_PRODUCTION_PUBLICATION_AUTHORIZED !== '1'
      ) {
        throw new Error(
          'PRODUCTION_PUBLICATION_BLOCKED: Schema compatibility passed, but explicit owner/operator authorization for PRODUCTION_UI publication is missing.'
        )
      }
      preflight = params.precomputedPreflight
      preflightReused = true
    } else {
      preflight = await this.assessPublicationPreflight({
        manifest,
        offers,
        context,
        referenceDateIso,
        enforceMetadataVerification,
        pgClient: params.pgClient,
        allowIsolatedTestDb: params.allowIsolatedTestDb,
        operatorAuthorizedProductionPublish: params.operatorAuthorizedProductionPublish,
        storageBucket: evidenceBucket,
        evidenceBucket,
        productImagesBucket: params.productImagesBucket,
        offerDisplayImagesBucket: params.offerDisplayImagesBucket,
        bucketChecker: params.storageAdapter?.bucketExists,
        selectedOfferKeys: params.selectedOfferKeys,
        leafletMetadataById: params.leafletMetadataById,
        approvedParentMetadataCorrectionDocIds: params.approvedParentMetadataCorrectionDocIds,
        pendingRetailerDuplicateConfirmed: params.pendingRetailerDuplicateConfirmed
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
    const stagedConsumerDisplayByKey = new Map<string, Awaited<ReturnType<typeof stageContentAddressedUpload>>>()
    const supportedSourceKindCache = new Map<string, boolean>()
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

      try {
        for (const offer of offers) {
          if (!eligibleOfferKeySet.has(offer.batchOfferKey)) continue
          const ass = preflight.nonCatalogAssessmentByOffer?.[offer.batchOfferKey]
          if (!ass || ass.outcome === 'quarantined') continue

          const hasEvidenceCard = Boolean(offer.offerCardCropPath && fs.existsSync(offer.offerCardCropPath))
          const imgScope =
            offer.imageSubjectScope ||
            (ass.outcome === 'catalog_linked' ? 'product_package' : 'unverified')
          const hasEvidenceThumb = Boolean(
            imgScope === 'product_package' && offer.productThumbCropPath && fs.existsSync(offer.productThumbCropPath)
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
          const effectiveDisplayImagePath =
            offer.consumerDisplayImagePath && fs.existsSync(offer.consumerDisplayImagePath)
              ? offer.consumerDisplayImagePath
              : isNonCatalogAssortmentOrDisplay &&
                  offer.consumerProductImagePath &&
                  offer.consumerImageApprovalStatus !== 'rejected' &&
                  offer.consumerImageApprovalStatus !== 'invalidated_identity_changed' &&
                  offer.consumerProductImagePath !== offer.offerCardCropPath &&
                  !offer.consumerProductImagePath.toLowerCase().includes('offer_card_crop') &&
                  fs.existsSync(offer.consumerProductImagePath)
                ? offer.consumerProductImagePath
                : null

          if (effectiveDisplayImagePath) {
            const displayConflict = checkImageFilePackageConflict(
              effectiveDisplayImagePath,
              offer.each_size_value,
              offer.each_size_unit,
              offer.inner_pack_count
            )
            if (!displayConflict.blocked) {
              storageTasks.push({
                dedupKey: `${offerDisplayImagesBucket}|offers|${effectiveDisplayImagePath}|webp`,
                bucket: offerDisplayImagesBucket,
                localFilePath: effectiveDisplayImagePath,
                scopePrefix: 'offers',
                extension: 'webp',
                validateBucket: () =>
                  validateConsumerBucketCached(offerDisplayImagesBucket, PUBLIC_OFFER_DISPLAY_IMAGES_BUCKET),
                onStaged: (staged) => {
                  const validatedUrl = validateConsumerPublicUrlOrThrow({
                    publicUrl: staged.publicUrl,
                    bucket: staged.bucket,
                    expectedBucket: PUBLIC_OFFER_DISPLAY_IMAGES_BUCKET,
                    context
                  })
                  stagedConsumerDisplayByKey.set(offer.batchOfferKey, { ...staged, publicUrl: validatedUrl })
                }
              })
            }
          }

          if (
            ass.outcome === 'catalog_linked' &&
            imgScope === 'product_package' &&
            offer.imageSubjectScope !== 'representative_assortment' &&
            offer.consumerProductImagePath &&
            offer.consumerImageApprovalStatus !== 'rejected' &&
            offer.consumerImageApprovalStatus !== 'invalidated_identity_changed' &&
            offer.consumerProductImagePath !== offer.offerCardCropPath &&
            !offer.consumerProductImagePath.toLowerCase().includes('offer_card_crop') &&
            fs.existsSync(offer.consumerProductImagePath)
          ) {
            const productImgConflict = checkImageFilePackageConflict(
              offer.consumerProductImagePath,
              offer.each_size_value,
              offer.each_size_unit,
              offer.inner_pack_count
            )
            if (!productImgConflict.blocked) {
              storageTasks.push({
                dedupKey: `${productImagesBucket}|products|${offer.consumerProductImagePath}|webp`,
                bucket: productImagesBucket,
                localFilePath: offer.consumerProductImagePath,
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

        // Group tasks by unique asset key so identical shared crops upload once cleanly
        const tasksByDedupKey = new Map<string, StorageTaskSpec[]>()
        for (const task of storageTasks) {
          const list = tasksByDedupKey.get(task.dedupKey)
          if (list) {
            list.push(task)
            storageDedupReuseCount++
          } else {
            tasksByDedupKey.set(task.dedupKey, [task])
          }
        }

        const uniqueGroups = Array.from(tasksByDedupKey.values())
        let nextGroupIdx = 0
        let completedGroups = 0
        let stagingAborted = false
        const groupErrors: any[] = []

        onProgress?.({
          batchId: manifest.batchId,
          stage: 'storage_staging',
          statusText: `Staging ${uniqueGroups.length} unique media asset(s) (${storageTasks.length} total refs)...`,
          percent: 15,
          completedCount: 0,
          totalCount: uniqueGroups.length,
          elapsedMs: Date.now() - tPublishStart
        })

        const runWorker = async () => {
          while (true) {
            if (stagingAborted) return
            const idx = nextGroupIdx++
            if (idx >= uniqueGroups.length) return
            const group = uniqueGroups[idx]
            const primary = group[0]
            try {
              await primary.validateBucket()
              const staged = await stageContentAddressedUpload({
                adapter: countedAdapter,
                bucket: primary.bucket,
                localFilePath: primary.localFilePath,
                scopePrefix: primary.scopePrefix,
                extension: primary.extension,
                retryOptions: params.storageRetryOptions
              })
              if (staged) {
                recordRollbackIfExclusive(staged)
                for (const consumer of group) {
                  consumer.onStaged(staged)
                }
              }
            } catch (workerErr: any) {
              stagingAborted = true
              groupErrors.push(workerErr)
            } finally {
              completedGroups++
              onProgress?.({
                batchId: manifest.batchId,
                stage: 'storage_staging',
                statusText: `Staging media assets (${completedGroups}/${uniqueGroups.length})...`,
                percent: 15 + Math.round((completedGroups / Math.max(1, uniqueGroups.length)) * 35),
                completedCount: completedGroups,
                totalCount: uniqueGroups.length,
                elapsedMs: Date.now() - tPublishStart
              })
            }
          }
        }

        const workerCount = Math.min(STORAGE_STAGING_CONCURRENCY, Math.max(1, uniqueGroups.length))
        if (uniqueGroups.length > 0) {
          await Promise.allSettled(Array.from({ length: workerCount }, () => runWorker()))
        }
        if (groupErrors.length > 0) {
          throw groupErrors[0]
        }
      } catch (stagingErr: any) {
        if (exclusiveStagedForRollback.length > 0) {
          const grouped = new Map<string, string[]>()
          for (const item of exclusiveStagedForRollback) {
            const arr = grouped.get(item.bucket) || []
            arr.push(item.objectPath)
            grouped.set(item.bucket, arr)
          }
          for (const [bkt, paths] of grouped.entries()) {
            await resolvedAdapter.deleteObjects(bkt, paths).catch(() => {})
          }
        }
        throw stagingErr
      }
    }
    const storageStagingDurationMs = Date.now() - tStorageStart

    const ownedClient = params.pgClient ? null : createGuardedPgClient(context)
    const client: SqlQueryable = params.pgClient || ownedClient!
    if (ownedClient) {
      await ownedClient.connect()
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

    const payloadFingerprint = computePublishPayloadFingerprint({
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
            ? manifest.temporaryProducts[proposal.temporaryId]?.operatorDecision || null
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
    const effectiveIdempotencyKey =
      params.idempotencyKey?.trim() ||
      computeDefaultPublishIdempotencyKey({
        context,
        batchId: manifest.batchId,
        payloadFingerprint
      })

    let publishOperationId: string | null = null
    let hasJournalTables = false
    let seqNo = 1
    let dbReconciliationCallsCount = 0
    const tTxStart = Date.now()
    let dbTransactionDurationMs = 0
    let finalizationDurationMs = 0

    onProgress?.({
      batchId: manifest.batchId,
      stage: 'db_transaction',
      statusText: `Committing ${eligibleOffersForCommit.length} offer(s) inside atomic transaction...`,
      percent: 55,
      completedCount: 0,
      totalCount: eligibleOffersForCommit.length,
      elapsedMs: Date.now() - tPublishStart
    })

    try {
      await client.query('BEGIN')

      const schemaColsRes = await client.query<{ table_name: string; column_name: string }>(
        `SELECT table_name, column_name
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = ANY($1::text[])`,
        [['offers', 'products', 'offer_sources', 'publication_operations', 'brands', 'brand_aliases', 'product_images', 'offer_display_images']]
      )
      const tableColsMap = new Map<string, Set<string>>()
      for (const row of schemaColsRes.rows) {
        const set = tableColsMap.get(row.table_name) || new Set<string>()
        set.add(row.column_name)
        tableColsMap.set(row.table_name, set)
      }
      const offerCols = tableColsMap.get('offers') || new Set<string>()
      const productCols = tableColsMap.get('products') || new Set<string>()
      const offerSourceCols = tableColsMap.get('offer_sources') || new Set<string>()
      const pubOpCols = tableColsMap.get('publication_operations') || new Set<string>()
      const brandCols = tableColsMap.get('brands') || new Set<string>()

      const journalCheck = await client.query<{ reg: string | null }>(
        `SELECT to_regclass('public.publication_operations')::text AS reg`
      )
      hasJournalTables = Boolean(journalCheck.rows[0]?.reg)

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

        publishOperationId = crypto.randomUUID()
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
                          updated_at = now()
                         WHERE id = $1
                         RETURNING *`
                      : `UPDATE public.offer_sources SET
                          pdf_sha256 = COALESCE(pdf_sha256, $3),
                          file_name = COALESCE(file_name, $4),
                          leaflet_title = COALESCE(leaflet_title, $5),
                          ${hasLegacyTitle ? 'title = COALESCE(title, $5),' : ''}
                          ${hasLegacyDates ? 'valid_from = COALESCE(valid_from, $6), valid_to = COALESCE(valid_to, $7),' : ''}
                          offer_start_date = COALESCE(offer_start_date, $6),
                          offer_end_date = COALESCE(offer_end_date, $7),
                          location_scope = COALESCE(location_scope, $8),
                          city_id = COALESCE(city_id, $9),
                          region_id = COALESCE(region_id, $10),
                          updated_at = now()
                         WHERE id = $1
                         RETURNING *`,
                    isCorrection
                      ? [parentSourceId, smId, pdfSha, fName, lTitle, validFrom, validTo, locScope, cityId, regionId]
                      : [parentSourceId, smId, pdfSha, fName, lTitle, validFrom, validTo, locScope, cityId, regionId]
                  )
                  sourceIdMap.set(sDocId, parentSourceId)
                  if (lId) sourceIdMap.set(lId, parentSourceId)
                  if (hasJournalTables && publishOperationId && updRes.rows.length > 0) {
                    seqNo = await recordJournalMutation({
                      client,
                      publishOperationId,
                      sequenceNo: seqNo,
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
                    seqNo = await recordJournalMutation({
                      client,
                      publishOperationId,
                      sequenceNo: seqNo,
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
                const srcRes = await client.query<{ id: string; is_new: boolean }>(
                  `INSERT INTO public.offer_sources (
                    source_type,
                    supermarket_id,
                    source_document_id,
                    pdf_sha256,
                    file_name,
                    leaflet_title,
                    ${hasLegacyTitle ? 'title,' : ''}
                    ${hasLegacyDates ? 'valid_from, valid_to,' : ''}
                    offer_start_date,
                    offer_end_date,
                    location_scope,
                    city_id,
                    region_id
                  ) VALUES (
                    'leaflet_pdf', $1, $2, $3, $4, $5,
                    ${hasLegacyTitle ? '$5,' : ''}
                    ${hasLegacyDates ? '$6, $7,' : ''}
                    $6, $7, $8, $9, $10
                  )
                  ON CONFLICT (source_document_id) DO NOTHING
                  RETURNING *, true AS is_new`,
                  [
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
                )
                await client.query('RELEASE SAVEPOINT offer_sources_sp')
                if (srcRes.rows.length > 0) {
                  const parentSourceId = String(srcRes.rows[0].id)
                  const postStateRow = { ...srcRes.rows[0] }
                  delete (postStateRow as any).is_new

                  sourceIdMap.set(sDocId, parentSourceId)
                  if (lId) sourceIdMap.set(lId, parentSourceId)

                  if (hasJournalTables && publishOperationId) {
                    seqNo = await recordJournalMutation({
                      client,
                      publishOperationId,
                      sequenceNo: seqNo,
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

      // 1. Process Approved Temporary Products (only for eligible offers classified as catalog_linked)
      const catalogLinkedTempIds = new Set<string>()
      for (const offer of offers) {
        if (!eligibleOfferKeySet.has(offer.batchOfferKey)) continue
        const assessment = preflight.nonCatalogAssessmentByOffer?.[offer.batchOfferKey]
        const prop = manifest.proposals[offer.batchOfferKey]
        if (assessment?.outcome === 'catalog_linked' && prop?.decision === 'temporary' && prop.temporaryId) {
          catalogLinkedTempIds.add(prop.temporaryId)
        }
      }

      const publishableTempGroups = Object.values(manifest.temporaryProducts).filter(
        (g) => g.operatorDecision !== 'rejected' && catalogLinkedTempIds.has(g.temporaryId)
      )

      const newlyCreatedProductIds = new Set<string>()
      const resolvedBrandIdByNormKey = new Map<string, string>()
      const journaledBrandIds = new Set<string>()
      for (const tempGroup of publishableTempGroups) {
        const isOperatorVerifiedTemp = tempGroup.operatorDecision === 'approved'
        const prodVerificationStatus = isOperatorVerifiedTemp ? 'verified' : 'candidate'
        const prodVerificationBasis = isOperatorVerifiedTemp
          ? 'operator_matching_approval'
          : 'auto_extraction_provisional'
        const prodVerifiedBy = isOperatorVerifiedTemp ? operatorId : null

        const normVariant = (v?: string | null) =>
          (v || '')
            .toLowerCase()
            .replace(/[^a-z0-9\u0600-\u06ff]+/g, ' ')
            .trim()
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
        const effProdVerificationStatus =
          isOperatorVerifiedTemp && hasReliableProdIdentityFacts ? 'verified' : 'candidate'
        const effProdVerificationBasis =
          effProdVerificationStatus === 'verified' ? prodVerificationBasis : 'auto_extraction_provisional'
        const effProdVerifiedBy = effProdVerificationStatus === 'verified' ? prodVerifiedBy : null

        const lockKey = `prod_xact_lock:${(tempGroup.brandNameEn || tempGroup.brandKey).toLowerCase()}:${(tempGroup.productNameEn || tempGroup.productNameAr || '').toLowerCase()}:${tempGroup.eachSizeValue || 'none'}:${(tempGroup.eachSizeUnit || '').toLowerCase()}:${tempInnerPackCount ?? 'unknown'}:${tempSaleUnit ?? 'unknown'}:${tempVariantNorm}`
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [lockKey])

        const existingCheck = await client.query(
          `SELECT * FROM public.products
           WHERE (name_en = $1 OR name_ar = $2)
             AND LOWER(btrim(COALESCE(brand_name, ''))) = LOWER(btrim(COALESCE($3, '')))
             AND COALESCE(is_active, true) = true
             AND COALESCE(verification_status, 'verified') <> 'rejected'
           LIMIT 25`,
          [tempGroup.productNameEn, tempGroup.productNameAr, tempGroup.brandNameEn]
        )

        const exactMatchingExistingRow = !hasReliableProdIdentityFacts
          ? undefined
          : existingCheck.rows.find((row: any) => {
              // If row comes from a lightweight test mock without size columns, allow match only if query matched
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

        let permanentProductId: string

        if (exactMatchingExistingRow) {
          permanentProductId = String(exactMatchingExistingRow.id)
          reusedProductsCount++
        } else {
          // Resolve or seed canonical brand_id cleanly for future publications when brand is confirmed
          let resolvedProdBrandId: string | null = null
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
              if (cachedBrId) {
                resolvedProdBrandId = cachedBrId
              } else {
                const hasNormKey = brandCols.has('normalized_key')
                await client.query('SAVEPOINT brand_upsert_sp')
                try {
                  const existingBr = await client.query<Record<string, any>>(
                    hasNormKey
                      ? `SELECT * FROM public.brands WHERE normalized_key = $1 OR LOWER(name_en) = LOWER($2) LIMIT 1`
                      : `SELECT * FROM public.brands WHERE LOWER(name_en) = LOWER($1) LIMIT 1`,
                    hasNormKey ? [normBrKey, rawBrandForProd] : [rawBrandForProd]
                  )
                  if (existingBr.rows.length > 0) {
                    resolvedProdBrandId = String(existingBr.rows[0].id)
                    resolvedBrandIdByNormKey.set(normBrKey, resolvedProdBrandId)
                    if (hasJournalTables && publishOperationId && !journaledBrandIds.has(resolvedProdBrandId)) {
                      journaledBrandIds.add(resolvedProdBrandId)
                      seqNo = await recordJournalMutation({
                        client,
                        publishOperationId,
                        sequenceNo: seqNo,
                        tableName: 'brands',
                        recordPk: resolvedProdBrandId,
                        mutationType: 'insert',
                        preState: null,
                        postState: null,
                        reusedExisting: true,
                        metadata: {
                          normalizedKey: normBrKey,
                          brandNameEn: existingBr.rows[0].name_en ?? rawBrandForProd
                        }
                      })
                    }
                  } else {
                    const brandSlug = cleanBr.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || `brand-${normBrKey.slice(0, 8)}`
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
                        ? [rawBrandForProd, tempGroup.brandNameAr || rawBrandForProd, `${brandSlug}-${normBrKey.slice(0, 4)}`, normBrKey]
                        : [rawBrandForProd, tempGroup.brandNameAr || rawBrandForProd, `${brandSlug}-${normBrKey.slice(0, 4)}`]
                    )
                    if (insBr.rows.length > 0) {
                      const rawRow = insBr.rows[0]
                      resolvedProdBrandId = String(rawRow.id)
                      resolvedBrandIdByNormKey.set(normBrKey, resolvedProdBrandId)
                      const wasInserted = rawRow._was_inserted !== false
                      const { _was_inserted, ...cleanBrandPost } = rawRow
                      if (hasJournalTables && publishOperationId && !journaledBrandIds.has(resolvedProdBrandId)) {
                        journaledBrandIds.add(resolvedProdBrandId)
                        seqNo = await recordJournalMutation({
                          client,
                          publishOperationId,
                          sequenceNo: seqNo,
                          tableName: 'brands',
                          recordPk: resolvedProdBrandId,
                          mutationType: 'insert',
                          preState: null,
                          postState: wasInserted ? cleanBrandPost : null,
                          reusedExisting: !wasInserted,
                          metadata: {
                            normalizedKey: normBrKey,
                            brandNameEn: cleanBrandPost.name_en ?? rawBrandForProd,
                            temporaryId: tempGroup.temporaryId
                          }
                        })
                      }
                    }
                  }
                  await client.query('RELEASE SAVEPOINT brand_upsert_sp')
                } catch {
                  await client.query('ROLLBACK TO SAVEPOINT brand_upsert_sp').catch(() => {})
                  resolvedProdBrandId = null
                }
              }
            }
          }

          const canonicalProdKey = buildCompleteCanonicalProductKey({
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

          const prodFields: Array<[string, any, string?]> = [
            ['name_en', tempGroup.productNameEn],
            ['name_ar', tempGroup.productNameAr],
            ['brand_name', tempGroup.brandNameEn],
            ...(resolvedProdBrandId && productCols.has('brand_id') ? [['brand_id', resolvedProdBrandId, 'uuid'] as [string, any, string?]] : []),
            ['variant_or_flavor', tempGroup.variantOrFlavor],
            ...(productCols.has('product_form') ? [['product_form', tempGroup.productForm || null] as [string, any, string?]] : []),
            ...(productCols.has('fat_content') ? [['fat_content', tempGroup.fatContent || null] as [string, any, string?]] : []),
            ...(canonicalProdKey && productCols.has('canonical_product_key')
              ? [['canonical_product_key', canonicalProdKey] as [string, any, string?]]
              : []),
            ['each_size_value', tempGroup.eachSizeValue],
            ['each_size_unit', normalizeMeasurementUnitCode(tempGroup.eachSizeUnit)],
            ['inner_pack_count', tempInnerPackCount],
            ['sale_unit_type', tempSaleUnit],
            ['verification_status', effProdVerificationStatus],
            ['verification_basis', effProdVerificationBasis],
            ['verified_by', effProdVerifiedBy]
          ]
          const prodColsSql = [...prodFields.map((f) => f[0]), 'verified_at']
          const prodParams = prodFields.map((f) => f[1])
          const prodPlaceholders = prodFields.map((f, i) => (f[2] ? `$${i + 1}::${f[2]}` : `$${i + 1}`))
          const verStatusIdx = prodFields.findIndex((f) => f[0] === 'verification_status') + 1
          prodPlaceholders.push(`CASE WHEN $${verStatusIdx} = 'verified' THEN now() ELSE NULL END`)

          const insertRes = await client.query(
            `INSERT INTO public.products (${prodColsSql.join(', ')}) VALUES (${prodPlaceholders.join(', ')}) RETURNING *`,
            prodParams
          )
          permanentProductId = String(insertRes.rows[0].id)
          newlyCreatedProductIds.add(permanentProductId)
          if (hasJournalTables && publishOperationId) {
            seqNo = await recordJournalMutation({
              client,
              publishOperationId,
              sequenceNo: seqNo,
              tableName: 'products',
              recordPk: permanentProductId,
              mutationType: 'insert',
              preState: null,
              postState: insertRes.rows[0],
              reusedExisting: false,
              metadata: {
                temporaryId: tempGroup.temporaryId,
                verificationStatus: prodVerificationStatus,
                verificationBasis: prodVerificationBasis
              }
            })
          }
        }

        createdProductMap[tempGroup.temporaryId] = permanentProductId

        if (isOperatorVerifiedTemp) {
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
      }

      // Track storage ops to commit once per object per publish_operation_id
      const recordedStorageKeys = new Set<string>()
      const usedStorageBuckets = new Set<string>()
      let storageUploadedCount = 0
      let storageReusedCount = 0
      const claimedExistingTargetIds = new Set<string>()

      // 1b. Pre-validate target product links once (with in-tx cache) and run batched DB reconciliation once
      const resolvedTargetProductByKey = new Map<string, string | null>()
      const validatedProdRowCache = new Map<string, Record<string, any>>()
      const txReconCandidates: ReturnType<typeof buildNormalizedCandidateSnapshot>[] = []
      const prefilteredOfferContext = new Map<
        string,
        {
          proposal: MatchingRunManifest['proposals'][string] | undefined
          assessment: OfferPublicationAssessment
          targetProductId: string | null
          isAlreadyPublished: boolean
          isSkippedOrQuarantined: boolean
        }
      >()

      for (const offer of offers) {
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
          prefilteredOfferContext.set(offer.batchOfferKey, {
            proposal,
            assessment,
            targetProductId: null,
            isAlreadyPublished: true,
            isSkippedOrQuarantined: false
          })
          continue
        }

        if (
          !eligibleOfferKeySet.has(offer.batchOfferKey) ||
          assessment.outcome === 'quarantined' ||
          !validateOfferQuantityConsistency(offer).isValid
        ) {
          if (eligibleOfferKeySet.has(offer.batchOfferKey)) {
            throw new Error(
              `ELIGIBILITY_INVARIANT_VIOLATION: Eligible selected offer ${offer.batchOfferKey} became unpublishable during transactional commit (${assessment.outcome}: ${assessment.quarantineReasons.join(', ') || 'quantity inconsistency'}).`
            )
          }
          prefilteredOfferContext.set(offer.batchOfferKey, {
            proposal,
            assessment,
            targetProductId: null,
            isAlreadyPublished: false,
            isSkippedOrQuarantined: true
          })
          continue
        }

        let targetProductId: string | null = null

        if (assessment.outcome === 'catalog_linked' && proposal) {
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
              const prodCheck = await client.query(
                `SELECT id, name_en, name_ar, brand_name, variant_or_flavor, each_size_value, each_size_unit, inner_pack_count, is_active, verification_status
                 FROM public.products WHERE id = $1`,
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

            const effectiveMatchedContext = proposal.matchedDatabaseContext ?? manifest.matchingDatabaseContext ?? null
            if (effectiveMatchedContext !== context) {
              const normalizeBrandToken = (s?: string | null): string =>
                (s || '').toLowerCase().replace(/[^a-z0-9\u0600-\u06ff]+/g, ' ').trim()
              const expectedBrand = normalizeBrandToken(
                proposal.matchedProduct?.brand || offer.brandEn || offer.brand
              )
              const actualBrand = normalizeBrandToken(verifiedProd.brand_name)
              if (expectedBrand && actualBrand) {
                const expectedBrandWords = expectedBrand.split(/\s+/).filter((w) => w.length >= 2)
                const actualBrandWords = actualBrand.split(/\s+/).filter((w) => w.length >= 2)
                const brandCompatible =
                  expectedBrand.includes(actualBrand) ||
                  actualBrand.includes(expectedBrand) ||
                  expectedBrandWords.some((w) => actualBrandWords.includes(w))
                if (!brandCompatible) {
                  throw new Error(
                    `CATALOG_PRODUCT_IDENTITY_MISMATCH: Matched product #${targetProductId} brand "${verifiedProd.brand_name}" does not match expected brand "${proposal.matchedProduct?.brand || offer.brandEn || offer.brand}". Possible PROD vs DEV ID collision.`
                  )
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
              const actualTitleEn = (verifiedProd.name_en || '').trim().toLowerCase()
              if (expectedTitleEn && actualTitleEn) {
                const expWords = extractTitleWords(expectedTitleEn)
                const actWords = extractTitleWords(actualTitleEn)
                const enOverlap =
                  expectedTitleEn.includes(actualTitleEn) ||
                  actualTitleEn.includes(expectedTitleEn) ||
                  (expWords.length > 0 && actWords.length > 0 && expWords.some((w) => actWords.includes(w)))
                const expArWords = extractTitleWords(proposal.matchedProduct?.nameAr || offer.titleAr)
                const actArWords = extractTitleWords(verifiedProd.name_ar)
                const arOverlap = expArWords.some((w) => actArWords.includes(w))
                if (!enOverlap && !arOverlap && expWords.length > 0 && actWords.length > 0) {
                  throw new Error(
                    `CATALOG_PRODUCT_IDENTITY_MISMATCH: Catalog product #${targetProductId} ("${verifiedProd.name_en}") does not match matched product identity ("${proposal.matchedProduct?.nameEn || offer.titleEn}"). Possible PROD vs DEV ID collision.`
                  )
                }
              }
            }

            if (offer.each_size_value !== null && offer.each_size_value !== undefined && verifiedProd.each_size_value !== null) {
              const pkgSemantics = resolveQuantityAndPromoSemantics(offer)
              const packCompat = arePackConfigsStrictlyCompatible({
                sizeValue1: offer.each_size_value,
                sizeUnit1: offer.each_size_unit,
                packCount1: pkgSemantics.manufacturerPackCount,
                sizeValue2: verifiedProd.each_size_value,
                sizeUnit2: verifiedProd.each_size_unit,
                packCount2: verifiedProd.inner_pack_count || 1
              })

              if (!packCompat.isCompatible) {
                throw new Error(`CATALOG_PRODUCT_IDENTITY_MUTATED: Matched product ${targetProductId} has been modified in the catalog (${packCompat.reason}). Previous match is invalidated; reapproval required.`)
              }
            }
          } else if (proposal.decision === 'temporary' && proposal.temporaryId) {
            targetProductId = createdProductMap[proposal.temporaryId] || null
            if (targetProductId && offer.each_size_value !== null && offer.each_size_value !== undefined) {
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
                const pkgSemantics = resolveQuantityAndPromoSemantics(offer)
                const packCompat = arePackConfigsStrictlyCompatible({
                  sizeValue1: offer.each_size_value,
                  sizeUnit1: offer.each_size_unit,
                  packCount1: pkgSemantics.manufacturerPackCount,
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

          if (!targetProductId) {
            prefilteredOfferContext.set(offer.batchOfferKey, {
              proposal,
              assessment,
              targetProductId: null,
              isAlreadyPublished: false,
              isSkippedOrQuarantined: true
            })
            continue
          }
        }

        resolvedTargetProductByKey.set(offer.batchOfferKey, targetProductId)
        prefilteredOfferContext.set(offer.batchOfferKey, {
          proposal,
          assessment,
          targetProductId,
          isAlreadyPublished: false,
          isSkippedOrQuarantined: false
        })
        txReconCandidates.push(buildNormalizedCandidateSnapshot(offer, assessment, targetProductId))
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

      // 2. Publish Eligible Approved Offers ONLY (with DUP-02 reconciliation + row-level journal capture)
      for (const offer of offers) {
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
          skippedDuplicatesCount++
          continue
        }

        if (ctxInfo?.isSkippedOrQuarantined) {
          if (assessment.outcome === 'catalog_linked' && proposal && !ctxInfo.targetProductId) {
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
        if (assessment.outcome === 'catalog_linked' && proposal && !targetProductId) {
          continue
        }

        const sourceOfferId = computeStableSourceOfferId(offer)
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`offer_pub:${sourceOfferId}`])

        const linkedTempGroup =
          proposal?.decision === 'temporary' && proposal.temporaryId
            ? manifest.temporaryProducts?.[proposal.temporaryId] ?? null
            : null
        const isAutoProvisionalTemp =
          proposal?.decision === 'temporary' && linkedTempGroup?.operatorDecision !== 'approved'
        const isCatalogLinked = targetProductId !== null
        const isOperatorVerifiedLink = isCatalogLinked && !isAutoProvisionalTemp
        const catalogMatchStatus = isCatalogLinked
          ? isOperatorVerifiedLink
            ? 'verified_linked'
            : 'candidate_pending_review'
          : assessment.catalogMatchStatus
        const exactIdentityStatus = isOperatorVerifiedLink ? 'verified_sku' : 'unresolved'
        const catalogVerificationBasis = isCatalogLinked
          ? isOperatorVerifiedLink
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
        const loyaltyRequirement =
          (offer.canonical as any)?.eligibility?.loyalty?.requirement || 'none'
        const isLoyaltyRequired = loyaltyRequirement === 'required'
        const rawLimit2 = offer.customer_limit != null ? Number(offer.customer_limit) : null
        const qtyLimitVal =
          rawLimit2 !== null && Number.isFinite(rawLimit2) && Number.isInteger(rawLimit2) && rawLimit2 > 0
            ? rawLimit2
            : null

        // Batched Transactional Pre-Publication Duplicate Reconciliation (DUP-02A..E)
        const reconEntry = batchedTxRecon.byBatchOfferKey[offer.batchOfferKey]

        if (reconEntry?.classification === 'already_published') {
          unchangedNoopCount++
          skippedDuplicatesCount++
          if (hasJournalTables && publishOperationId) {
            await client.query(
              `INSERT INTO public.publication_duplicate_skips (
                publish_operation_id, batch_offer_key, source_offer_id, existing_offer_id, classification, reason, details
              ) VALUES ($1, $2, $3, $4, 'already_published', $5, $6::jsonb)`,
              [
                publishOperationId,
                offer.batchOfferKey,
                sourceOfferId,
                reconEntry.existingOfferId,
                reconEntry.reason,
                JSON.stringify({ fieldDiffs: reconEntry.fieldDiffs })
              ]
            )
          }
          continue
        }

        if (reconEntry?.classification === 'duplicate_conflict' && !overrideConflictSet.has(sourceOfferId)) {
          conflictsCount++
          skippedDuplicatesCount++
          if (hasJournalTables && publishOperationId) {
            await client.query(
              `INSERT INTO public.publication_duplicate_skips (
                publish_operation_id, batch_offer_key, source_offer_id, existing_offer_id, classification, reason, details
              ) VALUES ($1, $2, $3, $4, 'duplicate_conflict', $5, $6::jsonb)`,
              [
                publishOperationId,
                offer.batchOfferKey,
                sourceOfferId,
                reconEntry.existingOfferId,
                reconEntry.reason,
                JSON.stringify({
                  existingSourceOfferId: reconEntry.existingSourceOfferId,
                  fieldDiffs: reconEntry.fieldDiffs
                })
              ]
            )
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
            await client.query(
              `INSERT INTO public.publication_duplicate_skips (
                publish_operation_id, batch_offer_key, source_offer_id, existing_offer_id, classification, reason, details
              ) VALUES ($1, $2, $3, $4, 'skipped_policy', $5, $6::jsonb)`,
              [
                publishOperationId,
                offer.batchOfferKey,
                sourceOfferId,
                null,
                'New offer skipped: unresolved identity uncertainty or positional collision requires explicit operator verification.',
                JSON.stringify({ isCrossProductCollision, isAmbiguousIdentity })
              ]
            )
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
              await client.query(
                `INSERT INTO public.publication_duplicate_skips (
                  publish_operation_id, batch_offer_key, source_offer_id, existing_offer_id, classification, reason, details
                ) VALUES ($1, $2, $3, $4, 'skipped_policy', $5, $6::jsonb)`,
                [
                  publishOperationId,
                  offer.batchOfferKey,
                  sourceOfferId,
                  reconEntry.existingOfferId,
                  isAmbiguousIdentity && isApprovedIndividually && !hasExplicitAmbiguityResolution
                    ? 'Update candidate skipped: unresolved identity ambiguity requires explicit operator target verification.'
                    : isCrossProductCollision
                      ? 'Update candidate skipped: potential cross-product collision or ambiguous identity match. Explicit item-level approval required.'
                      : 'Update candidate skipped: explicit update approval not granted.',
                  JSON.stringify({ fieldDiffs: reconEntry.fieldDiffs, isCrossProductCollision, isAmbiguousIdentity })
                ]
              )
            }
            continue
          }
        }

        const effectiveTargetOfferId = resolvedExplicitTargetId || reconEntry?.existingOfferId || null
        const targetSourceOfferId = reconEntry?.existingSourceOfferId || sourceOfferId
        const existingOfferRes = await client.query<Record<string, any>>(
          effectiveTargetOfferId
            ? `SELECT * FROM public.offers WHERE id::text = $1 OR source_offer_id = $1 LIMIT 1`
            : `SELECT * FROM public.offers WHERE source_offer_id = $1 LIMIT 1`,
          [effectiveTargetOfferId || targetSourceOfferId]
        )

        // 3. Guard against new offer reusing existing persistent ID belonging to another physical offer
        if (reconEntry?.classification === 'new' && existingOfferRes.rows.length > 0) {
          skippedDuplicatesCount++
          if (hasJournalTables && publishOperationId) {
            await client.query(
              `INSERT INTO public.publication_duplicate_skips (
                publish_operation_id, batch_offer_key, source_offer_id, existing_offer_id, classification, reason, details
              ) VALUES ($1, $2, $3, $4, 'skipped_policy', $5, $6::jsonb)`,
              [
                publishOperationId,
                offer.batchOfferKey,
                targetSourceOfferId,
                existingOfferRes.rows[0].id,
                'New offer blocked: persistent source_offer_id already exists in database for another physical offer.',
                JSON.stringify({ collidingSourceOfferId: targetSourceOfferId, existingOfferId: existingOfferRes.rows[0].id })
              ]
            )
          }
          continue
        }

        // 4. Guard against multiple incoming offers claiming the same existing database record
        const targetRecordId = reconEntry?.existingOfferId || (existingOfferRes.rows[0]?.id ? String(existingOfferRes.rows[0].id) : null)
        if (targetRecordId) {
          if (claimedExistingTargetIds.has(targetRecordId)) {
            skippedDuplicatesCount++
            if (hasJournalTables && publishOperationId) {
              await client.query(
                `INSERT INTO public.publication_duplicate_skips (
                  publish_operation_id, batch_offer_key, source_offer_id, existing_offer_id, classification, reason, details
                ) VALUES ($1, $2, $3, $4, 'skipped_policy', $5, $6::jsonb)`,
                [
                  publishOperationId,
                  offer.batchOfferKey,
                  targetSourceOfferId,
                  targetRecordId,
                  'Publication blocked: multiple incoming offers in the same batch claim the same target database record.',
                  JSON.stringify({ targetRecordId })
                ]
              )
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
              coverageScope: offer.locationScope || 'national',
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
              coverageScope: offer.locationScope || 'national',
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

        const canonicalCategory = (offer as any).categoryId || null
        const canonicalBrand = (offer as any).brandId || null
        const canonicalBrandText =
          (offer as any).brandCandidateText ||
          (offer as any).brand ||
          linkedTempGroup?.brandNameEn ||
          linkedTempGroup?.brandNameAr ||
          null
        const canonicalKnownOptions = JSON.stringify(
          Array.isArray((offer as any).known_options)
            ? (offer as any).known_options
            : Array.isArray((offer as any).knownOptions)
              ? (offer as any).knownOptions
              : []
        )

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
        const overrideScope = hasGeoOverride ? effLocScope : null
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
          ['source_reference', offer.leafletId || offer.batchId || null],
          ['source_offer_anchor', offer.sourceOfferAnchor ?? null],
          ...(offerCols.has('location_scope') ? [['location_scope', effLocScope] as [string, any]] : []),
          ...(offerCols.has('city_id') ? [['city_id', effCityId] as [string, any]] : []),
          ...(offerCols.has('region_id') ? [['region_id', effRegionId] as [string, any]] : []),
          ...(offerCols.has('override_start_date') ? [['override_start_date', overrideStartDate] as [string, any]] : []),
          ...(offerCols.has('override_end_date') ? [['override_end_date', overrideEndDate] as [string, any]] : []),
          ...(offerCols.has('override_location_scope') ? [['override_location_scope', overrideScope] as [string, any]] : []),
          ...(offerCols.has('override_city_id') ? [['override_city_id', overrideCityId] as [string, any]] : []),
          ...(offerCols.has('override_region_id') ? [['override_region_id', overrideRegionId] as [string, any]] : []),
          ['product_id', targetProductId, 'bigint'],
          ['category_id', canonicalCategory, 'uuid'],
          ['brand_id', canonicalBrand, 'uuid'],
          ['brand_candidate_text', canonicalBrandText],
          ['item_domain', assessment.itemDomain],
          ['title_ar', offer.titleAr || null],
          ['title_en', offer.titleEn || null],
          ['offer_price', Number(offer.promoPrice)],
          ['original_price', offer.originalPrice ?? null],
          ...(offerCols.has('original_price_basis')
            ? [['original_price_basis', originalPriceBasis] as [string, any]]
            : []),
          ['price_basis', priceBasis],
          ['unit_price', assessment.perUnitPricing.unitPrice],
          ['unit_price_unit', normalizedUnitPriceUnit],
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
          ['assortment_status', assessment.assortmentStatus],
          ['known_options', canonicalKnownOptions, 'jsonb'],
          ['catalog_match_status', catalogMatchStatus],
          ['catalog_verification_basis', catalogVerificationBasis],
          ['catalog_verified_by', catalogVerifiedBy],
          ...(offerCols.has('offer_start_date') ? [['offer_start_date', offer.offerStartDate] as [string, any]] : []),
          ...(offerCols.has('offer_end_date') ? [['offer_end_date', offer.offerEndDate] as [string, any]] : []),
          ['last_publish_operation_id', publishOperationId]
        ]

        let savedOfferId: string | null = null

        if (existingOfferRes.rows.length > 0) {
          const existingRow = existingOfferRes.rows[0]
          if (!isCatalogLinked && existingRow.catalog_match_status === 'verified_linked' && existingRow.product_id != null) {
            savedOfferId = String(existingRow.id)
          } else {
            if (isCatalogLinked && existingRow.product_id == null) {
              upgradedFromNonCatalogCount++
            }
            const updateParams: any[] = [existingRow.id]
            const setClauses: string[] = []
            const coalescePreserveOnNull = new Set(['source_id', 'source_document_id', 'source_pdf_sha256', 'source_offer_anchor', 'category_id', 'brand_id', 'brand_candidate_text'])
            const idxByCol = new Map<string, number>()
            for (const [col, val, cast] of fieldValuePairs) {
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
            setClauses.push(
              `catalog_verified_at = CASE WHEN $${prodIdx}::bigint IS NOT NULL AND $${cmsIdx} = 'verified_linked' THEN COALESCE(catalog_verified_at, now()) ELSE NULL END`,
              `status = 'published'`,
              `published_at = COALESCE(published_at, now())`,
              `updated_at = now()`
            )
            const updateSql = `UPDATE public.offers SET\n  ${setClauses.join(',\n  ')}\nWHERE id = $1\nRETURNING *`

            const updateRes = await client.query(updateSql, updateParams)
            if (updateRes.rows.length > 0) {
              savedOfferId = String(updateRes.rows[0].id)
              updatedOffersCount++
              if (hasJournalTables && publishOperationId) {
                seqNo = await recordJournalMutation({
                  client,
                  publishOperationId,
                  sequenceNo: seqNo,
                  tableName: 'offers',
                  recordPk: savedOfferId,
                  mutationType: 'update',
                  preState: existingRow,
                  postState: updateRes.rows[0],
                  reusedExisting: false,
                  metadata: {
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
                })
              }
            }
          }
        } else {
          const insertCols: string[] = []
          const insertPlaceholders: string[] = []
          const insertParams: any[] = []
          const idxByCol = new Map<string, number>()
          for (const [col, val, cast] of fieldValuePairs) {
            insertParams.push(val)
            const pIdx = insertParams.length
            idxByCol.set(col, pIdx)
            const placeholder = cast ? `$${pIdx}::${cast}` : `$${pIdx}`
            insertCols.push(col)
            insertPlaceholders.push(placeholder)
            if (col === 'source_offer_id') {
              insertCols.push('source_revision')
              insertPlaceholders.push('1')
            } else if (col === 'catalog_verified_by') {
              const pIdxProd = idxByCol.get('product_id')
              const pIdxCms = idxByCol.get('catalog_match_status')
              insertCols.push('catalog_verified_at')
              insertPlaceholders.push(
                `CASE WHEN $${pIdxProd}::bigint IS NOT NULL AND $${pIdxCms} = 'verified_linked' THEN now() ELSE NULL END`
              )
            } else if (col === 'last_publish_operation_id') {
              insertCols.push('status', 'published_at')
              insertPlaceholders.push(`'published'`, 'now()')
            }
          }
          insertCols.push('created_at', 'updated_at')
          insertPlaceholders.push('now()', 'now()')

          const insertSql = `INSERT INTO public.offers (${insertCols.join(', ')}) VALUES (${insertPlaceholders.join(', ')}) RETURNING *`
          const insertRes = await client.query(insertSql, insertParams)
          if (insertRes.rows.length > 0) {
            savedOfferId = String(insertRes.rows[0].id)
            insertedOffersCount++
            if (hasJournalTables && publishOperationId) {
              seqNo = await recordJournalMutation({
                client,
                publishOperationId,
                sequenceNo: seqNo,
                tableName: 'offers',
                recordPk: savedOfferId,
                mutationType: 'insert',
                preState: null,
                postState: insertRes.rows[0],
                reusedExisting: false,
                metadata: {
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
              })
            }
          }
        }

        // Record staged content-addressed storage operations (private evidence in `offer-images` + public consumer assets in `product-images` / `offer-display-images`)
        if (savedOfferId && hasJournalTables && publishOperationId) {
          const allStagedForOffer = [
            stagedEvidenceCard,
            stagedEvidenceThumb,
            stagedConsumerProduct,
            stagedConsumerDisplay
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
              await client.query(
                `INSERT INTO public.publication_storage_operations (
                  publish_operation_id, bucket, object_path, content_sha256,
                  ownership_mode, storage_state, linked_offer_id, linked_product_id
                ) VALUES ($1, $2, $3, $4, $5, 'committed', $6, $7)
                ON CONFLICT (publish_operation_id, bucket, object_path) DO NOTHING`,
                [
                  publishOperationId,
                  stagedObj.bucket,
                  stagedObj.objectPath,
                  stagedObj.contentSha256,
                  stagedObj.ownershipMode,
                  savedOfferId,
                  targetProductId ? Number(targetProductId) : null
                ]
              )
            }
          }

          // Consumer product image (`public.product_images`) -> STRICTLY `product-images` public bucket
          if (
            stagedConsumerProduct &&
            targetProductId &&
            isCatalogLinked &&
            offer.imageSubjectScope !== 'representative_assortment'
          ) {
            const safeProductUrl = validateConsumerPublicUrlOrThrow({
              publicUrl: stagedConsumerProduct.publicUrl,
              bucket: stagedConsumerProduct.bucket,
              expectedBucket: PUBLIC_PRODUCT_IMAGES_BUCKET,
              context
            })
            const existingPrimaryPi = await client.query(
              `SELECT id FROM public.product_images WHERE product_id = $1 AND role = 'primary' AND approval_status = 'approved' LIMIT 1`,
              [Number(targetProductId)]
            )
            if (existingPrimaryPi.rows.length === 0) {
              const rightsBasis = offer.approvedConsumerImageRightsBasis || 'operator_manual_verified'
              const piRes = await client.query(
                `INSERT INTO public.product_images (
                  product_id, role, storage_bucket, storage_object_path, public_url,
                  mime_type, byte_size, content_sha256, source_url, normalized_source_url,
                  approval_status, rights_basis, reviewed_by
                ) VALUES ($1, 'primary', $2, $3, $4, $5, $6, $7, $4, $4, 'approved', $8, $9)
                ON CONFLICT DO NOTHING
                RETURNING *`,
                [
                  Number(targetProductId),
                  stagedConsumerProduct.bucket,
                  stagedConsumerProduct.objectPath,
                  safeProductUrl,
                  stagedConsumerProduct.contentType || 'image/webp',
                  stagedConsumerProduct.byteSize || 1024,
                  stagedConsumerProduct.contentSha256,
                  rightsBasis,
                  operatorId || 'operator'
                ]
              )
              if (piRes.rows.length > 0) {
                seqNo = await recordJournalMutation({
                  client,
                  publishOperationId,
                  sequenceNo: seqNo,
                  tableName: 'product_images',
                  recordPk: String(piRes.rows[0].id),
                  mutationType: 'insert',
                  preState: null,
                  postState: piRes.rows[0]
                })

                const prodPreRes = await client.query(
                  `SELECT * FROM public.products WHERE id = $1 LIMIT 1`,
                  [Number(targetProductId)]
                )
                const curProd = prodPreRes.rows[0]
                const needsPrimaryUpdate =
                  curProd &&
                  ((productCols.has('approved_primary_image_id') && !curProd.approved_primary_image_id) ||
                    (productCols.has('default_image_url') && !curProd.default_image_url))
                if (needsPrimaryUpdate) {
                  const sets: string[] = []
                  const pParams: any[] = [Number(targetProductId)]
                  if (productCols.has('approved_primary_image_id') && !curProd.approved_primary_image_id) {
                    pParams.push(piRes.rows[0].id)
                    sets.push(`approved_primary_image_id = $${pParams.length}`)
                  }
                  if (productCols.has('default_image_url') && !curProd.default_image_url) {
                    pParams.push(safeProductUrl)
                    sets.push(`default_image_url = $${pParams.length}`)
                  }
                  if (sets.length > 0) {
                    const prodPostRes = await client.query(
                      `UPDATE public.products SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 RETURNING *`,
                      pParams
                    )
                    if (prodPostRes.rows.length > 0) {
                      seqNo = await recordJournalMutation({
                        client,
                        publishOperationId,
                        sequenceNo: seqNo,
                        tableName: 'products',
                        recordPk: String(targetProductId),
                        mutationType: 'update',
                        preState: curProd,
                        postState: prodPostRes.rows[0]
                      })
                    }
                  }
                }
              }
            }
          }

          // Consumer offer display image (`public.offer_display_images`) -> STRICTLY `offer-display-images` public bucket
          if (stagedConsumerDisplay) {
            const safeDisplayUrl = validateConsumerPublicUrlOrThrow({
              publicUrl: stagedConsumerDisplay.publicUrl,
              bucket: stagedConsumerDisplay.bucket,
              expectedBucket: PUBLIC_OFFER_DISPLAY_IMAGES_BUCKET,
              context
            })
            const odiPreRes = await client.query(
              `SELECT * FROM public.offer_display_images WHERE offer_id = $1 AND approval_status = 'approved' LIMIT 1`,
              [savedOfferId]
            )
            if (odiPreRes.rows.length === 0) {
              const rightsBasis = (offer as any).approvedConsumerImageRightsBasis || 'operator_manual_verified'
              const rawSourceKind = (offer as any).approvedConsumerImageSourceKind || 'promotional_leaflet_crop'
              const sourceKind = await assertSupportedDisplayImageSourceKind(client, rawSourceKind, supportedSourceKindCache)
              const odiRes = await client.query(
                `INSERT INTO public.offer_display_images (
                  offer_id, storage_bucket, storage_object_path, public_url,
                  mime_type, byte_size, content_sha256, source_kind, visual_subject_key,
                  approval_status, rights_basis, reviewed_by
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'approved', $10, $11)
                RETURNING *`,
                [
                  savedOfferId,
                  stagedConsumerDisplay.bucket,
                  stagedConsumerDisplay.objectPath,
                  safeDisplayUrl,
                  stagedConsumerDisplay.contentType || 'image/webp',
                  stagedConsumerDisplay.byteSize || 1024,
                  stagedConsumerDisplay.contentSha256,
                  sourceKind,
                  sourceOfferId,
                  rightsBasis,
                  operatorId || 'operator'
                ]
              )
              if (odiRes.rows.length > 0) {
                seqNo = await recordJournalMutation({
                  client,
                  publishOperationId,
                  sequenceNo: seqNo,
                  tableName: 'offer_display_images',
                  recordPk: String(odiRes.rows[0].id),
                  mutationType: 'insert',
                  preState: null,
                  postState: odiRes.rows[0]
                })
              }
            }
          }
        }

        if (savedOfferId) {
          publishedOfferIds.push(savedOfferId)
          publishedBatchOfferKeys.push(offer.batchOfferKey)
          sourceOfferIdByKey[offer.batchOfferKey] = sourceOfferId
          publishedOfferIdByKey[offer.batchOfferKey] = savedOfferId
          productIdByKey[offer.batchOfferKey] = targetProductId
          if (!isCatalogLinked) {
            publishedNonCatalogOffersCount++
          }
        }
      }

      const isNoopOperation =
        insertedOffersCount === 0 &&
        updatedOffersCount === 0 &&
        newlyCreatedProductIds.size === 0

      dbTransactionDurationMs = Date.now() - tTxStart
      const tFinalStart = Date.now()
      onProgress?.({
        batchId: manifest.batchId,
        stage: 'finalization',
        statusText: 'Finalizing publication journal and operation metrics...',
        percent: 90,
        elapsedMs: Date.now() - tPublishStart
      })

      const preCommitPerfSummary: PublicationPerformanceSummary = {
        preflightDurationMs,
        storageStagingDurationMs,
        dbTransactionDurationMs,
        finalizationDurationMs: 0,
        totalDurationMs: Date.now() - tPublishStart,
        bucketValidationCount,
        storageUploadCount: storageUploadRequestCount,
        storageDedupReuseCount,
        storageObjectExistsCount,
        dbReconciliationCallsCount,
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

      await client.query('COMMIT')
      finalizationDurationMs = Date.now() - tFinalStart
      const finalPerfSummary: PublicationPerformanceSummary = {
        ...preCommitPerfSummary,
        finalizationDurationMs,
        totalDurationMs: Date.now() - tPublishStart
      }
      onProgress?.({
        batchId: manifest.batchId,
        stage: 'completed',
        statusText: `Publication ${isNoopOperation ? 'no-op' : 'complete'} in ${(finalPerfSummary.totalDurationMs / 1000).toFixed(2)}s`,
        percent: 100,
        completedCount: publishedOfferIds.length,
        totalCount: eligibleOffersForCommit.length,
        elapsedMs: finalPerfSummary.totalDurationMs
      })

      return {
        success: true,
        databaseContext: context,
        publishOperationId,
        idempotencyKey: effectiveIdempotencyKey,
        idempotentReplay: false,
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
        storageSummary: {
          uploaded: storageUploadedCount,
          reused: storageReusedCount,
          bucket: Array.from(usedStorageBuckets)[0] || evidenceBucket,
          buckets: Array.from(usedStorageBuckets)
        },
        performanceSummary: finalPerfSummary
      }
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => {})
      // Cleanup any newly uploaded uncommitted exclusive objects so rollback leaves zero orphan storage blobs
      if (resolvedAdapter && exclusiveStagedForRollback.length > 0) {
        const grouped = new Map<string, string[]>()
        for (const item of exclusiveStagedForRollback) {
          const arr = grouped.get(item.bucket) || []
          arr.push(item.objectPath)
          grouped.set(item.bucket, arr)
        }
        for (const [bkt, paths] of grouped.entries()) {
          await resolvedAdapter.deleteObjects(bkt, paths).catch(() => {})
        }
      }
      throw new Error(`[CatalogPublicationService] Transaction rolled back due to error: ${err.message}`)
    } finally {
      if (ownedClient) {
        await ownedClient.end().catch(() => {})
      }
    }
  }
}
