/**
 * @jest-environment node
 */
import { translateWithOpenAI } from '../openai';
import {
  isConfigurationError,
  isFallbackEligibleError,
} from '../../translate/utils/error';

describe('translateWithOpenAI without a model name', () => {
  it.each([undefined, '', '  '])(
    'rejects %p before sending a request',
    async (modelName) => {
      const beforeRequest = jest.fn();

      const error = await translateWithOpenAI(
        'hello',
        { apiKey: 'sk-test', apiUrl: 'http://127.0.0.1:1/v1', modelName },
        'en',
        'zh',
        { beforeRequest },
      ).then(
        () => undefined,
        (reason: Error) => reason,
      );

      expect(error?.message).toContain('model name is required');
      expect(beforeRequest).not.toHaveBeenCalled();
      // 配置错误：不整批重试，也不切换到备用实例
      expect(isConfigurationError(error!)).toBe(true);
      expect(isFallbackEligibleError(error)).toBe(false);
    },
  );
});
