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
import { isFallbackProviderInstance } from '../providerUtils';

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

test.each([27, 28])(
  'OpenRouter reconciliation preserves saved settings and restores missing presets for version %i',
  async (version) => {
    const existing = {
      id: 'custom',
      type: 'openai',
      name: 'Custom',
      apiKey: 'secret',
      apiUrl: 'https://example.test/v1',
      modelName: 'example',
      batchSize: 10,
      batchConcurrency: 1,
    };
    (store.get as jest.Mock).mockImplementation((key) =>
      key === 'translationProviders' ? [existing] : version,
    );
    const result = await getAndInitializeProviders();
    expect(result[0]).toEqual(existing);
    expect(
      result.find((provider) => provider.id === 'openrouter'),
    ).toMatchObject({
      type: 'openrouter',
      apiUrl: 'https://openrouter.ai/api/v1',
    });
    expect(store.set).toHaveBeenCalledWith('translationProviders', result);
  },
);

test.each([1, 27, 28])(
  'OpenRouter ID collisions preserve custom providers and allocate a selectable preset for version %i',
  async (version) => {
    const existing = {
      id: 'openrouter',
      type: 'openai',
      name: 'My custom endpoint',
      apiKey: 'secret',
      apiUrl: 'https://example.test/v1',
      modelName: 'example',
    };
    (store.get as jest.Mock).mockImplementation((key) =>
      key === 'translationProviders' ? [existing] : version,
    );
    const result = await getAndInitializeProviders();
    expect(
      result.filter((provider) => provider.id === 'openrouter'),
    ).toHaveLength(1);
    expect(
      result.find((provider) => provider.id === 'openrouter'),
    ).toMatchObject(existing);
    const preset = result.find((provider) => provider.type === 'openrouter');
    expect(preset).toMatchObject({
      id: 'openrouter_1',
      type: 'openrouter',
      apiUrl: 'https://openrouter.ai/api/v1',
    });
    expect(isFallbackProviderInstance(result, preset!.id)).toBe(false);
    expect(new Set(result.map((provider) => provider.id)).size).toBe(
      result.length,
    );
  },
);

test('migration ignores discarded unknown-type records when adding missing presets', async () => {
  (store.get as jest.Mock).mockImplementation((key) =>
    key === 'translationProviders'
      ? [{ id: 'Gemini', type: 'unknown', name: 'Discarded' }]
      : 1,
  );
  const result = await getAndInitializeProviders();
  expect(result.find((provider) => provider.id === 'Gemini')).toMatchObject({
    id: 'Gemini',
    type: 'Gemini',
  });
});
