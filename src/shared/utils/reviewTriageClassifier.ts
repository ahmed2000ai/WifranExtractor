import type {
  LeafletBatchItem,
  MetadataAcceptanceStatus,
  OfferEligibilityStatus,
  ReviewTriageCategory,
  UnifiedBatchOffer
} from '../types/batchExtraction'
import type {
  MatchingProposal,
  MatchingRunManifest,
  NonCatalogOfferApproval,
  OfferPublicationAssessment,
  TemporaryProductGroup
} from '../types/catalogMatching'
import { assessOfferPublicationOutcome } from './nonCatalogPublicationPolicy'
import { resolveIntraBatchSameProductPriceOverlaps } from './intraBatchOverlapPolicy'

export type OfferDiagnosticKind =
  | 'ready'
  | 'published'
  | 'non_grocery_excluded'
  | 'promotion_only_excluded'
  | 'superseded_duplicate'
  | 'unpriced_banner_deferred'
  | 'extraction_conflict'
  | 'missing_identity'
  | 'manual_review_required'

export interface OfferReviewTriageResult {
  batchOfferKey: string
  category: ReviewTriageCategory
  eligibilityStatus: OfferEligibilityStatus
  isPublished: boolean
  diagnosticKind: OfferDiagnosticKind
  diagnosticLabel: string
  reasons: string[]
  blockingReasons: string[]
  reviewReasons: string[]
  informationalNotices?: string[]
  technicalReasons?: string[]
  assessment: OfferPublicationAssessment
  metadataAccepted: boolean
  canBulkApprove: boolean
}

const CURRENCY_CONFLICT_CODE_REGEX = /^(?:CURRENCY_UNVERIFIED_OR_CONFLICT|CURRENCY_CONFLICT|UNSUPPORTED_OR_UNVERIFIED_CURRENCY)$/i

function buildOperatorFacingConflictMessages(params: {
  offer: UnifiedBatchOffer
  hardQuarantines: string[]
  conflictCodes: string[]
}): string[] {
  const { offer, hardQuarantines, conflictCodes } = params
  const allCodes = new Set([...hardQuarantines, ...conflictCodes])
  const titleCombined = `${offer.titleEn || ''} ${offer.titleAr || ''}`.toLowerCase()
  const isOilOrBottle = /\b(?:oil|bottle|canola|sunflower|olive)\b|زيت|زجاج|عبوة/.test(titleCombined)
  const isPasta = /\b(?:pasta|macaroni|spaghetti|ditalini|rigati|penne|fusilli)\b|مكرونة|معكرونة|ديتاليني/.test(titleCombined)

  const messages: string[] = []
  if (
    allCodes.has('EN_AR_WEIGHT_VOLUME_CONFLICT') ||
    allCodes.has('EN_AR_PACK_COUNT_CONFLICT') ||
    allCodes.has('PROMO_QTY_VS_MFG_PACK_CONFLICT') ||
    allCodes.has('CONTRADICTORY_QUANTITY_FIELDS') ||
    allCodes.has('CONTRADICTORY_MULTIPACK_SEMANTICS')
  ) {
    messages.push(
      isOilOrBottle
        ? 'Quantity conflict detected. Verify the bottle size and number of bottles.'
        : 'Quantity conflict detected. Verify the unit size and pack quantity.'
    )
  }

  if (allCodes.has('UNSPLIT_MULTI_PRICE_COMPOUND_OFFER')) {
    messages.push('Compound card contains multiple independent item prices and cannot publish under one parent price.')
  }

  if (allCodes.has('UNLABELED_SWATCH_OR_BOTTLE_VARIANTS')) {
    messages.push(
      isPasta
        ? 'Multiple pasta variants detected. Product identity requires review.'
        : 'Multiple product variants detected. Product identity requires review.'
    )
  }

  if (allCodes.has('TEXT_VS_IMAGE_CONFLICT')) {
    messages.push('Multiple product varieties detected. Verify the varieties before publishing.')
  }

  if (allCodes.has('PRICE_ROLE_AMBIGUOUS') || allCodes.has('ORIGINAL_PRICE_LESS_THAN_OFFER_PRICE')) {
    messages.push('Price conflict detected. Verify the promotional and original prices.')
  } else if (allCodes.has('INVALID_OR_MISSING_OFFER_PRICE')) {
    messages.push('Promotional banner or advertisement without retail offer price.')
  }

  if (allCodes.has('CONFLICTING_BRAND_EVIDENCE') || allCodes.has('BRAND_CONFLICT')) {
    messages.push('Conflicting brand evidence detected. Verify the actual brand before publishing.')
  }

  if (messages.length === 0 && hardQuarantines.length > 0) {
    messages.push('Offer requires verification before publishing.')
  }

  return Array.from(new Set(messages))
}

