'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { globSync } = fs;
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
const files = globSync('src/__tests__/**/*.test.ts', { cwd: root }).sort();
if (files.length === 0) {
  console.error('No test files found under src/__tests__');
  process.exit(1);
}
const abs = files.map((f) => path.join(root, f));
// loadConfig reads the shell profile: give the tests an empty home, so the keys
// in yours never reach them. Docker still needs its own config from the real one.
const env = {
  ...process.env,
  DOCKER_CONFIG: process.env.DOCKER_CONFIG || path.join(os.homedir(), '.docker'),
  HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-test-home-')),
};
delete env.ZDOTDIR;
const r = spawnSync(process.execPath, ['--require', 'tsx/cjs', '--test', ...abs], {
  cwd: root,
  stdio: 'inherit',
  env,
});
process.exit(r.status === null ? 1 : r.status);
