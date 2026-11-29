import fs from 'fs';
import path from 'path';

function searchDir(dir: string, results: string[]) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== '.git' && entry.name !== 'out') {
        searchDir(fullPath, results);
      }
    } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
      const content = fs.readFileSync(fullPath, 'utf8');
      if (content.includes('calculateGeminiCost')) {
        results.push(fullPath);
      }
    }
  }
}

const files: string[] = [];
searchDir('src', files);

console.log('Files calling or referencing calculateGeminiCost in src/:');
files.forEach(f => {
  console.log(`\n--- ${f} ---`);
  const lines = fs.readFileSync(f, 'utf8').split('\n');
  lines.forEach((line, i) => {
    if (line.includes('calculateGeminiCost')) {
      console.log(`  Line ${i+1}: ${line.trim()}`);
    }
  });
});
