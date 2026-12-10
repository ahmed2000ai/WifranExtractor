import type { LeafletMetadataScope } from '../types/batchExtraction'
import { detectItemDomainFromTitle, expandSharedTrailingUnitLists } from './priceAndUnitNormalizer'
import { validateOfferQuantityConsistency } from './quantityConsistency'
import {
  assessOfferQuantitySemanticsConflict,
  detectUnsplitMultiPriceCompoundOffer,
  isFragmentedOrInvalidTitle,
  isValidCalendarDateIso
} from './nonCatalogPublicationPolicy'
import { parseAdditiveBonusExpression } from './unitEquivalence'
import { applyAuthoritativeOfferNormalization } from './sharedOfferNormalization'

export interface NormalizedUnitMeasurement {
  rawText: string
  count: number
  value: number
  totalValue: number
  unit: 'g' | 'ml'
}

export interface OfferRevalidationResult {
  isValid: boolean
  quarantineReasons: string[]
  conflictCodes: string[]
  blockingErrors: string[]
  warnings: string[]
  v3RetentionMode: string | null
  imageSubjectScope?: 'product_package' | 'representative_assortment' | 'unverified' | null
}

const NON_BYPASSABLE_UNCONFIRMED_CONFLICTS = new Set([
  'TEXT_VS_IMAGE_CONFLICT',
  'PRICE_ROLE_AMBIGUOUS',
  'COMPOUND_TIER_INCOMPLETE',
  'MISSING_OR_INVALID_PROMO_PRICE',
  'UNSPLIT_MULTI_PRICE_COMPOUND_OFFER'
])

export function normalizeArabicDigits(text: string): string {
  const arabicIndic = '٠١٢٣٤٥٦٧٨٩'
  const extendedArabic = '۰۱۲۳۴۵۶۷۸۹'
  let out = ''
  for (const ch of text) {
    const idx1 = arabicIndic.indexOf(ch)
    if (idx1 >= 0) {
      out += String(idx1)
      continue
    }
    const idx2 = extendedArabic.indexOf(ch)
    if (idx2 >= 0) {
      out += String(idx2)
      continue
    }
    out += ch
  }
  return out
    .replace(/(\d)[،,٫](\d)/g, '$1.$2')
    .replace(/[\u00d7\u2715\u2716\u2a2f\u2a09\u274c*]/g, 'x')
}

function toBaseUnitMeasurement(
  numStr: string,
  rawUnit: string,
  rawText: string,
  count = 1
): NormalizedUnitMeasurement | null {
  const val = Number(numStr)
  if (!Number.isFinite(val) || val <= 0) return null
  const safeCount = Number.isFinite(count) && count > 0 ? count : 1
  const u = rawUnit.toLowerCase().trim()
  if (['kg', 'kilogram', 'kilograms', 'كج', 'كجم', 'كيلو', 'كيلوجرام', 'كيلوغرام'].includes(u)) {
    const each = val * 1000
    return { rawText, count: safeCount, value: each, totalValue: each * safeCount, unit: 'g' }
  }
  if (['g', 'gm', 'gms', 'gram', 'grams', 'جم', 'غ', 'جرام', 'غرام'].includes(u)) {
    return { rawText, count: safeCount, value: val, totalValue: val * safeCount, unit: 'g' }
  }
  if (['l', 'lt', 'ltr', 'liter', 'liters', 'litre', 'litres', 'ل', 'لتر', 'ليتر'].includes(u)) {
    const each = val * 1000
    return { rawText, count: safeCount, value: each, totalValue: each * safeCount, unit: 'ml' }
  }
  if (['ml', 'mls', 'milliliter', 'milliliters', 'مل', 'ملل', 'مليلتر'].includes(u)) {
    return { rawText, count: safeCount, value: val, totalValue: val * safeCount, unit: 'ml' }
  }
  return null
}

export function extractUnitMeasurementsFromText(text?: string | null): NormalizedUnitMeasurement[] {
  if (!text) return []
  const norm = expandSharedTrailingUnitLists(text)
  const results: NormalizedUnitMeasurement[] = []
  const rx =
    /(?:(\d+)\s*[x×*]\s*)?(\d+(?:\.\d+)?)\s*(kg|kilograms?|g|gms?|grams?|ml|mls|l|ltr|lt|liters?|litres?|كيلوجرام|كيلوغرام|كجم|كج|كيلو|جرام|غرام|جم|غ|ملل|مليلتر|مل|لتر|ليتر|ل)(?:\s*[x×*]\s*(\d+)(?![a-zA-Z\u0600-\u06FF]))?(?![a-zA-Z\u0600-\u06FF])/gi
  let m: RegExpExecArray | null
  while ((m = rx.exec(norm)) !== null) {
    const count = m[1] ? Number(m[1]) : m[4] ? Number(m[4]) : 1
    const parsed = toBaseUnitMeasurement(m[2], m[3], m[0], count)
    if (parsed) results.push(parsed)
  }
  return results
}

