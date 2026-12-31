"""Route CI from the event's immutable Git objects, without a changed-files API."""

import json
import os
from pathlib import Path
import re
import subprocess


FULL = dict(app=True, docs=True, automation=True, cross_platform=True,
            ffmpeg=True, crash=True, gpu=True, driveroot=True, nonascii=True)
SITE = ('docs/docs/', 'docs/src/', 'docs/static/')
# Positive evidence for skipping Docs. In particular docs/package.json, root
# package.json (site version), locks, install/build scripts, CI and deployment
# settings are *not* app-only. Unknown locations run both jobs.
APP_ONLY = (
    'automation/', 'main/', 'renderer/', 'types/', 'resources/', 'extraResources/',
    'scripts/test-', 'scripts/compose/', 'scripts/toolbox/', 'scripts/crash/',
    'scripts/task-runs/', 'scripts/stage-', 'scripts/windows-', 'scripts/gpu/',
    'scripts/voice-clone/', 'scripts/qwen-gpu/', 'scripts/e2e/', 'scripts/dubbing/',
    'docs/superpowers/', 'docs/ui-v3-proposal/', 'openspec/', 'Changelog/', 'Design/',
)


def is_app(path):
    return (path.startswith(APP_ONLY) or
            re.fullmatch(r'(?:docs/)?[\w-]+\.md', path) is not None)


# Match the original Windows suites over the *same* complete diff as CI.
DRIVE_ROOT = (
    'main/helpers/compose/composeOutput.ts', 'main/helpers/crash/diagnosticsBundle.ts',
    'main/helpers/ensureDirectory.ts', 'main/helpers/taskRuns/adapters.ts',
    'main/helpers/taskRuns/artifacts.ts', 'main/helpers/taskRuns/storageIO.ts',
    'main/helpers/videoDownload/scheduler.ts', 'scripts/windows-driveroot/',
    'scripts/windows-nonascii/lib.mjs', 'scripts/windows-nonascii/ts-require.cjs',
    '.github/workflows/windows-driveroot.yml',
)
GPU = (
    'main/helpers/gpuEnumeration.ts', 'main/helpers/runCommand.ts',
    'main/helpers/singleFlightCache.ts', 'main/helpers/cudaUtils.ts',
    'main/helpers/pythonRuntime/manager.ts', 'scripts/gpu/',
    'scripts/test-python-engine-stdin.ts', '.github/workflows/windows-gpu.yml',
)
NON_ASCII = (
    'main/helpers/sherpaOnnx/', 'main/helpers/engines/whisperAudioInput.ts',
    'main/helpers/engines/builtinEngine.ts', 'main/helpers/addonLoader.ts',
    'main/helpers/audioProcessor.ts', 'main/helpers/crash/utilityHost.ts',
    'extraResources/sherpa/', 'scripts/windows-nonascii/', 'scripts/fetch-sherpa-native.mjs',
    'scripts/fetch-whisper-addon.mjs', 'scripts/test-engine-units.ts', 'scripts/test-wav-io.cjs',
    'scripts/test-sherpa-', '.github/workflows/windows-nonascii.yml',
)
CRASH = (
    'main/helpers/crash/', 'main/helpers/addon', 'main/helpers/ipcAddon',
    'main/helpers/ipcDiagnostics', 'main/helpers/ipcStore', 'main/helpers/download/',
    'main/helpers/cuda', 'main/helpers/whisper', 'main/helpers/sherpaOnnx/',
    'main/helpers/downloadSourceOrder.ts', 'main/config/downloadConfig.ts',
    'main/helpers/utils.ts', 'main/helpers/buildInfo.ts',
    'main/helpers/engines/', 'main/helpers/speakerDiarization/runtime.ts',
    'main/helpers/voiceClone/referenceTranscriber.ts', 'main/helpers/rendererRecovery.ts',
    'main/helpers/ensureDirectory.ts', 'main/helpers/storeManager.ts', 'main/background.ts',
    'main/automation/bootstrap.ts', 'types/addon.ts', 'types/cpuAdvisory.ts',
    'types/diagnostics.ts', 'types/gpuDevice.ts', 'types/whisperProbe.ts',
    'extraResources/', 'scripts/test-addon-', 'scripts/crash/', 'scripts/fetch-',
    'scripts/lib/', 'scripts/ensure-native.', '.github/workflows/crash-diagnostics.yml',
)
MEDIA = (
    'main/helpers/', 'types/', 'scripts/compose/', 'scripts/toolbox/',
    'scripts/test-audio-', 'scripts/test-compose-', 'scripts/test-proofread-waveform.',
    'scripts/voice-clone/', 'main/service/tts/', 'main/service/asr/',
    'renderer/components/subtitleMerge/', 'renderer/lib/waveformEditing.',
    'renderer/lib/toolbox', 'renderer/hooks/useToolbox', 'scripts/lib/',
    'assets/', 'resources/', 'extraResources/', 'package', '.github/workflows/ffmpeg-compatibility.yml',
)
# These are not media inputs. Never subtract these from a mixed diff: a new
# task/format/helper, even alongside a provider migration, keeps both runners.
NON_MEDIA = {
    'main/helpers/providerManager.ts', 'main/helpers/providerMigration.ts',
    'main/helpers/parameterProcessor.ts', 'main/helpers/subtitleRefineStage.ts',
    'types/provider.ts', 'scripts/test-ai-segmentation-runner.cjs',
    'scripts/test-provider-fallback.ts', 'scripts/test-automation-regressions.cjs',
    'main/service/__tests__/indexTranslateProvider.test.ts',
    'main/translate/services/translationProvider.ts', 'renderer/components/ProviderForm.tsx',
    'renderer/components/__tests__/ProviderFormModelFetch.test.tsx',
    'renderer/components/__tests__/TranslationDefaultSelection.test.tsx',
    'renderer/components/resources/ProvidersTab.tsx', 'renderer/lib/__tests__/ProviderStorage.test.ts',
}
REQUEST = {'main/service/openai.ts', 'main/service/thinkingControl.ts',
           'main/helpers/parameterProcessor.ts'}
