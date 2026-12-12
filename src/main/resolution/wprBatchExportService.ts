import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { BatchManifest, UnifiedBatchOffer } from '../../shared/types/batchExtraction'
import { computeBatchWorkflowState, countUnexportedWprOffers } from '../../shared/utils/batchWorkflowState'
import {
  WPR_INPUT_SCHEMA_VERSION,
  WPR_MAX_OFFERS_PER_BATCH,
  WPR_TAXONOMY_VERSION,
  type WprExcludedOfferDisposition,
  type WprInputManifest,
  type WprInputOfferRecord,
  type WprResolutionBatchRecord,
  type WprResolutionSessionState,
  type WprSessionCompletenessGate
} from '../../shared/types/productResolutionV2'
import type { SqlQueryable } from '../db/schemaCompatibilityService'
import { serializePythonCompatibleJson, sha256Hex } from './pythonCompatibleSerializer'
import { getApprovedTaxonomyRawBytes, isApprovedTaxonomyId } from './taxonomyV1Registry'
import { loadSystemRuntimeState } from './wprSessionEpochGuard'
import { buildZipBuffer } from './wprZipArchive'

export interface WprCatalogSnapshotData {
  brands: Array<{
    id: string
    name_ar: string | null
    name_en: string | null
    slug: string | null
    is_active: boolean
    normalized_key: string | null
  }>
  products: Array<{
    id: number | string
    category_id: string | null
    category_unique_id: string | null
    brand_id: string | null
    name_ar: string | null
    name_en: string | null
    slug: string | null
    description_ar: string | null
    description_en: string | null
    is_normalized: boolean
    is_active: boolean
    canonical_product_key: string | null
    item_name_complete: string | null
    brand_name: string | null
    variant_or_flavor: string | null
    each_size_value: number | null
    each_size_unit: string | null
    inner_pack_count: number | null
    sale_unit_type: string | null
    identity_type: string | null
    identity_quality: string | null
    model_number: string | null
    package_form: string | null
    packaging_type: string | null
    gtin: string | null
    verification_status: string
    verification_basis: string | null
    product_form: string | null
    fat_content: string | null
    category_attributes: Record<string, any>
  }>
  aliases?: Array<Record<string, any>>
}

function inferValidImageExtension(buf: Buffer, rawPath: string): '.webp' | '.png' | '.jpg' | null {
  const ext = path.extname(rawPath).toLowerCase()
  if (ext === '.webp' && buf.length > 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return '.webp'
  }
  if (ext === '.png' && buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return '.png'
  }
  if ((ext === '.jpg' || ext === '.jpeg') && buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return '.jpg'
  }
  return null
}

function toFiniteNumberOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : null
}

function toPositiveIntOrNull(v: unknown): number | null {
  const n = toFiniteNumberOrNull(v)
  if (n === null) return null
  const i = Math.trunc(n)
  return i > 0 ? i : null
}

function resolveFullOfferCropPath(offer: UnifiedBatchOffer): string | null {
  const cand = offer.offerCardCropPath || (offer as any).croppedEvidenceLocalPath || null
  if (!cand || typeof cand !== 'string') return null
  const lower = path.basename(cand).toLowerCase()
  // Never export product-only crops into Product Resolver v2.0 input ZIPs
  if (lower.includes('product_thumb')) return null
  return cand
}

