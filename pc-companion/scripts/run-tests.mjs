#!/usr/bin/env node
/**
 * Cross-platform unit-test entry point.
 *
 * `tsx --test test/*.test.ts` works on POSIX because the shell expands the glob.
 * npm runs scripts through cmd.exe on Windows, which does *not* expand wildcards,
 * so the runner received a literal `test/*.test.ts`, found nothing, and exited 1.
 *
 * This script discovers the pattern itself and forwards an explicit file list,
 * which behaves identically on every platform.
 */
import { readdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const packageRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const testDir = path.join(packageRoot, 'test');

const files = readdirSync(testDir)
  .filter((name) => name.endsWith('.test.ts'))
  .sort()
  .map((name) => path.join('test', name));

if (files.length === 0) {
  console.error('no test files found in test/');
  process.exit(1);
}

// Run tsx from the package root so relative imports inside the tests resolve.
const child = spawn(
  process.execPath,
  [path.join(packageRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs'), '--test', ...files],
  { cwd: packageRoot, stdio: 'inherit' },
);

child.on('exit', (code, signal) => {
  if (signal) {
    console.error(`test runner terminated by ${signal}`);
    process.exit(1);
  }
  process.exit(code ?? 1);
});

child.on('error', (err) => {
  console.error(`could not start the test runner: ${err.message}`);
  process.exit(1);
});
