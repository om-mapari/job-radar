#!/usr/bin/env node
// Checks portals.yml and prints which provider handles each company.
// Usage: node validate-config.mjs [--config <file>]
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadProviders } from './providers/_registry.mjs';
import { loadConfig, validateConfig } from './radar/config.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const i = process.argv.indexOf('--config');
const file = path.resolve(i > -1 ? process.argv[i + 1] : path.join(root, 'portals.yml'));

let config;
try {
  config = loadConfig(file);
} catch (err) {
  console.error(`✗ ${err.message}`);
  process.exit(1);
}

const providers = await loadProviders(path.join(root, 'providers'));
const { errors, warnings, routes } = validateConfig(config, providers);

console.log(`Config: ${file}`);
for (const r of routes) {
  console.log(`  ${r.enabled ? '✓' : '-'} ${r.name.padEnd(28)} -> ${r.provider}${r.enabled ? '' : '  (disabled)'}`);
}
for (const w of warnings) console.log(`warning: ${w}`);
for (const e of errors) console.error(`error: ${e}`);
if (errors.length) {
  console.error(`\n${errors.length} problem${errors.length === 1 ? '' : 's'} found.`);
  process.exit(1);
}
console.log(`\nOK: ${routes.filter((r) => r.enabled).length} enabled companies.`);
