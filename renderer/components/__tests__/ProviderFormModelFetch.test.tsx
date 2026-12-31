import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import axios from 'axios';
import { CONFIG_TEMPLATES, PROVIDER_TYPES } from '../../../types/provider';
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

const discover = jest.fn();
const cancel = jest.fn();
const invoke = jest.fn((channel: string, arg: unknown) =>
  channel === 'discoverProviderModels'
    ? discover(arg)
    : Promise.resolve(cancel(arg)),
);

beforeAll(() => {
  window.ResizeObserver ??= class {
    observe() {}
    disconnect() {}
    unobserve() {}
  };
  Element.prototype.scrollIntoView ??= () => {};
});

beforeEach(() => {
  discover.mockReset().mockResolvedValue({ status: 'ok', models: [] });
  Object.defineProperty(window, 'ipc', {
    configurable: true,
    value: { invoke },
  });
});
afterEach(() => Reflect.deleteProperty(window, 'ipc'));

const openai = {
  type: 'openai',
  apiUrl: 'http://a.test/v1',
  apiKey: 'fixture-key',
  modelName: 'Private/Model:MyTag',
};
const ollama = {
  type: 'ollama',
  apiUrl: 'http://a.test/api/chat',
  apiKey: '',
  modelName: 'Private/Llama:MyTag',
};

function discoveryForm(
  values: typeof openai,
  providerId = 'custom',
  flushProviderChanges?: () => Promise<boolean>,
) {
  const template =
    values.type === 'openai'
      ? CONFIG_TEMPLATES.openai
      : PROVIDER_TYPES.find((type) => type.id === 'ollama')!;
  return (
    <ProviderForm
      {...baseProps}
      values={values}
      fields={template.fields.filter((f) =>
        ['apiUrl', 'apiKey', 'modelName'].includes(f.key),
      )}
      providerId={providerId}
      flushProviderChanges={flushProviderChanges}
    />
  );
}

const modelInput = () => screen.getByRole('textbox', { name: /^modelName/ });
const refresh = () =>
  screen.getByRole('button', { name: 'refreshModelDiscovery' });

for (const values of [openai, { ...openai, apiKey: '' }, ollama]) {
  test(`discovers ${values.type} on open (key set: ${!!values.apiKey}) and refreshes without resetting manual input`, async () => {
    discover.mockResolvedValue({ status: 'ok', models: ['Vendor/Model:Q4'] });
    const flush = jest.fn().mockResolvedValue(true);
    render(discoveryForm(values, 'custom', flush));
    expect(screen.getByRole('status')).toHaveTextContent(
      'modelDiscoveryLoading',
    );
    await screen.findByText('modelDiscoveryManual');
    expect(discover).toHaveBeenCalledWith({
      providerId: 'custom',
      type: values.type,
      apiUrl: values.apiUrl,
      apiKey: values.apiKey,
      refresh: false,
      requestId: expect.any(Number),
    });
    expect(modelInput()).toHaveValue(values.modelName);
    expect(baseProps.onChange).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(refresh()));
    expect(flush).toHaveBeenCalledTimes(1);
    expect(discover).toHaveBeenLastCalledWith(
      expect.objectContaining({ refresh: true }),
    );
    fireEvent.click(
      screen.getByRole('combobox', { name: 'modelDiscoveryChoose' }),
    );
    fireEvent.click(screen.getByRole('option', { name: 'Vendor/Model:Q4' }));
    expect(baseProps.onChange).toHaveBeenCalledWith(
      'modelName',
      'Vendor/Model:Q4',
    );
  });
}

test.each([
  '',
  'localhost:8080/v1',
  'file:///v1',
  'http://key@localhost/v1',
  'http://localhost/v1?secret=x',
])(
  'does not attempt discovery for an unconfigured or invalid URL (%s)',
  (apiUrl) => {
    render(discoveryForm({ ...openai, apiUrl }));
    expect(refresh()).toBeDisabled();
    expect(discover).not.toHaveBeenCalled();
    fireEvent.change(modelInput(), { target: { value: 'Other/Model:Q5' } });
    expect(baseProps.onChange).toHaveBeenCalledWith(
      'modelName',
      'Other/Model:Q5',
    );
  },
);

