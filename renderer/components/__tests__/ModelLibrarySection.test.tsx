import { buildHardwareProfile } from '../../lib/hardwareRecommendation';
import { act, fireEvent, render, screen } from '@testing-library/react';
import ModelLibrarySection from '../resources/ModelLibrarySection';

// Strings come from the real English files, so a missing key fails here instead
// of showing the user a bare key. `t` keeps one identity per namespace, as the
// real hook does, so effects that depend on it do not re-run on every render.
jest.mock('next-i18next', () => {
  const translators: Record<string, (key: string) => string> = {};
  const translatorFor = (namespace: string) => {
    if (!translators[namespace]) {
      let strings: Record<string, unknown> = {};
      try {
        strings = require(`../../public/locales/en/${namespace}.json`);
      } catch {
        // A namespace without a file renders its keys, like next-i18next does.
      }
      translators[namespace] = (key) => String(strings[key] ?? key);
    }
    return translators[namespace];
  };
  return {
    useTranslation: (namespace = 'common') => ({ t: translatorFor(namespace) }),
  };
});
jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn() },
}));

// Keep the real picker/confirm handlers, without laying out every Radix portal in jsdom.
jest.mock('../ui/popover', () => ({
  Popover: ({
    open,
    children,
  }: {
    open: boolean;
    children: React.ReactNode[];
  }) => (open ? children : children[0]),
  PopoverAnchor: ({ children }: React.PropsWithChildren) => children,
  PopoverContent: ({ children }: React.PropsWithChildren) => children,
}));

const CT2_PATH = '/data/ct2-models';
const GGML_PATH = '/data/ggml-models';

const systemInfo = {
  totalMemoryGB: 16,
  modelsInstalled: [],
  downloadingModels: [],
  fasterWhisperModelsInstalled: [],
  fasterWhisperModelsPath: CT2_PATH,
  modelsPath: GGML_PATH,
  modelPathSources: { ct2: 'override', ggml: 'default' },
  storageRoot: '',
} as any;

/** Renders and lets the row actions finish loading their download endpoints. */
async function renderSection(engine: 'fasterWhisper' | 'builtin') {
  window.ipc = {
    invoke: jest.fn(async () => undefined),
    on: jest.fn(() => jest.fn()),
  } as any;
  await act(async () => {
    render(
      <ModelLibrarySection
        engine={engine}
        systemInfo={systemInfo}
        systemInfoLoaded
        globalDownloading={false}
        onUpdate={jest.fn()}
      />,
    );
  });
}

const SHARED_CACHE_HINT = /choose the folder that contains hub/i;

test('the faster-whisper path row says which folder to pick to share a HuggingFace cache', async () => {
  await renderSection('fasterWhisper');

  // The row itself renders, so a missing hint is the only thing that can fail.
  expect(screen.getByText(CT2_PATH)).toBeInTheDocument();
  expect(screen.getByText(SHARED_CACHE_HINT)).toBeInTheDocument();
});

test('other engines do not get the faster-whisper hint', async () => {
  await renderSection('builtin');

  expect(screen.getByText(GGML_PATH)).toBeInTheDocument();
  expect(screen.queryByText(SHARED_CACHE_HINT)).not.toBeInTheDocument();
});

test.each(['builtin', 'fasterWhisper'] as const)(
  '%s recommendation cannot silently switch the source picker to another model',
  async (engine) => {
    const channel = engine === 'builtin' ? 'downloadModel' : 'downloadCt2Model';
    const progressKey = engine === 'builtin' ? 'medium' : 'ct2:medium';
    const listeners = new Set<(key: string, value: number) => void>();
    const invoke = jest.fn(async (name: string) =>
      name === channel ? new Promise(() => {}) : undefined,
    );
    window.ipc = {
      invoke,
      on: (event: string, listener: (key: string, value: number) => void) => {
        if (event === 'downloadProgress') listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as any;
    const view = (ram: number, loaded: boolean) => (
      <ModelLibrarySection
        engine={engine}
        systemInfo={systemInfo}
        systemInfoLoaded
        globalDownloading={false}
        onUpdate={jest.fn()}
        hardwareProfile={buildHardwareProfile(ram, null)}
        hardwareLoaded={loaded}
      />
    );
    const { rerender } = render(view(16, true));
    const button = () =>
      screen.getByText('Download ({{size}})').closest('button')!;
    fireEvent.click(button());
    expect(screen.getByText('Start download')).toBeInTheDocument();
    await act(async () => {
      rerender(view(32, true));
    });
    expect(screen.queryByText('Start download')).not.toBeInTheDocument();
    rerender(view(32, false));
    expect(button()).toBeDisabled();
    rerender(view(32, true));
    fireEvent.click(button());
    await act(async () => {
      fireEvent.click(screen.getByText('Start download'));
    });
    expect(invoke).toHaveBeenCalledWith(
      channel,
      expect.objectContaining({ model: 'medium' }),
    );
    act(() =>
      listeners.forEach((listener) => {
        listener(progressKey, 0.4);
        listener('small', 0.7);
      }),
    );
    expect(screen.getByText('40.0%')).toBeInTheDocument();
  },
);
