import crypto from 'crypto'
import type { UnifiedBatchOffer } from '../../shared/types/batchExtraction'
import type { MatchingRunManifest } from '../../shared/types/catalogMatching'
import { computeStableSourceOfferId } from '../../shared/utils/nonCatalogPublicationPolicy'
import { normalizeMeasurementUnitCode } from '../../shared/utils/offerCommercialCalculator'
import { taxonomyIdToDeterministicUuid } from '../resolution/taxonomyV1Registry'
import { buildStrictWprIdentityKey } from '../resolution/wprIdentityCompatibility'
import {
  createGuardedPgClient,
  DEVELOPMENT_PROJECT_REF,
  PRODUCTION_PROJECT_REF,
  type DatabaseContext
} from './databaseEnvironmentResolver'
import { buildCompleteCanonicalProductKey } from './productIdentityPolicy'
import {
  recordJournalMutationsBatch,
  type BatchJournalMutationEntry
} from './publicationJournalAndUndoService'
import type { SqlQueryable } from './schemaCompatibilityService'

export interface WprRepairMissingProductPlan {
  temporaryId: string
  newRef: string | null
  nameEn: string | null
  nameAr: string | null
  brandNameEn: string | null
  brandNameAr: string | null
  brandId: string | null
  categoryId: string | null
  approvedTaxonomyId: string | null
  eachSizeValue: number | null
  eachSizeUnit: string | null
  innerPackCount: number | null
  saleUnitType: string | null
  identityType: string | null
  identityQuality: string | null
  modelNumber: string | null
  packageForm: string | null
  packagingType: string | null
  attributes: Record<string, unknown>
  verificationStatus: 'candidate'
  verificationBasis: 'product_resolver_v2_supported' | 'product_resolver_v2_provisional' | 'auto_extraction_provisional'
  canonicalProductKey: string | null
  resolutionBatchId: string | null
  existingMatchedProductId: string | null
}

export interface WprRepairOfferEnrichmentPlan {
  batchOfferKey: string
  offerId: string
  sourceOfferId: string
  titleEn: string | null
  titleAr: string | null
  fieldsToUpdate: Record<string, unknown>
  previousValues: Record<string, unknown>
}

export interface WprRepairMissingAssociationPlan {
  batchOfferKey: string
  offerId: string
  sourceOfferId: string
  productRefKind: 'existing' | 'new'
  existingProductId: string | null
  temporaryId: string | null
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

export interface WprRepairExistingProductCategoryPlan {
  productId: string
  nameEn: string | null
  categoryId: string
  approvedTaxonomyId: string | null
}

export interface WprPublicationRepairPreview {
  batchId: string
  databaseContext: DatabaseContext
  dryRun: true
  alreadyComplete: boolean
  missingProductsToCreate: WprRepairMissingProductPlan[]
  existingProductCategoryUpdates: WprRepairExistingProductCategoryPlan[]
  offerEnrichments: WprRepairOfferEnrichmentPlan[]
  missingAssociationsToInsert: WprRepairMissingAssociationPlan[]
  summary: {
    totalBatchOffersInspected: number
    missingProductsCount: number
    existingProductCategoryUpdatesCount: number
    offerEnrichmentsCount: number
    missingAssociationsCount: number
  }
}

export interface WprPublicationRepairResult {
  success: boolean
  dryRun: false
  idempotentReplay: boolean
  noop: boolean
  publishOperationId: string | null
  idempotencyKey: string
  databaseContext: DatabaseContext
  batchId: string
  createdProductMap: Record<string, string>
  createdProductsCount: number
  createdBrandsCount: number
  existingProductCategoryUpdatesCount: number
  enrichedOffersCount: number
  insertedAssociationsCount: number
  preview: WprPublicationRepairPreview
}

function normalizeBrandKey(raw: string): string {
  return raw
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[\u064B-\u065F\u0670\u0640]/g, '')
    .replace(/é|É/g, 'e')
    .toLowerCase()
    .replace(/[^a-z0-9\u0600-\u06ff]+/g, '')
}

function buildCanonicalKeyForTempGroup(
  tempGroup: NonNullable<MatchingRunManifest['temporaryProducts'][string]>
): string | null {
  const rawBrand = (tempGroup.brandNameEn || tempGroup.brandNameAr || '').trim()
  const tempSaleUnit = tempGroup.saleUnitType ? normalizeMeasurementUnitCode(tempGroup.saleUnitType) : null
  const tempPackCount =
    tempGroup.innerPackCount != null && Number.isInteger(Number(tempGroup.innerPackCount)) && Number(tempGroup.innerPackCount) > 0
      ? Number(tempGroup.innerPackCount)
      : null
  const baseKey = buildCompleteCanonicalProductKey({
    brandName: tempGroup.brandNameEn || tempGroup.brandNameAr,
    brandStatus: rawBrand ? 'known' : 'unknown',
    nameEn: tempGroup.productNameEn,
    nameAr: tempGroup.productNameAr,
    variantOrFlavor: tempGroup.variantOrFlavor,
    productForm: tempGroup.productForm,
    fatContent: tempGroup.fatContent,
    eachSizeValue: tempGroup.eachSizeValue,
    eachSizeUnit: tempGroup.eachSizeUnit,
    innerPackCount: tempPackCount,
    saleUnitType: tempSaleUnit
  })
  const tgAny = tempGroup as Record<string, any>
  const wprKey = tgAny.wprIdentityQuality
    ? buildStrictWprIdentityKey({
        identity_type: tgAny.wprIdentityType || 'packaged_product',
        brand_key: tempGroup.brandKey || 'unknown',
        name_en: tempGroup.productNameEn || null,
        name_ar: tempGroup.productNameAr || null,
        variant_en: tempGroup.variantOrFlavor || null,
        size_value: tempGroup.eachSizeValue ?? null,
        size_unit: tempGroup.eachSizeUnit ?? null,
        pack_count: tempPackCount ?? null,
        packaging: tgAny.wprPackagingType || null,
        package_form: tgAny.wprPackageForm || null,
        model: tgAny.wprModelNumber || null,
        sale_unit_type: tempSaleUnit || null,
        attributes: tgAny.wprAttributes || null
      })
    : null
  const hasExtraTraits = Boolean(
    tgAny.wprIdentityQuality === 'provisional' ||
      tgAny.wprModelNumber ||
      tgAny.wprPackageForm ||
      tgAny.wprPackagingType ||
      (tgAny.wprAttributes && Object.keys(tgAny.wprAttributes).length > 0)
  )
  if (baseKey && hasExtraTraits && wprKey) {
    return `${baseKey}#wpr:${crypto
      .createHash('sha1')
      .update(tgAny.wprIdentityQuality === 'provisional' ? `${wprKey}|prov:${tempGroup.temporaryId}` : wprKey)
      .digest('hex')
      .slice(0, 12)}`
  }
  return baseKey
}

