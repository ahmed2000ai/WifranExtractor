import fs from 'fs';
import path from 'path';

const benchmarkDir = path.resolve('benchmarks/prime-three-page-resolution-20261122');
const rawDir = path.join(benchmarkDir, 'raw_responses');

interface RawFile {
  arm: string;
  label: string;
  model: string;
  thinkingLevel: string;
  dpi: number;
  pageNumber: number;
  durationMs: number;
  tokens: { prompt: number; candidates: number; thoughts: number; cached: number; total: number };
  rawResponseText: string;
}

const entries = [
  { arm: 'ARM_A (Flash 200 DPI)', file: 'arm_a_gemini-3.8-flash_200dpi_p1.raw.json', page: 1 },
  { arm: 'ARM_B (Flash 400 DPI)', file: 'arm_b_gemini-3.8-flash_400dpi_p1.raw.json', page: 1 },
  { arm: 'ARM_C (Hydrogen 200 DPI)', file: 'arm_c_gemini-4-hydrogen_200dpi_p1.raw.json', page: 1 },
  { arm: 'ARM_D (Hydrogen 400 DPI)', file: 'arm_d_gemini-4-hydrogen_400dpi_p1.raw.json', page: 1 },
  { arm: 'ARM_A (Flash 200 DPI)', file: 'arm_a_gemini-3.8-flash_200dpi_p3.raw.json', page: 3 },
  { arm: 'ARM_B (Flash 400 DPI)', file: 'arm_b_gemini-3.8-flash_400dpi_p3.raw.json', page: 3 },
  { arm: 'ARM_C (Hydrogen 200 DPI)', file: 'arm_c_gemini-4-hydrogen_200dpi_p3.raw.json', page: 3 },
  { arm: 'ARM_D (Hydrogen 400 DPI)', file: 'arm_d_gemini-4-hydrogen_400dpi_p3.raw.json', page: 3 },
  { arm: 'ARM_A (Flash 200 DPI)', file: 'arm_a_gemini-3.8-flash_200dpi_p5.raw.json', page: 5 },
  { arm: 'ARM_B (Flash 400 DPI)', file: 'arm_b_gemini-3.8-flash_400dpi_p5.raw.json', page: 5 },
  { arm: 'ARM_C (Hydrogen 200 DPI)', file: 'arm_c_gemini-4-hydrogen_200dpi_p5.raw.json', page: 5 },
  { arm: 'ARM_D (Hydrogen 400 DPI)', file: 'arm_d_gemini-4-hydrogen_400dpi_p5.raw.json', page: 5 },
];

console.log('================================================================');
console.log(' BENCHMARK COMPARATIVE EXTRACTION AUDIT');
console.log('================================================================\n');

for (const entry of entries) {
  const p = path.join(rawDir, entry.file);
  if (!fs.existsSync(p)) continue;
  const raw: RawFile = JSON.parse(fs.readFileSync(p, 'utf8'));
  const parsed = JSON.parse(raw.rawResponseText);
  const offers = parsed.offers || [];
  console.log(`>>> ${entry.arm} — Page ${entry.page}: ${offers.length} offers | Duration: ${(raw.durationMs/1000).toFixed(1)}s | Tokens: in=${raw.tokens.prompt}, out=${raw.tokens.candidates}, thoughts=${raw.tokens.thoughts}`);
  for (let i = 0; i < Math.min(3, offers.length); i++) {
    const o = offers[i];
    const box = o.components?.product_graphic_box || [0,0,0,0];
    console.log(`   [#${o.offer_number || i+1}] Brand: "${o.brand || 'N/A'}" | En: "${(o.english_title || '').slice(0, 32)}" | Ar: "${(o.arabic_title || '').slice(0, 32)}" | Price: ${o.promo_price} | Box: [${box.join(',')}]`);
  }
}
