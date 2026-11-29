// Copies the syllabus JSON from the repo's syllabus/ folder into the API,
// so it ships with the API and production can add missing courses on startup.
// Run after editing anything in ../syllabus: `pnpm sync:syllabus`.
import { cp, rm, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const apiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.resolve(apiRoot, '../syllabus');
const target = path.resolve(apiRoot, 'src/modules/academics/seed/syllabus');

await stat(path.join(source, '1st-year'));
await rm(target, { recursive: true, force: true });
await cp(source, target, {
  recursive: true,
  // Only year folders and their JSON; skip PDFs, images and notes.
  filter: async (file) => {
    const rel = path.relative(source, file);
    if (!rel) return true;
    if ((await stat(file)).isDirectory()) return /^\d\w*-year/.test(rel.split(path.sep)[0]);
    return file.endsWith('.json');
  },
});

let count = 0;
async function countJson(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await countJson(full);
    else if (entry.name.endsWith('.json')) count += 1;
  }
}
await countJson(target);
console.log(`Copied ${count} syllabus JSON files to ${path.relative(apiRoot, target)}`);