test.each(['success', 'failure'])(
  'Ollama cancels a changed endpoint and ignores late %s',
  async (outcome) => {
    const first = deferred<unknown>();
    discover
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ status: 'ok', models: ['New:4B'] });
    const view = render(discoveryForm(ollama));
    const requestId = discover.mock.calls[0][0].requestId;
    view.rerender(
      discoveryForm({ ...ollama, apiUrl: 'http://b.test/api/chat' }),
    );
    expect(cancel).toHaveBeenCalledWith(requestId);
    expect(discover).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent(
      'modelDiscoveryConfirm',
    );
    await act(async () => fireEvent.click(refresh()));
    await act(async () => {
      if (outcome === 'success')
        first.resolve({ status: 'ok', models: ['Old:7B'] });
      else first.reject(new Error('offline'));
    });
    fireEvent.click(
      screen.getByRole('combobox', { name: 'modelDiscoveryChoose' }),
    );
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(screen.getByRole('option', { name: 'New:4B' })).toBeInTheDocument();
    expect(modelInput()).toHaveValue(ollama.modelName);
  },
);

test('custom endpoint edits do not send the old key automatically; a refresh only acts on its saved snapshot', async () => {
  const pendingSave = deferred<boolean>();
  const flush = jest.fn().mockReturnValue(pendingSave.promise);
  const view = render(discoveryForm(openai, 'custom', flush));
  await screen.findByText('modelDiscoveryEmpty');
  view.rerender(
    discoveryForm({ ...openai, apiUrl: 'http://b.test' }, 'custom', flush),
  );
  view.rerender(
    discoveryForm({ ...openai, apiUrl: 'http://b.test/v1' }, 'custom', flush),
  );
  expect(discover).toHaveBeenCalledTimes(1);
  fireEvent.click(refresh());
  view.rerender(
    discoveryForm(
      { ...openai, apiUrl: 'http://b.test/v1', apiKey: 'new-key' },
      'custom',
      flush,
    ),
  );
  await act(async () => pendingSave.resolve(true));
  expect(discover).toHaveBeenCalledTimes(1);
  await act(async () => fireEvent.click(refresh()));
  expect(discover).toHaveBeenLastCalledWith(
    expect.objectContaining({
      apiUrl: 'http://b.test/v1',
      apiKey: 'new-key',
      refresh: true,
    }),
  );
});

test('cancels on credential edits, instance switches, and unmount', async () => {
  const requests = [
    deferred<unknown>(),
    deferred<unknown>(),
    deferred<unknown>(),
  ];
  for (const request of requests) discover.mockReturnValueOnce(request.promise);
  const view = render(discoveryForm(openai));
  view.rerender(discoveryForm({ ...openai, apiKey: 'different' }));
  expect(cancel).toHaveBeenCalledWith(discover.mock.calls[0][0].requestId);
  fireEvent.click(refresh());
  view.rerender(discoveryForm(openai, 'another-instance'));
  expect(cancel).toHaveBeenCalledWith(discover.mock.calls[1][0].requestId);
  await act(async () => requests[0].resolve({ status: 'ok', models: ['old'] }));
  await act(async () => requests[1].resolve({ status: 'ok', models: ['old'] }));
  expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  view.unmount();
  expect(cancel).toHaveBeenCalledWith(discover.mock.calls[2][0].requestId);
});

test.each([
  [openai, 'ok', 'modelDiscoveryEmpty'],
  [openai, 'error', 'modelDiscoveryFailed'],
  [ollama, 'error', 'modelDiscoveryFailed'],
] as const)(
  'keeps manual input on an empty or failed result ($status)',
  async (values, status, message) => {
    discover.mockResolvedValueOnce({ status, models: [] });
    render(discoveryForm(values));
    await screen.findByText(message);
    expect(modelInput()).toHaveValue(values.modelName);
    expect(baseProps.onChange).not.toHaveBeenCalled();
    if (values.type === 'ollama') {
      fireEvent.click(
        screen.getByRole('combobox', { name: 'modelDiscoveryFallback' }),
      );
      expect(
        screen.getAllByRole('option').map((option) => option.textContent),
      ).toEqual(['llama2', 'mistral', 'gemma']);
    }
    fireEvent.change(modelInput(), { target: { value: 'other/Model:Latest' } });
    expect(baseProps.onChange).toHaveBeenCalledWith(
      'modelName',
      'other/Model:Latest',
    );
  },
);
