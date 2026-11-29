/**
 * Source Identity & Duplicate Prevention Utilities
 * Milestone: WIFRAN-EXTRACTOR-IDENTITY-005J-UAT-FIX-08 (ID-01..03, DUP-01, DUP-02)
 */

export interface PreExtractionCompatibilityProfile {
  pipelineMode: 'hybrid_v3' | 'legacy_rev1'
  modelId: string
  promptVersion: string
  schemaVersion: string
  coordinateSpace?: 'norm_0_1000' | 'pixel_space'
  renderDpi?: number
}

export const CURRENT_HYBRID_COMPATIBILITY_PROFILE: PreExtractionCompatibilityProfile = {
  pipelineMode: 'hybrid_v3',
  modelId: 'gemini-3.8-flash',
  promptVersion: 'hybrid-v3.2',
  schemaVersion: 'wifran.v3.1',
  coordinateSpace: 'norm_0_1000'
}

function fnv1a64Hex(input: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b1
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i)
    h1 ^= ch
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= ch + (i & 0xff)
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')
}

/**
 * Normalizes a leaflet filename for DUP-01A duplicate filename detection
 * (path-stripped, lowercase, whitespace/underscore collapsed, copy suffixes ignored optionally).
 */
export function normalizeFileNameForDuplicateCheck(fileNameOrPath: string): {
  exactBaseLower: string
  normalizedStem: string
} {
  const base = (fileNameOrPath || '').split(/[\\/]/).pop()?.trim() || ''
  const exactBaseLower = base.toLowerCase()
  let stem = exactBaseLower.replace(/\.pdf$/i, '')
  let prev = ''
  while (stem !== prev) {
    prev = stem
    stem = stem
      .replace(/\s*\(\d+\)\s*$/i, '')
      .replace(/(?:[-_\s]+(?:copy|duplicate|v\d+))+$/i, '')
      .trim()
  }
  const normalizedStem = stem
    .replace(/[\s_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
  return { exactBaseLower, normalizedStem }
}

/**
 * Derives canonical document ID `doc_<16hex>` anchored on PDF SHA-256 content fingerprint.
 */
export function computeDocumentIdFromFingerprint(
  fileFingerprint?: string | null,
  fallbackFileName?: string | null
): string {
  const fp = (fileFingerprint || '').trim()
  if (fp && fp.toLowerCase() !== 'unknown' && fp.toLowerCase() !== 'null') {
    if (/^[a-f0-9]{16,}$/i.test(fp)) {
      return `doc_${fp.toLowerCase().slice(0, 16)}`
    }
    return `doc_${fnv1a64Hex(fp)}`
  }
  const base = normalizeFileNameForDuplicateCheck(fallbackFileName || '').exactBaseLower
  if (base) {
    return `doc_${fnv1a64Hex(base)}`
  }
  return 'doc_unidentified'
}

export function normalizeTextForAnchor(text?: string | null): string {
  if (!text) return ''
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function quantizeNormalizedBbox(
  bbox?: readonly number[] | null,
  gridBuckets = 10
): string | null {
  if (!Array.isArray(bbox) || bbox.length < 4) return null
  const vals = bbox.slice(0, 4).map((v) => Number(v))
  if (vals.some((v) => !Number.isFinite(v))) return null
  const maxVal = Math.max(...vals.map((v) => Math.abs(v)))
  // Support 0..1 and 0..1000 normalized boxes cleanly
  const scale = maxVal <= 1.05 ? gridBuckets : gridBuckets / 1000
  return vals
    .map((v) => Math.max(0, Math.min(gridBuckets, Math.round(v * scale))))
    .join(',')
}

/**
 * Scales normalized bounding box to 0..1000 coordinate space cleanly.
 */
export function normalizeBoxTo1000(
  bbox?: readonly number[] | null
): [number, number, number, number] | null {
  if (!Array.isArray(bbox) || bbox.length < 4) return null
  const vals = bbox.slice(0, 4).map(Number)
  if (vals.some((v) => !Number.isFinite(v))) return null
  const maxVal = Math.max(...vals.map(Math.abs))
  const scale = maxVal <= 1.05 ? 1000 : 1
  return [
    Math.max(0, Math.min(1000, Math.round(vals[0] * scale))),
    Math.max(0, Math.min(1000, Math.round(vals[1] * scale))),
    Math.max(0, Math.min(1000, Math.round(vals[2] * scale))),
    Math.max(0, Math.min(1000, Math.round(vals[3] * scale)))
  ]
}

/**
 * Computes Intersection over Union (IoU) between two bounding boxes.
 */
export function computeBboxIoU(
  bboxA?: readonly number[] | null,
  bboxB?: readonly number[] | null
): number {
  const boxA = normalizeBoxTo1000(bboxA)
  const boxB = normalizeBoxTo1000(bboxB)
  if (!boxA || !boxB) return 0

  const yMin = Math.max(boxA[0], boxB[0])
  const xMin = Math.max(boxA[1], boxB[1])
  const yMax = Math.min(boxA[2], boxB[2])
  const xMax = Math.min(boxA[3], boxB[3])

  const interW = Math.max(0, xMax - xMin)
  const interH = Math.max(0, yMax - yMin)
  const interArea = interW * interH

  const areaA = Math.max(0, boxA[2] - boxA[0]) * Math.max(0, boxA[3] - boxA[1])
  const areaB = Math.max(0, boxB[2] - boxB[0]) * Math.max(0, boxB[3] - boxB[1])
  const unionArea = areaA + areaB - interArea

  return unionArea > 0 ? interArea / unionArea : 0
}

/**
 * Computes Euclidean centroid distance between two bounding boxes in 0..1000 coordinate space.
 */
export function computeBboxCentroidDistance(
  bboxA?: readonly number[] | null,
  bboxB?: readonly number[] | null
): number {
  const boxA = normalizeBoxTo1000(bboxA)
  const boxB = normalizeBoxTo1000(bboxB)
  if (!boxA || !boxB) return 9999

  const cyA = (boxA[0] + boxA[2]) / 2
  const cxA = (boxA[1] + boxA[3]) / 2
  const cyB = (boxB[0] + boxB[2]) / 2
  const cxB = (boxB[1] + boxB[3]) / 2

  return Math.sqrt((cxA - cxB) ** 2 + (cyA - cyB) ** 2)
}

/**
 * Computes word-level token Jaccard similarity between two product titles.
 */
export function computeTitleTokenSimilarity(
  titleA?: string | null,
  titleB?: string | null
): number {
  const normA = normalizeTextForAnchor(titleA)
  const normB = normalizeTextForAnchor(titleB)
  const tokensA = new Set(normA.split(/\s+/).filter((t) => t.length >= 2))
  const tokensB = new Set(normB.split(/\s+/).filter((t) => t.length >= 2))
  if (tokensA.size === 0 || tokensB.size === 0) return 0
  let intersection = 0
  for (const t of tokensA) {
    if (tokensB.has(t)) intersection++
  }
  const union = new Set([...tokensA, ...tokensB]).size
  return union > 0 ? intersection / union : 0
}

/**
 * Computes character-level Levenshtein similarity (0..1) between two titles.
 */
export function computeTitleLevenshteinSimilarity(
  titleA?: string | null,
  titleB?: string | null
): number {
  const a = normalizeTextForAnchor(titleA).replace(/\s+/g, '')
  const b = normalizeTextForAnchor(titleB).replace(/\s+/g, '')
  if (!a && !b) return 1
  if (!a || !b) return 0
  const maxLen = Math.max(a.length, b.length)
  if (maxLen === 0) return 1

  const d: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0))
  for (let i = 0; i <= a.length; i++) d[i][0] = i
  for (let j = 0; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost)
    }
  }
  return Math.max(0, 1 - d[a.length][b.length] / maxLen)
}

