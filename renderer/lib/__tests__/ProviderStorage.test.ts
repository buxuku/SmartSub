import {
  getAsrProviders,
  setAsrProviders,
} from '../../../main/helpers/asrProviderManager';
import {
  getTtsProviders,
  setTtsProviders,
} from '../../../main/helpers/ttsProviderManager';
import { getAndInitializeProviders } from '../../../main/helpers/providerManager';
import { store } from '../../../main/helpers/store';

jest.mock('../../../main/helpers/store', () => ({
  store: { get: jest.fn(), set: jest.fn() },
}));
jest.mock('../../../main/helpers/logger', () => ({ logMessage: jest.fn() }));

beforeEach(() => jest.resetAllMocks());

test.each([getAsrProviders, getTtsProviders, getAndInitializeProviders])(
  'corrupt stored lists fail without replacing user data (%p)',
  async (read) => {
    for (const value of [null, {}, [null], [{ id: 'one' }]]) {
      (store.get as jest.Mock).mockReturnValue(value);
      await expect(
        Promise.resolve().then(async () => {
          await read();
        }),
      ).rejects.toThrow('INVALID_PROVIDER_LIST');
      expect(store.set).not.toHaveBeenCalled();
    }
  },
);

test.each([
  [getAsrProviders, setAsrProviders],
  [getTtsProviders, setTtsProviders],
])(
  'missing cloud lists are empty but failed writes are never acknowledged (%p)',
  async (read, write) => {
    expect(read()).toEqual([]);
    const failure = new Error('EACCES');
    (store.set as jest.Mock).mockImplementation(() => {
      throw failure;
    });
    expect(() => write!([])).toThrow(failure);
  },
);

test('translation initialization and migration surface real write failures', async () => {
  (store.set as jest.Mock).mockImplementation(() => {
    throw new Error('EACCES');
  });
  await expect(getAndInitializeProviders()).rejects.toThrow('EACCES');
  (store.get as jest.Mock).mockImplementation((key) =>
    key === 'translationProviders'
      ? [{ id: 'custom', type: 'openai', name: 'Keep me', apiKey: 'fixture' }]
      : 1,
  );
  await expect(getAndInitializeProviders()).rejects.toThrow('EACCES');
});

test('v27 → v28 migration preserves saved providers and adds Index-Translate once', async () => {
  const savedProviders = [
    {
      id: 'baidu',
      name: 'Baidu',
      type: 'baidu',
      isAi: false,
      batchSize: 7,
      batchConcurrency: 1,
    },
    {
      id: 'ollama',
      name: 'Ollama',
      type: 'ollama',
      isAi: true,
      apiUrl: 'http://127.0.0.1:11434',
      modelName: 'qwen2.5',
      batchSize: 5,
      batchConcurrency: 2,
      structuredOutput: 'json_object',
    },
    {
      id: 'custom',
      name: 'Custom OpenAI',
      type: 'openai',
      isAi: true,
      apiUrl: 'https://example.test/v1',
      apiKey: 'fixture',
      modelName: 'custom-model',
      batchSize: 10,
      batchConcurrency: 1,
    },
  ];
  (store.get as jest.Mock).mockImplementation((key) =>
    key === 'translationProviders' ? savedProviders : 27,
  );

  const migrated = await getAndInitializeProviders();

  expect(migrated.find((provider) => provider.type === 'baidu')?.batchSize).toBe(
    7,
  );
  expect(
    migrated.find((provider) => provider.type === 'ollama')?.structuredOutput,
  ).toBe('json_object');
  expect(migrated.find((provider) => provider.id === 'custom')?.batchSize).toBe(
    10,
  );
  expect(
    migrated.filter((provider) => provider.type === 'indexTranslate'),
  ).toHaveLength(1);
  expect(store.set).toHaveBeenCalledWith('providerVersion', 28);

  const writtenProviders = (store.set as jest.Mock).mock.calls.find(
    ([key]) => key === 'translationProviders',
  )?.[1];
  (store.get as jest.Mock).mockImplementation((key) =>
    key === 'translationProviders' ? writtenProviders : 28,
  );
  (store.set as jest.Mock).mockClear();

  const second = await getAndInitializeProviders();
  expect(
    second.filter((provider) => provider.type === 'indexTranslate'),
  ).toHaveLength(1);
  expect(store.set).not.toHaveBeenCalled();
});
