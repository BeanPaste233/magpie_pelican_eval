import { readFile } from 'node:fs/promises';
import { AUDIO_ID, FINGERPRINT_ID, AUDIO_PROMPT, QUIZ_PROMPT } from './prompt.mjs';
import { requestProbe } from './probe.mjs';
import { GatewayError } from './gateway.mjs';

const digitWords = 'zero one two three four five six seven eight nine'.split(' ');
export function heardDigits(reply) {
  const groups = reply.normalize('NFKC').toLowerCase()
    .replace(/[a-z]+/g, word => digitWords.includes(word) ? String(digitWords.indexOf(word)) : '|')
    .replace(/[零一二三四五六七八九]/g, c => String('零一二三四五六七八九'.indexOf(c)))
    .replace(/[^\p{L}\p{N}|]/gu, '').match(/[0-9]{2,}/g);
  return groups?.length === 1 && groups[0] === '742';
}

export function correctAnswer(reply) {
  const last = reply.trim().split('\n').at(-1).replace(/[ *`：:。]/g, '');
  return /^(?:(?:最终)?答案[为是]?|最少(?:需要)?取出)?21(?:[个颗](?:糖果)?)?[.]?$/.test(last);
}

async function audioQuiz({ fetchImpl, baseUrl, run, signal }, ask, checks) {
  // Older gateways sometimes replaced audio with a text placeholder. Only
  // count a missed transcription against models advertising audio support.
  let capable;
  try {
    const response = await fetchImpl(baseUrl + '/v1/models', {
      signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]), redirect: 'error',
    });
    if (response.ok) {
      const model = (await response.json()).data?.find(m => m.id === run.model);
      const input = model?.modalities?.input ?? model?.input_modalities;
      if (Array.isArray(input)) capable = input.includes('audio');
    } else await response.body?.cancel();
  } catch { signal.throwIfAborted(); }
  if (capable === false) throw new Error('网关未为该模型声明音频输入，请改选支持音频的模型');
  const wav = await readFile(new URL('../assets/digits.wav', import.meta.url));
  const digits = await ask('数字听写 1/2', AUDIO_PROMPT, wav);
  const heard = heardDigits(digits);
  if (!heard && !capable) throw new Error('未听写正确且无法确认网关音频能力，请核对 Magpie 版本和模型');
  checks[0] = { label: '数字听写', status: heard ? 'pass' : 'fail', detail: `目标 742，回答「${digits.slice(0, 80)}」` };
  if (!heard) return { passed: false, note: '音频听写未通过，未继续答题' };
  const answer = await ask('糖果题 2/2', QUIZ_PROMPT);
  const passed = correctAnswer(answer);
  checks[1] = { label: '糖果题', status: passed ? 'pass' : 'fail', detail: `标准答案 21，回答「${answer.slice(-100)}」` };
  return { passed, note: passed ? '音频听写和糖果题均通过' : '听写通过，糖果题未通过' };
}

export async function runJoint(options) {
  const { run, progress, signal } = options;
  const audio = run.promptId === AUDIO_ID;
  if (!audio && run.promptId !== FINGERPRINT_ID) throw new Error('检测方式已停用');
  const checks = run.checks = (audio ? ['数字听写', '糖果题'] : ['Dubias'])
    .map(label => ({ label, status: 'unknown', detail: '未执行' }));
  const ask = async (stage, text, wav) => {
    progress.stage = stage;
    const content = [{ type: 'input_text', text }];
    if (wav) content.push({ type: 'input_audio', audio_url: 'data:audio/wav;base64,' + wav.toString('base64') });
    const answer = await requestProbe({ ...options, content });
    signal.throwIfAborted();
    return answer;
  };
  try {
    const result = audio ? await audioQuiz(options, ask, checks)
      : await (await import('./fingerprints.mjs')).detectFingerprints(options, ask, checks);
    return { ...result, score: result.passed ? 60 : 0 };
  } catch (error) {
    const pending = checks.find(c => c.status === 'unknown' && c.detail === '未执行');
    if (pending) {
      const stage = progress.stage ? `${progress.stage} · ` : '';
      const message = stage + String(error?.message || error);
      pending.detail = signal.aborted ? '检测中断' : message.slice(0, 180);
      if (stage && !signal.aborted) {
        if (error instanceof GatewayError) throw new GatewayError(message, error);
        throw new Error(message, { cause: error });
      }
    }
    throw error;
  } finally {
    const attempts = run.fingerprint ? `请求 ${run.fingerprint.attempts} 次，补采 ${run.fingerprint.retries} 次` : '';
    run.content = [...checks.map(c => `${c.label} · ${c.detail}`), attempts].filter(Boolean).join('\n');
    progress.stage = '正在保存检测结果';
  }
}
