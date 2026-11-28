#!/usr/bin/env node
// Loads every provider the same way scan.mjs does and prints the result.
// Exit 1 when a provider file fails to load, so a bad sync is caught early.
import path from 'node:path';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadProviders } from './providers/_registry.mjs';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'providers');
const providers = await loadProviders(dir);
const files = readdirSync(dir).filter((f) => f.endsWith('.mjs') && !f.startsWith('_'));
console.log(`${providers.size} providers loaded from ${files.length} files`);
if (process.argv.includes('--list')) console.log([...providers.keys()].join('\n'));
process.exit(providers.size === files.length ? 0 : 1);