export function computeWprSessionCompletenessGate(
  state: Pick<
    WprResolutionSessionState,
    'totalExtractedOffers' | 'totalEligibleOffers' | 'excludedOffers' | 'eligibleOfferIds' | 'batches' | 'reconciliation'
  >
): WprSessionCompletenessGate {
  const activeBatches = state.batches.filter((b) => b.status !== 'superseded')
  const totalExportedOffers = activeBatches.reduce((sum, b) => sum + b.offerCount, 0)
  const validatedBatches = activeBatches.filter((b) => b.status === 'imported' || b.status === 'reconciled')
  const validatedOffersCount = validatedBatches.reduce(
    (sum, b) => sum + (b.validationResult?.validatedOfferIds?.length ?? b.validationResult?.recalculatedSummary?.processed_offers ?? b.offerCount),
    0
  )
  const outstandingBatchesCount = Math.max(0, activeBatches.length - validatedBatches.length)
  const outstandingOffersCount = Math.max(0, totalExportedOffers - validatedOffersCount)

  let productBearingOffersCount = 0
  let nonItemPromotionsCount = 0
  let unidentifiedOffersCount = 0
  for (const b of validatedBatches) {
    const sum = b.validationResult?.recalculatedSummary
    if (sum) {
      productBearingOffersCount += sum.mapped_offers
      nonItemPromotionsCount += sum.non_item_offers
      unidentifiedOffersCount += sum.unidentified_offers
    }
  }

  // Recheck session-wide completeness using actual ID sets, not solely counts/flags
  const blockingReasons: string[] = []
  if (activeBatches.length === 0) {
    blockingReasons.push('NO_RESOLUTION_BATCHES_EXPORTED')
  }
  if (outstandingBatchesCount > 0) {
    blockingReasons.push(`OUTSTANDING_BATCHES:${outstandingBatchesCount}_OF_${activeBatches.length}`)
  }
  if (outstandingOffersCount > 0) {
    blockingReasons.push(`OUTSTANDING_OFFERS:${outstandingOffersCount}_OF_${totalExportedOffers}`)
  }

  let idSetCoverageVerified = activeBatches.length > 0
  const excludedSet = new Set(state.excludedOffers.map((e) => e.offerUniqueId))
  const seenExportedIds = new Set<string>()
  const allExpectedKeys = new Set<string>()

  for (const b of activeBatches) {
    if (b.offerCount > WPR_MAX_OFFERS_PER_BATCH || b.expectedOfferIds.length > WPR_MAX_OFFERS_PER_BATCH) {
      idSetCoverageVerified = false
      blockingReasons.push(`BATCH_MAX_OFFERS_EXCEEDED:${b.resBatchId}`)
    }
    if (b.expectedOfferIds.length !== b.offerCount) {
      idSetCoverageVerified = false
      blockingReasons.push(`BATCH_EXPECTED_ID_COUNT_MISMATCH:${b.resBatchId}`)
    }
    for (const uid of b.expectedOfferIds) {
      if (excludedSet.has(uid)) {
        idSetCoverageVerified = false
        blockingReasons.push(`EXCLUDED_OFFER_IN_ACTIVE_BATCH:${uid}`)
      }
      if (seenExportedIds.has(uid)) {
        idSetCoverageVerified = false
        blockingReasons.push(`DUPLICATE_OFFER_ACROSS_BATCHES:${uid}`)
      }
      seenExportedIds.add(uid)
      const k = b.offerKeyByUniqueId[uid]
      if (k) allExpectedKeys.add(k)
    }
    if (b.status === 'imported' || b.status === 'reconciled') {
      const valIds = b.validationResult?.validatedOfferIds
      if (Array.isArray(valIds)) {
        const valSet = new Set(valIds)
        const expSet = new Set(b.expectedOfferIds)
        if (valSet.size !== expSet.size || b.expectedOfferIds.some((id) => !valSet.has(id))) {
          idSetCoverageVerified = false
          blockingReasons.push(`VALIDATED_ID_SET_MISMATCH:${b.resBatchId}`)
        }
      }
    }
  }

  if (Array.isArray(state.eligibleOfferIds)) {
    const eligibleSet = new Set(state.eligibleOfferIds)
    if (
      eligibleSet.size !== seenExportedIds.size ||
      state.eligibleOfferIds.some((id) => !seenExportedIds.has(id))
    ) {
      idSetCoverageVerified = false
      blockingReasons.push('ELIGIBLE_OFFER_ID_SET_PARTITION_MISMATCH')
    }
  } else if (seenExportedIds.size !== state.totalEligibleOffers) {
    idSetCoverageVerified = false
    blockingReasons.push('ELIGIBLE_OFFER_COUNT_MISMATCH')
  }

  if (seenExportedIds.size + excludedSet.size !== state.totalExtractedOffers && state.totalExtractedOffers > 0) {
    idSetCoverageVerified = false
    blockingReasons.push('EXTRACTED_OFFER_DISPOSITION_INCOMPLETE')
  }

  if (state.reconciliation) {
    for (const k of allExpectedKeys) {
      if (!state.reconciliation.decisionsByOfferKey[k]) {
        idSetCoverageVerified = false
        blockingReasons.push(`MISSING_RECONCILED_OFFER:${k}`)
        break
      }
    }
  }

  const allBatchesValidated =
    activeBatches.length > 0 &&
    outstandingBatchesCount === 0 &&
    outstandingOffersCount === 0 &&
    validatedOffersCount === totalExportedOffers &&
    idSetCoverageVerified
  const reconciliationComplete = Boolean(state.reconciliation && allBatchesValidated && idSetCoverageVerified)

  if (allBatchesValidated && !state.reconciliation) {
    blockingReasons.push('RECONCILIATION_PENDING')
  }

  const publicationReadyOffersCount = state.reconciliation?.publicationReadyOffersCount ?? 0
  const exceptionalReviewOffersCount = state.reconciliation?.exceptionalReviewOffersCount ?? 0
  const autoExcludedNonItemCount =
    state.reconciliation?.autoExcludedNonItemCount ??
    state.reconciliation?.nonItemExclusions?.length ??
    nonItemPromotionsCount

  return {
    totalExtractedOffers: state.totalExtractedOffers,
    totalEligibleOffers: state.totalEligibleOffers,
    excludedOffersCount: state.excludedOffers.length,
    totalExportedOffers,
    validatedOffersCount,
    outstandingOffersCount,
    totalBatchesCount: activeBatches.length,
    validatedBatchesCount: validatedBatches.length,
    outstandingBatchesCount,
    productBearingOffersCount,
    nonItemPromotionsCount,
    unidentifiedOffersCount,
    publicationReadyOffersCount,
    exceptionalReviewOffersCount,
    autoExcludedNonItemCount,
    allBatchesValidated,
    idSetCoverageVerified,
    reconciliationComplete,
    canContinueToPublication:
      allBatchesValidated &&
      idSetCoverageVerified &&
      reconciliationComplete &&
      blockingReasons.length === 0,
    blockingReasons
  }
}

