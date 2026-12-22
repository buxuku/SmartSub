import { execSync } from 'child_process';
import path from 'path';

const testFiles = [
  'test-queue.ts',
  'test-output-path.ts',
  'test-video-selection.tsx',
  'test-encoding-detector.ts',
  'test-subtitle-converter.ts',
  'test-video-trimmer.ts',
  'test-media-probe.cjs',
  'test-subtitle-sync.ts',
  'test-subtitle-sync-formats.ts',
  'test-lrc-parsing.ts',
  'test-bilingual-subtitles.ts',
  'test-audio-extractor.ts',
  'test-embedded-subtitles.cjs',
];

console.log('=== Running All Toolbox Unit Tests ===\n');

for (const file of testFiles) {
  const filePath = path.join(__dirname, file);
  console.log(`--- Running ${file} ---`);
  try {
    const output = execSync(`npx tsx "${filePath}"`, {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    console.log(output.trim());
    console.log(`✓ ${file} passed\n`);
  } catch (err: any) {
    console.error(
      `✗ ${file} failed:\n`,
      err.stderr || err.stdout || err.message,
    );
    process.exit(1);
  }
}

console.log('🎉 All Toolbox Unit Tests Passed Successfully!');
