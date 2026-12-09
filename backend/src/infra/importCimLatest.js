// Imports the newest .xml in backend/data/cim/dehradun/ (git-ignored) into Dehradun, as a survey part (mode merge: adds
// and updates, never deletes). For the whole folder use npm run import:cim:dehradun.
//   DATABASE_URL=<db> npm run import:cim:latest [-- --dir <folder>] [-- --epsg <code>]
// Refuses to run without an explicit DATABASE_URL (there is no default).
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importCim, CimImportError, ImportRefused } from './importCimNetwork.js';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const dir = opt('--dir') || fileURLToPath(new URL('../../data/cim/dehradun/', import.meta.url));
const epsg = opt('--epsg') ? Number(opt('--epsg')) : null;

try {
  if (!process.env.DATABASE_URL) throw new CimImportError('DATABASE_URL is not set. Set it explicitly to the target database; there is no default.');
  let files;
  try { files = readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.xml')); } catch { throw new CimImportError(`folder not found: ${dir}`); }
  if (!files.length) throw new CimImportError(`no .xml file in ${dir}`);
  const newest = files.map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t || b.f.localeCompare(a.f))[0].f;
  console.log(`[import:cim:latest] ${newest} (newest of ${files.length} in ${dir})`);
  const r = await importCim(join(dir, newest), { epsgOverride: epsg, mode: 'merge' });
  if (r.skipped) { console.log(`[import:cim:latest] already imported (run ${r.previous.id}); nothing to do`); process.exit(0); }
  console.log(`[import:cim:latest] target ${r.target}`);
  console.log(JSON.stringify({ file: newest, sha256: r.sha256, crs: r.crs, bbox: r.bbox, runId: r.runId, counts: r.counts, warnings: r.warnings }, null, 2));
  process.exit(0);
} catch (e) {
  console.error(`[import:cim:latest] ${e.message}`);
  process.exit(e instanceof CimImportError || e instanceof ImportRefused ? 2 : 1);
}
