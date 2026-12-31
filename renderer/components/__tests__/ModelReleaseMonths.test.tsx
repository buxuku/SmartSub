import { act, render, screen } from '@testing-library/react';
import models from '../../lib/fasterWhisperModels.json';
import FunasrModelSection from '../resources/FunasrModelSection';
import ParakeetModelSection from '../resources/ParakeetModelSection';

let mockLocale = 'en';
jest.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      const match = key.match(
        /^engines\.(funasr|parakeet)\.models\.(.*)\.name$/,
      );
      if (!match) return key;
      const { engines } = require(
        `../../public/locales/${mockLocale}/resources.json`,
      );
      return engines[match[1]].models[match[2]].name;
    },
  }),
}));

// First model weights, not the empty repository or the later CT2/ONNX conversion.
test('distil-medium.en uses the original weight month', () => {
  expect(models.find((m) => m.id === 'distil-medium.en')?.releasedAt).toBe(
    '2023-11',
  );
});

test.each(['zh', 'en'])(
  'Sherpa rows show source model months (%s)',
  async (locale) => {
    mockLocale = locale;
    window.ipc = { invoke: jest.fn(), on: jest.fn() } as any;
    await act(async () => {
      render(
        <>
          <FunasrModelSection />
          <ParakeetModelSection />
        </>,
      );
    });
    const month = (label: RegExp) =>
      screen.getByText(label).querySelector('span')?.textContent;
    expect([month(/^Parakeet TDT 0\.6B v2/), month(/^Paraformer /)]).toEqual([
      '2025-05',
      'v1.1.9 · 2023-09',
    ]);
  },
);
