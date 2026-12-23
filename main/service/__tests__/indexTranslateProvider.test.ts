/**
 * @jest-environment node
 */
import {
  PROVIDER_TYPES,
  isProviderConfigured,
} from '../../../types/provider';

describe('Index-Translate provider', () => {
  const template = PROVIDER_TYPES.find(
    (type) => type.id === 'indexTranslate',
  );

  it('is registered as a local AI translation provider', () => {
    expect(template).toBeDefined();
    expect(template?.isBuiltin).toBe(true);
    expect(template?.isAi).toBe(true);
    expect(template?.group).toBe('ai');
  });

  it('points at the llama.cpp OpenAI-compatible endpoint by default', () => {
    expect(
      template?.fields.find((field) => field.key === 'apiUrl')
        ?.defaultValue,
    ).toBe('http://127.0.0.1:8081/v1');
    expect(
      template?.fields.find((field) => field.key === 'apiKey')
        ?.defaultValue,
    ).toBe('not-needed');
  });

  it('stays unconfigured until the user picks a model', () => {
    const base = {
      id: 'indexTranslate',
      name: 'Index-Translate',
      type: 'indexTranslate',
      isAi: true,
      apiUrl: 'http://127.0.0.1:8081/v1',
      apiKey: 'not-needed',
    };
    expect(isProviderConfigured(base)).toBe(false);
    expect(
      isProviderConfigured({ ...base, modelName: 'Index-Translate-9B' }),
    ).toBe(true);
  });
});
