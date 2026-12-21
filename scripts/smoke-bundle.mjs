// Bundles the built library and all of its dependencies into one file, as a server or serverless
// build does, and runs it from a folder that has no node_modules. A dependency that reads a file
// from its own folder when it loads works when installed and fails here.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const fixture = path.join(root, 'test', 'fixtures', 'pdflib-basic.pdf');
const font = path.join(root, 'test', 'fixtures', 'fonts', 'Lato-Regular.ttf');
// Outside the project, so that Node finds no installed copy of a dependency.
const folder = mkdtempSync(path.join(tmpdir(), 'pdf-placeholders-bundle-'));

try {
  for (const [format, file] of [['esm', 'smoke.mjs'], ['cjs', 'smoke.cjs']]) {
    await build({
      entryPoints: [path.join(root, 'scripts', file)],
      outfile: path.join(folder, file),
      bundle: true,
      platform: 'node',
      format,
      logLevel: 'warning',
    });
    const run = spawnSync(process.execPath, [file, fixture, font], { cwd: folder, encoding: 'utf8' });
    if (run.status === 0) {
      console.log(`bundled ${run.stdout.trim()}`);
    } else {
      console.error(`The library does not run when it is bundled into one ${format} file:\n${run.stderr.trim()}`);
      process.exitCode = 1;
    }
  }
} finally {
  rmSync(folder, { recursive: true, force: true });
}
