import json

draft = json.load(open('Extracts/lulu-hypermarket-63803769-jeddah/staged-draft.json', encoding='utf-8'))
bak = json.load(open('Extracts/lulu-hypermarket-63803769-jeddah/staged-draft.json.bak', encoding='utf-8'))

# Read the 26 IDs
script_content = open('scripts/apply-verified-recovery-corrections.ts', encoding='utf-8').read()
import re
ids = re.findall(r"id:\s*['\"]([^'\"]+)['\"]", script_content)
# deduplicate keeping order
seen = set()
unique_ids = []
for i in ids:
    if i not in seen:
        seen.add(i)
        unique_ids.append(i)

print(f"Auditing {len(unique_ids)} offers:\n")

discrepancy_count = 0
for uid in unique_ids:
    d = next((x for x in draft['items'] if x['id'] == uid), None)
    b = next((x for x in bak['items'] if x['id'] == uid), None)
    
    if not d:
        print(f"ERROR: {uid} not found in draft!")
        continue
    if not b:
        print(f"ERROR: {uid} not found in bak!")
        continue
    
    # Check if title or brand changed
    title_changed = (d.get('titleEn') != b.get('titleEn')) or (d.get('titleAr') != b.get('titleAr'))
    brand_changed = (d.get('brand') != b.get('brand'))
    
    print(f"[{uid}]")
    print(f"  TitleEn:   \"{d.get('titleEn')}\"")
    print(f"  TitleAr:   \"{d.get('titleAr')}\"")
    print(f"  Brand:     \"{d.get('brand')}\"")
    print(f"  Price:     promo={d.get('promoPrice')}, orig={d.get('originalPrice')}")
    print(f"  CURRENT:   pack={d.get('inner_pack_count')}, each={d.get('each_size_value')}{d.get('each_size_unit')}, tot={d.get('total_content_value')}{d.get('total_content_unit')}, unit={d.get('sale_unit_type')}, mode={d.get('v3RetentionMode')}, status={d.get('status')}")
    print(f"  BACKUP:    pack={b.get('inner_pack_count')}, each={b.get('each_size_value')}{b.get('each_size_unit')}, tot={b.get('total_content_value')}{b.get('total_content_unit')}, unit={b.get('sale_unit_type')}, mode={b.get('v3RetentionMode')}, status={b.get('status')}")
    if title_changed or brand_changed:
        print(f"  *** IDENTITY CHANGED! Title changed: {title_changed}, Brand changed: {brand_changed} ***")
        discrepancy_count += 1
    else:
        print(f"  -> Identity preserved 100% identical.")

print(f"\nTotal identity changes detected: {discrepancy_count} / {len(unique_ids)}")
