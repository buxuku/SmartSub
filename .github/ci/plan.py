"""Route CI from the event's immutable Git objects, without a changed-files API."""

import json
import os
from pathlib import Path
import re
import subprocess


FULL = dict(app=True, docs=True)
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


def plan(paths, base, head, event):
    return dict(app=not all(p.startswith(SITE) for p in paths),
                docs=not all(is_app(p) for p in paths))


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
