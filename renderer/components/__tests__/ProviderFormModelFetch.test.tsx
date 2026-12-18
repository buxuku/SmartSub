import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import axios from 'axios';
import { ProviderForm } from '../ProviderForm';

jest.mock('axios');
jest.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) =>
      options?.defaultValue ?? key,
  }),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const fields = [
  {
    key: 'apiUrl',
    label: 'Base url',
    type: 'url',
    required: true,
    defaultValue: 'http://a.test/v1',
    placeholder: 'http://127.0.0.1:8081/v1',
  },
  {
    key: 'apiKey',
    label: 'API Key',
    type: 'password',
    required: true,
    defaultValue: 'not-needed',
    placeholder: 'not-needed',
  },
  {
    key: 'modelName',
    label: 'modelName',
    type: 'select',
    required: true,
    placeholder: 'selectModel',
    options: [
      'Index-Translate-9B',
      'Index-Translate-2B',
      'Index-Translate-35B-A3B',
    ],
  },
] as any[];

const baseProps = {
  fields,
  onChange: jest.fn(),
  showPassword: {},
  onTogglePassword: jest.fn(),
  providerId: 'index-test',
};

test('a stale endpoint response cannot overwrite the current provider model list', async () => {
  const firstRequest = deferred<any>();
  const secondRequest = deferred<any>();
  (axios.get as jest.Mock).mockImplementation((url: string) =>
    url.startsWith('http://a.test')
      ? firstRequest.promise
      : secondRequest.promise,
  );
  jest.spyOn(console, 'error').mockImplementation(() => undefined);

  const valuesA = {
    type: 'indexTranslate',
    apiUrl: 'http://a.test/v1',
    apiKey: 'not-needed',
    modelName: '',
  };
  const valuesB = { ...valuesA, apiUrl: 'http://b.test/v1' };

  const view = render(<ProviderForm {...baseProps} values={valuesA} />);
  view.rerender(<ProviderForm {...baseProps} values={valuesB} />);

  // 第二个端点先失败，展示静态回退模型；第一个端点的旧响应后到。
  await act(async () => {
    secondRequest.reject(new Error('offline'));
    await Promise.resolve();
  });
  await act(async () => {
    firstRequest.resolve({ data: { data: [{ id: 'A-only-model' }] } });
    await Promise.resolve();
  });

  fireEvent.click(screen.getByRole('combobox'));

  await waitFor(() =>
    expect(
      screen.getByRole('option', { name: 'Index-Translate-9B' }),
    ).toBeInTheDocument(),
  );
  expect(
    screen.queryByRole('option', { name: 'A-only-model' }),
  ).not.toBeInTheDocument();
});
