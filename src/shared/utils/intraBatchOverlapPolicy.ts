import type { UnifiedBatchOffer } from '../types/batchExtraction'
import type { MatchingProposal, MatchingRunManifest } from '../types/catalogMatching'
import { assessOfferPublicationOutcome, computeStableSourceOfferId } from './nonCatalogPublicationPolicy'
import {
  normalizeMeasurementUnitCode,
  resolveCheckoutAndBonusQuantities,
  resolveOfferPriceBasis
} from './offerCommercialCalculator'
import { formatCalendarDateOnly } from './sharedOfferNormalization'
import { normalizeTextForAnchor } from './sourceIdentityAndDuplicateUtils'

export interface SupersededDuplicateInfo {
  retainedBatchOfferKey: string
  retainedSourceOfferId: string
  retainedPrice: number
  supersededPrice: number
  reason: string
}

function normStr(v?: string | null): string {
  return String(v || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
}

function normNum(v?: number | null): string {
  if (v === null || v === undefined) return ''
  const n = Number(v)
  return Number.isFinite(n) ? n.toFixed(4).replace(/\.?0+$/, '') : ''
}

function normArr(arr?: readonly string[] | null): string {
  if (!Array.isArray(arr) || arr.length === 0) return ''
  return [...arr]
    .map((x) => normStr(x))
    .filter(Boolean)
    .sort()
    .join('|')
}

/**
 * Requires an established, explicitly equivalent validity scope between two offers.
 * Overlapping-but-unequal ranges (e.g. partial overlap or different durations) and missing/inverted
 * dates are NEVER merged so legitimate coverage outside any shared sub-window is preserved.
 */
function hasEquivalentValidityWindow(
  aStart?: string | null,
  aEnd?: string | null,
  bStart?: string | null,
  bEnd?: string | null
): boolean {
  const s1 = formatCalendarDateOnly(aStart)
  const e1 = formatCalendarDateOnly(aEnd)
  const s2 = formatCalendarDateOnly(bStart)
  const e2 = formatCalendarDateOnly(bEnd)
  if (!s1 || !e1 || !s2 || !e2) return false
  if (s1 > e1 || s2 > e2) return false
  return s1 === s2 && e1 === e2
}

/**
 * Returns an established product identity key ONLY when matching/resolution has
 * established either a catalog SKU match or a provisional WPR/WOR group.
 * Never infers shared product identity from generic unlinked titles alone.
 */
export function resolveEstablishedProductIdentityKey(
  proposal?: MatchingProposal | null
): string | null {
  if (!proposal) return null
  if (proposal.decision === 'existing' && proposal.matchedProductId) {
    return `existing:${String(proposal.matchedProductId).trim()}`
  }
  if (proposal.decision === 'temporary' && proposal.temporaryId) {
    return `temp:${String(proposal.temporaryId).trim()}`
  }
  return null
}

/**
 * Deterministically resolves intra-batch overlapping advertisements for the exact same
 * established product, retailer, commercial purchase basis, validity period, and scope.
 *
 * MVP Policy:
 * - Retains the lowest advertised positive promoPrice (ties break by earliest page, then sourceOfferId).
 * - Loyalty eligibility does NOT create a separate comparison tier or preserve a higher price.
 * - Distinct pack configurations, checkout quantities, scopes, validity windows, or unlinked generic
 *   identities are never collapsed.
 */
export function resolveIntraBatchSameProductPriceOverlaps(params: {
  offers: UnifiedBatchOffer[]
  manifest?: MatchingRunManifest | null
  excludedKeys?: Set<string>
}): {
  supersededByBatchOfferKey: Record<string, SupersededDuplicateInfo>
  retainedWinnersByBatchOfferKey: Record<string, string[]>
} {
  const { offers, manifest, excludedKeys } = params
  const supersededByBatchOfferKey: Record<string, SupersededDuplicateInfo> = {}
  const retainedWinnersByBatchOfferKey: Record<string, string[]> = {}

  interface EligibleOverlapCandidate {
    offer: UnifiedBatchOffer
    sourceOfferId: string
    identityKey: string
    basisSignature: string
    scopeSignature: string
    promoPrice: number
  }

  const byIdentityAndBasis = new Map<string, EligibleOverlapCandidate[]>()

  for (const offer of offers) {
    if (offer.supersededByRecoverySplit || offer.recoveryExcluded || offer.recoveryDeferred || offer.promotionOnly) {
      continue
    }
    if (excludedKeys?.has(offer.batchOfferKey)) continue

    const promoPrice =
      typeof offer.promoPrice === 'number' && Number.isFinite(offer.promoPrice) && offer.promoPrice > 0
        ? Number(offer.promoPrice)
        : null
    if (promoPrice === null) continue

    const prop = manifest?.proposals?.[offer.batchOfferKey] ?? null
    const wprMeta = (prop as any)?.wprResolution as
      | {
          nonItem?: boolean
          decision?: string
          status?: string
          autoExcludedNonItem?: boolean
          requiresExceptionalReview?: boolean
          publicationReady?: boolean
        }
      | undefined
    if (
      wprMeta?.nonItem ||
      wprMeta?.decision === 'non_item' ||
      wprMeta?.status === 'non_item' ||
      wprMeta?.autoExcludedNonItem ||
      wprMeta?.status === 'unidentified' ||
      (prop as any)?.decision === 'non_item' ||
      wprMeta?.requiresExceptionalReview
    ) {
      continue
    }

    const identityKey = resolveEstablishedProductIdentityKey(prop)
    if (!identityKey) continue

    // Only commercially valid candidates may participate in automatic lowest-price duplicate selection.
    // An invalid, quarantined, or unresolved lower-priced offer must never suppress a valid higher-priced offer.
    if (offer.recoveryOverlayAction === 'review') continue
    if (Array.isArray(offer.blockingErrors) && offer.blockingErrors.length > 0) continue
    if (Array.isArray(offer.quarantineReasons) && offer.quarantineReasons.length > 0) continue
    if (Array.isArray(offer.conflictCodes) && offer.conflictCodes.length > 0 && offer.recoveryOverlayAction !== 'keep' && offer.recoveryOverlayAction !== 'correct' && offer.recoveryOverlayAction !== 'split') {
      continue
    }
    const startCal = formatCalendarDateOnly(offer.offerStartDate)
    const endCal = formatCalendarDateOnly(offer.offerEndDate)
    if (!startCal || !endCal || startCal > endCal) continue
    if (!normStr(offer.supermarketId)) continue

    const assessment = assessOfferPublicationOutcome({
      offer,
      proposal: prop,
      temporaryProducts: manifest?.temporaryProducts,
      approval: manifest?.nonCatalogApprovals?.[offer.batchOfferKey] ?? null
    })
    if (assessment.outcome === 'quarantined' || assessment.quarantineReasons.length > 0) {
      continue
    }

    const saleUnit = normalizeMeasurementUnitCode(offer.sale_unit_type) || normStr(offer.sale_unit_type)
    const eachUnit = normalizeMeasurementUnitCode(offer.each_size_unit) || normStr(offer.each_size_unit)
    const { retailerCheckoutMultibuyQty, factoryBonusPaidQty, factoryBonusFreeQty } =
      resolveCheckoutAndBonusQuantities(offer as any)
    const priceBasis = normStr(resolveOfferPriceBasis(offer as any))
    const promoMech = normStr(offer.promotion_mechanic || 'price_cut')
    const variantNorm = normStr(offer.variantOrFlavor)
    const formNorm = normStr((offer as any).productForm || (offer.canonical as any)?.product?.product_form)
    const fatNorm = normStr((offer as any).fatContent)
    const knownOptsNorm = normArr((offer as any).known_options)

    const scopeSignature = [
      normStr(offer.supermarketId),
      normStr(offer.locationScope),
      normStr(offer.cityId),
      normStr(offer.regionId),
      normArr((offer as any).applicableCityIds),
      normArr((offer as any).applicableBranchLabels)
    ].join('::')

    const basisSignature = [
      identityKey,
      scopeSignature,
      saleUnit,
      normNum(offer.inner_pack_count),
      normNum(offer.each_size_value),
      eachUnit,
      priceBasis,
      promoMech,
      normNum(retailerCheckoutMultibuyQty),
      normNum(factoryBonusPaidQty),
      normNum(factoryBonusFreeQty),
      variantNorm,
      formNorm,
      fatNorm,
      knownOptsNorm
    ].join('::')

    const bucket = byIdentityAndBasis.get(basisSignature) || []
    bucket.push({
      offer,
      sourceOfferId: computeStableSourceOfferId(offer),
      identityKey,
      basisSignature,
      scopeSignature,
      promoPrice
    })
    byIdentityAndBasis.set(basisSignature, bucket)
  }

  for (const group of byIdentityAndBasis.values()) {
    if (group.length < 2) continue

    // Partition into exact equivalent-validity groups (never transitively chain partial overlaps)
    const visited = new Set<number>()
    for (let i = 0; i < group.length; i++) {
      if (visited.has(i)) continue
      const component: EligibleOverlapCandidate[] = [group[i]]
      visited.add(i)
      const anchor = group[i]
      for (let j = i + 1; j < group.length; j++) {
        if (visited.has(j)) continue
        const other = group[j]
        if (
          anchor.sourceOfferId !== other.sourceOfferId &&
          hasEquivalentValidityWindow(
            anchor.offer.offerStartDate,
            anchor.offer.offerEndDate,
            other.offer.offerStartDate,
            other.offer.offerEndDate
          )
        ) {
          visited.add(j)
          component.push(other)
        }
      }

      if (component.length < 2) continue
      component.sort((a, b) => {
        if (Math.abs(a.promoPrice - b.promoPrice) > 0.0001) {
          return a.promoPrice - b.promoPrice
        }
        const pageA = Number(a.offer.sourcePage ?? Number.MAX_SAFE_INTEGER)
        const pageB = Number(b.offer.sourcePage ?? Number.MAX_SAFE_INTEGER)
        if (pageA !== pageB) return pageA - pageB
        return a.sourceOfferId.localeCompare(b.sourceOfferId)
      })

      const winner = component[0]
      const losers: string[] = []
      for (let k = 1; k < component.length; k++) {
        const loser = component[k]
        losers.push(loser.offer.sourceOfferId || loser.sourceOfferId)
        supersededByBatchOfferKey[loser.offer.batchOfferKey] = {
          retainedBatchOfferKey: winner.offer.batchOfferKey,
          retainedSourceOfferId: winner.offer.sourceOfferId || winner.sourceOfferId,
          retainedPrice: winner.promoPrice,
          supersededPrice: loser.promoPrice,
          reason: `Same product (${winner.identityKey}) advertised in the same retailer, scope, and validity period; retained lowest advertised price SAR ${winner.promoPrice.toFixed(2)} from ${winner.offer.sourceOfferId || winner.sourceOfferId} over SAR ${loser.promoPrice.toFixed(2)}.`
        }
      }
      if (losers.length > 0) {
        retainedWinnersByBatchOfferKey[winner.offer.batchOfferKey] = losers
      }
    }
  }

  return { supersededByBatchOfferKey, retainedWinnersByBatchOfferKey }
}

const GENERIC_NON_CATALOG_NOUN_ONLY_RX =
  /^(?:track\s+(?:fabric|hard|abs)\s+trolley(?:\s+set(?:\s+of\s+\d+\s*pcs?)?)?|travel\s+trolley|vacuum\s+flask|casserole\s+set|cookware\s+set|luggage\s+set|facial\s+tissues?|wet\s+wipes|chicken\s+breast\s+fillet)$/i

/**
 * Guards against collapsing two unlinked non-catalog candidates that share only
 * a generic product caption, brand, and dimension without an established shared
 * catalog/provisional identity.
 */
export function hasDistinctProvisionalOrGenericDesignIdentity(params: {
  candProductId: number | null
  rowProductId: number | null
  candTempProductId?: string | null
  rowTempProductId?: string | null
  candTitle?: string | null
  rowTitle?: string | null
  candVariant?: string | null
  rowVariant?: string | null
}): boolean {
  if (params.candProductId != null || params.rowProductId != null) {
    return false
  }
  if (
    params.candTempProductId &&
    params.rowTempProductId &&
    params.candTempProductId !== params.rowTempProductId
  ) {
    return true
  }
  if (!params.candTempProductId && !params.rowTempProductId) {
    const normCand = normalizeTextForAnchor(params.candTitle)
    const normRow = normalizeTextForAnchor(params.rowTitle)
    if (
      normCand &&
      normCand === normRow &&
      !normStr(params.candVariant) &&
      !normStr(params.rowVariant) &&
      GENERIC_NON_CATALOG_NOUN_ONLY_RX.test(normCand)
    ) {
      return true
    }
  }
  return false
}