export function detectEnArUnitVolumeConflict(params: {
  titleEn?: string | null
  titleAr?: string | null
  eachSizeValue?: number | null
  eachSizeUnit?: string | null
  totalContentValue?: number | null
  totalContentUnit?: string | null
  innerPackCount?: number | null
  saleUnitType?: string | null
  isExplicitAssorted?: boolean
}): string | null {
  const isExplicitAssorted = Boolean(
    params.isExplicitAssorted ||
    /assorted|متنوع|مشكل/i.test(`${params.titleEn || ''} ${params.titleAr || ''}`)
  )
  const enMeasures = extractUnitMeasurementsFromText(params.titleEn)
  const arMeasures = extractUnitMeasurementsFromText(params.titleAr)

  const formatMeasure = (m: NormalizedUnitMeasurement) =>
    m.count > 1 ? `${m.count} x ${m.value}${m.unit}` : `${m.value}${m.unit}`

  const structured =
    params.eachSizeValue != null &&
    Number(params.eachSizeValue) > 0 &&
    params.eachSizeUnit
      ? toBaseUnitMeasurement(
          String(params.eachSizeValue),
          String(params.eachSizeUnit),
          `${params.eachSizeValue}${params.eachSizeUnit}`
        )
      : null
  const structuredTotal =
    params.totalContentValue != null &&
    Number(params.totalContentValue) > 0 &&
    (params.totalContentUnit || params.eachSizeUnit)
      ? toBaseUnitMeasurement(
          String(params.totalContentValue),
          String(params.totalContentUnit || params.eachSizeUnit),
          `${params.totalContentValue}${params.totalContentUnit || params.eachSizeUnit}`
        )
      : structured && params.innerPackCount && Number(params.innerPackCount) > 1
        ? {
            rawText: `${params.innerPackCount}x${structured.rawText}`,
            count: Number(params.innerPackCount),
            value: structured.value * Number(params.innerPackCount),
            totalValue: structured.value * Number(params.innerPackCount),
            unit: structured.unit
          }
        : null

  const matchesStructuredMeasure = (m: NormalizedUnitMeasurement): boolean => {
    const candidates = [structured, structuredTotal].filter(Boolean) as NormalizedUnitMeasurement[]
    if (candidates.length === 0) return true
    return candidates.some(
      (cand) =>
        cand.unit === m.unit &&
        (Math.abs(m.value - cand.value) / Math.max(m.value, cand.value) <= 0.05 ||
          Math.abs(m.totalValue - cand.value) / Math.max(m.totalValue, cand.value) <= 0.05)
    )
  }

  if (enMeasures.length > 0 && arMeasures.length > 0) {
    // Check point/count mismatches on non-weight tokens like "(1500 Points)" vs "(١٠٥٠ نقطة)"
    const sameDimPairs = enMeasures.flatMap((enM) =>
      arMeasures.filter((arM) => arM.unit === enM.unit).map((arM) => ({ enM, arM }))
    )

    if (sameDimPairs.length > 0) {
      // Multi-value variant lists (e.g. "30/32/36.5g" vs "٣٦,٥/٣٢/٣٠ جرام"): compare unordered sets
      if (enMeasures.length > 1 || arMeasures.length > 1) {
        const sameDimEn = enMeasures.filter((e) => arMeasures.some((a) => a.unit === e.unit))
        const sameDimAr = arMeasures.filter((a) => enMeasures.some((e) => e.unit === a.unit))
        const allEnMatched = sameDimEn.every((e) =>
          sameDimAr.some(
            (a) =>
              a.unit === e.unit &&
              (Math.abs(e.value - a.value) / Math.max(e.value, a.value) <= 0.05 ||
                Math.abs(e.totalValue - a.totalValue) / Math.max(e.totalValue, a.totalValue) <= 0.05)
          )
        )
        const allArMatched = sameDimAr.every((a) =>
          sameDimEn.some(
            (e) =>
              e.unit === a.unit &&
              (Math.abs(e.value - a.value) / Math.max(e.value, a.value) <= 0.05 ||
                Math.abs(e.totalValue - a.totalValue) / Math.max(e.totalValue, a.totalValue) <= 0.05)
          )
        )
        if ((allEnMatched && allArMatched) || (isExplicitAssorted && allEnMatched)) {
          return null
        }
      }

      const hasAgreeingPair = sameDimPairs.some(({ enM, arM }) => {
        const maxEach = Math.max(enM.value, arM.value)
        const maxTotal = Math.max(enM.totalValue, arM.totalValue)
        const matchesEach = maxEach > 0 && Math.abs(enM.value - arM.value) / maxEach <= 0.05
        const matchesTotal = maxTotal > 0 && Math.abs(enM.totalValue - arM.totalValue) / maxTotal <= 0.05
        if (!matchesEach && !matchesTotal) return false
        if (!structured && !structuredTotal) return true
        if (isExplicitAssorted) return true

        const sumMeasures = enMeasures.reduce((acc, m) => acc + (structured && m.unit === structured.unit ? m.value : 0), 0)
        const isSumMatch = Boolean(structured && sumMeasures > 0 && Math.abs(sumMeasures - structured.value) / Math.max(sumMeasures, structured.value) <= 0.05)

        return matchesStructuredMeasure(enM) || isSumMatch
      })
      if (!hasAgreeingPair) {
        if (isExplicitAssorted && sameDimPairs.some(({ enM, arM }) => Math.abs(enM.value - arM.value) / Math.max(enM.value, arM.value) <= 0.05)) {
          return null
        }
        const { enM, arM } = sameDimPairs[0]
        return `EN measurement "${enM.rawText}" (${formatMeasure(enM)}) conflicts with Arabic measurement "${arM.rawText}" (${formatMeasure(arM)}).`
      }
      // If a matching same-dimension pair agrees with EN, AR, and structured size, ignore stray bleed of a different dimension.
      return null
    }

    const en0 = enMeasures[0]
    const ar0 = arMeasures[0]
    const isGramsMlEquiv = (en0.unit === 'g' && ar0.unit === 'ml') || (en0.unit === 'ml' && ar0.unit === 'g')
    const isEquivValue = Math.abs(en0.value - ar0.value) / Math.max(en0.value, ar0.value) <= 0.05
    if (en0.unit !== ar0.unit && !(isGramsMlEquiv && isEquivValue) && !isExplicitAssorted) {
      return `EN measurement "${en0.rawText}" (${formatMeasure(en0)}) conflicts with Arabic measurement "${ar0.rawText}" (${formatMeasure(ar0)}).`
    }
  }

  if (structured && !isExplicitAssorted) {
    const allMeasures = [...enMeasures, ...arMeasures]
    const sameDimMeasures = allMeasures.filter((m) => m.unit === structured.unit)
    const measuresToCheck = sameDimMeasures.length > 0 ? sameDimMeasures : allMeasures
    const sumSameDim = sameDimMeasures.reduce((acc, m) => acc + m.value, 0)
    const isSumMatch = sumSameDim > 0 && Math.abs(sumSameDim - structured.value) / Math.max(sumSameDim, structured.value) <= 0.05

    if (!isSumMatch) {
      for (const m of measuresToCheck) {
        if (m.unit !== structured.unit) {
          return `Title measurement "${m.rawText}" (${formatMeasure(m)}) conflicts with structured size ${structured.rawText} (${structured.value}${structured.unit}).`
        }
        if (!matchesStructuredMeasure(m)) {
          return `Title measurement "${m.rawText}" (${formatMeasure(m)}) conflicts with structured size ${structured.rawText} (${structured.value}${structured.unit}).`
        }
      }
    }
  }

  return null
}

