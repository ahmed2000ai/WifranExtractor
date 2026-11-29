import json

draft = json.load(open('Extracts/lulu-hypermarket-63803769-jeddah/staged-draft.json', encoding='utf-8'))
bak = json.load(open('Extracts/lulu-hypermarket-63803769-jeddah/staged-draft.json.bak', encoding='utf-8'))

d_items = {i['id']: i for i in draft['items']}
b_items = {i['id']: i for i in bak['items']}

print(f"Draft total items: {len(d_items)}")
print(f"Bak total items:   {len(b_items)}")

# Check missing or added keys
diff_keys = set(d_items.keys()) ^ set(b_items.keys())
print(f"Key differences: {len(diff_keys)}")

identity_changed = []
field_changes = {}

for cid, d in d_items.items():
    b = b_items.get(cid)
    if not b:
        continue
    
    # Check identity fields
    t_en = d.get('titleEn') != b.get('titleEn')
    t_ar = d.get('titleAr') != b.get('titleAr')
    brand = d.get('brand') != b.get('brand')
    p_promo = d.get('promoPrice') != b.get('promoPrice')
    p_orig = d.get('originalPrice') != b.get('originalPrice')
    
    if t_en or t_ar or brand or p_promo or p_orig:
        identity_changed.append({
            'id': cid,
            'titleEn': (b.get('titleEn'), d.get('titleEn')),
            'titleAr': (b.get('titleAr'), d.get('titleAr')),
            'brand': (b.get('brand'), d.get('brand')),
            'promoPrice': (b.get('promoPrice'), d.get('promoPrice')),
            'originalPrice': (b.get('originalPrice'), d.get('originalPrice'))
        })
    
    # Check what fields changed in total
    for k in d.keys():
        if d.get(k) != b.get(k):
            field_changes[k] = field_changes.get(k, 0) + 1

print(f"\nOffers with changed Identity (Title / Brand / Prices): {len(identity_changed)}")
for ch in identity_changed:
    print("  Changed:", ch)

print(f"\nAll Field Change Counts across 728 offers:")
for k, count in sorted(field_changes.items(), key=lambda x: -x[1]):
    print(f"  {k}: {count} offers modified")