export interface BatchReviewTriageSummary {
  total: number
  totalExtractedRecordsCount: number
  resultingOffersCount: number
  recoveryPendingCount: number
  excludedCount: number
  excludedNonItemCount: number
  promotionOnlyCount: number
  supersededDuplicateCount: number
  postponedDeferredCount: number
  readyCount: number
  readyToPublishCount: number
  needsReviewCount: number
  blockedCount: number
  deferredCount: number
  publishedCount: number
  byOfferKey: Record<string, OfferReviewTriageResult>
}

/**
 * Checks that all mandatory retailer, geographic scope, and calendar validity fields exist.
 */
export function hasCompleteCoreLeafletMetadata(meta?: {
  supermarketId?: string | null
  locationScope?: string | null
  cityId?: string | null
  regionId?: string | null
  offerStartDate?: string | null
  offerEndDate?: string | null
} | null): boolean {
  if (!meta) return false
  return Boolean(
    meta.supermarketId &&
      meta.locationScope &&
      (meta.locationScope !== 'city' || meta.cityId) &&
      (meta.locationScope !== 'region' || meta.regionId) &&
      meta.offerStartDate &&
      meta.offerEndDate
  )
}

/**
 * Canonical leaflet-level metadata acceptance rule shared across Steps 2, 3, and batch backend.
 * Accepts both `'operator_verified'` and `'auto_accepted'` without requiring legacy `verified: true`.
 */
export function isLeafletMetadataAccepted(
  meta?: LeafletBatchItem['metadata'] | {
    metadataStatus?: MetadataAcceptanceStatus | null
    verified?: boolean
    supermarketId?: string | null
    offerStartDate?: string | null
    offerEndDate?: string | null
  } | null
): boolean {
  if (!meta) return false
  if (meta.metadataStatus === 'needs_review') return false
  const hasCoreFields = Boolean(meta.supermarketId && meta.offerStartDate && meta.offerEndDate)
  if (meta.metadataStatus === 'operator_verified' || meta.metadataStatus === 'auto_accepted') {
    return hasCoreFields
  }
  return meta.metadataStatus === undefined && Boolean(meta.verified && hasCoreFields)
}

/**
 * Canonical offer-level metadata acceptance rule shared across Steps 3, 4, and triage classification.
 */
export function isOfferMetadataAccepted(
  offer?: Partial<UnifiedBatchOffer> | null
): boolean {
  if (!offer) return false
  if (offer.metadataStatus === 'needs_review') return false
  if (offer.metadataStatus === 'operator_verified' || offer.metadataStatus === 'auto_accepted') {
    return hasCompleteCoreLeafletMetadata(offer)
  }
  return (
    offer.metadataStatus === undefined &&
    (offer.metadataVerified === true ||
      (offer.metadataVerified === undefined && hasCompleteCoreLeafletMetadata(offer)))
  )
}

