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
        for name in ('ci', 'automation'):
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
