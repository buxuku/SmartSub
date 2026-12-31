/** @jest-environment node */
import {
  listElevenLabsVoices,
  synthesizeWithElevenLabs,
} from '../tts/elevenlabs';
import { writePcmAsWav } from '../../helpers/dubbing/audioPipeline';
import { synthesizeWithOpenAiCompatible } from '../tts/openaiCompatible';
import {
  buildTtsInstanceFromPreset,
  buildTtsViews,
  getTtsPresetsForType,
  getTtsProviderType,
  isTtsProviderConfigured,
  isTtsCloneProviderConfigured,
  parseTtsVoices,
  TTS_ELEVENLABS,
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

jest.mock('../../helpers/dubbing/audioPipeline', () => ({
  writePcmAsWav: jest.fn(() => 123),
}));

const eleven = {
  ...buildTtsInstanceFromPreset(getTtsProviderType(TTS_ELEVENLABS)!),
  apiKey: 'fixture-a',
};
const firstPage = () =>
  Response.json({
    voices: [{ voice_id: 'first', name: 'First' }],
    has_more: true,
    next_page_token: 'a+b&c',
  });

test('a new ElevenLabs account needs an explicit voice, but can create or link its first clone', async () => {
  expect(parseTtsVoices(eleven)).toEqual([]);
  expect(isTtsProviderConfigured(eleven)).toBe(false);
  expect(isTtsCloneProviderConfigured(eleven)).toBe(true);
  expect(isTtsCloneProviderConfigured({ ...eleven, apiKey: '  ' })).toBe(false);
  expect(isTtsProviderConfigured({ ...eleven, voices: 'my-id' })).toBe(true);
  await expect(
    synthesizeWithElevenLabs(eleven, { ...request, voice: ' ' }),
  ).rejects.toThrow('voice_id');
  expect(fetchMock).not.toHaveBeenCalled();
});

test('account lists page through v2, deduplicate IDs and do not leak across API keys', async () => {
  fetchMock
    .mockResolvedValueOnce(firstPage())
    .mockResolvedValueOnce(
      Response.json({
        voices: [
          { voice_id: 'first', name: 'First' },
          { voice_id: 'second', name: 'Second', labels: { gender: 'female' } },
        ],
        has_more: false,
      }),
    )
    .mockResolvedValueOnce(Response.json({ voices: [], has_more: false }));
  expect(await listElevenLabsVoices(eleven)).toEqual([
    { id: 'first', name: 'First' },
    { id: 'second', name: 'Second', gender: 'female' },
  ]);
  expect(new URL(fetchMock.mock.calls[0][0]).pathname).toBe('/v2/voices');
  expect(
    new URL(fetchMock.mock.calls[1][0]).searchParams.get('next_page_token'),
  ).toBe('a+b&c');
  expect(
    await listElevenLabsVoices({ ...eleven, apiKey: 'fixture-b' }),
  ).toEqual([]);
  expect(
    fetchMock.mock.calls.map(([, init]) => init.headers['xi-api-key']),
  ).toEqual(['fixture-a', 'fixture-a', 'fixture-b']);
});

test('a failed page, invalid cursor or missing read permission never returns a partial catalog', async () => {
  fetchMock
    .mockResolvedValueOnce(firstPage())
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(firstPage())
    .mockResolvedValueOnce(firstPage())
    .mockResolvedValueOnce(
      Response.json(
        { detail: { status: 'missing_permissions', message: 'denied' } },
        { status: 401 },
      ),
    );
  await expect(listElevenLabsVoices(eleven)).rejects.toThrow('offline');
  await expect(listElevenLabsVoices(eleven)).rejects.toThrow(
    'Incomplete voice list',
  );
  await expect(
    listElevenLabsVoices({
      ...eleven,
      apiUrl: 'https://proxy.example.org/custom/v1/',
    }),
  ).rejects.toThrow('Voices read');
  expect(fetchMock.mock.calls[4][0]).toBe(
    'https://proxy.example.org/custom/v1/voices',
  );
});

test.each(['EXAVITQu4vr4xnSDxMaL', 'my-clone'])(
  'a working saved voice %s still synthesizes via v1 with exactly that ID',
  async (voice) => {
    fetchMock.mockResolvedValueOnce(new Response('pcm'));
    const result = await synthesizeWithElevenLabs(
      { ...eleven, voices: 'other, ' + voice },
      { ...request, voice },
    );
    expect(result.durationMs).toBe(123);
    expect(writePcmAsWav).toHaveBeenCalled();
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.elevenlabs.io/v1/text-to-speech/' +
        voice +
        '?output_format=pcm_24000',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  },
);

test.each([402, 404, 422])(
  'voice failure (%s) asks for reselection and never retries with a different voice',
  async (status) => {
    const voice = 'pNInz6obpgDQGcFmaJgB';
    const provider = { ...eleven, voices: voice + ', other' };
    fetchMock.mockResolvedValueOnce(
      Response.json(
        {
          detail: {
            status: status === 402 ? 'library voices' : 'voice_not_found',
            message: 'unavailable',
          },
        },
        { status },
      ),
    );
    await expect(
      synthesizeWithElevenLabs(provider, { ...request, voice }),
    ).rejects.toThrow(
      status === 402
        ? /Voice Library.*重新选择/
        : /pNInz6obpgDQGcFmaJgB.*重新选择/,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(provider.voices).toBe(voice + ', other');
  },
);
