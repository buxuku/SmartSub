import React from 'react';
import { useTranslation } from 'next-i18next';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import {
  Download,
  Trash2,
  SlidersHorizontal,
  ChevronDown,
  Info,
  Zap,
  X,
} from 'lucide-react';
import type {
  EngineStatus,
  QwenGpuDevice,
  QwenGpuDtype,
  QwenGpuRuntimeInstallProgress,
} from '../../../../../types/engine';

interface QwenGpuPanelProps {
  status?: EngineStatus;
  runtimeInstalled: boolean;
  isInstalling: boolean;
  installProgress: QwenGpuRuntimeInstallProgress | null;
  taskBusy: boolean;
  device: QwenGpuDevice;
  dtype: QwenGpuDtype;
  gpuName?: string;
  cudaAvailable?: boolean;
  onInstall: () => void;
  onCancelInstall: () => void;
  onUninstall: () => void;
  onDeviceChange: (device: QwenGpuDevice) => void;
  onDtypeChange: (dtype: QwenGpuDtype) => void;
}

const QwenGpuPanel: React.FC<QwenGpuPanelProps> = ({
  status,
  runtimeInstalled,
  isInstalling,
  installProgress,
  taskBusy,
  device,
  dtype,
  gpuName,
  cudaAvailable,
  onInstall,
  onCancelInstall,
  onUninstall,
  onDeviceChange,
  onDtypeChange,
}) => {
  const { t } = useTranslation('resources');
  const { t: commonT } = useTranslation('common');

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        {t('engines.qwenGpu.desc')}
      </p>

      {isInstalling && installProgress && (
        <div className="space-y-2 rounded-lg bg-muted p-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-medium">
              {t(`engines.qwenGpu.runtimeStages.${installProgress.status}`)}
            </p>
            <span className="text-xs tabular-nums text-muted-foreground">
              {Math.round(installProgress.progress)}%
            </span>
          </div>
          <Progress value={installProgress.progress} />
          {installProgress.message && (
            <p className="truncate font-mono text-xs text-muted-foreground">
              {installProgress.message}
            </p>
          )}
        </div>
      )}

      {!isInstalling && installProgress?.status === 'error' && installProgress.error && (
        <p className="text-sm text-destructive">{installProgress.error}</p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {isInstalling ? (
          <Button
            size="sm"
            variant="outline"
            className="gap-1.5"
            onClick={onCancelInstall}
          >
            <X className="h-3.5 w-3.5" />
            {commonT('cancel')}
          </Button>
        ) : !runtimeInstalled ? (
          <Button
            size="sm"
            className="gap-1.5"
            disabled={taskBusy}
            onClick={onInstall}
          >
            <Download className="h-3.5 w-3.5" />
            {t('engines.qwenGpu.installRuntime')}
          </Button>
        ) : (
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
                <Zap className="h-3.5 w-3.5 text-success" />
                {t('engines.qwenGpu.installedVersion', {
                  version: status?.version || '1.0.0',
                })}
              </span>
              {cudaAvailable ? (
                <Badge
                  variant="outline"
                  className="border-success/40 text-success"
                >
                  {gpuName ? `CUDA · ${gpuName}` : 'CUDA Ready'}
                </Badge>
              ) : (
                <Badge variant="secondary">CPU</Badge>
              )}
            </div>
            <Button
              size="sm"
              variant="ghost"
              className="gap-1.5 text-muted-foreground hover:text-destructive"
              disabled={taskBusy}
              onClick={onUninstall}
            >
              <Trash2 className="h-3.5 w-3.5" />
              {t('engines.qwenGpu.uninstall')}
            </Button>
          </div>
        )}
      </div>

      {runtimeInstalled && (
        <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          {t('engines.qwenGpu.serialNote')}
        </p>
      )}

      {runtimeInstalled && (
        <Collapsible className="rounded-lg bg-card">
          <CollapsibleTrigger className="group flex w-full items-center justify-between gap-2 px-3 py-2 text-left">
            <span className="flex items-center gap-1.5 text-sm font-medium text-muted-foreground">
              <SlidersHorizontal className="h-3.5 w-3.5" />
              {t('engines.qwenGpu.advanced')}
            </span>
            <span className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="hidden sm:inline">
                {t('engines.qwenGpu.device')}:{' '}
                {t(`engines.qwenGpu.deviceOptions.${device}`)} ·{' '}
                {t('engines.qwenGpu.dtype')}:{' '}
                {dtype === 'auto'
                  ? t('engines.qwenGpu.dtypeOptions.auto')
                  : dtype}
              </span>
              <ChevronDown className="h-4 w-4 transition-transform group-data-[state=open]:rotate-180" />
            </span>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="grid gap-4 border-t p-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="qwen-gpu-device" className="text-sm font-medium">
                  {t('engines.qwenGpu.device')}
                </label>
                <Select
                  value={device}
                  onValueChange={(v) => onDeviceChange(v as QwenGpuDevice)}
                >
                  <SelectTrigger id="qwen-gpu-device">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(['cuda', 'auto', 'cpu'] as const).map((opt) => (
                      <SelectItem key={opt} value={opt}>
                        {t(`engines.qwenGpu.deviceOptions.${opt}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  {t('engines.qwenGpu.deviceHint')}
                </p>
              </div>
              <div className="space-y-1.5">
                <label htmlFor="qwen-gpu-dtype" className="text-sm font-medium">
                  {t('engines.qwenGpu.dtype')}
                </label>
                <Select
                  value={dtype}
                  onValueChange={(v) => onDtypeChange(v as QwenGpuDtype)}
                >
                  <SelectTrigger id="qwen-gpu-dtype">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(['auto', 'bfloat16', 'float16', 'float32'] as const).map(
                      (opt) => (
                        <SelectItem key={opt} value={opt}>
                          {t(`engines.qwenGpu.dtypeOptions.${opt}`)}
                        </SelectItem>
                      ),
                    )}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  {t('engines.qwenGpu.dtypeHint')}
                </p>
              </div>
            </div>
          </CollapsibleContent>
        </Collapsible>
      )}
    </div>
  );
};

export default QwenGpuPanel;
