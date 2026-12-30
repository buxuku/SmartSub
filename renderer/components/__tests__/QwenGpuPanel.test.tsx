import React from 'react';
import { render, screen } from '@testing-library/react';
import QwenGpuPanel from '../resources/engines/panels/QwenGpuPanel';

jest.mock('next-i18next', () => {
  const i18next = jest.requireActual('i18next');
  const zh = i18next.createInstance();
  zh.init({
    lng: 'zh',
    ns: ['resources', 'common'],
    defaultNS: 'resources',
    resources: {
      zh: {
        resources: jest.requireActual('../../public/locales/zh/resources.json'),
        common: jest.requireActual('../../public/locales/zh/common.json'),
      },
    },
    initImmediate: false,
    interpolation: { escapeValue: false },
  });
  return {
    useTranslation: (ns: string = 'resources') => ({
      t: zh.getFixedT('zh', ns),
    }),
  };
});

describe('QwenGpuPanel platform gate, cost hints, and CPU warning', () => {
  const baseProps = {
    runtimeInstalled: false,
    isInstalling: false,
    installProgress: null,
    taskBusy: false,
    device: 'cuda' as const,
    dtype: 'bfloat16' as const,
    onInstall: jest.fn(),
    onCancelInstall: jest.fn(),
    onUninstall: jest.fn(),
    onDeviceChange: jest.fn(),
    onDtypeChange: jest.fn(),
  };

  test('disables install button and explains reason on unsupported platform', () => {
    render(
      <QwenGpuPanel
        {...baseProps}
        platformSupport={{ supported: false, reason: 'unsupported_platform' }}
      />,
    );

    const btn = screen.getByRole('button', {
      name: /一键安装 GPU 运行环境/,
    }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(screen.getByText(/首版仅支持 Windows x64/)).toBeTruthy();
  });

  test('shows split runtime/model cost and CUDA download warning when no NVIDIA GPU is detected', () => {
    render(
      <QwenGpuPanel
        {...baseProps}
        platformSupport={{ supported: true }}
        nvidiaSupported={false}
      />,
    );

    const btn = screen.getByRole('button', {
      name: /一键安装 GPU 运行环境/,
    }) as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    expect(screen.getAllByText(/~2\.9 GiB/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/~9\.0 GiB/)).toBeTruthy();
    expect(screen.getByText(/仍会下载包含 CUDA 的 PyTorch/)).toBeTruthy();
  });
});