export async function loadActiveCatalogSnapshotFromDb(
  client: SqlQueryable
): Promise<WprCatalogSnapshotData> {
  let colNames = new Set<string>()
  try {
    const colRes = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'products'`
    )
    colNames = new Set((colRes.rows || []).map((r) => r.column_name))
  } catch {
    colNames = new Set()
  }

  const catTaxMap = new Map<string, string>()
  try {
    const catRes = await client.query<{ id: string; taxonomy_id?: string | null }>(
      `SELECT id, taxonomy_id FROM public.categories WHERE taxonomy_id IS NOT NULL`
    )
    for (const row of catRes.rows || []) {
      if (row.id && row.taxonomy_id && isApprovedTaxonomyId(row.taxonomy_id)) {
        catTaxMap.set(String(row.id), row.taxonomy_id)
      }
    }
  } catch {
    // pre-022 schema may not have categories.taxonomy_id yet
  }

  const brandRes = await client.query<Record<string, any>>(
    `SELECT id, name_ar, name_en, slug, is_active, normalized_key
     FROM public.brands
     ORDER BY id ASC`
  )
  const brands = (brandRes.rows || []).map((b) => ({
    id: String(b.id),
    name_ar: b.name_ar ?? null,
    name_en: b.name_en ?? null,
    slug: b.slug ?? null,
    is_active: b.is_active !== false,
    normalized_key: b.normalized_key ?? null
  }))

  const optCol = (c: string, alias?: string) =>
    colNames.size === 0 || colNames.has(c) ? `p.${c}` : `NULL::text AS ${alias || c}`
  const optBoolFalse = (c: string) =>
    colNames.has(c) ? `COALESCE(p.${c}, false) AS ${c}` : `false AS ${c}`
  const brandNameExpr =
    colNames.has('brand_name')
      ? 'COALESCE(b.name_en, p.brand_name) AS brand_name'
      : 'b.name_en AS brand_name'
  const modStatusExpr =
    colNames.has('moderation_status')
      ? `COALESCE(p.moderation_status, 'clear') AS verification_status`
      : `COALESCE(p.verification_status, 'candidate') AS verification_status`

  const prodRes = await client.query<Record<string, any>>(
    `SELECT
       p.id,
       p.category_id,
       p.brand_id,
       p.name_ar,
       p.name_en,
       p.slug,
       p.description_ar,
       p.description_en,
       ${optBoolFalse('is_normalized')},
       COALESCE(p.is_active, true) AS is_active,
       p.canonical_product_key,
       ${optCol('item_name_complete')},
       ${brandNameExpr},
       p.variant_or_flavor,
       p.each_size_value,
       p.each_size_unit,
       p.inner_pack_count,
       p.sale_unit_type,
       ${optCol('identity_type')},
       ${optCol('identity_quality')},
       ${optCol('model_number')},
       ${optCol('package_form')},
       ${optCol('packaging_type')},
       p.gtin,
       ${modStatusExpr},
       ${optCol('verification_basis')},
       p.product_form,
       p.fat_content,
       COALESCE(p.category_attributes, '{}'::jsonb) AS category_attributes
     FROM public.products p
     LEFT JOIN public.brands b ON b.id = p.brand_id
     WHERE COALESCE(p.is_active, true) = true
     ORDER BY p.id ASC`
  )

  const products = (prodRes.rows || []).map((p) => {
    const rawId = typeof p.id === 'number' ? p.id : /^\d+$/.test(String(p.id)) ? Number(p.id) : String(p.id)
    const catId = p.category_id ? String(p.category_id) : null
    const catUniqueId = catId ? catTaxMap.get(catId) ?? null : null
    return {
      id: rawId,
      category_id: catId,
      category_unique_id: catUniqueId,
      brand_id: p.brand_id ? String(p.brand_id) : null,
      name_ar: p.name_ar ?? null,
      name_en: p.name_en ?? null,
      slug: p.slug ?? null,
      description_ar: p.description_ar ?? null,
      description_en: p.description_en ?? null,
      is_normalized: Boolean(p.is_normalized),
      is_active: p.is_active !== false,
      canonical_product_key: p.canonical_product_key ?? null,
      item_name_complete: p.item_name_complete ?? null,
      brand_name: p.brand_name ?? null,
      variant_or_flavor: p.variant_or_flavor ?? null,
      each_size_value: toFiniteNumberOrNull(p.each_size_value),
      each_size_unit: p.each_size_unit ?? null,
      inner_pack_count: toPositiveIntOrNull(p.inner_pack_count),
      sale_unit_type: p.sale_unit_type ?? null,
      identity_type: p.identity_type ?? null,
      identity_quality: p.identity_quality ?? null,
      model_number: p.model_number ?? null,
      package_form: p.package_form ?? null,
      packaging_type: p.packaging_type ?? null,
      gtin: p.gtin ?? null,
      verification_status: p.verification_status || 'candidate',
      verification_basis: p.verification_basis ?? null,
      product_form: p.product_form ?? null,
      fat_content: p.fat_content ?? null,
      category_attributes: p.category_attributes && typeof p.category_attributes === 'object' ? p.category_attributes : {}
    }
  })

  let aliases: Array<Record<string, any>> | undefined
  let aliasTableExists = false
  try {
    const tblRes = await client.query<{ reg: string | null }>(
      `SELECT to_regclass('public.product_aliases')::text AS reg`
    )
    aliasTableExists = Boolean(tblRes.rows?.[0]?.reg)
  } catch {
    aliasTableExists = false
  }
  if (aliasTableExists) {
    const aliasColRes = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'product_aliases'`
    )
    const aliasCols = new Set((aliasColRes.rows || []).map((r) => r.column_name))
    const selectCols = ['id', 'product_id']
    if (aliasCols.has('alias_text')) selectCols.push('alias_text')
    if (aliasCols.has('language')) selectCols.push('language')
    if (aliasCols.has('source')) selectCols.push('source')
    const orderClause = aliasCols.has('created_at') ? 'ORDER BY created_at ASC, id ASC' : 'ORDER BY id ASC'
    const aliasRes = await client.query<Record<string, any>>(
      `SELECT ${selectCols.join(', ')}
       FROM public.product_aliases
       ${orderClause}`
    )
    if (aliasRes.rows.length > 0) {
      aliases = aliasRes.rows.map((a) => ({
        id: String(a.id),
        product_id: /^\d+$/.test(String(a.product_id)) ? Number(a.product_id) : String(a.product_id),
        alias_text: a.alias_text ?? null,
        language: a.language ?? null,
        source: a.source ?? null
      }))
    }
  }

  return aliases ? { brands, products, aliases } : { brands, products }
}

