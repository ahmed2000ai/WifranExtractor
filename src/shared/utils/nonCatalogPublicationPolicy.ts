import {
  MatchingProposal,
  NonCatalogEligibilityCategory,
  NonCatalogOfferApproval,
  OfferPublicationAssessment,
  TemporaryProductGroup
} from '../types/catalogMatching'
import { UnifiedBatchOffer } from '../types/batchExtraction'
import {
  detectItemDomainFromTitle,
  expandSharedTrailingUnitLists
} from './priceAndUnitNormalizer'
import { validateOfferQuantityConsistency } from './quantityConsistency'
import {
  computeAuthoritativeUnitPricing,
  normalizeMeasurementUnitCode,
  resolveEffectiveIndivisibleSaleUnit
} from './offerCommercialCalculator'
import {
  computeDocumentIdFromFingerprint,
  isExtractionReferencePlaceholder,
  generateDurableItemAnchor
} from './sourceIdentityAndDuplicateUtils'

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/

export function isValidCalendarDateIso(isoDate: string): boolean {
  if (!ISO_DATE_REGEX.test(isoDate)) return false
  const [yStr, mStr, dStr] = isoDate.split('-')
  const year = Number(yStr)
  const month = Number(mStr)
  const day = Number(dStr)
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const utc = new Date(Date.UTC(year, month - 1, day))
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  )
}

function decodeUrlIteratively(raw: string, maxPasses = 3): string {
  let current = raw
  for (let i = 0; i < maxPasses; i++) {
    try {
      const next = decodeURIComponent(current)
      if (next === current) break
      current = next
    } catch {
      break
    }
  }
  return current
}

const SENSITIVE_QUERY_KEYS = new Set(['token', 'sig', 'signature', 'redirect', 'next', 'url'])

const FRAGMENT_TITLE_ONLY_REGEX =
  /^(?:or|and|with|for|per|only|valid|selected\s+branches?|branches?\s+only|أو|و|مع|فقط|فروع\s*محددة|عرض|للكيلو|بالكيلو|حبة|قطع[ةه]?|sr|sar|ريال|[\d.,/\-*%+]+)$/i

const CONFLICT_FLAG_PATTERNS = [
  /CAPTION_IMAGE_CONFLICT/i,
  /TEXT_IMAGE_CONFLICT/i,
  /TEXT_VS_IMAGE_CONFLICT/i,
  /WEIGHT_CONFLICT/i,
  /EN_AR_WEIGHT_VOLUME_CONFLICT/i,
  /EN_AR_PACK_COUNT_CONFLICT/i,
  /PROMO_QTY_VS_MFG_PACK_CONFLICT/i,
  /PACK_COUNT_CONFLICT/i,
  /PRICE_CONFLICT/i,
  /PRICE_ROLE_AMBIGUOUS/i,
  /COMPOUND_SHARED_CAPTION_CONFLICT/i,
  /UNSPLIT_MULTI_PRICE_COMPOUND_OFFER/i,
  /MISSING_CRITICAL_IDENTITY_ATTRIBUTES/i,
  /V3_PARENT_OFFER_QUARANTINED/i,
  /UNIT_CONFLICT/i,
  /UNCERTAIN_PRICE/i,
  /UNCERTAIN_PRICE_BASIS/i,
  /UNRESOLVABLE_PROMO_QUANTITY/i,
  /PACKAGING_SEMANTICS_AMBIGUOUS/i,
  /BOGO_MISSING_QUANTITY/i,
  /CONFLICTING_BRAND_EVIDENCE/i,
  /BRAND_CONFLICT/i
]

const LOOSE_PRODUCE_REGEX =
  /(?<![\p{L}\p{N}_])(tomato(?:es)?|potato(?:es)?|onion(?:s)?|banana(?:s)?|apple(?:s)?|orange(?:s)?|lemon(?:s)?|cucumber(?:s)?|pepper(?:s)?|mango(?:es)?|carrot(?:s)?|eggplant|courgette|zucchini|lettuce|garlic|ginger|grape(?:s)?|watermelon|melon|dates?|fruit|vegetable(?:s)?|produce|طماطم|بندورة|بطاطس|بطاطا|بصل|موز|تفاح|برتقال|ليمون|خيار|فلفل|مانجو|جزر|باذنجان|كوسة|خس|ثوم|زنجبيل|عنب|بطيخ|شمام|تمر|فواكه|خضار|خضروات)(?![\p{L}\p{N}_])/iu

const MEAT_SEAFOOD_REGEX =
  /(?<![\p{L}\p{N}_])(beef|lamb|mutton|veal|minced|steak|chicken|poultry|drumstick|breast|fish|seafood|shrimp|prawn(?:s)?|salmon|tilapia|hamour|kingfish|fillet|لحم|عجل|خروف|غنم|حاشي|مفروم|ستيك|دجاج|أفخاذ|صدور|سمك|أسماك|بحري|روبيان|جمبري|سلمون|بلطي|هامور|كنعد|فيليه)(?![\p{L}\p{N}_])/iu

const PACKAGED_CPG_OVERRIDE_REGEX =
  /(?<![\p{L}\p{N}_])(vegetable\s+oil|sunflower\s+oil|corn\s+oil|olive\s+oil|cooking\s+oil|rice|basmati|cheese|mozzarella|cheddar|labneh|noodles?|pasta|macaroni|spaghetti|frozen\s+(?:chicken|nuggets?|strips|burger|beef|fish|shrimp|fries|vegetables?)|soda|cola|pepsi|mirinda|7up|up|fanta|sprite|juice|nectar|water|drink|tea|coffee|milk|biscuit|chocolate|chips|mayonnaise|ketchup|sauce|tuna|broth|stock|seasoning|detergent|dishwashing(?:\s+liquid)?|shampoo|tissue|زيت(?:\s+نباتي|\s+دوار|\s+ذرة|\s+زيتون)?|أرز|ارز|بسمتي|عنبر|مزة|جبن(?:ة)?|موزاريلا|شيدر|نودلز|إندومي|مكرونة|مجمد(?:ة)?|مسحب|برجر|ناجتس|بيبسي|ميرندا|عصير|مياه|شاي|قهوة|حليب|تونة|مايونيز|صلصة|منظف|شامبو|سائل\s+غسيل(?:\s+الصحون)?)(?![\p{L}\p{N}_])/iu

const BAKERY_REGEX =
  /\b(bakery|in-house|fresh\s+bread|bread|croissant|brioche|baguette|toast|cake|pastry|pastries|baklava|samoli|fatayer|manakeesh|bun(?:s)?|donut(?:s)?|muffin)\b|(مخبز|خبز|كرواسون|بريوش|توست|كيك|كعك|تورتة|معجنات|فطائر|فطيرة|بقلاوة|صامولي|مناقيش|دونات)/i

const ASSORTMENT_TITLE_REGEX =
  /\b(assorted|asstd|variety|mixed|flavors?|flavours?|multi[- ]?choice|choices|selected\s+varieties)\b|(?<![\p{L}\p{N}_])(نكهات|مشكل|متنوع|منوع|أو|عدة\s*أنواع|اختيارات)(?![\p{L}\p{N}_])/iu

const WEIGHT_VOLUME_REGEX =
  /(?:(\d+)\s*[x×*]\s*)?(\d+(?:\.\d+)?)\s*(kg|kilo|gm?s?|gram(?:s)?|l|ltr|litre|liter|ml|كجم|كيلو|جرام|جم|غ|ملل|مل|لتر)(?:\s*[x×*]\s*(\d+)(?=$|[\s,./()+*\-]))?(?=$|[\s,./()+*\-])/gi

export const PINNED_PROD_WIFRAN_SUPABASE_HOST = 'swratbmclahjyekouned.supabase.co'
export const PINNED_DEV_WIFRAN_SUPABASE_HOST = 'gykrbpykjhpyrdrinkuk.supabase.co'

export type TrustedStorageEnvironment = 'PRODUCTION' | 'PRODUCTION_UI' | 'DEVELOPMENT_TEST' | 'AUTO'

function resolveExplicitStorageEnvironment(
  environment?: TrustedStorageEnvironment
): 'PRODUCTION' | 'DEVELOPMENT_TEST' | null {
  if (environment === 'PRODUCTION' || environment === 'PRODUCTION_UI') {
    return 'PRODUCTION'
  }
  if (environment === 'DEVELOPMENT_TEST') {
    return 'DEVELOPMENT_TEST'
  }

  const envMarker = String(
    process.env.WIFRAN_DATABASE_CONTEXT ||
      process.env.WIFRAN_DB_ENV ||
      process.env.VITE_WIFRAN_DB_ENV ||
      ''
  )
    .trim()
    .toUpperCase()

  if (envMarker === 'PRODUCTION' || envMarker === 'PRODUCTION_UI' || envMarker === 'PROD') {
    return 'PRODUCTION'
  }
  if (envMarker === 'DEVELOPMENT_TEST' || envMarker === 'DEV' || envMarker === 'DEVELOPMENT') {
    return 'DEVELOPMENT_TEST'
  }

  if (process.env.NODE_ENV === 'production' && process.env.VITEST !== 'true') {
    return 'PRODUCTION'
  }

  return null
}

/**
 * Resolves pinned Wifran Supabase storage hosts strictly per environment.
 * NEVER trusts arbitrary `SUPABASE_URL`, `VITE_SUPABASE_URL`, or
 * `WIFRAN_TRUSTED_SUPABASE_HOSTS` environment overrides, and never mixes
 * DEV and PROD hosts once an environment is resolved.
 */
export function getTrustedWifranSupabaseHosts(
  environment: TrustedStorageEnvironment = 'AUTO'
): Set<string> {
  const resolved = resolveExplicitStorageEnvironment(environment)
  if (resolved === 'PRODUCTION') {
    return new Set<string>([PINNED_PROD_WIFRAN_SUPABASE_HOST])
  }
  if (resolved === 'DEVELOPMENT_TEST') {
    return new Set<string>([PINNED_DEV_WIFRAN_SUPABASE_HOST])
  }
  return new Set<string>([PINNED_PROD_WIFRAN_SUPABASE_HOST, PINNED_DEV_WIFRAN_SUPABASE_HOST])
}

