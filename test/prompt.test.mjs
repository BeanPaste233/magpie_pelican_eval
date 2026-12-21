import test from 'node:test';
import assert from 'node:assert/strict';
import { PELICAN_PROMPT, PROMPT_ID, PROMPT_SHA256, extractHtml, previewDocument, clipContent } from '../lib/prompt.mjs';

test('the pelican prompt is frozen and hashed', () => {
  const fence = String.fromCharCode(96).repeat(3);
  const expected = [
    '不使用任何工具，也不要创建或修改文件，直接在回复中完成以下任务：',
    '',
    '创建一个 HTML，内容是 SVG 绘制一个鹈鹕骑自行车的 2D 动画，你不需要任何测试，不要使用外部资产。',
    '',
    '在一个 ' + fence + 'html 代码块中给出完整的 HTML 文件。',
  ].join('\n');
  assert.equal(PROMPT_ID, 'pelican-original-v1');
  assert.equal(PELICAN_PROMPT, expected);
  assert.equal(PROMPT_SHA256, '313b5c5b5ba2ab1af72ad9ac156f1461216be3db18ec60248c1ea1b074a8aa87');
});

test('extractHtml recognises html fences, markup fences and bare HTML', () => {
  const fence = String.fromCharCode(96).repeat(3);
  assert.equal(extractHtml('前言\n' + fence + 'html\n<div>ok</div>\n' + fence + '\n尾'), '<div>ok</div>');
  assert.equal(extractHtml(fence + 'HTML\n<!doctype html><p>upper</p>\n' + fence), '<!doctype html><p>upper</p>');
  assert.equal(extractHtml('x\n' + fence + 'js\n<s>markup</s>\n' + fence), '<s>markup</s>');
  assert.equal(extractHtml('<p>bare</p>'), '<p>bare</p>');
  assert.equal(extractHtml('just prose, no markup'), null);
  assert.equal(extractHtml(''), null);
});

test('previewDocument adds the no-network CSP in the right place', () => {
  const withHead = previewDocument('<html><head><title>x</title></head><body><script>1</script></body></html>');
  assert.match(withHead, /<head><meta http-equiv="Content-Security-Policy"/);
  assert.match(withHead, /connect-src 'none'/);
  assert.match(withHead, /default-src 'none'/);
  const afterDoctype = previewDocument('<!doctype html><p>hi</p>');
  assert.ok(afterDoctype.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy"'));
  const bare = previewDocument('<svg></svg>');
  assert.ok(bare.startsWith('<meta http-equiv="Content-Security-Policy"'));
  assert.equal(previewDocument(''), '');
});

test('clipContent keeps UTF-8 valid and flags truncation', () => {
  const small = clipContent('小');
  assert.deepEqual(small, { text: '小', truncated: false });
  const big = clipContent('鹈'.repeat(100000));
  assert.equal(big.truncated, true);
  assert.ok(Buffer.byteLength(big.text, 'utf8') <= 256 * 1024);
  assert.equal(big.text.includes('\uFFFD'), false);
});