export function classifyOfferReviewTriage(params: {
  offer: UnifiedBatchOffer
  proposal?: MatchingProposal | null
  temporaryProducts?: Record<string, TemporaryProductGroup>
  approval?: NonCatalogOfferApproval | null
  targetDatabaseContext?: 'PRODUCTION_UI' | 'DEVELOPMENT_TEST'
}): OfferReviewTriageResult {
  const { offer, proposal, temporaryProducts, approval, targetDatabaseContext } = params
  const assessment = assessOfferPublicationOutcome({
    offer,
    proposal,
    temporaryProducts,
    approval
  })

  const blockingReasons: string[] = []
  const reviewReasons: string[] = []
  const informationalNotices: string[] = []

  const metadataAccepted = isOfferMetadataAccepted(offer)

  if (!metadataAccepted) {
    reviewReasons.push('Leaflet metadata requires review (retailer, validity dates, or geographic scope).')
  } else {
    if (!offer.supermarketId || !offer.locationScope) {
      reviewReasons.push('Missing supermarket or geographic scope metadata.')
    } else if (offer.locationScope === 'city' && !offer.cityId) {
      reviewReasons.push('Missing verified city ID for city-scoped leaflet.')
    } else if (offer.locationScope === 'region' && !offer.regionId) {
      reviewReasons.push('Missing verified region ID for region-scoped leaflet.')
    }
    if (!offer.offerStartDate || !offer.offerEndDate) {
      reviewReasons.push('Missing offer validity start or end date.')
    }
  }

  // Inverted calendar dates cannot publish safely
  if (
    offer.offerStartDate &&
    offer.offerEndDate &&
    /^\d{4}-\d{2}-\d{2}$/.test(offer.offerStartDate) &&
    /^\d{4}-\d{2}-\d{2}$/.test(offer.offerEndDate) &&
    offer.offerStartDate > offer.offerEndDate
  ) {
    blockingReasons.push(
      `Invalid validity dates: start date (${offer.offerStartDate}) is after end date (${offer.offerEndDate}).`
    )
  }

  // Critical safety quarantines (missing retailer/date/scope metadata stays in 'needs_review' so operators can resolve it in Step 3)
  const METADATA_REVIEW_ONLY_CODES = new Set([
    'MISSING_CRITICAL_OFFER_DATES',
    'MISSING_SUPERMARKET_PROVENANCE',
    'INVALID_LOCATION_SCOPE'
  ])
  const NON_BLOCKING_ASSORTMENT_CODES = new Set([
    'MULTIPLE_PRODUCT_VARIANTS_DETECTED',
    'INCOMPLETE_VISIBLE_ASSORTMENT',
    'WEIGHT_RANGE_UNPAIRED'
  ])
  const isWprNonItemExcluded = Boolean(
    (proposal as any)?.wprResolution?.status === 'non_item' ||
      (proposal as any)?.wprResolution?.autoExcludedNonItem
  )
  const sanitizedConflictCodes = (Array.isArray(offer.conflictCodes) ? offer.conflictCodes : []).filter(
    (code) => !CURRENCY_CONFLICT_CODE_REGEX.test(String(code)) && !NON_BLOCKING_ASSORTMENT_CODES.has(String(code))
  )
  const rawOfferQuarantines = (Array.isArray(offer.quarantineReasons) ? offer.quarantineReasons : []).filter(
    (code) =>
      !CURRENCY_CONFLICT_CODE_REGEX.test(String(code)) &&
      !NON_BLOCKING_ASSORTMENT_CODES.has(String(code)) &&
      code !== 'NON_GROCERY_OUT_OF_DEFAULT_CONSUMER_SCOPE'
  )
  const combinedQuarantines = Array.from(
    new Set([
      ...rawOfferQuarantines,
      ...assessment.quarantineReasons.filter(
        (code) =>
          !CURRENCY_CONFLICT_CODE_REGEX.test(String(code)) &&
          !NON_BLOCKING_ASSORTMENT_CODES.has(String(code)) &&
          code !== 'NON_GROCERY_OUT_OF_DEFAULT_CONSUMER_SCOPE' &&
          !(isWprNonItemExcluded && code === 'NON_ITEM_PROMOTION')
      )
    ])
  )
  const hardQuarantines = combinedQuarantines.filter((code) => !METADATA_REVIEW_ONLY_CODES.has(code))
  const metadataGapQuarantines = combinedQuarantines.filter((code) => METADATA_REVIEW_ONLY_CODES.has(code))
  const technicalReasons: string[] = []

  if (metadataGapQuarantines.length > 0 && reviewReasons.length === 0) {
    reviewReasons.push('Missing or unverified leaflet metadata (retailer, validity dates, or geographic scope).')
    technicalReasons.push(`Missing/unverified leaflet metadata (${metadataGapQuarantines.join(', ')}).`)
  }

  if (
    hardQuarantines.length > 0 &&
    (rawOfferQuarantines.some((c) => !METADATA_REVIEW_ONLY_CODES.has(c)) || !assessment.isSafeForNonCatalogPublication)
  ) {
    const operatorMessages = buildOperatorFacingConflictMessages({
      offer,
      hardQuarantines,
      conflictCodes: sanitizedConflictCodes
    })
    blockingReasons.push(...operatorMessages)
    technicalReasons.push(
      `Quarantined: ${hardQuarantines.join(', ')}${
        assessment.correctionReasons.length > 0 ? ` (${assessment.correctionReasons.join(' ')})` : ''
      }`
    )
  } else if (hardQuarantines.length > 0) {
    const operatorMessages = buildOperatorFacingConflictMessages({
      offer,
      hardQuarantines,
      conflictCodes: sanitizedConflictCodes
    })
    reviewReasons.push(...operatorMessages)
    technicalReasons.push(...assessment.correctionReasons)
  }

  // Explicit rejection blocks publication until reversed
  if (proposal?.operatorDecision === 'rejected' || approval?.decision === 'rejected') {
    blockingReasons.push('Rejected or quarantined by operator decision.')
  }

  // Environment mismatch guard
  if (
    targetDatabaseContext === 'DEVELOPMENT_TEST' &&
    proposal?.decision === 'existing' &&
    proposal.matchedDatabaseContext === 'PRODUCTION_UI'
  ) {
    blockingReasons.push(
      `Environment mismatch: matched against PRODUCTION_UI catalog (#${proposal.matchedProductId}) while targeting DEVELOPMENT_TEST.`
    )
  }

  // Proposal / identity state checks
  if (!proposal) {
    const isAssortmentOutcome =
      assessment.category === 'unsplit_assortment' || assessment.assortmentStatus === 'multiple_variants'
    const isAutoApprovedPendingMatching =
      metadataAccepted &&
      assessment.isSafeForNonCatalogPublication &&
      hardQuarantines.length === 0 &&
      blockingReasons.length === 0
    if (isAutoApprovedPendingMatching) {
      informationalNotices.push(
        isAssortmentOutcome
          ? 'Assortment offer awaiting catalog matching; eligible for Ready non-catalog fallback.'
          : 'Awaiting catalog matching; commercially valid for Ready non-catalog fallback or deterministic matching.'
      )
    } else if (approval?.decision !== 'approved') {
      reviewReasons.push(
        assessment.unresolvedReason || 'Catalog matching has not run or no proposal exists yet.'
      )
    }
  } else if (proposal.decision === 'unresolved') {
    const isAssortmentOutcome = assessment.category === 'unsplit_assortment' || assessment.assortmentStatus === 'multiple_variants'
    const isNonGroceryDomain = assessment.itemDomain !== 'grocery'
    const hasBrandConflictIssue = Boolean(
      proposal.validationIssues?.some((i) => /CONFLICTING_BRAND|BRAND_CONFLICT/i.test(String(i.code)))
    )
    const hasUnresolvedProposalAmbiguity = Boolean(
      hasBrandConflictIssue ||
        proposal.validationIssues?.some(
          (i) =>
            (!isNonGroceryDomain && i.code === 'PACKAGING_SEMANTICS_AMBIGUOUS') ||
            i.code === 'AMBIGUOUS_UNSPECIFIED_MARINADE_OR_FLAVOR' ||
            (!isAssortmentOutcome && (i.code === 'MULTI_OPTION_SLASH_TITLE' || i.code === 'MULTI_BRAND_ASSORTMENT'))
        )
    )
    const isAutoApprovedNonCatalog =
      assessment.isSafeForNonCatalogPublication &&
      !hasUnresolvedProposalAmbiguity

    if (!isAutoApprovedNonCatalog && approval?.decision !== 'approved') {
      reviewReasons.push(
        assessment.unresolvedReason || 'Unresolved catalog identity — inspect, edit, or approve non-catalog if safe.'
      )
    }
  } else if (proposal.decision === 'temporary') {
    const tempGroup = proposal.temporaryId ? temporaryProducts?.[proposal.temporaryId] : null
    const isWprMapped = Boolean((proposal as any).wprResolution && !(proposal as any).wprResolution.requiresExceptionalReview)
    if (!tempGroup) {
      blockingReasons.push(`Missing provisional product group (${proposal.temporaryId || 'none'}).`)
      technicalReasons.push(`Missing temporary product group (${proposal.temporaryId || 'none'}).`)
    } else if (tempGroup.operatorDecision === 'rejected') {
      blockingReasons.push('Provisional product was rejected by operator.')
      technicalReasons.push(`Provisional product group ${tempGroup.temporaryId} rejected.`)
    } else if (!isWprMapped) {
      const hasValidTempName = Boolean((tempGroup.productNameEn || tempGroup.productNameAr || '').trim())
      const isWeighted = String(offer.sale_unit_type || tempGroup.saleUnitType || '').toLowerCase() === 'kg'
      const isItemPricedOrMerchandise =
        assessment.itemDomain !== 'grocery' ||
        (tempGroup as any).domain !== 'grocery' ||
        ['piece', 'pack', 'unit', 'set', 'pair', 'pcs', 'item'].includes(
          String(offer.sale_unit_type || tempGroup.saleUnitType || '').toLowerCase()
        )
      const hasValidTempSize =
        isWeighted ||
        isItemPricedOrMerchandise ||
        (typeof tempGroup.eachSizeValue === 'number' &&
          Number.isFinite(tempGroup.eachSizeValue) &&
          tempGroup.eachSizeValue > 0 &&
          Boolean(tempGroup.eachSizeUnit))
      if (!hasValidTempName || !hasValidTempSize) {
        reviewReasons.push('Product identity or unit size requires review before publishing.')
        technicalReasons.push(`Temporary group ${tempGroup.temporaryId} has incomplete identity/specs.`)
      }
      // Valid unambiguous provisional ('temporary') products with complete identity & specs
      // default to Ready without mandatory manual confirmation.
    }
  } else if (proposal.decision === 'existing') {
    const wprMetaForTriage = (proposal as any).wprResolution
    if (!proposal.matchedProductId) {
      reviewReasons.push('Existing match is missing catalog product ID.')
    } else if (proposal.confidence === 'low' && (!wprMetaForTriage || wprMetaForTriage.requiresExceptionalReview)) {
      reviewReasons.push('Low-confidence catalog match requires confirmation.')
    }
    const warningIssues = (proposal.validationIssues || []).filter(
      (i) => i.severity === 'warning' || i.severity === 'error'
    )
    for (const issue of warningIssues) {
      if (issue.severity === 'error') {
        blockingReasons.push(`${issue.code}: ${issue.message}`)
      } else if (!wprMetaForTriage || wprMetaForTriage.requiresExceptionalReview) {
        reviewReasons.push(`${issue.code}: ${issue.message}`)
      }
    }
  }

  const isPublished =
    (offer.publicationState?.state === 'published' || offer.status === 'published') &&
    !offer.publicationState?.needsUpdateReview

  const hasGenuinePriceInversion =
    combinedQuarantines.includes('ORIGINAL_PRICE_LESS_THAN_OFFER_PRICE') ||
    (typeof offer.promoPrice === 'number' &&
      typeof offer.originalPrice === 'number' &&
      offer.promoPrice > offer.originalPrice)

  const isUnpricedBanner =
    !hasGenuinePriceInversion &&
    (offer.promoPrice == null || (offer.promoPrice === 0 && (offer.originalPrice == null || offer.originalPrice === 0)))

  const rawBrandLower = String(offer.brandEn || offer.brand || offer.brandAr || '').trim().toLowerCase()
  const hasBrandConflictFlag =
    combinedQuarantines.some((c) => /CONFLICTING_BRAND|BRAND_CONFLICT/i.test(c)) ||
    Boolean(proposal?.validationIssues?.some((i) => /CONFLICTING_BRAND|BRAND_CONFLICT/i.test(i.code)))
  const hasUnbrandedOrUnknownBrand =
    !hasBrandConflictFlag &&
    (!rawBrandLower ||
      /^(?:unbranded|unbranded_commodity|unknown|unknown_brand|no\s*brand|non-branded|generic|بدون\s*علامة(?:\s*تجارية)?|بدون\s*ماركة|علامة\s*غير\s*محددة)$/i.test(
        rawBrandLower
      ) ||
      Boolean(proposal?.validationIssues?.some((i) => i.code === 'UNKNOWN_BRAND' || i.code === 'UNBRANDED_COMMODITY')))
  if (hasUnbrandedOrUnknownBrand) {
    informationalNotices.push(
      'Brand unidentified or unbranded; eligible for Ready non-catalog publication without exact catalog SKU matching.'
    )
  } else if (
    assessment.outcome === 'approved_non_catalog' &&
    assessment.exactIdentityStatus === 'unresolved'
  ) {
    informationalNotices.push('No exact catalog SKU linked; eligible for Ready non-catalog publication.')
  }

  let category: ReviewTriageCategory
  let diagnosticKind: OfferDiagnosticKind

  if (isPublished) {
    category = 'ready'
    diagnosticKind = 'published'
  } else if (offer.supersededByRecoverySplit) {
    category = 'deferred'
    diagnosticKind = 'unpriced_banner_deferred'
    blockingReasons.length = 0
    reviewReasons.length = 0
    informationalNotices.push('Superseded parent record replaced by split WOR child offers.')
  } else if (offer.supersededDuplicate) {
    category = 'deferred'
    diagnosticKind = 'superseded_duplicate'
    blockingReasons.length = 0
    reviewReasons.length = 0
    informationalNotices.push(offer.supersededDuplicate.reason)
  } else if (offer.recoveryExcluded) {
    category = 'deferred'
    diagnosticKind = 'non_grocery_excluded'
    blockingReasons.length = 0
    reviewReasons.length = 0
    informationalNotices.push(offer.recoveryOverlayReason || 'Excluded non-item or discarded by operator.')
  } else if (offer.recoveryDeferred) {
    category = 'deferred'
    diagnosticKind = 'unpriced_banner_deferred'
    blockingReasons.length = 0
    reviewReasons.length = 0
    informationalNotices.push(offer.recoveryOverlayReason || 'Deferred by operator.')
  } else if (isWprNonItemExcluded) {
    category = 'deferred'
    diagnosticKind = 'unpriced_banner_deferred'
    blockingReasons.length = 0
    reviewReasons.length = 0
    informationalNotices.push('Automatically excluded non-item promotion (WPR v2.0; zero manual review required).')
  } else if (offer.promotionOnly) {
    category = 'promotion_only'
    diagnosticKind = 'promotion_only_excluded'
    blockingReasons.length = 0
    reviewReasons.length = 0
    informationalNotices.push(
      offer.promotionOnlyReason ||
        'Promotion-only advertisement (percentage discount or undefined basket without comparable SKU pricing; retained for provenance).'
    )
  } else if (offer.recoveryOverlayAction === 'review') {
    category = 'needs_review'
    diagnosticKind = 'manual_review_required'
    blockingReasons.length = 0
    reviewReasons.length = 0
    reviewReasons.push(
      offer.recoveryReviewQuestion ||
        offer.recoveryOverlayReason ||
        'WOR v1.0 flagged this offer for concise operator exception review.'
    )
  } else if (isUnpricedBanner) {
    category = 'deferred'
    diagnosticKind = 'unpriced_banner_deferred'
  } else if (blockingReasons.length > 0) {
    category = 'blocked'
    diagnosticKind =
      sanitizedConflictCodes.length > 0 ||
      hardQuarantines.some((c) => /CONFLICT|PRICE|COMPOUND_TIER_INCOMPLETE/i.test(c)) ||
      blockingReasons.some((r) => /Invalid validity dates|Environment mismatch|Rejected|Price conflict|Conflicting brand/i.test(r))
        ? 'extraction_conflict'
        : 'manual_review_required'
  } else if (reviewReasons.length > 0) {
    category = 'needs_review'
    const hasNonBrandIdentityBlocker = Boolean(
      proposal?.validationIssues?.some((i) =>
        /^(?:MISSING_|AMBIGUOUS_|CONFLICTING_BRAND|MULTI_BRAND|MULTI_OPTION|EVIDENCE_OVERLAY|INSUFFICIENT_IDENTITY|REMATCH_IDENTITY)/i.test(
          i.code
        )
      ) ||
        hardQuarantines.some((c) => /MISSING_UNIT_SIZE|MISSING_PRODUCT_IDENTITY|CONFLICTING_BRAND/i.test(c))
    )
    diagnosticKind =
      hasNonBrandIdentityBlocker || (proposal?.decision === 'unresolved' && !hasUnbrandedOrUnknownBrand)
        ? 'missing_identity'
        : 'manual_review_required'
  } else {
    category = 'ready'
    diagnosticKind = 'ready'
  }

  const eligibilityStatus: OfferEligibilityStatus = isPublished ? 'published' : category

  const canBulkApprove =
    !isPublished &&
    category === 'ready' &&
    blockingReasons.length === 0 &&
    combinedQuarantines.length === 0 &&
    proposal?.decision === 'existing' &&
    Boolean(proposal?.matchedProductId) &&
    proposal?.operatorDecision !== 'approved' &&
    proposal?.operatorDecision !== 'rejected'

  const diagnosticLabelMap: Record<OfferDiagnosticKind, string> = {
    ready: 'Ready to Publish',
    published: 'Already Published',
    non_grocery_excluded: 'Automatically Deferred (Non-Grocery)',
    promotion_only_excluded: 'Promotion Only (No Comparable Price)',
    superseded_duplicate: 'Superseded Duplicate Advertisement',
    unpriced_banner_deferred: 'Automatically Deferred (Unpriced Banner)',
    extraction_conflict: 'Extraction Conflict',
    missing_identity: 'Missing Product Identity',
    manual_review_required: 'Manual Review Required'
  }

  return {
    batchOfferKey: offer.batchOfferKey,
    category,
    eligibilityStatus,
    isPublished,
    diagnosticKind,
    diagnosticLabel: diagnosticLabelMap[diagnosticKind],
    reasons: blockingReasons.length > 0 ? blockingReasons : reviewReasons,
    blockingReasons,
    reviewReasons,
    informationalNotices: Array.from(new Set(informationalNotices)),
    technicalReasons: Array.from(new Set(technicalReasons)),
    assessment,
    metadataAccepted,
    canBulkApprove
  }
}