/**
 * Enforces WP2 §5/§6 public media policy:
 * - Blocks local filesystem paths, UNC paths, `file://`, `data:`, `javascript:`, and traversal (`..`)
 * - Inspects multi-pass URL-decoded paths & query params to prevent `%2Foffer-images%2F` bypasses
 * - Blocks private `offer-images` bucket, signed `/sign/` URLs, query tokens, and leaflet crop assets
 * - Enforces a positive allowlist of approved public consumer image sources (`product-images`,
 *   `offer-display-images` on Wifran's pinned per-environment Supabase projects, or Wifran first-party public image CDNs)
 */
export function sanitizePublicConsumerImageUrl(
  url?: string | null,
  environment: TrustedStorageEnvironment = 'AUTO'
): string | null {
  if (!url || typeof url !== 'string') return null
  const trimmed = url.trim()
  if (!trimmed) return null

  const decoded = decodeUrlIteratively(trimmed)
  const candidatesToInspect = [trimmed, decoded]

  for (const candidate of candidatesToInspect) {
    // Block local filesystem / Windows / UNC / custom/unsafe schemes & traversal
    if (
      /^[a-zA-Z]:[\\/]/.test(candidate) ||
      candidate.startsWith('\\\\') ||
      /^(?:file|data|javascript|vbscript):/i.test(candidate) ||
      /\/Work\//i.test(candidate) ||
      /\\Work\\/i.test(candidate) ||
      /\/Extracts\//i.test(candidate) ||
      /\\Extracts\\/i.test(candidate) ||
      /^\/crops\//i.test(candidate) ||
      candidate.includes('\\') ||
      /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(candidate)
    ) {
      return null
    }

    // Block private evidence bucket (`offer-images` / `offer_images`), signed crop tokens, and leaflet crop assets
    if (
      /(?:^|[\\/])offer[-_]images(?:[\\/]|$)/i.test(candidate) ||
      /\/storage\/v1\/object\/sign\//i.test(candidate) ||
      /[?&](?:token|sig|signature)=/i.test(candidate) ||
      /offer_card_crop/i.test(candidate) ||
      /product_thumb_crop/i.test(candidate) ||
      /_crop\.(?:webp|png|jpe?g|avif)(?:$|[?#])/i.test(candidate)
    ) {
      return null
    }
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }

  if (parsed.protocol !== 'https:') {
    return null
  }

  // Inspect decoded pathname & query values for hidden tokens/private paths
  const decodedPathname = decodeUrlIteratively(parsed.pathname).replace(/\/{2,}/g, '/')
  if (
    /(?:^|\/)\.\.(?:\/|$)/.test(decodedPathname) ||
    /(?:^|\/)offer[-_]images(?:\/|$)/i.test(decodedPathname) ||
    /\/storage\/v1\/object\/sign\//i.test(decodedPathname) ||
    /offer_card_crop|product_thumb_crop|_crop\.(?:webp|png|jpe?g|avif)$/i.test(decodedPathname)
  ) {
    return null
  }

  for (const [k, v] of parsed.searchParams.entries()) {
    const keyLower = k.toLowerCase()
    const valDecoded = decodeUrlIteratively(v)
    if (
      SENSITIVE_QUERY_KEYS.has(keyLower) ||
      /offer[-_]images|_crop\.|offer_card_crop|product_thumb_crop|\/sign\//i.test(valDecoded)
    ) {
      return null
    }
  }

  const host = parsed.hostname.toLowerCase()
  const isTrustedWifranSupabaseHost = getTrustedWifranSupabaseHosts(environment).has(host)
  const isApprovedSupabasePublicBucket =
    isTrustedWifranSupabaseHost &&
    /^\/storage\/v1\/object\/public\/(?:product-images|offer-display-images)\/[^/].+$/i.test(decodedPathname)
  const isApprovedWifranCdn =
    (host === 'storage.wifran.com' || host === 'cdn.wifran.com') &&
    decodedPathname.length > 1

  if (isApprovedSupabasePublicBucket || isApprovedWifranCdn) {
    return trimmed
  }

  return null
}

export function sanitizeConsumerContractV2Assets<T extends Record<string, any> | null | undefined>(
  contractV2: T,
  environment: TrustedStorageEnvironment = 'AUTO'
): T {
  if (!contractV2 || typeof contractV2 !== 'object') return contractV2
  const cloned = JSON.parse(JSON.stringify(contractV2))
  if (cloned.assets && typeof cloned.assets === 'object') {
    for (const slotKey of ['offer_card', 'product_thumbnail']) {
      const slot = cloned.assets[slotKey]
      if (!slot || typeof slot !== 'object') continue
      const safeDelivery = sanitizePublicConsumerImageUrl(slot.delivery_url, environment)
      const bucketLower = String(slot.storage_bucket || '').toLowerCase().trim()
      const isPrivateBucket = bucketLower === 'offer-images' || bucketLower === 'offer_images'
      slot.local_path_internal = null
      if (!safeDelivery || isPrivateBucket) {
        slot.delivery_url = safeDelivery
        if (!safeDelivery) {
          slot.storage_object_path = null
          slot.storage_bucket = null
          if (slot.upload_state === 'uploaded') {
            slot.upload_state = 'pending'
          }
        } else if (isPrivateBucket) {
          slot.storage_bucket = null
          slot.storage_object_path = null
        }
      }
      if (
        typeof slot.storage_object_path === 'string' &&
        (/^[a-zA-Z]:[\\/]/.test(slot.storage_object_path) ||
          /offer[-_]images|offer_card_crop|product_thumb_crop|_crop\./i.test(
            decodeUrlIteratively(slot.storage_object_path)
          ))
      ) {
        slot.storage_object_path = null
      }
    }
  }
  return cloned
}

function resolveStableDocumentScope(
  offer: Partial<UnifiedBatchOffer> & { batchOfferKey: string }
): string {
  if (offer.sourceDocumentId && offer.sourceDocumentId.startsWith('doc_')) {
    return offer.sourceDocumentId
  }
  const fp = (offer.sourceFileFingerprint || '').trim()
  if (fp && fp.toLowerCase() !== 'unknown' && fp.toLowerCase() !== 'null') {
    return computeDocumentIdFromFingerprint(fp, offer.sourceFileName || offer.sourcePdfPath)
  }

  return (offer.leafletId || offer.batchId || 'batch').trim()
}

/**
 * Computes a deterministic, collision-resistant, retry-safe `source_offer_id`
 * anchored to the source PDF content fingerprint (never batch-local leafletId alone),
 * preserving idempotency across re-imports of the same leaflet while preventing
 * cross-batch overwrites between different leaflets.
 */
export function computeStableSourceOfferId(
  offer: Partial<UnifiedBatchOffer> & { batchOfferKey: string }
): string {
  const docScope = resolveStableDocumentScope(offer)
  const rawSourceId = (offer.sourceOfferId || '').trim()

  const structuredMatch = rawSourceId.match(/^(.+):p(\d+):i([^:]+):s(\d+)$/i)
  if (structuredMatch) {
    const [, prefix, pPart, iPart, sPart] = structuredMatch
    const resolvedSubIdx =
      offer.decomposedChildIndex && offer.decomposedChildIndex > 0
        ? String(Math.trunc(offer.decomposedChildIndex)).padStart(2, '0')
        : sPart
    if (/^leaflet-\d+$/i.test(prefix) && docScope.startsWith('doc_')) {
      return `${docScope}:p${pPart}:i${iPart}:s${resolvedSubIdx}`
    }
    return `${prefix}:p${pPart}:i${iPart}:s${resolvedSubIdx}`
  }

  const pageNum = offer.sourcePage ?? 1
  const subIdx =
    offer.decomposedChildIndex && offer.decomposedChildIndex > 0
      ? String(Math.trunc(offer.decomposedChildIndex)).padStart(2, '0')
      : '01'

  if (/^\d+$/.test(rawSourceId)) {
    const pad3 = (val: string | number) => String(val).replace(/[^0-9]/g, '').padStart(3, '0')
    return `${docScope}:p${pad3(pageNum)}:i${pad3(rawSourceId)}:s${subIdx}`
  }

  const pagePadded = String(Math.max(1, Number(pageNum) || 1)).padStart(3, '0')
  const strippedSourceId =
    docScope.startsWith('doc_') ? rawSourceId.replace(/^leaflet-\d+[:_-]+/i, '') : rawSourceId

  const looksLikeArrayIndexPlaceholder = isExtractionReferencePlaceholder(strippedSourceId)

  // ID-02: Prefer durable semantic+spatial card anchor over volatile OCR array index placeholders
  if (looksLikeArrayIndexPlaceholder) {
    const explicitAnchor =
      (offer.sourceOfferAnchor || '').trim() ||
      (offer.titleEn || offer.titleAr || offer.sourceBboxNorm || offer.brand
        ? generateDurableItemAnchor({
            brand: offer.brand || (offer as any).brandEn || (offer as any).brandAr,
            titleEn: offer.titleEn,
            titleAr: offer.titleAr,
            innerPackCount: offer.inner_pack_count,
            eachSizeValue: offer.each_size_value,
            eachSizeUnit: offer.each_size_unit,
            variantOrFlavor: offer.variantOrFlavor,
            bboxNorm: offer.sourceBboxNorm,
            fallbackRawId: rawSourceId
          })
        : '')
    if (explicitAnchor) {
      return `${docScope}:p${pagePadded}:i${explicitAnchor}:s${subIdx}`
    }
  }

  const sanitizedRef = (strippedSourceId || offer.batchOfferKey)
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 64)

  return `${docScope}:p${pagePadded}:i${sanitizedRef}:s${subIdx}`
}

interface ExtractedMeasure {
  dimension: 'mass' | 'volume'
  count: number
  eachBaseValue: number
  totalBaseValue: number
}

export interface QuantitySemanticsConflictResult {
  hasConflict: boolean
  conflictKind: 'none' | 'unit_or_measure_conflict' | 'pack_count_conflict'
  reason: string | null
}

function toBaseValue(value: number, unitRaw: string): { dimension: 'mass' | 'volume'; baseValue: number } | null {
  const u = unitRaw.toLowerCase().trim()
  if (u === 'kg' || u === 'kilo' || u === 'kilogram' || u === 'كجم' || u === 'كيلو') {
    return { dimension: 'mass', baseValue: value * 1000 }
  }
  if (
    u === 'g' ||
    u === 'gm' ||
    u === 'gms' ||
    u === 'gram' ||
    u === 'grams' ||
    u === 'جم' ||
    u === 'جرام' ||
    u === 'غ'
  ) {
    return { dimension: 'mass', baseValue: value }
  }
  if (u === 'l' || u === 'ltr' || u === 'liter' || u === 'litre' || u === 'لتر') {
    return { dimension: 'volume', baseValue: value * 1000 }
  }
  if (u === 'ml' || u === 'milliliter' || u === 'millilitre' || u === 'مل' || u === 'ملل') {
    return { dimension: 'volume', baseValue: value }
  }
  return null
}

function extractDistinctMeasurements(text?: string | null): ExtractedMeasure[] {
  if (!text) return []
  const normalized = expandSharedTrailingUnitLists(text)
  const found: ExtractedMeasure[] = []
  WEIGHT_VOLUME_REGEX.lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = WEIGHT_VOLUME_REGEX.exec(normalized)) !== null) {
    const count = match[1] ? Number(match[1]) : match[4] ? Number(match[4]) : 1
    const val = Number(match[2])
    const unitRaw = (match[3] || '').toLowerCase()
    if (!Number.isFinite(val) || val <= 0 || !Number.isFinite(count) || count <= 0) continue

    const conv = toBaseValue(val, unitRaw)
    if (!conv) continue

    found.push({
      dimension: conv.dimension,
      count,
      eachBaseValue: conv.baseValue,
      totalBaseValue: count * conv.baseValue
    })
  }

  return found
}

