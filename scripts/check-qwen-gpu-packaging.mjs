#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXPECTED_SCRIPTS = [
  'main.py',
  'qwen_gpu_engine.py',
  'omniasr_gpu_engine.py',
  'canary_gpu_engine.py',
  'firered2_gpu_engine.py',
];

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function fail(message) {
  console.error(`✗ qwen-gpu packaging check failed: ${message}`);
  process.exit(1);
}

function checkDirContainsExactScripts(dir, label, { exact }) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    fail(`${label} directory missing: ${dir}`);
  }
  for (const name of EXPECTED_SCRIPTS) {
    const filePath = path.join(dir, name);
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      fail(`${label} missing production script: ${filePath}`);
    }
    if (fs.statSync(filePath).size === 0) {
      fail(`${label} script is empty: ${filePath}`);
    }
  }
  if (exact) {
    const entries = fs.readdirSync(dir).sort();
    const expectedSorted = [...EXPECTED_SCRIPTS].sort();
    const extra = entries.filter((name) => !expectedSorted.includes(name));
    if (extra.length > 0) {
      fail(
        `${label} contains unexpected extra entries (tests/__pycache__ must be excluded): ${extra.join(', ')}`,
      );
    }
  }
}

function checkElectronBuilderYml() {
  const ymlPath = path.join(repoRoot, 'electron-builder.yml');
  if (!fs.existsSync(ymlPath)) {
    fail(`missing electron-builder.yml at ${ymlPath}`);
  }
  const text = fs.readFileSync(ymlPath, 'utf8');
  const lines = text.split(/\r?\n/);
  const winStart = lines.findIndex((line) => line === 'win:');
  if (winStart < 0) {
    fail('could not locate win: section in electron-builder.yml');
  }
  let winEnd = lines.length;
  for (let i = winStart + 1; i < lines.length; i++) {
    if (/^\S/.test(lines[i])) {
      winEnd = i;
      break;
    }
  }
  const winSection = lines.slice(winStart + 1, winEnd).join('\n');
  const blockMatch = winSection.match(
    /-\s*from:\s*\.\/extraResources\/qwen-gpu-engine\/([\s\S]*?)(?=\n\s*-\s*from:|\n\s{2}\S|$)/,
  );
  if (!blockMatch) {
    fail(
      'win.extraResources in electron-builder.yml does not include ./extraResources/qwen-gpu-engine/',
    );
  }
  const block = blockMatch[0];
  for (const name of EXPECTED_SCRIPTS) {
    if (!block.includes(name)) {
      fail(
        `win.extraResources qwen-gpu-engine filter missing script: ${name}`,
      );
    }
  }
  if (block.includes('test_') || block.includes("'*'") || block.includes("'*.py'")) {
    fail(
      'win.extraResources qwen-gpu-engine filter must explicitly list the 5 production scripts and exclude tests',
    );
  }
}

function parseArgs(argv) {
  let checkDist = false;
  let unpackedDir = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--check-dist') {
      checkDist = true;
    } else if (argv[i] === '--unpacked' && argv[i + 1]) {
      unpackedDir = path.resolve(argv[i + 1]);
      i++;
    }
  }
  return { checkDist, unpackedDir };
}

const { checkDist, unpackedDir } = parseArgs(process.argv.slice(2));
const sourceDir = path.join(repoRoot, 'extraResources', 'qwen-gpu-engine');
checkDirContainsExactScripts(sourceDir, 'source extraResources/qwen-gpu-engine', {
  exact: false,
});
checkElectronBuilderYml();

if (checkDist || unpackedDir) {
  const targetUnpacked =
    unpackedDir || path.join(repoRoot, 'dist', 'win-unpacked');
  const bundledDir = path.join(
    targetUnpacked,
    'resources',
    'extraResources',
    'qwen-gpu-engine',
  );
  checkDirContainsExactScripts(
    bundledDir,
    `packaged ${targetUnpacked}`,
    { exact: true },
  );
  console.log(
    `✓ qwen-gpu packaging check passed (source + electron-builder.yml + packaged dir: ${bundledDir})`,
  );
} else {
  console.log(
    '✓ qwen-gpu packaging check passed (5 production scripts + electron-builder.yml win.extraResources)',
  );
}
