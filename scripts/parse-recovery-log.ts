import fs from 'fs';
import path from 'path';

const logPath = 'C:/Users/AHMED/.gemini/antigravity/brain/cfec5307-3439-47c3-a988-5cc35f2a48d1/.system_generated/tasks/task-53516.log';
const draftPath = path.resolve('Extracts/lulu-hypermarket-63803769-jeddah/staged-draft.json');
const backupPath = `${draftPath}.bak`;

const log = fs.readFileSync(logPath, 'utf8');
const lines = log.split(/\r?\n/);

interface ResolvedAiEntry {
  offerId: string;
  title: string;
  price: string;
  cost: number;
}

interface UnresolvedAiEntry {
  offerId: string;
  reason: string;
}

const resolvedAi: ResolvedAiEntry[] = [];
const unresolvedAi: UnresolvedAiEntry[] = [];
const escalations: string[] = [];

for (const line of lines) {
  if (line.includes('Escalating ')) {
    const m = line.match(/Escalating\s+([a-zA-Z0-9_\-]+)/);
    if (m) escalations.push(m[1]);
  } else if (line.includes('[RESOLVED AI]')) {
    const m = line.match(/\[RESOLVED AI\]\s+([a-zA-Z0-9_\-]+):\s+(.*?)\s+\|\s+(.*?)\s+SAR\s+\|\s+Cost=\$([0-9.]+)/);
    if (m) {
      resolvedAi.push({
        offerId: m[1],
        title: m[2],
        price: m[3],
        cost: parseFloat(m[4])
      });
    }
  } else if (line.includes('[UNRESOLVED AI]')) {
    const m = line.match(/\[UNRESOLVED AI\]\s+([a-zA-Z0-9_\-]+):\s+(.*)/);
    if (m) {
      unresolvedAi.push({
        offerId: m[1],
        reason: m[2]
      });
    }
  }
}

const totalCost = resolvedAi.reduce((sum, item) => sum + item.cost, 0);

console.log('=== Task Log Analysis ===');
console.log(`Total Escalations Initiated: ${escalations.length}`);
console.log(`Completed AI Resolved:       ${resolvedAi.length}`);
console.log(`Completed AI Unresolved:     ${unresolvedAi.length}`);
console.log(`Total Completed AI Calls:    ${resolvedAi.length + unresolvedAi.length}`);
console.log(`Total AI Cost (Completed):   $${totalCost.toFixed(6)} USD`);

if (escalations.length > resolvedAi.length + unresolvedAi.length) {
  const inFlight = escalations.slice(resolvedAi.length + unresolvedAi.length);
  console.log(`Cancelled In-Flight Call(s): ${inFlight.join(', ')}`);
}

// Print detailed list of resolved AI
console.log('\n--- AI Resolved Items ---');
resolvedAi.forEach((r, idx) => {
  console.log(`${idx + 1}. [${r.offerId}] "${r.title}" -> ${r.price} SAR ($${r.cost.toFixed(6)})`);
});

// Print detailed list of unresolved AI
console.log('\n--- AI Unresolved Items ---');
unresolvedAi.forEach((u, idx) => {
  console.log(`${idx + 1}. [${u.offerId}] -> ${u.reason}`);
});
