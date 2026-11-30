/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import assert from 'node:assert/strict';

const root = new URL('../', import.meta.url);
const version = JSON.parse(await readFile(new URL('package.json', root), 'utf8')).version;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const paths = ['index.ts', 'plugin.yaml', 'README.md', 'CONTRACT.md', 'LICENSE', 'LICENSE-ADDITIONAL',
  'NOTICE.md', 'THIRD_PARTY_NOTICES.md', 'src/archive.mjs', 'src/table.mjs', 'src/plugin.mjs', 'src/whale.mjs',
  'web/index.html', 'web/style.css', 'web/app.js', 'sub/whale-bay/index.ts', 'sub/whale-bay/plugin.yaml',
  'sub/whale-bay/plugin.mjs', 'sub/whale-bay/engine.mjs'];
const content = new Map();
for (const path of paths) content.set(path, await readFile(new URL(path, root)));
for (const path of ['plugin.yaml', 'sub/whale-bay/plugin.yaml']) {
  assert.equal(/^version: ([^\s]+)$/m.exec(content.get(path).toString())?.[1], version);
}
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
