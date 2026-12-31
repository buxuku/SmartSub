import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { computeFileSha256, downloadFileResumable } from './resumableDownload';

// GitHub /FireRedTeam/FireRedASR2S/archive/<commit>.zip and its codeload redirect.
export const FIRERED2_COMMIT = '4e7d9aaf4482a47cec1724807026b9b151926eb5';
export const FIRERED2_ARCHIVE_SHA256 =
  '5c27f56cb8aee7436b909297b5b7ac668574d74150c87fa85e3a1ec92ad11f2c';
export const FIRERED2_RECEIPT = '.smartsub-firered2.sha256';

// PyPI CPython 3.12 / win_amd64 or universal wheels; TextGrid is source-only.
export const FIRERED2_REQUIREMENTS = [
  'kaldi-native-fbank==1.24.0 --hash=sha256:0dc3d9358d6cf43572b54f0af7cbdd9d1475b8c253ec7910e5050eab5e45642a',
  'kaldiio==2.18.1 --hash=sha256:397a4cd18977acaae7acabfba6807ee0a6978c620064381a266eac15b3c1a0a0',
  'sentencepiece==0.2.3 --hash=sha256:972af959c63cde446210a8935524806820c253afa4b0a97d83c206b857085f44',
  'peft==0.22.0 --hash=sha256:397f09710e3e1b6ad730211468839aa271732b51a50e99d4f44f2a6e8d9a9f0b',
  'cn2an==0.5.24 --hash=sha256:3d57d862a56133070ba6a737b8095bfc94716b41b7684e7a98d2d5b049495db7',
  'textgrid==1.6.1 --hash=sha256:0d3f8d4f511474777ce287d2ecef090573c0e63141aa73c6f400637e1ecaca63',
  'typing_extensions==4.16.0 --hash=sha256:481caa481374e813c1b176ada14e97f1f67a4539ce9cfeb3f350d78d6370c2e8',
].join('\n');

// A receipt from another archive or set of pinned wheels must trigger a refresh.
export const FIRERED2_OVERLAY_SHA256 = createHash('sha256')
  .update(FIRERED2_ARCHIVE_SHA256 + '\n' + FIRERED2_REQUIREMENTS)
  .digest('hex');

export function fireRedRequirements(archive: string): string {
  // pip verifies the local ZIP again immediately before building it.
  return (
    FIRERED2_REQUIREMENTS +
    '\n' +
    pathToFileURL(archive).href +
    ' --hash=sha256:' +
    FIRERED2_ARCHIVE_SHA256
  );
}

// Entry points from the pinned CPython 3.12 Windows wheels and source builds.
export const FIRERED2_OVERLAY_FILES = [
  'fireredasr2s/fireredasr2/asr.py',
  'kaldi_native_fbank/__init__.py',
  'kaldi_native_fbank/lib/_kaldi_native_fbank.cp312-win_amd64.pyd',
  'kaldiio/__init__.py',
  'sentencepiece/__init__.py',
  'sentencepiece/_sentencepiece.cp312-win_amd64.pyd',
  'peft/__init__.py',
  'cn2an/__init__.py',
  'textgrid/__init__.py',
  'typing_extensions.py',
] as const;