function buildAllowlistedInputOffer(
  offer: UnifiedBatchOffer,
  offerUniqueId: string,
  imageFile: string
): WprInputOfferRecord {
  const v3: Record<string, any> = offer.canonical?.reconciled_v3 || {}
  const subItemsRaw = Array.isArray((offer as any).sub_items)
    ? (offer as any).sub_items
    : Array.isArray(v3.sub_items)
      ? v3.sub_items
      : []

  const sub_items = subItemsRaw.map((s: any, idx: number) => ({
    sub_item_ref: String(s?.sub_item_ref || `s${String(idx + 1).padStart(2, '0')}`),
    product_name_ar: typeof s?.product_name_ar === 'string' ? s.product_name_ar : null,
    product_name_en: typeof s?.product_name_en === 'string' ? s.product_name_en : null,
    variant_or_flavor: typeof s?.variant_or_flavor === 'string' ? s.variant_or_flavor : null,
    each_size_value: toFiniteNumberOrNull(s?.each_size_value),
    each_size_unit: typeof s?.each_size_unit === 'string' ? s.each_size_unit : null,
    manufacturer_pack_count: toPositiveIntOrNull(s?.manufacturer_pack_count),
    retailer_checkout_multibuy_qty: toPositiveIntOrNull(s?.retailer_checkout_multibuy_qty),
    printed_retailer_sku_code: typeof s?.printed_retailer_sku_code === 'string' ? s.printed_retailer_sku_code : null,
    pack_text: typeof s?.pack_text === 'string' ? s.pack_text : null
  }))

  const conflicts: string[] = Array.isArray(offer.conflictCodes)
    ? offer.conflictCodes.map(String)
    : Array.isArray(v3.evidence_conflicts)
      ? v3.evidence_conflicts.map(String)
      : []

  return {
    offer_unique_id: offerUniqueId,
    retailer: offer.supermarketName || (offer as any).supermarketSlug || offer.supermarketId || 'unknown',
    batch_id: offer.batchId,
    leaflet_id: offer.leafletId,
    page_number: Number.isInteger(offer.sourcePage) && offer.sourcePage > 0 ? offer.sourcePage : 1,
    source_offer_id: String(offer.sourceOfferId),
    raw_arabic_title: typeof v3.arabic_title === 'string' ? v3.arabic_title : (offer.titleAr || null),
    raw_english_title: typeof v3.english_title === 'string' ? v3.english_title : (offer.titleEn || null),
    pack_text: typeof (offer as any).pack_text === 'string' ? (offer as any).pack_text : (typeof v3.pack_text === 'string' ? v3.pack_text : null),
    raw_size_text: typeof v3.size_text === 'string' ? v3.size_text : (offer.sizeOrWeight || null),
    raw_promo_badge_text: typeof v3.promo_badge_text === 'string' ? v3.promo_badge_text : ((offer as any).promoBadgeText || null),
    raw_shared_caption_text: typeof v3.shared_caption_text === 'string' ? v3.shared_caption_text : ((offer as any).shared_caption_text || null),
    assortment_status: typeof (offer as any).assortment_status === 'string' ? (offer as any).assortment_status : (typeof v3.assortment_status === 'string' ? v3.assortment_status : null),
    is_enumerated_list_complete:
      typeof (offer as any).is_enumerated_list_complete === 'boolean'
        ? (offer as any).is_enumerated_list_complete
        : typeof v3.is_enumerated_list_complete === 'boolean'
          ? v3.is_enumerated_list_complete
          : null,
    visible_variant_count:
      typeof (offer as any).visible_variant_count === 'number'
        ? (offer as any).visible_variant_count
        : typeof v3.visible_variant_count === 'number'
          ? v3.visible_variant_count
          : null,
    sub_items,
    quantity_and_promo: {
      sale_basis: (offer as any).saleBasis ?? (offer as any).sale_basis ?? v3.sale_basis ?? null,
      is_per_weight_pricing: Boolean((offer as any).isPerWeightPricing ?? (offer as any).is_per_weight_pricing ?? v3.is_per_weight_pricing),
      each_size_value: toFiniteNumberOrNull(offer.each_size_value ?? v3.each_size_value),
      each_size_unit: typeof (offer.each_size_unit ?? v3.each_size_unit) === 'string' ? (offer.each_size_unit ?? v3.each_size_unit) : null,
      manufacturer_pack_count: toPositiveIntOrNull((offer as any).manufacturer_pack_count ?? offer.inner_pack_count ?? v3.manufacturer_pack_count),
      retailer_checkout_multibuy_qty: toPositiveIntOrNull((offer as any).retailer_checkout_multibuy_qty ?? v3.retailer_checkout_multibuy_qty),
      factory_bonus_paid_qty: toPositiveIntOrNull((offer as any).factory_bonus_paid_qty ?? v3.factory_bonus_paid_qty),
      factory_bonus_free_qty: toPositiveIntOrNull((offer as any).factory_bonus_free_qty ?? v3.factory_bonus_free_qty),
      customer_limit_pcs: toPositiveIntOrNull((offer as any).customer_limit ?? (offer as any).customer_limit_pcs ?? v3.customer_limit_pcs),
      loyalty_required: Boolean((offer as any).isLoyaltyRequired ?? (offer as any).loyalty_required ?? v3.loyalty_required),
      promo_conditions: typeof ((offer as any).promo_conditions ?? v3.promo_conditions) === 'string' ? ((offer as any).promo_conditions ?? v3.promo_conditions) : null
    },
    printed_retailer_sku_codes: Array.isArray((offer as any).printed_retailer_sku_codes)
      ? (offer as any).printed_retailer_sku_codes.map(String)
      : Array.isArray(v3.printed_retailer_sku_codes)
        ? v3.printed_retailer_sku_codes.map(String)
        : [],
    non_grocery_specs: (offer as any).non_grocery_specs ?? v3.non_grocery_specs ?? null,
    evidence_conflicts: conflicts,
    image_file: imageFile
  }
}

export class WprBatchExportService {
  public getWprDir(batchDir: string): string {
    return path.join(batchDir, 'wpr-v2')
  }

  public getSessionPath(batchDir: string): string {
    return path.join(this.getWprDir(batchDir), 'session.json')
  }

  public getOfferIdMapPath(batchDir: string): string {
    return path.join(this.getWprDir(batchDir), 'offer-id-map.json')
  }

