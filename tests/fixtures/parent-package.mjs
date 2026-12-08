/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function installParentPackage(root, host) {
  const pkg = await readFile(process.env.WHALELIFE_GAME_PACKAGE);
  const sha256 = createHash('sha256').update(pkg).digest('hex');
  const cache = join(root, '.artifacts', 'official-packages');
  await mkdir(cache, {recursive:true});
  await writeFile(join(cache, sha256 + '.wlpkg.gz'), pkg);
  const {installOfficialFiles,inspectOfficialFiles} = await import(new URL('official-package-files.ts',host));
  const spec = {directory:'plugins/games',sha256};
  await installOfficialFiles(root,spec);
  assert.equal((await inspectOfficialFiles(root,spec)).state,'installed');
}
