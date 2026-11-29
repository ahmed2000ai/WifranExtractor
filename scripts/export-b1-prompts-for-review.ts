/**
 * WIFRAN — EXPORT COMPLETE B1 REQUESTS FOR CHATGPT REVIEW
 *
 * Generates an exhaustive review bundle in benchmarks/b1-prompt-review-export/
 * containing exact effective prompts, schema, configurations, assembled requests
 * with image descriptors, field semantics notes, and unified prompt diff.
 *
 * READ-ONLY with respect to application code, DB, and live APIs.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import sharp from 'sharp';
import {
  V3_PROMPT_VERSION,
  V3_PROMPT_VERSION_BASELINE,
  V3_PROMPT_VERSION_CANDIDATE,
  buildV3PageExtractionBaselineSystemPrompt,
  buildV3PageExtractionOptimizedSystemPrompt,
  buildV3PilotUserPrompt,
  getV3PromptAndSchemaFingerprints
} from '../src/main/ocr/geminiV3PromptBuilder';
import {
  V3_EXTRACTION_SCHEMA_VERSION,
  getV3LeafletPageGenAiSchema
} from '../src/shared/schemas/leafletPageExtractionV3Schema';
import {
  B1_PROMPT_BENCHMARK_IMAGES
} from '../src/main/ocr/b1PromptOptimizationBenchmarkConfig';

const EXPORT_DIR = path.resolve('benchmarks/b1-prompt-review-export');
fs.mkdirSync(EXPORT_DIR, { recursive: true });

async function runExport() {
  console.log('Starting B1 Prompt Review Export...');

  // 1. Gather Image Descriptors
  const imageDescriptors: Record<string, any> = {};
  for (const [key, spec] of Object.entries(B1_PROMPT_BENCHMARK_IMAGES)) {
    const buf = fs.readFileSync(spec.path);
    const sha = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
    const meta = await sharp(buf).metadata();
    imageDescriptors[key] = {
      filename: path.basename(spec.path),
      mimeType: 'image/png',
      pixelDimensions: {
        width: meta.width,
        height: meta.height
      },
      fileSizeBytes: buf.length,
      sha256: sha,
      retailer: spec.retailer,
      pageNumber: spec.pageNumber
    };
  }

  // 2. Base Prompts & Schemas
  const baselineSystemPrompt = buildV3PageExtractionBaselineSystemPrompt();
  const candidateSystemPrompt = buildV3PageExtractionOptimizedSystemPrompt();
  const schema = getV3LeafletPageGenAiSchema();

  const fpBaseline = getV3PromptAndSchemaFingerprints(V3_PROMPT_VERSION_BASELINE);
  const fpCandidate = getV3PromptAndSchemaFingerprints(V3_PROMPT_VERSION_CANDIDATE);

  // 3. User Prompts for Production UI vs Benchmark Runner
  // Production UI Batch path:
  const luluUiUserPrompt = 'Extract ALL promotional offer cards visible on page 2 (Lulu Hypermarket, lulu_p2).';
  const makkahUiUserPrompt = 'Extract ALL promotional offer cards visible on page 1 (Makkah Hypermarket, makkah_p1).';

  // Benchmark Runner path:
  const luluBenchmarkUserPrompt = buildV3PilotUserPrompt({
    mode: 'page',
    retailer: 'Lulu Hypermarket',
    leafletId: 'lulu_p2_400dpi_ab_benchmark',
    pageNumber: 2,
    slotId: 'call_1_lulu_baseline_slot'
  });
  const makkahBenchmarkUserPrompt = buildV3PilotUserPrompt({
    mode: 'page',
    retailer: 'Makkah Hypermarket',
    leafletId: 'makkah_p1_400dpi_ab_benchmark',
    pageNumber: 1,
    slotId: 'call_2_makkah_candidate_slot'
  });

  // 4. File 1: baseline-effective-prompt.txt
  const baselineExportText = `================================================================================
WIFRAN B1 EXTRACTION — COMPLETE EFFECTIVE PROMPT (BASELINE)
================================================================================
Prompt Version ID: ${V3_PROMPT_VERSION_BASELINE}
Active UI Batch Default: YES (Newly created UI batches currently use this baseline version)
Schema Version: ${V3_EXTRACTION_SCHEMA_VERSION}
Prompt Text SHA-256: ${fpBaseline.promptSha256}
Schema SHA-256: ${fpBaseline.schemaSha256}
Character Count: ${baselineSystemPrompt.length} characters
Estimated Tokens: ~${Math.ceil(baselineSystemPrompt.length / 4)} tokens (approx chars/4)

--------------------------------------------------------------------------------
1. SYSTEM INSTRUCTION (Exact verbatim string passed to Gemini config.systemInstruction)
--------------------------------------------------------------------------------
${baselineSystemPrompt}

--------------------------------------------------------------------------------
2. USER MESSAGE TEXT (Exact verbatim strings by execution path)
--------------------------------------------------------------------------------

A. Production UI Workflow Path (runHybridV3LeafletExtraction -> runHybridPageWorkflow):
The production UI batch orchestrator constructs a compact page-level user prompt:
- Lulu Page 2:
"${luluUiUserPrompt}"
- Makkah Page 1:
"${makkahUiUserPrompt}"

B. Benchmark Runner Path (scripts/run-lulu-makkah-400dpi-benchmark.ts / scripts/run-b1-prompt-ab-benchmark.ts):
The benchmark runner utilizes buildV3PilotUserPrompt({ mode: 'page' }) to provide explicit guard rails:
- Lulu Page 2:
"${luluBenchmarkUserPrompt}"
- Makkah Page 1:
"${makkahBenchmarkUserPrompt}"

--------------------------------------------------------------------------------
3. REQUEST MESSAGE ASSEMBLY & PART ORDERING
--------------------------------------------------------------------------------
Role Assignment: 'user'
Part 0: Inline image payload (PNG binary base64)
Part 1: Text prompt (one of the strings above)
System Instruction: Passed as Gemini 'config.systemInstruction' top-level parameter.
`;
  fs.writeFileSync(path.join(EXPORT_DIR, 'baseline-effective-prompt.txt'), baselineExportText, 'utf8');

  // 5. File 2: candidate-effective-prompt.txt
  const candidateExportText = `================================================================================
WIFRAN B1 EXTRACTION — COMPLETE EFFECTIVE PROMPT (CANDIDATE)
================================================================================
Prompt Version ID: ${V3_PROMPT_VERSION_CANDIDATE}
Active UI Batch Default: NO (Opt-in candidate for controlled A/B evaluation)
Schema Version: ${V3_EXTRACTION_SCHEMA_VERSION}
Prompt Text SHA-256: ${fpCandidate.promptSha256}
Schema SHA-256: ${fpCandidate.schemaSha256}
Character Count: ${candidateSystemPrompt.length} characters
Estimated Tokens: ~${Math.ceil(candidateSystemPrompt.length / 4)} tokens (approx chars/4)

--------------------------------------------------------------------------------
1. SYSTEM INSTRUCTION (Exact verbatim string passed to Gemini config.systemInstruction)
--------------------------------------------------------------------------------
${candidateSystemPrompt}

--------------------------------------------------------------------------------
2. USER MESSAGE TEXT (Exact verbatim strings by execution path)
--------------------------------------------------------------------------------

A. Benchmark Runner Path (scripts/run-b1-prompt-ab-benchmark.ts):
The candidate evaluation runner dispatches calls with buildV3PilotUserPrompt({ mode: 'page' }):
- Lulu Page 2:
"${luluBenchmarkUserPrompt}"
- Makkah Page 1:
"${makkahBenchmarkUserPrompt}"

B. Production UI Workflow Path (if candidate version is activated for UI batches):
- Lulu Page 2:
"${luluUiUserPrompt}"
- Makkah Page 1:
"${makkahUiUserPrompt}"

--------------------------------------------------------------------------------
3. REQUEST MESSAGE ASSEMBLY & PART ORDERING
--------------------------------------------------------------------------------
Role Assignment: 'user'
Part 0: Inline image payload (PNG binary base64)
Part 1: Text prompt (one of the strings above)
System Instruction: Passed as Gemini 'config.systemInstruction' top-level parameter.
`;
  fs.writeFileSync(path.join(EXPORT_DIR, 'candidate-effective-prompt.txt'), candidateExportText, 'utf8');

  // 6. File 3: response-schema.json
  fs.writeFileSync(path.join(EXPORT_DIR, 'response-schema.json'), JSON.stringify(schema, null, 2), 'utf8');

  // 7. File 4: effective-request-configurations.json
  const requestConfigs = {
    metadata: {
      exportedAt: new Date().toISOString(),
      pipelineContract: 'Hybrid V3 (wifran.extractor.card/3.0)',
      activeUiBatchPromptVersion: V3_PROMPT_VERSION,
      schemaSha256: fpBaseline.schemaSha256
    },
    configurations: {
      baseline: {
        promptVersionId: V3_PROMPT_VERSION_BASELINE,
        promptLabel: 'Baseline Stage 2 R1',
        isCurrentlyActiveInUiBatches: true,
        model: 'gemini-3.8-flash',
        thinkingLevel: 'MEDIUM',
        provider: 'vertex_ai',
        endpoint: 'https://aiplatform.googleapis.com (global)',
        serviceTierRequested: 'flex',
        actualTrafficType: 'ON_DEMAND_FLEX',
        temperature: null,
        topP: null,
        topK: null,
        maxOutputTokens: 65536,
        mediaResolution: null,
        responseMimeType: 'application/json',
        responseSchemaVersion: V3_EXTRACTION_SCHEMA_VERSION,
        responseSchemaSha256: fpBaseline.schemaSha256,
        tools: [],
        toolConfig: null,
        multiTurnHistory: [],
        cachedContent: null,
        additionalImages: [],
        httpTimeoutMs: 900000,
        retryOptions: { attempts: 1 },
        httpHeaders: {
          'X-Vertex-AI-LLM-Request-Type': 'shared',
          'X-Vertex-AI-LLM-Shared-Request-Type': 'flex'
        },
        clientSafetyMarginMs: 30000,
        concurrency: 1,
        autoRetries: 0
      },
      candidate: {
        promptVersionId: V3_PROMPT_VERSION_CANDIDATE,
        promptLabel: 'Optimized Candidate B1 R1',
        isCurrentlyActiveInUiBatches: false,
        model: 'gemini-3.8-flash',
        thinkingLevel: 'MEDIUM',
        provider: 'vertex_ai',
        endpoint: 'https://aiplatform.googleapis.com (global)',
        serviceTierRequested: 'flex',
        actualTrafficType: 'ON_DEMAND_FLEX',
        temperature: null,
        topP: null,
        topK: null,
        maxOutputTokens: 65536,
        mediaResolution: null,
        responseMimeType: 'application/json',
        responseSchemaVersion: V3_EXTRACTION_SCHEMA_VERSION,
        responseSchemaSha256: fpCandidate.schemaSha256,
        tools: [],
        toolConfig: null,
        multiTurnHistory: [],
        cachedContent: null,
        additionalImages: [],
        httpTimeoutMs: 900000,
        retryOptions: { attempts: 1 },
        httpHeaders: {
          'X-Vertex-AI-LLM-Request-Type': 'shared',
          'X-Vertex-AI-LLM-Shared-Request-Type': 'flex'
        },
        clientSafetyMarginMs: 30000,
        concurrency: 1,
        autoRetries: 0
      }
    },
    notes: [
      'Temperature, topP, and topK are omitted from the request config so Gemini uses default generation parameters.',
      'mediaResolution is omitted (Gemini vision defaults to full-resolution image tokens).',
      'No multi-turn chat turns, cached content, or tools are supplied; every full-page B1 call is a clean, stateless single-turn request.',
      'Headers enforce Vertex AI Flex PayGo routing without billing tier escalation.'
    ]
  };
  fs.writeFileSync(path.join(EXPORT_DIR, 'effective-request-configurations.json'), JSON.stringify(requestConfigs, null, 2), 'utf8');

  // 8. File 5: assembled-request-examples.json
  const assembledExamples = {
    description: 'Exact ordered structures sent to client.models.generateContent(), with image binary payloads replaced by complete metadata descriptors.',
    schemaSha256: fpBaseline.schemaSha256,
    examples: [
      {
        exampleId: 'production_ui_batch_lulu_p2_baseline',
        description: 'Production UI Batch path extracting Lulu Page 2 with active default Baseline prompt',
        executionPath: 'runHybridV3LeafletExtraction -> runHybridPageWorkflow -> provider.extractPage',
        promptVersion: V3_PROMPT_VERSION_BASELINE,
        requestPayload: {
          model: 'gemini-3.8-flash',
          contents: [
            {
              role: 'user',
              parts: [
                {
                  inlineData: {
                    mimeType: 'image/png',
                    _wifran_image_descriptor: {
                      ...imageDescriptors.lulu_p2,
                      positionInParts: 0,
                      role: 'user'
                    }
                  }
                },
                {
                  text: luluUiUserPrompt
                }
              ]
            }
          ],
          config: {
            systemInstruction: {
              parts: [{ text: baselineSystemPrompt }]
            },
            thinkingConfig: { thinkingLevel: 'MEDIUM' },
            maxOutputTokens: 65536,
            responseMimeType: 'application/json',
            responseSchema: schema,
            httpOptions: {
              timeout: 900000,
              retryOptions: { attempts: 1 },
              headers: {
                'X-Vertex-AI-LLM-Request-Type': 'shared',
                'X-Vertex-AI-LLM-Shared-Request-Type': 'flex'
              }
            }
          }
        }
      },
      {
        exampleId: 'production_ui_batch_makkah_p1_baseline',
        description: 'Production UI Batch path extracting Makkah Page 1 with active default Baseline prompt',
        executionPath: 'runHybridV3LeafletExtraction -> runHybridPageWorkflow -> provider.extractPage',
        promptVersion: V3_PROMPT_VERSION_BASELINE,
        requestPayload: {
          model: 'gemini-3.8-flash',
          contents: [
            {
              role: 'user',
              parts: [
                {
                  inlineData: {
                    mimeType: 'image/png',
                    _wifran_image_descriptor: {
                      ...imageDescriptors.makkah_p1,
                      positionInParts: 0,
                      role: 'user'
                    }
                  }
                },
                {
                  text: makkahUiUserPrompt
                }
              ]
            }
          ],
          config: {
            systemInstruction: {
              parts: [{ text: baselineSystemPrompt }]
            },
            thinkingConfig: { thinkingLevel: 'MEDIUM' },
            maxOutputTokens: 65536,
            responseMimeType: 'application/json',
            responseSchema: schema,
            httpOptions: {
              timeout: 900000,
              retryOptions: { attempts: 1 },
              headers: {
                'X-Vertex-AI-LLM-Request-Type': 'shared',
                'X-Vertex-AI-LLM-Shared-Request-Type': 'flex'
              }
            }
          }
        }
      },
      {
        exampleId: 'benchmark_call_1_lulu_p2_baseline',
        description: 'Benchmark Runner Call 1: Lulu Page 2 with Baseline prompt',
        executionPath: 'scripts/run-b1-prompt-ab-benchmark.ts (Call 1/4)',
        promptVersion: V3_PROMPT_VERSION_BASELINE,
        requestPayload: {
          model: 'gemini-3.8-flash',
          contents: [
            {
              role: 'user',
              parts: [
                {
                  inlineData: {
                    mimeType: 'image/png',
                    _wifran_image_descriptor: {
                      ...imageDescriptors.lulu_p2,
                      positionInParts: 0,
                      role: 'user'
                    }
                  }
                },
                {
                  text: luluBenchmarkUserPrompt
                }
              ]
            }
          ],
          config: {
            systemInstruction: {
              parts: [{ text: baselineSystemPrompt }]
            },
            thinkingConfig: { thinkingLevel: 'MEDIUM' },
            maxOutputTokens: 65536,
            responseMimeType: 'application/json',
            responseSchema: schema,
            httpOptions: {
              timeout: 900000,
              retryOptions: { attempts: 1 },
              headers: {
                'X-Vertex-AI-LLM-Request-Type': 'shared',
                'X-Vertex-AI-LLM-Shared-Request-Type': 'flex'
              }
            }
          }
        }
      },
      {
        exampleId: 'benchmark_call_2_makkah_p1_candidate',
        description: 'Benchmark Runner Call 2: Makkah Page 1 with Optimized Candidate prompt',
        executionPath: 'scripts/run-b1-prompt-ab-benchmark.ts (Call 2/4)',
        promptVersion: V3_PROMPT_VERSION_CANDIDATE,
        requestPayload: {
          model: 'gemini-3.8-flash',
          contents: [
            {
              role: 'user',
              parts: [
                {
                  inlineData: {
                    mimeType: 'image/png',
                    _wifran_image_descriptor: {
                      ...imageDescriptors.makkah_p1,
                      positionInParts: 0,
                      role: 'user'
                    }
                  }
                },
                {
                  text: makkahBenchmarkUserPrompt
                }
              ]
            }
          ],
          config: {
            systemInstruction: {
              parts: [{ text: candidateSystemPrompt }]
            },
            thinkingConfig: { thinkingLevel: 'MEDIUM' },
            maxOutputTokens: 65536,
            responseMimeType: 'application/json',
            responseSchema: schema,
            httpOptions: {
              timeout: 900000,
              retryOptions: { attempts: 1 },
              headers: {
                'X-Vertex-AI-LLM-Request-Type': 'shared',
                'X-Vertex-AI-LLM-Shared-Request-Type': 'flex'
              }
            }
          }
        }
      },
      {
        exampleId: 'benchmark_call_3_makkah_p1_baseline',
        description: 'Benchmark Runner Call 3: Makkah Page 1 with Baseline prompt',
        executionPath: 'scripts/run-b1-prompt-ab-benchmark.ts (Call 3/4)',
        promptVersion: V3_PROMPT_VERSION_BASELINE,
        requestPayload: {
          model: 'gemini-3.8-flash',
          contents: [
            {
              role: 'user',
              parts: [
                {
                  inlineData: {
                    mimeType: 'image/png',
                    _wifran_image_descriptor: {
                      ...imageDescriptors.makkah_p1,
                      positionInParts: 0,
                      role: 'user'
                    }
                  }
                },
                {
                  text: makkahBenchmarkUserPrompt
                }
              ]
            }
          ],
          config: {
            systemInstruction: {
              parts: [{ text: baselineSystemPrompt }]
            },
            thinkingConfig: { thinkingLevel: 'MEDIUM' },
            maxOutputTokens: 65536,
            responseMimeType: 'application/json',
            responseSchema: schema,
            httpOptions: {
              timeout: 900000,
              retryOptions: { attempts: 1 },
              headers: {
                'X-Vertex-AI-LLM-Request-Type': 'shared',
                'X-Vertex-AI-LLM-Shared-Request-Type': 'flex'
              }
            }
          }
        }
      },
      {
        exampleId: 'benchmark_call_4_lulu_p2_candidate',
        description: 'Benchmark Runner Call 4: Lulu Page 2 with Optimized Candidate prompt',
        executionPath: 'scripts/run-b1-prompt-ab-benchmark.ts (Call 4/4)',
        promptVersion: V3_PROMPT_VERSION_CANDIDATE,
        requestPayload: {
          model: 'gemini-3.8-flash',
          contents: [
            {
              role: 'user',
              parts: [
                {
                  inlineData: {
                    mimeType: 'image/png',
                    _wifran_image_descriptor: {
                      ...imageDescriptors.lulu_p2,
                      positionInParts: 0,
                      role: 'user'
                    }
                  }
                },
                {
                  text: luluBenchmarkUserPrompt
                }
              ]
            }
          ],
          config: {
            systemInstruction: {
              parts: [{ text: candidateSystemPrompt }]
            },
            thinkingConfig: { thinkingLevel: 'MEDIUM' },
            maxOutputTokens: 65536,
            responseMimeType: 'application/json',
            responseSchema: schema,
            httpOptions: {
              timeout: 900000,
              retryOptions: { attempts: 1 },
              headers: {
                'X-Vertex-AI-LLM-Request-Type': 'shared',
                'X-Vertex-AI-LLM-Shared-Request-Type': 'flex'
              }
            }
          }
        }
      }
    ]
  };
  fs.writeFileSync(path.join(EXPORT_DIR, 'assembled-request-examples.json'), JSON.stringify(assembledExamples, null, 2), 'utf8');

  // 9. File 6: field-semantics-notes.md
  const fieldSemanticsNotes = `# WIFRAN B1 EXTRACTION — FIELD SEMANTICS & DOWNSTREAM NORMALIZATION NOTES
## Complete Reference for Review of the Hybrid V3 Contract (\`wifran.extractor.card/3.0\`)

This document describes how the Wifran pipeline and downstream consumers interpret each key field in the extraction response schema and the deterministic transformations applied after Gemini returns a response.

---

### 1. Quantity & Packaging Fields

#### \`each_size_value\` and \`each_size_unit\`
- **Definition:** The physical net volume, weight, dimension, or piece count of **ONE individual unit** of the product (e.g., \`1.5\` and \`"L"\`, \`500\` and \`"ml"\`, \`36.8\` and \`"g"\`, \`160x220\` and \`"cm"\`).
- **Core Semantic Guarantee:** \`each_size_value\` must NEVER be multiplied by the inner packet count or multipack quantity. For example, for an Oreo box reading *"12 x 36.8gm"*, \`each_size_value\` is \`36.8\` and \`each_size_unit\` is \`"g"\` (or \`"gm"\`). Multiplying $12 \\times 36.8 = 441.6\\text{g}$ into \`each_size_value\` is strictly forbidden.
- **Downstream Normalization:** In \`priceAndUnitNormalizer.ts\`, units are canonicalized to standard SI strings (\`"g"\`, \`"kg"\`, \`"ml"\`, \`"L"\`, \`"pcs"\`, \`"cm"\`). Normalized unit sizes are compared against historical brand catalog master records during stage-2 catalog matching.

#### \`manufacturer_pack_count\`
- **Definition:** The number of factory-sealed individual consumer units contained inside **ONE retail sellable item** (e.g. a 2-bottle shrink pack $\\rightarrow$ \`2\`; a carton of 10 chickens $\\rightarrow$ \`10\`; a pack of 6 soda cans $\\rightarrow$ \`6\`).
- **Single Unit vs Unknown:** If the item is clearly sold as a single item (or marked *"Each"* / *"حبة"*), \`manufacturer_pack_count\` is \`1\`. If the pack count cannot be verified from the visible packaging or text, it is set to \`null\`—it is **never silently coerced to 1**.
- **Egg Tray Rule:** Fresh egg trays (e.g. *"30 pcs"* / *"30 حبة"*) sold as a single tray have:
  - \`sale_basis\`: \`"piece_or_tray"\`
  - \`manufacturer_pack_count\`: \`1\`
  - \`each_size_value\`: \`30\`
  - \`each_size_unit\`: \`"pcs"\`
  (Unless explicitly advertised as multiple trays, e.g. *"2 Trays x 30"* $\\rightarrow$ \`manufacturer_pack_count: 2\`).

#### Checkout Purchase Quantity (\`retailer_checkout_multibuy_qty\`)
- **Definition:** The number of items a customer is required to buy at checkout to qualify for the promotional group price (e.g., *"Buy 2 Pcs for 15.00"*, *"2 حبة"*, *"3 Pcs x 900g for 41.99"*).
- **Separation from Manufacturer Packaging:** \`retailer_checkout_multibuy_qty\` represents a **retailer cashier condition**, whereas \`manufacturer_pack_count\` represents **factory physical sealing**. The pipeline enforces strict separation: \`retailer_checkout_multibuy_qty\` is never copied into \`manufacturer_pack_count\`.
- **Pricing Association:** When \`retailer_checkout_multibuy_qty\` is populated, \`promo_price\` records the promotional total for the required quantity (e.g., \`15.00\`), and \`price_basis\` is set to \`"buy_n"\`.

#### Factory Bonus Quantities (\`factory_bonus_paid_qty\`, \`factory_bonus_free_qty\`, \`factory_bonus_free_item_description\`)
- **Definition:** Applied when the manufacturer packages free bonus units inside a factory-sealed offer (e.g. *"5+1 Free"*, *"7+3 Free"*, *"1.5L 2s + Tuna 90g Free"*).
- **Semantics:**
  - \`factory_bonus_paid_qty\`: Number of paid units (e.g. \`5\` or \`7\`).
  - \`factory_bonus_free_qty\`: Number of free units (e.g. \`1\` or \`3\`).
  - \`manufacturer_pack_count\`: Total physical items inside the pack (paid + free, e.g. \`6\` or \`10\`).
  - \`sale_basis\`: \`"factory_bonus_pack"\`.

---

### 2. Pricing & Sale Basis

#### \`sale_basis\` and \`price_basis\`
- **\`sale_basis\` Values:**
  - \`"single_unit"\`: Standard individual retail item.
  - \`"sealed_multipack"\`: Manufacturer factory-sealed bundle.
  - \`"factory_bonus_pack"\`: Manufacturer pack with bonus free units.
  - \`"multi_buy_checkout"\`: Cashier conditional multi-buy promo (*"Buy 2 Pcs for X"*).
  - \`"buy_x_get_y_checkout"\`: Cashier conditional BOGO promo (*"Buy 2 Get 1 Free"*).
  - \`"weighed_per_kg"\`: Loose/unpacked fresh produce, meat, fish, cheese weighed on scale.
  - \`"piece_or_tray"\`: Fixed-count trays (e.g. egg trays) or single pieces.
  - \`"unknown"\`: Ambiguous evidence.
- **\`price_basis\` Values:**
  - \`"per_unit"\`: Price applies to one retail sellable package.
  - \`"per_kg"\`: Price applies strictly per kilogram on a deli/butchery scale.
  - \`"buy_n"\`: Price applies to the collective group of $N$ items at checkout.

#### \`sub_items[].independent_promo_price\`
- **Uniform vs Tiered Assortments:**
  - When all variants in an assortment share the primary card promotional price (e.g., 4 flavors of chips all at 5.50 SAR), \`sub_items[].independent_promo_price\` is set to \`null\`.
  - When a compound cell advertises distinct independent price points (e.g., 1L bottle at 8.50 SAR vs 2L bottle at 15.00 SAR, or Carton at 141.00 SAR vs Single at 15.50 SAR), each sub-item records its specific price in \`independent_promo_price\`.
- **Downstream Treatment:** In \`offerV3DecompositionEngine.ts\`, if \`independent_promo_price\` is null, each decomposed child offer inherits the parent offer's \`promo_price\`. If populated, the child offer receives its independent price.

---

### 3. Uncertainty, Conflicts & Geometric Coordinates

#### Unknown Values vs Evidence Conflicts
- **\`null\` (Missing Evidence):** When a field cannot be established from the printed image (e.g., no crossed-out price is printed, no retailer SKU code exists, English title is absent on an Arabic-only card), the field is explicitly output as \`null\`. This is **not a conflict**; it represents factual fidelity to the printed material.
- **\`evidence_conflicts\` Array:** When two pieces of visible evidence **contradict each other**, the model outputs a standardized conflict code and sets the affected field's confidence to \`"conflicting"\`:
  - \`"PRICE_ROLE_AMBIGUOUS"\`: Promo price is higher than or equal to crossed-out price.
  - \`"EN_AR_WEIGHT_VOLUME_CONFLICT"\`: Arabic text says 1.5L, English says 1.5ml or 600g vs 700g.
  - \`"TEXT_VS_IMAGE_CONFLICT"\`: Printed caption weight disagrees with package label photo.
  - \`"INCOMPLETE_VISIBLE_ASSORTMENT"\`: Caption lists "Assorted / متنوع" with 6 visible bottles, but only 2 flavors are named.
  - \`"RETAILER_SKU_WITHOUT_VARIANT_NAMES"\`: A multi-variant card prints raw internal numbers (e.g., 10518945) instead of human-readable variant names.

#### Offer-Card (\`bounding_box\`) vs Product-Image (\`product_graphic_box\`)
- **\`bounding_box\`:** \`[ymin, xmin, ymax, xmax]\` in normalized 0–1000 integers. Encompasses the entire promotional cell (card borders, price badges, title text, discount icons, legal caveats).
- **\`product_graphic_box\`:** \`[ymin, xmin, ymax, xmax]\` in normalized 0–1000 integers. Strictly isolates the physical product pack/item silhouette (excluding yellow price bubbles, promotional banners, and neighboring cell bleed).
- **Downstream Usage:** The cropping pipeline (\`streamingPdfRenderService.ts\`) crops \`bounding_box\` for the operator review modal and audit card, and crops \`product_graphic_box\` to produce high-resolution, isolated product thumbnails for consumer mobile display and visual matching.

---

### 4. Downstream Deterministic Normalization Pipeline

After Gemini returns the JSON payload, the Wifran application applies three stages of deterministic post-processing before database insertion:

1. **Schema Validation & Currency Normalization (\`normalizeV3OfferCard\`):**
   - Strips non-standard currency symbols or text artifacts.
   - Enforces SAR default pricing.
   - Evaluates date ranges: verifies validity dates against leaflet headers and flags expired or inverted dates (\`end_date < start_date\`).
   - Verifies mathematical consistency between \`promo_price\`, \`original_price\`, and \`customer_limit_pcs\`.

2. **Decomposition Engine (\`decomposeV3OfferCard\`):**
   - For \`"confirmed_single_sku"\`: Passes the offer directly through as a single canonical offer.
   - For \`"explicit_assortment"\`: Decomposes each legible sub-item in \`sub_items[]\` into an independent canonical offer candidate, inheriting parent leaflet validity dates, supermarket metadata, and bounding boxes, while preserving individual flavor, barcode, and independent pricing.
   - For cards with \`evidence_conflicts\`: Flags the offer for operator manual review without corrupting the catalog.

3. **Catalog Matching & Publication Routing (\`adaptV3DecompositionToOfflineMatching\`):**
   - Grocery vs Non-Grocery: Checks \`item_domain\` and \`non_grocery_specs\`. Items marked \`"appliances"\`, \`"electronics"\`, or \`"textiles_bedding"\` are routed to the general merchandise catalog, preventing non-grocery items from polluting grocery search feeds.
   - Strict Barcode / GTIN matching against the central Wifran product catalog.
`;
  fs.writeFileSync(path.join(EXPORT_DIR, 'field-semantics-notes.md'), fieldSemanticsNotes, 'utf8');

  // 10. File 7: prompt-diff.txt
  // Create a line-by-line comparison between baseline and candidate
  const baseLines = baselineSystemPrompt.split('\n');
  const candLines = candidateSystemPrompt.split('\n');

  let diffText = `================================================================================
WIFRAN B1 EXTRACTION — SYSTEM PROMPT UNIFIED COMPARISON
================================================================================
--- Baseline: extraction_v3_stage2_r1 (${baseLines.length} lines, ${baselineSystemPrompt.length} chars, SHA: ${fpBaseline.promptSha256})
+++ Candidate: extraction_v3_b1_opt_r1 (${candLines.length} lines, ${candidateSystemPrompt.length} chars, SHA: ${fpCandidate.promptSha256})
================================================================================\n\n`;

  // Compute a simple line diff
  const maxLines = Math.max(baseLines.length, candLines.length);
  for (let i = 0; i < maxLines; i++) {
    const b = baseLines[i];
    const c = candLines[i];
    if (b === c) {
      diffText += `  ${b}\n`;
    } else {
      if (b !== undefined) diffText += `- ${b}\n`;
      if (c !== undefined) diffText += `+ ${c}\n`;
    }
  }
  fs.writeFileSync(path.join(EXPORT_DIR, 'prompt-diff.txt'), diffText, 'utf8');

  // 11. Manifest: manifest.json
  const manifest = {
    generatedAt: new Date().toISOString(),
    exportDirectory: EXPORT_DIR,
    activePromptVersionInProduction: V3_PROMPT_VERSION,
    pipelineContract: 'Hybrid V3 (wifran.extractor.card/3.0)',
    files: [
      {
        filename: 'baseline-effective-prompt.txt',
        description: 'Complete effective baseline prompt (extraction_v3_stage2_r1) including system prompt and user prompts',
        fileSizeBytes: fs.statSync(path.join(EXPORT_DIR, 'baseline-effective-prompt.txt')).size,
        sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(EXPORT_DIR, 'baseline-effective-prompt.txt'))).digest('hex'),
        characterCount: baselineExportText.length,
        promptVersion: V3_PROMPT_VERSION_BASELINE,
        isActiveDefault: true
      },
      {
        filename: 'candidate-effective-prompt.txt',
        description: 'Complete effective candidate prompt (extraction_v3_b1_opt_r1) including system prompt and user prompts',
        fileSizeBytes: fs.statSync(path.join(EXPORT_DIR, 'candidate-effective-prompt.txt')).size,
        sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(EXPORT_DIR, 'candidate-effective-prompt.txt'))).digest('hex'),
        characterCount: candidateExportText.length,
        promptVersion: V3_PROMPT_VERSION_CANDIDATE,
        isActiveDefault: false
      },
      {
        filename: 'response-schema.json',
        description: 'Complete GenAI response schema JSON (wifran.extractor.card/3.0)',
        fileSizeBytes: fs.statSync(path.join(EXPORT_DIR, 'response-schema.json')).size,
        sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(EXPORT_DIR, 'response-schema.json'))).digest('hex'),
        schemaVersion: V3_EXTRACTION_SCHEMA_VERSION,
        baselineSchemaSha256: fpBaseline.schemaSha256,
        candidateSchemaSha256: fpCandidate.schemaSha256,
        isSchemaIdenticalAcrossVersions: fpBaseline.schemaSha256 === fpCandidate.schemaSha256
      },
      {
        filename: 'effective-request-configurations.json',
        description: 'Detailed resolved runtime request configuration parameters for Baseline and Candidate runs',
        fileSizeBytes: fs.statSync(path.join(EXPORT_DIR, 'effective-request-configurations.json')).size,
        sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(EXPORT_DIR, 'effective-request-configurations.json'))).digest('hex')
      },
      {
        filename: 'assembled-request-examples.json',
        description: 'Exact ordered structures passed to Gemini SDK with complete image metadata descriptors replacing binary base64',
        fileSizeBytes: fs.statSync(path.join(EXPORT_DIR, 'assembled-request-examples.json')).size,
        sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(EXPORT_DIR, 'assembled-request-examples.json'))).digest('hex')
      },
      {
        filename: 'field-semantics-notes.md',
        description: 'Detailed guide to field semantics, packaging/promo separation, and deterministic downstream normalizers',
        fileSizeBytes: fs.statSync(path.join(EXPORT_DIR, 'field-semantics-notes.md')).size,
        sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(EXPORT_DIR, 'field-semantics-notes.md'))).digest('hex')
      },
      {
        filename: 'prompt-diff.txt',
        description: 'Line-by-line comparison of baseline and candidate system instructions',
        fileSizeBytes: fs.statSync(path.join(EXPORT_DIR, 'prompt-diff.txt')).size,
        sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(EXPORT_DIR, 'prompt-diff.txt'))).digest('hex')
      }
    ]
  };

  fs.writeFileSync(path.join(EXPORT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

  console.log('Successfully generated all review export files:');
  manifest.files.forEach(f => {
    console.log(`  - ${f.filename}: ${(f.fileSizeBytes / 1024).toFixed(1)} KB (SHA: ${f.sha256.slice(0, 16)}...)`);
  });
  console.log('\nExport complete.');
}

runExport().catch(err => {
  console.error('Fatal export error:', err);
  process.exit(1);
});
