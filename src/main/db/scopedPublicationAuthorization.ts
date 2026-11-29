/**
 * Single-Use Scoped Publication Authorization Store
 *
 * Ensures that read-only preflight inspection NEVER permanently authorizes writes,
 * and that explicit "Confirm & Publish" authorization is strictly bound to:
 * - batchId
 * - targetContext (PRODUCTION_UI vs DEVELOPMENT_TEST)
 * - targetProjectRef
 * - selected & eligible offers + approved updates/overrides + DB reconciliation snapshot
 * - single-use execution (immediately invalidated upon consumption or cancellation)
 */

import * as crypto from 'crypto'
import type { DatabaseContext } from './databaseEnvironmentResolver'
import type { CatalogPublicationPreflightResult } from '../../shared/types/catalogMatching'

export interface ScopedPublicationAuthorizationRecord {
  token: string
  batchId: string
  targetContext: DatabaseContext
  projectRef: string
  scopeDigest: string
  issuedAt: number
  used: boolean
}

export function computePublicationScopeDigest(params: {
  batchId: string
  targetContext: DatabaseContext
  projectRef: string
  preflight: CatalogPublicationPreflightResult
  selectedOfferKeys?: string[] | null
  approvedUpdateSourceIds?: string[] | null
  overrideConflictSourceIds?: string[] | null
  allowExpiredForDevTest?: boolean
}): string {
  const payload = {
    batchId: params.batchId,
    targetContext: params.targetContext,
    projectRef: params.projectRef,
    eligibleOfferKeys: [...(params.preflight.eligibleOfferKeys || [])].sort(),
    selectedOfferKeys:
      params.selectedOfferKeys && params.selectedOfferKeys.length > 0
        ? [...params.selectedOfferKeys].sort()
        : null,
    alreadyPublishedOfferKeys: [...(params.preflight.alreadyPublishedOfferKeys || [])].sort(),
    approvedUpdateSourceIds: [...(params.approvedUpdateSourceIds || [])].sort(),
    overrideConflictSourceIds: [...(params.overrideConflictSourceIds || [])].sort(),
    allowExpiredForDevTest: Boolean(params.allowExpiredForDevTest),
    reconciliation: params.preflight.reconciliationSummary
      ? {
          newCount: params.preflight.reconciliationSummary.newCount,
          alreadyPublishedCount: params.preflight.reconciliationSummary.alreadyPublishedCount,
          updateCandidateCount: params.preflight.reconciliationSummary.updateCandidateCount,
          duplicateConflictCount: params.preflight.reconciliationSummary.duplicateConflictCount,
          entries: (params.preflight.reconciliationSummary.entries || [])
            .map((e) => `${e.sourceOfferId}:${e.classification}:${e.existingOfferId || ''}`)
            .sort()
        }
      : null
  }
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

export class ScopedPublicationAuthorizationStore {
  private records = new Map<string, ScopedPublicationAuthorizationRecord>()
  private readonly ttlMs: number

  constructor(ttlMs = 15 * 60 * 1000) {
    this.ttlMs = ttlMs
  }

  public issue(params: {
    batchId: string
    targetContext: DatabaseContext
    projectRef: string
    scopeDigest: string
  }): ScopedPublicationAuthorizationRecord {
    this.pruneExpired()
    const token = `pubauth_${Date.now()}_${crypto.randomBytes(12).toString('hex')}`
    const rec: ScopedPublicationAuthorizationRecord = {
      token,
      batchId: params.batchId,
      targetContext: params.targetContext,
      projectRef: params.projectRef,
      scopeDigest: params.scopeDigest,
      issuedAt: Date.now(),
      used: false
    }
    this.records.set(token, rec)
    return rec
  }

  public consumeAndValidate(params: {
    token: string | undefined | null
    batchId: string
    targetContext: DatabaseContext
    freshProjectRef: string
    freshScopeDigest: string
  }): ScopedPublicationAuthorizationRecord {
    this.pruneExpired()
    if (!params.token || typeof params.token !== 'string') {
      throw new Error(
        'PUBLICATION_AUTHORIZATION_REQUIRED: Missing explicit confirmation token. Run preflight and confirm publication first.'
      )
    }
    const rec = this.records.get(params.token)
    if (!rec || rec.used) {
      throw new Error(
        'PUBLICATION_AUTHORIZATION_INVALID: Publication confirmation is missing, expired, or has already been consumed. Re-run preflight and confirm again.'
      )
    }
    if (rec.batchId !== params.batchId) {
      throw new Error(
        `PUBLICATION_SCOPE_MISMATCH: Confirmation was issued for batch "${rec.batchId}", not "${params.batchId}". Re-run preflight for the current batch.`
      )
    }
    if (rec.targetContext !== params.targetContext) {
      this.records.delete(params.token)
      throw new Error(
        `PUBLICATION_TARGET_MISMATCH: Target database changed from ${rec.targetContext} to ${params.targetContext}. Stale confirmation invalidated; re-run preflight.`
      )
    }
    if (rec.projectRef !== params.freshProjectRef || rec.scopeDigest !== params.freshScopeDigest) {
      this.records.delete(params.token)
      throw new Error(
        'STALE_CONFIRMATION_INVALIDATED: Selected offers, reconciliation state, or target database changed since preflight. Please re-run preflight and confirm again.'
      )
    }
    rec.used = true
    return rec
  }

  public invalidate(token: string | undefined | null): boolean {
    if (!token) return false
    return this.records.delete(token)
  }

  public clearAll(): void {
    this.records.clear()
  }

  private pruneExpired(): void {
    const cutoff = Date.now() - this.ttlMs
    for (const [k, v] of this.records.entries()) {
      if (v.issuedAt < cutoff) {
        this.records.delete(k)
      }
    }
  }
}

export const sharedScopedPublicationAuthorizationStore = new ScopedPublicationAuthorizationStore()
