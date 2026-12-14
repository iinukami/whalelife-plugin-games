/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import assert from 'node:assert/strict';

const root = new URL('../', import.meta.url);
const version = JSON.parse(await readFile(new URL('package.json', root), 'utf8')).version;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const paths = ['index.ts', 'plugin.yaml', 'README.md', 'CONTRACT.md', 'LICENSE', 'LICENSE-ADDITIONAL',
  'NOTICE.md', 'THIRD_PARTY_NOTICES.md', 'src/archive.mjs', 'src/table.mjs', 'src/plugin.mjs', 'src/whale.mjs',
  'src/access.mjs', 'src/frame.mjs', 'src/seating.mjs', 'src/context.mjs', 'src/legacy-context.mjs', 'src/action-options.mjs', 'src/model-events.mjs', 'src/payload.mjs',
  'web/index.html', 'web/style.css', 'web/app.js', 'web/lobby.html', 'web/lobby.css', 'web/lobby.js'];
const children = await readdir(new URL('sub/', root), { withFileTypes: true }).catch(error => {
  if (error.code === 'ENOENT') return [];
  throw error;
});
for (const entry of children.filter(entry => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
  assert.match(entry.name, /^[a-z0-9][a-z0-9-]{0,63}$/);
  const bundled = 'sub/' + entry.name + '/';
  const childFiles = JSON.parse(await readFile(new URL(bundled + 'package-files.json', root), 'utf8'));
  for (const file of childFiles) {
    assert.ok(typeof file === 'string' && file.split('/').every(part =>
      /^[a-z0-9][a-z0-9_.-]*$/i.test(part) && !['data', 'config', 'logs', 'tests', 'test', 'node_modules'].includes(part.toLowerCase())));
    assert.ok(!paths.includes(bundled + file));
    paths.push(bundled + file);
  }
  assert.ok(paths.includes(bundled + 'plugin.yaml') && paths.includes(bundled + 'index.ts'));
}
const content = new Map();
for (const path of paths) content.set(path, await readFile(new URL(path, root)));
assert.equal(/^version: ([^\s]+)$/m.exec(content.get('plugin.yaml').toString())?.[1], version);
const inventory = [...content].map(([path, data]) => ({ path, sha256: hash(data) }));
content.set('BUILD.json', Buffer.from(JSON.stringify({ version, files: inventory }, null, 2)));
const files = [...content.keys()].sort().map(path => ({ path, size: content.get(path).length,
  sha256: hash(content.get(path)) }));
const metadata = Buffer.from(JSON.stringify({ format: 1, files }) + '\n');
const compressed = gzipSync(Buffer.concat([metadata, ...files.map(item => content.get(item.path))]), { level: 6 });
const check = gunzipSync(compressed);
const end = check.indexOf(10);
let offset = end + 1;
for (const item of JSON.parse(check.subarray(0, end)).files) {
  assert.equal(hash(check.subarray(offset, offset + item.size)), item.sha256);
  offset += item.size;
}
assert.equal(offset, check.length);
const folder = new URL('dist/', root);
await mkdir(folder, { recursive: true });
const file = fileURLToPath(new URL('games-' + version + '.wlpkg.gz', folder));
const temporary = file + '.' + randomUUID() + '.tmp';
try {
  await writeFile(temporary, compressed, { flag: 'wx' });
  await rename(temporary, file);
} finally {
  await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
}
console.log(file, files.length + ' files, SHA-256 ' + hash(compressed));
