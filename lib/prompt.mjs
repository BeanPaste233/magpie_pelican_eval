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

export const TEST_PROMPTS = Object.freeze([
  { id: PROMPT_ID, label: '鹈鹕耗时', text: PELICAN_PROMPT, expected: null },
  { id: 'dingdong-v1', label: '叮咚鸡', text: '叮咚鸡', expected: '大狗叫' },
  { id: 'ciallo-v1', label: 'Ciallo', text: 'Ciallo', expected: 'Ciallo～(∠・ω< )⌒★' },
].map(test => Object.freeze({ ...test, sha: createHash('sha256').update(test.text, 'utf8').digest('hex') })));

export function findTestPrompt(id) {
  return TEST_PROMPTS.find(test => test.id === id);
}

export function testPromptId(id) {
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
