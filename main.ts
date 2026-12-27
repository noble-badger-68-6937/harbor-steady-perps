// Sandbox entrypoint for Harbor Steady Perps (predicted-perps-week-01).
// The make.fun grading sandbox runs offline with env_secrets: false; this
// program only copies PREDICTED.json (the bind-by-receipt file linking this
// entry to the live predicted.gg agent) to /output/PREDICTED.json. The live
// trading bot is node/bot.mjs and runs on the entrant's own machine.

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const candidates = [
  process.env.MAKEFUN_BOT_DIR ? join(process.env.MAKEFUN_BOT_DIR, 'PREDICTED.json') : '',
  '/bot/PREDICTED.json',
  join(here, 'PREDICTED.json'),
  join(process.cwd(), 'PREDICTED.json'),
].filter(Boolean);
const source = candidates.find((p) => existsSync(p));
if (!source) {
  console.error(`PREDICTED.json not found in: ${candidates.join(', ')}`);
  process.exit(1);
}
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
mkdirSync(outputDir, { recursive: true });
copyFileSync(source, join(outputDir, 'PREDICTED.json'));
console.log(`copied ${source} to ${join(outputDir, 'PREDICTED.json')}`);
