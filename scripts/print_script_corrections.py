import re

content = open('scripts/apply-verified-recovery-corrections.ts', encoding='utf-8').read()
matches = re.findall(r"id:\s*['\"]([^'\"]+)['\"].*?evidenceNote:\s*['\"]([^'\"]+)['\"]", content, re.DOTALL)
print(f"Total corrections in script: {len(matches)}")
for cid, note in matches:
    print(f"{cid} -> {note}")