/**
 * Determines whether a string is a temporary Gemini extraction reference (e.g. lulu_p002_006,
 * makkah_p001_001, card_01, p002_006, 006) rather than a durable persistent physical offer ID.
 */
export function isExtractionReferencePlaceholder(sourceId?: string | null): boolean {
  if (!sourceId) return true
  const s = sourceId.trim()
  if (!s) return true
  if (/^(?:card|crop|item|slot)[_-]?\d+(?:_sub\d+)?$/i.test(s)) return true
  // Matches: p002_006, p2_o6, lulu_p002_006, makkah_p001_001, danube_p3_12, etc.
  if (/^(?:[a-z0-9_-]+[_-])?p\d+[_-]o?\d+(?:_sub\d+)?$/i.test(s)) return true
  if (/^leaflet-\d+[:_-]/i.test(s)) return true
  return false
}

/**
 * Generates a durable, order-invariant, spatially-anchored and semantically-distinguished
 * item anchor for a genuinely new offer. Does not depend on Gemini array enumeration order.
 */
export function generateDurableItemAnchor(params: {
  brand?: string | null
  titleEn?: string | null
  titleAr?: string | null
  innerPackCount?: number | null
  eachSizeValue?: number | null
  eachSizeUnit?: string | null
  variantOrFlavor?: string | null
  bboxNorm?: readonly number[] | null
  fallbackRawId?: string | null
}): string {
  const normTitle = normalizeTextForAnchor(params.titleEn) || normalizeTextForAnchor(params.titleAr) || ''
  const normBrand = normalizeTextForAnchor(params.brand)

  const stopWords = new Set([
    'the', 'and', 'with', 'for', 'in', 'of', 'free', 'pcs', 'pack', 'special', 'offer', 'promo', 'sar'
  ])
  const distinctiveTokens = normTitle
    .split(' ')
    .filter((t) => t.length >= 3 && !stopWords.has(t))
    .slice(0, 3)

  const brandSlug = (normBrand || 'item').split(' ')[0].slice(0, 14)
  const productSlug = [brandSlug, ...distinctiveTokens].filter(Boolean).join('_').slice(0, 28)

  let packSizeSlug = ''
  if (params.innerPackCount && params.innerPackCount > 1 && params.eachSizeValue && params.eachSizeUnit) {
    packSizeSlug = `${params.innerPackCount}x${params.eachSizeValue}${params.eachSizeUnit}`
  } else if (params.eachSizeValue && params.eachSizeUnit) {
    packSizeSlug = `${params.eachSizeValue}${params.eachSizeUnit}`
  }
  packSizeSlug = packSizeSlug.replace(/[^a-z0-9]/gi, '_')

  const varSlug = params.variantOrFlavor
    ? normalizeTextForAnchor(params.variantOrFlavor).replace(/\s+/g, '_').slice(0, 10)
    : ''

  const box = normalizeBoxTo1000(params.bboxNorm)
  let spatialSlug = 'pos_unk'
  if (box) {
    const cy = Math.round((box[0] + box[2]) / 2)
    const cx = Math.round((box[1] + box[3]) / 2)
    spatialSlug = `y${Math.round(cy / 10) * 10}_x${Math.round(cx / 10) * 10}`
  }

  const hashInput = `${brandSlug}|${normTitle}|${packSizeSlug}|${varSlug}|${spatialSlug}`
  const hash = fnv1a64Hex(hashInput).slice(0, 6)

  const parts = [productSlug, packSizeSlug, varSlug, spatialSlug, hash].filter(Boolean)
  return parts.join('_').replace(/_+/g, '_').slice(0, 52)
}

