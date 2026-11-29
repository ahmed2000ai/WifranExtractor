import fs from 'fs';

const items = JSON.parse(fs.readFileSync('benchmark_results/forensic_26_blocked_details.json', 'utf8'));

for (const item of items) {
  const math = item.inner_pack_count * item.each_size_value;
  const match = Math.abs(math - item.total_content_value) < 0.01;
  console.log(`[${item.id}]`);
  console.log(`  EN: "${item.titleEn}" | AR: "${item.titleAr}"`);
  console.log(`  sizeOrWeight: "${item.sizeOrWeight}"`);
  console.log(`  inner_pack: ${item.inner_pack_count}, each: ${item.each_size_value} ${item.each_size_unit}, total: ${item.total_content_value} ${item.total_content_unit}, unit: ${item.sale_unit_type}`);
  console.log(`  math check (${item.inner_pack_count} * ${item.each_size_value} = ${math}): matches total? ${match}`);
  console.log(`  conflicts:`, item.conflictCodes, `quarantines:`, item.quarantineReasons);
}
