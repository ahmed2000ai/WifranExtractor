import fs from 'fs';

const rawArmC = JSON.parse(fs.readFileSync('benchmarks/prime-three-page-resolution-20261122/raw_responses/arm_c_gemini-4-hydrogen_200dpi_p3.raw.json', 'utf8'));
const parsedC = JSON.parse(rawArmC.rawResponseText);

console.log('=== ACTUAL AI EXTRACTIONS FOR PAGE 3 (ARM C) ===');
parsedC.offers?.forEach((o: any, i: number) => {
  console.log(`[#${i+1}] Brand: "${o.brand}" | TitleEn: "${o.english_title}" | Price: ${o.promo_price} | Original: ${o.original_price} | Size: "${o.size_text}"`);
});

const rawArmA = JSON.parse(fs.readFileSync('benchmarks/prime-three-page-resolution-20261122/raw_responses/arm_a_gemini-3.8-flash_200dpi_p3.raw.json', 'utf8'));
const parsedA = JSON.parse(rawArmA.rawResponseText);
console.log('\n=== ACTUAL AI EXTRACTIONS FOR PAGE 3 (ARM A) ===');
parsedA.offers?.forEach((o: any, i: number) => {
  console.log(`[#${i+1}] Brand: "${o.brand}" | TitleEn: "${o.english_title}" | Price: ${o.promo_price} | Original: ${o.original_price} | Size: "${o.size_text}"`);
});
