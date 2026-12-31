import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import plan


class RoutingTest(unittest.TestCase):
    def setUp(self):
        # Fallback tests should not emit GitHub Actions warning annotations.
        printer = patch('builtins.print')
        printer.start()
        self.addCleanup(printer.stop)


class SiteRouting(RoutingTest):
    def check(self, paths, app=True, docs=True):
        result = plan.plan(set(paths), None, None, 'pull_request')
        self.assertEqual((result['app'], result['docs']), (app, docs), paths)

    def test_site_and_app(self):
        self.check(['docs/docs/guide.md', 'docs/static/logo.png'], app=False)
        self.check(['main/service/openai.ts', 'renderer/lib/providerPanelUtils.ts'], docs=False)
        self.check(['docs/task-runs.md', 'README.md'], docs=False)
        self.check(['main/preload.ts', 'docs/src/component.tsx'])

    def test_shared_and_unknown_inputs(self):
        for path in ['package.json', 'yarn.lock', 'package-lock.json', '.npmrc',
                     'docs/yarn.lock', 'docs/package.json', 'docs/docusaurus.config.ts',
                     'tsconfig.json', 'vercel.json', 'docs/vercel.json', 'scripts/build_icons.py',
                     '.github/workflows/ci.yml', '.github/ci/plan.py', 'new-folder/data']:
            self.check([path])

    def test_full_by_default(self):
        for event in ['workflow_dispatch', 'release', 'pull_request', 'push']:
            self.assertEqual(plan.route(event, {}, ''), plan.FULL)

    def test_bad_or_large_diffs(self):
        line = b':100644 100644 aa bb M\0docs/docs/path.md\0'
        for data in [b'', line[:-1], line * 3001, line.replace(b'path', b'\xff'),
                     line.replace(b'100644', b'120000')]:
            with patch.object(plan, 'git', return_value=data), self.assertRaises(ValueError):
                plan.changes('base', 'head')


class WorkflowConcurrency(unittest.TestCase):
    def test_only_same_pr_can_supersede_a_run(self):
        # Bind these cases to the actual workflow, not a second routing policy.
        workflows = Path(__file__).resolve().parents[1] / 'workflows'
        for name in ('ci', 'automation', 'windows-nonascii'):
            workflow = (workflows / f'{name}.yml').read_text()
            self.assertEqual(workflow.count('concurrency:'), 1)
            group, cancel = workflow.split('\nconcurrency:\n')[1].splitlines()[:2]
            self.assertEqual(cancel, "  cancel-in-progress: ${{ github.event_name == 'pull_request' }}")

            def key(event, run, pr=None):
                return group.replace('${{ github.event_name }}', event).replace(
                    '${{ github.event.pull_request.number || github.run_id }}', str(pr or run))

            self.assertEqual(key('pull_request', 1, 7), key('pull_request', 2, 7))
            # Even coincident PR and run numbers must not collide across events.
            for event in ('pull_request', 'push', 'workflow_dispatch'):
                for number in (7, 8):
                    actual = key(event, 1, number) if event == 'pull_request' else key(event, number)
                    self.assertEqual(actual, f'  group: {name}-{event}-{number}')