type WprMemberLinkRaw = {
  targetKind?: 'existing' | 'new'
  targetType?: 'existing_product' | 'new_product'
  existingProductId?: string | null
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
}

function resolveMemberKind(link: WprMemberLinkRaw): 'existing' | 'new' | null {
  if (link.targetKind === 'existing' || link.targetType === 'existing_product' || (!link.targetKind && !link.targetType && Boolean(link.existingProductId))) {
    return 'existing'
  }
  if (link.targetKind === 'new' || link.targetType === 'new_product' || (!link.targetKind && !link.targetType && Boolean(link.reconciledTemporaryKey))) {
    return 'new'
  }
  return null
}

async function computeWprRepairPlan(params: {
  client: SqlQueryable
  batchId: string
  manifest: MatchingRunManifest
  offers: UnifiedBatchOffer[]
  context: DatabaseContext
}): Promise<{
  preview: WprPublicationRepairPreview
  offerCols: Set<string>
  productCols: Set<string>
  brandCols: Set<string>
  pubOpCols: Set<string>
  hasJournalTables: boolean
  hasJournalSchemaVersionCol: boolean
  hasOfferAssocTable: boolean
  existingOfferRowById: Map<string, Record<string, any>>
  existingProductRowById: Map<string, Record<string, any>>
}> {
  const { client, batchId, manifest, offers, context } = params

  const schemaRes = await client.query<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = ANY($1::text[])`,
    [['offers', 'products', 'brands', 'offer_product_associations', 'publication_operations', 'publication_journal_mutations']]
  )
  const colsByTable = new Map<string, Set<string>>()
  for (const r of schemaRes.rows || []) {
    const s = colsByTable.get(r.table_name) || new Set<string>()
    s.add(r.column_name)
    colsByTable.set(r.table_name, s)
  }
  const offerCols = colsByTable.get('offers') || new Set<string>()
  const productCols = colsByTable.get('products') || new Set<string>()
  const brandCols = colsByTable.get('brands') || new Set<string>()
  const pubOpCols = colsByTable.get('publication_operations') || new Set<string>()
  const hasOfferAssocTable = (colsByTable.get('offer_product_associations')?.size || 0) > 0
  const hasJournalTables =
    (colsByTable.get('publication_operations')?.size || 0) > 0 &&
    (colsByTable.get('publication_journal_mutations')?.size || 0) > 0
  const hasJournalSchemaVersionCol = Boolean(colsByTable.get('publication_journal_mutations')?.has('journal_schema_version'))

  const offerBySourceOfferId = new Map<string, Record<string, any>>()
  const offerById = new Map<string, Record<string, any>>()
  const sourceOfferIds = offers.map((o) => computeStableSourceOfferId(o))
  if (sourceOfferIds.length > 0) {
    const offRes = await client.query<Record<string, any>>(
      `SELECT * FROM public.offers WHERE source_offer_id = ANY($1::text[])`,
      [sourceOfferIds]
    )
    for (const row of offRes.rows || []) {
      if (row.id != null) offerById.set(String(row.id), row)
      if (row.source_offer_id) offerBySourceOfferId.set(String(row.source_offer_id), row)
    }
  }

  // Collect all tempGroups referenced by proposals or memberLinks
  const tempIdsReferenced = new Set<string>()
  const existingProductCategoryTargets = new Map<string, { categoryId: string; approvedTaxonomyId: string | null }>()
  for (const offer of offers) {
    const prop = manifest.proposals?.[offer.batchOfferKey]
    if (!prop) continue
    if (prop.decision === 'temporary' && prop.temporaryId) {
      tempIdsReferenced.add(prop.temporaryId)
    }
    const wprRes = (prop as any)?.wprResolution as
      | { approvedTaxonomyId?: string | null; memberLinks?: WprMemberLinkRaw[] }
      | undefined
    if (prop.decision === 'existing' && prop.matchedProductId) {
      const taxId = wprRes?.approvedTaxonomyId || (prop as any)?.approvedTaxonomyId || null
      const catId = (prop as any)?.approvedCategoryId || (taxId ? taxonomyIdToDeterministicUuid(taxId) : null)
      if (catId && !existingProductCategoryTargets.has(String(prop.matchedProductId))) {
        existingProductCategoryTargets.set(String(prop.matchedProductId), { categoryId: String(catId), approvedTaxonomyId: taxId })
      }
    }
    for (const ml of wprRes?.memberLinks || []) {
      const kind = resolveMemberKind(ml)
      if (kind === 'new') {
        const tk = ml.reconciledTemporaryKey || (prop.decision === 'temporary' ? prop.temporaryId : null)
        if (tk) tempIdsReferenced.add(tk)
      } else if (kind === 'existing' && ml.existingProductId) {
        const taxId = ml.approvedTaxonomyId ?? wprRes?.approvedTaxonomyId ?? null
        const catId = ml.approvedCategoryId ?? (taxId ? taxonomyIdToDeterministicUuid(taxId) : null)
        if (catId && !existingProductCategoryTargets.has(String(ml.existingProductId))) {
          existingProductCategoryTargets.set(String(ml.existingProductId), { categoryId: String(catId), approvedTaxonomyId: taxId })
        }
      }
    }
  }

  // Load existing products matching canonical_product_key or WPR batch or referenced existing IDs
  const referencedTempGroups = Array.from(tempIdsReferenced)
    .map((tid) => manifest.temporaryProducts?.[tid])
    .filter((tg): tg is NonNullable<MatchingRunManifest['temporaryProducts'][string]> => Boolean(tg && tg.operatorDecision !== 'rejected'))

  const candidateKeys = referencedTempGroups
    .map((tg) => buildCanonicalKeyForTempGroup(tg))
    .filter((k): k is string => Boolean(k))
  const nameEns = referencedTempGroups.map((tg) => tg.productNameEn).filter((v): v is string => Boolean(v))
  const existingProdIds = Array.from(existingProductCategoryTargets.keys())

  const dbProductsById = new Map<string, Record<string, any>>()
  const dbProductsByCanonicalKey = new Map<string, Record<string, any>>()
  const dbProductsByFullSpec = new Map<string, Array<Record<string, any>>>()
  const journalProdIdByTempId = new Map<string, string>()

  if (hasJournalTables) {
    const jProdRes = await client.query<{ record_pk: string; metadata: any }>(
      `SELECT m.record_pk, m.metadata
       FROM public.publication_journal_mutations m
       JOIN public.publication_operations o ON o.publish_operation_id = m.publish_operation_id
       WHERE o.batch_id = $1
         AND o.status IN ('completed', 'noop')
         AND m.table_name = 'products'
         AND m.mutation_type = 'insert'`,
      [batchId]
    )
    for (const jr of jProdRes.rows || []) {
      const tid = jr.metadata?.temporaryId
      if (typeof tid === 'string' && tid.trim() && jr.record_pk != null) {
        journalProdIdByTempId.set(tid.trim(), String(jr.record_pk))
      }
    }
  }

  const allLookupProdIds = Array.from(new Set([...existingProdIds, ...journalProdIdByTempId.values()]))
  const prodRowsRes = await client.query<Record<string, any>>(
    `SELECT * FROM public.products
     WHERE id::text = ANY($1::text[])
        OR ($2::text[] <> '{}' AND canonical_product_key = ANY($2::text[]))
        OR ($3::text[] <> '{}' AND name_en = ANY($3::text[]))`,
    [allLookupProdIds, candidateKeys, nameEns]
  )
  const makeFullSpecKey = (opts: {
    resBatchId: string | null | undefined
    nameEn: string | null | undefined
    brandName: string | null | undefined
    variant: string | null | undefined
    sizeVal: number | string | null | undefined
    sizeUnit: string | null | undefined
    packCount: number | string | null | undefined
  }): string => {
    const sv = opts.sizeVal != null && Number.isFinite(Number(opts.sizeVal)) ? String(Number(opts.sizeVal)) : ''
    const su = opts.sizeUnit ? normalizeMeasurementUnitCode(String(opts.sizeUnit)) || String(opts.sizeUnit).toLowerCase().trim() : ''
    const pc = opts.packCount != null && Number.isFinite(Number(opts.packCount)) ? String(Number(opts.packCount)) : ''
    return [
      String(opts.resBatchId || '').trim(),
      String(opts.nameEn || '').toLowerCase().trim(),
      String(opts.brandName || '').toLowerCase().trim(),
      String(opts.variant || '').toLowerCase().trim(),
      sv,
      su,
      pc
    ].join('::')
  }
  for (const pr of prodRowsRes.rows || []) {
    dbProductsById.set(String(pr.id), pr)
    if (pr.canonical_product_key) dbProductsByCanonicalKey.set(String(pr.canonical_product_key), pr)
    if (pr.resolution_batch_id && pr.name_en) {
      const fk = makeFullSpecKey({
        resBatchId: pr.resolution_batch_id,
        nameEn: pr.name_en,
        brandName: pr.brand_name,
        variant: pr.variant_or_flavor,
        sizeVal: pr.each_size_value,
        sizeUnit: pr.each_size_unit,
        packCount: pr.inner_pack_count
      })
      const list = dbProductsByFullSpec.get(fk) || []
      list.push(pr)
      dbProductsByFullSpec.set(fk, list)
    }
  }

  const missingProductsToCreate: WprRepairMissingProductPlan[] = []
  const resolvedProductIdByTempId = new Map<string, string>()

  for (const tg of referencedTempGroups) {
    const tgAny = tg as Record<string, any>
    const canonicalKey = buildCanonicalKeyForTempGroup(tg)
    const journalPid = journalProdIdByTempId.get(tg.temporaryId)
    const journalMatchedProd = journalPid ? dbProductsById.get(journalPid) : undefined
    const fullSpecMatches =
      tgAny.wprResolutionBatchId && tg.productNameEn
        ? dbProductsByFullSpec.get(
            makeFullSpecKey({
              resBatchId: tgAny.wprResolutionBatchId,
              nameEn: tg.productNameEn,
              brandName: tg.brandNameEn,
              variant: tg.variantOrFlavor,
              sizeVal: tg.eachSizeValue,
              sizeUnit: tg.eachSizeUnit,
              packCount: tg.innerPackCount
            })
          ) || []
        : []
    if (!canonicalKey && !journalMatchedProd && fullSpecMatches.length > 1) {
      throw new Error(
        `WPR_REPAIR_AMBIGUOUS_PRODUCT_MATCH: Multiple database products (${fullSpecMatches.map((p) => p.id).join(', ')}) match ${tg.temporaryId} (${tg.productNameEn}).`
      )
    }
    const matchedDbProd =
      (canonicalKey ? dbProductsByCanonicalKey.get(canonicalKey) : undefined) ||
      journalMatchedProd ||
      (fullSpecMatches.length === 1 ? fullSpecMatches[0] : undefined)

    if (matchedDbProd?.id != null) {
      resolvedProductIdByTempId.set(tg.temporaryId, String(matchedDbProd.id))
      continue
    }

    const wprQuality = tgAny.wprIdentityQuality as 'supported' | 'provisional' | undefined
    const verificationBasis: WprRepairMissingProductPlan['verificationBasis'] =
      wprQuality === 'supported'
        ? 'product_resolver_v2_supported'
        : wprQuality === 'provisional'
          ? 'product_resolver_v2_provisional'
          : 'auto_extraction_provisional'

    const newRefMatch = tg.temporaryId.match(/(NEW-\d+)$/i)
    missingProductsToCreate.push({
      temporaryId: tg.temporaryId,
      newRef: newRefMatch ? newRefMatch[1] : null,
      nameEn: tg.productNameEn ?? null,
      nameAr: tg.productNameAr ?? null,
      brandNameEn: tg.brandNameEn ?? null,
      brandNameAr: tg.brandNameAr ?? null,
      brandId: tgAny.wprBrandId ?? null,
      categoryId:
        tgAny.wprCategoryId ??
        (tgAny.wprApprovedTaxonomyId ? taxonomyIdToDeterministicUuid(tgAny.wprApprovedTaxonomyId) : null),
      approvedTaxonomyId: tgAny.wprApprovedTaxonomyId ?? null,
      eachSizeValue: tg.eachSizeValue ?? null,
      eachSizeUnit: normalizeMeasurementUnitCode(tg.eachSizeUnit),
      innerPackCount:
        tg.innerPackCount != null && Number.isInteger(Number(tg.innerPackCount)) && Number(tg.innerPackCount) > 0
          ? Number(tg.innerPackCount)
          : null,
      saleUnitType: tg.saleUnitType ? normalizeMeasurementUnitCode(tg.saleUnitType) : null,
      identityType: tgAny.wprIdentityType ?? null,
      identityQuality: tgAny.wprIdentityQuality ?? null,
      modelNumber: tgAny.wprModelNumber ?? null,
      packageForm: tgAny.wprPackageForm ?? null,
      packagingType: tgAny.wprPackagingType ?? null,
      attributes: tgAny.wprAttributes && typeof tgAny.wprAttributes === 'object' ? tgAny.wprAttributes : {},
      verificationStatus: 'candidate',
      verificationBasis,
      canonicalProductKey: canonicalKey,
      resolutionBatchId: tgAny.wprResolutionBatchId ?? null,
      existingMatchedProductId: null
    })
  }

  // Existing product missing categories
  const existingProductCategoryUpdates: WprRepairExistingProductCategoryPlan[] = []
  if (productCols.has('category_id')) {
    for (const [pid, tgt] of existingProductCategoryTargets.entries()) {
      const dbProd = dbProductsById.get(pid)
      if (dbProd && dbProd.is_active !== false && (dbProd.category_id == null || dbProd.category_id === '')) {
        existingProductCategoryUpdates.push({
          productId: pid,
          nameEn: dbProd.name_en ?? null,
          categoryId: tgt.categoryId,
          approvedTaxonomyId: tgt.approvedTaxonomyId
        })
      }
    }
  }

  // Existing offer_product_associations for matched offers
  const existingAssocsByOfferId = new Map<string, Set<string>>()
  if (hasOfferAssocTable && offerById.size > 0) {
    const assocRes = await client.query<{ offer_id: string; product_id: string; sub_item_ref: string | null }>(
      `SELECT offer_id::text, product_id::text, sub_item_ref
       FROM public.offer_product_associations
       WHERE offer_id::text = ANY($1::text[])`,
      [Array.from(offerById.keys())]
    )
    for (const ar of assocRes.rows || []) {
      const oid = String(ar.offer_id)
      const set = existingAssocsByOfferId.get(oid) || new Set<string>()
      set.add(`${ar.product_id}::${ar.sub_item_ref ? String(ar.sub_item_ref).trim() : ''}`)
      existingAssocsByOfferId.set(oid, set)
    }
  }

  const offerEnrichments: WprRepairOfferEnrichmentPlan[] = []
  const missingAssociationsToInsert: WprRepairMissingAssociationPlan[] = []

  for (const offer of offers) {
    const srcId = computeStableSourceOfferId(offer)
    const dbOffer = offerBySourceOfferId.get(srcId)
    if (!dbOffer?.id) continue
    const dbOfferId = String(dbOffer.id)
    const prop = manifest.proposals?.[offer.batchOfferKey]
    const wprRes = (prop as any)?.wprResolution as
      | {
          resBatchId?: string
          approvedTaxonomyId?: string | null
          associationQuality?: 'supported' | 'likely' | null
          scope?: string
          coverage?: string
          exactIdentityCandidate?: boolean
          exactComparisonAllowed?: boolean
          memberLinks?: WprMemberLinkRaw[]
        }
      | undefined
    if (!prop || !wprRes) continue

    const memberLinks = Array.isArray(wprRes.memberLinks) ? wprRes.memberLinks : []
    const scopeVal = wprRes.scope || 'single'
    const isMultiMember =
      memberLinks.length > 1 || ((scopeVal === 'assortment' || scopeVal === 'bundle') && memberLinks.length >= 1)

    const resolvedOfferTargetProductId: string | null = isMultiMember
      ? null
      : prop.decision === 'existing' && prop.matchedProductId
        ? String(prop.matchedProductId)
        : prop.decision === 'temporary' && prop.temporaryId
          ? resolvedProductIdByTempId.get(prop.temporaryId) ?? null
          : null

    const effTaxId = wprRes.approvedTaxonomyId || (prop as any)?.approvedTaxonomyId || null
    const effCatId =
      (prop as any)?.approvedCategoryId || (effTaxId ? taxonomyIdToDeterministicUuid(effTaxId) : null) || null

    const fieldsToUpdate: Record<string, unknown> = {}
    const previousValues: Record<string, unknown> = {}
    const queueIfMissing = (col: string, val: unknown) => {
      if (offerCols.has(col) && val !== null && val !== undefined && dbOffer[col] == null) {
        fieldsToUpdate[col] = val
        previousValues[col] = dbOffer[col] ?? null
      }
    }

      if (offerCols.has('product_id') && !isMultiMember && resolvedOfferTargetProductId && dbOffer.product_id == null) {
      queueIfMissing('product_id', Number(resolvedOfferTargetProductId))
      const targetMatchStatus = wprRes.exactComparisonAllowed ? 'verified_linked' : 'candidate_pending_review'
      if (offerCols.has('catalog_match_status') && dbOffer.catalog_match_status !== 'verified_linked' && dbOffer.catalog_match_status !== targetMatchStatus) {
        fieldsToUpdate.catalog_match_status = targetMatchStatus
        previousValues.catalog_match_status = dbOffer.catalog_match_status ?? null
      }
      queueIfMissing(
        'catalog_verification_basis',
        wprRes.associationQuality === 'supported' ? 'product_resolver_v2_supported' : 'product_resolver_v2_likely'
      )
    }

    const isSingleLinkedOffer = !isMultiMember && memberLinks.length > 0 && (wprRes.scope == null || wprRes.scope === 'single')
    if (offerCols.has('exception_category_id')) {
      if (!isSingleLinkedOffer) {
        queueIfMissing('exception_category_id', effCatId)
      }
    } else {
      queueIfMissing('category_id', effCatId)
    }
    queueIfMissing('approved_taxonomy_id', effTaxId)
    queueIfMissing('association_quality', wprRes.associationQuality ?? null)
    queueIfMissing('resolution_scope', wprRes.scope ?? null)
    queueIfMissing('resolution_coverage', wprRes.coverage ?? null)
    if (offerCols.has('exact_identity_candidate') && dbOffer.exact_identity_candidate == null) {
      fieldsToUpdate.exact_identity_candidate = Boolean(wprRes.exactIdentityCandidate)
      previousValues.exact_identity_candidate = null
    }
    queueIfMissing('resolution_batch_id', wprRes.resBatchId ?? null)
    queueIfMissing('source_identity_correction', memberLinks[0]?.sourceCorrection ?? null)

    if (Object.keys(fieldsToUpdate).length > 0) {
      offerEnrichments.push({
        batchOfferKey: offer.batchOfferKey,
        offerId: dbOfferId,
        sourceOfferId: srcId,
        titleEn: dbOffer.title_en ?? offer.titleEn ?? null,
        titleAr: dbOffer.title_ar ?? offer.titleAr ?? null,
        fieldsToUpdate,
        previousValues
      })
    }

    const existingSet = existingAssocsByOfferId.get(dbOfferId) || new Set<string>()
    const seenPlanKeys = new Set<string>()
    for (let idx = 0; idx < memberLinks.length; idx++) {
      const link = memberLinks[idx]
      const kind = resolveMemberKind(link)
      if (!kind) continue
      const tempKey = kind === 'new' ? link.reconciledTemporaryKey || (prop.decision === 'temporary' ? prop.temporaryId : null) : null
      const existingPid = kind === 'existing' && link.existingProductId ? String(link.existingProductId) : null
      const resolvedPid = existingPid || (tempKey ? resolvedProductIdByTempId.get(tempKey) || null : null)
      const rawSub = link.sub ?? link.subItemRef ?? null
      const effSubRef = rawSub ? String(rawSub).trim() : null
      const dedupKey = `${resolvedPid || `NEW:${tempKey}`}::${effSubRef || ''}`
      if (seenPlanKeys.has(dedupKey)) continue
      seenPlanKeys.add(dedupKey)
      if (resolvedPid && existingSet.has(`${resolvedPid}::${effSubRef || ''}`)) {
        continue
      }
      const linkTaxId = link.approvedTaxonomyId ?? effTaxId
      const linkCatId =
        link.approvedCategoryId ?? (linkTaxId ? taxonomyIdToDeterministicUuid(linkTaxId) : null) ?? effCatId
      missingAssociationsToInsert.push({
        batchOfferKey: offer.batchOfferKey,
        offerId: dbOfferId,
        sourceOfferId: srcId,
        productRefKind: kind,
        existingProductId: existingPid || resolvedPid,
        temporaryId: tempKey ?? null,
        memberOrder: idx + 1,
        isPrimary: !isMultiMember && memberLinks.length === 1,
        associationQuality: link.quality || wprRes.associationQuality || 'likely',
        resolutionScope: link.scope || wprRes.scope || 'unknown',
        resolutionCoverage: wprRes.coverage || 'complete',
        exactIdentityCandidate: Boolean(wprRes.exactIdentityCandidate),
        approvedTaxonomyId: linkTaxId,
        categoryId: linkCatId,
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
        resolutionBatchId: wprRes.resBatchId ?? null
      })
    }
  }

  const alreadyComplete =
    missingProductsToCreate.length === 0 &&
    existingProductCategoryUpdates.length === 0 &&
    offerEnrichments.length === 0 &&
    missingAssociationsToInsert.length === 0

  return {
    preview: {
      batchId,
      databaseContext: context,
      dryRun: true,
      alreadyComplete,
      missingProductsToCreate,
      existingProductCategoryUpdates,
      offerEnrichments,
      missingAssociationsToInsert,
      summary: {
        totalBatchOffersInspected: offers.length,
        missingProductsCount: missingProductsToCreate.length,
        existingProductCategoryUpdatesCount: existingProductCategoryUpdates.length,
        offerEnrichmentsCount: offerEnrichments.length,
        missingAssociationsCount: missingAssociationsToInsert.length
      }
    },
    offerCols,
    productCols,
    brandCols,
    pubOpCols,
    hasJournalTables,
    hasJournalSchemaVersionCol,
    hasOfferAssocTable,
    existingOfferRowById: offerById,
    existingProductRowById: dbProductsById
  }
}

export async function previewWprPublicationRepair(params: {
  batchId: string
  manifest: MatchingRunManifest
  offers: UnifiedBatchOffer[]
  context: DatabaseContext
  pgClient?: SqlQueryable
}): Promise<WprPublicationRepairPreview> {
  const owned = params.pgClient ? null : createGuardedPgClient(params.context)
  const client = params.pgClient || owned!
  if (owned) await owned.connect()
  try {
    const plan = await computeWprRepairPlan({
      client,
      batchId: params.batchId,
      manifest: params.manifest,
      offers: params.offers,
      context: params.context
    })
    return plan.preview
  } finally {
    if (owned) await owned.end().catch(() => {})
  }
}

export async function executeWprPublicationRepair(params: {
  batchId: string
  manifest: MatchingRunManifest
  offers: UnifiedBatchOffer[]
  context: DatabaseContext
  operatorId?: string
  pgClient?: SqlQueryable
  allowIsolatedTestDb?: boolean
  operatorAuthorizedProductionRepair?: boolean
  idempotencyKey?: string
  authorizedScope?: {
    expectedMissingProductsCount?: number
    expectedMissingProductTempIds?: string[]
    expectedExistingProductCategoryUpdatesCount?: number
    expectedOfferEnrichmentsCount?: number
    expectedMissingAssociationsCount?: number
    forbidNewBrands?: boolean
    verifyAllOffersPresent?: boolean
  }
}): Promise<WprPublicationRepairResult> {
  if (
    params.context === 'PRODUCTION_UI' &&
    !params.allowIsolatedTestDb &&
    params.operatorAuthorizedProductionRepair !== true &&
    process.env.WIFRAN_PRODUCTION_PUBLICATION_AUTHORIZED !== '1'
  ) {
    throw new Error(
      'PRODUCTION_REPAIR_BLOCKED: Executing repair against PRODUCTION_UI requires explicit owner authorization.'
    )
  }

  const owned = params.pgClient ? null : createGuardedPgClient(params.context)
  const client = params.pgClient || owned!
  if (owned) await owned.connect()

  let txStarted = false
  try {
    await client.query('BEGIN')
    txStarted = true

    const planState = await computeWprRepairPlan({
      client,
      batchId: params.batchId,
      manifest: params.manifest,
      offers: params.offers,
      context: params.context
    })
    const { preview, offerCols, productCols, brandCols, pubOpCols, hasJournalTables, hasJournalSchemaVersionCol, hasOfferAssocTable, existingOfferRowById } = planState

    if (params.authorizedScope) {
      const s = params.authorizedScope
      if (s.verifyAllOffersPresent && existingOfferRowById.size < params.offers.length) {
        throw new Error(
          `WPR_REPAIR_SCOPE_MISMATCH: Expected all ${params.offers.length} batch offers in public.offers, matched only ${existingOfferRowById.size}.`
        )
      }
      if (
        s.expectedMissingProductsCount !== undefined &&
        preview.summary.missingProductsCount !== s.expectedMissingProductsCount
      ) {
        throw new Error(
          `WPR_REPAIR_SCOPE_MISMATCH: Expected ${s.expectedMissingProductsCount} missing product(s), got ${preview.summary.missingProductsCount}.`
        )
      }
      if (s.expectedMissingProductTempIds) {
        const actualIds = preview.missingProductsToCreate.map((p) => p.temporaryId).sort()
        const expectedIds = [...s.expectedMissingProductTempIds].sort()
        if (JSON.stringify(actualIds) !== JSON.stringify(expectedIds)) {
          throw new Error(
            `WPR_REPAIR_SCOPE_MISMATCH: Expected missing product IDs [${expectedIds.join(', ')}], got [${actualIds.join(', ')}].`
          )
        }
      }
      if (
        s.expectedExistingProductCategoryUpdatesCount !== undefined &&
        preview.summary.existingProductCategoryUpdatesCount !== s.expectedExistingProductCategoryUpdatesCount
      ) {
        throw new Error(
          `WPR_REPAIR_SCOPE_MISMATCH: Expected ${s.expectedExistingProductCategoryUpdatesCount} existing product category update(s), got ${preview.summary.existingProductCategoryUpdatesCount}.`
        )
      }
      if (
        s.expectedOfferEnrichmentsCount !== undefined &&
        preview.summary.offerEnrichmentsCount !== s.expectedOfferEnrichmentsCount
      ) {
        throw new Error(
          `WPR_REPAIR_SCOPE_MISMATCH: Expected ${s.expectedOfferEnrichmentsCount} offer enrichment(s), got ${preview.summary.offerEnrichmentsCount}.`
        )
      }
      if (
        s.expectedMissingAssociationsCount !== undefined &&
        preview.summary.missingAssociationsCount !== s.expectedMissingAssociationsCount
      ) {
        throw new Error(
          `WPR_REPAIR_SCOPE_MISMATCH: Expected ${s.expectedMissingAssociationsCount} missing association(s), got ${preview.summary.missingAssociationsCount}.`
        )
      }
    }

    const payloadFp = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          batchId: params.batchId,
          context: params.context,
          missingProducts: preview.missingProductsToCreate.map((p) => p.temporaryId).sort(),
          missingCatUpdates: preview.existingProductCategoryUpdates.map((c) => `${c.productId}:${c.categoryId}`).sort(),
          offerEnrichments: preview.offerEnrichments.map((e) => `${e.offerId}:${Object.keys(e.fieldsToUpdate).sort().join(',')}`).sort(),
          missingAssocs: preview.missingAssociationsToInsert
            .map((a) => `${a.offerId}:${a.existingProductId || a.temporaryId}:${a.subItemRef || ''}`)
            .sort()
        })
      )
      .digest('hex')

    const idempotencyKey =
      params.idempotencyKey?.trim() ||
      `wpr_repair:${params.context}:${params.batchId}:${payloadFp.slice(0, 24)}`

    if (hasJournalTables) {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`idemp:${idempotencyKey}`])
      const existingOp = await client.query<Record<string, any>>(
        `SELECT * FROM public.publication_operations WHERE idempotency_key = $1 LIMIT 1`,
        [idempotencyKey]
      )
      if (existingOp.rows.length > 0 && ['completed', 'noop'].includes(existingOp.rows[0].status)) {
        await client.query('ROLLBACK')
        txStarted = false
        return {
          success: true,
          dryRun: false,
          idempotentReplay: true,
          noop: existingOp.rows[0].status === 'noop',
          publishOperationId: String(existingOp.rows[0].publish_operation_id),
          idempotencyKey,
          databaseContext: params.context,
          batchId: params.batchId,
          createdProductMap: {},
          createdProductsCount: Number(existingOp.rows[0].created_products_count || 0),
          createdBrandsCount: 0,
          existingProductCategoryUpdatesCount: 0,
          enrichedOffersCount: Number(existingOp.rows[0].updated_offers_count || 0),
          insertedAssociationsCount: 0,
          preview
        }
      }
    }

    if (preview.alreadyComplete) {
      await client.query('ROLLBACK')
      txStarted = false
      return {
        success: true,
        dryRun: false,
        idempotentReplay: false,
        noop: true,
        publishOperationId: null,
        idempotencyKey,
        databaseContext: params.context,
        batchId: params.batchId,
        createdProductMap: {},
        createdProductsCount: 0,
        createdBrandsCount: 0,
        existingProductCategoryUpdatesCount: 0,
        enrichedOffersCount: 0,
        insertedAssociationsCount: 0,
        preview
      }
    }

    const repairOpId = crypto.randomUUID()
    const targetRef = params.allowIsolatedTestDb
      ? 'isolated_local_pg'
      : params.context === 'PRODUCTION_UI'
        ? PRODUCTION_PROJECT_REF
        : DEVELOPMENT_PROJECT_REF

    if (hasJournalTables) {
      await client.query(
        `INSERT INTO public.publication_operations (
          publish_operation_id, idempotency_key, payload_fingerprint, target_project_ref,
          environment_context, batch_id, source_document_ids, operator_id, status,
          requested_offers_count, preflight_summary, undo_eligible,
          ${pubOpCols.has('journal_schema_version') ? 'journal_schema_version,' : ''}
          started_at
        ) VALUES ($1, $2, $3, $4, $5, $6, '[]'::jsonb, $7, 'in_progress', $8, $9::jsonb, false, ${
          pubOpCols.has('journal_schema_version') ? "'wifran.journal/2.0'," : ''
        } now())`,
        [
          repairOpId,
          idempotencyKey,
          payloadFp,
          targetRef,
          params.allowIsolatedTestDb ? 'ISOLATED_TEST' : params.context,
          params.batchId,
          params.operatorId || 'operator',
          preview.summary.totalBatchOffersInspected,
          JSON.stringify({
            repairMode: 'wpr_integrity_repair_r7',
            summary: preview.summary
          })
        ]
      )
      await client.query(`SELECT set_config('wifran.active_publish_operation_id', $1, true)`, [repairOpId])
    }

    const journalQueue: BatchJournalMutationEntry[] = []
    const createdProductMap: Record<string, string> = {}
    let createdBrandsCount = 0

    // 1. Resolve/create brands + insert missing WPR products
    const brandIdByNorm = new Map<string, string>()
    if (preview.missingProductsToCreate.length > 0 && brandCols.size > 0) {
      const brRes = await client.query<Record<string, any>>(
        `SELECT * FROM public.brands WHERE COALESCE(is_active, true) = true`
      )
      for (const b of brRes.rows || []) {
        if (b.normalized_key) brandIdByNorm.set(String(b.normalized_key).toLowerCase(), String(b.id))
        if (b.name_en) brandIdByNorm.set(normalizeBrandKey(String(b.name_en)), String(b.id))
      }
    }

    for (const mp of preview.missingProductsToCreate) {
      let effBrandId: string | null = mp.brandId
      const rawBrand = (mp.brandNameEn || mp.brandNameAr || '').trim()
      if (!effBrandId && rawBrand && !['unknown', 'unbranded', 'none', 'assorted'].includes(rawBrand.toLowerCase()) && productCols.has('brand_id') && brandCols.size > 0) {
        const nk = normalizeBrandKey(rawBrand)
        if (brandIdByNorm.has(nk)) {
          effBrandId = brandIdByNorm.get(nk)!
        } else if (params.authorizedScope?.forbidNewBrands) {
          throw new Error(`WPR_REPAIR_FORBIDDEN_BRAND_CREATE: Brand "${rawBrand}" is not active in public.brands and brand creation is forbidden.`)
        } else if (nk.length >= 2) {
          const slug = `${rawBrand.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'brand'}-${nk.slice(0, 4)}`
          const hasNormKey = brandCols.has('normalized_key')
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
            hasNormKey ? [rawBrand, mp.brandNameAr || rawBrand, slug, nk] : [rawBrand, mp.brandNameAr || rawBrand, slug]
          )
          if (insBr.rows[0]) {
            effBrandId = String(insBr.rows[0].id)
            brandIdByNorm.set(nk, effBrandId)
            if (insBr.rows[0]._was_inserted !== false) {
              createdBrandsCount++
              const { _was_inserted, ...cleanPost } = insBr.rows[0]
              journalQueue.push({
                tableName: 'brands',
                recordPk: effBrandId,
                mutationType: 'insert',
                preState: null,
                postState: cleanPost,
                reusedExisting: false,
                metadata: { reason: 'wpr_repair_brand_create', temporaryId: mp.temporaryId }
              })
            }
          }
        }
      }

      const fields: Array<[string, any, string?]> = [
        ['name_en', mp.nameEn],
        ['name_ar', mp.nameAr],
        ...(productCols.has('brand_name') ? [['brand_name', mp.brandNameEn] as [string, any, string?]] : []),
        ...(productCols.has('category_id') ? [['category_id', mp.categoryId, 'uuid'] as [string, any, string?]] : []),
        ...(productCols.has('brand_id') ? [['brand_id', effBrandId, 'uuid'] as [string, any, string?]] : []),
        ...(productCols.has('category_attributes') ? [['category_attributes', JSON.stringify(mp.attributes || {}), 'jsonb'] as [string, any, string?]] : []),
        ...(productCols.has('identity_type') ? [['identity_type', mp.identityType] as [string, any, string?]] : []),
        ...(productCols.has('identity_quality') ? [['identity_quality', mp.identityQuality] as [string, any, string?]] : []),
        ...(productCols.has('model_number') ? [['model_number', mp.modelNumber] as [string, any, string?]] : []),
        ...(productCols.has('package_form') ? [['package_form', mp.packageForm] as [string, any, string?]] : []),
        ...(productCols.has('packaging_type') ? [['packaging_type', mp.packagingType] as [string, any, string?]] : []),
        ...(productCols.has('resolution_source') ? [['resolution_source', 'wifran_product_resolver_v2'] as [string, any, string?]] : []),
        ...(productCols.has('resolution_batch_id') ? [['resolution_batch_id', mp.resolutionBatchId] as [string, any, string?]] : []),
        ...(productCols.has('canonical_product_key') ? [['canonical_product_key', mp.canonicalProductKey] as [string, any, string?]] : []),
        ['each_size_value', mp.eachSizeValue],
        ['each_size_unit', mp.eachSizeUnit],
        ['inner_pack_count', mp.innerPackCount],
        ['sale_unit_type', mp.saleUnitType],
        ...(productCols.has('moderation_status')
          ? [['moderation_status', 'clear'] as [string, any, string?]]
          : [
              ['verification_status', mp.verificationStatus] as [string, any, string?],
              ['verification_basis', mp.verificationBasis] as [string, any, string?],
              ['verified_by', null] as [string, any, string?]
            ])
      ]

      const colsSql = fields.map((f) => f[0]).join(', ')
      const valsSql = fields.map((f, i) => (f[2] ? `$${i + 1}::${f[2]}` : `$${i + 1}`)).join(', ')
      const insProd = await client.query<Record<string, any>>(
        `INSERT INTO public.products (${colsSql}) VALUES (${valsSql}) RETURNING *`,
        fields.map((f) => f[1])
      )
      const createdRow = insProd.rows[0]
      const permId = String(createdRow.id)
      createdProductMap[mp.temporaryId] = permId
      journalQueue.push({
        tableName: 'products',
        recordPk: permId,
        mutationType: 'insert',
        preState: null,
        postState: createdRow,
        reusedExisting: false,
        metadata: {
          reason: 'wpr_repair_missing_product',
          temporaryId: mp.temporaryId,
          newRef: mp.newRef
        }
      })
    }

    // 2. Apply any missing existing product category assignments
    let existingProductCategoryUpdatesCount = 0
    for (const cu of preview.existingProductCategoryUpdates) {
      const preRow = planState.existingProductRowById.get(cu.productId)
      const updRes = await client.query<Record<string, any>>(
        `UPDATE public.products SET category_id = $2::uuid, updated_at = now() WHERE id = $1 AND category_id IS NULL RETURNING *`,
        [Number(cu.productId), cu.categoryId]
      )
      if (updRes.rows[0]) {
        existingProductCategoryUpdatesCount++
        journalQueue.push({
          tableName: 'products',
          recordPk: cu.productId,
          mutationType: 'update',
          preState: preRow || { id: cu.productId, category_id: null },
          postState: updRes.rows[0],
          reusedExisting: false,
          metadata: { reason: 'wpr_repair_missing_product_category', approvedCategoryId: cu.categoryId }
        })
      }
    }

    // 3. Apply non-destructive WPR catalog/taxonomy/provenance enrichments on offers (never changing prices/dates)
    let enrichedOffersCount = 0
    for (const oe of preview.offerEnrichments) {
      const preRow = planState.existingOfferRowById.get(oe.offerId)
      const setClauses: string[] = []
      const setParams: any[] = [oe.offerId]
      const uuidCols = new Set(['category_id', 'exception_category_id', 'brand_id', 'exception_brand_id', 'last_publish_operation_id'])
      for (const [col, val] of Object.entries(oe.fieldsToUpdate)) {
        setParams.push(val)
        setClauses.push(`${col} = $${setParams.length}${uuidCols.has(col) ? '::uuid' : col === 'product_id' ? '::bigint' : ''}`)
      }
      if (offerCols.has('last_publish_operation_id')) {
        setParams.push(repairOpId)
        setClauses.push(`last_publish_operation_id = $${setParams.length}::uuid`)
      }
      const updRes = await client.query<Record<string, any>>(
        `UPDATE public.offers SET ${setClauses.join(', ')}, updated_at = now() WHERE id = $1::uuid RETURNING *`,
        setParams
      )
      if (updRes.rows[0]) {
        if (preRow) {
          const postRow = updRes.rows[0]
          const protectedCols = [
            'offer_price',
            'original_price',
            ...(offerCols.has('unit_price') ? ['unit_price', 'unit_price_unit'] : []),
            'promo_mechanic',
            'loyalty_requirement',
            'each_size_value',
            'each_size_unit',
            'inner_pack_count',
            'sale_unit_type',
            'source_id',
            'status'
          ]
          for (const col of protectedCols) {
            const beforeVal = preRow[col] == null ? null : String(preRow[col])
            const afterVal = postRow[col] == null ? null : String(postRow[col])
            if (beforeVal !== afterVal) {
              throw new Error(
                `WPR_REPAIR_COMMERCIAL_INVARIANT_VIOLATION: Trigger or update modified "${col}" on offer ${oe.offerId} (${beforeVal} -> ${afterVal}).`
              )
            }
          }
        }
        enrichedOffersCount++
        journalQueue.push({
          tableName: 'offers',
          recordPk: oe.offerId,
          mutationType: 'update',
          preState: preRow || null,
          postState: updRes.rows[0],
          reusedExisting: false,
          metadata: {
            reason: 'wpr_repair_offer_enrichment',
            batchOfferKey: oe.batchOfferKey
          }
        })
      }
    }

    // 4. Insert missing offer_product_associations rows
    let insertedAssociationsCount = 0
    if (hasOfferAssocTable && preview.missingAssociationsToInsert.length > 0) {
      const assocColRes = await client.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'offer_product_associations'`
      )
      const assocCols = new Set((assocColRes.rows || []).map((r) => r.column_name))
      const hasAssocCol = (c: string) => assocCols.size === 0 || assocCols.has(c)
      for (const ma of preview.missingAssociationsToInsert) {
        const resolvedPid =
          ma.existingProductId || (ma.temporaryId ? createdProductMap[ma.temporaryId] || null : null)
        if (!resolvedPid) {
          throw new Error(
            `WPR_REPAIR_MISSING_PRODUCT_RESOLUTION: Cannot insert association for offer ${ma.offerId} (${ma.batchOfferKey}) without resolved product_id.`
          )
        }
        const assocFieldEntries: Array<[string, any, string?]> = [
          ['offer_id', ma.offerId, 'uuid'],
          ['product_id', Number(resolvedPid), 'bigint'],
          ['member_order', ma.memberOrder],
          ['is_primary', ma.isPrimary],
          ['association_quality', ma.associationQuality],
          ...(hasAssocCol('resolution_scope') ? [['resolution_scope', ma.resolutionScope] as [string, any]] : []),
          ...(hasAssocCol('resolution_coverage') ? [['resolution_coverage', ma.resolutionCoverage] as [string, any]] : []),
          ['exact_identity_candidate', ma.exactIdentityCandidate],
          ...(hasAssocCol('approved_taxonomy_id') ? [['approved_taxonomy_id', ma.approvedTaxonomyId] as [string, any]] : []),
          ...(hasAssocCol('category_id') ? [['category_id', ma.categoryId, 'uuid'] as [string, any, string?]] : []),
          ['sub_item_ref', ma.subItemRef],
          ['sub_item_price', ma.subItemPrice],
          ['sub_item_title_en', ma.subItemTitleEn],
          ['sub_item_title_ar', ma.subItemTitleAr],
          ['sub_item_size_value', ma.subItemSizeValue],
          ['sub_item_size_unit', ma.subItemSizeUnit],
          ['sub_item_pack_count', ma.subItemPackCount],
          ['source_identity_correction', ma.sourceIdentityCorrection],
          ['resolution_note', ma.resolutionNote],
          ...(hasAssocCol('resolution_batch_id') ? [['resolution_batch_id', ma.resolutionBatchId] as [string, any]] : []),
          ...(hasAssocCol('publish_operation_id') ? [['publish_operation_id', repairOpId, 'uuid'] as [string, any, string?]] : [])
        ]
        const insColsSql = assocFieldEntries.map((f) => f[0]).join(', ')
        const insValsSql = assocFieldEntries
          .map((f, i) => `$${i + 1}${f[2] ? `::${f[2]}` : ''}`)
          .join(', ')
        const insAssoc = await client.query<Record<string, any>>(
          `INSERT INTO public.offer_product_associations (${insColsSql})
           VALUES (${insValsSql})
           ON CONFLICT (offer_id, product_id, COALESCE(sub_item_ref, '')) DO NOTHING
           RETURNING *`,
          assocFieldEntries.map((f) => f[1])
        )
        if (insAssoc.rows[0]) {
          insertedAssociationsCount++
          journalQueue.push({
            tableName: 'offer_product_associations',
            recordPk: String(insAssoc.rows[0].id),
            mutationType: 'insert',
            preState: null,
            postState: insAssoc.rows[0],
            reusedExisting: false,
            metadata: {
              reason: 'wpr_repair_missing_association',
              batchOfferKey: ma.batchOfferKey,
              offerId: ma.offerId,
              productId: String(resolvedPid),
              resolutionBatchId: ma.resolutionBatchId ?? null,
              sourceIdentityCorrection: ma.sourceIdentityCorrection ?? null
            }
          })
        }
      }
    }

    const totalMutations =
      Object.keys(createdProductMap).length +
      createdBrandsCount +
      existingProductCategoryUpdatesCount +
      enrichedOffersCount +
      insertedAssociationsCount
    const isNoop = totalMutations === 0

    if (hasJournalTables) {
      if (journalQueue.length > 0) {
        await recordJournalMutationsBatch({
          client,
          publishOperationId: repairOpId,
          sequenceNo: 1,
          hasSchemaVersionCol: hasJournalSchemaVersionCol,
          skipSequenceLookup: true,
          entries: journalQueue
        })
      }
      await client.query(
        `UPDATE public.publication_operations
         SET status = $2,
             updated_offers_count = $3,
             created_products_count = $4,
             undo_eligible = $5,
             completed_at = now(),
             updated_at = now()
         WHERE publish_operation_id = $1`,
        [
          repairOpId,
          isNoop ? 'noop' : 'completed',
          enrichedOffersCount,
          Object.keys(createdProductMap).length,
          !isNoop
        ]
      )
    }

    await client.query('COMMIT')
    txStarted = false

    return {
      success: true,
      dryRun: false,
      idempotentReplay: false,
      noop: isNoop,
      publishOperationId: repairOpId,
      idempotencyKey,
      databaseContext: params.context,
      batchId: params.batchId,
      createdProductMap,
      createdProductsCount: Object.keys(createdProductMap).length,
      createdBrandsCount,
      existingProductCategoryUpdatesCount,
      enrichedOffersCount,
      insertedAssociationsCount,
      preview
    }
  } catch (err) {
    if (txStarted) {
      await client.query('ROLLBACK').catch(() => {})
    }
    throw err
  } finally {
    if (owned) await owned.end().catch(() => {})
  }
}
