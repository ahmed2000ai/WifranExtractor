import fs from 'fs';
import path from 'path';

const draftPath = path.resolve('Extracts/prime-supermarket-471805961-jeddah/staged-draft.json');
const draft = JSON.parse(fs.readFileSync(draftPath, 'utf8'));

console.log('Total items in staged-draft.json:', draft.items ? draft.items.length : 'NO items array, keys: ' + Object.keys(draft).join(','));

if (draft.items) {
  draft.items.forEach((item: any, i: number) => {
    console.log(`[${i+1}] ID: ${item.sourceOfferId || item.id} | Parent: ${item.parentId || 'none'} | Status: ${item.assortment_status || item.status} | Brand: "${item.brand}" | TitleEn: "${item.titleEn}" | Price: ${item.price} | Box: ${JSON.stringify(item.box)}`);
  });
}
