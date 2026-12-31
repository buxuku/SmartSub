import { fireEvent, render, screen } from '@testing-library/react';
import TtsProviderPanel from '../tts/TtsProviderPanel';
import {
  buildTtsViews,
  TTS_OPENAI_COMPATIBLE,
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
