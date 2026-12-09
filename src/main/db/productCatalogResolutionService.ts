import { getSupabaseAdminClient } from './supabaseAdminClient'
import {
  CatalogCandidateGroup,
  ExcludedAmbiguousOffer,
  AnalyzeOfferCatalogCandidatesResult,
  ApproveCatalogCandidatesInput,
  ApproveCatalogCandidatesResult
} from '../../shared/types/catalogResolution'

export type {
  CatalogCandidateGroup,
  ExcludedAmbiguousOffer,
  AnalyzeOfferCatalogCandidatesResult,
  ApproveCatalogCandidatesInput,
  ApproveCatalogCandidatesResult
}

export function buildCanonicalProductKey(params: {
  brandName?: string | null
  normalizedTitleEn: string
  variantOrFlavor?: string | null
  eachSizeValue?: number | null
  eachSizeUnit?: string | null
  innerPackCount?: number | null
  saleUnitType?: string | null
}): string {
  const brandPart = (params.brandName || 'unbranded').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-')
  const titlePart = params.normalizedTitleEn.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-')
  const variantPart = (params.variantOrFlavor || 'std').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-')
  const sizeVal = params.eachSizeValue != null ? String(Number(params.eachSizeValue)) : '0'
  const sizeUnit = (params.eachSizeUnit || 'unit').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-')
  const pack = params.innerPackCount || 1
  const saleUnit = (params.saleUnitType || 'each').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-')

  return `${brandPart}:${titlePart}:${variantPart}:${sizeVal}${sizeUnit}:${pack}x${saleUnit}`
}

export function buildItemNameComplete(params: {
  brandName?: string | null
  titleEn: string
  titleAr?: string | null
  variantOrFlavor?: string | null
  eachSizeValue?: number | null
  eachSizeUnit?: string | null
  innerPackCount?: number | null
  saleUnitType?: string | null
}): string {
  const partsEn: string[] = []
  const brand = params.brandName?.trim()
  const titleEn = params.titleEn.trim()

  if (brand && !titleEn.toLowerCase().startsWith(brand.toLowerCase())) {
    partsEn.push(brand)
  }
  partsEn.push(titleEn)

  if (params.variantOrFlavor && !titleEn.toLowerCase().includes(params.variantOrFlavor.toLowerCase())) {
    partsEn.push(`(${params.variantOrFlavor.trim()})`)
  }

  const enDescription = partsEn.filter(Boolean).join(' ')

  const pack = params.innerPackCount || 1
  const sizeVal = params.eachSizeValue != null ? Number(params.eachSizeValue) : null
  const sizeUnit = params.eachSizeUnit?.trim()

  const lowerEn = enDescription.toLowerCase()
  const alreadyMentionsPack = pack <= 1 || lowerEn.includes(`${pack}x`) || lowerEn.includes(`${pack} x`) || lowerEn.includes(`pack of ${pack}`)
  const alreadyMentionsSize = !sizeVal || lowerEn.includes(`${sizeVal}g`) || lowerEn.includes(`${sizeVal}kg`) || lowerEn.includes(`${sizeVal}l`) || lowerEn.includes(`${sizeVal}ml`) || lowerEn.includes(`${sizeVal}lt`) || lowerEn.includes(`${sizeVal} lt`) || lowerEn.includes(`${sizeVal} l`) || lowerEn.includes(`${sizeVal} kg`) || lowerEn.includes(`${sizeVal} g`)

  let packSummary = ''
  if (!alreadyMentionsPack || !alreadyMentionsSize) {
    if (pack > 1 && sizeVal && sizeUnit) {
      packSummary = `(${pack}x ${sizeVal} ${sizeUnit})`
    } else if (sizeVal && sizeUnit) {
      packSummary = `(${sizeVal} ${sizeUnit})`
    } else if (pack > 1) {
      packSummary = `(Pack of ${pack})`
    }
  }

  const titleAr = params.titleAr?.trim()

  if (titleAr) {
    return packSummary ? `${enDescription} - ${titleAr} ${packSummary}`.trim() : `${enDescription} - ${titleAr}`.trim()
  }
  return packSummary ? `${enDescription} ${packSummary}`.trim() : enDescription.trim()
}

import {
  classifyOfferAmbiguity,
  validateProductIdentityCompatibility
} from './productIdentityCompatibilityValidator'
import { getEquivalentCanonicalKeys } from '../../shared/utils/unitEquivalence'
import {
  getCanonicalBrandId,
  extractNormalizedTokenBag,
  areTokenBagsCompatible
} from '../../shared/utils/bilingualTokenNormalizer'

export { classifyOfferAmbiguity }

