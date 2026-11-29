import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import {
  deterministicOfferRepair,
  executeHydrogenHighRecovery,
  type DeterministicRepairResult,
  type HydrogenHighRecoveryResult
} from '../src/main/ocr/exceptionRecoveryService';

dotenv.config({ path: '.env.local' });

const DRAFT_PATH = path.resolve('Extracts/lulu-hypermarket-63803769-jeddah/staged-draft.json');
const CROPS_DIR = path.resolve('Extracts/lulu-hypermarket-63803769-jeddah/crops');
const OUT_DIR = path.resolve('benchmark_results');
const RECOVERY_BUDGET_CAP_USD = 5.00;

interface RecoverySummary {
  timestamp: string;
  totalOffers: number;
  baselineReadyCount: number;
  baselinePendingCount: number;
  finalReadyCount: number;
  finalPendingCount: number;
  netResolvedCount: number;
  deterministicallyResolvedCount: number;
  aiResolvedCount: number;
  aiFailedOrUncertainCount: number;
  remainingManualReviewCount: number;
  recoveryCostUsd: number;
  budgetCapUsd: number;
  aiCallsCount: number;
  totalPromptTokens: number;
  totalCandidateTokens: number;
  totalThinkingTokens: number;
  totalTokens: number;
  remainingPendingByReason: Record<string, number>;
  rulesAppliedSummary: Record<string, number>;
}