  public loadSession(batchDir: string): WprResolutionSessionState | null {
    const p = this.getSessionPath(batchDir)
    if (!fs.existsSync(p)) return null
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8')) as WprResolutionSessionState
    } catch {
      return null
    }
  }

  public saveSessionAtomic(batchDir: string, state: WprResolutionSessionState): void {
    const wprDir = this.getWprDir(batchDir)
    fs.mkdirSync(wprDir, { recursive: true })
    const p = this.getSessionPath(batchDir)
    const tmp = `${p}.${process.pid}.${Date.now()}.tmp`
    state.updatedAt = new Date().toISOString()
    state.completenessGate = computeWprSessionCompletenessGate(state)
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
    fs.renameSync(tmp, p)
  }

  private loadOrInitIdentityMap(batchDir: string): {
    extractionSessionId: string
    offerIdsByKey: Record<string, string>
  } {
    const mapPath = this.getOfferIdMapPath(batchDir)
    if (fs.existsSync(mapPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(mapPath, 'utf8'))
        if (parsed && typeof parsed.extractionSessionId === 'string' && parsed.offerIdsByKey) {
          return parsed
        }
      } catch {
        // fall through to recreate safely
      }
    }
    return {
      extractionSessionId: crypto.randomUUID(),
      offerIdsByKey: {}
    }
  }

  private saveIdentityMapAtomic(
    batchDir: string,
    idMap: { extractionSessionId: string; offerIdsByKey: Record<string, string> }
  ): void {
    const wprDir = this.getWprDir(batchDir)
    fs.mkdirSync(wprDir, { recursive: true })
    const mapPath = this.getOfferIdMapPath(batchDir)
    const tmp = `${mapPath}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(idMap, null, 2), 'utf8')
    fs.renameSync(tmp, mapPath)
  }

  public loadPersistedBatchCatalogSnapshot(
    batchDir: string,
    resBatchId: string,
    expectedSnapshotSha256?: string
  ): WprCatalogSnapshotData | null {
    const snapPath = path.join(this.getWprDir(batchDir), 'batches', resBatchId, 'existing_products.json')
    if (!fs.existsSync(snapPath)) return null
    const rawBuf = fs.readFileSync(snapPath)
    if (expectedSnapshotSha256 && sha256Hex(rawBuf) !== expectedSnapshotSha256) {
      throw new Error(
        `PERSISTED_SNAPSHOT_TAMPERED: Original snapshot ${snapPath} SHA-256 mismatch.`
      )
    }
    return JSON.parse(rawBuf.toString('utf8')) as WprCatalogSnapshotData
  }

  public async exportResolutionBatches(params: {
    batchId: string
    batchDir: string
    batchManifest?: BatchManifest | null
    offers: UnifiedBatchOffer[]
    databaseContext: 'PRODUCTION_UI' | 'DEVELOPMENT_TEST'
    catalogSnapshot: WprCatalogSnapshotData
    regenerate?: boolean
    supplemental?: boolean
    excludeAlreadyPublished?: boolean
    maxOffersPerBatch?: number
    allowOfflineEmptyCatalog?: boolean
    allowIsolatedTestDb?: boolean
    pgClient?: SqlQueryable | null
  }): Promise<WprResolutionSessionState> {
    const {
      batchId,
      batchDir,
      offers,
      databaseContext,
      catalogSnapshot,
      regenerate = false,
      supplemental = false,
      excludeAlreadyPublished = true,
      maxOffersPerBatch = WPR_MAX_OFFERS_PER_BATCH,
      allowOfflineEmptyCatalog = false,
      allowIsolatedTestDb = false
    } = params

    if (!Number.isInteger(maxOffersPerBatch) || maxOffersPerBatch < 1 || maxOffersPerBatch > WPR_MAX_OFFERS_PER_BATCH) {
      throw new Error(
        `WPR_MAX_OFFERS_PER_BATCH_EXCEEDED: maxOffersPerBatch must be an integer between 1 and ${WPR_MAX_OFFERS_PER_BATCH}; received ${maxOffersPerBatch}.`
      )
    }

    if (allowOfflineEmptyCatalog && databaseContext === 'PRODUCTION_UI') {
      throw new Error(
        'OFFLINE_EMPTY_CATALOG_FORBIDDEN_IN_PRODUCTION: Offline empty/synthetic catalog export is forbidden when target context is PRODUCTION_UI.'
      )
    }

    if (!params.pgClient && !allowOfflineEmptyCatalog) {
      throw new Error(
        'WPR_LIVE_CATALOG_REQUIRED: Database catalog connection is required for normal Product Resolution ZIP export. Will not silently substitute an empty catalog.'
      )
    }

    const catalogSourceMode: 'live_db' | 'explicit_offline_test' = params.pgClient
      ? 'live_db'
      : 'explicit_offline_test'
    const catalogProductCount = Array.isArray(catalogSnapshot?.products) ? catalogSnapshot.products.length : 0
    const catalogBrandCount = Array.isArray(catalogSnapshot?.brands) ? catalogSnapshot.brands.length : 0

    const existing = this.loadSession(batchDir)
    let effectiveBatchManifest: BatchManifest | null = params.batchManifest ?? null
    if (!effectiveBatchManifest) {
      const manifestPath = path.join(batchDir, 'batch-manifest.json')
      if (fs.existsSync(manifestPath)) {
        try {
          effectiveBatchManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as BatchManifest
        } catch {
          effectiveBatchManifest = null
        }
      }
    }
    if (effectiveBatchManifest) {
      const wfState = computeBatchWorkflowState({
        batchManifest: effectiveBatchManifest,
        wprSession: existing
      })
      if (wfState.extraction.isRunning) {
        throw new Error(
          `WPR_PREMATURE_EXPORT_EXTRACTION_RUNNING: Cannot generate WPR ZIP packages while extraction or post-processing is still running.`
        )
      }
      const hasExistingBatches = Boolean(existing?.batches?.some((b) => b.status !== 'superseded'))
      if (!wfState.extraction.isComplete && (!hasExistingBatches || regenerate || supplemental)) {
        throw new Error(
          `WPR_PREMATURE_EXPORT_INCOMPLETE_EXTRACTION: Extraction must finish cleanly without failed or skipped pages before generating WPR ZIP packages (${wfState.extraction.blockingReasons.join(', ')}).`
        )
      }
    }
    const runtimeEpoch = await loadSystemRuntimeState(params.pgClient, {
      allowPre024LegacyFallback: Boolean((!params.pgClient && allowOfflineEmptyCatalog) || allowIsolatedTestDb)
    })
    const existingEpochStale = Boolean(
      existing &&
        runtimeEpoch.exists &&
        existing.catalogSourceMode !== 'explicit_offline_test' &&
        (existing.resetGeneration == null ||
          existing.resetGeneration !== runtimeEpoch.resetGeneration ||
          (existing.catalogEpochId && existing.catalogEpochId !== runtimeEpoch.catalogEpochId))
    )
    const hasActiveExistingBatches = Boolean(existing?.batches?.some((b) => b.status !== 'superseded'))
    const unexportedNewOffersCount =
      existing && hasActiveExistingBatches && !regenerate && !existingEpochStale
        ? countUnexportedWprOffers({ currentOffers: offers, wprSession: existing })
        : 0
    const isSupplementalMode = Boolean(
      (supplemental || unexportedNewOffersCount > 0) &&
        existing &&
        !regenerate &&
        !existingEpochStale &&
        hasActiveExistingBatches
    )
    if (
      existing &&
      !regenerate &&
      !supplemental &&
      !existingEpochStale &&
      hasActiveExistingBatches &&
      unexportedNewOffersCount === 0
    ) {
      // Idempotent return of existing persisted session & immutable archives
      return existing
    }

    const idMap = this.loadOrInitIdentityMap(batchDir)
    const taxonomyBytes = getApprovedTaxonomyRawBytes()
    const taxonomySha = sha256Hex(taxonomyBytes)
    const catalogBytes = serializePythonCompatibleJson(catalogSnapshot)
    const catalogSnapshotSha = sha256Hex(catalogBytes)
    const catalogSha = sha256Hex(catalogBytes)
    const catalogProductIds = catalogSnapshot.products.map((p) => p.id)

    const nowIso = new Date().toISOString()
    const nextVersion = existing
      ? isSupplementalMode
        ? Math.max(...existing.batches.filter((b) => b.status !== 'superseded').map((b) => b.batchVersion), 1)
        : Math.max(...existing.batches.map((b) => b.batchVersion), 0) + 1
      : 1

    const eligibleItems: Array<{
      offer: UnifiedBatchOffer
      offerUniqueId: string
      cropPath: string
      cropBuf: Buffer
      cropExt: '.webp' | '.png' | '.jpg'
    }> = []
    const excludedOffers: WprExcludedOfferDisposition[] = []
    const seenSourceTuple = new Set<string>()

    // Deterministic ordering keeping leaflets and pages contiguous
    const sortedOffers = [...offers].sort((a, b) => {
      if (a.leafletId !== b.leafletId) return a.leafletId.localeCompare(b.leafletId)
      if ((a.sourcePage || 1) !== (b.sourcePage || 1)) return (a.sourcePage || 1) - (b.sourcePage || 1)
      return String(a.sourceOfferId).localeCompare(String(b.sourceOfferId))
    })

    for (const offer of sortedOffers) {
      let offerUniqueId = idMap.offerIdsByKey[offer.batchOfferKey]
      if (!offerUniqueId) {
        offerUniqueId = crypto.randomUUID()
        idMap.offerIdsByKey[offer.batchOfferKey] = offerUniqueId
      }

      if (excludeAlreadyPublished && offer.publicationState?.state === 'published') {
        excludedOffers.push({
          offerUniqueId,
          batchOfferKey: offer.batchOfferKey,
          sourceOfferId: offer.sourceOfferId,
          leafletId: offer.leafletId,
          pageNumber: offer.sourcePage || 1,
          reason: 'ALREADY_PUBLISHED',
          excludedAt: nowIso,
          recoverableForReexport: false,
          titleAr: offer.titleAr ?? null,
          titleEn: offer.titleEn ?? null,
          promoPrice: offer.promoPrice ?? null,
          originalPrice: offer.originalPrice ?? null,
          offerCardCropPath: offer.offerCardCropPath ?? null
        })
        continue
      }

      if (!offer.titleAr && !offer.titleEn) {
        excludedOffers.push({
          offerUniqueId,
          batchOfferKey: offer.batchOfferKey,
          sourceOfferId: offer.sourceOfferId,
          leafletId: offer.leafletId,
          pageNumber: offer.sourcePage || 1,
          reason: 'MISSING_BILINGUAL_TITLE',
          excludedAt: nowIso,
          recoverableForReexport: true,
          titleAr: offer.titleAr ?? null,
          titleEn: offer.titleEn ?? null,
          promoPrice: offer.promoPrice ?? null,
          originalPrice: offer.originalPrice ?? null,
          offerCardCropPath: offer.offerCardCropPath ?? null,
          rawSnapshot: {
            brand: offer.brand ?? null,
            sizeOrWeight: offer.sizeOrWeight ?? null,
            promoNotes: offer.promoNotes ?? null,
            supermarketId: offer.supermarketId ?? null,
            supermarketName: offer.supermarketName ?? null,
            originalPageImagePath: offer.originalPageImagePath ?? null,
            canonical: offer.canonical ?? null
          }
        })
        continue
      }

      const srcTuple = `${offer.batchId}::${offer.leafletId}::${offer.sourcePage || 1}::${offer.sourceOfferId}`
      if (seenSourceTuple.has(srcTuple)) {
        excludedOffers.push({
          offerUniqueId,
          batchOfferKey: offer.batchOfferKey,
          sourceOfferId: offer.sourceOfferId,
          leafletId: offer.leafletId,
          pageNumber: offer.sourcePage || 1,
          reason: 'DUPLICATE_SOURCE_IDENTITY',
          excludedAt: nowIso
        })
        continue
      }
      seenSourceTuple.add(srcTuple)

      const cropPath = resolveFullOfferCropPath(offer)
      if (!cropPath || !fs.existsSync(cropPath)) {
        excludedOffers.push({
          offerUniqueId,
          batchOfferKey: offer.batchOfferKey,
          sourceOfferId: offer.sourceOfferId,
          leafletId: offer.leafletId,
          pageNumber: offer.sourcePage || 1,
          reason: 'MISSING_FULL_OFFER_CROP',
          excludedAt: nowIso
        })
        continue
      }

      const cropBuf = fs.readFileSync(cropPath)
      const cropExt = inferValidImageExtension(cropBuf, cropPath)
      if (!cropExt) {
        excludedOffers.push({
          offerUniqueId,
          batchOfferKey: offer.batchOfferKey,
          sourceOfferId: offer.sourceOfferId,
          leafletId: offer.leafletId,
          pageNumber: offer.sourcePage || 1,
          reason: 'INVALID_FULL_OFFER_CROP_SIGNATURE',
          excludedAt: nowIso
        })
        continue
      }

      eligibleItems.push({ offer, offerUniqueId, cropPath, cropBuf, cropExt })
    }

    this.saveIdentityMapAtomic(batchDir, idMap)

    const existingActiveBatches = isSupplementalMode
      ? existing!.batches.filter((b) => b.status !== 'superseded')
      : []
    const existingSupersededBatches = isSupplementalMode
      ? existing!.batches.filter((b) => b.status === 'superseded')
      : existing
        ? existing.batches.map((b) => ({ ...b, status: 'superseded' as const }))
        : []

    const coveredOfferKeys = new Set<string>()
    for (const b of existingActiveBatches) {
      for (const k of Object.keys(b.uniqueIdByOfferKey || {})) coveredOfferKeys.add(k)
      for (const k of Object.values(b.offerKeyByUniqueId || {})) {
        if (k) coveredOfferKeys.add(k)
      }
    }
    const itemsToPackage = isSupplementalMode
      ? eligibleItems.filter((it) => !coveredOfferKeys.has(it.offer.batchOfferKey))
      : eligibleItems

    if (isSupplementalMode && itemsToPackage.length === 0) {
      return existing!
    }

    const batchNumOffset = isSupplementalMode ? existingActiveBatches.length : 0
    const newBatches: WprResolutionBatchRecord[] = []
    if (itemsToPackage.length > 0) {
      const chunks: Array<typeof itemsToPackage> = []
      for (let i = 0; i < itemsToPackage.length; i += maxOffersPerBatch) {
        chunks.push(itemsToPackage.slice(i, i + maxOffersPerBatch))
      }

      const totalBatches = batchNumOffset + chunks.length
      for (let idx = 0; idx < chunks.length; idx++) {
        const chunk = chunks[idx]
        const batchNumber = batchNumOffset + idx + 1
        const batchNumStr = String(batchNumber).padStart(2, '0')
        const resBatchId =
          nextVersion === 1
            ? `${batchId}_wpr_b${batchNumStr}`
            : `${batchId}_wpr_v${nextVersion}_b${batchNumStr}`
        let uniqueResBatchId = resBatchId
        if (existing?.batches.some((b) => b.resBatchId === uniqueResBatchId)) {
          let seq = existing.batches.length + idx + 1
          while (existing.batches.some((b) => b.resBatchId === `${batchId}_wpr_sup_${String(seq).padStart(2, '0')}`)) {
            seq++
          }
          uniqueResBatchId = `${batchId}_wpr_sup_${String(seq).padStart(2, '0')}`
        }
        const resDir = path.join(this.getWprDir(batchDir), 'batches', uniqueResBatchId)
        fs.mkdirSync(resDir, { recursive: true })

        const expectedOfferIds: string[] = []
        const offerKeyByUniqueId: Record<string, string> = {}
        const uniqueIdByOfferKey: Record<string, string> = {}
        const leafletCounts = new Map<string, { batch_id: string; leaflet_id: string; retailer: string; offer_count: number }>()
        const offerRecords: WprInputOfferRecord[] = []
        const imageEntries: Array<{ name: string; data: Buffer }> = []

        for (const item of chunk) {
          const imgRel = `offer_images/${item.offerUniqueId}${item.cropExt}`
          expectedOfferIds.push(item.offerUniqueId)
          offerKeyByUniqueId[item.offerUniqueId] = item.offer.batchOfferKey
          uniqueIdByOfferKey[item.offer.batchOfferKey] = item.offerUniqueId

          const lKey = `${item.offer.batchId}::${item.offer.leafletId}`
          const existingLf = leafletCounts.get(lKey)
          if (existingLf) {
            existingLf.offer_count++
          } else {
            leafletCounts.set(lKey, {
              batch_id: item.offer.batchId,
              leaflet_id: item.offer.leafletId,
              retailer: item.offer.supermarketName || (item.offer as any).supermarketSlug || item.offer.supermarketId || 'unknown',
              offer_count: 1
            })
          }

          offerRecords.push(buildAllowlistedInputOffer(item.offer, item.offerUniqueId, imgRel))
          imageEntries.push({ name: imgRel, data: item.cropBuf })
        }

        const sourceLeafletsList = Array.from(leafletCounts.values())
        const manifestObj: WprInputManifest = {
          schema_version: WPR_INPUT_SCHEMA_VERSION,
          batch_id: uniqueResBatchId,
          extraction_session_id: idMap.extractionSessionId,
          batch_version: nextVersion,
          generated_at: nowIso,
          offer_count: offerRecords.length,
          taxonomy_version: WPR_TAXONOMY_VERSION,
          source_leaflets: sourceLeafletsList.map(({ batch_id, leaflet_id, retailer }) => ({
            batch_id,
            leaflet_id,
            retailer
          })),
          catalog_snapshot_sha256: catalogSnapshotSha
        }

        const manifestBytes = serializePythonCompatibleJson(manifestObj)
        const offersBytes = serializePythonCompatibleJson(offerRecords)
        const normalizedOffersSha = sha256Hex(offersBytes)

        if (offerRecords.length > WPR_MAX_OFFERS_PER_BATCH) {
          throw new Error(
            `WPR_MAX_OFFERS_PER_BATCH_EXCEEDED: Refusing to build ZIP with ${offerRecords.length} offers (limit ${WPR_MAX_OFFERS_PER_BATCH}).`
          )
        }

        // Persist immutable original snapshot & offers for strict original-snapshot validation on import
        fs.writeFileSync(path.join(resDir, 'offers.json'), offersBytes)
        fs.writeFileSync(path.join(resDir, 'existing_products.json'), catalogBytes)

        const zipBuf = buildZipBuffer([
          { name: 'manifest.json', data: manifestBytes },
          { name: 'offers.json', data: offersBytes },
          { name: 'categories.json', data: taxonomyBytes },
          { name: 'existing_products.json', data: catalogBytes },
          ...imageEntries
        ])

        const inputArchiveSha = sha256Hex(zipBuf)
        const zipFileName = `${uniqueResBatchId}.zip`
        const zipPath = path.join(resDir, zipFileName)
        fs.writeFileSync(zipPath, zipBuf)

        if (params.pgClient) {
          try {
            await params.pgClient.query(
              `INSERT INTO public.wpr_resolution_batches (
                 batch_id, extraction_session_id, batch_version, schema_version,
                 taxonomy_version, taxonomy_sha256, input_archive_sha256,
                 normalized_offers_sha256, catalog_sha256, catalog_snapshot_sha256,
                 offer_count, expected_offer_ids, status
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,'exported')
               ON CONFLICT (batch_id) DO NOTHING`,
              [
                uniqueResBatchId,
                idMap.extractionSessionId,
                nextVersion,
                WPR_INPUT_SCHEMA_VERSION,
                WPR_TAXONOMY_VERSION,
                taxonomySha,
                inputArchiveSha,
                normalizedOffersSha,
                catalogSha,
                catalogSnapshotSha,
                offerRecords.length,
                JSON.stringify(expectedOfferIds)
              ]
            )
            // Persist Migration 023 metadata cleanly if columns exist (without bare SAVEPOINT outside tx blocks)
            const col023Check = await params.pgClient.query<{ column_name: string }>(
              `SELECT column_name FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'wpr_resolution_batches'
                 AND column_name = 'catalog_source_mode'`
            )
            if (col023Check.rows.length > 0) {
              await params.pgClient.query(
                `UPDATE public.wpr_resolution_batches
                 SET catalog_source_mode = $2,
                     catalog_product_count = $3,
                     catalog_brand_count = $4,
                     excluded_offers = $5::jsonb,
                     updated_at = now()
                 WHERE batch_id = $1`,
                [
                  uniqueResBatchId,
                  catalogSourceMode,
                  catalogProductCount,
                  catalogBrandCount,
                  JSON.stringify(excludedOffers)
                ]
              )
            }
          } catch {
            // Non-blocking audit persistence in offline/partial-schema tests
          }
        }

        newBatches.push({
          resBatchId: uniqueResBatchId,
          extractionSessionId: idMap.extractionSessionId,
          parentBatchId: batchId,
          batchIndex: batchNumber,
          totalBatches,
          batchVersion: nextVersion,
          zipFileName,
          zipPath,
          offerCount: offerRecords.length,
          catalogSourceMode,
          catalogProductCount,
          catalogBrandCount,
          expectedOfferIds,
          offerKeyByUniqueId,
          uniqueIdByOfferKey,
          sourceLeaflets: sourceLeafletsList,
          inputArchiveSha256: inputArchiveSha,
          taxonomySha256: taxonomySha,
          normalizedOffersSha256: normalizedOffersSha,
          catalogSha256: catalogSha,
          catalogSnapshotSha256: catalogSnapshotSha,
          catalogProductIds,
          status: 'exported',
          exportedAt: nowIso,
          importedAt: null,
          importedOperationId: null,
          importedResultSha256: null,
          importedFileName: null,
          validationResult: null
        })
      }
    }

    const mergedBatches = [...existingSupersededBatches, ...existingActiveBatches, ...newBatches]
    const eligibleOfferIds = eligibleItems.map((i) => i.offerUniqueId)
    const nextState: WprResolutionSessionState = {
      schemaVersion: 'wifran.wpr_session/2.0',
      extractionSessionId: idMap.extractionSessionId,
      batchId,
      databaseContext,
      catalogSourceMode,
      isolatedOfflineTestOnly: catalogSourceMode === 'explicit_offline_test',
      resetGeneration: runtimeEpoch.exists ? runtimeEpoch.resetGeneration : null,
      catalogEpochId: runtimeEpoch.exists ? runtimeEpoch.catalogEpochId : null,
      staleEpochReason: null,
      catalogProductCount,
      catalogBrandCount,
      eligibleOfferIds,
      createdAt: existing?.createdAt || nowIso,
      updatedAt: nowIso,
      totalExtractedOffers: offers.length,
      totalEligibleOffers: eligibleItems.length,
      excludedOffers,
      batches: mergedBatches,
      imports: existing?.imports || [],
      reconciliation: null,
      completenessGate: computeWprSessionCompletenessGate({
        totalExtractedOffers: offers.length,
        totalEligibleOffers: eligibleItems.length,
        excludedOffers,
        eligibleOfferIds,
        batches: mergedBatches,
        reconciliation: null
      })
    }

    this.saveSessionAtomic(batchDir, nextState)
    return nextState
  }
}

export const sharedWprBatchExportService = new WprBatchExportService()
