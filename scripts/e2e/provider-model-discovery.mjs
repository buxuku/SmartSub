// Run with the Nextron dev server on SMARTSUB_RENDERER_PORT (default 8888),
// or set SMARTSUB_DISCOVERY_PRODUCTION=1 after yarn build.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { _electron, expect } from '@playwright/test';

const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'smartsub-discovery-'));
const configPath = path.join(profile, 'config.json');
const calls = [];
let nextStatus = 'empty';
let stallOllama = false;
let stalledOllamaClosed = false;
const servers = [];
async function mockServer(name, response) {
  const server = createServer((req, res) => {
    calls.push({
      name,
      path: req.url,
      method: req.method,
      auth: req.headers.authorization,
    });
    response(req, res);
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}
const origin = await mockServer('original', (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/api/tags' && stallOllama) {
    res.on('close', () => {
      stalledOllamaClosed = true;
    });
    res.write('{"models":[');
    return;
  }
  if (req.url === '/api/tags')
    return res.end('{"models":[{"name":"Example/Ollama:Q4"}]}');
  if (req.url === '/v1/models')
    return res.end('{"data":[{"id":"Example/Original:Tag"}]}');
  res.writeHead(404).end();
});
const second = await mockServer('next', (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.url !== '/v1/models') return res.writeHead(404).end();
  if (nextStatus === 'fail') return res.writeHead(503).end('offline');
  res.end(
    nextStatus === 'empty'
      ? '{"data":[]}'
      : '{"data":[{"id":"Vendor/NewModel:Q4"}]}',
  );
});
const fromNext = () => calls.filter(({ name }) => name === 'next');
const disk = async (id) =>
  JSON.parse(await fs.readFile(configPath, 'utf8')).translationProviders.find(
    (p) => p.id === id,
  );
await fs.writeFile(
  configPath,
  JSON.stringify({
    settings: {
      language: 'zh',
      onboardingCompleted: true,
      checkUpdateOnStartup: false,
    },
    providerVersion: 28,
    translationProviders: [
      {
        id: 'custom-fixture',
        name: 'Discovery fixture',
        type: 'openai',
        isAi: true,
        apiUrl: `${origin}/v1`,
        apiKey: 'fixture-key',
        modelName: 'Existing/Unlisted:V1',
      },
      {
        id: 'ollama',
        name: 'Ollama',
        type: 'ollama',
        isAi: true,
        apiUrl: `${origin}/api/chat`,
        modelName: 'Existing/Ollama:V1',
      },
    ],
  }),
);

