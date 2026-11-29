import fs from 'fs';
import path from 'path';
import { deterministicOfferRepair } from '../src/main/ocr/exceptionRecoveryService';

const DRAFT_PATH = path.resolve('Extracts/lulu-hypermarket-63803769-jeddah/staged-draft.json');
const BACKUP_PATH = `${DRAFT_PATH}.bak`;
const LOG_PATH = 'C:/Users/AHMED/.gemini/antigravity/brain/cfec5307-3439-47c3-a988-5cc35f2a48d1/.system_generated/tasks/task-53516.log';
const CHECKPOINT_OUT = path.resolve('benchmark_results/lulu_recovery_checkpoint.json');

interface CheckpointReport {
  timestamp: string;
  taskStatus: string;
  taskId: string;
  elapsedSeconds: number;
  elapsedFormatted: string;
  totalOffers: number;
  baselineReadyCount: number;
  baselinePendingCount: number;
  currentReadyCount: number;
  currentPendingCount: number;
  netResolvedCount: number;
  deterministicallyResolvedCount: number;
  aiResolvedCount: number;
  aiUnresolvedCount: number;
  unprocessedQueueCount: number;
  totalAiCallsCompleted: number;
  totalAiCallsCancelled: number;
  totalAiSpendUsd: number;
  recoveredOffersList: Array<{
    offerId: string;
    pageNumber: number;
    title: string;
    price: number | null;
    method: 'deterministic' | 'hydrogen_high';
    costUsd?: number;
  }>;
  unresolvedAiOffersList: Array<{
    offerId: string;
    pageNumber: number;
    reason: string;
  }>;
}

