import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { generateChallenges as dubiasChallenges } from '../vendor/dubias/challenge-browser.js';
import { decodeDetector } from '../vendor/dubias/detector-codec.js';
import { analyzeSharedOutputs, supportsSharedDetector } from '../vendor/dubias/shared-detector.js';
import { parseNumbers, requestedNumbers } from '../vendor/dubias/fingerprint-core.js';
import { DUBIAS } from './prompt.mjs';
import { SampleError } from './probe.mjs';

const asset = path => readFile(new URL('../vendor/' + path, import.meta.url));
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
  if (result.used_outputs !== DUBIAS.samples || !result.prediction || !Number.isFinite(result.probability) ||
      result.probability < DUBIAS.confidence || result.probability > 1) return null;
  if (result.prediction === target) return true;
  return result.prediction.startsWith('gpt-') ? false : null;
}

function validateSample(text, expected, samples) {
  if (Array.from(text).length > DUBIAS.maxChars) throw new SampleError('Dubias 采样回答过长');
  const numbers = requestedNumbers(parseNumbers(text), expected);
  if (numbers.length < Math.ceil(expected * 0.55)) throw new SampleError('Dubias 有效数字不足');
  if (samples.some(prior => prior.slice(0, numbers.length).every((n, k) => n === numbers[k]))) {
    throw new SampleError('出现重复或截取的样本，无法确认独立采样');
  }
  return numbers;
}

export async function detectFingerprints({ run, progress, signal, now = Date.now }, ask, checks) {
  const target = run.model.split('/').at(-1).toLowerCase();
  const report = run.fingerprint = { status: 'unknown', target, model: null, probability: null, attempts: 0, retries: 0 };
  const engine = await fingerprintBank();
  if (!engine.bank.models.some(m => m.id === target)) throw new Error(`Dubias 指纹库未收录 ${target}，未发起采样`);
  const outputs = [], samples = [];
  // Retry only the missing group, with its original challenge but a fresh session.
  for (const { prompt, expected_count } of dubiasChallenges(DUBIAS.samples)) {
    const sample = outputs.length + 1;
    let replacement = false;
    for (;;) {
      signal.throwIfAborted();
      if (replacement) report.retries++;
      report.attempts++;
      const suffix = replacement ? ` · 补采 ${report.retries}/${DUBIAS.maxRetries}` : '';
      Object.assign(progress, { sample, sampleStartedAt: now(), retries: report.retries });
      try {
        const text = await ask(`Dubias 采样 ${sample}/${DUBIAS.samples}${suffix}`, prompt);
        samples.push(validateSample(text, expected_count, samples));
        outputs.push({ text, expected_count });
        break;
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof SampleError) || report.retries >= DUBIAS.maxRetries) throw error;
        replacement = true;
      }
    }
  }
  progress.stage = '指纹分析中';
  progress.sampleStartedAt = null;
  const result = engine.score(outputs);
  const passed = fingerprintVerdict(target, result);
  report.model = result.prediction || null;
  report.probability = Number.isFinite(result.probability) ? result.probability : null;
  report.status = passed === null ? 'unknown' : passed ? 'normal' : 'suspected';
  const detail = report.model && report.probability !== null
    ? `首选 ${report.model} · 库内概率 ${(100 * report.probability).toFixed(2)}% · 目标 ${target} · 3 组 · 补采 ${report.retries} 次`
    : '数字分布异常或参考库无法给出有效排名';
  checks[0] = { label: 'Dubias', detail, status: passed === null ? 'unknown' : passed ? 'pass' : 'fail' };
  if (passed === null) {
    if (report.model && !report.model.startsWith('gpt-')) throw new Error('首选为其他模型家族，无法判定');
    throw new Error('Dubias 置信度不足或样本无效，无法判定');
  }
  return { passed, note: passed ? `Dubias 匹配 ${target}` : `Dubias 指向 ${report.model}，与 ${target} 不符` };
}
