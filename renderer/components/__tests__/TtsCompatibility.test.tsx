import { fireEvent, render, screen } from '@testing-library/react';
import { loadTtsEngineOptions } from '../../hooks/useTtsEngineOptions';
import TtsProviderPanel from '../tts/TtsProviderPanel';
import {
  buildTtsViews,
  TTS_OPENAI_COMPATIBLE,
  TTS_ELEVENLABS,
  type TtsProvider,
} from '../../../types/ttsProvider';

jest.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
jest.mock('sonner', () => ({ toast: { success: jest.fn() } }));

function panelProps(provider: TtsProvider) {
  return {
    view: buildTtsViews([provider]).find((v) => v.instance === provider)!,
    onUpdateField: jest.fn(),
    onMaterialize: jest.fn(),
    onRemove: jest.fn(),
  };
}

const invoke = jest.fn();
beforeEach(() => {
  window.ipc = { invoke: invoke.mockReset() } as any;
});

test('direct OpenAI shows migration guidance and no implicit model; a custom URL in the same slot does not', async () => {
  const provider = {
    id: 'p',
    type: TTS_OPENAI_COMPATIBLE,
    name: 'OpenAI',
    presetId: 'openai',
    apiUrl: 'https://api.openai.com/v1',
  };
  const { rerender } = render(<TtsProviderPanel {...panelProps(provider)} />);
  expect(screen.getByLabelText('ttsModel')).toHaveValue('');
  expect(screen.getByText('ttsOpenAiSpeechTips')).toBeInTheDocument();
  invoke.mockResolvedValue({ ok: false, needsConfig: true });
  fireEvent.click(
    screen.getByRole('button', { name: 'cloudAsr.testConnection' }),
  );
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'ttsOpenAiSpeechTips',
  );
  rerender(
    <TtsProviderPanel
      {...panelProps({
        ...provider,
        apiUrl: 'https://speech.example.com',
        model: 'custom',
      })}
    />,
  );
  expect(screen.queryByText('ttsOpenAiSpeechTips')).not.toBeInTheDocument();
  expect(screen.getByLabelText('ttsModel')).toHaveValue('custom');
});

const eleven = {
  id: 'p',
  type: TTS_ELEVENLABS,
  name: 'ElevenLabs',
  model: 'eleven_multilingual_v2',
  apiKey: 'key-a',
};
const oldIds = [
  'EXAVITQu4vr4xnSDxMaL',
  'JBFqnCBsd6RMkjVDRZzb',
  'pNInz6obpgDQGcFmaJgB',
  'onwK4e9ZLuTAKqWW03F9',
  'cgSgspJ2msm6clMCkdW9',
];
const fetchVoices = () =>
  fireEvent.click(
    screen.getByRole('button', { name: 'ttsServices.fetchVoices' }),
  );

test('all five old labels are display-only; past account names cannot autocomplete a new ID', () => {
  const saved = panelProps({ ...eleven, voices: oldIds.join(', ') });
  const { rerender } = render(<TtsProviderPanel {...saved} />);
  expect(screen.getByText('ttsServices.elevenLegacy')).toBeInTheDocument();
  for (const name of ['Sarah', 'George', 'Adam', 'Daniel', 'Jessica'])
    expect(screen.getByText(name)).toBeInTheDocument();
  expect(saved.onUpdateField).not.toHaveBeenCalled();
  rerender(
    <TtsProviderPanel
      {...panelProps({
        ...eleven,
        apiKey: 'key-b',
        voiceLabels: { prior: 'Sarah from another account' },
      })}
    />,
  );
  fireEvent.change(screen.getByPlaceholderText('ttsServices.voicesAddHint'), {
    target: { value: 'Sarah' },
  });
  expect(screen.queryByText(/Sarah/)).not.toBeInTheDocument();
});

test('adding a current account voice is explicit and preserves mixed ID order, labels and metadata', async () => {
  const voices = [oldIds[0], 'mine', 'current'].join(', ');
  const saved = panelProps({
    ...eleven,
    voices,
    voiceLabels: { mine: 'My clone' },
    voiceMetadata: { mine: { lang: 'fr' } },
  });
  render(<TtsProviderPanel {...saved} />);
  invoke.mockResolvedValue({
    ok: true,
    voices: [
      { id: 'current', name: 'Current' },
      { id: 'new', name: 'New', lang: 'en' },
    ],
  });
  fetchVoices();
  const select = await screen.findByRole('combobox', {
    name: 'ttsServices.elevenChoose',
  });
  expect(screen.getByText('ttsServices.elevenMissing')).toBeInTheDocument();
  expect(screen.getByText('My clone')).toBeInTheDocument();
  expect(saved.onUpdateField).not.toHaveBeenCalled();
  fireEvent.change(select, { target: { value: 'new' } });
  expect(saved.onUpdateField).toHaveBeenCalledWith(
    'p',
    'voices',
    voices + ', new',
  );
  expect(saved.onUpdateField).toHaveBeenCalledWith(
    'p',
    'voiceLabels',
    JSON.stringify({ mine: 'My clone', new: 'New' }),
  );
  expect(saved.onUpdateField).toHaveBeenCalledWith(
    'p',
    'voiceMetadata',
    JSON.stringify({ mine: { lang: 'fr' }, new: { lang: 'en' } }),
  );
});

test('empty results and account changes clear choices, not saved voices', async () => {
  const input = panelProps({ ...eleven, voices: 'my-voice' });
  const { rerender } = render(<TtsProviderPanel {...input} />);
  invoke
    .mockResolvedValueOnce({ ok: true, voices: [{ id: 'v1', name: 'Only A' }] })
    .mockResolvedValueOnce({ ok: true, voices: [] });
  fetchVoices();
  expect(await screen.findByText(/Only A/)).toBeInTheDocument();
  expect(input.onUpdateField).not.toHaveBeenCalled();
  const switched = panelProps({
    ...eleven,
    apiKey: 'key-b',
    voices: 'my-voice',
  });
  rerender(<TtsProviderPanel {...switched} />);
  expect(screen.queryByText(/Only A/)).not.toBeInTheDocument();
  fetchVoices();
  expect(
    await screen.findByText('ttsServices.elevenEmpty'),
  ).toBeInTheDocument();
  expect(switched.onUpdateField).not.toHaveBeenCalled();
  expect(screen.getByText('my-voice')).toBeInTheDocument();
});

test('an account without prefills can still use its linked clone in the workbench', async () => {
  invoke.mockImplementation(async (channel) =>
    channel === 'getTtsProviders'
      ? [eleven]
      : channel === 'voiceClone:list'
        ? {
            success: true,
            data: [
              {
                engine: 'elevenlabs',
                name: 'My clone',
                providerId: 'p',
                speakerId: 'mine',
                trainStatus: 'ready',
              },
            ],
          }
        : {},
  );
  expect(await loadTtsEngineOptions()).toMatchObject([
    { ready: true, voices: [{ id: 'mine' }] },
  ]);
});
