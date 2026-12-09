import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const manifest = JSON.parse(readFileSync('package.json'));
const lock = JSON.parse(readFileSync('package-lock.json'));
assert.deepEqual(lock.packages[''].engines, manifest.engines);
assert.equal(lock.packages[''].version, manifest.version);
assert.equal(lock.lockfileVersion, 3);
const sources = ['contracts.mjs'];
for (const root of ['bin', 'capture', 'timing', 'trial', 'decision', 'vault', 'demo', 'tests']) {
  for (const item of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (item.isFile() && item.name.endsWith('.mjs')) sources.push(join(item.parentPath, item.name));
  }
}
for (const name of sources) {
  const check = spawnSync(process.execPath, ['--check', name], { stdio: 'inherit' });
  if (check.error) throw check.error;
  assert.equal(check.status, 0, name);
}
console.log(`已核对 ${sources.length} 个 JavaScript 文件及运行时锁定`);