export function summarizeBatchReviewTriage(params: {
  offers: UnifiedBatchOffer[]
  manifest: MatchingRunManifest | null
  targetDatabaseContext?: 'PRODUCTION_UI' | 'DEVELOPMENT_TEST'
}): BatchReviewTriageSummary {
  const byOfferKey: Record<string, OfferReviewTriageResult> = {}
  let totalExtractedRecordsCount = 0
  let resultingOffersCount = 0
  let recoveryPendingCount = 0
  let excludedCount = 0
  let excludedNonItemCount = 0
  let promotionOnlyCount = 0
  let supersededDuplicateCount = 0
  let postponedDeferredCount = 0
  let readyCount = 0
  let deferredCount = 0
  let needsReviewCount = 0
  let blockedCount = 0
  let publishedCount = 0

  const overlapResolution = resolveIntraBatchSameProductPriceOverlaps({
    offers: params.offers,
    manifest: params.manifest
  })

  for (const rawOffer of params.offers) {
    const computedSuperseded =
      rawOffer.supersededDuplicate ||
      overlapResolution.supersededByBatchOfferKey[rawOffer.batchOfferKey] ||
      null
    const offer: UnifiedBatchOffer = computedSuperseded && !rawOffer.supersededDuplicate
      ? { ...rawOffer, supersededDuplicate: computedSuperseded }
      : rawOffer

    if (!offer.recoveryParentBatchOfferKey) {
      totalExtractedRecordsCount++
    }
    const prop = params.manifest?.proposals?.[offer.batchOfferKey] ?? null
    const res = classifyOfferReviewTriage({
      offer,
      proposal: prop,
      temporaryProducts: params.manifest?.temporaryProducts,
      approval: params.manifest?.nonCatalogApprovals?.[offer.batchOfferKey] ?? null,
      targetDatabaseContext: params.targetDatabaseContext || params.manifest?.matchingDatabaseContext
    })
    byOfferKey[offer.batchOfferKey] = res

    // Superseded split parents are kept only in extracted lineage, never double-counted in active offers
    if (offer.supersededByRecoverySplit) {
      continue
    }

    resultingOffersCount++
    const isWprNonItem = Boolean(
      (prop as any)?.wprResolution?.status === 'non_item' ||
        (prop as any)?.wprResolution?.autoExcludedNonItem
    )
    const isExcluded = Boolean(offer.recoveryExcluded || (!res.isPublished && isWprNonItem))

    if (res.isPublished) {
      publishedCount++
    } else if (offer.supersededDuplicate || res.diagnosticKind === 'superseded_duplicate') {
      supersededDuplicateCount++
      excludedCount++
      deferredCount++
    } else if (res.category === 'promotion_only') {
      promotionOnlyCount++
      deferredCount++
    } else if (isExcluded) {
      excludedNonItemCount++
      excludedCount++
      deferredCount++
    } else if (res.category === 'ready') {
      readyCount++
    } else if (res.category === 'deferred') {
      postponedDeferredCount++
      deferredCount++
      if (!offer.recoveryDeferred && !offer.recoveryOverlayAction) {
        recoveryPendingCount++
      }
    } else if (res.category === 'needs_review') {
      needsReviewCount++
      if (!offer.recoveryOverlayAction) {
        recoveryPendingCount++
      }
    } else {
      blockedCount++
      if (!offer.recoveryOverlayAction) {
        recoveryPendingCount++
      }
    }
  }

  return {
    total: resultingOffersCount,
    totalExtractedRecordsCount,
    resultingOffersCount,
    recoveryPendingCount,
    excludedCount,
    excludedNonItemCount,
    promotionOnlyCount,
    supersededDuplicateCount,
    postponedDeferredCount,
    readyCount,
    readyToPublishCount: readyCount,
    needsReviewCount,
    blockedCount,
    deferredCount,
    publishedCount,
    byOfferKey
  }
}