PRESENTATION = {'renderer/lib/providerPanelUtils.ts',
                'renderer/public/locales/en/translateControl.json',
                'renderer/public/locales/zh/translateControl.json',
                'main/service/__tests__/openaiModelName.test.ts',
                'scripts/test-thinking-control.ts', 'scripts/test-custom-parameters.cjs'}


def request_only(paths, base, head):
    # In particular openai.ts also owns HTTP agents, and providerPanelUtils
    # reads localStorage. File names alone aren't enough to downgrade these.
    if not base or not head or not paths & REQUEST or not paths <= REQUEST | PRESENTATION:
        return False
    for path in paths:
        diff = git('diff', '--no-ext-diff', '--no-textconv', '--no-renames', '-U0',
                   base, head, '--', path).decode()
        if 'Binary files ' in diff or 'deleted file mode ' in diff or '\n@@' not in diff:
            return False
        lines = [line[1:].strip() for line in diff.split('\n@@', 1)[1].split('\n')
                 if line.startswith(('+', '-'))]
        if path == 'renderer/lib/providerPanelUtils.ts':
            # Error-key list literals only; no storage/key declarations or calls.
            if not all(re.fullmatch(r"'[\w -]+',", line) for line in lines):
                return False
        elif path == 'main/service/openai.ts':
            # Only model/default parameters and validation before transport.
            allowed = (r"model: provider\.modelName(?: \|\| '[\w.-]+')?,|"
                       r"if \(!provider\.(?:apiKey|modelName)(?:\?\.trim\(\))?\) \{|"
                       r"throw new Error\(|'[\w .,;:-]+',|\);|\}|//.*")
            if not all(re.fullmatch(allowed, line) for line in lines):
                return False
        elif path in REQUEST:
            # Only declarative defaults and returned parameter literals, not
            # arbitrary edits to the parameter processors or their call sites.
            value = r"(?:true|false|[0-9.]+|'[\w .-]+')"
            allowed = (rf"(?:defaultValue|required|description): {value},|"
                       rf"return \{{ (?:enable_thinking|reasoning_effort|think): {value} \}};")
            if not all(re.fullmatch(allowed, line) for line in lines):
                return False
        elif not path.endswith('.json'):
            # Test fixtures: reject new imports, network/IO or native dependencies.
            if path == 'main/service/__tests__/openaiModelName.test.ts':
                # A unit test may import the subject and use a loopback fixture.
                lines = [re.sub(r'http://127\.0\.0\.1:\d+/', '', line) for line in lines if line not in {
                    '* @jest-environment node',
                    "import { translateWithOpenAI } from '../openai';", 'import {',
                    "} from '../../translate/utils/error';"}]
            if re.search(r'\b(import|require|from|eval|Function|globalThis|window|document|process|'
                         r'fs|path|os|node|electron|spawn\w*|exec\w*|ipc\w*|child_process|'
                         r'worker\w*|fetch|https?|net|socket|proxy|agent|platform|native|'
                         r'\w*(?:file|storage|store|task|ffmpeg)\w*)\b', '\n'.join(lines), re.I):
                return False
    return True


