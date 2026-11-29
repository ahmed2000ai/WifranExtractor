import json
import glob
import os

draft = json.load(open('Extracts/lulu-hypermarket-63803769-jeddah/staged-draft.json', encoding='utf-8'))
bak = json.load(open('Extracts/lulu-hypermarket-63803769-jeddah/staged-draft.json.bak', encoding='utf-8'))

search_queries = [
    ("Loacker", ["p019_001", "p019_009"]),
    ("Galaxy", ["p024_006"]),
    ("Dr.Oetker", ["p024_006"]),
    ("Cake", ["p024_006", "p041_003"]),
    ("Date Cake", ["p041_003"]),
    ("Dettol", ["p041_003"]),
    ("Ariel", ["p050_001"]),
    ("Fairy", ["p050_001"]),
    ("Veet", ["p056_007"]),
    ("Fine", ["p056_007", "p056_011", "p057_004"]),
    ("Tissue", ["p052_004", "p052_005", "p056_007"])
]

print("=== SEARCHING DRAFT ITEMS ===")
for q, rel_ids in search_queries:
    matches = [i for i in draft['items'] if q.lower() in (i.get('titleEn') or '').lower() or q.lower() in (i.get('brand') or '').lower()]
    print(f"\nQuery '{q}': found {len(matches)} items in current staged-draft:")
    for m in matches[:5]:
        print(f"  - {m['id']} (p{m.get('sourcePage')}): '{m.get('titleEn')}' | Brand: '{m.get('brand')}' | Price: {m.get('promoPrice')}")

print("\n=== COMPARING DRAFT VS BAK FOR SPECIFIC IDS ===")
for sid in ['leaflet-001_p019_001', 'leaflet-001_p019_009', 'leaflet-001_p024_006', 'leaflet-001_p041_003', 'leaflet-001_p050_001', 'leaflet-001_p056_007']:
    d = next((i for i in draft['items'] if i['id'] == sid), None)
    b = next((i for i in bak['items'] if i['id'] == sid), None)
    print(f"\nID: {sid}")
    print(f"  DRAFT: titleEn='{d.get('titleEn')}' brand='{d.get('brand')}' page={d.get('sourcePage')} price={d.get('promoPrice')}")
    print(f"  BAK:   titleEn='{b.get('titleEn')}' brand='{b.get('brand')}' page={b.get('sourcePage')} price={b.get('promoPrice')}")
