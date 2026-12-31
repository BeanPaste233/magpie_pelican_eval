import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { generateChallenges as dubiasChallenges } from '../vendor/dubias/challenge-browser.js';
import { decodeDetector } from '../vendor/dubias/detector-codec.js';
import { analyzeSharedOutputs, supportsSharedDetector } from '../vendor/dubias/shared-detector.js';
import { parseNumbers, requestedNumbers } from '../vendor/dubias/fingerprint-core.js';

const asset = path => readFile(new URL('../vendor/' + path, import.meta.url));
const minConfidence = 0.95;
let loading;

async function loadDubias() {
  const [compressed, index] = await Promise.all([asset('dubias/detector.bin'), asset('dubias/bank.json')]);
  if (createHash('sha256').update(compressed).digest('hex') !== 'b593a6d57843c72a9a84932f25e2911ad6881a747a95732dbe5f9ef552b9b924') {
    throw new Error('Dubias 参考库校验失败，请重新安装完整插件');
  }
  const detector = decodeDetector(gunzipSync(compressed));
  const bank = JSON.parse(index);
  if (!supportsSharedDetector(bank, detector) || detector.source_reference_sha256 !== bank.reference_sha256) {
    throw new Error('Dubias 参考库不兼容');
  }
  return { bank, score: outputs => analyzeSharedOutputs(outputs, bank, detector) };
}

export function fingerprintBank() {
  // Decode once on the first fingerprint run, never on ordinary page polls.
  return loading ??= loadDubias().catch(error => { loading = null; throw error; });
}

export function fingerprintVerdict(target, result) {
  if (result.used_outputs !== 3 || !result.prediction || !Number.isFinite(result.probability) ||
      result.probability < minConfidence || result.probability > 1) return null;
  return result.prediction === target;
}

export async function detectFingerprints(model, ask, checks) {
  const engine = await fingerprintBank();
  const target = model.split('/').at(-1).toLowerCase();
  if (!engine.bank.models.some(m => m.id === target)) {
    throw new Error(`Dubias 指纹库未收录 ${target}，未发起采样`);
  }
  const outputs = [], samples = [];
  for (const { prompt, expected_count } of dubiasChallenges(3)) {
    const text = await ask(`Dubias 采样 ${outputs.length + 1}/3`, prompt);
    if (text.length > 16384) throw new Error('Dubias 采样回答过长');
    const numbers = requestedNumbers(parseNumbers(text), expected_count);
    if (numbers.length < Math.max(80, Math.ceil(expected_count * 0.55))) throw new Error('Dubias 有效数字不足');
    if (samples.some(prior => prior.slice(0, numbers.length).every((n, k) => n === numbers[k]))) {
      throw new Error('出现重复或截取的样本，无法确认独立采样');
    }
    samples.push(numbers);
    outputs.push({ text, expected_count });
  }
  const result = engine.score(outputs);
  const passed = fingerprintVerdict(target, result);
  const detail = result.prediction && Number.isFinite(result.probability)
    ? `首选 ${result.prediction} · 库内概率 ${(100 * result.probability).toFixed(2)}% · 目标 ${target} · 3 组`
    : '数字分布异常或参考库无法给出有效排名';
  checks[0] = { label: 'Dubias', detail, status: passed === null ? 'unknown' : passed ? 'pass' : 'fail' };
  if (passed === null) throw new Error('Dubias 置信度不足或样本无效，无法判定');
  return { passed, note: passed ? `Dubias 匹配 ${target}` : `Dubias 指向 ${result.prediction}，与 ${target} 不符` };
}
