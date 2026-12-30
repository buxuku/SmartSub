import { act, render, fireEvent, screen } from '@testing-library/react';
import OnboardingDialog from '../onboarding/OnboardingDialog';

jest.mock('next/router', () => ({
  useRouter: () => ({ query: { locale: 'en' } }),
}));
jest.mock('next-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en' },
    t: (key: string, opts?: { model?: string }) => opts?.model ?? key,
  }),
}));

async function openWizard(ram: number) {
  let finishProbe: (gpu: any) => void;
  const probe = new Promise((resolve) => {
    finishProbe = resolve;
  });
  const invoke = jest.fn(async (channel: string) => {
    if (channel === 'getSystemInfo')
      return { totalMemoryGB: ram, modelsInstalled: [] };
    if (channel === 'get-gpu-environment') return probe;
    if (channel === 'downloadModel') return { success: true };
  });
  window.ipc = { invoke, on: jest.fn(() => jest.fn()) } as any;
  await act(async () => {
    render(<OnboardingDialog open initialStep={1} onOpenChange={jest.fn()} />);
  });
  return {
    invoke,
    resolve: async (appleSilicon: boolean) =>
      act(async () => {
        finishProbe({
          platform: appleSilicon ? 'darwin' : 'linux',
          appleSilicon,
          gpus: [],
        });
      }),
  };
}

test.each([
  [12, false, 'small'],
  [8, true, 'medium'],
] as const)(
  'downloads the visible recommendation after probing %i GB RAM',
  async (ram, apple, model) => {
    const { invoke, resolve } = await openWizard(ram);
    await resolve(apple);
    await act(async () => {
      fireEvent.click(screen.getByText('download'));
    });
    expect(invoke).toHaveBeenCalledWith(
      'downloadModel',
      expect.objectContaining({ model }),
    );
    expect(screen.getByText(model).closest('button')).toHaveClass(
      'border-primary',
    );
  },
);

test('does not start a provisional default and keeps a manual tiny selection', async () => {
  const { invoke, resolve } = await openWizard(8);
  expect(screen.queryByText('download')).not.toBeInTheDocument();
  fireEvent.click(screen.getByText('onboarding.quickChoice'));
  await resolve(true);
  await act(async () => {
    fireEvent.click(screen.getByText('download'));
  });
  expect(invoke).toHaveBeenCalledWith(
    'downloadModel',
    expect.objectContaining({ model: 'tiny' }),
  );
});