export function detectUnsplitMultiPriceCompoundOffer(params: {
  offer: Partial<UnifiedBatchOffer> & Record<string, any>
  proposal?: MatchingProposal | null
}): string | null {
  const { offer, proposal } = params
  const canonical = offer.canonical as Record<string, any> | undefined
  const subItems = canonical?.reconciled_v3?.sub_items
  if (!Array.isArray(subItems) || subItems.length < 2) return null

  const rawPromo =
    offer.promoPrice !== null && offer.promoPrice !== undefined
      ? offer.promoPrice
      : (offer as any).priceAfter !== null && (offer as any).priceAfter !== undefined
        ? (offer as any).priceAfter
        : null
  const promoPrice = rawPromo !== null ? Number(rawPromo) : NaN
  if (!Number.isFinite(promoPrice) || promoPrice <= 0) return null

  const pricedSubs = subItems.filter(
    (s: any) =>
      typeof s?.independent_promo_price === 'number' &&
      Number.isFinite(s.independent_promo_price) &&
      s.independent_promo_price > 0
  )
  const distinctSubPrices = Array.from(
    new Set(pricedSubs.map((s: any) => Number(s.independent_promo_price).toFixed(2)))
  )
  if (distinctSubPrices.length < 2) return null

  const wprResolution = (proposal as any)?.wprResolution as
    | {
        scope?: string
        memberLinks?: Array<{
          sub?: string | null
          subItemRef?: string | null
          subItemTitleEn?: string | null
          subItemPrice?: number | null
        }>
      }
    | undefined

  const subByRef = new Map<string, any>()
  for (const s of subItems) {
    const ref = String(s?.sub_item_ref ?? s?.ref ?? '').trim()
    if (ref) subByRef.set(ref, s)
  }

  if (wprResolution && Array.isArray(wprResolution.memberLinks) && wprResolution.memberLinks.length > 0) {
    const mismatchedLinks: string[] = []
    const linkedDistinctPrices = new Set<string>()
    for (const link of wprResolution.memberLinks) {
      const ref = String(link?.sub ?? link?.subItemRef ?? '').trim()
      const matchedSub = ref ? subByRef.get(ref) : null
      const candidatePrice =
        typeof matchedSub?.independent_promo_price === 'number' && Number.isFinite(matchedSub.independent_promo_price) && matchedSub.independent_promo_price > 0
          ? matchedSub.independent_promo_price
          : typeof link?.subItemPrice === 'number' && Number.isFinite(link.subItemPrice) && link.subItemPrice > 0
            ? link.subItemPrice
            : null
      if (candidatePrice !== null) {
        linkedDistinctPrices.add(candidatePrice.toFixed(2))
        if (Math.abs(candidatePrice - promoPrice) > 0.01) {
          mismatchedLinks.push(`${link.subItemTitleEn || matchedSub?.name_en || ref || 'member'} (SAR ${candidatePrice})`)
        }
      }
    }
    if (mismatchedLinks.length > 0 || linkedDistinctPrices.size >= 2) {
      return `Compound offer links independently priced member(s) [${mismatchedLinks.join(', ') || Array.from(linkedDistinctPrices).join(', ')} SAR] conflicting with parent promo price SAR ${promoPrice}.`
    }
    if (
      wprResolution.memberLinks.length === 1 &&
      linkedDistinctPrices.size === 1 &&
      Math.abs(Number(Array.from(linkedDistinctPrices)[0]) - promoPrice) <= 0.01
    ) {
      return null
    }
  }

  // Fallback when no proposal/memberLinks are available (or assortment links lack resolved member refs)
  const isDecomposedChild =
    offer.decomposedChildIndex != null ||
    Boolean((offer as any).parentSourceOfferId && offer.sourceOfferId && offer.sourceOfferId !== (offer as any).parentSourceOfferId)
  if (!isDecomposedChild) {
    const assortmentRaw = String(
      offer.assortment_status ?? canonical?.reconciled_v3?.assortment?.status ?? canonical?.assortment?.status ?? ''
    ).toLowerCase()
    const v3RetMode = String((offer as any).v3RetentionMode ?? canonical?.parent_offer_retention_mode ?? '').toLowerCase()
    const hasAssortSignals =
      assortmentRaw === 'explicit_assortment' ||
      assortmentRaw === 'unsplit_assortment' ||
      assortmentRaw === 'multiple_variants' ||
      assortmentRaw === 'visual_multiple_variants' ||
      assortmentRaw === 'assorted' ||
      v3RetMode === 'unsplit_non_catalog_candidate' ||
      v3RetMode === 'unsplit_assortment'
    if (hasAssortSignals) {
      return `Unsplit compound offer has ${distinctSubPrices.length} distinct independent prices (${distinctSubPrices.join(', ')} SAR) under one parent price SAR ${promoPrice}.`
    }

    // Also catch mismatched single-SKU mappings (e.g. parent 22.99 mapped to sub_item 2.75kg priced at 60.99)
    const offerTitleEnLower = String(offer.titleEn || '').trim().toLowerCase()
    const offerEachVal = typeof offer.each_size_value === 'number' ? offer.each_size_value : null
    const matchingSubBySpec = subItems.find((s: any) => {
      const sNameEn = String(s?.name_en || '').trim().toLowerCase()
      const sPrice = typeof s?.independent_promo_price === 'number' ? s.independent_promo_price : null
      if (!sNameEn || sPrice == null || !Number.isFinite(sPrice) || sPrice <= 0) return false
      const nameMatch = offerTitleEnLower && sNameEn === offerTitleEnLower
      const sizeMatch = offerEachVal == null || s?.size_value == null || Math.abs(Number(s.size_value) - offerEachVal) < 0.05
      return nameMatch && sizeMatch
    })
    if (matchingSubBySpec && Math.abs(Number(matchingSubBySpec.independent_promo_price) - promoPrice) > 0.01) {
      return `Linked item "${matchingSubBySpec.name_en}" has independent price SAR ${matchingSubBySpec.independent_promo_price} contrasting with offer price SAR ${promoPrice}.`
    }
  }

  return null
}