async function runRecovery() {
  console.log('========================================================================');
  console.log('  WIFRAN — LULU HYPERMARKET EXCEPTION RECOVERY EXECUTION               ');
  console.log('========================================================================');
  console.log(`Target Draft:         ${DRAFT_PATH}`);
  console.log(`Recovery Model:       gemini-4-hydrogen (Developer API, Flex, HIGH thinking)`);
  console.log(`Budget Cap:           $${RECOVERY_BUDGET_CAP_USD.toFixed(2)} USD`);
  console.log('========================================================================\n');

  if (!fs.existsSync(DRAFT_PATH)) {
    console.error(`ERROR: Staged draft not found at ${DRAFT_PATH}`);
    process.exit(1);
  }

  // Backup draft
  const backupPath = `${DRAFT_PATH}.bak`;
  if (!fs.existsSync(backupPath)) {
    fs.copyFileSync(DRAFT_PATH, backupPath);
    console.log(`[PASS] Created draft backup: ${backupPath}`);
  }

  const draft = JSON.parse(fs.readFileSync(DRAFT_PATH, 'utf8'));
  const items: any[] = draft.items || [];
  const totalOffers = items.length;
  const baselineReady = items.filter(it => it.status === 'ready').length;
  const baselinePending = items.filter(it => it.status !== 'ready').length;

  console.log(`Baseline Status: Total=${totalOffers} | Ready=${baselineReady} | Pending/Blocked=${baselinePending}\n`);

  let deterministicallyResolved = 0;
  let aiResolved = 0;
  let aiFailed = 0;
  let aiCallsCount = 0;
  let cumulativeAiCostUsd = 0;
  let totalPromptTokens = 0;
  let totalCandidateTokens = 0;
  let totalThinkingTokens = 0;
  const rulesCount: Record<string, number> = {};
  const remainingReasons: Record<string, number> = {};

  const recoveryLog: any[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.status === 'ready') continue;

    const offerId = item.sourceOfferId || `item_${i}`;
    const pNum = item.pageNumber;

    // Phase 1: Deterministic Repair
    const detRes: DeterministicRepairResult = deterministicOfferRepair(item);

    for (const r of detRes.rulesApplied) {
      rulesCount[r] = (rulesCount[r] || 0) + 1;
    }

    if (detRes.resolved) {
      deterministicallyResolved++;
      items[i] = detRes.repairedOffer;
      items[i].status = 'ready';
      items[i].pendingValidation = false;
      items[i].reviewRequired = false;
      items[i].auditTrail = [
        ...(items[i].auditTrail || []),
        ...detRes.auditTrail
      ];

      recoveryLog.push({
        offerId,
        pageNumber: pNum,
        resolutionMode: 'deterministic',
        rulesApplied: detRes.rulesApplied,
        titleEn: items[i].titleEn,
        priceAfter: items[i].priceAfter,
        auditTrail: detRes.auditTrail
      });
      continue;
    }

    // Phase 2: If deterministic repair did not resolve, check for crop and escalate to Hydrogen HIGH
    const cropCandidates = [
      path.join(CROPS_DIR, `page_${pNum}`, offerId, 'offer_card_crop.webp'),
      path.join(CROPS_DIR, `page_${pNum}`, offerId, 'offer_card_crop.png'),
      path.join(CROPS_DIR, `page_${pNum}`, offerId, 'product_thumb_crop.webp')
    ];
    const cropPath = cropCandidates.find(p => fs.existsSync(p));

    if (!cropPath) {
      const reason = 'MISSING_CROP_IMAGE';
      remainingReasons[reason] = (remainingReasons[reason] || 0) + 1;
      recoveryLog.push({
        offerId,
        pageNumber: pNum,
        resolutionMode: 'unresolved_no_crop',
        reason
      });
      continue;
    }

    // Budget guard before invoking AI
    if (cumulativeAiCostUsd >= RECOVERY_BUDGET_CAP_USD) {
      const reason = 'RECOVERY_BUDGET_EXHAUSTED';
      remainingReasons[reason] = (remainingReasons[reason] || 0) + 1;
      recoveryLog.push({
        offerId,
        pageNumber: pNum,
        resolutionMode: 'skipped_budget',
        reason
      });
      continue;
    }

    console.log(`Escalating ${offerId} (Page ${pNum}) to Hydrogen HIGH recovery...`);
    aiCallsCount++;

    try {
      const aiRes: HydrogenHighRecoveryResult = await executeHydrogenHighRecovery(
        detRes.repairedOffer || item,
        cropPath,
        item.conflictCodes || []
      );

      if (aiRes.tokens) {
        totalPromptTokens += aiRes.tokens.promptTokens;
        totalCandidateTokens += aiRes.tokens.candidatesTokens;
        totalThinkingTokens += aiRes.tokens.thoughtsTokens;
      }
      if (aiRes.costUsd) {
        cumulativeAiCostUsd += aiRes.costUsd;
      }

      if (aiRes.resolved) {
        aiResolved++;
        items[i] = aiRes.repairedOffer;
        items[i].status = 'ready';
        items[i].pendingValidation = false;
        items[i].reviewRequired = false;
        items[i].auditTrail = [
          ...(items[i].auditTrail || []),
          ...detRes.auditTrail,
          ...aiRes.auditTrail
        ];

        console.log(`  [RESOLVED AI] ${offerId}: ${items[i].titleEn} | ${items[i].priceAfter} SAR | Cost=$${aiRes.costUsd?.toFixed(6)}`);
        recoveryLog.push({
          offerId,
          pageNumber: pNum,
          resolutionMode: 'hydrogen_high_resolved',
          costUsd: aiRes.costUsd,
          tokens: aiRes.tokens,
          auditTrail: aiRes.auditTrail
        });
      } else {
        aiFailed++;
        const reason = aiRes.error || 'AI_RECOVERY_AMBIGUOUS';
        remainingReasons[reason] = (remainingReasons[reason] || 0) + 1;
        items[i].auditTrail = [
          ...(items[i].auditTrail || []),
          ...detRes.auditTrail,
          ...aiRes.auditTrail
        ];
        console.log(`  [UNRESOLVED AI] ${offerId}: ${reason}`);
        recoveryLog.push({
          offerId,
          pageNumber: pNum,
          resolutionMode: 'hydrogen_high_unresolved',
          reason,
          costUsd: aiRes.costUsd,
          tokens: aiRes.tokens
        });
      }
    } catch (err: any) {
      aiFailed++;
      const reason = `AI_CALL_EXCEPTION: ${err.message || String(err)}`;
      remainingReasons[reason] = (remainingReasons[reason] || 0) + 1;
      console.error(`  [ERROR] ${offerId}: ${reason}`);
      recoveryLog.push({
        offerId,
        pageNumber: pNum,
        resolutionMode: 'ai_exception',
        reason
      });
    }
  }

  // Final Counts
  const finalReady = items.filter(it => it.status === 'ready').length;
  const finalPending = items.filter(it => it.status !== 'ready').length;
  const netResolved = finalReady - baselineReady;

  console.log('\n========================================================================');
  console.log('  LULU EXCEPTION RECOVERY SUMMARY                                      ');
  console.log('========================================================================');
  console.log(`Total Offers in Draft:        ${totalOffers}`);
  console.log(`Baseline Ready Count:         ${baselineReady}`);
  console.log(`Baseline Pending Count:       ${baselinePending}`);
  console.log(`Final Ready Count:            ${finalReady} (+${netResolved})`);
  console.log(`Final Pending Count:          ${finalPending} (-${netResolved})`);
  console.log(`Deterministically Resolved:   ${deterministicallyResolved}`);
  console.log(`Hydrogen HIGH Resolved:       ${aiResolved}`);
  console.log(`Hydrogen HIGH Unresolved:     ${aiFailed}`);
  console.log(`Remaining Manual Review:      ${finalPending}`);
  console.log(`AI Recovery Calls Made:       ${aiCallsCount}`);
  console.log(`Total Tokens:                 Prompt=${totalPromptTokens}, Cand=${totalCandidateTokens}, Think=${totalThinkingTokens}`);
  console.log(`Total AI Spend:               $${cumulativeAiCostUsd.toFixed(6)} USD (Budget: $${RECOVERY_BUDGET_CAP_USD.toFixed(2)})`);
  console.log('========================================================================\n');

  console.log('Rules Applied Summary:');
  console.table(Object.entries(rulesCount).map(([rule, count]) => ({ rule, count })));

  if (Object.keys(remainingReasons).length > 0) {
    console.log('\nRemaining Review Reasons:');
    console.table(Object.entries(remainingReasons).map(([reason, count]) => ({ reason, count })));
  }

  // Update draft with audited items
  draft.items = items;
  draft.updatedAt = new Date().toISOString();
  draft.exceptionRecovery = {
    completedAt: new Date().toISOString(),
    deterministicallyResolved,
    aiResolved,
    finalReady,
    finalPending
  };
  fs.writeFileSync(DRAFT_PATH, JSON.stringify(draft, null, 2), 'utf8');
  console.log(`Updated draft written to: ${DRAFT_PATH}`);

  // Save report artifact
  if (!fs.existsSync(OUT_DIR)) {
    fs.mkdirSync(OUT_DIR, { recursive: true });
  }
  const summary: RecoverySummary = {
    timestamp: new Date().toISOString(),
    totalOffers,
    baselineReadyCount: baselineReady,
    baselinePendingCount: baselinePending,
    finalReadyCount: finalReady,
    finalPendingCount: finalPending,
    netResolvedCount: netResolved,
    deterministicallyResolvedCount: deterministicallyResolved,
    aiResolvedCount: aiResolved,
    aiFailedOrUncertainCount: aiFailed,
    remainingManualReviewCount: finalPending,
    recoveryCostUsd: cumulativeAiCostUsd,
    budgetCapUsd: RECOVERY_BUDGET_CAP_USD,
    aiCallsCount,
    totalPromptTokens,
    totalCandidateTokens,
    totalThinkingTokens,
    totalTokens: totalPromptTokens + totalCandidateTokens + totalThinkingTokens,
    remainingPendingByReason: remainingReasons,
    rulesAppliedSummary: rulesCount
  };

  const reportPath = path.join(OUT_DIR, 'lulu_exception_recovery_report.json');
  fs.writeFileSync(reportPath, JSON.stringify({ summary, log: recoveryLog }, null, 2), 'utf8');
  console.log(`Detailed recovery report written to: ${reportPath}`);
}

runRecovery().catch(err => {
  console.error('Fatal error during Lulu exception recovery:', err);
  process.exit(1);
});