/**
 * Revalidates a draft offer item after operator corrections using deterministic validation checks.
 * Never allows a blocked offer to clear if any deterministic factual, metadata, assortment, unit, or price error remains.
 */
export function normalizeAssortedTitle(title: string, lang: 'en' | 'ar'): string {
  const trimmed = (title || '').trim()
  if (!trimmed) return trimmed
  if (lang === 'en') {
    if (/\s*[-—]\s*assorted$/i.test(trimmed)) return trimmed
    if (/\bassorted\b/i.test(trimmed)) {
      return trimmed.replace(/\s*[-—]\s*assorted/i, '') + ' — Assorted'
    }
    return `${trimmed} — Assorted`
  } else {
    if (/\s*[-—]\s*متنوع$/u.test(trimmed)) return trimmed
    if (/متنوع/u.test(trimmed)) {
      return trimmed.replace(/\s*[-—]\s*متنوع/u, '') + ' — متنوع'
    }
    return `${trimmed} — متنوع`
  }
}

/**
 * Deterministically normalizes offer quantity, size, multipack math, and assortment fields.
 * Preserves operator-modified offers without altering operator choices.
 */
export function normalizeOfferQuantityAndSize<T extends Record<string, any>>(item: T): T {
  if (!item || item.isOperatorModified || item.operatorEdited) {
    return item
  }
  const out: Record<string, any> = { ...item }
  const titleEn = String(out.titleEn || '')
  const titleAr = String(out.titleAr || '')
  const titleCombined = normalizeArabicDigits(`${titleEn} ${titleAr}`)

  // 1. Squared piece count bug:
  // When an offer states a piece count (e.g. 12 PCS or 3 Pc Set or 6s), the extraction
  // occasionally sets inner_pack_count: 12 AND each_size_value: 12, each_size_unit: 'pcs',
  // resulting in 12 x 12 pcs = 144 pcs.
  if (
    typeof out.inner_pack_count === 'number' &&
    out.inner_pack_count > 1 &&
    out.inner_pack_count === out.each_size_value &&
    (out.each_size_unit === 'pcs' || out.each_size_unit === 'piece' || out.each_size_unit === 'حبة')
  ) {
    const hasNxNInTitle = new RegExp(`\\b${out.inner_pack_count}\\s*x\\s*${out.inner_pack_count}\\b`, 'i').test(titleCombined)
    if (!hasNxNInTitle) {
      out.inner_pack_count = 1
      out.total_content_value = out.each_size_value
      out.total_content_unit = out.each_size_unit
      out.sale_unit_type = 'pack'
    }
  }

  // Also catch simple N pcs where total_content_value got squared
  const simplePcsMatch = titleCombined.match(/\b(\d+)\s*(?:pcs|pc\s*set|pieces|حبة|قطع|حبات)\b/i)
  if (
    simplePcsMatch &&
    typeof out.inner_pack_count === 'number' &&
    out.inner_pack_count > 1 &&
    typeof out.each_size_value === 'number' &&
    out.each_size_value > 1 &&
    (out.each_size_unit === 'pcs' || out.each_size_unit === 'piece' || out.each_size_unit === 'حبة')
  ) {
    const titlePcs = Number(simplePcsMatch[1])
    if ((out.inner_pack_count === titlePcs && out.each_size_value === titlePcs) || out.total_content_value === titlePcs * titlePcs) {
      out.inner_pack_count = 1
      out.each_size_value = titlePcs
      out.each_size_unit = 'pcs'
      out.total_content_value = titlePcs
      out.total_content_unit = 'pcs'
      out.sale_unit_type = 'pack'
    }
  }

  // 2. Multi-size assortments: e.g. "50/60ml", "260/300/325gm", "44s/60s/68s/80s"
  // Exclude cookware / tool sets whose sub-item dimensions or piece counts represent components of ONE set.
  const isCookwareOrToolSet =
    /\b(?:cookware\s*set|pot\s*set|pan\s*set|cass?erole\s*set|luggage\s*set|\d+\s*(?:pcs?|pieces?)\s*set)\b|طقم\s*(?:قدور|أواني|أوان|مقالي|سكاكين|حقائب)/i.test(
      titleCombined
    )
  const multiSizeMatch = isCookwareOrToolSet
    ? null
    : titleCombined.match(
        /\b(\d+(?:\.\d+)?(?:\s*[\/\\,]\s*\d+(?:\.\d+)?)+)\s*(ml|l|ltr|g|gm|gms|kg|s|pcs|حبة|مل|جم|غ|كجم)\b/i
      )
  if (multiSizeMatch) {
    const rawMultiStr = multiSizeMatch[0].trim()
    out.assortment_status = 'unsplit_assortment'
    if (!out.sizeOrWeight) {
      out.sizeOrWeight = rawMultiStr
    }
    if (out.titleEn && !/assorted/i.test(out.titleEn)) {
      out.titleEn = normalizeAssortedTitle(out.titleEn, 'en')
    }
    if (out.titleAr && !/متنوع/u.test(out.titleAr)) {
      out.titleAr = normalizeAssortedTitle(out.titleAr, 'ar')
    }
    out.unit_price = null
    out.unit_price_unit = null
    out.informational_inner_unit_price = null
    out.display_unit_price_label_ar = null
    out.display_unit_price_label_en = null
  }

  // 3. Count items (wipes, tea bags, capsules, etc.)
  const countMatch = titleCombined.match(
    /\b(\d+)\s*(?:wipes|wet\s*wipes|tea\s*bags|teabags|bags|capsules|مناديل|أكياس|كبسولات|كبسولة|منديل)\b/i
  )
  if (countMatch && (!out.each_size_value || Number(out.each_size_value) <= 0)) {
    const countVal = Number(countMatch[1])
    if (Number.isFinite(countVal) && countVal > 0) {
      out.inner_pack_count = out.inner_pack_count || 1
      out.each_size_value = countVal
      out.each_size_unit = 'pcs'
      out.total_content_value = (out.inner_pack_count || 1) * countVal
      out.total_content_unit = 'pcs'
      out.sale_unit_type = out.sale_unit_type || 'pack'
      if (!out.sizeOrWeight) {
        out.sizeOrWeight = countMatch[0].trim()
      }
    }
  }

  // 4. Multipack reconciliation (N x Size): e.g. "12x34g", "6x540g", "3x350g", "2x100pcs", "3x30m"
  const nxMatch = titleCombined.match(
    /\b(\d+)\s*x\s*(\d+(?:\.\d+)?)\s*(g|gm|gms|gram|grams|kg|ml|l|ltr|pcs|m|meter|meters|cm|mm|inch|inches|جم|جرام|كجم|مل|لتر|حبة|متر|سم|ملمتر|ملم|بوصة)\b/i
  )
  if (nxMatch && !parseAdditiveBonusExpression(`${titleCombined} ${out.sizeOrWeight || ''}`)) {
    const packCount = Number(nxMatch[1])
    const sizeVal = Number(nxMatch[2])
    const rawUnit = nxMatch[3].toLowerCase()
    let normUnit = rawUnit
    if (['g', 'gm', 'gms', 'gram', 'grams', 'جم', 'جرام'].includes(rawUnit)) normUnit = 'g'
    else if (['kg', 'كجم'].includes(rawUnit)) normUnit = 'kg'
    else if (['ml', 'مل'].includes(rawUnit)) normUnit = 'ml'
    else if (['l', 'ltr', 'لتر'].includes(rawUnit)) normUnit = 'l'
    else if (['pcs', 'حبة'].includes(rawUnit)) normUnit = 'pcs'
    else if (['m', 'meter', 'meters', 'متر'].includes(rawUnit)) normUnit = 'm'
    else if (['cm', 'سم'].includes(rawUnit)) normUnit = 'cm'
    else if (['mm', 'ملم', 'ملمتر'].includes(rawUnit)) normUnit = 'mm'
    else if (['inch', 'inches', 'بوصة'].includes(rawUnit)) normUnit = 'inch'

    if (
      Number.isFinite(packCount) &&
      packCount > 0 &&
      Number.isFinite(sizeVal) &&
      sizeVal > 0 &&
      !(packCount === sizeVal && normUnit === 'pcs')
    ) {
      out.inner_pack_count = packCount
      out.each_size_value = sizeVal
      out.each_size_unit = normUnit
      out.total_content_value = packCount * sizeVal
      out.total_content_unit = normUnit
      if (out.sale_unit_type !== 'box') {
        out.sale_unit_type = 'pack'
      }
      if (Array.isArray(out.conflictCodes)) {
        out.conflictCodes = out.conflictCodes.filter((c: string) => c !== 'PROMO_QTY_VS_MFG_PACK_CONFLICT')
      }
      if (Array.isArray(out.quarantineReasons)) {
        out.quarantineReasons = out.quarantineReasons.filter((c: string) => c !== 'PROMO_QTY_VS_MFG_PACK_CONFLICT')
      }
    }
  }

  // 5. Explicit single size in title if size is missing (missing unit size recovery)
  if ((!out.each_size_value || Number(out.each_size_value) <= 0) && !multiSizeMatch && !countMatch) {
    const singleSizeMatch = titleCombined.match(
      /\b(\d+(?:\.\d+)?)\s*(kg|g|gm|gms|gram|grams|l|ltr|litre|liter|ml|m|meter|meters|cm|mm|inch|inches|كجم|جم|جرام|لتر|مل|متر|سم|ملمتر|ملم|بوصة)\b/i
    )
    if (singleSizeMatch) {
      const val = Number(singleSizeMatch[1])
      const rawUnit = singleSizeMatch[2].toLowerCase()
      let normUnit: string = rawUnit
      if (['g', 'gm', 'gms', 'gram', 'grams', 'جم', 'جرام'].includes(rawUnit)) normUnit = 'g'
      else if (['kg', 'كجم'].includes(rawUnit)) normUnit = 'kg'
      else if (['ml', 'مل'].includes(rawUnit)) normUnit = 'ml'
      else if (['l', 'ltr', 'litre', 'liter', 'لتر'].includes(rawUnit)) normUnit = 'l'
      else if (['m', 'meter', 'meters', 'متر'].includes(rawUnit)) normUnit = 'm'
      else if (['cm', 'سم'].includes(rawUnit)) normUnit = 'cm'
      else if (['mm', 'ملم', 'ملمتر'].includes(rawUnit)) normUnit = 'mm'
      else if (['inch', 'inches', 'بوصة'].includes(rawUnit)) normUnit = 'inch'

      if (Number.isFinite(val) && val > 0) {
        out.each_size_value = val
        out.each_size_unit = normUnit
        out.inner_pack_count = out.inner_pack_count || 1
        out.total_content_value = (out.inner_pack_count || 1) * val
        out.total_content_unit = normUnit
        if (!out.sizeOrWeight) {
          out.sizeOrWeight = `${val}${normUnit}`
        }
      }
    }
  }

  return applyAuthoritativeOfferNormalization(out as T).normalizedOffer
}

