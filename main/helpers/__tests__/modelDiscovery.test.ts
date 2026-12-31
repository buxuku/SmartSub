/** @jest-environment node */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import {
  approvedModelEndpoint,
  fetchDiscoveredModels,
  prepareModelDiscovery,
} from '../modelDiscovery';
import { modelDiscoveryTarget } from '../../../types/modelDiscovery';
import type { Provider } from '../../../types/provider';

const provider: Provider = {
  id: 'custom',
  type: 'openai',
  name: 'fixture',
  isAi: true,
  apiUrl: 'http://old.test/v1',
  apiKey: 'test-key',
  modelName: 'manual',
};
const snapshot = {
  type: 'openai' as const,
  providerId: provider.id,
  apiUrl: provider.apiUrl!,
  apiKey: provider.apiKey!,
  refresh: false,
  requestId: 1,
};
const approval = [approvedModelEndpoint(provider)!];

test('only an explicit refresh permits a newly autosaved base URL', () => {
  const next = { ...provider, apiUrl: 'http://new.test/v1' };
  expect(prepareModelDiscovery([provider], approval, snapshot)).toMatchObject({
    status: 'ready',
    listUrl: 'http://old.test/v1/models',
    approval: null,
  });
  expect(prepareModelDiscovery([next], approval, snapshot)).toEqual({
    status: 'error',
  });
  const edited = { ...snapshot, apiUrl: next.apiUrl };
  expect(prepareModelDiscovery([next], approval, edited)).toEqual({
    status: 'confirm',
  });
  expect(
    prepareModelDiscovery([provider], approval, { ...edited, refresh: true }),
  ).toEqual({ status: 'error' });
  expect(
    prepareModelDiscovery([next], approval, {
      ...edited,
      apiKey: '',
      refresh: true,
    }),
  ).toEqual({ status: 'error' });
  expect(
    prepareModelDiscovery([], approval, { ...edited, refresh: true }),
  ).toEqual({ status: 'error' });
  expect(
    prepareModelDiscovery([{ ...next, type: 'deepseek' }], approval, {
      ...edited,
      refresh: true,
    }),
  ).toEqual({ status: 'error' });
  expect(
    prepareModelDiscovery([next], approval, { ...edited, refresh: true }),
  ).toMatchObject({
    status: 'ready',
    listUrl: 'http://new.test/v1/models',
    approval: { base: next.apiUrl },
  });
});

test.each([
  '',
  '//host/v1',
  'https:////host/v1',
  'file:///etc',
  'http://@host',
  'http://u:p@host',
  'http://host/v1?',
  'http://host/v1#',
  'http://host\\@foreign',
  'http://host/v1/a b',
  'http://host:90000',
  'http://host/v1/models',
])('rejects a non-API URL (%s)', (url) => {
  expect(modelDiscoveryTarget('openai', url)).toBeNull();
});

test('derives the fixed paths without discarding reverse-proxy prefixes', () => {
  expect(
    modelDiscoveryTarget('openai', ' http://[::1]:8000/proxy/v1/// ')?.listUrl,
  ).toBe('http://[::1]:8000/proxy/v1/models');
  expect(
    modelDiscoveryTarget('openai', 'https://host/v1/chat/completions')?.listUrl,
  ).toBe('https://host/v1/models');
  expect(
    modelDiscoveryTarget('ollama', 'http://host/proxy/api/chat')?.listUrl,
  ).toBe('http://host/proxy/api/tags');
});

let server: Server;
let base: string;
let seen: [string | undefined, string | undefined, string | undefined][];
beforeEach(async () => {
  seen = [];
  server = createServer((req, res) => {
    seen.push([req.method, req.url, req.headers.authorization]);
    res.setHeader('Content-Type', 'application/json');
    switch (req.url) {
      case '/v1/models':
        res.end(
          JSON.stringify({
            data: [
              { id: 'Vendor/Model:Q4' },
              { id: 'Vendor/Model:Q4' },
              { id: 'vendor/model:Q4' },
              { id: '' },
              null,
              { id: 42 },
            ],
          }),
        );
        break;
      case '/api/tags':
        res.end(JSON.stringify({ models: [{ name: 'Owner/Ollama:Q4' }] }));
        break;
      case '/empty/models':
        res.end('{"data":[]}');
        break;
      case '/redirect/models':
        res
          .writeHead(302, {
            Location: base.replace('127.0.0.1', 'localhost') + '/redirected',
          })
          .end();
        break;
      case '/stall/models':
        res.write('{"data":[');
        break;
      case '/large/models':
        res.end('x'.repeat(1024 * 1024 + 1));
        break;
      default:
        res
          .writeHead(401)
          .end(JSON.stringify({ error: req.headers.authorization }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const discover = (
  type: 'openai' | 'ollama',
  path: string,
  key = '',
  controller = new AbortController(),
  timeout?: number,
) => fetchDiscoveredModels(type, base + path, key, controller, timeout);

test('gets OpenAI-compatible IDs with and without a key, and native Ollama tags without auth', async () => {
  const expected = {
    status: 'ok',
    models: ['Vendor/Model:Q4', 'vendor/model:Q4'],
  };
  expect(await discover('openai', '/v1/models', 'fixture')).toEqual(expected);
  expect(await discover('openai', '/v1/models')).toEqual(expected);
  expect(await discover('ollama', '/api/tags', 'not-sent')).toEqual({
    status: 'ok',
    models: ['Owner/Ollama:Q4'],
  });
  expect(seen).toEqual([
    ['GET', '/v1/models', 'Bearer fixture'],
    ['GET', '/v1/models', undefined],
    ['GET', '/api/tags', undefined],
  ]);
});

test('distinguishes empty and failed results and never follows redirects or exposes remote errors', async () => {
  expect(await discover('openai', '/empty/models')).toEqual({
    status: 'ok',
    models: [],
  });
  expect(await discover('openai', '/unavailable/models', 'secret')).toEqual({
    status: 'error',
  });
  expect(await discover('openai', '/redirect/models', 'secret')).toEqual({
    status: 'error',
  });
  expect(await discover('openai', '/large/models')).toEqual({
    status: 'error',
  });
  expect(seen.map(([, path]) => path)).toEqual([
    '/empty/models',
    '/unavailable/models',
    '/redirect/models',
    '/large/models',
  ]);
});

test('times out or aborts a stalled model-list request', async () => {
  const timed = new AbortController();
  expect(await discover('openai', '/stall/models', '', timed, 75)).toEqual({
    status: 'error',
  });
  expect(timed.signal.aborted).toBe(true);
  const controller = new AbortController();
  const incoming = once(server, 'request');
  const pending = discover('openai', '/stall/models', '', controller);
  await incoming;
  controller.abort();
  expect(await pending).toEqual({ status: 'error' });
});
