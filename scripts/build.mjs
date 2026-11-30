// Concatenate src/*.js into one standalone file for /config/www.
// No bundler: strip the import/export keywords and wrap in an IIFE.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const order = ['src/model.js', 'src/layout.js', 'src/card.js'];
const body = order
  .map((f) =>
    `// ---- ${f}\n` +
    readFileSync(f, 'utf8')
      .replace(/^import .*?;\s*$/gm, '')
      .replace(/^export (const|function|class) /gm, '$1 '),
  )
  .join('\n');
mkdirSync('dist', { recursive: true });
writeFileSync('dist/network-map-card.js', `/* network-map-card, MIT licence. Built from src/ by scripts/build.mjs. */\n(() => {\n${body}\n})();\n`);
console.log('wrote dist/network-map-card.js');
