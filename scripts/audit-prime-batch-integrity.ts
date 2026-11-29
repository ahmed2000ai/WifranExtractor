import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

function sha256(filePath: string): string {
  if (!fs.existsSync(filePath)) return 'FILE_NOT_FOUND';
  const buffer = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

console.log('================================================================');
console.log(' SECTION 1: PRIME BATCH SHA-256 AND FILE INVENTORY AUDIT');
console.log('================================================================\n');

const primeDir = path.resolve('Extracts/prime-supermarket-471805961-jeddah');
const batchDir = path.resolve('Extracts/batches/batch-2026-11-21T23-57-41-3492ce');

const filesToCheck = [
  path.join(primeDir, 'staged-draft.json'),
  path.join(primeDir, 'backup_uat002/staged-draft.json.orig'),
  path.join(primeDir, 'backup_uat002/staged-draft-pre-uat002-20261122T104618.json'),
  path.join(primeDir, 'backup_uat002/manifest.json.orig'),
  path.join(primeDir, 'backup_uat002/metadata.json.orig'),
  path.join(primeDir, 'backup_uat002/backup_manifest.json'),
  path.join(batchDir, 'batch-manifest.json'),
  path.join(batchDir, 'gemini-cost-ledger.json'),
  path.join(batchDir, 'backup_uat002/batch-manifest.json.orig'),
  path.join(batchDir, 'backup_uat002/gemini-cost-ledger.json.orig'),
  path.resolve('prime-staged-draft-dry-run-patch.json')
];

for (const f of filesToCheck) {
  const hash = sha256(f);
  const exists = fs.existsSync(f);
  const size = exists ? fs.statSync(f).size : 0;
  console.log(`File: ${path.relative('.', f)}`);
  console.log(`  Exists: ${exists} | Size: ${size} bytes | SHA-256: ${hash}`);
}

console.log('\nExpected SHA-256 Baseline: 746a75f68169999966b0e79b3f05ac9a9b6e75be200a1cd2578c903a23a3c7cc');
