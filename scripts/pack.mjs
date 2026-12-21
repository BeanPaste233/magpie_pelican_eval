// Builds the offline tarball used for Docker/1Panel transfers.
// No dependencies: only npm (for npm pack) and Node.
import { mkdir, readFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const out = path.join(root, 'dist');
await mkdir(out, { recursive: true });
await rm(path.join(out, pkg.name + '-' + pkg.version + '.tgz'), { force: true });
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const result = spawnSync(npm, ['pack', '--pack-destination', 'dist', '--silent'], {
  cwd: root, stdio: 'inherit', shell: process.platform === 'win32',
});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
