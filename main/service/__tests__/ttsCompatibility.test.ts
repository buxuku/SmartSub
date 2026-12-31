/** @jest-environment node */
import { synthesizeWithOpenAiCompatible } from '../tts/openaiCompatible';
import {
  buildTtsInstanceFromPreset,
  buildTtsViews,
  getTtsPresetsForType,
  getTtsProviderType,
  isTtsProviderConfigured,
  TTS_OPENAI_COMPATIBLE,
} from '../../../types/ttsProvider';

const request = { text: 'Test', voice: 'alloy', outWavPath: 'unused.wav' };
const fetchMock = jest.fn();
const originalFetch = global.fetch;
beforeEach(() => {
  global.fetch = fetchMock
    .mockReset()
    .mockResolvedValue(new Response('mock', { status: 400 }));
});
afterEach(() => {
  global.fetch = originalFetch;
  jest.restoreAllMocks();
});

const type = getTtsProviderType(TTS_OPENAI_COMPATIBLE)!;
const [direct, silicon] = getTtsPresetsForType(type.id);
const openAi = {
  ...buildTtsInstanceFromPreset(type, direct),
  apiKey: 'fixture',
};
const synthesize = synthesizeWithOpenAiCompatible;

test('new providers and the OpenAI preset do not imply a speech model', () => {
  expect(buildTtsInstanceFromPreset(type).model).toBeUndefined();
  expect(openAi).not.toHaveProperty('model');
  expect(isTtsProviderConfigured(openAi)).toBe(false);
  expect(buildTtsInstanceFromPreset(type, silicon).model).toBe(
    'FunAudioLLM/CosyVoice2-0.5B',
  );
});

test.each([
  undefined,
  '',
  '   ',
  'gpt-realtime-2.1-mini',
  'gpt-realtime',
  'not-speech',
])(
  'direct speech never sends a missing or unsupported model (%s)',
  async (model) => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-31'));
    const provider = {
      ...openAi,
      model,
      apiUrl: 'https://API.OPENAI.COM./v1/audio/speech/',
    };
    expect(isTtsProviderConfigured(provider)).toBe(false);
    await expect(synthesize(provider, request)).rejects.toThrow(
      /2027-01-06.*Realtime/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

test.each([
  'tts-1',
  'tts-1-hd',
  'gpt-4o-mini-tts',
  'gpt-4o-mini-tts-2025-03-20',
  'gpt-4o-mini-tts-2025-12-15',
])(
  'explicit direct %s remains unchanged until the scheduled cutoff',
  async (model) => {
    const clock = jest
      .spyOn(Date, 'now')
      .mockReturnValue(Date.parse('2027-01-05T23:59:59Z'));
    const provider = { ...openAi, model };
    expect(isTtsProviderConfigured(provider)).toBe(true);
    await expect(synthesize(provider, request)).rejects.toThrow('HTTP 400');
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.openai.com/v1/audio/speech',
    );
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).model).toBe(model);
    clock.mockReturnValue(Date.parse('2027-01-06T00:00:00Z'));
    expect(
      buildTtsViews([provider]).find((v) => v.instance === provider)
        ?.configured,
    ).toBe(false);
    await expect(synthesize(provider, request)).rejects.toThrow('2027-01-06');
    expect(provider.model).toBe(model);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  },
);

test.each(['custom/speech', 'tts-1', 'gpt-realtime-2.1-mini'])(
  'a third-party host, even in the OpenAI slot, owns its %s model',
  async (model) => {
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-01-07'));
    const provider = {
      ...openAi,
      apiUrl: 'https://api.openai.com.example.org/custom/v1/',
      model,
    };
    expect(isTtsProviderConfigured(provider)).toBe(true);
    await expect(synthesize(provider, request)).rejects.toThrow('HTTP 400');
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.openai.com.example.org/custom/v1/audio/speech',
    );
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      model,
      voice: 'alloy',
      input: 'Test',
    });
    await expect(
      synthesize({ ...provider, model: ' ' }, request),
    ).rejects.toThrow('Enter a model');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  },
);