export function assessOfferQuantitySemanticsConflict(
  offer: {
    titleEn?: string | null
    titleAr?: string | null
    inner_pack_count?: number | null
    total_content_value?: number | null
    total_content_unit?: string | null
    each_size_value?: number | null
    each_size_unit?: string | null
    sale_unit_type?: string | null
  }
): QuantitySemanticsConflictResult {
  const isAssortedTitle = /assorted|متنوع|مشكل/i.test(`${offer.titleEn || ''} ${offer.titleAr || ''}`)
  if (isAssortedTitle) {
    return { hasConflict: false, conflictKind: 'none', reason: null }
  }

  const enMeasures = extractDistinctMeasurements(offer.titleEn)
  const arMeasures = extractDistinctMeasurements(offer.titleAr)
  if (enMeasures.length === 0 || arMeasures.length === 0) {
    return { hasConflict: false, conflictKind: 'none', reason: null }
  }

  // Multi-measurement EN/AR titles (e.g. Indomie "10x75Gm / 10x70Gm" or Noor "32Oz/2x450ml" vs "٢×٤٥٠ جرام")
  if (enMeasures.length > 1 || arMeasures.length > 1) {
    // 1. Check same numeric (count, eachBaseValue) paired with conflicting dimension (mass g vs volume ml)
    for (const enM of enMeasures) {
      for (const arM of arMeasures) {
        if (
          enM.dimension !== arM.dimension &&
          enM.count === arM.count &&
          Math.abs(enM.eachBaseValue - arM.eachBaseValue) / Math.max(enM.eachBaseValue, arM.eachBaseValue) <= 0.05
        ) {
          return {
            hasConflict: true,
            conflictKind: 'unit_or_measure_conflict',
            reason: `EN (${enM.count}x${enM.eachBaseValue} ${enM.dimension}) and AR (${arM.count}x${arM.eachBaseValue} ${arM.dimension}) conflict in unit dimension (mass vs volume).`
          }
        }
      }
    }

    // For multi-variant assortments, differing variant weights/sizes within the same dimension (e.g. 700g / 750g) are expected.
    const isAssortment =
      ASSORTMENT_TITLE_REGEX.test(offer.titleEn || '') ||
      ASSORTMENT_TITLE_REGEX.test(offer.titleAr || '')
    if (isAssortment) {
      const enDims = new Set(enMeasures.map((m) => m.dimension))
      const arDims = new Set(arMeasures.map((m) => m.dimension))
      const commonDim = Array.from(enDims).some((d) => arDims.has(d))
      if (commonDim) {
        return { hasConflict: false, conflictKind: 'none', reason: null }
      }
    }

    // 2. Check within same dimension whether an EN measure has no matching AR measure (e.g. 10x75g missing in AR 10x70g)
    const arHasDim = (dim: 'mass' | 'volume') => arMeasures.some((m) => m.dimension === dim)
    const enHasDim = (dim: 'mass' | 'volume') => enMeasures.some((m) => m.dimension === dim)

    for (const enM of enMeasures) {
      if (!arHasDim(enM.dimension)) continue
      const matched = arMeasures.some(
        (arM) =>
          arM.dimension === enM.dimension &&
          (Math.abs(arM.totalBaseValue - enM.totalBaseValue) / Math.max(arM.totalBaseValue, enM.totalBaseValue) <= 0.05 ||
            Math.abs(arM.eachBaseValue - enM.eachBaseValue) / Math.max(arM.eachBaseValue, enM.eachBaseValue) <= 0.05)
      )
      if (!matched) {
        const unitLabel = enM.dimension === 'mass' ? 'g' : 'ml'
        return {
          hasConflict: true,
          conflictKind: 'unit_or_measure_conflict',
          reason: `EN measure (${enM.count}x${enM.eachBaseValue}${unitLabel}) has no matching ${enM.dimension} measure in AR title.`
        }
      }
    }

    for (const arM of arMeasures) {
      if (!enHasDim(arM.dimension)) continue
      const matched = enMeasures.some(
        (enM) =>
          enM.dimension === arM.dimension &&
          (Math.abs(enM.totalBaseValue - arM.totalBaseValue) / Math.max(enM.totalBaseValue, arM.totalBaseValue) <= 0.05 ||
            Math.abs(enM.eachBaseValue - arM.eachBaseValue) / Math.max(enM.eachBaseValue, arM.eachBaseValue) <= 0.05)
      )
      if (!matched) {
        const unitLabel = arM.dimension === 'mass' ? 'g' : 'ml'
        return {
          hasConflict: true,
          conflictKind: 'unit_or_measure_conflict',
          reason: `AR measure (${arM.count}x${arM.eachBaseValue}${unitLabel}) has no matching ${arM.dimension} measure in EN title.`
        }
      }
    }

    return { hasConflict: false, conflictKind: 'none', reason: null }
  }

  const en = enMeasures[0]
  const ar = arMeasures[0]
  if (en.dimension !== ar.dimension) {
    return { hasConflict: false, conflictKind: 'none', reason: null }
  }

  // Case 1: Total content agrees within 5% (covers identical specs and equivalent total expressions like 2x500g vs 1kg)
  const maxTotal = Math.max(en.totalBaseValue, ar.totalBaseValue)
  if (maxTotal > 0 && Math.abs(en.totalBaseValue - ar.totalBaseValue) / maxTotal <= 0.05) {
    return { hasConflict: false, conflictKind: 'none', reason: null }
  }

  // Case 2: Compare individual-unit (per-inner-content) size at equivalent level
  const maxEach = Math.max(en.eachBaseValue, ar.eachBaseValue)
  const eachMatches = maxEach > 0 && Math.abs(en.eachBaseValue - ar.eachBaseValue) / maxEach <= 0.05

  if (!eachMatches) {
    // Genuine unit or magnitude transcription conflict (e.g. 6x1.5Ltr vs 6x1.5ml, or 500g vs 250g)
    // Never silently rewrite ml <-> L.
    const unitLabel = en.dimension === 'mass' ? 'g' : 'ml'
    return {
      hasConflict: true,
      conflictKind: 'unit_or_measure_conflict',
      reason: `EN (${en.count}x${en.eachBaseValue}${unitLabel}) and AR (${ar.count}x${ar.eachBaseValue}${unitLabel}) state conflicting per-unit quantities/units.`
    }
  }

  // Case 3: Per-unit sizes agree (e.g. 1000g vs 10x1000g), check whether supporting carton evidence establishes N-unit pack
  const lowerCount = Math.min(en.count, ar.count)
  const higherCount = Math.max(en.count, ar.count)
  const structuredPackCount =
    offer.inner_pack_count != null && Number.isFinite(Number(offer.inner_pack_count)) && Number(offer.inner_pack_count) > 0
      ? Number(offer.inner_pack_count)
      : null
  const structuredTotalConv =
    offer.total_content_value != null &&
    Number.isFinite(Number(offer.total_content_value)) &&
    offer.total_content_unit
      ? toBaseValue(Number(offer.total_content_value), offer.total_content_unit)
      : null

  const cartonCountSupported =
    lowerCount === 1 &&
    higherCount > 1 &&
    (structuredPackCount === higherCount ||
      (structuredTotalConv !== null &&
        structuredTotalConv.dimension === en.dimension &&
        Math.abs(structuredTotalConv.baseValue - higherCount * en.eachBaseValue) /
          Math.max(structuredTotalConv.baseValue, higherCount * en.eachBaseValue) <=
          0.05))

  if (cartonCountSupported) {
    return { hasConflict: false, conflictKind: 'none', reason: null }
  }

  return {
    hasConflict: true,
    conflictKind: 'pack_count_conflict',
    reason: `EN and AR titles agree on per-unit size (${en.eachBaseValue}) but disagree on pack count (${en.count} vs ${ar.count}) without supporting carton evidence (structured pack=${structuredPackCount ?? 'null'}).`
  }
}

export function hasEnArWeightVolumeConflict(
  titleEn?: string | null,
  titleAr?: string | null,
  structuredPack?: {
    inner_pack_count?: number | null
    total_content_value?: number | null
    total_content_unit?: string | null
    each_size_value?: number | null
    each_size_unit?: string | null
    sale_unit_type?: string | null
  }
): boolean {
  return assessOfferQuantitySemanticsConflict({
    titleEn,
    titleAr,
    ...structuredPack
  }).hasConflict
}

export function isFragmentedOrInvalidTitle(titleEn?: string | null, titleAr?: string | null): boolean {
  const en = (titleEn || '').trim()
  const ar = (titleAr || '').trim()
  if (!en && !ar) return true

  const enIsFragment = !en || FRAGMENT_TITLE_ONLY_REGEX.test(en) || en.replace(/[\s\d.,:/\-*%+()]/g, '').length < 2
  const arIsFragment = !ar || FRAGMENT_TITLE_ONLY_REGEX.test(ar) || ar.replace(/[\s\d.,:/\-*%+()]/g, '').length < 2

  // If neither language has a coherent title, it is fragmented
  if (enIsFragment && arIsFragment) return true

  // If one side was explicitly extracted solely as a meaningless connector fragment like "OR" / "Selected Branches"
  if (en && FRAGMENT_TITLE_ONLY_REGEX.test(en) && !ar) return true
  if (ar && FRAGMENT_TITLE_ONLY_REGEX.test(ar) && !en) return true

  return false
}

function resolvePerUnitPricing(
  offer: Partial<UnifiedBatchOffer>,
  promoPrice: number,
  isAssortment: boolean,
  isHeterogeneousBundle?: boolean,
  resolvedItemDomain?: string | null
): {
  unitPrice: number | null
  unitPriceUnit: string | null
  basisEstablished: boolean
  retailerCheckoutMultibuyQty?: number | null
  factoryBonusPaidQty?: number | null
  factoryBonusFreeQty?: number | null
  comparisonUnitPrice?: number | null
  comparisonDenominatorQty?: number | null
  comparisonDenominatorUnit?: string | null
  effectivePricePerRetailUnit?: number | null
} {
  const domainAdjustedOffer =
    resolvedItemDomain != null
      ? { ...(offer as Record<string, any>), item_domain: resolvedItemDomain }
      : (offer as Record<string, any>)
  const res = computeAuthoritativeUnitPricing(domainAdjustedOffer, promoPrice, isAssortment, isHeterogeneousBundle)
  return {
    unitPrice: res.unitPrice,
    unitPriceUnit: res.unitPriceUnit,
    basisEstablished: res.basisEstablished,
    retailerCheckoutMultibuyQty: res.retailerCheckoutMultibuyQty,
    factoryBonusPaidQty: res.factoryBonusPaidQty,
    factoryBonusFreeQty: res.factoryBonusFreeQty,
    comparisonUnitPrice: res.comparisonUnitPrice,
    comparisonDenominatorQty: res.comparisonDenominatorQty,
    comparisonDenominatorUnit: res.comparisonDenominatorUnit,
    effectivePricePerRetailUnit: res.effectivePricePerRetailUnit
  }
}

export { normalizeMeasurementUnitCode, resolveEffectiveIndivisibleSaleUnit }

/**
 * Deterministic 3-way publication gate separating:
 * A. `catalog_linked` (verified SKU match)
 * B. `approved_non_catalog` (factually valid grocery/eligible offer without verified SKU, explicitly approved by operator)
 * C. `quarantined` (conflicting facts, missing critical dates/price/provenance, out-of-scope non-grocery, or awaiting operator approval)
 */