/**
 * Computes a stable, array-index-independent semantic+spatial anchor for an offer card on a page.
 * Ensures re-extracting the same leaflet yields consistent identity even if OCR returns cards in another order.
 */
export function computeOfferAnchorSignature(params: {
  sourcePage?: number | null
  supermarketId?: string | null
  titleEn?: string | null
  titleAr?: string | null
  brand?: string | null
  promoPrice?: number | null
  originalPrice?: number | null
  sizeOrWeight?: string | null
  bboxNorm?: readonly number[] | null
  fallbackRawId?: string | null
}): string {
  const titleAnchor =
    normalizeTextForAnchor(params.titleEn) || normalizeTextForAnchor(params.titleAr) || ''
  const brandAnchor = normalizeTextForAnchor(params.brand)
  const sizeAnchor = normalizeTextForAnchor(params.sizeOrWeight)
  const priceAnchor =
    typeof params.promoPrice === 'number' && Number.isFinite(params.promoPrice)
      ? params.promoPrice.toFixed(2)
      : 'np'
  const origAnchor =
    typeof params.originalPrice === 'number' && Number.isFinite(params.originalPrice)
      ? params.originalPrice.toFixed(2)
      : 'no'
  const bboxAnchor = quantizeNormalizedBbox(params.bboxNorm) || 'nb'
  const pageAnchor = String(Math.max(1, Number(params.sourcePage) || 1))
  const retailerAnchor = (params.supermarketId || '').trim().toLowerCase() || 'nr'

  const semanticPayload = [
    retailerAnchor,
    `p${pageAnchor}`,
    brandAnchor,
    titleAnchor,
    sizeAnchor,
    priceAnchor,
    origAnchor,
    bboxAnchor
  ].join('|')

  if (titleAnchor || bboxAnchor !== 'nb') {
    return `anc_${fnv1a64Hex(semanticPayload).slice(0, 12)}`
  }
  return `anc_${fnv1a64Hex(`${pageAnchor}|${params.fallbackRawId || ''}`).slice(0, 12)}`
}

export function isArtifactProfileCompatible(
  recorded: Partial<PreExtractionCompatibilityProfile> | null | undefined,
  current: PreExtractionCompatibilityProfile = CURRENT_HYBRID_COMPATIBILITY_PROFILE
): { compatible: boolean; reasons: string[] } {
  const reasons: string[] = []
  if (!recorded) {
    return { compatible: false, reasons: ['Missing extraction profile metadata.'] }
  }
  if (recorded.pipelineMode && recorded.pipelineMode !== current.pipelineMode) {
    reasons.push(`Pipeline changed (${recorded.pipelineMode} != ${current.pipelineMode}).`)
  }
  if (recorded.modelId && recorded.modelId !== current.modelId) {
    reasons.push(`Model changed (${recorded.modelId} != ${current.modelId}).`)
  }
  if (recorded.promptVersion && recorded.promptVersion !== current.promptVersion) {
    reasons.push(`Prompt version changed (${recorded.promptVersion} != ${current.promptVersion}).`)
  }
  if (recorded.schemaVersion && recorded.schemaVersion !== current.schemaVersion) {
    reasons.push(`Schema version changed (${recorded.schemaVersion} != ${current.schemaVersion}).`)
  }
  if (
    recorded.coordinateSpace &&
    current.coordinateSpace &&
    recorded.coordinateSpace !== current.coordinateSpace
  ) {
    reasons.push(`Coordinate space changed (${recorded.coordinateSpace} != ${current.coordinateSpace}).`)
  }
  if (
    typeof recorded.renderDpi === 'number' &&
    typeof current.renderDpi === 'number' &&
    recorded.renderDpi !== current.renderDpi
  ) {
    reasons.push(`Render resolution changed (${recorded.renderDpi} DPI != ${current.renderDpi} DPI).`)
  }
  return { compatible: reasons.length === 0, reasons }
}
