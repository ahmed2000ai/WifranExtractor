import fs from 'fs';
import path from 'path';

console.log('================================================================');
console.log(' SECTION 5: CODEBASE WIRING AND RUNTIME PATH AUDIT');
console.log('================================================================\n');

// 1. Inspect MultiPdfSelector.tsx (UI)
const selectorPath = path.resolve('src/renderer/src/components/batch/MultiPdfSelector.tsx');
const selectorContent = fs.readFileSync(selectorPath, 'utf8');
const hasModelDropdown = selectorContent.includes('b1ModelSelection') || selectorContent.includes('B1_MODEL_OPTIONS') || selectorContent.includes('selectedModelKey');
console.log(`1. UI Model Selector (MultiPdfSelector.tsx):`);
console.log(`   Has model dropdown / state: ${hasModelDropdown}`);

// 2. Inspect ImportPage.tsx
const importPagePath = path.resolve('src/renderer/src/pages/ImportPage.tsx');
const importContent = fs.readFileSync(importPagePath, 'utf8');
const wiresModelToBatch = importContent.includes('b1ModelSelection') || importContent.includes('b1ModelKey');
console.log(`2. Import Page Wiring (ImportPage.tsx):`);
console.log(`   Passes b1ModelSelection to IPC: ${wiresModelToBatch}`);

// 3. Inspect Preload Bridge (preload/index.ts)
const preloadPath = path.resolve('src/preload/index.ts');
const preloadContent = fs.readFileSync(preloadPath, 'utf8');
const preloadDtsPath = path.resolve('src/preload/index.d.ts');
const preloadDtsContent = fs.readFileSync(preloadDtsPath, 'utf8');
console.log(`3. Preload IPC Bridge (preload/index.ts & index.d.ts):`);
console.log(`   preload/index.ts references b1Model: ${preloadContent.includes('b1Model') || preloadContent.includes('b1ModelSelection')}`);
console.log(`   preload/index.d.ts references b1Model: ${preloadDtsContent.includes('b1Model') || preloadDtsContent.includes('b1ModelSelection')}`);

// 4. Inspect Batch Extraction IPC (batchExtractionIpc.ts)
const ipcPath = path.resolve('src/main/ipc/batchExtractionIpc.ts');
const ipcContent = fs.readFileSync(ipcPath, 'utf8');
console.log(`4. Main IPC Handler (batchExtractionIpc.ts):`);
console.log(`   Receives and forwards b1ModelSelection: ${ipcContent.includes('b1ModelSelection') || ipcContent.includes('b1ModelKey')}`);

// 5. Inspect GlobalGeminiApiQueue call sites
const queuePath = path.resolve('src/main/ocr/globalGeminiApiQueue.ts');
const queueContent = fs.readFileSync(queuePath, 'utf8');
const providerPath = path.resolve('src/main/ocr/hybrid/hybridGeminiLiveProvider.ts');
const providerContent = fs.readFileSync(providerPath, 'utf8');
const matchingPath = path.resolve('src/main/ocr/geminiMatchingService.ts');
const matchingContent = fs.readFileSync(matchingPath, 'utf8');
const metaVisionPath = path.resolve('src/main/metadata/targetedMetadataVisionService.ts');
const metaVisionContent = fs.readFileSync(metaVisionPath, 'utf8');
const recoveryPath = path.resolve('src/main/ocr/exceptionRecoveryService.ts');
const recoveryContent = fs.existsSync(recoveryPath) ? fs.readFileSync(recoveryPath, 'utf8') : '';

console.log(`5. GlobalGeminiApiQueue Call Site Enqueueing:`);
console.log(`   B1 Full-Page (hybridGeminiLiveProvider.ts): ${providerContent.includes('GlobalGeminiApiQueue') || providerContent.includes('globalGeminiApiQueue')}`);
console.log(`   Catalog Matching (geminiMatchingService.ts): ${matchingContent.includes('GlobalGeminiApiQueue') || matchingContent.includes('globalGeminiApiQueue')}`);
console.log(`   Metadata Vision (targetedMetadataVisionService.ts): ${metaVisionContent.includes('GlobalGeminiApiQueue') || metaVisionContent.includes('globalGeminiApiQueue')}`);
console.log(`   Exception Recovery (exceptionRecoveryService.ts): ${recoveryContent.includes('GlobalGeminiApiQueue') || recoveryContent.includes('globalGeminiApiQueue')}`);

// 6. Inspect Progressive Rendering in batchOrchestrationService.ts
const orchPath = path.resolve('src/main/batch/batchOrchestrationService.ts');
const orchContent = fs.readFileSync(orchPath, 'utf8');
console.log(`6. Progressive Rendering & Timer Instrumentation:`);
console.log(`   Bounded queue / lookahead rendering: ${orchContent.includes('renderQueue') || orchContent.includes('renderPromise') || orchContent.includes('streamingRender') || orchContent.includes('maxPagesAhead') || orchContent.includes('lookahead')}`);
console.log(`   Stage timers: ${orchContent.includes('stageTimers') || orchContent.includes('renderingDurationMs') || orchContent.includes('b1ExtractionDurationMs')}`);
