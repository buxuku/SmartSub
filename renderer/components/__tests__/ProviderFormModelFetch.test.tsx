import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import axios from 'axios';
import { PROVIDER_TYPES } from '../../../types/provider';
import { ProviderForm } from '../ProviderForm';

jest.mock('axios');
jest.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) =>
      options?.defaultValue ?? key,
  }),
}));

// Keep the real model selector, but skip Radix positioning in jsdom.
jest.mock('@/components/ui/popover', () => {
  const React = require('react');
  const Context = React.createContext({});
  return {
    Popover: ({ open, onOpenChange, children }: any) => (
      <Context.Provider value={{ open, onOpenChange }}>
        {children}
      </Context.Provider>
    ),
    PopoverTrigger: ({ children }: any) => {
      const { open, onOpenChange } = React.useContext(Context);
      return React.cloneElement(children, {
        onClick: () => onOpenChange(!open),
      });
    },
    PopoverContent: ({ children }: any) =>
      React.useContext(Context).open ? <div>{children}</div> : null,
  };
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const fields = PROVIDER_TYPES.find(
  (type) => type.id === 'indexTranslate',
)!.fields.filter((field) =>
  ['apiUrl', 'apiKey', 'modelName'].includes(field.key),
);
const staticModels = fields.find((field) => field.key === 'modelName')!.options;

const baseProps = {
  fields,
  onChange: jest.fn(),
  showPassword: {},
  onTogglePassword: jest.fn(),
  providerId: 'index-test',
};

const valuesA = {
  type: 'indexTranslate',
  apiUrl: 'http://a.test/v1',
  apiKey: 'not-needed',
  modelName: '',
};

afterEach(() => jest.restoreAllMocks());

test('a stale endpoint response cannot overwrite the current provider model list', async () => {
  const firstRequest = deferred<any>();
  const secondRequest = deferred<any>();
  (axios.get as jest.Mock).mockImplementation((url: string) =>
    url.startsWith('http://a.test')
      ? firstRequest.promise
      : secondRequest.promise,
  );
  jest.spyOn(console, 'error').mockImplementation(() => undefined);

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

describe.each([
  ['clearing the URL', { apiUrl: '' }, baseProps.providerId],
  ['clearing the key', { apiKey: '' }, baseProps.providerId],
  ['entering only whitespace', { apiKey: '  ' }, baseProps.providerId],
  ['switching to an unconfigured clone', { apiKey: '' }, 'clone'],
  [
    'switching to a keyless endpoint',
    { apiUrl: 'http://b.test/v1', apiKey: '' },
    'clone',
  ],
] as const)('%s', (_, change, providerId) => {
  test.each(['before', 'after'])(
    'uses static options when A responds %s the change',
    async (timing) => {
      const request = deferred<any>();
      (axios.get as jest.Mock).mockReturnValueOnce(request.promise);
      const view = render(<ProviderForm {...baseProps} values={valuesA} />);
      const respond = () =>
        act(async () => {
          request.resolve({ data: { data: [{ id: 'A-only-model' }] } });
        });

      if (timing === 'before') await respond();
      view.rerender(
        <ProviderForm
          {...baseProps}
          providerId={providerId}
          values={{ ...valuesA, ...change }}
        />,
      );
      if (timing === 'after') await respond();

      expect(axios.get).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole('combobox'));
      expect(
        screen.getAllByRole('option').map((option) => option.textContent),
      ).toEqual(staticModels);
    },
  );
});

test('a valid clone at the same URL ignores a late response from the original instance', async () => {
  const first = deferred<any>();
  const second = deferred<any>();
  (axios.get as jest.Mock)
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  const view = render(<ProviderForm {...baseProps} values={valuesA} />);
  view.rerender(
    <ProviderForm {...baseProps} providerId="clone" values={valuesA} />,
  );
  await act(async () => {
    second.resolve({ data: { data: [{ id: 'clone-model' }] } });
    first.resolve({ data: { data: [{ id: 'A-only-model' }] } });
  });
  fireEvent.click(screen.getByRole('combobox'));
  expect(screen.getByRole('option')).toHaveTextContent('clone-model');
});

test('re-entering a key keeps stale models invalid until a new request on blur', async () => {
  const first = deferred<any>();
  (axios.get as jest.Mock)
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce({ data: { data: [{ id: 'new-model' }] } });
  const view = render(<ProviderForm {...baseProps} values={valuesA} />);
  view.rerender(
    <ProviderForm {...baseProps} values={{ ...valuesA, apiKey: '' }} />,
  );
  await act(async () => {
    first.resolve({ data: { data: [{ id: 'A-only-model' }] } });
  });
  view.rerender(
    <ProviderForm {...baseProps} values={{ ...valuesA, apiKey: 'new-key' }} />,
  );
  expect(axios.get).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('combobox'));
  expect(
    screen.getAllByRole('option').map((option) => option.textContent),
  ).toEqual(staticModels);
  await act(async () => {
    fireEvent.blur(screen.getByDisplayValue('new-key'));
  });
  expect(axios.get).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('combobox'));
  expect(screen.getByRole('option')).toHaveTextContent('new-model');
});

test('Ollama still loads models without an API key', async () => {
  (axios.get as jest.Mock).mockResolvedValueOnce({
    data: { models: [{ name: 'llama' }] },
  });
  await act(async () => {
    render(
      <ProviderForm
        {...baseProps}
        values={{ type: 'ollama', apiUrl: 'http://local.test' }}
      />,
    );
  });
  expect(axios.get).toHaveBeenCalledWith('http://local.test/api/tags');
  fireEvent.click(screen.getByRole('combobox'));
  expect(screen.getByRole('option')).toHaveTextContent('llama');
});
