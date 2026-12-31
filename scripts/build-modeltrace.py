"""Build the ModelTrace reference bank from pinned public, offline reference sets."""
import json
import sys
from pathlib import Path

modeltrace, dubias = map(Path, sys.argv[1:])
sys.path.insert(0, str(modeltrace.resolve()))
from bank_builder import build_bank, read_rows, parse_numbers, count_numbers

rows = []
for family in ('gpt', 'claude'):
    for row in read_rows(modeltrace / 'data' / (family + '_reference.jsonl')):
        rows.append(dict(row, family_id=family, family_name='GPT' if family == 'gpt' else 'Claude'))

# Keep one complete low-effort reference group per additional GPT label.
extra = {'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.3-astra'}
with (dubias / 'data/unified_reference.jsonl').open(encoding='utf8') as stream:
    for line in stream:
        group = json.loads(line)
        label = group['model']['id']
        if label not in extra or group['source']['channel'] != 'openrouter/openai' or group['request']['reasoning_effort'] != 'low':
            continue
        extra.remove(label)
        assert group['purpose'] == 'reference' and len(group['samples']) == 36
        for sample in group['samples']:
            nums = parse_numbers(sample['text'])
            assert len(nums) >= max(80, sample['expected_count'] * 0.55)
            rows.append(dict(source=label, family_id='gpt', family_name='GPT',
                             condition_id=sample['condition'], challenge_id=sample['challenge_id'],
                             numbers=nums, counts=count_numbers(nums)))
assert not extra
bank = build_bank(rows)
assert len(bank['models']) == 20 and not bank['calibration']['3']['fallback']
print(bank['calibration']['3'])
out = Path('vendor/modeltrace/bank.json')
out.parent.mkdir(parents=True, exist_ok=True)
out.write_text(json.dumps(bank, ensure_ascii=False, separators=(',', ':')) + '\n', encoding='utf8')