async function persistCheckpoint() {
  console.log('========================================================================');
  console.log('  WIFRAN — PERSIST LULU EXCEPTION RECOVERY CHECKPOINT                   ');
  console.log('========================================================================\n');

  if (!fs.existsSync(BACKUP_PATH)) {
    console.error(`ERROR: Backup draft not found at ${BACKUP_PATH}`);
    process.exit(1);
  }

  const draft = JSON.parse(fs.readFileSync(BACKUP_PATH, 'utf8'));
  const items: any[] = draft.items || [];
  const logContent = fs.readFileSync(LOG_PATH, 'utf8');
  const lines = logContent.split(/\r?\n/);

  // Parse AI results from task log
  const aiResolvedMap = new Map<string, { title: string; price: number; cost: number }>();
  const aiUnresolvedMap = new Map<string, string>();
  const escalations: string[] = [];

  for (const line of lines) {
    if (line.includes('Escalating ')) {
      const m = line.match(/Escalating\s+([a-zA-Z0-9_\-]+)/);
      if (m) escalations.push(m[1]);
    } else if (line.includes('[RESOLVED AI]')) {
      const m = line.match(/\[RESOLVED AI\]\s+([a-zA-Z0-9_\-]+):\s+(.*?)\s+\|\s+(.*?)\s+SAR\s+\|\s+Cost=\$([0-9.]+)/);
      if (m) {
        aiResolvedMap.set(m[1], {
          title: m[2],
          price: parseFloat(m[3]),
          cost: parseFloat(m[4])
        });
      }
    } else if (line.includes('[UNRESOLVED AI]')) {
      const m = line.match(/\[UNRESOLVED AI\]\s+([a-zA-Z0-9_\-]+):\s+(.*)/);
      if (m) {
        aiUnresolvedMap.set(m[1], m[2]);
      }
    }
  }

  console.log(`Parsed Log: ${aiResolvedMap.size} AI resolved, ${aiUnresolvedMap.size} AI unresolved, ${escalations.length} escalations.`);

  const recoveredList: CheckpointReport['recoveredOffersList'] = [];
  const unresolvedList: CheckpointReport['unresolvedAiOffersList'] = [];

  let detCount = 0;
  let aiCount = 0;
  let now = new Date().toISOString();

  // Find the queue position of leaflet-001_p069_005
  const nonReadyIndices: number[] = [];
  items.forEach((it, idx) => {
    if (it.status !== 'ready') nonReadyIndices.push(idx);
  });

  const lastProcessedOfferId = 'leaflet-001_p069_005';
  const cutoffQueueIndex = nonReadyIndices.findIndex(idx => items[idx].sourceOfferId === lastProcessedOfferId);

  console.log(`Queue cutoff index: ${cutoffQueueIndex} (${lastProcessedOfferId}) out of ${nonReadyIndices.length} total non-ready.`);

  for (let q = 0; q <= cutoffQueueIndex; q++) {
    const itemIndex = nonReadyIndices[q];
    const item = items[itemIndex];
    const offerId = item.sourceOfferId;
    const pNum = item.pageNumber;

    // Step 1: Deterministic repair
    const detRes = deterministicOfferRepair(item);

    if (detRes.resolved) {
      detCount++;
      items[itemIndex] = detRes.repairedOffer;
      items[itemIndex].status = 'ready';
      items[itemIndex].pendingValidation = false;
      items[itemIndex].reviewRequired = false;
      items[itemIndex].auditTrail = [
        ...(items[itemIndex].auditTrail || []),
        ...detRes.auditTrail
      ];
      recoveredList.push({
        offerId,
        pageNumber: pNum,
        title: items[itemIndex].titleEn || items[itemIndex].canonical?.product?.product_name_en || 'Unknown Title',
        price: items[itemIndex].priceAfter,
        method: 'deterministic'
      });
      continue;
    }

    // Step 2: Check AI resolution
    if (aiResolvedMap.has(offerId)) {
      aiCount++;
      const aiData = aiResolvedMap.get(offerId)!;
      items[itemIndex] = detRes.repairedOffer;
      items[itemIndex].status = 'ready';
      items[itemIndex].pendingValidation = false;
      items[itemIndex].reviewRequired = false;
      if (aiData.title && (!items[itemIndex].titleEn || items[itemIndex].titleEn === '')) {
        items[itemIndex].titleEn = aiData.title;
      }
      if (typeof aiData.price === 'number' && !isNaN(aiData.price) && aiData.price > 0) {
        items[itemIndex].priceAfter = aiData.price;
      }
      items[itemIndex].auditTrail = [
        ...(items[itemIndex].auditTrail || []),
        ...detRes.auditTrail,
        {
          field: 'status',
          previousValue: 'pending',
          newValue: 'ready',
          reason: 'hydrogen_high_recovery_resolved',
          timestamp: now
        }
      ];
      recoveredList.push({
        offerId,
        pageNumber: pNum,
        title: aiData.title,
        price: aiData.price,
        method: 'hydrogen_high',
        costUsd: aiData.cost
      });
      continue;
    }

    // Step 3: Check AI unresolved
    if (aiUnresolvedMap.has(offerId)) {
      const reason = aiUnresolvedMap.get(offerId)!;
      items[itemIndex] = detRes.repairedOffer;
      items[itemIndex].status = 'pending';
      items[itemIndex].reviewRequired = true;
      items[itemIndex].pendingValidation = true;
      items[itemIndex].auditTrail = [
        ...(items[itemIndex].auditTrail || []),
        ...detRes.auditTrail,
        {
          field: 'status',
          previousValue: 'pending',
          newValue: 'pending',
          reason: `hydrogen_high_unresolved_${reason}`,
          timestamp: now
        }
      ];
      unresolvedList.push({
        offerId,
        pageNumber: pNum,
        reason
      });
    }
  }

  const baselineReady = 564;
  const baselinePending = 164;
  const currentReady = items.filter(it => it.status === 'ready').length;
  const currentPending = items.filter(it => it.status !== 'ready').length;
  const netResolved = currentReady - baselineReady;
  const unprocessedCount = nonReadyIndices.length - (cutoffQueueIndex + 1);

  let totalCost = 0;
  for (const [, data] of aiResolvedMap) {
    totalCost += data.cost;
  }

  const checkpointReport: CheckpointReport = {
    timestamp: now,
    taskStatus: 'PAUSED_BY_USER_REQUEST',
    taskId: 'cfec5307-3439-47c3-a988-5cc35f2a48d1/task-53516',
    elapsedSeconds: 4453,
    elapsedFormatted: '1h 14m 13s',
    totalOffers: items.length,
    baselineReadyCount: baselineReady,
    baselinePendingCount: baselinePending,
    currentReadyCount: currentReady,
    currentPendingCount: currentPending,
    netResolvedCount: netResolved,
    deterministicallyResolvedCount: detCount,
    aiResolvedCount: aiCount,
    aiUnresolvedCount: unresolvedList.length,
    unprocessedQueueCount: unprocessedCount,
    totalAiCallsCompleted: aiResolvedMap.size + aiUnresolvedMap.size,
    totalAiCallsCancelled: escalations.length - (aiResolvedMap.size + aiUnresolvedMap.size),
    totalAiSpendUsd: Number(totalCost.toFixed(6)),
    recoveredOffersList: recoveredList,
    unresolvedAiOffersList: unresolvedList
  };

  // Update staged-draft.json
  draft.items = items;
  draft.updatedAt = now;
  draft.recoveryCheckpoint = {
    timestamp: now,
    status: 'PAUSED_BY_USER_REQUEST',
    deterministicallyResolved: detCount,
    aiResolved: aiCount,
    aiUnresolved: unresolvedList.length,
    currentReady,
    currentPending,
    lastProcessedOfferId
  };

  fs.writeFileSync(DRAFT_PATH, JSON.stringify(draft, null, 2), 'utf8');
  console.log(`[PASS] Updated staged draft written to: ${DRAFT_PATH}`);

  fs.writeFileSync(CHECKPOINT_OUT, JSON.stringify(checkpointReport, null, 2), 'utf8');
  console.log(`[PASS] Checkpoint report written to: ${CHECKPOINT_OUT}`);

  console.log('\n=== Checkpoint Summary ===');
  console.log(`Baseline Ready:             ${baselineReady}`);
  console.log(`Baseline Pending:           ${baselinePending}`);
  console.log(`Current Ready:              ${currentReady} (+${netResolved})`);
  console.log(`Current Pending:            ${currentPending} (-${netResolved})`);
  console.log(`  - Deterministic Resolved: ${detCount}`);
  console.log(`  - Hydrogen HIGH Resolved: ${aiCount}`);
  console.log(`  - AI Unresolved (Held):   ${unresolvedList.length}`);
  console.log(`  - Unprocessed in Queue:   ${unprocessedCount}`);
  console.log(`Total AI Spend:             $${totalCost.toFixed(6)} USD`);
  console.log(`Elapsed Time:               1h 14m 13s`);
}

persistCheckpoint().catch(err => {
  console.error('Fatal checkpoint error:', err);
  process.exit(1);
});