class EventDiff(RoutingTest):
    def setUp(self):
        super().setUp()
        repo = TemporaryDirectory()
        self.addCleanup(repo.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(repo.name)
        plan.git('init', '-q')
        plan.git('config', 'user.email', 'ci@example.invalid')
        plan.git('config', 'user.name', 'CI')
        plan.git('config', 'commit.gpgsign', 'false')
        plan.git('config', 'core.hooksPath', '/dev/null')

    def commit(self, path=None, content='test'):
        if path:
            Path(path).parent.mkdir(exist_ok=True, parents=True)
            Path(path).write_text(content)
        plan.git('add', '-A')
        plan.git('commit', '-qm', 'test')
        return plan.git('rev-parse', 'HEAD').decode().strip()

    def test_consecutive_pushes_cover_different_jobs(self):
        base = self.commit('README.md')
        app = self.commit('main/helpers/toolbox/subtitleSync.ts')
        docs = self.commit('docs/docs/advanced/ai-refine.md')
        next_app = self.commit('main/service/openai.ts')
        # Three separate deliveries, not a single multi-commit push.
        for before, after, expected in [(base, app, (True, False)),
                                        (app, docs, (False, True)),
                                        (docs, next_app, (True, False))]:
            result = plan.route('push', {'before': before, 'after': after}, after)
            self.assertEqual((result['app'], result['docs']), expected)

    def test_merge_base_and_push_range(self):
        base = self.commit('README.md')
        target = self.commit('main/preload.ts')
        plan.git('checkout', '-q', '--detach', base)
        self.commit('docs/docs/$(touch unsafe)\nfile.md')
        head = self.commit('docs/docs/more.md')
        pr = {'pull_request': {'base': {'sha': target}, 'head': {'sha': head}}}
        self.assertFalse(plan.route('pull_request', pr, '')['app'])
        self.assertFalse(Path('unsafe').exists())
        Path('docs/docs/more.md').rename('README_EN.md')
        moved = self.commit()
        self.assertEqual(plan.changes(head, moved), {'README_EN.md', 'docs/docs/more.md'})
        Path('README_EN.md').unlink()
        deleted = self.commit()
        self.assertEqual(plan.changes(moved, deleted), {'README_EN.md'})
        extra = self.commit('README_JA.md')
        push = {'before': head, 'after': extra}
        self.assertTrue(plan.route('push', push, extra)['docs'])  # previous commit included
        self.assertFalse(plan.route('push', {'before': deleted, 'after': extra}, extra)['docs'])
        push = {'before': base, 'after': head}
        self.assertFalse(plan.route('push', push, head)['app'])
        self.assertEqual(plan.route('push', push, moved), plan.FULL)
        push['before'] = '0' * 40
        self.assertEqual(plan.route('push', push, head), plan.FULL)

    def pr(self, base, head):
        payload = {'pull_request': {'base': {'sha': base}, 'head': {'sha': head}}}
        return plan.route('pull_request', payload, '')

    def test_narrow_request_and_mixed_risk(self):
        service = 'main/service/openai.ts'
        panel = 'renderer/lib/providerPanelUtils.ts'
        self.commit(panel, "'unauthorized',")
        base = self.commit(service, "model: provider.modelName || 'gpt-3.5-turbo',")
        self.commit(service, 'model: provider.modelName,')
        self.commit(panel, "'model name is required',")
        self.commit('main/service/__tests__/openaiModelName.test.ts',
                    "import { translateWithOpenAI } from '../openai';")
        self.commit('renderer/public/locales/zh/translateControl.json', '{}')
        head = self.commit('renderer/public/locales/en/translateControl.json', '{}')
        result = self.pr(base, head)
        self.assertTrue(result['automation'])
        self.assertFalse(result['cross_platform'] or result['docs'] or result['ffmpeg'])
        for path in ['automation/mcp.ts', 'main/automation/cli.ts', 'main/preload.ts',
                     'main/helpers/taskRuns/service.ts', 'main/helpers/providerMigration.ts',
                     'types/provider.ts', 'extraResources/sherpa/worker/test.js',
                     'scripts/build-automation.mjs', 'docs/docs/guide.md']:
            plan.git('checkout', '-q', '--detach', head)
            mixed = self.pr(base, self.commit(path))
            self.assertTrue(mixed['automation'] and mixed['cross_platform'], path)
        for path, content in [(service, 'require("fs")'), (service, 'http.Agent()'),
                              (panel, 'window.localStorage.clear()'),
                              ('main/service/thinkingControl.ts', 'process.platform'),
                              ('main/helpers/parameterProcessor.ts', 'ipcRenderer.send()')]:
            plan.git('checkout', '-q', '--detach', head)
            self.assertTrue(self.pr(base, self.commit(path, content))['cross_platform'])

    def test_parameter_defaults_and_new_media_dependency(self):
        parameter = 'main/helpers/parameterProcessor.ts'
        base = self.commit(parameter, 'defaultValue: 0.2,')
        head = self.commit(parameter, 'defaultValue: 0.4,')
        self.assertFalse(self.pr(base, head)['cross_platform'])
        head = self.commit(parameter, 'defaultValue: useSystemSettings(),')
        self.assertTrue(self.pr(base, head)['cross_platform'])
        head = self.commit(parameter, "import ffmpeg from 'ffmpeg-static';")
        self.assertTrue(self.pr(base, head)['ffmpeg'])

    def test_package_comparison_and_other_crash_hits(self):
        base = self.commit('package.json', '{"version":"1","scripts":{}}')
        script = '"test:hw-detector":"node scripts/compose/test-hw-encoder-detector.cjs"'
        command_only = '{"scripts":{' + script + '}, "version":"1"}'
        head = self.commit('package.json', command_only)
        result = self.pr(base, head)
        self.assertFalse(result['crash'])
        self.assertTrue(result['automation'] and result['cross_platform'] and result['ffmpeg'])
        for data in [command_only.replace('"1"', '"2"'), command_only.replace('"1"', 'true'),
                     command_only.replace('"1"', '"1","dependencies":{"electron":"1"}'),
                     command_only.replace('test:hw-detector', 'postinstall'),
                     command_only.replace('test:hw-detector', 'test:crash:smoke'),
                     command_only.replace('node scripts', 'node other'),
                     command_only.replace('"1"', '"2","version":"1"'), '{broken']:
            self.assertTrue(self.pr(base, self.commit('package.json', data))['crash'], data)
        plan.git('checkout', '-q', '--detach', head)
        crash = self.commit('main/helpers/crash/utilityHost.ts')
        self.assertTrue(self.pr(base, crash)['crash'])
        Path('main/helpers/crash/utilityHost.ts').unlink()
        self.assertTrue(self.pr(crash, self.commit())['crash'])


class Platforms(RoutingTest):
    def classify(self, *paths, event='pull_request'):
        return plan.plan(set(paths), None, None, event)

    def test_media_and_main(self):
        provider = 'types/provider.ts'
        for path in ['main/helpers/compose/composeRunner.ts', 'main/service/tts/volcengineTtsUtils.ts',
                     'renderer/lib/waveformEditing.ts', 'renderer/components/subtitleMerge/constants.ts',
                     'scripts/compose/test-hw-encoder-detector.cjs', 'types/subtitleMerge.ts',
                     'main/helpers/taskRuns/service.ts', 'scripts/toolbox/test-ffmpeg-compatibility.cjs']:
            for event in ('pull_request', 'push'):
                self.assertTrue(self.classify(path, provider, event=event)['ffmpeg'], path)
        for path in ['main/helpers/providerMigration.ts', 'main/helpers/subtitleRefineStage.ts']:
            result = self.classify(path)
            self.assertFalse(result['ffmpeg'])
            self.assertTrue(result['automation'] and result['cross_platform'])

    def test_windows_and_crash(self):
        for suite, path in [('driveroot', 'main/helpers/taskRuns/storageIO.ts'),
                            ('gpu', 'main/helpers/gpuEnumeration.ts'),
                            ('nonascii', 'main/helpers/sherpaOnnx/runtime.ts')]:
            for event in ('pull_request', 'push'):
                self.assertTrue(self.classify(path, event=event)[suite])
        for path in ['main/helpers/rendererRecovery.ts', 'scripts/crash/boom/boom.c',
                     'extraResources/diagnostics/whisper-probe.cjs', 'main/helpers/addonLoader.ts',
                     'scripts/lib/native-download.mjs', 'main/helpers/cudaUtils.ts']:
            self.assertTrue(self.classify(path)['crash'], path)

    def test_default_and_site(self):
        for path in ['package-lock.json', 'yarn.lock', '.npmrc', '.github/ci/plan.py',
                     'electron-builder.yml', 'new/runtime.ts', 'tsconfig.json']:
            result = self.classify(path)
            self.assertTrue(all(result[k] for k in ['app', 'docs', 'automation', 'cross_platform',
                                                    'ffmpeg', 'crash']), path)
        self.assertEqual(self.classify('new/runtime.ts'), plan.FULL)
        self.assertEqual(self.classify('.github/ci/plan.py'), plan.FULL)
        docs = self.classify('docs/docs/site.md')
        self.assertEqual({key for key in docs if docs[key] and key != 'cross_platform'}, {'docs'})
