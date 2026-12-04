import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  selectOffersForRecovery,
  executeHydrogenHighRecovery
} from '../../ocr/exceptionRecoveryService'
import {
  extractSelectedBranchRestriction,
  resolveSafeGeographicScope
} from '../../metadata/leafletMetadataService'
import { GeminiCostLedgerService } from '../../ocr/geminiCostLedgerService'
import type { UnifiedBatchOffer } from '../../../shared/types/batchExtraction'

function makeOffer(overrides: Partial<UnifiedBatchOffer>): UnifiedBatchOffer {
  return {
    batchOfferKey: 'b1::l1::1::l1_p001_001',
    batchId: 'b1',
    leafletId: 'l1',
    sourcePage: 1,
    sourceOfferId: 'l1_p001_001',
    supermarketId: 'sm-carrefour',
    supermarketName: 'Carrefour',
    locationScope: 'city',
    locationLabel: 'Jeddah',
    cityId: 'a6f7b140-0002-4444-a000-000000000002',
    regionId: null,
    offerStartDate: '2026-12-01',
    offerEndDate: '2026-12-10',
    currency: 'SAR',
    metadataVerified: true,
    metadataStatus: 'operator_verified',
    titleEn: 'Gala Apple',
    titleAr: 'تفاح جالا',
    brand: 'Unknown',
    brandEn: null,
    brandAr: null,
    promoPrice: 6.95,
    originalPrice: 9.95,
    each_size_value: 1,
    each_size_unit: 'kg',
    inner_pack_count: 1,
    sale_unit_type: 'kg',
    total_content_value: 1,
    total_content_unit: 'kg',
    offerCardCropPath: 'fake/crop.webp',
    status: 'ready_for_publication',
    confidence: 'high',
    category: 'grocery',
    ...overrides
  } as UnifiedBatchOffer
}