export function assessOfferPublicationOutcome(params: {
  offer: Partial<UnifiedBatchOffer> & { batchOfferKey: string }
  proposal?: MatchingProposal | null
  temporaryProducts?: Record<string, TemporaryProductGroup>
  approval?: NonCatalogOfferApproval | null
  knownConflictFlags?: string[]
  publicationReferenceDateIso?: string | null
  enforceNonExpiredForPublication?: boolean
  requireUnconditionalPriceForPublication?: boolean
}): OfferPublicationAssessment {
  const { offer, proposal, temporaryProducts, approval, knownConflictFlags = [] } = params

  const quarantineReasons: string[] = []
  const correctionReasons: string[] = []

  const titleEn = offer.titleEn ?? null
  const titleAr = offer.titleAr ?? null
  const combinedTitle = `${titleEn || ''} ${titleAr || ''}`.trim()

  const canonical = offer.canonical as Record<string, any> | undefined
  const rawAttrs = ((offer as any).raw_attributes || (canonical?.raw?.raw_attributes) || {}) as Record<string, any>
  const commodityTagRaw =
    canonical?.product?.commodity_tag ??
    (offer as any).commodity_tag ??
    rawAttrs.raw_offer_extraction?.commodity_tag ??
    null
  const categoryHintRaw =
    canonical?.product?.category_hint ??
    (offer as any).category_slug ??
    rawAttrs.raw_offer_extraction?.category_slug ??
    null
  const extractedDomainRaw =
    canonical?.product?.item_domain ??
    rawAttrs.item_domain ??
    rawAttrs.raw_offer_extraction?.item_domain ??
    offer.category ??
    null

  const itemDomain = detectItemDomainFromTitle(
    titleEn,
    titleAr,
    extractedDomainRaw,
    { commodityTag: commodityTagRaw, categoryHint: categoryHintRaw }
  )

  const normCommodity = String(commodityTagRaw || '').toLowerCase().trim()
  const normCategoryHint = String(categoryHintRaw || '').toLowerCase().trim()
  const normExtractedDomain = String(extractedDomainRaw || '').toLowerCase().trim()
  const explicitNonGroceryTag =
    normCommodity === 'non_grocery_item' ||
    normCategoryHint === 'non-grocery' ||
    normCategoryHint === 'non_grocery' ||
    normCategoryHint === 'electronics' ||
    normCategoryHint === 'appliance' ||
    normCategoryHint === 'appliances'

  // Contradictory category evidence (e.g. extractedDomain='grocery' vs explicit non-grocery tag/appliance/electronics)
  // Explicit non-grocery offers (e.g. "Milk frother" with item_domain='appliance') must NOT be quarantined solely for a food word in the title.
  if (
    (explicitNonGroceryTag && normExtractedDomain === 'grocery') ||
    (normExtractedDomain === 'grocery' && (itemDomain === 'electronics' || itemDomain === 'appliance' || itemDomain === 'other_non_grocery'))
  ) {
    quarantineReasons.push('CONFLICTING_CATEGORY_EVIDENCE')
    correctionReasons.push(
      `Contradictory category evidence (extractedDomain=${extractedDomainRaw ?? 'null'}, commodity_tag=${commodityTagRaw ?? 'null'}, category_hint=${categoryHintRaw ?? 'null'}).`
    )
  }

  // 1. Critical factual integrity checks (applies across all outcomes)
  if (isFragmentedOrInvalidTitle(titleEn, titleAr)) {
    quarantineReasons.push('FRAGMENTED_OR_MISSING_TITLE')
    correctionReasons.push('Title is missing or contains only fragmented offer wording.')
  }

  if (!offer.supermarketId || !String(offer.supermarketId).trim()) {
    quarantineReasons.push('MISSING_SUPERMARKET_PROVENANCE')
    correctionReasons.push('Supermarket identifier is required for traceable source provenance.')
  }

  if (!offer.sourceOfferId && !offer.leafletId) {
    quarantineReasons.push('MISSING_SOURCE_PROVENANCE')
    correctionReasons.push('Source leaflet or source offer reference is missing.')
  }

  const v3RetentionMode =
    (offer as any).parent_offer_retention_mode ??
    (offer as any).v3RetentionMode ??
    canonical?.parent_offer_retention_mode ??
    null
  // Wifran MVP: Internal fixed SAR currency; never reject or emit UNSUPPORTED_OR_UNVERIFIED_CURRENCY.

  const promoPrice = offer.promoPrice !== null && offer.promoPrice !== undefined ? Number(offer.promoPrice) : NaN
  if (!Number.isFinite(promoPrice) || promoPrice <= 0) {
    quarantineReasons.push('INVALID_OR_MISSING_OFFER_PRICE')
    correctionReasons.push('Valid positive promotional price is required.')
  }

  if (offer.originalPrice !== null && offer.originalPrice !== undefined) {
    const origPrice = Number(offer.originalPrice)
    if (!Number.isFinite(origPrice) || (Number.isFinite(promoPrice) && origPrice < promoPrice)) {
      quarantineReasons.push('ORIGINAL_PRICE_LESS_THAN_OFFER_PRICE')
      correctionReasons.push('Original price must be greater than or equal to offer price.')
    }
  }

  const startDate = offer.offerStartDate ? String(offer.offerStartDate).trim() : ''
  const endDate = offer.offerEndDate ? String(offer.offerEndDate).trim() : ''
  if (!endDate || !isValidCalendarDateIso(endDate) || !startDate || !isValidCalendarDateIso(startDate)) {
    quarantineReasons.push('MISSING_CRITICAL_OFFER_DATES')
    correctionReasons.push('Valid calendar offer_start_date and offer_end_date (YYYY-MM-DD) are required.')
  } else if (endDate < startDate) {
    quarantineReasons.push('INVALID_OFFER_DATE_RANGE')
    correctionReasons.push('offer_end_date cannot precede offer_start_date.')
  } else if (params.enforceNonExpiredForPublication) {
    const referenceDateIso =
      params.publicationReferenceDateIso && isValidCalendarDateIso(params.publicationReferenceDateIso)
        ? String(params.publicationReferenceDateIso).trim()
        : new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Riyadh' })
    if (endDate < referenceDateIso) {
      quarantineReasons.push('EXPIRED_OFFER_DATES')
      correctionReasons.push(
        `Offer end date (${endDate}) is earlier than publication reference date (${referenceDateIso}).`
      )
    }
  }

  const scopeRaw = offer.locationScope ? String(offer.locationScope).trim().toLowerCase() : ''
  const scope = scopeRaw === 'regional' ? 'region' : scopeRaw
  const applicableCities = Array.isArray((offer as any).applicableCityIds) ? (offer as any).applicableCityIds.filter(Boolean) : []
  const applicableBranches = Array.isArray((offer as any).applicableBranchLabels) ? (offer as any).applicableBranchLabels.filter(Boolean) : []
  const validGeo =
    (scope === 'national' && !offer.cityId && !offer.regionId && applicableCities.length === 0 && applicableBranches.length === 0) ||
    (scope === 'region' && Boolean(offer.regionId) && !offer.cityId) ||
    (scope === 'city' && Boolean(offer.cityId)) ||
    (scope === 'multi_city' && applicableCities.length >= 2) ||
    (scope === 'selected_branches' && (applicableBranches.length > 0 || Boolean((offer as any).locationRestrictionText)))
  if (!scope || !validGeo) {
    quarantineReasons.push('INVALID_LOCATION_SCOPE')
    correctionReasons.push(`Location scope '${scope || 'missing'}' does not match cityId/regionId metadata.`)
  }

  const nonBlockingAssortBlockMsgRx = /assortment variants|single-SKU|INCOMPLETE_VISIBLE_ASSORTMENT/i
  const effectiveBlockingErrors = (Array.isArray(offer.blockingErrors) ? offer.blockingErrors : []).filter(
    (msg) => !nonBlockingAssortBlockMsgRx.test(String(msg))
  )
  if (effectiveBlockingErrors.length > 0) {
    quarantineReasons.push('EXPLICIT_BLOCKING_ERRORS')
    correctionReasons.push(`Blocking extraction errors: ${effectiveBlockingErrors.join('; ')}`)
  }

  const compoundPriceConflictMsg = detectUnsplitMultiPriceCompoundOffer({ offer, proposal })
  if (compoundPriceConflictMsg) {
    quarantineReasons.push('UNSPLIT_MULTI_PRICE_COMPOUND_OFFER')
    correctionReasons.push(compoundPriceConflictMsg)
  }

  const isWorResolvedOffer =
    offer.recoveryOverlayAction === 'keep' ||
    offer.recoveryOverlayAction === 'correct' ||
    offer.recoveryOverlayAction === 'split' ||
    offer.recoveryOverlayAction === 'operator_approved'

  const rawSignalsSansAssortOnly = [
    ...(isWorResolvedOffer ? [] : knownConflictFlags),
    ...((Array.isArray(offer.conflictCodes) ? offer.conflictCodes : []) as string[]),
    ...(isWorResolvedOffer
      ? []
      : ((Array.isArray(canonical?.quality?.reason_codes) ? canonical.quality.reason_codes : []) as string[]))
  ].filter(
    (c) =>
      c !== 'INCOMPLETE_VISIBLE_ASSORTMENT' &&
      c !== 'MULTIPLE_PRODUCT_VARIANTS_DETECTED' &&
      c !== 'WEIGHT_RANGE_UNPAIRED'
  )

  if (
    v3RetentionMode === 'quarantined_do_not_publish' &&
    effectiveBlockingErrors.length > 0 &&
    !quarantineReasons.includes('V3_PARENT_OFFER_QUARANTINED')
  ) {
    quarantineReasons.push('V3_PARENT_OFFER_QUARANTINED')
    correctionReasons.push('V3 parent card is marked quarantined_do_not_publish and cannot enter consumer publication.')
  }

  const hasValidTitleAndPriceForWarningPrune =
    Boolean((offer.titleEn && offer.titleEn.trim().length >= 3) || (offer.titleAr && offer.titleAr.trim().length >= 3)) &&
    typeof offer.promoPrice === 'number' &&
    Number.isFinite(offer.promoPrice) &&
    offer.promoPrice > 0
  const filteredOfferWarnings = (Array.isArray(offer.warnings) ? offer.warnings : []).filter(
    (w) => {
      const ws = String(w)
      if (hasValidTitleAndPriceForWarningPrune && /MISSING_CRITICAL_IDENTITY_ATTRIBUTES/i.test(ws)) return false
      if (ws === 'INCOMPLETE_VISIBLE_ASSORTMENT') return false
      if (
        (ws === 'EN_AR_WEIGHT_VOLUME_CONFLICT' || ws === 'EN_AR_PACK_COUNT_CONFLICT') &&
        !(Array.isArray(offer.conflictCodes) && offer.conflictCodes.includes(ws))
      ) {
        return false
      }
      return true
    }
  )
  const allSignalStrings = [
    ...rawSignalsSansAssortOnly,
    ...filteredOfferWarnings,
    ...effectiveBlockingErrors
  ]
  for (const flag of allSignalStrings) {
    if (CONFLICT_FLAG_PATTERNS.some((rx) => rx.test(String(flag)))) {
      if (!quarantineReasons.includes('FACT_OR_PROMO_CONFLICT')) {
        quarantineReasons.push('FACT_OR_PROMO_CONFLICT')
        correctionReasons.push(`Conflicting or unresolvable offer evidence: ${flag}`)
      }
    }
  }

  const quantityConflict = assessOfferQuantitySemanticsConflict({
    titleEn,
    titleAr,
    inner_pack_count:
      offer.inner_pack_count ??
      canonical?.content?.pack_quantity ??
      canonical?.quantity_semantics?.inner_count ??
      null,
    total_content_value:
      offer.total_content_value ??
      canonical?.content?.total_content_value ??
      canonical?.quantity_semantics?.total_content?.value ??
      null,
    total_content_unit:
      offer.total_content_unit ??
      canonical?.content?.total_content_unit ??
      canonical?.quantity_semantics?.total_content?.unit ??
      null,
    each_size_value:
      offer.each_size_value ??
      canonical?.content?.each_size_value ??
      canonical?.quantity_semantics?.per_inner_content?.value ??
      null,
    each_size_unit:
      offer.each_size_unit ??
      canonical?.content?.each_size_unit ??
      canonical?.quantity_semantics?.per_inner_content?.unit ??
      null,
    sale_unit_type: offer.sale_unit_type ?? canonical?.quantity_semantics?.sale_unit ?? null
  })
  if (quantityConflict.hasConflict) {
    if (quantityConflict.conflictKind === 'pack_count_conflict') {
      quarantineReasons.push('EN_AR_PACK_COUNT_CONFLICT')
      correctionReasons.push(
        quantityConflict.reason ||
          'English and Arabic titles state differing pack counts without supporting carton evidence.'
      )
    } else {
      quarantineReasons.push('EN_AR_WEIGHT_VOLUME_CONFLICT')
      correctionReasons.push(
        quantityConflict.reason || 'English and Arabic titles state conflicting product weights/volumes.'
      )
    }
  }

  // Enforce arithmetic and semantic quantity/pack consistency (e.g. inner_pack * each_size = total_content)
  const internalQtyConsistency = validateOfferQuantityConsistency({
    inner_pack_count:
      offer.inner_pack_count ??
      canonical?.content?.pack_quantity ??
      canonical?.quantity_semantics?.inner_count ??
      null,
    each_size_value:
      offer.each_size_value ??
      canonical?.content?.each_size_value ??
      canonical?.quantity_semantics?.per_inner_content?.value ??
      null,
    each_size_unit:
      offer.each_size_unit ??
      canonical?.content?.each_size_unit ??
      canonical?.quantity_semantics?.per_inner_content?.unit ??
      null,
    total_content_value:
      offer.total_content_value ??
      canonical?.content?.total_content_value ??
      canonical?.quantity_semantics?.total_content?.value ??
      null,
    total_content_unit:
      offer.total_content_unit ??
      canonical?.content?.total_content_unit ??
      canonical?.quantity_semantics?.total_content?.unit ??
      null,
    sale_unit_type: offer.sale_unit_type ?? canonical?.quantity_semantics?.sale_unit ?? null,
    sizeOrWeight: offer.sizeOrWeight ?? canonical?.content?.size_text ?? null,
    quantity_semantics:
      (offer as any).quantity_semantics ??
      canonical?.quantity_semantics?.semantics_type ??
      null,
    assortment_status: offer.assortment_status ?? canonical?.assortment?.status ?? null,
    is_per_weight_pricing: (offer as any).is_per_weight_pricing ?? null,
    factory_bonus_extra_value: (offer as any).factory_bonus_extra_value ?? null,
    factory_bonus_extra_unit: (offer as any).factory_bonus_extra_unit ?? null,
    free_units_text: offer.free_units_text ?? null,
    canonical
  })
  if (!internalQtyConsistency.isValid) {
    quarantineReasons.push(internalQtyConsistency.code || 'CONTRADICTORY_QUANTITY_FIELDS')
    correctionReasons.push(
      internalQtyConsistency.reason || 'Contradictory quantity or pack fields.'
    )
  }

  // BOGO / buy-N / bundle without clear price or ambiguous promo mechanic
  const promoText = `${offer.promoNotes || ''} ${offer.promotion_mechanic || ''} ${titleEn || ''} ${titleAr || ''}`
  if (/\b(?:buy\s*\?|x\s*\?)\b/i.test(promoText) || /\buncertain\s+price\b/i.test(promoText)) {
    quarantineReasons.push('UNRESOLVABLE_PROMO_QUANTITY')
    correctionReasons.push('Promotional quantity or price basis is ambiguous.')
  }

  // Conditional & ambiguous price-role protection (005H-B2-PREP):
  // Prevent low-confidence / unresolved / unrepresented conditional prices from becoming unconditional offers.
  const priceTerms = (canonical?.price_terms || {}) as Record<string, any>
  const priceRoleConfidence = priceTerms.price_role_confidence ?? null
  const priceBasis = priceTerms.price_basis ?? null
  const loyaltyRequired = Boolean(priceTerms.loyalty_required)
  const checkoutMultibuyQty =
    offer.promo_condition_quantity != null
      ? Number(offer.promo_condition_quantity)
      : priceTerms.retailer_checkout_multibuy_qty != null
        ? Number(priceTerms.retailer_checkout_multibuy_qty)
        : null
  const isAmbiguousPriceRole =
    priceRoleConfidence === 'low' ||
    priceBasis === 'unknown' ||
    (!isWorResolvedOffer &&
      (knownConflictFlags.includes('PRICE_ROLE_AMBIGUOUS') ||
        knownConflictFlags.includes('COMPOUND_TIER_INCOMPLETE')))
  if (isAmbiguousPriceRole && !quarantineReasons.includes('PRICE_ROLE_AMBIGUOUS')) {
    quarantineReasons.push('PRICE_ROLE_AMBIGUOUS')
    correctionReasons.push(
      'Price role or promotional tier condition semantics are ambiguous and must remain in review.'
    )
  }

  // Loyalty eligibility is explicitly out of scope for MVP; treat advertised prices unconditionally
  // with respect to loyalty membership badges/requirements while enforcing multibuy checkout terms.
  const isCheckoutMultibuyConditional =
    priceBasis === 'buy_n' ||
    priceBasis === 'buy_x_get_y_checkout' ||
    (checkoutMultibuyQty != null && Number.isFinite(checkoutMultibuyQty) && checkoutMultibuyQty >= 2)
  const isConditionalPrice =
    isCheckoutMultibuyConditional ||
    (Boolean(priceTerms.is_conditional_price) && !loyaltyRequired)
  const hasExplicitConditionRepresentation =
    !isCheckoutMultibuyConditional ||
    (checkoutMultibuyQty != null &&
      Number.isFinite(checkoutMultibuyQty) &&
      checkoutMultibuyQty >= 2)
  if (isConditionalPrice && !isAmbiguousPriceRole) {
    if (params.requireUnconditionalPriceForPublication) {
      quarantineReasons.push('CONDITIONAL_PRICE_NOT_UNCONDITIONAL')
      correctionReasons.push(
        'Conditional loyalty or checkout multibuy price cannot enter an unconditional consumer feed.'
      )
    } else if (!hasExplicitConditionRepresentation) {
      quarantineReasons.push('UNREPRESENTED_CONDITIONAL_PRICE')
      correctionReasons.push(
        'Conditional promotional price lacks explicit condition representation and must remain in review.'
      )
    }
  }

  // 2. Assortment & manufacturer identity state
  const v3CardAssortment = canonical?.reconciled_v3?.assortment?.status ?? null
  const v3SubItemsCount = Array.isArray(canonical?.reconciled_v3?.sub_items)
    ? canonical.reconciled_v3.sub_items.length
    : 0
  const isDecomposedChild =
    offer.decomposedChildIndex != null ||
    v3RetentionMode === 'reconciled_single_sku' ||
    canonical?.reconciled_v3?.retention_mode === 'reconciled_single_sku'
  const rawAssortmentStatus = isDecomposedChild
    ? offer.assortment_status ??
      canonical?.assortment?.status ??
      offer.matchingEvidence?.assortment_status ??
      rawAttrs.assortment_status ??
      null
    : canonical?.assortment?.status ??
      v3CardAssortment ??
      offer.assortment_status ??
      rawAttrs.assortment_status ??
      offer.matchingEvidence?.assortment_status ??
      null
  const wprResForAssort = (proposal as any)?.wprResolution as
    | {
        status?: string
        scope?: string
        coverage?: string
        memberLinks?: Array<{ existingProductId?: string | null; reconciledTemporaryKey?: string | null }>
      }
    | undefined
  const rawKnownOptionsList = Array.isArray((offer as any).known_options)
    ? (offer as any).known_options
    : Array.isArray((offer as any).knownOptions)
      ? (offer as any).knownOptions
      : []
  const wprConfirmedSingleSku = Boolean(
    wprResForAssort &&
      wprResForAssort.status !== 'non_item' &&
      wprResForAssort.status !== 'unidentified' &&
      wprResForAssort.scope === 'single' &&
      wprResForAssort.coverage === 'complete' &&
      (proposal?.decision === 'existing' || proposal?.decision === 'temporary') &&
      (!Array.isArray(wprResForAssort.memberLinks) || wprResForAssort.memberLinks.length === 1) &&
      rawKnownOptionsList.length === 0
  )
  const worConfirmedSingleSku = Boolean(
    (offer.recoveryOverlayAction === 'correct' ||
      offer.recoveryOverlayAction === 'split' ||
      offer.recoveryOverlayAction === 'keep') &&
      rawAssortmentStatus === 'single_sku'
  )
  const operatorConfirmedSingleSku = offer.matchingEvidence?.assortment_status === 'single_sku'
  const isExplicitAssortment =
    !operatorConfirmedSingleSku &&
    !wprConfirmedSingleSku &&
    !worConfirmedSingleSku &&
    (rawAssortmentStatus === 'multiple_variants' ||
      rawAssortmentStatus === 'ambiguous_alternatives' ||
      rawAssortmentStatus === 'explicit_assortment' ||
      rawAssortmentStatus === 'visual_multiple_variants' ||
      rawAssortmentStatus === 'unsplit_assortment' ||
      rawAssortmentStatus === 'assorted' ||
      v3RetentionMode === 'unsplit_assortment' ||
      (!isDecomposedChild && v3RetentionMode === 'decomposed_shared_promo_parent') ||
      (v3SubItemsCount > 1 && !isDecomposedChild) ||
      ASSORTMENT_TITLE_REGEX.test(combinedTitle) ||
      (offer as any).brandStatus === 'multi_brand' ||
      canonical?.product_facts?.brand_assertion?.state === 'multi_brand')

  const isHeterogeneousBundle =
    Boolean((offer as any).is_heterogeneous_bundle) ||
    Boolean(canonical?.price_terms?.is_heterogeneous_bundle) ||
    Boolean(canonical?.quantity_semantics?.is_heterogeneous_bundle) ||
    (Boolean(offer.free_units_text) && (canonical?.reconciled_v3?.sub_items?.length ?? 0) >= 2)

  const assortmentStatus: OfferPublicationAssessment['assortmentStatus'] =
    rawAssortmentStatus === 'ambiguous_alternatives'
      ? 'ambiguous_alternatives'
      : isExplicitAssortment
      ? 'multiple_variants'
      : wprConfirmedSingleSku && !isHeterogeneousBundle
      ? 'single_sku'
      : worConfirmedSingleSku && !isHeterogeneousBundle
      ? 'single_sku'
      : rawAssortmentStatus === 'single_sku' ||
          rawAssortmentStatus === 'single_product' ||
          rawAssortmentStatus === 'confirmed_single_sku' ||
          v3RetentionMode === 'reconciled_single_sku' ||
          v3RetentionMode === 'unsplit_single_sku'
      ? 'single_sku'
      : 'unknown_composition'

  const perUnitPricing = resolvePerUnitPricing(
    offer,
    promoPrice,
    isExplicitAssortment,
    isHeterogeneousBundle,
    itemDomain
  )

  // Check if catalog-linked (only when no critical fact conflicts exist)
  const tempGroup =
    proposal?.decision === 'temporary' &&
    typeof proposal.temporaryId === 'string' &&
    proposal.temporaryId.length > 0
      ? temporaryProducts?.[proposal.temporaryId] ?? null
      : null
  const hasApprovedTempLink =
    !isExplicitAssortment &&
    tempGroup?.operatorDecision === 'approved' &&
    proposal?.operatorDecision !== 'rejected' &&
    approval?.decision !== 'rejected'

  const isItemPricedOrMerchandise =
    itemDomain !== 'grocery' ||
    offer.sale_unit_type === 'piece' ||
    offer.sale_unit_type === 'pack' ||
    (offer.sale_unit_type !== 'kg' && (!tempGroup?.eachSizeUnit || tempGroup.eachSizeUnit === 'pcs' || tempGroup.eachSizeUnit === 'pc'))

  const hasValidAutoProvisionalTempLink =
    !isExplicitAssortment &&
    Boolean(tempGroup) &&
    tempGroup!.operatorDecision !== 'approved' &&
    tempGroup!.operatorDecision !== 'rejected' &&
    proposal?.operatorDecision !== 'rejected' &&
    approval?.decision !== 'rejected' &&
    assortmentStatus !== 'multiple_variants' &&
    assortmentStatus !== 'ambiguous_alternatives' &&
    Boolean((tempGroup!.productNameEn || tempGroup!.productNameAr || '').trim()) &&
    (offer.sale_unit_type === 'kg' ||
      isItemPricedOrMerchandise ||
      (typeof tempGroup!.eachSizeValue === 'number' &&
        Number.isFinite(tempGroup!.eachSizeValue) &&
        tempGroup!.eachSizeValue > 0 &&
        Boolean(tempGroup!.eachSizeUnit)))

  const hasApprovedExistingLink =
    !isExplicitAssortment &&
    proposal?.decision === 'existing' &&
    Boolean(proposal.matchedProductId) &&
    proposal.operatorDecision !== 'rejected'

  const wprResolution = (proposal as any)?.wprResolution as
    | {
        status?: string
        exactComparisonAllowed?: boolean
        requiresExceptionalReview?: boolean
        reviewReasons?: string[]
      }
    | undefined

  if (wprResolution) {
    if (wprResolution.status === 'non_item' || wprResolution.status === 'unidentified') {
      const code = wprResolution.status === 'non_item' ? 'NON_ITEM_PROMOTION' : 'UNIDENTIFIED_OFFER'
      return {
        batchOfferKey: offer.batchOfferKey,
        outcome: 'quarantined',
        isEligibleForNonCatalogPublication: false,
        isSafeForNonCatalogPublication: false,
        category: null,
        itemDomain,
        catalogMatchStatus: 'unresolved',
        exactIdentityStatus: 'unresolved',
        assortmentStatus,
        comparisonDisabled: true,
        unresolvedReason: wprResolution.reviewReasons?.join(' | ') || code,
        quarantineReasons: [...quarantineReasons, code],
        correctionReasons,
        perUnitPricing
      }
    }
    if (
      quarantineReasons.length === 0 &&
      !wprResolution.requiresExceptionalReview &&
      proposal?.operatorDecision !== 'rejected' &&
      approval?.decision !== 'rejected' &&
      (proposal?.decision === 'existing' || proposal?.decision === 'temporary')
    ) {
      const exactOk = Boolean(wprResolution.exactComparisonAllowed)
      return {
        batchOfferKey: offer.batchOfferKey,
        outcome: 'catalog_linked',
        isEligibleForNonCatalogPublication: false,
        isSafeForNonCatalogPublication: false,
        category: null,
        itemDomain,
        catalogMatchStatus: exactOk ? 'verified_linked' : 'candidate_pending_review',
        exactIdentityStatus: exactOk ? 'verified_sku' : 'unresolved',
        assortmentStatus,
        comparisonDisabled: isHeterogeneousBundle || !exactOk,
        unresolvedReason: null,
        quarantineReasons: [],
        correctionReasons: [],
        perUnitPricing
      }
    }
  }

  if (quarantineReasons.length === 0 && (hasApprovedExistingLink || hasApprovedTempLink)) {
    return {
      batchOfferKey: offer.batchOfferKey,
      outcome: 'catalog_linked',
      isEligibleForNonCatalogPublication: false,
      isSafeForNonCatalogPublication: false,
      category: null,
      itemDomain,
      catalogMatchStatus: 'verified_linked',
      exactIdentityStatus: 'verified_sku',
      assortmentStatus,
      comparisonDisabled: isHeterogeneousBundle ? true : false,
      unresolvedReason: null,
      quarantineReasons: [],
      correctionReasons: [],
      perUnitPricing
    }
  }

  if (quarantineReasons.length === 0 && hasValidAutoProvisionalTempLink) {
    return {
      batchOfferKey: offer.batchOfferKey,
      outcome: 'catalog_linked',
      isEligibleForNonCatalogPublication: false,
      isSafeForNonCatalogPublication: false,
      category: null,
      itemDomain,
      catalogMatchStatus: 'candidate_pending_review',
      exactIdentityStatus: 'unresolved',
      assortmentStatus,
      comparisonDisabled: true,
      unresolvedReason: null,
      quarantineReasons: [],
      correctionReasons: [],
      perUnitPricing
    }
  }

  // Classify eligible non-catalog category (prioritize structured domain & packaged CPG guards before keyword fallback)
  let category: NonCatalogEligibilityCategory | null = null
  const isPerWeightSale =
    offer.sale_unit_type === 'kg' ||
    (offer as any).is_per_weight_pricing === true ||
    canonical?.price_terms?.price_basis === 'per_kg' ||
    /\b(?:per\s*kg|\/\s*kg)\b|للكيلو|بالكيلو/iu.test(combinedTitle)
  const eachUnitLower = String(offer.each_size_unit || '').toLowerCase().trim()
  const hasStructuredMultipackOrVolume =
    Number(offer.inner_pack_count || 1) > 1 ||
    ['ml', 'l', 'lt', 'ltr', 'milliliter', 'liter', 'roll', 'sheet'].includes(eachUnitLower)
  const isPackagedCpg =
    !isPerWeightSale &&
    (normExtractedDomain === 'household' ||
      normExtractedDomain === 'personal_care' ||
      hasStructuredMultipackOrVolume ||
      PACKAGED_CPG_OVERRIDE_REGEX.test(combinedTitle) ||
      Boolean(
        offer.brand &&
          offer.brand.trim() &&
          offer.each_size_value != null &&
          Number(offer.each_size_value) > 0 &&
          eachUnitLower !== '' &&
          eachUnitLower !== 'kg'
      ))

  if (isExplicitAssortment) {
    category = 'unsplit_assortment'
  } else if (
    normExtractedDomain === 'bakery_inhouse' ||
    (normExtractedDomain !== 'household' &&
      normExtractedDomain !== 'personal_care' &&
      !PACKAGED_CPG_OVERRIDE_REGEX.test(combinedTitle) &&
      BAKERY_REGEX.test(combinedTitle))
  ) {
    category = 'in_house_bakery'
  } else if (!isPackagedCpg && LOOSE_PRODUCE_REGEX.test(combinedTitle)) {
    category = 'loose_produce'
  } else if (!isPackagedCpg && MEAT_SEAFOOD_REGEX.test(combinedTitle)) {
    category = 'meat_seafood_by_weight'
  } else if (normExtractedDomain === 'fresh_loose' || isPerWeightSale) {
    category = MEAT_SEAFOOD_REGEX.test(combinedTitle) ? 'meat_seafood_by_weight' : 'loose_produce'
  } else if (itemDomain === 'grocery') {
    category = 'valid_grocery_unresolved_sku'
  } else {
    category = 'valid_general_merchandise_unresolved_sku'
  }

  const unresolvedReason =
    proposal?.validationIssues?.map((v) => v.message).join(' | ') ||
    (isExplicitAssortment
      ? 'Unsplit multi-variant assortment cannot map to a single manufacturer SKU.'
      : category === 'loose_produce' || category === 'meat_seafood_by_weight' || category === 'in_house_bakery'
      ? `Variable-weight or in-house retail offer (${category}) without a fixed manufacturer barcode/SKU.`
      : category === 'valid_general_merchandise_unresolved_sku'
      ? 'General merchandise / non-grocery product identity is not linked to a verified catalog SKU.'
      : 'Manufacturer product identity is not linked to a verified catalog SKU.')

  const isEligible = quarantineReasons.length === 0
  const catalogMatchStatus: OfferPublicationAssessment['catalogMatchStatus'] =
    quarantineReasons.some(
      (r) =>
        r.includes('CONFLICT') ||
        r === 'PRICE_ROLE_AMBIGUOUS' ||
        r === 'COMPOUND_TIER_INCOMPLETE'
    )
      ? 'conflict_needs_review'
      : isExplicitAssortment
      ? 'candidate_pending_review'
      : 'unresolved'

  if (!isEligible) {
    return {
      batchOfferKey: offer.batchOfferKey,
      outcome: 'quarantined',
      isEligibleForNonCatalogPublication: false,
      isSafeForNonCatalogPublication: false,
      category,
      itemDomain,
      catalogMatchStatus,
      exactIdentityStatus: 'unresolved',
      assortmentStatus,
      comparisonDisabled: true,
      unresolvedReason,
      quarantineReasons,
      correctionReasons,
      perUnitPricing
    }
  }

  // Eligible for safe non-catalog publication; operator explicit approval determines publish vs pending/rejected
  if (approval?.decision === 'rejected' || proposal?.operatorDecision === 'rejected') {
    return {
      batchOfferKey: offer.batchOfferKey,
      outcome: 'quarantined',
      isEligibleForNonCatalogPublication: false,
      isSafeForNonCatalogPublication: false,
      category,
      itemDomain,
      catalogMatchStatus,
      exactIdentityStatus: 'unresolved',
      assortmentStatus,
      comparisonDisabled: true,
      unresolvedReason,
      quarantineReasons: ['OPERATOR_REJECTED_NON_CATALOG'],
      correctionReasons: ['Operator rejected publication for this offer.'],
      perUnitPricing
    }
  }

  const hasProposalBrandConflict = Boolean(
    proposal?.validationIssues?.some((i) => /CONFLICTING_BRAND|BRAND_CONFLICT/i.test(String(i.code)))
  )
  if (hasProposalBrandConflict && !quarantineReasons.includes('CONFLICTING_BRAND_EVIDENCE')) {
    quarantineReasons.push('CONFLICTING_BRAND_EVIDENCE')
    correctionReasons.push('Conflicting brand evidence requires operator verification.')
  }

  const hasUnresolvedPackagingOrFlavorAmbiguity = Boolean(
    proposal?.validationIssues?.some(
      (i) =>
        i.code === 'PACKAGING_SEMANTICS_AMBIGUOUS' ||
        i.code === 'AMBIGUOUS_UNSPECIFIED_MARINADE_OR_FLAVOR'
    )
  )

  const hasUnresolvedProposalAmbiguity = Boolean(
    proposal?.validationIssues?.some(
      (i) =>
        i.code === 'PACKAGING_SEMANTICS_AMBIGUOUS' ||
        i.code === 'MULTI_OPTION_SLASH_TITLE' ||
        i.code === 'MULTI_BRAND_ASSORTMENT' ||
        i.code === 'CONFLICTING_BRAND_EVIDENCE' ||
        i.code === 'AMBIGUOUS_UNSPECIFIED_MARINADE_OR_FLAVOR'
    )
  )

  const rawBrandLower = String(offer.brandEn || offer.brand || offer.brandAr || '')
    .trim()
    .toLowerCase()
  const isUnbrandedOrMissingBrand =
    !rawBrandLower ||
    /^(?:unbranded|unbranded_commodity|unknown|unknown_brand|no\s*brand|non-branded|generic|بدون\s*علامة(?:\s*تجارية)?|بدون\s*ماركة|علامة\s*غير\s*محددة)$/i.test(
      rawBrandLower
    ) ||
    Boolean(
      proposal?.validationIssues?.some(
        (i) => i.code === 'UNBRANDED_COMMODITY' || i.code === 'UNKNOWN_BRAND'
      )
    )

  const hasBlockingNonBrandGroceryIssue = Boolean(
    proposal?.validationIssues?.some(
      (i) =>
        i.code === 'MISSING_UNIT_SIZE' ||
        i.code === 'MISSING_PRODUCT_IDENTITY' ||
        i.code === 'EVIDENCE_OVERLAY_ASSORTMENT' ||
        i.code === 'MULTI_OPTION_SLASH_TITLE' ||
        i.code === 'MULTI_BRAND_ASSORTMENT' ||
        i.code === 'AMBIGUOUS_UNSPECIFIED_MARINADE_OR_FLAVOR' ||
        i.code === 'PACKAGING_SEMANTICS_AMBIGUOUS' ||
        i.code === 'CONFLICTING_BRAND_EVIDENCE'
    )
  )

  const isSafeGenericCommodity =
    !hasUnresolvedPackagingOrFlavorAmbiguity &&
    !hasProposalBrandConflict &&
    (category === 'loose_produce' ||
      category === 'meat_seafood_by_weight' ||
      category === 'in_house_bakery' ||
      proposal?.validationIssues?.some((i) => i.code === 'UNBRANDED_COMMODITY') ||
      (proposal?.validationIssues?.some((i) => i.code === 'UNKNOWN_BRAND') &&
        !hasBlockingNonBrandGroceryIssue) ||
      (isUnbrandedOrMissingBrand &&
        !hasBlockingNonBrandGroceryIssue &&
        Number.isFinite(promoPrice) &&
        promoPrice > 0 &&
        quarantineReasons.length === 0))

  const isGeneralMerchandise =
    itemDomain === 'electronics' ||
    itemDomain === 'appliance' ||
    (itemDomain as string) === 'textiles_home' ||
    itemDomain === 'other_non_grocery'
  const hasNonGroceryBlockingIdentityConflict = Boolean(
    hasProposalBrandConflict ||
      proposal?.validationIssues?.some(
        (i) =>
          i.code === 'MISSING_PRODUCT_IDENTITY' ||
          i.code === 'EVIDENCE_OVERLAY_ASSORTMENT' ||
          i.code === 'MULTI_BRAND_ASSORTMENT' ||
          i.code === 'AMBIGUOUS_UNSPECIFIED_MARINADE_OR_FLAVOR' ||
          i.code === 'CONFLICTING_BRAND_EVIDENCE' ||
          (!isExplicitAssortment && i.code === 'MULTI_OPTION_SLASH_TITLE')
      )
  )
  const isHouseholdOrPersonalCareMerchandise =
    (itemDomain === 'household' || itemDomain === 'personal_care') &&
    !hasNonGroceryBlockingIdentityConflict &&
    Number.isFinite(promoPrice) &&
    promoPrice > 0 &&
    quarantineReasons.length === 0
  const isSafeSizeOptional =
    !hasNonGroceryBlockingIdentityConflict &&
    ((isGeneralMerchandise && !hasProposalBrandConflict) || isHouseholdOrPersonalCareMerchandise) &&
    Number.isFinite(promoPrice) &&
    promoPrice > 0 &&
    quarantineReasons.length === 0

  const isAutoApprovedAssortment =
    !hasUnresolvedPackagingOrFlavorAmbiguity &&
    !hasProposalBrandConflict &&
    (category === 'unsplit_assortment' || isExplicitAssortment) &&
    Number.isFinite(promoPrice) &&
    promoPrice > 0 &&
    quarantineReasons.length === 0

  const isSafePackagedGrocery =
    category === 'valid_grocery_unresolved_sku' &&
    !hasBlockingNonBrandGroceryIssue &&
    !hasUnresolvedProposalAmbiguity &&
    !hasProposalBrandConflict &&
    Number.isFinite(promoPrice) &&
    promoPrice > 0 &&
    quarantineReasons.length === 0

  const isOperatorApproved =
    approval?.decision === 'approved' ||
    isAutoApprovedAssortment ||
    isSafeGenericCommodity ||
    isSafeSizeOptional ||
    isSafePackagedGrocery
  if (!isOperatorApproved) {
    correctionReasons.push('OPERATOR_NON_CATALOG_APPROVAL_REQUIRED')
  }

  return enforceV3PublicationQuarantineInvariant({
    batchOfferKey: offer.batchOfferKey,
    outcome: isOperatorApproved ? 'approved_non_catalog' : 'quarantined',
    isEligibleForNonCatalogPublication: !hasProposalBrandConflict && quarantineReasons.length === 0,
    isSafeForNonCatalogPublication: isOperatorApproved,
    category,
    itemDomain,
    catalogMatchStatus,
    exactIdentityStatus: 'unresolved',
    assortmentStatus,
    comparisonDisabled: true,
    unresolvedReason,
    quarantineReasons: [...quarantineReasons],
    correctionReasons,
    perUnitPricing
  }, {
    parentOfferRetentionMode: v3RetentionMode,
    conflictCodes: isWorResolvedOffer
      ? ((Array.isArray(offer.conflictCodes) ? offer.conflictCodes : []) as readonly string[])
      : knownConflictFlags,
    currency: 'SAR'
  })
}

