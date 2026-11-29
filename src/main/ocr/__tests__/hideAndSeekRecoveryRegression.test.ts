import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { deterministicOfferRepair } from '../exceptionRecoveryService';

describe('Mandatory Hide&Seek Bourbon Recovery Regression (leaflet-001_p014_009)', () => {
  const stagedDraftBackupPath = path.resolve('Extracts/lulu-hypermarket-63803769-jeddah/staged-draft.json.bak');
  const stagedDraftPath = path.resolve('Extracts/lulu-hypermarket-63803769-jeddah/staged-draft.json');
  const baselineDraftPath = fs.existsSync(stagedDraftBackupPath) ? stagedDraftBackupPath : stagedDraftPath;
  const staged = JSON.parse(fs.readFileSync(baselineDraftPath, 'utf8'));
  const originalBourbonOffer = staged.items.find(
    (it: any) => it.id === 'leaflet-001_p014_009' || it.sourceOfferId === 'leaflet-001_p014_009'
  );

  it('locates the original Bourbon offer with its erroneous 3,240g total content baseline', () => {
    expect(originalBourbonOffer).toBeDefined();
    expect(originalBourbonOffer.id).toBe('leaflet-001_p014_009');
    expect(originalBourbonOffer.sizeOrWeight).toBe('6x540g');
    // Original erroneous baseline was 6 * 540 = 3240g
    expect(originalBourbonOffer.total_content_value).toBe(3240);
  });

  it('deterministically repairs the offer to represent 540g total box weight and 6 inner packs of 90g', () => {
    const repairResult = deterministicOfferRepair(originalBourbonOffer);

    expect(repairResult.resolved).toBe(true);
    expect(repairResult.rulesApplied).toContain('inner_pack_vs_total_box_weight_corrected');

    const repaired = repairResult.repairedOffer;

    // 1. Total box content must be 540g (NOT 3,240g)
    expect(repaired.total_content_value).toBe(540);
    expect(repaired.total_content_unit).toBe('g');

    // 2. Six inner packs
    expect(repaired.inner_pack_count).toBe(6);

    // 3. 90g per inner pack mathematically derived (540g / 6 = 90g)
    expect(repaired.each_size_value).toBe(90);
    expect(repaired.each_size_unit).toBe('g');

    // 4. One retail box for SAR 12.99
    expect(repaired.sale_unit_type).toBe('box');
    expect(repaired.priceAfter).toBe(12.99);

    // 5. Explicit Chocolate & Vanilla variants
    expect(repaired.assortment_status).toBe('explicit_assortment');
    expect(repaired.variants).toContain('Chocolate');
    expect(repaired.variants).toContain('Vanilla');

    // 6. Mathematical and semantic consistency
    // inner_pack_count * each_size_value == total_content_value
    expect(repaired.inner_pack_count * repaired.each_size_value).toBe(repaired.total_content_value);

    // 7. Audit trail records previous values and reason
    const weightAudit = repairResult.auditTrail.find((a) => a.field === 'total_content_value');
    expect(weightAudit).toBeDefined();
    expect(weightAudit?.previousValue).toBe(3240);
    expect(weightAudit?.newValue).toBe(540);

    const innerAudit = repairResult.auditTrail.find((a) => a.field === 'inner_pack_count');
    expect(innerAudit).toBeDefined();
    expect(innerAudit?.newValue).toBe(6);

    const eachAudit = repairResult.auditTrail.find((a) => a.field === 'each_size_value');
    expect(eachAudit).toBeDefined();
    expect(eachAudit?.newValue).toBe(90);

    // 8. Original operator edits preserved
    expect(repaired.isOperatorModified).toBe(true);
    expect(repaired.operatorEditedFields).toContain('titleEn');
    expect(repaired.operatorEditedFields).toContain('brand');

    // 9. Status upgraded from pending to ready with zero quarantine reasons
    expect(repaired.status).toBe('ready');
    expect(repaired.canonical.reconciled_v3.evidence_conflicts).not.toContain('PROMO_QTY_VS_MFG_PACK_CONFLICT');
  });
});
