// Shared test helpers. The copied provider tests import { pass, fail, ROOT, ... }
// from here, so these names and behaviours must stay compatible with them.
// This file is ours: the sync never overwrites it.
import { rmSync as fsRmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const NODE = process.execPath;

let passed = 0;
let failed = 0;
let warnings = 0;

export function pass(msg) { console.log(`  ok    ${msg}`); passed++; }
export function fail(msg) { console.log(`  FAIL  ${msg}`); failed++; }
export function warn(msg) { console.log(`  warn  ${msg}`); warnings++; }
export function results() { return { passed, failed, warnings }; }

// Windows can hold a handle on a just-closed temp dir; retry the transient errors.
export const rmSync = (target, opts = {}) => fsRmSync(target, { maxRetries: 10, retryDelay: 100, ...opts });

/** Run fn with console.error captured; always restores console.error. */
export async function captureConsoleErrors(fn) {
  const errors = [];
  const original = console.error;
  console.error = (msg) => errors.push(msg);
  try {
    const result = await fn();
    return { result, errors };
  } finally {
    console.error = original;
  }
}

// A suite fails the process when any fail() was recorded. A suite that sets its
// own non-zero exit code keeps it.
process.on('exit', (code) => {
  if (code === 0 && failed > 0) process.exitCode = 1;
});
