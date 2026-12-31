// Build exactly one tarball for npm, GitHub Releases and the Docker check.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
assert.equal(pkg.name, 'magpie-pelican-eval');
assert.match(pkg.version, /^[0-9]+[.][0-9]+[.][0-9]+$/);
if (process.env.GITHUB_REF_TYPE === 'tag') {
  assert.equal(process.env.GITHUB_REF_NAME, `v${pkg.version}`, 'Git tag must match package version');
}
assert.ok(!pkg.private && pkg.publishConfig.access === 'public');
assert.ok(pkg.keywords.includes('magpie-page') && pkg.keywords.includes('magpie-plugin'));
assert.equal(pkg.magpie.page.file, 'page/index.html');
assert.equal(pkg.magpie.page.icon, 'page/icon.svg');
assert.equal(pkg.main, './index.mjs');
assert.equal(new URL(pkg.magpie.icon).protocol, 'https:');
for (const lang of ['zh', 'en']) {
  const summary = pkg.magpie.summary[lang];
  assert.ok(summary?.trim() && Buffer.byteLength(summary) <= 300 && !/[\r\n]/.test(summary));
}

const output = new URL('../dist/', import.meta.url);
await mkdir(output, { recursive: true });
const args = ['pack', '--json', '--ignore-scripts', '--pack-destination', 'dist'];
const npm = process.env.npm_execpath;
const [pack] = JSON.parse(execFileSync(npm ? process.execPath : 'npm', npm ? [npm, ...args] : args, {
  cwd, encoding: 'utf8', shell: !npm && process.platform === 'win32',
}));
// An extra file (credentials, run history or a test fixture) must stop a release.
const expected = [
  'LICENSE', 'README.md', 'package.json', 'index.mjs',
  'lib/admin.mjs', 'lib/boost.mjs', 'lib/gateway.mjs', 'lib/prompt.mjs', 'lib/rotation.mjs',
  'lib/service.mjs', 'lib/store.mjs', 'lib/timing.mjs',
  'assets/digits.wav', 'lib/joint.mjs', 'lib/probe.mjs',
  'lib/fingerprints.mjs', 'vendor/NOTICE.md', 'vendor/dubias/LICENSE',
  'vendor/dubias/bank.json', 'vendor/dubias/detector.bin', 'vendor/dubias/challenge-browser.js',
  'vendor/dubias/detector-codec.js', 'vendor/dubias/fingerprint-core.js', 'vendor/dubias/positional.js',
  'vendor/dubias/rerank-wasm.js', 'vendor/dubias/rerank.js', 'vendor/dubias/shared-detector.js',
  'vendor/modeltrace/LICENSE', 'vendor/modeltrace/bank.json', 'vendor/modeltrace/challenge-browser.js',
  'vendor/modeltrace/fingerprint-core.js',
  'page/boot.js', 'page/icon.svg', 'page/index.html', 'ui/app.js', 'ui/index.html', 'ui/style.css',
  'docs/screenshots/ui-smoke.png', 'docs/screenshots/ui-dark.png',
];
assert.deepEqual(pack.files.map((f) => f.path).sort(), expected.sort(), 'Unexpected package contents');
assert.equal(pack.filename, `${pkg.name}-${pkg.version}.tgz`);
const sha = createHash('sha256').update(await readFile(new URL(pack.filename, output))).digest('hex');
await writeFile(new URL(`${pack.filename}.sha256`, output), `${sha}  ${pack.filename}\n`);
console.log(`Verified ${pack.files.length} files in ${pack.filename} (${pack.size} bytes)`);
