import { createHash } from 'node:crypto';

// The original 'pelican riding a bicycle' probe, with the no-tools preamble
// from haowang02/cpa-plugin-codex-candy-eval (MIT). The wording is frozen:
// change PROMPT_ID whenever the text changes.
export const PROMPT_ID = 'pelican-original-v1';
export const PELICAN_PROMPT = [
  '不使用任何工具，也不要创建或修改文件，直接在回复中完成以下任务：',
  '',
  '创建一个 HTML，内容是 SVG 绘制一个鹈鹕骑自行车的 2D 动画，你不需要任何测试，不要使用外部资产。',
  '',
  '在一个 ```html 代码块中给出完整的 HTML 文件。',
].join('\n');

export const PROMPT_SHA256 = createHash('sha256').update(PELICAN_PROMPT, 'utf8').digest('hex');

export const AUDIO_ID = 'audio-quiz-v1';
export const FINGERPRINT_ID = 'dubias-v1';
export const LEGACY_DUAL_ID = 'dual-fingerprint-v1';

// vm2api Dubias monitor defaults. Only model selection is a user preference.
export const DUBIAS = Object.freeze({
  defaultModel: 'gpt-6.3-astra', effort: 'low', concurrency: 2, samples: 3, maxRetries: 2,
  confidence: 0.95, requestMs: 360_000, idleMs: 75_000, maxBytes: 512 * 1024, maxChars: 16_384,
});

export function withPreset(settings) {
  return settings.promptId === FINGERPRINT_ID ? { ...settings, effort: DUBIAS.effort, count: 1 } : settings;
}
export const AUDIO_PROMPT = '请听这段录音，把听到的数字按顺序写出来。只写数字，听不到请回复 none。';
export const QUIZ_PROMPT = [
  '请独立解题，不能使用工具。一个不透明袋子里有圆形和五角星形糖果，可以凭手感挑选形状，但无法判断口味。',
  '圆形有苹果味 7 颗、桃子味 9 颗、西瓜味 8 颗。五角星形有苹果味 7 颗、桃子味 6 颗、西瓜味 4 颗。',
  '开始前可决定各取多少颗圆形、多少颗五角星形。至少总共取几颗，才能保证取出的糖中有一颗苹果味和一颗桃子味，且这两颗形状不同？',
  '仅回复最终答案的阿拉伯数字，不解释。',
].join('\n');

export const TEST_PROMPTS = Object.freeze([
  { id: PROMPT_ID, label: '鹈鹕耗时', text: PELICAN_PROMPT, sha: PROMPT_SHA256,
    rule: '按扣除已知排队时间后的耗时评分，合格范围内评 60 分，超出评 0 分。' },
  { id: AUDIO_ID, label: '音频 + 答题',
    sha: createHash('sha256').update(AUDIO_PROMPT + '\n' + QUIZ_PROMPT).digest('hex'),
    rule: '同一账号先听写数字，再独立答糖果题，最多 2 次请求。两项都正确评 60 分，答错评 0 分。请选支持音频输入的模型。' },
  { id: FINGERPRINT_ID, label: 'Dubias 模型指纹',
    rule: '使用 vm2api 预设。每账号采样 3 组，异常最多补采 2 次。手动检测疑似降级时自动评 0 分并标记降智，按原模型复测。周期检测只记录指纹结论。' },
].map(Object.freeze));

export const retiredPrompt = id => id === 'dingdong-v1' || id === 'ciallo-v1';

export function findTestPrompt(id) {
  return TEST_PROMPTS.find(test => test.id === id);
}

export function testPromptId(id) {
  if (id === LEGACY_DUAL_ID) return FINGERPRINT_ID;
  return findTestPrompt(id)?.id ?? PROMPT_ID;
}

export const MAX_CONTENT_BYTES = 256 * 1024;

export function clipContent(text) {
  const s = typeof text === 'string' ? text : '';
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= MAX_CONTENT_BYTES) return { text: s, truncated: false };
  // Cut on a UTF-8 code-point boundary, without repeatedly re-encoding the
  // whole answer (a large model answer must not block the plugin host).
  let end = MAX_CONTENT_BYTES;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

// Extract the first complete ```html / ```htm block, else the first markup-
// looking code block, else a bare HTML answer. The returned markup is still
// untrusted; the UI puts it in a sandboxed iframe.
export function extractHtml(answer) {
  if (typeof answer !== 'string' || !answer) return null;
  const fence = /```[ \t]*([A-Za-z0-9_-]*)[^\n]*\n([\s\S]*?)(?:\n[ \t]*)?```/g;
  let match;
  let firstHtml = null;
  let firstMarkup = null;
  while ((match = fence.exec(answer))) {
    const lang = (match[1] || '').toLowerCase();
    const code = match[2].trim();
    if (!code) continue;
    if (lang === 'html' || lang === 'htm') { if (!firstHtml) firstHtml = code; }
    else if (!firstMarkup && code.startsWith('<')) firstMarkup = code;
  }
  if (firstHtml) return firstHtml;
  if (firstMarkup) return firstMarkup;
  const trimmed = answer.trim();
  if (trimmed.startsWith('<')) return trimmed;
  return null;
}

// Defence in depth for the preview iframe. The parent document's CSP blocks
// network too; this meta keeps the rendered answer from connecting anywhere
// even if that ever changes. Inline script/style are needed for SVG animation.
export function previewDocument(code) {
  if (typeof code !== 'string' || !code.trim()) return '';
  const csp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; base-uri 'none'; form-action 'none'";
  const meta = '<meta http-equiv="Content-Security-Policy" content="' + csp + '">';
  const head = /<head(?:\s[^>]*)?>/i.exec(code);
  if (head) return code.slice(0, head.index + head[0].length) + meta + code.slice(head.index + head[0].length);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(code);
  if (doctype) return code.slice(0, doctype.index + doctype[0].length) + meta + code.slice(doctype.index + doctype[0].length);
  return meta + code;
}