const production = process.env.SMARTSUB_DISCOVERY_PRODUCTION === '1';
let app;
try {
  app = await _electron.launch({
    args: [
      '.',
      process.env.SMARTSUB_RENDERER_PORT || '8888',
      `--automation-data-dir=${profile}`,
      `--user-data-dir=${profile}`,
    ],
    env: {
      ...process.env,
      NODE_ENV: production ? 'production' : 'development',
    },
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(20000);
  page.on('dialog', (dialog) => {
    if (dialog.type() !== 'beforeunload') void dialog.dismiss();
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.waitForURL(
    production ? /^app:\/\/\.\// : /^http:\/\/localhost:\d+/,
  );
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().forEach((w) => w.webContents.closeDevTools()),
  );
  const appOrigin = production ? 'app://.' : new URL(page.url()).origin;
  const translation = `${appOrigin}/zh/translation/`;
  const field = (id, key) => page.locator(`#provider-field-${id}-${key}`);
  const model = field('custom-fixture', 'modelName');
  const apiUrl = field('custom-fixture', 'apiUrl');
  const choice = page.getByRole('combobox', {
    name: '从模型列表选择',
    exact: true,
  });
  const refresh = page.getByRole('button', {
    name: '刷新模型列表',
    exact: true,
  });
  const retry = page.getByRole('button', { name: '重试模型列表', exact: true });
  const select = async (name, input) => {
    if (!(await input.isVisible()))
      await page.getByText(name, { exact: true }).first().click();
    await expect(input).toBeVisible();
  };
  const openCustom = async () => {
    await page.goto(translation);
    await select('Discovery fixture', model);
  };
  await openCustom();
  await expect(choice).toBeVisible();
  await expect(model).toHaveValue('Existing/Unlisted:V1');
  assert.deepEqual(calls, [
    {
      name: 'original',
      path: '/v1/models',
      method: 'GET',
      auth: 'Bearer fixture-key',
    },
  ]);

  await apiUrl.fill('not a url');
  await expect(refresh).toBeDisabled();
  await expect(model).toHaveValue('Existing/Unlisted:V1');
  await apiUrl.fill(`${second}/v1`);
  await expect
    .poll(async () => (await disk('custom-fixture')).apiUrl)
    .toBe(`${second}/v1`);
  // A full page reopen after autosave still cannot contact this new origin.
  await openCustom();
  await expect(page.getByText(/确认 API 地址与密钥/)).toBeVisible();
  assert.deepEqual(fromNext(), []);
  assert.equal((await disk('custom-fixture')).apiKey, 'fixture-key');
  const rejected = await page.evaluate(
    async (apiUrl) =>
      window.ipc.invoke('discoverProviderModels', {
        requestId: 1234567,
        providerId: 'custom-fixture',
        type: 'openai',
        apiUrl,
        apiKey: 'fixture-key',
        refresh: true,
      }),
    `${origin}/v1`,
  );
  assert.deepEqual(rejected, { status: 'error' });
  assert.equal(calls.length, 1);

  await field('custom-fixture', 'apiKey').fill('');
  await refresh.click();
  await expect(page.getByText(/服务未返回模型/)).toBeVisible();
  assert.deepEqual(fromNext(), [
    { name: 'next', path: '/v1/models', method: 'GET', auth: undefined },
  ]);
  nextStatus = 'fail';
  await refresh.click();
  await expect(retry).toBeVisible();
  await model.fill(' Team/ManualModel:Q8 ');
  await model.press('Tab');
  await expect
    .poll(async () => (await disk('custom-fixture')).modelName)
    .toBe('Team/ManualModel:Q8');
  await openCustom();
  await expect(retry).toBeVisible();
  await expect(model).toHaveValue('Team/ManualModel:Q8');

  nextStatus = 'ok';
  await retry.click();
  await expect(model).toHaveValue('Team/ManualModel:Q8');
  await choice.click();
  await page
    .getByRole('option', { name: 'Vendor/NewModel:Q4', exact: true })
    .click();
  await expect
    .poll(async () => (await disk('custom-fixture')).modelName)
    .toBe('Vendor/NewModel:Q4');
  await openCustom();
  await expect(choice).toBeVisible();
  await expect(model).toHaveValue('Vendor/NewModel:Q4');
  assert(
    fromNext().every(
      ({ auth, path }) => auth === undefined && path === '/v1/models',
    ),
  );

  const ollamaModel = field('ollama', 'modelName');
  await select('Ollama', ollamaModel);
  await expect(choice).toBeVisible();
  assert(
    calls.some(({ path, auth }) => path === '/api/tags' && auth === undefined),
  );
  await expect(ollamaModel).toHaveValue('Existing/Ollama:V1');
  await ollamaModel.fill('Owner/Custom:Latest');
  await expect
    .poll(async () => (await disk('ollama')).modelName)
    .toBe('Owner/Custom:Latest');
  await page.reload();
  await select('Ollama', ollamaModel);
  await expect(ollamaModel).toHaveValue('Owner/Custom:Latest');
  stallOllama = true;
  await expect(choice).toBeVisible();
  const countTags = () =>
    calls.filter(({ path }) => path === '/api/tags').length;
  const previousCalls = countTags();
  await refresh.click();
  await expect.poll(countTags).toBe(previousCalls + 1);
  await field('ollama', 'apiUrl').fill('');
  await expect.poll(() => stalledOllamaClosed, { timeout: 3000 }).toBe(true);
  await expect(choice).toHaveCount(0);
  await expect.poll(async () => (await disk('ollama')).apiUrl).toBe('');
  await expect(
    page.locator('[data-provider-persistence]').getByRole('status'),
  ).toHaveText('已保存');
  assert.deepEqual(errors, []);
  console.log(
    'Provider model discovery: mock OpenAI /models and Ollama /api/tags, consent, and durable model selection passed.',
  );
} finally {
  await app?.close();
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await fs.rm(profile, { recursive: true, force: true });
}
