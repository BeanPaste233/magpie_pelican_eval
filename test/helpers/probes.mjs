import { readFileSync } from 'node:fs';

// Two disjoint groups of three public holdout answers. No enrollment samples.
export const samples = JSON.parse(readFileSync(new URL('./gpt-6.3-astra.json', import.meta.url)));
export const audioId = 'audio-quiz-v1', fingerprintId = 'dual-fingerprint-v1';
export function answerProbe(res, text, stream = true) {
  const response = { status: 'completed', usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] };
  if (!stream) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(response));
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write('data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: 'ignored' }) + '\n\n');
  res.end('data: ' + JSON.stringify({ type: 'response.completed', response }) + '\n\n');
}

export function successfulProbes() {
  let i = 0;
  return ({ body }, res) => {
    const content = body.input[0].content;
    if (content[1]?.type === 'input_audio') return answerProbe(res, '七、四、二');
    if (content[0].text.includes('糖果')) return answerProbe(res, '答案是 21 颗。', false);
    return answerProbe(res, samples[i++].text);
  };
}
