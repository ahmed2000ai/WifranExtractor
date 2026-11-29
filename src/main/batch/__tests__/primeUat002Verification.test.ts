import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { BatchOrchestrationService } from '../batchOrchestrationService';
import { summarizeBatchReviewTriage } from '../../../shared/utils/reviewTriageClassifier';

describe('PRIME UAT-002 Offline Verification', () => {
  const draftPath = path.resolve('Extracts/prime-supermarket-471805961-jeddah/staged-draft.json');
  const backupDir = path.resolve('Extracts/prime-supermarket-471805961-jeddah/backup_uat002');

  it('1. Confirms backup directory exists and contains original files and backup manifest', () => {
    expect(fs.existsSync(backupDir)).toBe(true);
    expect(fs.existsSync(path.join(backupDir, 'staged-draft.json.orig'))).toBe(true);
    expect(fs.existsSync(path.join(backupDir, 'backup_manifest.json'))).toBe(true);
  });

  it('2. Confirms active item count is 26 and archival parents count is 2', () => {
    const draft = JSON.parse(fs.readFileSync(draftPath, 'utf8'));
    expect(draft.items).toHaveLength(26);
    expect(draft.archivalParents).toHaveLength(2);
  });

  it('3. Confirms prefilled header dates and geographic default scope', () => {
    const draft = JSON.parse(fs.readFileSync(draftPath, 'utf8'));
    expect(draft.header.validFrom).toBe('2026-11-16');
    expect(draft.header.validTo).toBe('2026-11-30');
    expect(draft.header.locationScope).toBe('national');
    expect(draft.header.supermarketId).toBeNull();
    expect(draft.header.headerModifiedByOperator).toBe(false);
  });

  it('4. Confirms p002_010 is reconciled and p002_011 remains quarantined', () => {
    const draft = JSON.parse(fs.readFileSync(draftPath, 'utf8'));
    const p10 = draft.items.find((i: any) => i.id === 'leaflet-001_p002_010');
    const p11 = draft.items.find((i: any) => i.id === 'leaflet-001_p002_011');

    expect(p10).toBeDefined();
    expect(p10.blockingErrors).toHaveLength(0);
    expect(p10.conflictCodes).toHaveLength(0);
    expect(p10.status).toBe('ready');

    expect(p11).toBeDefined();
    expect(p11.status).toBe('pending');
    expect(p11.conflictCodes).toContain('EN_AR_WEIGHT_VOLUME_CONFLICT');
    expect(p11.blockingErrors.length).toBeGreaterThan(0);
  });

  it('5. Confirms Gesas decomposed into 2 children with correct pricing and parent link', () => {
    const draft = JSON.parse(fs.readFileSync(draftPath, 'utf8'));
    const g1 = draft.items.find((i: any) => i.id === 'leaflet-001_p002_005::s01');
    const g2 = draft.items.find((i: any) => i.id === 'leaflet-001_p002_005::s02');

    expect(g1).toBeDefined();
    expect(g1.priceAfter).toBe(6.95);
    expect(g1.sizeOrWeight).toBe('350g');
    expect(g1.parentSourceOfferId).toBe('leaflet-001_p002_005');

    expect(g2).toBeDefined();
    expect(g2.priceAfter).toBe(9.95);
    expect(g2.sizeOrWeight).toBe('700g');
    expect(g2.parentSourceOfferId).toBe('leaflet-001_p002_005');
  });

  it('6. Confirms Alzook decomposed into 4 children with correct prices', () => {
    const draft = JSON.parse(fs.readFileSync(draftPath, 'utf8'));
    const a1 = draft.items.find((i: any) => i.id === 'leaflet-001_p004_004::s01');
    const a2 = draft.items.find((i: any) => i.id === 'leaflet-001_p004_004::s02');
    const a3 = draft.items.find((i: any) => i.id === 'leaflet-001_p004_004::s03');
    const a4 = draft.items.find((i: any) => i.id === 'leaflet-001_p004_004::s04');

    expect(a1.priceAfter).toBe(2.95);
    expect(a1.sizeOrWeight).toBe('80g');
    expect(a1.variantOrFlavor).toBe('Flakes');

    expect(a2.priceAfter).toBe(2.95);
    expect(a2.sizeOrWeight).toBe('80g');
    expect(a2.variantOrFlavor).toBe('Chunk');

    expect(a3.priceAfter).toBe(4.95);
    expect(a3.sizeOrWeight).toBe('160g');
    expect(a3.variantOrFlavor).toBe('Flakes');

    expect(a4.priceAfter).toBe(4.95);
    expect(a4.sizeOrWeight).toBe('160g');
    expect(a4.variantOrFlavor).toBe('Chunk');
  });

  it('7. Confirms step 3 dynamic review triage reflects unverified retailer (25 NeedsReview, 1 Blocked)', async () => {
    const batchOrch = new BatchOrchestrationService();
    const offers = await batchOrch.getUnifiedBatchOffers('batch-2026-11-21T23-57-41-3492ce');
    expect(offers).toHaveLength(26);

    const triage = summarizeBatchReviewTriage({ offers, manifest: null });
    expect(triage.total).toBe(26);
    expect(triage.blockedCount).toBe(1);
    expect(triage.needsReviewCount).toBe(25);
    expect(triage.readyCount).toBe(0);
  });
});
