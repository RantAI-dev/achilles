import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const webRoot = path.resolve(__dirname, '..');
const repoDocsDir = path.resolve(webRoot, '..', '..', 'docs');
const targetDir = path.resolve(webRoot, 'src', 'content');

// scripts/vercel-ignore.sh skips a build only when these files are unchanged; keep both lists equal.
const files = ['REQUIREMENTS.md', 'ARCHITECTURE.md'];

fs.mkdirSync(targetDir, { recursive: true });

if (fs.existsSync(repoDocsDir)) {
  for (const file of files) {
    const src = path.join(repoDocsDir, file);
    const dest = path.join(targetDir, file);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, dest);
    }
  }
}
