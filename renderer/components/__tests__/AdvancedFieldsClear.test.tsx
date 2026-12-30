import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useForm } from 'react-hook-form';
import { Form } from '@/components/ui/form';
import QwenGpuAdvancedFields from '../tasks/settings/QwenGpuAdvancedFields';

jest.mock('next-i18next', () => {
  const i18next = jest.requireActual('i18next');
  const zh = i18next.createInstance();
  zh.init({
    lng: 'zh',
    ns: ['tasks'],
    defaultNS: 'tasks',
    resources: {
      zh: {
        tasks: jest.requireActual('../../public/locales/zh/tasks.json'),
      },
    },
    initImmediate: false,
    interpolation: { escapeValue: false },
  });
  return {
    useTranslation: (ns: string = 'tasks') => ({
      t: zh.getFixedT('zh', ns),
    }),
  };
});

describe('QwenGpuAdvancedFields parameter behavior', () => {
  test('preserves cleared empty value and reset state on blur', async () => {
    let exposedForm: any;
    const Host = () => {
      const form = useForm({
        defaultValues: {
          model: 'qwen3-asr-1.7b-aligned',
          qwenGpuTemperature: 1 as number | undefined,
          qwenGpuBatchSize: 8 as number | undefined,
        },
      });
      exposedForm = form;
      return (
        <Form {...form}>
          <QwenGpuAdvancedFields form={form} model="qwen3-asr-1.7b-aligned" />
        </Form>
      );
    };

    await act(async () => {
      render(<Host />);
    });
    await act(async () => {
      fireEvent.click(screen.getByText('高级解码参数'));
    });

    const tempInput = screen.getByLabelText(/采样温度/) as HTMLInputElement;
    const batchInput = screen.getByLabelText(/推理批大小/) as HTMLInputElement;
    expect(tempInput.value).toBe('1');
    expect(batchInput.value).toBe('8');

    await act(async () => {
      fireEvent.focus(tempInput);
      fireEvent.change(tempInput, { target: { value: '' } });
      fireEvent.blur(tempInput);
    });
    expect(tempInput.value).toBe('');
    expect(exposedForm.getValues('qwenGpuTemperature')).toBeUndefined();

    await act(async () => {
      fireEvent.focus(batchInput);
      fireEvent.change(batchInput, { target: { value: '4' } });
      fireEvent.blur(batchInput);
    });
    expect(batchInput.value).toBe('4');
    expect(exposedForm.getValues('qwenGpuBatchSize')).toBe(4);

    await act(async () => {
      fireEvent.click(screen.getByText('全部恢复为引擎默认值'));
    });
    expect(batchInput.value).toBe('');
    expect(exposedForm.getValues('qwenGpuBatchSize')).toBeUndefined();
    expect(exposedForm.getValues('qwenGpuTemperature')).toBeUndefined();
  });

  test('hides unsupported sampling parameters (temperature / top_p) for FireRedASR2-LLM', async () => {
    const Host = () => {
      const form = useForm({
        defaultValues: {
          model: 'fireredasr2-llm',
        },
      });
      return (
        <Form {...form}>
          <QwenGpuAdvancedFields form={form} model="fireredasr2-llm" />
        </Form>
      );
    };

    await act(async () => {
      render(<Host />);
    });
    await act(async () => {
      fireEvent.click(screen.getByText('高级解码参数'));
    });

    expect(screen.queryByLabelText(/采样温度/)).toBeNull();
    expect(screen.queryByLabelText(/核采样|Top-p/i)).toBeNull();
    expect(screen.getByLabelText(/重复惩罚/)).toBeTruthy();
    expect(screen.getByLabelText(/单段最大生成 Token/)).toBeTruthy();
    expect(screen.getByLabelText(/推理批大小/)).toBeTruthy();
  });
});
