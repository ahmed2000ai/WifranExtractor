import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { WPR_TAXONOMY_SHA256, WPR_TAXONOMY_VERSION } from '../../shared/types/productResolutionV2'

export interface ApprovedTaxonomyCategory {
  category_unique_id: string
  parent_category_unique_id: string | null
  category_name: string
  category_name_ar: string
}

interface TaxonomyAssetJson {
  taxonomy_version: string
  taxonomy_id: string
  main_category_count: number
  subcategory_count: number
  categories: ApprovedTaxonomyCategory[]
}

let cachedBytes: Buffer | null = null
let cachedParsed: TaxonomyAssetJson | null = null
let cachedMap: Map<string, ApprovedTaxonomyCategory> | null = null

function resolveTaxonomyFilePath(): string {
  const candidates = [
    path.resolve(process.cwd(), 'resources', 'wifran_product_taxonomy_v1.0.json'),
    path.resolve(__dirname, '..', '..', '..', 'resources', 'wifran_product_taxonomy_v1.0.json'),
    path.resolve(__dirname, '..', '..', 'resources', 'wifran_product_taxonomy_v1.0.json'),
    path.resolve(
      process.cwd(),
      'WPR-006A-Handoff',
      'WPR-006A',
      'reference',
      'wifran-product-resolver',
      'assets',
      'categories.json'
    )
  ]
  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  throw new Error(
    `TAXONOMY_ASSET_MISSING: Could not locate immutable wifran_product_taxonomy_v1.0.json in ${candidates.join(', ')}`
  )
}

export function getApprovedTaxonomyRawBytes(): Buffer {
  if (cachedBytes) return cachedBytes
  const filePath = resolveTaxonomyFilePath()
  const buf = fs.readFileSync(filePath)
  const sha = crypto.createHash('sha256').update(buf).digest('hex')
  if (sha !== WPR_TAXONOMY_SHA256) {
    throw new Error(
      `TAXONOMY_SHA256_MISMATCH: Expected ${WPR_TAXONOMY_SHA256}, got ${sha} from ${filePath}. Approved taxonomy must never be modified.`
    )
  }
  cachedBytes = buf
  return buf
}

export function getApprovedTaxonomyData(): TaxonomyAssetJson {
  if (cachedParsed) return cachedParsed
  const parsed = JSON.parse(getApprovedTaxonomyRawBytes().toString('utf8')) as TaxonomyAssetJson
  if (parsed.taxonomy_version !== WPR_TAXONOMY_VERSION || !Array.isArray(parsed.categories) || parsed.categories.length !== 175) {
    throw new Error('TAXONOMY_CORRUPT: Expected Approved Product Taxonomy v1.0 with 175 categories.')
  }
  cachedParsed = parsed
  return parsed
}

export function getApprovedTaxonomyMap(): Map<string, ApprovedTaxonomyCategory> {
  if (cachedMap) return cachedMap
  const m = new Map<string, ApprovedTaxonomyCategory>()
  for (const c of getApprovedTaxonomyData().categories) {
    m.set(c.category_unique_id, c)
  }
  cachedMap = m
  return m
}

export function isApprovedTaxonomyId(catId: string | null | undefined): boolean {
  if (!catId || typeof catId !== 'string') return false
  return getApprovedTaxonomyMap().has(catId)
}

export function getTaxonomyAncestorChain(catId: string): string[] {
  const m = getApprovedTaxonomyMap()
  const chain: string[] = []
  let cur: string | null | undefined = catId
  while (cur) {
    const node = m.get(cur)
    if (!node) break
    chain.push(cur)
    cur = node.parent_category_unique_id
  }
  return chain
}

export function getCommonTaxonomyCategory(values: Array<string | null | undefined>): string | null {
  if (values.length === 0 || values.some((v) => !v)) return null
  const chains = values.map((v) => getTaxonomyAncestorChain(v!))
  if (chains.some((c) => c.length === 0)) return null
  return chains[0].find((id) => chains.every((c) => c.includes(id))) ?? null
}

/**
 * Computes deterministic UUID for an approved Taxonomy v1.0 category_unique_id
 * matching Migration 022 seed IDs.
 */
export function taxonomyIdToDeterministicUuid(taxonomyId: string): string {
  const hex = crypto.createHash('md5').update(`wifran:taxonomy:1.0:${taxonomyId}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

/**
 * Deterministic narrow named-product category precedence rules matching quality_rules.py.
 */
export function getExpectedPrecedenceTaxonomyId(params: {
  nameEn?: string | null
  nameAr?: string | null
}): string | null {
  const normText = (v?: string | null): string => {
    if (!v || typeof v !== 'string') return ''
    return v
      .normalize('NFKC')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f\u064B-\u065F\u0670]/g, '')
      .replace(/ـ/g, '')
      .replace(/[أإآ]/g, 'ا')
      .replace(/ى/g, 'ي')
      .replace(/ؤ/g, 'و')
      .replace(/ئ/g, 'ي')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim()
  }
  const n = normText(params.nameEn)
  const ar = normText(params.nameAr)
  if (['pretzel pieces', 'pretzel snacks', 'pretzel bites'].includes(n)) return 'CAT-0010-001'
  if (
    ['butter analogue', 'butter analog', 'butter substitute', 'cheese analogue', 'cheese analog', 'cheese substitute', 'cream analogue', 'cream analog'].includes(n) ||
    ['شبيه زبده', 'شبيه الزبده', 'بديل الزبده', 'شبيه جبنه', 'شبيه الجبنه', 'شبيه زبدة', 'شبيه الزبدة', 'بديل الزبدة', 'شبيه جبنة', 'شبيه الجبنة'].includes(ar)
  ) {
    return 'CAT-0003-011'
  }
  if (['evaporated milk', 'sweetened condensed milk', 'condensed milk', 'full cream evaporated milk'].includes(n)) {
    return 'CAT-0003-001'
  }
  if (['breaded fish fillets', 'breaded fish fillet', 'breaded fish fingers', 'breaded fish sticks'].includes(n)) {
    return 'CAT-0002-005'
  }
  if (['breaded shrimp', 'breaded shrimps', 'breaded prawns', 'breaded prawn', 'breaded shrimp regular', 'breaded shrimp spicy'].includes(n)) {
    return 'CAT-0002-006'
  }
  if (['chicken nuggets', 'chicken strips', 'chicken fingers', 'breaded chicken strips', 'breaded chicken nuggets', 'chicken burger patties', 'chicken popcorn'].includes(n)) {
    return 'CAT-0002-007'
  }
  if (['buffalo meat', 'young buffalo meat', 'buffalo veal'].includes(n)) {
    return 'CAT-0002'
  }
  return null
}

export function isNonGroceryTaxonomyId(taxonomyId: string | null | undefined): boolean {
  if (!taxonomyId) return false
  return /^CAT-00(16|17|18|19|20|21)/.test(taxonomyId)
}
