import path from 'path';
import fs from 'fs';
import { fromPath } from 'pdf2pic';
import sharp from 'sharp';

async function main() {
  const pdfPath = path.resolve('Leaflets/prime-supermarket-471805961-jeddah.pdf');
  const benchmarkDir = path.resolve('benchmarks/prime-three-page-resolution-20261122');
  const pages200Dir = path.join(benchmarkDir, 'rendered_200dpi');
  const pages400Dir = path.join(benchmarkDir, 'rendered_400dpi');

  fs.mkdirSync(pages200Dir, { recursive: true });
  fs.mkdirSync(pages400Dir, { recursive: true });

  const pagesToRender = [1, 3, 5];
  console.log(`Starting PDF rendering for Prime leaflet pages ${pagesToRender.join(', ')}...`);

  // Render 200 DPI
  console.log('Rendering 200 DPI PNGs...');
  const store200 = fromPath(pdfPath, {
    density: 200,
    saveFilename: 'page',
    savePath: pages200Dir,
    format: 'png',
    width: undefined,
    height: undefined
  });

  for (const pageNum of pagesToRender) {
    const dest = path.join(pages200Dir, `page.${pageNum}.png`);
    if (fs.existsSync(dest)) fs.unlinkSync(dest);
    console.log(`  Rendering 200 DPI Page ${pageNum}...`);
    await store200(pageNum, { responseType: 'image' });
    const meta = await sharp(dest).metadata();
    console.log(`    -> Page ${pageNum} @ 200 DPI: ${meta.width}x${meta.height}, size: ${(fs.statSync(dest).size / 1024).toFixed(1)} KB`);
  }

  // Render 400 DPI
  console.log('Rendering 400 DPI PNGs...');
  const store400 = fromPath(pdfPath, {
    density: 400,
    saveFilename: 'page',
    savePath: pages400Dir,
    format: 'png',
    width: undefined,
    height: undefined
  });

  for (const pageNum of pagesToRender) {
    const dest = path.join(pages400Dir, `page.${pageNum}.png`);
    if (fs.existsSync(dest)) fs.unlinkSync(dest);
    console.log(`  Rendering 400 DPI Page ${pageNum}...`);
    await store400(pageNum, { responseType: 'image' });
    const meta = await sharp(dest).metadata();
    console.log(`    -> Page ${pageNum} @ 400 DPI: ${meta.width}x${meta.height}, size: ${(fs.statSync(dest).size / 1024).toFixed(1)} KB`);
  }

  console.log('PDF rendering complete.');
}

main().catch((err) => {
  console.error('Fatal rendering error:', err);
  process.exit(1);
});