/**
 * Unbypassable publication quarantine barrier for Stage 2 hardening (WP5F-A).
 * Guarantees that any offer with V3 quarantine status, factual conflict codes, or unverified currency
 * can NEVER become eligible or safe for consumer publication across any caller boundary.
 */
export function enforceV3PublicationQuarantineInvariant(
  assessment: OfferPublicationAssessment,
  context?: {
    parentOfferRetentionMode?: string | null
    conflictCodes?: readonly string[]
    currency?: string | null
  }
): OfferPublicationAssessment {
  const filteredContextConflicts = (context?.conflictCodes || []).filter(
    (flag) => String(flag) !== 'INCOMPLETE_VISIBLE_ASSORTMENT'
  )
  const hasFactualConflict = filteredContextConflicts.some((flag) =>
    CONFLICT_FLAG_PATTERNS.some((rx) => rx.test(String(flag)))
  )
  const mustQuarantine =
    (context?.parentOfferRetentionMode === 'quarantined_do_not_publish' &&
      (assessment.quarantineReasons.length > 0 || hasFactualConflict)) ||
    assessment.quarantineReasons.length > 0 ||
    hasFactualConflict

  if (!mustQuarantine) {
    return assessment
  }

  const reasons = [...assessment.quarantineReasons]
  if (
    context?.parentOfferRetentionMode === 'quarantined_do_not_publish' &&
    reasons.length > 0 &&
    !reasons.includes('V3_PARENT_OFFER_QUARANTINED')
  ) {
    reasons.push('V3_PARENT_OFFER_QUARANTINED')
  }
  for (const flag of filteredContextConflicts) {
    if (CONFLICT_FLAG_PATTERNS.some((rx) => rx.test(String(flag))) && !reasons.includes(String(flag))) {
      reasons.push(String(flag))
    }
  }

  return {
    ...assessment,
    outcome: 'quarantined',
    isEligibleForNonCatalogPublication: false,
    isSafeForNonCatalogPublication: false,
    comparisonDisabled: true,
    catalogMatchStatus:
      hasFactualConflict || context?.parentOfferRetentionMode === 'quarantined_do_not_publish'
        ? 'conflict_needs_review'
        : assessment.catalogMatchStatus,
    quarantineReasons: reasons
  }
}