export function revalidateOfferItem(params: {
  item: Record<string, any>
  leafletMetadata?: LeafletMetadataScope | null
  confirmConflictResolution?: boolean
}): OfferRevalidationResult {
  const { item, leafletMetadata, confirmConflictResolution = false } = params
  const existingConflicts = Array.isArray(item.conflictCodes) ? item.conflictCodes.map(String) : []
  const nextConflicts: string[] = []
  const quarantineReasons: string[] = []
  const blockingErrors: string[] = []
  const warnings: string[] = []

  const titleEn = String(item.titleEn || '').trim()
  const titleAr = String(item.titleAr || '').trim()
  const brand = String(item.brandEn || item.brand || item.brandAr || '').trim()
  const category = item.category ? String(item.category) : null
  // Wifran MVP: Internal fixed SAR currency; ignore/strip stale currency conflict flags.

  const assortmentStatus = String(item.assortment_status || '').toLowerCase()
  const isExplicitAssorted =
    assortmentStatus === 'unsplit_assortment' ||
    assortmentStatus === 'assorted' ||
    assortmentStatus === 'explicit_assortment' ||
    assortmentStatus === 'visual_multiple_variants' ||
    assortmentStatus === 'multiple_variants' ||
    item.v3RetentionMode === 'unsplit_assortment' ||
    item.v3RetentionMode === 'unsplit_non_catalog_candidate' ||
    item.canonical?.reconciled_v3?.assortment?.status === 'explicit_assortment' ||
    item.canonical?.reconciled_v3?.assortment?.status === 'visual_multiple_variants' ||
    /assorted|متنوع|مشكل/i.test(`${titleEn} ${titleAr}`)

  const domain = detectItemDomainFromTitle(
    titleEn,
    titleAr,
    category,
    {
      commodityTag: item.canonical?.commodity_tag ?? null,
      categoryHint: category
    }
  )

  if (isFragmentedOrInvalidTitle(titleEn, titleAr)) {
    quarantineReasons.push('FRAGMENTED_OR_MISSING_TITLE')
    blockingErrors.push('Product title (English or Arabic) is missing or fragmented.')
  }

  const rawPromoPrice = item.priceAfter !== null && item.priceAfter !== undefined ? item.priceAfter : item.promoPrice
  const promoPrice = rawPromoPrice !== null && rawPromoPrice !== undefined ? Number(rawPromoPrice) : NaN
  if (!Number.isFinite(promoPrice) || promoPrice <= 0) {
    quarantineReasons.push('INVALID_OR_MISSING_OFFER_PRICE')
    blockingErrors.push('Promotional price must be greater than zero.')
  }

  const rawOrigPrice = item.priceBefore !== null && item.priceBefore !== undefined ? item.priceBefore : item.originalPrice
  if (rawOrigPrice !== null && rawOrigPrice !== undefined) {
    const origPrice = Number(rawOrigPrice)
    if (!Number.isFinite(origPrice) || (Number.isFinite(promoPrice) && origPrice < promoPrice)) {
      quarantineReasons.push('ORIGINAL_PRICE_LESS_THAN_OFFER_PRICE')
      blockingErrors.push('Original price must be greater than or equal to promotional price.')
    }
  }

  // Size / weight sufficiency (weighted loose items allowed without fixed unit size;
  // item-priced merchandise, non-grocery goods, and packaged items with established sale unit 'piece' / 'pack' and valid price are size-optional for non-catalog publication)
  const saleUnit = String(item.sale_unit_type || '').toLowerCase()
  const isWeighted =
    saleUnit === 'kg' ||
    saleUnit === 'weighted' ||
    item.price_basis === 'per_kg' ||
    Boolean(item.is_per_weight_pricing) ||
    item.promotion_mechanic === 'weighed_per_kg'
  const domainStr = String(domain || '')
  const isNonGroceryMerchandise =
    domainStr === 'electronics' ||
    domainStr === 'appliance' ||
    domainStr === 'textiles_home' ||
    domainStr === 'other_non_grocery' ||
    category === 'non-grocery' ||
    /\b(?:smart\s*tv|television|microwave|air\s*fryer|vacuum|blender|food\s*processor|kettle(?!\s*(?:cooked|chips?|crisps?))|iron|heater|washing\s*machine|refrigerator|freezer|laptop|tablet|smartphone|luggage|blanket|cookware|pan|pot|pillow|bedsheet|towel)\b/i.test(
      `${titleEn} ${titleAr}`
    )
  const hasEstablishedSaleUnit =
    (saleUnit === 'piece' || saleUnit === 'pack' || saleUnit === '' || isNonGroceryMerchandise) &&
    Number.isFinite(promoPrice) &&
    promoPrice > 0
  const hasSize =
    (typeof item.each_size_value === 'number' && Number.isFinite(item.each_size_value) && item.each_size_value > 0 && Boolean(item.each_size_unit)) ||
    (typeof item.total_content_value === 'number' && Number.isFinite(item.total_content_value) && item.total_content_value > 0 && Boolean(item.total_content_unit)) ||
    isWeighted ||
    (isExplicitAssorted && Boolean(item.sizeOrWeight))
  if (!hasSize) {
    if (hasEstablishedSaleUnit) {
      warnings.push(
        'Net unit size/weight is unspecified; offer is eligible for size-optional non-catalog publication without unit comparison.'
      )
    } else {
      quarantineReasons.push('MISSING_UNIT_SIZE')
      blockingErrors.push('Size value and unit (e.g., 400g, 1.5l, or kg) are required.')
    }
  }

  if (!brand && !isWeighted) {
    // Missing brand alone stays non-blocking and does not emit an actionable warning unless conflicting brand evidence exists
  }

  // EN vs AR weight/volume check
  const unitConflictMsg = detectEnArUnitVolumeConflict({
    titleEn,
    titleAr,
    eachSizeValue: typeof item.each_size_value === 'number' ? item.each_size_value : null,
    eachSizeUnit: item.each_size_unit || null,
    totalContentValue: typeof item.total_content_value === 'number' ? item.total_content_value : null,
    totalContentUnit: item.total_content_unit || null,
    innerPackCount: typeof item.inner_pack_count === 'number' ? item.inner_pack_count : null,
    saleUnitType: item.sale_unit_type || null,
    isExplicitAssorted
  })
  if (unitConflictMsg) {
    nextConflicts.push('EN_AR_WEIGHT_VOLUME_CONFLICT')
    quarantineReasons.push('FACT_OR_PROMO_CONFLICT', 'EN_AR_WEIGHT_VOLUME_CONFLICT')
    blockingErrors.push(unitConflictMsg)
  }

  // Non-weight point/count discrepancy check (e.g. "1500 Points" vs "١٠٥٠ نقطة")
  const normEnPts = normalizeArabicDigits(titleEn).match(/\b(\d+(?:\.\d+)?)\s*(?:points?|pts)\b/i)
  const normArPts = normalizeArabicDigits(titleAr).match(/\b(\d+(?:\.\d+)?)\s*(?:نقطة|نقاط)\b/i)
  if (normEnPts && normArPts && Math.abs(Number(normEnPts[1]) - Number(normArPts[1])) > 0.01) {
    nextConflicts.push('EN_AR_WEIGHT_VOLUME_CONFLICT')
    quarantineReasons.push('FACT_OR_PROMO_CONFLICT', 'EN_AR_WEIGHT_VOLUME_CONFLICT')
    blockingErrors.push(`EN points "${normEnPts[1]}" conflicts with Arabic points "${normArPts[1]}".`)
  }

  // Unsplit multi-price compound offer guard: block offers carrying multiple distinct sub-item prices
  const compoundPriceConflict = detectUnsplitMultiPriceCompoundOffer({ offer: item })
  if (compoundPriceConflict) {
    nextConflicts.push('UNSPLIT_MULTI_PRICE_COMPOUND_OFFER')
    quarantineReasons.push('UNSPLIT_MULTI_PRICE_COMPOUND_OFFER')
    blockingErrors.push(compoundPriceConflict)
  }

  // Quantity / pack count conflict check
  const qtyConflict = assessOfferQuantitySemanticsConflict({
    titleEn,
    titleAr,
    inner_pack_count: item.inner_pack_count ?? null,
    total_content_value: item.total_content_value ?? null,
    total_content_unit: item.total_content_unit ?? null,
    each_size_value: item.each_size_value ?? null,
    each_size_unit: item.each_size_unit ?? null,
    sale_unit_type: item.sale_unit_type ?? null
  })
  if (qtyConflict.hasConflict) {
    const code =
      qtyConflict.conflictKind === 'pack_count_conflict'
        ? 'EN_AR_PACK_COUNT_CONFLICT'
        : qtyConflict.conflictKind === 'unit_or_measure_conflict'
          ? 'EN_AR_WEIGHT_VOLUME_CONFLICT'
          : 'PROMO_QTY_VS_MFG_PACK_CONFLICT'
    if (!nextConflicts.includes(code)) nextConflicts.push(code)
    if (!quarantineReasons.includes('FACT_OR_PROMO_CONFLICT')) quarantineReasons.push('FACT_OR_PROMO_CONFLICT')
    if (!quarantineReasons.includes(code)) quarantineReasons.push(code)
    if (code !== 'EN_AR_WEIGHT_VOLUME_CONFLICT' || !unitConflictMsg) {
      blockingErrors.push(qtyConflict.reason || 'Quantity / pack count conflict remains unresolved.')
    }
  } else if (existingConflicts.includes('PROMO_QTY_VS_MFG_PACK_CONFLICT')) {
    const packCountNum = item.inner_pack_count != null ? Number(item.inner_pack_count) : null
    const combinedText = normalizeArabicDigits(`${titleEn} ${titleAr} ${item.sizeText || ''} ${item.sizeOrWeight || ''} ${item.promoNotes || ''}`)
    const hasMultipackToken =
      /\b\d+\s*x\s*\d+|\d+(?:\.\d+)?\s*(?:ml|l|ltr|litre|liter|g|gm|gms|gram|kg|pcs|مل|لتر|جم|جرام|كجم)?\s*x\s*\d+|\b(?:pack\s+of\s+\d+|multipack|carton)\b|شد|كرتون/i.test(
        combinedText
      )
    const hasConsistentPackSemantics =
      packCountNum == null ||
      packCountNum <= 1 ||
      hasMultipackToken
    if (!hasConsistentPackSemantics && !confirmConflictResolution) {
      nextConflicts.push('PROMO_QTY_VS_MFG_PACK_CONFLICT')
      quarantineReasons.push('FACT_OR_PROMO_CONFLICT', 'PROMO_QTY_VS_MFG_PACK_CONFLICT')
      blockingErrors.push('Original extraction flagged promo vs manufacturer pack quantity conflict; confirm pack count resolution.')
    }
  }

  // Internal quantity consistency check (catches contradictory pack count vs total content)
  const internalQty = validateOfferQuantityConsistency({
    inner_pack_count: item.inner_pack_count ?? null,
    each_size_value: item.each_size_value ?? null,
    each_size_unit: item.each_size_unit ?? null,
    total_content_value: item.total_content_value ?? null,
    total_content_unit: item.total_content_unit ?? null,
    sale_unit_type: item.sale_unit_type ?? null,
    sizeOrWeight: item.sizeOrWeight ?? null,
    quantity_semantics: (item as any).quantity_semantics ?? null,
    assortment_status: item.assortment_status ?? null,
    is_per_weight_pricing: (item as any).is_per_weight_pricing ?? null
  })
  if (!internalQty.isValid) {
    const code = internalQty.code || 'CONTRADICTORY_QUANTITY_FIELDS'
    if (!nextConflicts.includes(code)) nextConflicts.push(code)
    if (!quarantineReasons.includes('FACT_OR_PROMO_CONFLICT')) quarantineReasons.push('FACT_OR_PROMO_CONFLICT')
    if (!quarantineReasons.includes(code)) quarantineReasons.push(code)
    blockingErrors.push(internalQty.reason || 'Contradictory quantity or pack fields.')
  }

  // Incomplete/unsplit assortment notice: never a commercial publication blocker (exact comparison stays disabled elsewhere)
  if (assortmentStatus === 'ambiguous' || assortmentStatus === 'visual_multiple_variants' || assortmentStatus === 'multiple_variants') {
    warnings.push('Assortment offer has unenumerated or multiple variants; exact catalog comparison remains restricted.')
  }

  // Carry over other unconfirmed extraction-time conflicts only if still supported by unedited raw evidence
  const isUntouchedOperatorItem = !(item.isOperatorModified || item.operatorEdited || confirmConflictResolution)
  const cleanTitleHasBothMeasures =
    extractUnitMeasurementsFromText(titleEn).length > 0 && extractUnitMeasurementsFromText(titleAr).length > 0
  const rawSourceEn =
    item.canonical?.reconciled_v3?.source_card?.raw_text?.title_en ??
    item.canonical?.reconciled_v3?.source_card?.raw_text?.product_name_en ??
    null
  const rawSourceAr =
    item.canonical?.reconciled_v3?.source_card?.raw_text?.title_ar ??
    item.canonical?.reconciled_v3?.source_card?.raw_text?.product_name_ar ??
    null
  const rawConflictMsg =
    rawSourceEn && rawSourceAr
      ? detectEnArUnitVolumeConflict({
          titleEn: String(rawSourceEn),
          titleAr: String(rawSourceAr),
          eachSizeValue: typeof item.each_size_value === 'number' ? item.each_size_value : null,
          eachSizeUnit: item.each_size_unit || null,
          totalContentValue: typeof item.total_content_value === 'number' ? item.total_content_value : null,
          totalContentUnit: item.total_content_unit || null,
          innerPackCount: typeof item.inner_pack_count === 'number' ? item.inner_pack_count : null,
          saleUnitType: item.sale_unit_type || null,
          isExplicitAssorted
        })
      : null
  const hasRawConflictEvidence = Boolean(
    rawConflictMsg || (!rawSourceEn && !rawSourceAr && !cleanTitleHasBothMeasures)
  )

  for (const code of existingConflicts) {
    if (
      code === 'EN_AR_WEIGHT_VOLUME_CONFLICT' ||
      code === 'EN_AR_PACK_COUNT_CONFLICT'
    ) {
      if (isUntouchedOperatorItem && !cleanTitleHasBothMeasures && hasRawConflictEvidence) {
        if (!nextConflicts.includes(code)) nextConflicts.push(code)
        if (!quarantineReasons.includes('FACT_OR_PROMO_CONFLICT')) quarantineReasons.push('FACT_OR_PROMO_CONFLICT')
        if (!quarantineReasons.includes(code)) quarantineReasons.push(code)
        blockingErrors.push(
          rawConflictMsg ||
            `Extraction conflict ${code} requires operator inspection and confirmation after verifying package sizes.`
        )
      }
      continue
    }
    if (
      code === 'SINGLE_DAY_OFFER_EXCEPTION' ||
      code === 'CURRENCY_UNVERIFIED_OR_CONFLICT' ||
      code === 'PROMO_QTY_VS_MFG_PACK_CONFLICT' ||
      code === 'INCOMPLETE_VISIBLE_ASSORTMENT' ||
      (isExplicitAssorted &&
        (code === 'MULTIPLE_PRODUCT_VARIANTS_DETECTED' ||
          code === 'WEIGHT_RANGE_UNPAIRED'))
    ) {
      continue
    }
    if (NON_BYPASSABLE_UNCONFIRMED_CONFLICTS.has(code) && !confirmConflictResolution) {
      if (!nextConflicts.includes(code)) nextConflicts.push(code)
      if (!quarantineReasons.includes(code)) quarantineReasons.push(code)
      blockingErrors.push(`Extraction conflict ${code} requires operator inspection and confirmation after correcting fields.`)
    }
  }

  if (existingConflicts.includes('SINGLE_DAY_OFFER_EXCEPTION') && !nextConflicts.includes('SINGLE_DAY_OFFER_EXCEPTION')) {
    nextConflicts.push('SINGLE_DAY_OFFER_EXCEPTION')
  }

  // Check metadata date validity on leaflet if present
  const startDate = leafletMetadata?.offerStartDate || null
  const endDate = leafletMetadata?.offerEndDate || null
  if (startDate && endDate && isValidCalendarDateIso(startDate) && isValidCalendarDateIso(endDate) && startDate > endDate) {
    quarantineReasons.push('INVALID_OFFER_DATE_RANGE')
    blockingErrors.push(`Leaflet validity start date (${startDate}) exceeds end date (${endDate}).`)
  }

  const dedupConflicts = Array.from(new Set(nextConflicts))
  const dedupQuarantines = Array.from(new Set(quarantineReasons))
  const dedupBlocking = Array.from(new Set(blockingErrors))

  const NON_BLOCKING_ASSORTMENT_CODES = new Set([
    'SINGLE_DAY_OFFER_EXCEPTION',
    'MULTIPLE_PRODUCT_VARIANTS_DETECTED',
    'INCOMPLETE_VISIBLE_ASSORTMENT',
    'WEIGHT_RANGE_UNPAIRED'
  ])

  // Grocery-only commercial unit pricing policy + mixed-size assortment suppression
  if (domainStr !== 'grocery') {
    item.unit_price = null
    item.unit_price_unit = null
    item.informational_inner_unit_price = null
    item.display_unit_price_label_ar = null
    item.display_unit_price_label_en = null
  } else if (isExplicitAssorted) {
    const combinedSizes = normalizeArabicDigits(`${titleEn} ${titleAr} ${item.sizeOrWeight || ''}`)
    const hasMultipleSizes =
      /\d+(?:\.\d+)?\s*(?:ml|l|ltr|g|gm|gms|kg)?\s*[\/\\,]\s*\d+(?:\.\d+)?(?:\s*[\/\\,]\s*\d+(?:\.\d+)?)*\s*(?:ml|l|ltr|g|gm|gms|kg)/i.test(
        combinedSizes
      )
    if (hasMultipleSizes) {
      item.unit_price = null
      item.unit_price_unit = null
      item.informational_inner_unit_price = null
      item.display_unit_price_label_ar = null
      item.display_unit_price_label_en = null
    }
  }

  const activeQuarantines = dedupQuarantines.filter((c) => !NON_BLOCKING_ASSORTMENT_CODES.has(c))
  const activeBlocking = dedupBlocking.filter(
    (msg) => !/assortment variants|single-SKU|INCOMPLETE_VISIBLE_ASSORTMENT/i.test(msg)
  )

  const hasHardConflicts =
    activeQuarantines.length > 0 ||
    dedupConflicts.some((c) => !NON_BLOCKING_ASSORTMENT_CODES.has(c))
  const isValid = !hasHardConflicts && activeBlocking.length === 0

  const nextRetentionMode = isValid
    ? isExplicitAssorted
      ? 'unsplit_assortment'
      : item.v3RetentionMode === 'quarantined_do_not_publish'
        ? 'operator_resolved_single_sku'
        : item.v3RetentionMode ?? null
    : 'quarantined_do_not_publish'

  const finalConflicts = dedupConflicts.filter((c) => !NON_BLOCKING_ASSORTMENT_CODES.has(c))

  return {
    isValid,
    quarantineReasons: isValid ? [] : activeQuarantines,
    conflictCodes: finalConflicts,
    blockingErrors: isValid ? [] : activeBlocking,
    warnings: Array.from(new Set(warnings)),
    v3RetentionMode: nextRetentionMode,
    imageSubjectScope: isExplicitAssorted
      ? 'representative_assortment'
      : isValid && item.productThumbLocalPath && item.imageSubjectScope === 'unverified'
        ? 'product_package'
        : item.imageSubjectScope ?? null
  }
}
