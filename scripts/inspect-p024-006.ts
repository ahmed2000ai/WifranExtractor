import fs from 'fs';
import { revalidateOfferItem } from '../src/shared/utils/offerRevalidation';

const draft = JSON.parse(fs.readFileSync('Extracts/lulu-hypermarket-63803769-jeddah/staged-draft.json', 'utf8'));
const item = draft.items.find((it: any) => it.sourceOfferId === 'leaflet-001_p024_006');
const reval = revalidateOfferItem({ item, confirmConflictResolution: true });
console.log('p024_006 reval:', reval);
