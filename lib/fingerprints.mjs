import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { generateChallenges as dubiasChallenges } from '../vendor/dubias/challenge-browser.js';
import { decodeDetector } from '../vendor/dubias/detector-codec.js';
import { analyzeSharedOutputs, supportsSharedDetector } from '../vendor/dubias/shared-detector.js';
import { generateChallenges as traceChallenges } from '../vendor/modeltrace/challenge-browser.js';
import { analyzeGlobalOutputs, parseNumbers } from '../vendor/modeltrace/fingerprint-core.js';

const asset = path => readFile(new URL('../vendor/' + path, import.meta.url));
const minConfidence = 0.95;
let loading;

async function loadBanks() {
  const [compressed, dubias, trace] = await Promise.all([
    asset('dubias/detector.bin'), asset('dubias/bank.json'), asset('modeltrace/bank.json'),
  ]);
  if (createHash('sha256').update(compressed).digest('hex') !== 'b593a6d57843c72a9a84932f25e2911ad6881a747a95732dbe5f9ef552b9b924') {
    throw new Error('Dubias 参考库校验失败，请重新安装完整插件');
  }
  const detector = decodeDetector(gunzipSync(compressed));
  const db = JSON.parse(dubias), mt = JSON.parse(trace);
  if (!supportsSharedDetector(db, detector) || detector.source_reference_sha256 !== db.reference_sha256 ||
      mt.models.length !== 20 || !mt.calibration?.[3]?.beta) throw new Error('模型指纹库不兼容');
  return [
    { label: 'Dubias', bank: db, challenges: dubiasChallenges, score: outputs => analyzeSharedOutputs(outputs, db, detector) },
    { label: 'ModelTrace', bank: mt, challenges: traceChallenges, score: outputs => analyzeGlobalOutputs(outputs, mt) },
  ];
}

export function fingerprintBanks() {
  // Decode once on the first fingerprint run, never on ordinary page polls.
  return loading ??= loadBanks().catch(error => { loading = null; throw error; });
}

export function fingerprintVerdict(target, predictions) {
  if (predictions.length !== 2 || predictions.some(r => !r.prediction || r.used_outputs !== 3 ||
      !Number.isFinite(r.probability) || r.probability < minConfidence || r.probability > 1)) return null;
  if (predictions[0].prediction !== predictions[1].prediction) return null;
  return predictions[0].prediction === target;
}

export async function detectFingerprints(model, ask, checks) {
  const banks = await fingerprintBanks();
  const target = model.split('/').at(-1).toLowerCase();
  if (!banks.every(engine => engine.bank.models.some(m => m.id === target))) {
    throw new Error(`两套指纹库未同时收录 ${target}，未发起采样`);
  }
  const predictions = [], samples = [];
  for (const [i, engine] of banks.entries()) {
    const outputs = [];
    for (const { prompt, expected_count } of engine.challenges(3)) {
      const text = await ask(`${engine.label} 采样 ${outputs.length + 1}/3`, prompt);
      if (text.length > 16384) throw new Error(`${engine.label} 采样回答过长`);
      const numbers = parseNumbers(text).slice(0, expected_count);
      if (numbers.length < Math.max(80, Math.ceil(expected_count * 0.55))) throw new Error(`${engine.label} 有效数字不足`);
      if (samples.some(prior => prior.slice(0, numbers.length).every((n, k) => n === numbers[k]))) {
        throw new Error('出现重复或截取的样本，无法确认独立采样');
      }
      samples.push(numbers);
      outputs.push({ text, expected_count });
    }
    const result = engine.score(outputs);
    predictions.push(result);
    const confident = result.used_outputs === 3 && result.prediction && Number.isFinite(result.probability) && result.probability >= minConfidence;
    const detail = result.prediction && Number.isFinite(result.probability)
      ? `首选 ${result.prediction} · 库内概率 ${(100 * result.probability).toFixed(2)}% · 目标 ${target} · 3 组`
      : '数字分布异常或参考库无法给出有效排名';
    checks[i] = { label: engine.label, detail, status: !confident ? 'unknown' : result.prediction === target ? 'pass' : 'fail' };
  }
  const passed = fingerprintVerdict(target, predictions);
  if (passed === null) throw new Error('指纹结论冲突或置信度不足，无法判定');
  return { passed, note: passed ? `两套指纹均匹配 ${target}` : `两套指纹均指向 ${predictions[0].prediction}，与 ${target} 不符` };
}