export async function downloadFireRedArchive(
  urls: readonly string[],
  destPath: string,
  signal: AbortSignal,
) {
  let lastError: unknown;
  for (const url of urls) {
    try {
      await downloadFileResumable({
        url,
        destPath,
        signal,
        expectedSha256: FIRERED2_ARCHIVE_SHA256,
      });
      return;
    } catch (err) {
      if (signal.aborted) throw err;
      lastError = err;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error('Failed to download FireRedASR2S archive');
}

export function isVerifiedFireRedOverlay(dir: string): boolean {
  try {
    return (
      fs.readFileSync(path.join(dir, FIRERED2_RECEIPT), 'utf8') ===
        FIRERED2_OVERLAY_SHA256 &&
      FIRERED2_OVERLAY_FILES.every((name) => {
        const st = fs.statSync(path.join(dir, name));
        return st.isFile() && st.size > 0;
      })
    );
  } catch {
    return false;
  }
}

// Official Hugging Face FireRedTeam repos. LFS SHA-256 from revision metadata;
// the remaining checksums are of the raw files. Mirrors never supply the pins.
type FilePin = readonly [relPath: string, size: number, sha256: string];
const cmvn: FilePin = [
  'cmvn.ark',
  1311,
  '6efba6105429d1630c05d818d956bfe4edfad37a04b3b27bb5a029b9adb37945',
];
// prettier-ignore
const aed: FilePin[] = [
  ['model.pth.tar', 4731558506, '4677cbd30988d63ed3e777f6a42a1e5260a3865317f6e15e488bef40954f7054'],
  cmvn,
  ['dict.txt', 79172, '1bc613de2112d257e61a349c3e72d1b1a9cf19c33d3ca954197ad2171e5ea07b'],
  ['train_bpe1000.model', 251707, '473bbc157cb4eade2059b30a3c877a1c29bd50cadbfbed869ae36eeade7fee07'],
];
// prettier-ignore
const llm: FilePin[] = [
  ['asr_encoder.pth.tar', 1472, '6cfa83b4d692c0ac8b61a767fc4253a6350c11e1edcdf6418d040b41240b900e'],
  ['model.pth.tar', 3627720250, '6ebd76ce1799e72c3180cf73eca036fee338630a95c0069361ea91c894544bcd'],
  cmvn,
  ['Qwen2-7B-Instruct/config.json', 663, '8b9a4f6c0acf4854a2d301616d4203039c3d7972cb0a557dae98686b6c3ae4b2'],
  ['Qwen2-7B-Instruct/generation_config.json', 243, '3a8f9087e486054c8a4a08dae2e5a3ba62e23da212b5b8c08bc42cb983c3459f'],
  ['Qwen2-7B-Instruct/merges.txt', 1671839, '599bab54075088774b1733fde865d5bd747cbcc7a547c5bc12610e874e26f5e3'],
  ['Qwen2-7B-Instruct/model-00001-of-00004.safetensors', 3945426872, '26d9919262ccd063fcdfd926763fe9025ef1e3073767aaa8c83a375d7c5140c4'],
  ['Qwen2-7B-Instruct/model-00002-of-00004.safetensors', 3864726352, 'f5bb99fdadcac55c2c176497ec99f088a1764e78ed986fa4a0d45d12426ef0fa'],
  ['Qwen2-7B-Instruct/model-00003-of-00004.safetensors', 3864726408, '0b749a4446d7cda007d5e7bd9f908849d08d89867192d4c039dc167e9ab5a02e'],
  ['Qwen2-7B-Instruct/model-00004-of-00004.safetensors', 3556392240, 'da724bb7d3c3512eb371aa6caa5bcc08d78bda84f94e00ae9a9b2124e3e9c62f'],
  ['Qwen2-7B-Instruct/model.safetensors.index.json', 27752, 'f00d17cbf433746c391ad43948613e373aa51222dbee3b0db61ffff59a74bb1a'],
  ['Qwen2-7B-Instruct/tokenizer.json', 7028015, 'f7c9b2dba4a296b1aa76c16a34b8225c0c118978400d4bb66bff0902d702f5b8'],
  ['Qwen2-7B-Instruct/tokenizer_config.json', 1288, 'be21acaf90e7f449b7282fdef7b06516a0102476e86cbc2108e18ac071f9cc9c'],
  ['Qwen2-7B-Instruct/vocab.json', 2776833, 'ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910'],
];

export function fireRedManifest(arch: string) {
  if (arch === 'firered2-aed')
    return { revision: '2304afed56eacfee6256dee5937ed22ffa0b64ec', files: aed };
  if (arch === 'firered2-llm')
    return { revision: '2c5e0f415b9afb8f67cb8b00ea4c54959f70e824', files: llm };
  throw new Error('Unknown FireRed architecture');
}

export function fireRedDownloads(
  arch: string,
  repo: string,
  dir: string,
  mirror: boolean,
) {
  const host = mirror ? 'hf-mirror.com' : 'huggingface.co';
  const { revision, files } = fireRedManifest(arch);
  return files.map(([relPath, size, sha256]) => ({
    relPath,
    size,
    sha256,
    destPath: path.join(dir, relPath),
    url: `https://${host}/${repo}/resolve/${revision}/${relPath}`,
  }));
}

// A matching size alone does not authenticate an existing file.
export async function matchesFireRedDigest(
  file: string,
  expected?: string,
): Promise<boolean> {
  return !!expected && (await computeFileSha256(file)) === expected;
}

// Copy only the pinned inputs, materializing HF snapshot symlinks as local files
// so the staged content cannot change with the source while waiting for a slot.
export async function stageFireRedImport(
  source: string,
  dir: string,
  arch: string,
): Promise<void> {
  for (const [name, , expected] of fireRedManifest(arch).files) {
    const dest = path.join(dir, name);
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    await fs.promises.copyFile(
      path.join(source, name),
      dest,
      fs.constants.COPYFILE_EXCL,
    );
    if (!(await matchesFireRedDigest(dest, expected))) {
      throw new Error('FireRed SHA256 mismatch: ' + name);
    }
  }
}
