// Keep only the newest copies made by scripts/backup.mjs.
//   node scripts/backup-rotate.mjs        (keeps 7)
//   KEEP=3 node scripts/backup-rotate.mjs
// Only files named <stamp>-cove.ndjson.gz are touched.
import fs from 'node:fs';
import path from 'node:path';

const dir = path.resolve(process.env.BACKUP_DIR || path.join(process.cwd(), 'backups'));
const keep = Number.parseInt(process.env.KEEP ?? '7', 10);
if (!Number.isInteger(keep) || keep < 1) {
  console.error('KEEP must be 1 or more.');
  process.exit(1);
}
if (!fs.existsSync(dir)) {
  console.log(`No backup folder at ${dir}; nothing to rotate.`);
  process.exit(0);
}

const pattern = /^\d{4}-\d{2}-\d{2}T[\d-]+Z-cove\.ndjson\.gz$/;
const files = fs
  .readdirSync(dir)
  .filter((name) => pattern.test(name))
  .map((name) => ({ name, time: fs.statSync(path.join(dir, name)).mtimeMs }))
  .sort((a, b) => b.time - a.time);

const keepFiles = files.slice(0, keep);
const dropFiles = files.slice(keep);

for (const file of keepFiles) console.log(`keep   ${file.name}`);
for (const file of dropFiles) {
  fs.rmSync(path.join(dir, file.name), { force: true });
  console.log(`delete ${file.name}`);
}
console.log(`\n${keepFiles.length} kept, ${dropFiles.length} removed from ${dir}`);