export async function analyzeOfferCatalogCandidates(options?: {
  supermarketSlug?: string
  supermarketId?: string
  offerIds?: string[]
}): Promise<AnalyzeOfferCatalogCandidatesResult> {
  const supabase = getSupabaseAdminClient()

  let query = supabase
    .from('offers')
    .select(`
      id,
      title_en,
      title_ar,
      status,
      sale_unit_type,
      each_size_value,
      each_size_unit,
      inner_pack_count,
      assortment_status,
      exact_identity_status,
      brand_id,
      brand_state,
      brand_candidate_text,
      product_id,
      catalog_match_status,
      catalog_candidate_key,
      image_url,
      image_path,
      contract_v2,
      source_id,
      offer_sources!inner (
        supermarket_id
      )
    `)
    .eq('status', 'published')

  if (options?.supermarketId) {
    query = query.eq('offer_sources.supermarket_id', options.supermarketId)
  }
  if (options?.offerIds && options.offerIds.length > 0) {
    query = query.in('id', options.offerIds)
  }

  const { data: offers, error: fetchErr } = await query
  if (fetchErr) {
    throw new Error(`Failed to query published offers for catalog analysis: ${fetchErr.message}`)
  }

  // Fetch active products for auto-linking
  const { data: verifiedProductsRaw, error: prodErr } = await supabase
    .from('products')
    .select(`
      id,
      canonical_product_key,
      name_en,
      name_ar,
      variant_or_flavor,
      each_size_value,
      each_size_unit,
      inner_pack_count,
      sale_unit_type,
      is_active,
      moderation_status
    `)
    .eq('is_active', true)

  if (prodErr) {
    throw new Error(`Failed to query products for auto-linking: ${prodErr.message}`)
  }

  const verifiedProducts = (verifiedProductsRaw || []).filter(
    (p: any) => String(p.moderation_status || 'clear') !== 'rejected'
  )

  const verifiedProductMap = new Map<string, any>()
  if (verifiedProducts) {
    for (const p of verifiedProducts) {
      if (p.canonical_product_key) {
        verifiedProductMap.set(p.canonical_product_key, p)
        const equivKeys = getEquivalentCanonicalKeys(p.canonical_product_key)
        for (const eqKey of equivKeys) {
          if (!verifiedProductMap.has(eqKey)) {
            verifiedProductMap.set(eqKey, p)
          }
        }
      }
    }
  }

  // Load brands for accurate brand names
  const { data: brandsData } = await supabase.from('brands').select('id, name_en, name_ar')
  const brandMap = new Map<string, string>()
  if (brandsData) {
    for (const b of brandsData) {
      brandMap.set(b.id, b.name_en)
    }
  }

  const result: AnalyzeOfferCatalogCandidatesResult = {
    totalOffers: offers?.length || 0,
    alreadyLinkedCount: 0,
    autoLinkedCount: 0,
    excludedAmbiguousCount: 0,
    pendingReviewCandidateCount: 0,
    candidates: [],
    excludedOffers: []
  }

  const candidateMap = new Map<string, CatalogCandidateGroup>()

  for (const offer of offers || []) {
    // If already verified and linked, count as already linked
    if (offer.product_id && offer.catalog_match_status === 'verified_linked') {
      result.alreadyLinkedCount++
      continue
    }

    const rawBrand =
      (offer.brand_id ? brandMap.get(offer.brand_id) : null) ||
      offer.contract_v2?.product_facts?.brand_assertion?.value ||
      offer.brand_candidate_text ||
      null
    const brandName = getCanonicalBrandId(rawBrand) || rawBrand

    const variantOrFlavor = offer.contract_v2?.product_facts?.variant_or_flavor || null
    const eachSizeVal = offer.each_size_value != null ? Number(offer.each_size_value) : null
    const eachSizeUnit = offer.each_size_unit || null
    const innerPack = offer.inner_pack_count != null ? Number(offer.inner_pack_count) : null
    const saleUnit = offer.sale_unit_type || null

    // Classify ambiguity
    const ambiguity = classifyOfferAmbiguity({
      title_en: offer.title_en,
      title_ar: offer.title_ar,
      brand_name: brandName,
      brand_state: offer.brand_state,
      sale_unit_type: saleUnit,
      inner_pack_count: innerPack,
      each_size_value: eachSizeVal,
      each_size_unit: eachSizeUnit,
      assortment_status: offer.assortment_status
    })

    if (ambiguity.isAmbiguous) {
      // Excluded ambiguous offer
      result.excludedAmbiguousCount++
      result.excludedOffers.push({
        offerId: offer.id,
        titleEn: offer.title_en,
        titleAr: offer.title_ar,
        reason: ambiguity.reason || 'assortment',
        details: ambiguity.details || 'Ambiguous offer'
      })

      // Persist excluded status in DB if not already set
      if (offer.catalog_match_status !== 'excluded_ambiguous') {
        await supabase
          .from('offers')
          .update({
            catalog_match_status: 'excluded_ambiguous'
          })
          .eq('id', offer.id)
      }
      continue
    }

    // Concrete single-product packaged good
    const candidateKey = buildCanonicalProductKey({
      brandName,
      normalizedTitleEn: offer.title_en,
      variantOrFlavor,
      eachSizeValue: eachSizeVal,
      eachSizeUnit: eachSizeUnit,
      innerPackCount: innerPack,
      saleUnitType: saleUnit
    })

    const itemNameComplete = buildItemNameComplete({
      brandName,
      titleEn: offer.title_en,
      titleAr: offer.title_ar,
      variantOrFlavor,
      eachSizeValue: eachSizeVal,
      eachSizeUnit: eachSizeUnit,
      innerPackCount: innerPack
    })

    // Check if verified product already exists
    let existingVerifiedProduct = verifiedProductMap.get(candidateKey)
    if (!existingVerifiedProduct) {
      // Check verified products for token-bag match
      const offerBag = extractNormalizedTokenBag(`${offer.title_en} ${offer.title_ar || ''}`)
      for (const vp of verifiedProductMap.values()) {
        const vpBag = extractNormalizedTokenBag(`${vp.item_name_complete || ''} ${vp.name_en || ''} ${vp.name_ar || ''}`)
        if (areTokenBagsCompatible(offerBag, vpBag).isCompatible) {
          const validation = validateProductIdentityCompatibility(offer, vp)
          if (validation.isCompatible) {
            existingVerifiedProduct = vp
            break
          }
        }
      }
    }

    if (existingVerifiedProduct) {
      // Validate compatibility before auto-linking
      const validation = validateProductIdentityCompatibility(offer, existingVerifiedProduct)
      if (validation.isCompatible) {
        result.autoLinkedCount++
        await supabase
          .from('offers')
          .update({
            product_id: existingVerifiedProduct.id,
            catalog_match_status: 'verified_linked',
            catalog_verification_basis: 'verified_catalog_reuse'
          })
          .eq('id', offer.id)
        continue
      } else {
        await supabase
          .from('offers')
          .update({
            catalog_match_status: 'conflict_needs_review'
          })
          .eq('id', offer.id)
        continue
      }
    }

    // Otherwise, mark candidate_pending_review and group
    if (offer.catalog_match_status !== 'candidate_pending_review' || offer.catalog_candidate_key !== candidateKey) {
      await supabase
        .from('offers')
        .update({
          catalog_candidate_key: candidateKey,
          catalog_match_status: 'candidate_pending_review'
        })
        .eq('id', offer.id)
    }

    const evidencePath = offer.image_path || null
    const evidenceUrl = offer.image_url || null

    if (!candidateMap.has(candidateKey)) {
      candidateMap.set(candidateKey, {
        candidateKey,
        itemNameComplete,
        brandName,
        variantOrFlavor,
        eachSizeValue: eachSizeVal,
        eachSizeUnit: eachSizeUnit,
        innerPackCount: innerPack,
        saleUnitType: saleUnit,
        nameEn: offer.title_en,
        nameAr: offer.title_ar || null,
        gtin: offer.contract_v2?.product_facts?.gtin || null,
        offerIds: [offer.id],
        offerTitles: [offer.title_en],
        evidencePaths: evidencePath ? [evidencePath] : [],
        evidenceUrls: evidenceUrl ? [evidenceUrl] : []
      })
    } else {
      const group = candidateMap.get(candidateKey)!
      group.offerIds.push(offer.id)
      group.offerTitles.push(offer.title_en)
      if (evidencePath && !group.evidencePaths.includes(evidencePath)) {
        group.evidencePaths.push(evidencePath)
      }
      if (evidenceUrl && !group.evidenceUrls.includes(evidenceUrl)) {
        group.evidenceUrls.push(evidenceUrl)
      }
    }
  }

  result.candidates = Array.from(candidateMap.values())
  result.pendingReviewCandidateCount = result.candidates.length

  return result
}

export async function approveCatalogProductCandidates(
  input: ApproveCatalogCandidatesInput
): Promise<ApproveCatalogCandidatesResult> {
  void input
  throw new Error(
    'RETIRED_LEGACY_DB_WRITER: productCatalogResolutionService.approveCatalogProductCandidates is retired in WPR-007F. Use CatalogPublicationService (WPR v2.0).'
  )
}