def unique_keys(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError('duplicate JSON key')
    return obj


def unrelated_scripts(base, head):
    """Only known, standalone compose test commands can exempt package.json."""
    if not base or not head:
        return False

    def invalid_number(_):
        raise ValueError('unexpected JSON number')

    def read(ref):
        obj = json.loads(git('cat-file', 'blob', f'{ref}:package.json').decode(),
                         object_pairs_hook=unique_keys, parse_constant=invalid_number,
                         parse_float=invalid_number)
        scripts = obj.pop('scripts')
        if not isinstance(scripts, dict) or not all(isinstance(v, str) for v in scripts.values()):
            raise ValueError('invalid scripts')
        return json.dumps(obj, sort_keys=True), scripts

    before, old = read(base)
    after, new = read(head)
    changed = {k for k in old.keys() | new.keys() if old.get(k) != new.get(k)}
    return (before == after and bool(changed) and
            changed <= {'test:hw-detector', 'test:compose-isolation'} and
            all(re.fullmatch(r'node scripts/compose/test-[\w-]+\.cjs', scripts[key])
                for scripts in (old, new) for key in changed if key in scripts))


def plan(paths, base, head, event):
    def hit(prefixes):
        return any(p.startswith(prefixes) for p in paths)

    app = not all(p.startswith(SITE) for p in paths)
    docs = not all(is_app(p) for p in paths)
    # Shared install/build inputs keep automation + Crash on PR and media on
    # PR/main. Don't fan a lockfile alone out to six unrelated Windows jobs.
    shared = {'yarn.lock', 'package-lock.json', 'pnpm-lock.yaml', '.npmrc', 'tsconfig.json',
              'nextron.config.js', 'electron-builder.yml', 'renderer/tsconfig.json',
              'renderer/next.config.js'}
    dependency = not paths.isdisjoint(shared)
    known = shared | {
        'package.json', 'jest.config.cjs', 'vercel.json', '.github/workflows/windows-driveroot.yml',
        '.github/workflows/windows-gpu.yml', '.github/workflows/windows-nonascii.yml',
        '.github/workflows/crash-diagnostics.yml', '.github/workflows/automation.yml',
        '.github/workflows/ffmpeg-compatibility.yml',
    }
    if not paths or any(not is_app(p) and p not in known and
                        not p.startswith(('docs/', 'scripts/', 'assets/')) for p in paths):
        return FULL

    pr = event == 'pull_request'
    automation = pr and (dependency or hit((
        'automation/', 'main/', 'types/', 'renderer/', 'scripts/', 'extraResources/',
        'resources/', 'package', '.github/workflows/automation.yml')))
    limited = automation and request_only(paths, base, head)
    skip_media = limited or all(
        p in NON_MEDIA or p.startswith(('docs/docs/', 'renderer/public/images/providers/'))
        for p in paths)
    if skip_media and hit(MEDIA) and base and head:
        # Even a formerly unrelated helper can start depending on media.
        delta = git('diff', '--no-ext-diff', '--no-textconv', '-U0', base, head, '--',
                    *sorted(paths & NON_MEDIA)).decode()
        skip_media = not re.search(r'ffmpeg|ffprobe|audioProcessor|mediaStream|Binary files ',
                                   delta, re.I)
    crash = pr and (dependency or hit(CRASH) or
                    ('package.json' in paths and not unrelated_scripts(base, head)))
    return dict(app=app, docs=docs, automation=automation, cross_platform=not limited,
                ffmpeg=dependency or (hit(MEDIA) and not skip_media), crash=crash, gpu=hit(GPU),
                driveroot=hit(DRIVE_ROOT), nonascii=hit(NON_ASCII))


def git(*args):
    return subprocess.check_output(['git', *args], timeout=60)


def sha(value):
    if not re.fullmatch('[0-9a-f]{40}', value) or value == '0' * 40:
        raise ValueError('missing endpoint')
    return value


def changes(base, head):
    # A move is a delete plus an add. NUL framing keeps quotes, tabs and
    # newlines literal. Never pass any returned path to the shell.
    raw = git('diff', '--raw', '-z', '--no-renames', '--no-ext-diff',
              '--ignore-submodules=none', base, head, '--')
    fields = raw.split(b'\0')
    if fields.pop() or not fields or len(fields) % 2 or len(fields) > 6000:
        raise ValueError('empty, incomplete or oversized diff')
    paths = set()
    for record, path in zip(fields[::2], fields[1::2]):
        old, new, _, _, status = record.split()
        if (old[1:] not in (b'000000', b'100644', b'100755') or
                new not in (b'000000', b'100644', b'100755') or
                (status == b'M' and old[1:] != new) or
                status not in (b'A', b'M', b'D') or not path):
            raise ValueError('unsupported change')
        paths.add(path.decode('utf-8'))
    return paths


def route(event, payload, candidate):
    if event not in ('pull_request', 'push'):
        return FULL
    try:
        if event == 'pull_request':
            pr = payload['pull_request']
            target = sha(pr['base']['sha'])
            head = sha(pr['head']['sha'])
            # Never trust a merge base computed in a shallow history.
            if git('rev-parse', '--is-shallow-repository').strip() != b'false':
                raise ValueError('shallow history')
            base, = git('merge-base', '--all', target, head).decode().split()
        else:
            base, head = sha(payload['before']), sha(payload['after'])
            if head != candidate:
                raise ValueError('unexpected push SHA')
        paths = changes(base, head)
        result = plan(paths, base, head, event)
        if (result.keys() != FULL.keys() or not (result['app'] or result['docs']) or
                not all(type(value) is bool for value in result.values())):
            raise ValueError('invalid plan')
        return result
    except Exception as error:
        # Includes force-push objects no longer available and decoding errors.
        print(f'::warning::Cannot narrow CI ({type(error).__name__}); running full checks')
        return FULL


if __name__ == '__main__':
    payload = json.loads(Path(os.environ['GITHUB_EVENT_PATH']).read_bytes())
    result = route(os.environ['GITHUB_EVENT_NAME'], payload, os.environ['GITHUB_SHA'])
    print('CI plan:', result)
    with open(os.environ['GITHUB_OUTPUT'], 'a') as output:
        for name, value in result.items():
            print(f'{name}={json.dumps(value)}', file=output)
