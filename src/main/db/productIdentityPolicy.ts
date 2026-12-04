/**
 * Shared Product Identity, Packaging Semantics & Sufficiency Policy
 * Milestone: WIFRAN-EXTRACTOR-CATALOG-MATCH-002A
 *
 * Single source of truth shared across:
 * - BrandGroupingService
 * - GeminiMatchingService
 * - CatalogMatchingOrchestrator
 * - TemporaryProductRegistry
 * - VerifiedMatchCacheService
 * - CatalogPublicationService
 * - LiveCatalogMatchingBenchmarkRunner & offline replay harness
 */

import {
  MatchingEvidenceAnnotation,
  NormalizedIdentityAttributes,
  PackagingSemantics
} from '../../shared/types/catalogMatching'
import { UnifiedBatchOffer } from '../../shared/types/batchExtraction'
import { PROMO_MECHANIC_REGEX } from '../../shared/utils/priceAndUnitNormalizer'
import { findMatchingRawExtractionEntry } from '../../shared/utils/canonicalRawAttributes'
import { normalizeMeasurementUnitCode } from '../../shared/utils/offerCommercialCalculator'

/**
 * Builds an authoritative canonical_product_key ONLY when all applicable material SKU
 * identity attributes are reliably established.
 * Never emits placeholder tokens ('_novariant', '_noform', '_nofat', 'unbranded', 'std')
 * for unknown attributes, and never defaults missing pack counts or sale-unit types.
 */
const NON_FAT_CATEGORY_SLUGS = new Set([
  'water',
  'beverages_water',
  'household_cleaning',
  'cleaning',
  'paper_goods',
  'paper_tissue',
  'personal_care',
  'baby_care_diapers',
  'electronics',
  'appliances',
  'non_grocery'
])