describe('WIFRAN — Carrefour Recovery, Circuit Breaker, Geo Scope & Financial Continuity', () => {
  let tmpRoot: string

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wifran-carrefour-safety-'))
  })

  afterEach(() => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    } catch {}
  })

  it('1. Skips loose unbranded fruit/veg and identity-only unmatched offers from paid Hydrogen recovery, selecting only genuine commercial conflicts', () => {
    const looseFruit = makeOffer({
      batchOfferKey: 'b1::l1::1::l1_p001_002',
      sourceOfferId: 'l1_p001_002',
      titleEn: 'APPLE GALA PER KG - TURKEY',
      brand: 'Unknown'
    })
    const identityOnlyUnmatched = makeOffer({
      batchOfferKey: 'b1::l1::1::l1_p001_003',
      sourceOfferId: 'l1_p001_003',
      titleEn: 'Sunbulah Garden Peas 800g',
      brand: 'Sunbulah',
      each_size_value: 800,
      each_size_unit: 'g',
      sale_unit_type: 'pack',
      total_content_value: 800,
      total_content_unit: 'g'
    })
    const commercialConflict = makeOffer({
      batchOfferKey: 'b1::l1::6::l1_p006_007',
      sourceOfferId: 'l1_p006_007',
      titleEn: 'Beef burger fresh',
      brand: 'Haboor',
      each_size_value: null,
      each_size_unit: null,
      conflictCodes: ['PACKAGING_SEMANTICS_AMBIGUOUS'],
      blockingErrors: ['Pack quantity vs promotional purchase quantity cannot be disambiguated from available evidence.']
    })

    const sel = selectOffersForRecovery({
      offers: [looseFruit, identityOnlyUnmatched, commercialConflict],
      manifest: null
    })

    expect(sel.candidates.map((c) => c.sourceOfferId)).toEqual(['l1_p006_007'])
    expect(sel.skippedNeedsReviewCount + sel.skippedReadyCount).toBe(2)
  })

  it('2. Budget-prevented recovery returns budgetPrevented=true with 0 recorded attempts; circuit breaker routes 503s to mocked Vertex fallback', async () => {
    const ledgerSvc = new GeminiCostLedgerService(tmpRoot)
    const imgPath = path.join(tmpRoot, 'crop.webp')
    fs.writeFileSync(imgPath, Buffer.from('fake-webp'))
    const offer = makeOffer({
      batchOfferKey: 'b1::l1::6::l1_p006_007',
      sourceOfferId: 'l1_p006_007',
      conflictCodes: ['PACKAGING_SEMANTICS_AMBIGUOUS']
    })

    // Exhaust $2.50 budget with a reservation
    ledgerSvc.reserveLeafletBudget({
      batchId: 'b-cap',
      estimatedCostUsd: 2.49,
      operationName: 'prior_work',
      leafletId: 'l1',
      fileFingerprint: 'fp-cap',
      pageNumber: 1,
      isPrimaryB1: true
    })

    const budgetRes = await executeHydrogenHighRecovery(offer, imgPath, ['PACKAGING_SEMANTICS_AMBIGUOUS'], {
      batchId: 'b-cap',
      leafletId: 'l1',
      fileFingerprint: 'fp-cap',
      explicitLedgerPath: ledgerSvc.resolveLedgerPath('b-cap'),
      customClient: { models: { generateContent: async () => { throw new Error('should not be called') } } }
    })

    expect(budgetRes.resolved).toBe(false)
    expect(budgetRes.budgetPrevented).toBe(true)
    expect(budgetRes.recordedAttemptRequestIds).toEqual([])

    // Mock circuit-breaker open -> bypasses primary Gemini Developer API and routes straight to Vertex fallback
    let primaryCalled = false
    let vertexCalled = false
    const fbRes = await executeHydrogenHighRecovery(offer, imgPath, ['PACKAGING_SEMANTICS_AMBIGUOUS'], {
      allowVertexStandardFallback: true,
      skipPrimaryOnCircuitOpen: true,
      customClient: {
        models: {
          generateContent: async () => {
            primaryCalled = true
            throw new Error('503 UNAVAILABLE')
          }
        }
      },
      customVertexClient: {
        models: {
          generateContent: async () => {
            vertexCalled = true
            const payload = JSON.stringify({ brand_en: 'Haboor', brand_ar: 'هابور', product_name_en: 'Beef Burger', product_name_ar: 'برجر لحم', variants: ['Regular'], packaging: { sale_unit: 'pack', inner_pack_count: 2, each_inner_pack_size: 100, total_box_net_weight: 200, unit: 'g' }, pricing: { price_after: 10, price_before: 12, currency: 'SAR', price_is_per: 'pack' }, promo_badge: null, evidence_quote: '2 x 100g 10 SAR', confidence: 'high' })
            return {
              text: payload,
              candidates: [{ finishReason: 'STOP', content: { parts: [{ text: payload }] } }],
              usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 }
            }
          }
        }
      }
    })

    expect(primaryCalled).toBe(false)
    expect(vertexCalled).toBe(true)
    expect(fbRes.providerUsed).toBe('vertex_ai')
    expect(fbRes.resolved).toBe(true)
  })

  it('3. Preserves Page 68 selected-branch restriction and blocks silent broadening to National scope', () => {
    const p68Banner =
      'OFFERS ARE AVAILABLE ONLY AT SELECTED CARREFOUR BRANCHES: RIYADH GRANADA, KHURAIS, TALA MALL, RIYADH PARK, SONDOS, WEST AVENUE, RASHID MALL MADINAH, RASHID MALL KHOBAR, FLAMINGO JEDDAH, AND AL JOUF.'
    const restriction = extractSelectedBranchRestriction([p68Banner])
    expect(restriction.hasSelectedBranchRestriction).toBe(true)
    expect(restriction.branches).toContain('FLAMINGO JEDDAH')
    expect(restriction.branches.length).toBe(10)

    const blockedNational = resolveSafeGeographicScope({
      requestedScope: 'national',
      branchRestriction: restriction
    })
    expect(blockedNational.locationScope).toBeNull()
    expect(blockedNational.scopeBlockedReason).toMatch(/SELECTED_BRANCH_RESTRICTION_PREVENTS_NATIONAL_SCOPE/)

    const allowedCity = resolveSafeGeographicScope({
      requestedScope: 'city',
      branchRestriction: restriction
    })
    expect(allowedCity.locationScope).toBe('city')
    expect(allowedCity.scopeBlockedReason).toBeNull()
  })
})