export function buildCompleteCanonicalProductKey(params: {
  brandName?: string | null
  brandStatus?: 'known' | 'unbranded' | 'unknown' | string | null
  nameEn?: string | null
  nameAr?: string | null
  variantOrFlavor?: string | null
  variantStatus?: 'known' | 'not_applicable' | 'unknown' | null
  productForm?: string | null
  formStatus?: 'known' | 'not_applicable' | 'unknown' | null
  fatContent?: string | null
  fatStatus?: 'known' | 'not_applicable' | 'unknown' | null
  categorySlug?: string | null
  eachSizeValue?: number | null
  eachSizeUnit?: string | null
  innerPackCount?: number | null
  saleUnitType?: string | null
}): string | null {
  const cleanPart = (val?: string | null) =>
    (val || '')
      .toLowerCase()
      .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
      .replace(/[^a-z0-9\u0600-\u06ff]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .trim()

  const rawBrand = (params.brandName || '').trim()
  const isConfirmedUnbranded = params.brandStatus === 'unbranded'
  if (!isConfirmedUnbranded && (!rawBrand || ['unknown', 'unbranded', 'none', 'generic', 'assorted'].includes(rawBrand.toLowerCase()))) {
    return null
  }
  const brandSlug = isConfirmedUnbranded ? 'confirmed-unbranded' : cleanPart(rawBrand)
  const nameSlug = cleanPart(params.nameEn || params.nameAr)
  if (!brandSlug || !nameSlug) return null

  const sizeVal = params.eachSizeValue != null ? Number(params.eachSizeValue) : NaN
  const sizeUnit = normalizeMeasurementUnitCode(params.eachSizeUnit)
  if (!Number.isFinite(sizeVal) || sizeVal <= 0 || !sizeUnit) return null

  const packVal = params.innerPackCount != null ? Number(params.innerPackCount) : NaN
  if (!Number.isInteger(packVal) || packVal <= 0) return null

  const saleUnit = normalizeMeasurementUnitCode(params.saleUnitType)
  if (!saleUnit) return null

  // Reject placeholder strings disguised as real values
  const rejectUnknownToken = (slug: string): string => {
    if (!slug || ['unknown', 'none', 'na', 'n-a', 'novariant', 'noform', 'nofat'].includes(slug)) return ''
    return slug
  }

  const varRaw = rejectUnknownToken(cleanPart(params.variantOrFlavor))
  const variantSlug = varRaw || (params.variantStatus === 'not_applicable' ? 'na' : '')
  if (!variantSlug) return null

  const formRaw = rejectUnknownToken(cleanPart(params.productForm))
  const formSlug = formRaw || (params.formStatus === 'not_applicable' ? 'na' : '')
  if (!formSlug) return null

  const combinedTitle = `${params.nameEn || ''} ${params.nameAr || ''}`
  const isDairyOrFatSensitive =
    /\b(?:milk|yogurt|yoghurt|labneh|cheese|cream|butter|ghee|ice\s*cream|tuna|mayo|chocolate)\b|حليب|لبن|زبادي|لبنة|جبن|قشطة|زبدة|سمن|آيس|تونة/i.test(
      combinedTitle
    )
  const catSlugNorm = cleanPart(params.categorySlug)
  const fatExplicitNa =
    params.fatStatus === 'not_applicable' ||
    (!isDairyOrFatSensitive && Boolean(catSlugNorm && NON_FAT_CATEGORY_SLUGS.has(catSlugNorm)))
  const fatRaw = rejectUnknownToken(cleanPart(params.fatContent))
  const fatSlug = fatRaw || (fatExplicitNa ? 'na' : '')
  if (!fatSlug) return null

  let normalizedSizeToken: string
  if (sizeUnit === 'kg') normalizedSizeToken = `${Number((sizeVal * 1000).toFixed(4))}g`
  else if (sizeUnit === 'g') normalizedSizeToken = `${Number(sizeVal.toFixed(4))}g`
  else if (sizeUnit === 'liter') normalizedSizeToken = `${Number((sizeVal * 1000).toFixed(4))}ml`
  else if (sizeUnit === 'ml') normalizedSizeToken = `${Number(sizeVal.toFixed(4))}ml`
  else normalizedSizeToken = `${Number(sizeVal.toFixed(4))}${sizeUnit}`

  return `${brandSlug}|${nameSlug}|${variantSlug}|${formSlug}|${fatSlug}|${normalizedSizeToken}|x${packVal}|${saleUnit}`
}

export interface QuantityAndPromoResolution {
  manufacturerPackCount: number
  promoPurchaseQuantity: number | null
  promotionMechanic: string | null
  packagingSemantics: PackagingSemantics
  isPackagingAmbiguous: boolean
  diagnostics: string[]
}

export interface IdentitySufficiencyEvaluation {
  isSufficient: boolean
  isAssortment: boolean
  evidenceGapDetected: boolean
  codes: string[]
  reasons: string[]
}

const MANUFACTURER_MULTIPACK_REGEX =
  /(?:(\d+)\s*[x×]\s*\d+(?:\.\d+)?\s*(?:kg|g|gm|gms|ml|l|lt|ltr|pcs|pc|s|sheet|sheets|roll|rolls|منديل|مناديل)?\b|\b\d+(?:\.\d+)?\s*(?:kg|g|gm|gms|ml|l|lt|ltr|sheet|sheets)\s*[x×]\s*(\d+)\b|\b\d+(?:\.\d+)?\s*(?:kg|g|gm|gms|ml|l|lt|ltr)\s+(\d+)\s*s\b|\bpack\s*of\s*(\d+)\b|\b(\d+)\s*-?\s*pack\b|\bcarton\b|كرتون)/i

const RETAIL_PROMO_QTY_REGEX =
  /(?:promo\s*(\d+)\s*(?:pieces|pcs|pc)\b|\b(\d+)\s*(?:pieces|pcs|pc)\s*promo\b|buy\s*(\d+)\s*(?:get\s*\d+\s*(?:free|مجان|مجانا|مجاناً)|(?:pcs|pc|pieces|items|units)?)\b|\b(\d+)\s*for\s*(?:sar\s*)?\d+|عرض\s*(\d+)\s*(?:حبات|حبة|قطع|قطعة)|اشتري\s*(\d+)(?:\s*(?:و\s*)?احصل\s*على\s*\d+\s*(?:مجان|مجانا|مجاناً))?|(\d+)\s*(?:حبات|حبة)\s*بسعر)/i

const BARE_PROMO_QTY_REGEX = /^\s*(\d+)\s*(?:pieces|pcs|pc|حبات|حبة|قطع|قطعة)\s*$/i
const IN_PACK_BONUS_REGEX = /\d+\s*\+\s*\d+\s*(?:free|مجان|مجانا|مجاناً)/i
const EXPLICIT_CHECKOUT_BXGY_REGEX =
  /(?:buy\s*\d+\s*get\s*\d+\s*(?:free|مجان|مجانا|مجاناً)?|اشتري\s*\d+\s*(?:و\s*)?احصل\s*على\s*\d+\s*(?:مجان|مجانا|مجاناً)?)/i
const EXPLICIT_MULTI_BUY_WORDING_REGEX =
  /(?:promo\s*\d+\s*(?:pieces|pcs|pc)\b|\b\d+\s*(?:pieces|pcs|pc)\s*promo\b|\bbuy\s*\d+\b|\b\d+\s*for\s*(?:sar\s*)?\d+|عرض\s*\d+\s*(?:حبات|حبة|قطع|قطعة)|اشتري\s*\d+|\d+\s*(?:حبات|حبة)\s*بسعر)/i

function toLatinDigitsSimple(str: string): string {
  return str
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
}

const PREPARED_MARINADE_REGEX =
  /(?:\b(?:marinated|seasoned|spiced|flavored|flavoured)\b|متبل|متبلة|بالتتبيلة|بنكهة|متبل\s)/i

const DISTINGUISHING_RECIPE_MODIFIER_REGEX =
  /(?:\b(?:plain|original|classic|mild|hot|spicy|chili|chilli|garlic|lemon|lime|herb|herbs|bbq|barbecue|shawarma|tandoori|tikka|peri|mexican|italian|honey|mustard|teriyaki|soy|butter|black\s*pepper|pepper|mint|yogurt|tomato|cheese|onion|mushroom|paprika|sumac|zaatar|arabic|oriental|charcoal|smoky|honey\s*mustard)\b|عادي|أصلي|اصلي|كلاسيك|حار|بارد|فلفل|ثوم|ليمون|أعشاب|اعشاب|باربكيو|شاورما|تندوري|تكا|مكسيكي|إيطالي|ايطالي|عسل|خردل|صويا|زبدة|نعناع|طماطم|جبن|بصل|فطر|بابريكا|سماق|زعتر|عربي|شرقي|فحم)/i

const SAFE_SINGLE_SKU_MIXED_COMPOUNDS_REGEX =
  /\bmixed\s+(?:parts|cuts|pieces|chicken\s+parts|vegetables|veggies|greens|salads?|herbs|spices|berries|fruits?|nuts|seeds|grains|beans|legumes|pickles|seafood|grill)\b/gi

const ALWAYS_ASSORTMENT_TEXT_REGEX =
  /(?:\basstd\b|\bassorted\b|\bmulti[- ]?flavou?rs?\b|\bmulti[- ]?variants?\b|منوع|منوعة|منوعه|مشكل|مشكلة|مشكله)/i

export function hasExplicitAssortmentKeyword(text: string): boolean {
  if (!text) return false
  if (ALWAYS_ASSORTMENT_TEXT_REGEX.test(text)) return true
  const withoutSafeMixedCompounds = text.replace(SAFE_SINGLE_SKU_MIXED_COMPOUNDS_REGEX, ' ')
  return /\bmixed\b/i.test(withoutSafeMixedCompounds)
}

const EXPLICIT_ASSORTMENT_STATUSES = new Set([
  'assortment_indicated',
  'indicated_with_conflict',
  'choice_among_options',
  'unknown_composition',
  'multiple_variants',
  'ambiguous_alternatives',
  'explicit_assortment',
  'visual_multiple_variants',
  'assorted'
])

export function cleanNonAlternativeSlashes(text: string): string {
  if (!text) return ''
  let cleaned = text

  // 1. Language pairs / Layouts: English/Arabic, عربي/إنجليزي
  cleaned = cleaned.replace(/\b(?:English\s*\/\s*Arabic|Arabic\s*\/\s*English)\b/gi, ' ')
  cleaned = cleaned.replace(/(?:عربي\s*\/\s*إنجليزي|إنجليزي\s*\/\s*عربي)/g, ' ')

  // 2. Unit price indicators: /kg, /pc, /piece, /pack, /حبة, /كجم
  cleaned = cleaned.replace(/\/\s*(?:kg|kilo|bag|pc|pcs|piece|pack|ctn|carton|set|pair|كيلو|كجم|كغ|حبة|قطعة|كيس|ربطة|علبة|كرتون)(?![a-zA-Z\u0600-\u06FF0-9])/gi, ' ')

  // 3. Retail abbreviations: R/C, B/O, B/Operated, H/Trly, L/B/Pack, L/B, M/grain, B/Berry, A/R, With/Okra
  cleaned = cleaned.replace(/\b(?:R\/C|B\/O|B\/Operated|H\/Trly|L\/B\/Pack|L\/B|M\/grain|B\/Berry|A\/R|With\/Okra)\b/gi, ' ')
  cleaned = cleaned.replace(/\b[A-Za-z]\/[A-Za-z0-9]{1,8}\b/g, ' ')

  // 4. Model numbers / Product codes: e.g. MG3930/15, HD7462/20, Plate /F013
  cleaned = cleaned.replace(/\b[A-Za-z0-9]*\d+[A-Za-z0-9]*\/[A-Za-z0-9]+\b/gi, ' ')
  cleaned = cleaned.replace(/\b[A-Za-z0-9]+\/[A-Za-z0-9]*\d+[A-Za-z0-9]*\b/gi, ' ')
  cleaned = cleaned.replace(/(^|\s)\/(?=[A-Za-z]*\d)[A-Za-z0-9]+\b/gi, '$1')

  // 5. Technical specs / Memory / Storage / RAM: e.g. 12/256GB, 16/512GB, 8/256GB, 256/12 جيجابايت
  cleaned = cleaned.replace(/\b\d+\s*(?:\/\s*\d+)+\s*(?:gb|tb|mb|g|kg|ml|l|gal|s|sheets?|pcs?|حبة|مل|جم|كجم|كغ|جالون|جيجابايت|ميجابايت|تيرابايت|جيجا)\b/gi, ' ')
  cleaned = cleaned.replace(/(?:سعة\s*)?\b\d+\s*\/\s*\d+\s*(?:جيجابايت|ميجابايت|تيرابايت|جيجا)\b/gi, ' ')
  cleaned = cleaned.replace(/[٠-٩]+\s*(?:\/\s*[٠-٩]+)+\s*(?:حبة|مل|جم|كجم|كغ|جالون|جيجابايت|جيجا)/g, ' ')

  // 6. Multi-size/volume specs (e.g. 709ml / 500ml, 100gm/90 gram, 50/60ml, 30/50/55gal, 260/300/325/330/335gm)
  cleaned = cleaned.replace(/\b\d+(?:\s*\/\s*\d+)+(?:\s*(?:gm?s?|gram(?:s)?|ml|l|lt|ltr|kg|kilo|gal|gallon|s|sheets?|pcs?|حبة|مل|جم|جرام|كجم|كغ|جالون))?\b/gi, ' ')
  cleaned = cleaned.replace(/\b\d+s(?:\s*\/\s*\d+s)+\b/gi, ' ')
  cleaned = cleaned.replace(/(?:\b\d+(?:\.\d+)?\s*(?:gm?s?|gram(?:s)?|ml|l|lt|ltr|kg|kilo|gal|gallon|s|sheets?|pcs?)\s*[\/]\s*)+\d+(?:\.\d+)?\s*(?:gm?s?|gram(?:s)?|ml|l|lt|ltr|kg|kilo|gal|gallon|s|sheets?|pcs?)\b/gi, ' ')
  cleaned = cleaned.replace(/(?:[٠-٩]+(?:\s*(?:حبة|مل|جم|جرام|كجم|كغ|جالون))?\s*[\/]\s*)+[٠-٩]+\s*(?:حبة|مل|جم|جرام|كجم|كغ|جالون)?/g, ' ')
  cleaned = cleaned.replace(/[٠-٩]+(?:\s*\/\s*[٠-٩]+)+(?:\s*(?:حبة|مل|جم|جرام|كجم|كغ|جالون))?/g, ' ')

  // 7. Caliber / count sizing grades: e.g. 23/25, 50/60, 60/70, ٢٣/٢٥, ٥٠/٦٠, ٦٠/٧٠
  cleaned = cleaned.replace(/\b\d{2}\s*\/\s*\d{2}\b/g, ' ')
  cleaned = cleaned.replace(/[٠-٩]{2}\s*\/\s*[٠-٩]{2}/g, ' ')

  // 8. Harmless fractions: 1/2, 1/4, 3/4
  cleaned = cleaned.replace(/\b\d+\s*\/\s*\d+\b/g, ' ')
  cleaned = cleaned.replace(/[٠-٩]+\s*\/\s*[٠-٩]+/g, ' ')

  return cleaned.trim()
}

export function hasSemanticSlash(t: string): boolean {
  if (!t) return false
  const cleaned = cleanNonAlternativeSlashes(t)
  return /[/]/.test(cleaned)
}

/**
 * Separates physical manufacturer packaging from retailer-level promotional quantities
 * using explicit structured signals and textual evidence — NEVER blind universal rewriting.
 */
export function resolveQuantityAndPromoSemantics(
  offer: Partial<UnifiedBatchOffer>,
  evidence?: MatchingEvidenceAnnotation | null
): QuantityAndPromoResolution {
  const diagnostics: string[] = []
  const rawPackCount =
    offer.inner_pack_count !== null && offer.inner_pack_count !== undefined && offer.inner_pack_count > 0
      ? Number(offer.inner_pack_count)
      : 1

  const resolvedEvidence = evidence ?? offer.matchingEvidence ?? null
  if (resolvedEvidence?.quantity_semantics === 'manufacturer_multipack') {
    const packCount =
      resolvedEvidence.manufacturer_pack_count && resolvedEvidence.manufacturer_pack_count > 1
        ? resolvedEvidence.manufacturer_pack_count
        : rawPackCount > 1
          ? rawPackCount
          : 1
    diagnostics.push(`Operator overlay verified manufacturer multipack (pack=${packCount}).`)
    return {
      manufacturerPackCount: packCount,
      promoPurchaseQuantity: resolvedEvidence.promo_purchase_quantity ?? null,
      promotionMechanic: offer.promotion_mechanic || null,
      packagingSemantics: 'manufacturer_multipack',
      isPackagingAmbiguous: false,
      diagnostics
    }
  }
  if (
    resolvedEvidence?.quantity_semantics === 'retail_promo_quantity' ||
    resolvedEvidence?.quantity_semantics === 'checkout_multibuy'
  ) {
    const promoQty = resolvedEvidence.promo_purchase_quantity ?? (rawPackCount > 1 ? rawPackCount : null)
    diagnostics.push(`Operator overlay verified retail promotional quantity (promo_qty=${promoQty}, pack=${resolvedEvidence.manufacturer_pack_count ?? 1}).`)
    return {
      manufacturerPackCount: resolvedEvidence.manufacturer_pack_count ?? 1,
      promoPurchaseQuantity: promoQty,
      promotionMechanic: offer.promotion_mechanic || null,
      packagingSemantics: 'single_unit_with_retail_promo',
      isPackagingAmbiguous: false,
      diagnostics
    }
  }

  // Extract canonical structured promotion fields if present
  const canonicalPromo = (offer.canonical as any)?.promotion
  const canonicalContent = (offer.canonical as any)?.content

  const titleText = toLatinDigitsSimple(`${offer.titleEn || ''} ${offer.titleAr || ''}`.trim())
  const promoText = toLatinDigitsSimple(
    `${offer.promoNotes || ''} ${offer.free_units_text || ''} ${typeof canonicalPromo?.special_offer === 'string' ? canonicalPromo.special_offer : ''
      }`.trim()
  )
  const sizeTextForRegex = toLatinDigitsSimple(`${offer.sizeOrWeight || ''} ${canonicalContent?.size_text || ''}`.trim())
  const combinedText = `${titleText} ${sizeTextForRegex} ${promoText}`.trim()

  const promotionMechanic: string | null =
    offer.promotion_mechanic ||
    (canonicalPromo && typeof canonicalPromo.mechanic === 'string' ? canonicalPromo.mechanic : null)

  let explicitPromoQty: number | null =
    offer.promo_condition_quantity !== undefined && offer.promo_condition_quantity !== null
      ? Number(offer.promo_condition_quantity)
      : null

  const promoQtyMatch = RETAIL_PROMO_QTY_REGEX.exec(combinedText)
  if (explicitPromoQty === null && promoQtyMatch) {
    const captured = promoQtyMatch.slice(1).find((v) => v && /^\d+$/.test(v))
    if (captured) explicitPromoQty = Number(captured)
  }

  const multipackSourceText = `${titleText} ${sizeTextForRegex}`.trim()
  const multipackMatch = MANUFACTURER_MULTIPACK_REGEX.exec(multipackSourceText)
  const sizeFirstMatch =
    /(?:\b\d+(?:\.\d+)?\s*(?:kg|g|gm|gms|ml|l|lt|ltr|sheet|sheets)\s*[x×]\s*(\d+)\b|\b\d+(?:\.\d+)?\s*(?:kg|g|gm|gms|ml|l|lt|ltr)\s+(\d+)\s*s\b)/i.exec(
      multipackSourceText
    )
  const capturedMultipackNum = multipackMatch
    ? multipackMatch.slice(1).find((v) => v && /^\d+$/.test(v))
    : undefined
  const isDimensionalMatch = (() => {
    if (!multipackMatch) return false
    const matchedStr = multipackMatch[0]
    const trailingSlice = multipackSourceText.slice(multipackMatch.index + matchedStr.length, multipackMatch.index + matchedStr.length + 14)
    const hasMultipackUnitInMatch =
      /(?:kg|g|gm|gms|ml|l|lt|ltr|pcs|pc|sheet|sheets|roll|rolls|pack|carton|box|s\b|جم|جرام|كجم|كيلو|مل|ملل|لتر|منديل|مناديل|كرتون|ربطة)/i.test(matchedStr)
    if (hasMultipackUnitInMatch) return false

    const hasTrailingWeightVolumeOrPackUnit =
      /^\s*(?:kg|g|gm|gms|mg|ml|l|lt|ltr|oz|lb|pcs|pc|sheet|sheets|roll|rolls|pack|s\b|جم|جرام|كجم|كيلو|مل|ملل|لتر|منديل|مناديل)\b/i.test(
        trailingSlice
      )
    if (hasTrailingWeightVolumeOrPackUnit) return false

    const axBMatch = /^\s*(\d+)\s*[x×]\s*(\d+(?:\.\d+)?)\s*$/i.exec(matchedStr)
    if (!axBMatch) return false

    const hasTrailingDimUnit = /^\s*(?:cm|mm|m|inch|inches|in|ft|yd|px|سم|متر|مم|بوصة)\b/i.test(trailingSlice)
    if (hasTrailingDimUnit) return true

    const nonGrocerySpecs = (offer.canonical as any)?.reconciled_v3?.non_grocery_specs
    const dimText = String(nonGrocerySpecs?.textile_dimensions || nonGrocerySpecs?.display_size_text || '').trim().toLowerCase()
    if (dimText && matchedStr.toLowerCase().replace(/\s+/g, '') === dimText.replace(/\s+/g, '')) {
      return true
    }

    const numA = Number(axBMatch[1])
    const numB = Number(axBMatch[2])
    const hasTissueOrPackCue = /\b(?:sheet|sheets|tissue|tissues|roll|rolls|pack|pcs)\b|منديل|مناديل|رول/i.test(multipackSourceText)
    return rawPackCount <= 1 && numA >= 25 && numB >= 25 && !hasTissueOrPackCue
  })()
  const isSmallSizeFirstFallback = Boolean(
    sizeFirstMatch &&
    capturedMultipackNum &&
    Number(capturedMultipackNum) < 4 &&
    !/\b(?:pack|carton|box)\b|كرتون|ربطة/i.test(multipackSourceText)
  )
  const effectiveMultipackNum = isDimensionalMatch ? undefined : capturedMultipackNum
  const hasExplicitMultipackText = Boolean(multipackMatch) && !isSmallSizeFirstFallback && !isDimensionalMatch

  // Handle concise standalone multi-buy strings in promo fields (e.g. promotion.special_offer = "2pcs", "3 pcs", "9 حبات")
  // only when there is no manufacturer multipack notation.
  const barePromoMatch =
    !hasExplicitMultipackText &&
    BARE_PROMO_QTY_REGEX.exec(
      toLatinDigitsSimple(
        String(
          (typeof canonicalPromo?.special_offer === 'string' && canonicalPromo.special_offer) ||
          offer.promoNotes ||
          ''
        )
      )
    )
  if (barePromoMatch) {
    const bareQty = Number(barePromoMatch[1])
    if (bareQty > 1 && (explicitPromoQty === null || explicitPromoQty === bareQty)) {
      explicitPromoQty = bareQty
    }
  }

  const hasPlusFreeBonus = IN_PACK_BONUS_REGEX.test(combinedText)
  const hasExplicitCheckoutPromo =
    offer.quantity_semantics === 'retail_promo_quantity' ||
    offer.quantity_semantics === 'checkout_multibuy' ||
    EXPLICIT_MULTI_BUY_WORDING_REGEX.test(combinedText) ||
    EXPLICIT_CHECKOUT_BXGY_REGEX.test(combinedText)
  const capturedMultipackCount = effectiveMultipackNum ? Number(effectiveMultipackNum) : null
  const hasConsistentMultipackCount =
    capturedMultipackCount === null ||
    rawPackCount <= 1 ||
    capturedMultipackCount === rawPackCount

  const isInPackBonusMultipack =
    hasExplicitMultipackText &&
    hasConsistentMultipackCount &&
    hasPlusFreeBonus &&
    !hasExplicitCheckoutPromo

  const hasMultiBuyMechanic =
    !isInPackBonusMultipack &&
    (promotionMechanic === 'multi_buy' ||
      promotionMechanic === 'bxgy' ||
      RETAIL_PROMO_QTY_REGEX.test(combinedText) ||
      Boolean(barePromoMatch) ||
      PROMO_MECHANIC_REGEX.test(combinedText))

  // Explicit ambiguity marker from caller/source contract
  if (offer.quantity_semantics === 'ambiguous') {
    diagnostics.push('Quantity semantics explicitly marked ambiguous in source offer')
    return {
      manufacturerPackCount: rawPackCount,
      promoPurchaseQuantity: explicitPromoQty,
      promotionMechanic,
      packagingSemantics: 'ambiguous',
      isPackagingAmbiguous: true,
      diagnostics
    }
  }

  // Legacy/structured conflict: unit-priced "Each" alongside pack_quantity > 1 (e.g. Othaim Sadia 5 flavors @ Each)
  const rawPriceCondition = String(
    (offer.canonical as any)?.price_condition || offer.promoNotes || ''
  ).trim()
  const isPricedEach = /^(?:each|per\s*each|للحبة|للحبه|للقطعة|للقطعه)$/i.test(rawPriceCondition)
  if (rawPackCount > 1 && isPricedEach) {
    diagnostics.push(
      `PACKAGING_AMBIGUITY: price_condition="${rawPriceCondition}" conflicts with pack_quantity=${rawPackCount} (individual unit pricing vs sealed multipack).`
    )
    return {
      manufacturerPackCount: 1,
      promoPurchaseQuantity: null,
      promotionMechanic,
      packagingSemantics: 'ambiguous',
      isPackagingAmbiguous: true,
      diagnostics
    }
  }

  // Case A: Explicit conflict between manufacturer multipack pattern and promo-only expectation
  // e.g. both "4x250ml" and quantity_semantics = 'retail_promo_quantity' with promo qty = 4 without carton context
  if (
    (offer.quantity_semantics === 'retail_promo_quantity' ||
      offer.quantity_semantics === 'checkout_multibuy') &&
    hasExplicitMultipackText &&
    !hasMultiBuyMechanic
  ) {
    diagnostics.push('Conflicting multipack text vs retail_promo_quantity assertion without promo mechanic evidence')
    return {
      manufacturerPackCount: rawPackCount,
      promoPurchaseQuantity: explicitPromoQty,
      promotionMechanic,
      packagingSemantics: 'ambiguous',
      isPackagingAmbiguous: true,
      diagnostics
    }
  }

  // In-pack X+Y bonus sealed multipacks (e.g. Softy "7+3 Free" 10 x 130 Sheets) require explicit sealed multipack text
  const resolvedBonusMultipackCount =
    rawPackCount > 1 ? rawPackCount : capturedMultipackCount ?? 1
  if (isInPackBonusMultipack && resolvedBonusMultipackCount > 1) {
    diagnostics.push(`Confirmed in-pack bonus sealed multipack (${resolvedBonusMultipackCount})`)
    return {
      manufacturerPackCount: resolvedBonusMultipackCount,
      promoPurchaseQuantity: null,
      promotionMechanic,
      packagingSemantics: 'manufacturer_multipack',
      isPackagingAmbiguous: false,
      diagnostics
    }
  }

  // Never infer manufacturer_pack_count = N + M from N+M Free alone (even when pack_quantity = N + M)
  if (hasPlusFreeBonus && !hasExplicitCheckoutPromo && !hasExplicitMultipackText) {
    diagnostics.push(
      'PACKAGING_AMBIGUITY: N+M Free bonus phrasing lacks both explicit sealed multipack notation (e.g. "6x125g" or "Pack of 6") and explicit checkout promo wording (e.g. "Buy 5 Get 1 Free").'
    )
    return {
      manufacturerPackCount: 1,
      promoPurchaseQuantity: null,
      promotionMechanic,
      packagingSemantics: 'ambiguous',
      isPackagingAmbiguous: true,
      diagnostics
    }
  }

  // Case B: Clear retail promo multi-buy on a single-unit product
  // e.g. Seara 900g (Promo 3 Pieces) where canonical had size_text=3x900g or pack=3 + mechanic=multi_buy,
  // OR Fakieh 600g (Buy 2 pcs promo) where pack_quantity=2 without manufacturer multipack evidence.
  if (
    (explicitPromoQty !== null && explicitPromoQty > 1) ||
    ((hasMultiBuyMechanic ||
      offer.quantity_semantics === 'retail_promo_quantity' ||
      offer.quantity_semantics === 'checkout_multibuy') &&
      !hasExplicitMultipackText)
  ) {
    // If title/size explicitly specifies a true manufacturer carton (e.g. "10 x 900g" AND retail promo buy 2 cartons),
    // keep the carton count as manufacturer pack and promo condition separate.
    const explicitCartonCount = effectiveMultipackNum ? Number(effectiveMultipackNum) : null
    const isBuyXOfDistinctCarton =
      explicitCartonCount !== null &&
      explicitCartonCount > 1 &&
      rawPackCount === explicitCartonCount &&
      explicitPromoQty !== null &&
      explicitCartonCount !== explicitPromoQty

    if (isBuyXOfDistinctCarton) {
      diagnostics.push(
        `Manufacturer multipack (${explicitCartonCount}) separated from retail purchase quantity (${explicitPromoQty})`
      )
      return {
        manufacturerPackCount: explicitCartonCount,
        promoPurchaseQuantity: explicitPromoQty,
        promotionMechanic,
        packagingSemantics: 'manufacturer_multipack',
        isPackagingAmbiguous: false,
        diagnostics
      }
    }

    // If the multi-buy quantity matches rawPackCount, rawPackCount is 1, or explicit checkout BXGY/retail promo wording applies,
    // physical manufacturer pack is 1 single SKU while promoPurchaseQuantity holds the multi-buy count.
    if (
      rawPackCount === 1 ||
      explicitPromoQty === rawPackCount ||
      offer.quantity_semantics === 'retail_promo_quantity' ||
      offer.quantity_semantics === 'checkout_multibuy' ||
      promotionMechanic === 'multi_buy' ||
      promotionMechanic === 'bxgy' ||
      EXPLICIT_CHECKOUT_BXGY_REGEX.test(combinedText)
    ) {
      const promoQty = explicitPromoQty ?? (rawPackCount > 1 ? rawPackCount : null)
      diagnostics.push(
        `Separated single-unit manufacturer pack (1) from retail multi-buy promotion qty (${promoQty ?? 'unspecified'})`
      )
      return {
        manufacturerPackCount: 1,
        promoPurchaseQuantity: promoQty,
        promotionMechanic,
        packagingSemantics: 'single_unit_with_retail_promo',
        isPackagingAmbiguous: false,
        diagnostics
      }
    }
  }

  // Case C: rawPackCount > 1 (or unpopulated inner_pack_count with unambiguous multipack notation e.g. "30 x 30g")
  const inferredNullPackCount =
    (offer.inner_pack_count === null || offer.inner_pack_count === undefined) &&
    hasExplicitMultipackText &&
    capturedMultipackCount !== null &&
    capturedMultipackCount > 1 &&
    !hasMultiBuyMechanic &&
    !hasPlusFreeBonus
      ? capturedMultipackCount
      : rawPackCount

  if (inferredNullPackCount > 1) {
    if (
      (hasPlusFreeBonus ? hasExplicitMultipackText && hasConsistentMultipackCount : hasExplicitMultipackText) ||
      (!hasPlusFreeBonus && offer.quantity_semantics === 'manufacturer_multipack')
    ) {
      diagnostics.push(`Confirmed manufacturer multipack of ${inferredNullPackCount}`)
      return {
        manufacturerPackCount: inferredNullPackCount,
        promoPurchaseQuantity: null,
        promotionMechanic,
        packagingSemantics: 'manufacturer_multipack',
        isPackagingAmbiguous: false,
        diagnostics
      }
    }

    // Ambiguous! pack > 1 exists in structured data, but neither title/size indicates a sealed multipack
    // nor promo fields indicate retail multi-buy. Refuse forced match or forced temp SKU creation.
    diagnostics.push(
      `PACKAGING_AMBIGUITY: pack_quantity=${rawPackCount} has neither explicit manufacturer multipack text (e.g. "${rawPackCount}x...") nor explicit retail promo multi-buy evidence.`
    )
    return {
      manufacturerPackCount: rawPackCount,
      promoPurchaseQuantity: null,
      promotionMechanic,
      packagingSemantics: 'ambiguous',
      isPackagingAmbiguous: true,
      diagnostics
    }
  }

  // Case D: Promo mechanic mentions "multi_buy" or unknown promo quantity with missing size or uncertain quantity
  if (
    hasMultiBuyMechanic &&
    explicitPromoQty === null &&
    (offer.each_size_value === null || offer.each_size_value === undefined)
  ) {
    diagnostics.push('Promotional multi-buy mechanic present without clear unit size or quantity')
    return {
      manufacturerPackCount: 1,
      promoPurchaseQuantity: null,
      promotionMechanic,
      packagingSemantics: 'ambiguous',
      isPackagingAmbiguous: true,
      diagnostics
    }
  }

  // Case E: Standard single manufacturer unit (including customer purchase limits like max 5 per customer)
  if (offer.customer_limit && offer.customer_limit > 0) {
    diagnostics.push(`Customer purchase limit (${offer.customer_limit}) does not change manufacturer pack=1`)
  }
  return {
    manufacturerPackCount: 1,
    promoPurchaseQuantity: null,
    promotionMechanic,
    packagingSemantics: 'single_unit_retail',
    isPackagingAmbiguous: false,
    diagnostics
  }
}

/**
 * Separates Question B (Is the extracted identity sufficiently complete & unambiguous?)
 * from Question A (Is it in the catalog?). Must run globally across matching, caching,
 * temporary registry, benchmark runner, and publication preflight.
 */
export function evaluateIdentitySufficiency(
  attrs: Partial<NormalizedIdentityAttributes> & { category?: string | null; itemDomain?: string | null },
  offer?: Partial<UnifiedBatchOffer> | null,
  evidence?: MatchingEvidenceAnnotation | null
): IdentitySufficiencyEvaluation {
  const codes: string[] = []
  const reasons: string[] = []
  let isAssortment = Boolean(attrs.isAssortment)
  let evidenceGapDetected = false

  const resolvedEvidence = evidence ?? attrs.evidenceAnnotation ?? offer?.matchingEvidence ?? null
  const titleEn = (attrs.productNameEn || offer?.titleEn || '').trim()
  const titleAr = (attrs.productNameAr || offer?.titleAr || '').trim()
  const combinedTitle = `${titleEn} ${titleAr}`.trim()

  // 1. Brand completeness & conflict detection
  if (attrs.brandStatus === 'multi_brand') {
    isAssortment = true
    codes.push('MULTI_BRAND_ASSORTMENT')
    reasons.push('Multi-brand offer spans multiple manufacturers and cannot map to one SKU.')
  } else if (attrs.brandStatus === 'unbranded') {
    codes.push('UNBRANDED_COMMODITY')
    reasons.push('Unbranded commodity offer uses non-catalog identity without catalog SKU linking.')
  } else if (attrs.brandStatus === 'unknown') {
    if (attrs.hasBrandConflict) {
      codes.push('CONFLICTING_BRAND_EVIDENCE')
      reasons.push('Conflicting brand evidence requires operator verification.')
    }
    codes.push('UNKNOWN_BRAND')
    reasons.push('Brand identity is missing or unknown.')
  }

  // 2. Evidence overlay / canonical assortment status (and item-matched raw_attributes fallback)
  const matchedRawEntry = findMatchingRawExtractionEntry(offer?.canonical)
  const rawAssortmentFlag = matchedRawEntry?.is_multi_brand_or_variant === true
  const v3Card = (offer?.canonical as any)?.reconciled_v3
  const v3SubItemsCount = Array.isArray(v3Card?.sub_items) ? v3Card.sub_items.length : 0
  const v3RetentionMode = (offer as any)?.v3RetentionMode || null
  const isDecomposedChild =
    offer?.decomposedChildIndex != null ||
    Boolean(offer?.parentSourceOfferId && offer?.sourceOfferId && offer.sourceOfferId !== offer.parentSourceOfferId) ||
    v3RetentionMode === 'reconciled_single_sku' ||
    v3Card?.retention_mode === 'reconciled_single_sku'
  const isV3MultiVariantParent =
    !isDecomposedChild &&
    (v3SubItemsCount > 1 ||
      v3RetentionMode === 'decomposed_shared_promo_parent' ||
      v3RetentionMode === 'unsplit_assortment')

  const assortmentStatus = isDecomposedChild
    ? offer?.assortment_status ||
      attrs.assortmentStatus ||
      null
    : attrs.assortmentStatus ||
      offer?.assortment_status ||
      v3Card?.assortment?.status ||
      (offer?.canonical as any)?.assortment?.status ||
      (offer?.canonical as any)?.contract_v2?.assortment?.status ||
      (rawAssortmentFlag ? 'multiple_variants' : null)

  if (resolvedEvidence) {
    if (
      resolvedEvidence.assortment_status === 'multiple_variants' ||
      resolvedEvidence.assortment_status === 'ambiguous_alternatives' ||
      resolvedEvidence.identity_resolution === 'requires_review'
    ) {
      isAssortment = true
      codes.push('EVIDENCE_OVERLAY_ASSORTMENT')
      reasons.push(
        `Verified matching evidence (${resolvedEvidence.evidence_source}) flags ${resolvedEvidence.assortment_status}: ${resolvedEvidence.notes || 'requires operator review'}.`
      )
    }
  }

  const operatorConfirmedSingleSku =
    resolvedEvidence?.assortment_status === 'single_sku' ||
    offer?.assortment_status === 'confirmed_single_sku'
  const isResolvedAssortment =
    assortmentStatus === 'unsplit_assortment' ||
    attrs.assortmentStatus === 'unsplit_assortment' ||
    offer?.assortment_status === 'unsplit_assortment'

  if (!operatorConfirmedSingleSku && isResolvedAssortment) {
    // Operator-confirmed unsplit_assortment remains provisional-eligible for assortment-level
    // non-catalog publication while isAssortment=true blocks any single-SKU catalog link.
    isAssortment = true
  } else if (
    !operatorConfirmedSingleSku &&
    (isV3MultiVariantParent || (assortmentStatus && EXPLICIT_ASSORTMENT_STATUSES.has(assortmentStatus.toLowerCase())))
  ) {
    isAssortment = true
    codes.push('STRUCTURED_ASSORTMENT_STATUS')
    reasons.push(
      `Structured assortment (${assortmentStatus || v3RetentionMode || 'multi_sub_items'}) prohibits single-SKU linking.`
    )
  }

  if (!isResolvedAssortment) {

    // 3. Textual assortment / slash / binary-choice multi-product indicators
    if (!operatorConfirmedSingleSku && hasExplicitAssortmentKeyword(combinedTitle)) {
      isAssortment = true
      codes.push('TEXT_ASSORTMENT_KEYWORD')
      reasons.push('Offer title explicitly indicates assorted or mixed product variants.')
    }

    const hasChoiceJoiner = /\s+(?:or|أو)\s+/i.test(combinedTitle)

    if (!operatorConfirmedSingleSku && (hasSemanticSlash(titleEn) || hasSemanticSlash(titleAr) || hasChoiceJoiner)) {
      isAssortment = true
      codes.push('MULTI_OPTION_SLASH_TITLE')
      reasons.push('Slash-separated or choice-joined ("or" / "أو") alternatives combine multiple distinct products/variants under one offer.')
    }
  }

  // 4. Packaging semantics ambiguity (honoring operator-verified overlay when explicitly confirmed)
  const effectivePkgSemantics = resolvedEvidence?.quantity_semantics
    ? resolveQuantityAndPromoSemantics(offer || {}, resolvedEvidence).packagingSemantics
    : attrs.packagingSemantics

  if (effectivePkgSemantics === 'ambiguous') {
    codes.push('PACKAGING_SEMANTICS_AMBIGUOUS')
    reasons.push('Pack quantity vs promotional purchase quantity cannot be disambiguated from available evidence.')
  }

  // 5. Core product identity completeness (title + packaged net weight + unit)
  if (!titleEn && !titleAr) {
    codes.push('MISSING_PRODUCT_IDENTITY')
    reasons.push('Product title is missing in both English and Arabic.')
  }

  const v3NonGrocerySpecs = (offer?.canonical as any)?.reconciled_v3?.non_grocery_specs
  const explicitNonGroceryDomains = new Set([
    'electronics',
    'appliance',
    'appliances',
    'textiles_home',
    'home_appliance',
    'apparel',
    'furniture',
    'tools',
    'automotive',
    'toys',
    'stationery',
    'other_non_grocery'
  ])
  const v3DomainRaw = String(v3NonGrocerySpecs?.domain || '').toLowerCase().trim()
  const offerCatRaw = String(attrs.category || offer?.category || '').toLowerCase().trim()
  const canonicalDomainRaw = String(
    attrs.itemDomain ||
      (offer as any)?.item_domain ||
      (offer?.canonical as any)?.item_domain ||
      (offer?.canonical as any)?.product?.item_domain ||
      ''
  )
    .toLowerCase()
    .trim()
  const nonGroceryTitleRx =
    /\b(?:smart\s*tv|qled|oled|uhd|led\s*tv|television|microwave|air\s*fryer|vacuum|blender|food\s*processor|kettle(?!\s*(?:cooked|chips?|crisps?))|iron|steam\s*iron|heater|washing\s*machine|refrigerator|freezer|air\s*conditioner|laptop|tablet|smartphone|mobile\s*phone|printer|router|headphone|earbud|speaker|camera|drill|suitcase|luggage|trolley|spinner|blanket|comforter|pillow|bedsheet|towel|frying\s*pan|cookware|pressure\s*cooker|watch|strap\s*watch|wrist\s*watch|water\s*colou?rs?|sketchbook|crayon|stationery|cloth(?:es)?\s*dryer|drying\s*rack|clothes\s*rack|bicycle|scooter|toy|doll)\b|تلفزيون|شاشة|ميكروويف|قلاية\s*هوائية|مكنسة|خلاط|غلاية|مكواة|غسالة|ثلاجة|فريزر|مكيف|لابتوب|جوال|سماعة|حقيبة\s*سفر|بطانية|لحاف|وسادة|مخدة|منشفة|مقلاة|أواني|طنجرة\s*ضغط|ساعة\s*(?:يد|للرجال|نسائية|رجالية)?|ألوان\s*مائية|منشر\s*غسيل|مبشر\s*ملابس/i
  const detectedNonGroceryDomain =
    (v3DomainRaw && explicitNonGroceryDomains.has(v3DomainRaw) && v3DomainRaw) ||
    (canonicalDomainRaw && explicitNonGroceryDomains.has(canonicalDomainRaw) && canonicalDomainRaw) ||
    (offerCatRaw && explicitNonGroceryDomains.has(offerCatRaw) && offerCatRaw) ||
    (v3NonGrocerySpecs?.excluded_from_default_grocery_feed === true ? 'other_non_grocery' : '') ||
    (Array.isArray(offer?.quarantineReasons) && offer.quarantineReasons.includes('NON_GROCERY_OUT_OF_DEFAULT_CONSUMER_SCOPE')
      ? 'other_non_grocery'
      : '') ||
    (nonGroceryTitleRx.test(combinedTitle) ? 'non_grocery' : '')
  const isNonGroceryItem = Boolean(detectedNonGroceryDomain)

  if (isNonGroceryItem) {
    // Non-grocery merchandise (electronics, appliances, clothing, home goods, etc.) is eligible for retail publication;
    // grocery-specific net weight/volume requirements do not apply.
  } else {
    const isPieceUnit =
      attrs.eachSizeUnit === 'pcs' ||
      attrs.eachSizeUnit === 'pc' ||
      attrs.eachSizeUnit === 'piece'
    const hasExplicitPhysicalDimension =
      /\b\d+(?:\.\d+)?\s*(?:x|×|\*)\s*\d+(?:\.\d+)?\s*(?:cm|mm|m|inch|in)\b|\b\d+(?:\.\d+)?\s*(?:cm|mm|inch|ft)\b/i.test(
        `${combinedTitle} ${offer?.sizeOrWeight || ''}`
      )
    const isBeverageOrLiquidInPieces =
      isPieceUnit &&
      /(?:\b(?:coca[\s-]?cola|cola|pepsi|soda|juice|nectar|milk|water(?!\s*colou?rs?)|oil|shampoo|detergent|bleach|drink|beverage)\b|كوكا\s*كولا|كوكاكولا|بيبسي|عصير|حليب|لبن|مياه|زيت|شامبو)/i.test(
        `${combinedTitle} ${attrs.brandNameEn || ''} ${attrs.brandNameAr || ''}`
      )
    const isUnderspecifiedSinglePieceCount =
      isPieceUnit &&
      attrs.eachSizeValue !== null &&
      attrs.eachSizeValue !== undefined &&
      attrs.eachSizeValue <= 1 &&
      !hasExplicitPhysicalDimension

    if (
      (attrs.eachSizeValue === null || attrs.eachSizeValue === undefined || !attrs.eachSizeUnit) &&
      attrs.saleUnitType !== 'kg'
    ) {
      codes.push('MISSING_UNIT_SIZE')
      reasons.push('Net unit size/weight is missing and required for reliable catalog SKU matching.')
    } else if ((isBeverageOrLiquidInPieces || isUnderspecifiedSinglePieceCount) && !isResolvedAssortment) {
      codes.push('MISSING_UNIT_SIZE')
      reasons.push(
        'Unit count expressed in pieces ("1 pcs" / unmeasured beverage pieces) does not establish individual physical volume or net weight.'
      )
    }
  }

  // 6. Variant / recipe ambiguity ONLY when prepared/seasoned/marinated/flavored requires distinction
  if (PREPARED_MARINADE_REGEX.test(combinedTitle)) {
    const hasRecipeModifier =
      Boolean(attrs.variantOrFlavor && attrs.variantOrFlavor.trim().length > 1) ||
      DISTINGUISHING_RECIPE_MODIFIER_REGEX.test(combinedTitle)

    if (!hasRecipeModifier) {
      codes.push('AMBIGUOUS_UNSPECIFIED_MARINADE_OR_FLAVOR')
      reasons.push(
        'Prepared/marinated/flavored product lacks distinguishing recipe or flavor specification needed to separate manufacturer SKUs.'
      )
    }
  }

  // Diagnostic note if known generic multi-SKU title exists without assortment metadata (Section 5.5)
  if (!resolvedEvidence && !assortmentStatus && !isAssortment && codes.length === 0) {
    const promoLim = offer?.customer_limit ?? null
    if (promoLim && promoLim >= 5 && /nuggets|assort/i.test(combinedTitle)) {
      evidenceGapDetected = true
    }
  }

  return {
    isSufficient: codes.length === 0,
    isAssortment,
    evidenceGapDetected,
    codes,
    reasons
  }
}
