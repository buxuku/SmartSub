import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'next-i18next';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Plus, RefreshCw, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from 'lib/utils';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import FasterWhisperPanel from '@/components/resources/engines/panels/FasterWhisperPanel';
import QwenGpuPanel from '@/components/resources/engines/panels/QwenGpuPanel';
import SherpaEngineGroupPanel, {
  type SherpaFamilyKey,
} from '@/components/resources/engines/SherpaEngineGroupPanel';
import LocalCliPanel from '@/components/resources/engines/panels/LocalCliPanel';
import BuiltinPanel from '@/components/resources/engines/panels/BuiltinPanel';
import CloudProviderPanel from '@/components/resources/engines/panels/CloudProviderPanel';
import EngineOverviewPanel from '@/components/resources/engines/EngineOverviewPanel';
import EngineIcon from '@/components/resources/engines/EngineIcon';
import ProviderBrandIcon from '@/components/ProviderBrandIcon';
import { Panel, PanelHeader } from '@/components/ui/panel';
import { LayoutGrid, Star } from 'lucide-react';
import {
  buildHardwareProfile,
  recommendLocalEngine,
} from 'lib/hardwareRecommendation';
import ModelLibrarySection from '@/components/resources/ModelLibrarySection';
import { type DownloadSourceConfig } from '@/components/resources/engines/DownloadSourcePopover';
import { resolveModelDownloadUrl } from 'lib/resolveModelDownloadUrl';
import { useSherpaRuntime } from '@/components/resources/engines/useSherpaRuntime';
import useLocalStorageState from 'hooks/useLocalStorageState';
import useAsrProviders from 'hooks/useAsrProviders';
import useEngineSettings from '../../hooks/useEngineSettings';
import useEngineOperation from '../../hooks/useEngineOperation';
import SettingsPersistenceStatus from '../settings/SettingsPersistenceStatus';
import { useNavigationGuard } from '../../context/NavigationGuardContext';
import ProviderPersistenceStatus from './ProviderPersistenceStatus';
import {
  LOCAL_ENGINE_VIEWS,
  isEngineViewId,
  type EngineView,
  type LocalEngineView,
} from 'lib/engineViews';
import {
  readPersistedDownloadSource,
  persistDownloadSource,
} from '@/components/settings/gpu/gpuDownloadUtils';
import type { DownloadSource, GpuEnvironment } from '../../../types/addon';
import type {
  EngineStatus,
  PyEngineDownloadProgress,
  PyEngineUpdateInfo,
  QwenGpuDevice,
  QwenGpuDtype,
  QwenGpuModelDownloadProgress,
  QwenGpuRuntimeInstallProgress,
  QwenGpuStatus,
  TranscriptionEngine,
} from '../../../types/engine';
import {
  ASR_OPENAI_COMPATIBLE,
  buildCloudViews,
  cloudCustomViewId,
  cloudViewTypeId,
  resolveLegacyCloudView,
} from '../../../types/asrProvider';
import { ISystemInfo } from '../../../types/types';

type EngineStatuses = Partial<Record<TranscriptionEngine, EngineStatus>>;
type StatusTone = 'ready' | 'pending' | 'downloading' | 'error';

/** sherpa 展示组覆盖的真实引擎 id（顺序即组内分区顺序）。 */
const SHERPA_FAMILIES: SherpaFamilyKey[] = [
  'funasr',
  'qwen',
  'fireRedAsr',
  'parakeet',
];

function isQueueBusy(status: string | undefined): boolean {
  return status === 'running' || status === 'paused' || status === 'cancelling';
}

function StatusDot({ tone, label }: { tone: StatusTone; label?: string }) {
  return (
    <span
      role="img"
      aria-label={label}
      className={cn(
        'h-2 w-2 shrink-0 rounded-full',
        tone === 'ready' && 'bg-success',
        tone === 'error' && 'bg-destructive',
        tone === 'downloading' && 'bg-primary animate-pulse',
        tone === 'pending' && 'bg-muted-foreground/40',
      )}
    />
  );
}

/**
 * 统一「引擎与模型」主从双栏视图：左栏分「本地引擎」「云端听写」两组
 * （本地 = 引擎列表；云 = 每个服务商类型一个平级入口，数据驱动自
 * ASR_PROVIDER_TYPES），右栏 = 选中视图的运行时管理 / 服务商配置面板。
 * 选中态为本地 state，不写全局；不提供"设为当前/启用"。
 */
const EngineModelTab: React.FC = () => {
  const { t } = useTranslation('resources');
  const { t: commonT } = useTranslation('common');

  // 记住上次选中的视图；首次进入默认「总览」（三个配置页统一落地动线）。
  // 校验宽进（接受 cloud:* 与历史遗留 'cloud'），实例加载后统一收敛（见下方 effect）。
  const [selectedView, setSelectedView] = useLocalStorageState<EngineView>(
    'engineModelSelectedView',
    'overview',
    isEngineViewId,
  );

  // FunASR 与 Qwen 共用的 sherpa-onnx 运行库状态（上提到此常驻组件，切换引擎不丢进度）。
  const sherpa = useSherpaRuntime();

  // 引擎运行时状态
  const [engineStatuses, setEngineStatuses] = useState<EngineStatuses>({});
  const [platform, setPlatform] = useState('');
  // 运行时变体：cpu=默认包（所有平台），cuda=Full GPU 包（仅 Win/Linux，捆绑 cuBLAS/cuDNN）。
  // 下载前的选择记忆在本地；已安装变体以引擎状态(manifest)为准。
  const [selectedVariant, setSelectedVariant] = useLocalStorageState<
    'cpu' | 'cuda'
  >('fasterWhisperVariant', 'cpu', (v) => v === 'cpu' || v === 'cuda');
  // 是否检测到可用的 NVIDIA(CUDA) 显卡（用于 GPU 选项的「推荐」标记/提示）。
  const [nvidiaSupported, setNvidiaSupported] = useState(false);
  const [gpuEnv, setGpuEnv] = useState<GpuEnvironment | null>(null);
  const [gpuEnvLoaded, setGpuEnvLoaded] = useState(false);
  const [downloadProgress, setDownloadProgress] =
    useState<PyEngineDownloadProgress | null>(null);
  const [showUninstallConfirm, setShowUninstallConfirm] = useState(false);
  const [qwenGpuStatus, setQwenGpuStatus] = useState<QwenGpuStatus | null>(
    null,
  );
  const [qwenGpuRuntimeProgress, setQwenGpuRuntimeProgress] =
    useState<QwenGpuRuntimeInstallProgress | null>(null);
  const [showQwenGpuUninstallConfirm, setShowQwenGpuUninstallConfirm] =
    useState(false);
  const [taskBusy, setTaskBusy] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const statusEpoch = useRef(0);
  const modelEpoch = useRef(0);
  const [statusError, setStatusError] = useState('');
  const [modelError, setModelError] = useState('');
  const [statusLoaded, setStatusLoaded] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<PyEngineUpdateInfo | null>(null);
  const engineOperation = useEngineOperation();
  const [isImporting, setIsImporting] = useState(false);
  // 运行库（sherpa-onnx）随包内置，不再做安装检测；各族状态只看「是否已下载模型」。
  const [funasrModelsReady, setFunasrModelsReady] = useState(false);
  const [qwenModelsReady, setQwenModelsReady] = useState(false);
  const [fireRedModelsReady, setFireRedModelsReady] = useState(false);
  const [parakeetModelsReady, setParakeetModelsReady] = useState(false);
  // 云端听写实例的单一事实源：左栏状态点/计数与右栏面板共用（见 useAsrProviders）。
  const asr = useAsrProviders();
  // 「添加自定义」对话框（云组末尾入口）：命名 + 可选 Base URL，新建 OpenAI 兼容实例。
  const [addCustomOpen, setAddCustomOpen] = useState(false);
  const [customName, setCustomName] = useState('');
  const [customApiUrl, setCustomApiUrl] = useState('');
  useNavigationGuard('asr-provider-create', {
    isDirty: Boolean(customName || customApiUrl),
    onDiscard: () => {
      setCustomName('');
      setCustomApiUrl('');
    },
  });
  const [binarySource, setBinarySource] = useState<DownloadSource>(() =>
    typeof window === 'undefined' ? 'github' : readPersistedDownloadSource(),
  );

  // 模型清单数据（供右栏 ModelLibrarySection 与左栏 builtin 就绪点）
  const [systemInfo, setSystemInfo] = useState<ISystemInfo>({
    modelsInstalled: [],
    downloadingModels: [],
    modelsPath: '',
  });
  const [systemInfoLoaded, setSystemInfoLoaded] = useState(false);
  const [globalDownloading, setGlobalDownloading] = useState(false);
  const engineSettings = useEngineSettings(() => {
    void refresh();
  });
  const {
    fasterWhisperDevice: device,
    fasterWhisperComputeType: computeType,
    qwenGpuDevice,
    qwenGpuDtype,
    whisperCommand,
    useLocalWhisper: localCliEnabled,
  } = engineSettings.values;

  const updateSystemInfo = useCallback(async () => {
    const token = ++modelEpoch.current;
    try {
      const res = await window?.ipc?.invoke('getSystemInfo', null);
      if (token !== modelEpoch.current) return;
      if (
        !res ||
        !Array.isArray(res.modelsInstalled) ||
        !Array.isArray(res.downloadingModels)
      )
        throw new Error('INVALID_MODEL_STATUS');
      setSystemInfo(res);
      setModelError('');
      setSystemInfoLoaded(true);
    } catch (error) {
      if (token === modelEpoch.current) {
        setModelError(error instanceof Error ? error.message : String(error));
        setSystemInfoLoaded(false);
      }
    }
  }, []);

  const refresh = useCallback(async () => {
    const token = ++statusEpoch.current;
    // GPU 环境探测（首次含 nvidia-smi）较慢，独立异步加载、不进首屏 Promise.all，
    // 避免拖慢引擎/模型状态渲染；platform 就绪后再补设（仅用于平台相关展示）。
    void Promise.resolve(window?.ipc?.invoke('get-gpu-environment'))
      .then((env) => {
        if (token !== statusEpoch.current) return;
        if (env?.platform) setPlatform(env.platform);
        setNvidiaSupported(!!env?.nvidia?.gpuSupport?.supported);
        setGpuEnv(env ?? null);
        setGpuEnvLoaded(true);
      })
      .catch(() => {
        if (token === statusEpoch.current) setGpuEnvLoaded(true);
      });
    try {
      const [statuses, progress, taskStatus, fr, qr, frr, pr, qgr] =
        await Promise.all([
          window?.ipc?.invoke('get-engine-status'),
          window?.ipc?.invoke('get-py-engine-download-progress'),
          window?.ipc?.invoke('getTaskStatus'),
          window.ipc.invoke('getFunasrModelStatus'),
          window.ipc.invoke('getQwenModelStatus'),
          window.ipc.invoke('getFireRedModelStatus'),
          window.ipc.invoke('getParakeetModelStatus'),
          window?.ipc?.invoke('qwen-gpu:get-status'),
        ]);
      if (token !== statusEpoch.current) return;
      if (
        !statuses ||
        typeof statuses !== 'object' ||
        !statuses.fasterWhisper ||
        typeof taskStatus !== 'string' ||
        [fr, qr, frr, pr].some((result) => result?.success !== true)
      )
        throw new Error('INVALID_ENGINE_STATUS');
      setEngineStatuses(statuses);
      if (progress) setDownloadProgress(progress);
      if (qgr?.success) {
        setQwenGpuStatus(qgr as QwenGpuStatus);
        if (qgr.runtimeProgress) setQwenGpuRuntimeProgress(qgr.runtimeProgress);
      }
      const busy = isQueueBusy(taskStatus);
      setTaskBusy(busy);
      setFunasrModelsReady(!!fr.ready);
      setQwenModelsReady(!!qr.ready);
      setFireRedModelsReady(!!frr.ready);
      setParakeetModelsReady(!!pr.ready);
      setStatusLoaded(true);
      setStatusError('');
    } catch (error) {
      if (token === statusEpoch.current) {
        setStatusError(error instanceof Error ? error.message : String(error));
        setStatusLoaded(false);
      }
    }
  }, []);

  useEffect(
    () =>
      window.ipc?.on?.('assistant:event', (event: any) => {
        if (
          event.type === 'changed' &&
          /^(models|engines)\./.test(event.operation)
        ) {
          void refresh();
          void updateSystemInfo();
        }
      }),
    [refresh, updateSystemInfo],
  );

  useEffect(() => {
    refresh();
    updateSystemInfo();

    const unsubProgress = window?.ipc?.on(
      'py-engine-download-progress',
      (_progress: PyEngineDownloadProgress) => {
        // 仅反映 faster-whisper 引擎包进度；sherpa 运行库已内置无下载进度。
        if (_progress.engineId && _progress.engineId !== 'faster-whisper') {
          return;
        }
        setDownloadProgress(_progress);
        if (_progress.status === 'completed') {
          // 下载完成后引擎仍需冷启动校验，期间保持「检测中」，挡住重复点击。
          setVerifying(true);
          setUpdateInfo(null);
          (async () => {
            try {
              await window?.ipc?.invoke('python-engine:ping', {
                engineId: 'faster-whisper',
              });
            } catch {
              // 校验失败交给 refresh() 反映真实状态（broken → 显示修复入口）
            } finally {
              await refresh();
              setVerifying(false);
            }
          })();
        } else if (_progress.status === 'error') {
          if (_progress.error === 'protocol_unsupported') {
            toast.error(t('engines.fasterWhisper.protocolUnsupported'));
          }
          refresh();
        }
      },
    );
    const unsubTask = window?.ipc?.on('taskStatusChange', (status: string) => {
      const busy = isQueueBusy(status);
      setTaskBusy(busy);
    });
    const unsubUpdate = window?.ipc?.on(
      'py-engine-update-available',
      (info: PyEngineUpdateInfo & { engineId?: string }) => {
        if (info.engineId && info.engineId !== 'faster-whisper') return;
        setUpdateInfo(info);
      },
    );
    const unsubDownload = window?.ipc?.on(
      'downloadProgress',
      (_model: string, progressValue: number) => {
        setGlobalDownloading(progressValue >= 0 && progressValue < 1);
        if (progressValue >= 1) void updateSystemInfo();
      },
    );
    const unsubQwenGpuRuntime = window?.ipc?.on(
      'qwen-gpu:runtime-progress',
      (next: QwenGpuRuntimeInstallProgress) => {
        setQwenGpuRuntimeProgress(next);
        if (next.status === 'completed' || next.status === 'error') {
          void refresh();
          void updateSystemInfo();
        }
      },
    );
    const unsubQwenGpuModel = window?.ipc?.on(
      'qwen-gpu:model-progress',
      (next: QwenGpuModelDownloadProgress) => {
        if (next.status === 'completed' || next.status === 'error') {
          void refresh();
          void updateSystemInfo();
        }
      },
    );
    return () => {
      statusEpoch.current++;
      modelEpoch.current++;
      unsubProgress?.();
      unsubTask?.();
      unsubUpdate?.();
      unsubDownload?.();
      unsubQwenGpuRuntime?.();
      unsubQwenGpuModel?.();
    };
  }, [refresh, updateSystemInfo, t]);

  // 模型/引擎变更后同时刷新清单与引擎状态，保证左栏就绪点即时更新
  const handleResourcesUpdate = useCallback(() => {
    void updateSystemInfo();
    void refresh();
  }, [updateSystemInfo, refresh]);

  const handleSaveWhisperCommand = async () => {
    if (await engineSettings.persistence.save())
      toast.success(t('engines.localCli.commandSaved'));
  };

  // localCli「启用」沿用 useLocalWhisper：开启后任务页「引擎 ▸ 模型」选择器才会列出本地命令行。
  const handleToggleLocalCli = (value: boolean) => {
    engineSettings.change({ useLocalWhisper: value });
  };

  // 当前已安装变体（manifest 来源）；未安装/老安装按 cpu 兜底。
  const installedVariantOf = (): 'cpu' | 'cuda' =>
    engineStatuses.fasterWhisper?.variant === 'cuda' ? 'cuda' : 'cpu';
  const isGpuVariantPlatform = () =>
    platform === 'win32' || platform === 'linux';

  /**
   * 统一的运行时下载入口。coupleDevice=true（仅在「选择/切换变体」时）联动计算设备：
   * GPU 包→auto；CPU 包→cpu（CPU 包无 CUDA 运行库，置 cpu 可规避 cublas 加载报错）。
   */
  const startEngineDownload = (
    variant: 'cpu' | 'cuda',
    coupleDevice = false,
  ) => {
    return engineOperation.run(
      async () => {
        const result = await window.ipc.invoke('start-py-engine-download', {
          source: binarySource,
          variant,
        });
        if (result?.success !== true)
          throw new Error(
            result?.error === 'engine_busy'
              ? t('engines.fasterWhisper.engineBusy')
              : result?.error === 'operation_in_progress'
                ? t('engines.fasterWhisper.operationInProgress')
                : result?.error || 'ENGINE_DOWNLOAD_FAILED',
          );
        return result;
      },
      () => {
        if (coupleDevice)
          engineSettings.change({
            fasterWhisperDevice: variant === 'cuda' ? 'auto' : 'cpu',
          });
      },
    );
  };

  const handleStartDownload = () =>
    startEngineDownload(isGpuVariantPlatform() ? selectedVariant : 'cpu', true);

  // 修复/升级沿用已安装变体；切换变体则显式下载目标变体并联动设备。
  const handleRepair = () => startEngineDownload(installedVariantOf());

  const handleSwitchVariant = (target: 'cpu' | 'cuda') => {
    setSelectedVariant(target);
    return startEngineDownload(target, true);
  };

  const handleCheckUpdate = () =>
    engineOperation.run(
      async () => {
        const result = await window.ipc.invoke('check-py-engine-update', {
          source: binarySource,
          variant: installedVariantOf(),
        });
        if (
          result?.success !== true ||
          !result.info ||
          typeof result.info.hasUpdate !== 'boolean' ||
          typeof result.info.protocolSupported !== 'boolean'
        )
          throw new Error(
            result?.error || t('engines.fasterWhisper.checkFailed'),
          );
        if (!result.info.protocolSupported)
          throw new Error(t('engines.fasterWhisper.protocolUnsupported'));
        return result;
      },
      (result) => {
        const info = result.info as PyEngineUpdateInfo;
        setUpdateInfo(info);
        if (info.hasUpdate) {
          toast.success(t('engines.fasterWhisper.updateAvailable'));
        } else {
          toast.success(t('engines.fasterWhisper.upToDate'));
        }
      },
    );

  const handleUpgrade = () => startEngineDownload(installedVariantOf());

  const handleUninstall = () => {
    setShowUninstallConfirm(false);
    return engineOperation.run(
      async () => {
        const result = await window.ipc.invoke('uninstall-py-engine');
        if (result?.success !== true)
          throw new Error(
            result?.error === 'engine_busy'
              ? t('engines.fasterWhisper.engineBusy')
              : result?.error === 'operation_in_progress'
                ? t('engines.fasterWhisper.operationInProgress')
                : result?.error || 'ENGINE_UNINSTALL_FAILED',
          );
        return result;
      },
      () => {
        setVerifying(false);
        setUpdateInfo(null);
        void refresh();
      },
    );
  };

  const handleImportRuntime = () =>
    engineOperation.run(
      async () => {
        setIsImporting(true);
        try {
          const result = await window.ipc.invoke('import-py-engine');
          if (result?.canceled) return result;
          if (result?.success !== true) {
            const error =
              result?.error === 'engine_busy'
                ? t('engines.fasterWhisper.engineBusy')
                : result?.error === 'operation_in_progress'
                  ? t('engines.fasterWhisper.operationInProgress')
                  : result?.error || 'ENGINE_IMPORT_FAILED';
            throw new Error(t('engines.fasterWhisper.importFailed', { error }));
          }
          return result;
        } finally {
          setIsImporting(false);
          void refresh();
        }
      },
      (result) => {
        if (result.canceled) return;
        if (result.variant === 'cuda') {
          engineSettings.change({ fasterWhisperDevice: 'auto' });
        }
        toast.success(
          t('engines.fasterWhisper.importSuccess', {
            variant: t(
              `engines.fasterWhisper.variant.${result.variant || 'cpu'}`,
            ),
          }),
        );
      },
    );

  const handleDeviceChange = (value: string) => {
    const next = value as 'auto' | 'cpu' | 'cuda';
    engineSettings.change({ fasterWhisperDevice: next });
  };

  const handleComputeTypeChange = (value: string) => {
    engineSettings.change({ fasterWhisperComputeType: value });
  };

  const handleQwenGpuInstallRuntime = () =>
    engineOperation.run(
      async () => {
        const result = await window.ipc.invoke('qwen-gpu:install-runtime');
        if (result?.success !== true) {
          throw new Error(result?.error || 'QWEN_GPU_INSTALL_FAILED');
        }
        return result;
      },
      () => {
        void refresh();
      },
    );

  const handleQwenGpuCancelRuntime = () => {
    void window.ipc.invoke('qwen-gpu:cancel-runtime-install');
  };

  const handleQwenGpuUninstallRuntime = () => {
    setShowQwenGpuUninstallConfirm(false);
    return engineOperation.run(
      async () => {
        const result = await window.ipc.invoke('qwen-gpu:uninstall-runtime');
        if (result?.success !== true) {
          throw new Error(result?.error || 'QWEN_GPU_UNINSTALL_FAILED');
        }
        return result;
      },
      () => {
        setQwenGpuRuntimeProgress(null);
        void refresh();
        void updateSystemInfo();
      },
    );
  };

  const handleQwenGpuDeviceChange = (value: QwenGpuDevice) => {
    engineSettings.change({ qwenGpuDevice: value });
  };

  const handleQwenGpuDtypeChange = (value: QwenGpuDtype) => {
    engineSettings.change({ qwenGpuDtype: value });
  };

  const qwenGpuRuntimeInstalled = Boolean(qwenGpuStatus?.runtimeInstalled);
  const qwenGpuModelsReady =
    qwenGpuStatus?.models?.some((m) => m.installed) ?? false;
  const qwenGpuInstalling =
    qwenGpuRuntimeProgress?.status === 'preparing' ||
    qwenGpuRuntimeProgress?.status === 'installing_torch' ||
    qwenGpuRuntimeProgress?.status === 'installing_qwen' ||
    qwenGpuRuntimeProgress?.status === 'verifying';

  const fasterStatus = engineStatuses.fasterWhisper;
  const installedVariant: 'cpu' | 'cuda' | undefined = fasterStatus?.variant;
  // GPU 包仅 Win/Linux 提供；其余平台强制 cpu。
  const gpuVariantAvailable = platform === 'win32' || platform === 'linux';
  const effectiveSelectedVariant: 'cpu' | 'cuda' = gpuVariantAvailable
    ? selectedVariant
    : 'cpu';
  const isDownloading =
    downloadProgress?.status === 'downloading' ||
    downloadProgress?.status === 'extracting' ||
    fasterStatus?.state === 'downloading';
  const fasterInstalled = fasterStatus?.state === 'ready';
  const fasterBroken = fasterStatus?.state === 'error';
  const showVerifying = verifying || downloadProgress?.status === 'verifying';
  const hasUpdate = !!(updateInfo?.hasUpdate && updateInfo.protocolSupported);
  const localCliReady =
    engineSettings.persistence.loaded &&
    engineSettings.acknowledged.useLocalWhisper &&
    Boolean(engineSettings.acknowledged.whisperCommand.trim());

  // 安全网：引擎一旦确认 ready/broken，立即清掉「检测中」标志
  useEffect(() => {
    if (verifying && (fasterInstalled || fasterBroken)) setVerifying(false);
  }, [verifying, fasterInstalled, fasterBroken]);

  // 设备选项随已安装变体收敛：CPU 包不暴露 cuda（用不了，避免误选后 cublas 报错）；
  // GPU 包(cuda) 才提供 auto/cpu/cuda；macOS 恒无 cuda。
  const deviceOptions =
    platform === 'darwin'
      ? ['auto', 'cpu']
      : installedVariant === 'cuda'
        ? ['auto', 'cpu', 'cuda']
        : ['auto', 'cpu'];

  // sherpa 展示组各族就绪态（共用内置运行库，差异在模型）。
  const sherpaFamilies = SHERPA_FAMILIES.map((engine) => {
    if (engine === 'funasr') {
      return {
        engine,
        modelsReady: funasrModelsReady,
        status: engineStatuses.funasr,
      };
    }
    if (engine === 'qwen') {
      return {
        engine,
        modelsReady: qwenModelsReady,
        status: engineStatuses.qwen,
      };
    }
    if (engine === 'fireRedAsr') {
      return {
        engine,
        modelsReady: fireRedModelsReady,
        status: engineStatuses.fireRedAsr,
      };
    }
    return {
      engine,
      modelsReady: parakeetModelsReady,
      status: engineStatuses.parakeet,
    };
  });
  const sherpaAnyReady = sherpaFamilies.some((f) => f.modelsReady);

  // 左栏「云端听写」组条目清单（品牌单例 + 协议预设槽位 + 自定义实例 + 孤儿兜底）。
  const cloudViews = useMemo(
    () => buildCloudViews(asr.providers),
    [asr.providers],
  );

  /**
   * 视图归一：'overview' 为总览；历史遗留 'cloud'（旧单一云入口）映射到首个
   * 已配置条目；cloud:* 命中条目清单则为云视图；其余按本地视图（未知值回落 builtin）。
   */
  const selectedRaw = selectedView as string;
  const isOverview = selectedRaw === 'overview';
  const activeCloudView = (() => {
    if (isOverview) return null;
    if (selectedRaw === 'cloud') {
      const vid = resolveLegacyCloudView(asr.providers);
      return cloudViews.find((v) => v.viewId === vid) ?? null;
    }
    return cloudViews.find((v) => v.viewId === selectedRaw) ?? null;
  })();
  const effectiveLocalView: LocalEngineView = (
    LOCAL_ENGINE_VIEWS as readonly string[]
  ).includes(selectedRaw)
    ? (selectedRaw as LocalEngineView)
    : 'builtin';

  /**
   * 实例加载后持续收敛选中态：legacy 'cloud' 写回新格式；失效的 cloud:* 视图
   * （自定义条目被删 / 类型下线且无孤儿实例 / 旧格式 id）优先回落同类型首个
   * 条目（如 OpenAI 预设槽位），无同类条目再回落 builtin。
   */
  useEffect(() => {
    if (!asr.loaded) return;
    const raw = selectedView as string;
    if (raw === 'cloud') {
      setSelectedView(resolveLegacyCloudView(asr.providers) as EngineView);
      return;
    }
    const typeId = cloudViewTypeId(raw);
    if (!typeId || cloudViews.some((v) => v.viewId === raw)) return;
    const sameType = cloudViews.find((v) => v.type.id === typeId);
    setSelectedView((sameType?.viewId ?? 'builtin') as EngineView);
  }, [asr.loaded, asr.providers, cloudViews, selectedView, setSelectedView]);

  const readyBadge = (
    <Badge variant="outline" className="border-success/40 text-success">
      {t('engines.statusAvailable')}
    </Badge>
  );

  const renderEngineBadge = (view: LocalEngineView) => {
    if (
      (!statusLoaded && view !== 'localCli') ||
      (view === 'builtin' && !systemInfoLoaded)
    )
      return <Badge variant="secondary">{t('engines.statusUnknown')}</Badge>;
    if (view === 'sherpa') {
      // 组徽标：任一族就绪即视为可用；否则提示去下载模型（运行库已内置，无"未安装"态）。
      return sherpaAnyReady ? (
        readyBadge
      ) : (
        <Badge variant="outline" className="border-primary/40 text-primary">
          {t('engines.sherpa.needsModels')}
        </Badge>
      );
    }
    const engine = view;
    if (engine === 'fasterWhisper') {
      if (isImporting) {
        return (
          <Badge variant="secondary" className="shrink-0">
            {t('engines.fasterWhisper.importing')}
          </Badge>
        );
      }
      if (isDownloading) {
        return (
          <Badge variant="secondary" className="shrink-0">
            {t('engines.fasterWhisper.downloading')}
          </Badge>
        );
      }
      if (showVerifying) {
        return (
          <Badge variant="secondary" className="shrink-0">
            {t('engines.fasterWhisper.verifying')}
          </Badge>
        );
      }
      if (fasterInstalled) return readyBadge;
      if (fasterBroken) {
        return (
          <Badge variant="destructive" className="shrink-0">
            {t('engines.fasterWhisper.installError')}
          </Badge>
        );
      }
      return (
        <Badge variant="outline" className="shrink-0 text-muted-foreground">
          {t('engines.fasterWhisper.notInstalled')}
        </Badge>
      );
    }
    if (engine === 'qwenGpu') {
      if (qwenGpuInstalling) {
        return (
          <Badge variant="secondary" className="shrink-0">
            {t('engines.qwenGpu.installing')}
          </Badge>
        );
      }
      if (qwenGpuRuntimeInstalled && qwenGpuModelsReady) return readyBadge;
      if (qwenGpuRuntimeInstalled) {
        return (
          <Badge variant="outline" className="border-primary/40 text-primary">
            {t('engines.qwenGpu.needsModels')}
          </Badge>
        );
      }
      if (qwenGpuStatus?.platformSupport?.supported === false) {
        return (
          <Badge variant="outline" className="shrink-0 text-muted-foreground">
            {t('engines.qwenGpu.unsupportedBadge')}
          </Badge>
        );
      }
      return (
        <Badge variant="outline" className="shrink-0 text-muted-foreground">
          {t('engines.qwenGpu.notInstalled')}
        </Badge>
      );
    }
    if (engine === 'localCli') {
      return localCliReady ? (
        <Badge variant="secondary">{t('engines.cloud.configured')}</Badge>
      ) : (
        <Badge variant="outline" className="shrink-0 text-muted-foreground">
          {t('engines.localCli.notConfigured')}
        </Badge>
      );
    }
    // builtin：内置运行时无需安装；未装任何 ggml 模型时提示去下载模型。
    if ((systemInfo.modelsInstalled?.length ?? 0) > 0) return readyBadge;
    return (
      <Badge variant="outline" className="border-primary/40 text-primary">
        {t('engines.builtin.needsModels')}
      </Badge>
    );
  };

  const engineTone = (view: LocalEngineView): StatusTone => {
    if (
      (statusError && view !== 'localCli') ||
      (modelError && view === 'builtin')
    )
      return 'error';
    if (view === 'sherpa') return sherpaAnyReady ? 'ready' : 'pending';
    if (view === 'fasterWhisper') {
      if (isImporting || isDownloading || showVerifying) return 'downloading';
      if (fasterInstalled) return 'ready';
      if (fasterBroken) return 'error';
      return 'pending';
    }
    if (view === 'qwenGpu') {
      if (qwenGpuInstalling) return 'downloading';
      if (qwenGpuRuntimeInstalled && qwenGpuModelsReady) return 'ready';
      if (qwenGpuRuntimeProgress?.status === 'error') return 'error';
      return 'pending';
    }
    if (view === 'localCli') return localCliReady ? 'ready' : 'pending';
    // builtin：内置运行时始终可用，但未装任何模型则无法转写，按待办呈现。
    return (systemInfo.modelsInstalled?.length ?? 0) > 0 ? 'ready' : 'pending';
  };

  const engineName = (view: LocalEngineView) => t(`engines.${view}.name`);

  // 引擎特色标签：sherpa 组展示 FunASR / Qwen3-ASR / FireRedASR 三平台，让用户一眼看出
  // 该引擎同时支持这三个平台；其余引擎展示能力关键词（如 NVIDIA / 高速 / Apple 芯片）。
  const engineTags = (view: LocalEngineView): string[] => {
    const raw = t(`engines.${view}.tags`, { returnObjects: true });
    return Array.isArray(raw) ? (raw as string[]) : [];
  };

  const statusLabel = (tone: StatusTone) => t(`engines.status.${tone}`);

  const handleBinarySourceChange = (s: DownloadSource) => {
    setBinarySource(s);
    persistDownloadSource(s);
  };

  // 引擎二进制下载源（GitHub / 国内加速 / GitCode）：在「点击下载/升级时」于气泡内选择，
  // 与各模型下载源统一为同款气泡交互。
  const binarySourceConfig: DownloadSourceConfig = {
    value: binarySource,
    options: (['github', 'ghproxy', 'gitcode'] as DownloadSource[]).map(
      (s) => ({
        value: s,
        label:
          s === 'github'
            ? 'GitHub'
            : s === 'gitcode'
              ? 'GitCode'
              : t('ghProxy'),
      }),
    ),
    onChange: (s) => handleBinarySourceChange(s as DownloadSource),
    label: t('engines.fasterWhisper.downloadSource'),
    confirmLabel: commonT('startDownload'),
    // 复制链接反映目标变体：已安装时取已装变体（升级气泡），未安装时取当前选择（安装气泡）。
    getCopyUrl: (s) =>
      resolveModelDownloadUrl(
        'pyEngine',
        s,
        undefined,
        fasterInstalled ? installedVariant || 'cpu' : effectiveSelectedVariant,
      ),
  };

  const hardwareProfile = useMemo(
    () => buildHardwareProfile(systemInfo.totalMemoryGB, gpuEnv),
    [systemInfo.totalMemoryGB, gpuEnv],
  );

  const fasterWhisperPanelProps = {
    status: fasterStatus,
    isDownloading,
    downloadProgress,
    showVerifying,
    fasterInstalled,
    fasterBroken,
    hasUpdate,
    checkingUpdate: engineOperation.busy,
    taskBusy: taskBusy || !statusLoaded || engineOperation.busy,
    device,
    computeType,
    deviceOptions,
    updateInfo,
    binarySourceConfig,
    selectedVariant: effectiveSelectedVariant,
    onSelectedVariantChange: (v: 'cpu' | 'cuda') => setSelectedVariant(v),
    installedVariant,
    gpuVariantAvailable,
    nvidiaSupported: hardwareProfile.hasNvidiaCuda,
    onDownload: handleStartDownload,
    onRepair: handleRepair,
    onSwitchVariant: handleSwitchVariant,
    onUninstall: () => setShowUninstallConfirm(true),
    onCheckUpdate: handleCheckUpdate,
    onUpgrade: handleUpgrade,
    onDeviceChange: handleDeviceChange,
    onComputeTypeChange: handleComputeTypeChange,
    onImport: handleImportRuntime,
    isImporting,
  };

  // 新建自定义 OpenAI 兼容实例并跳转到其条目（名称必填，Base URL 可选）。
  const handleAddCustom = () => {
    const id = asr.addCustomInstance(
      ASR_OPENAI_COMPATIBLE,
      customName,
      customApiUrl,
    );
    if (!id) return;
    setAddCustomOpen(false);
    setCustomName('');
    setCustomApiUrl('');
    if (id) {
      setSelectedView(
        cloudCustomViewId(ASR_OPENAI_COMPATIBLE, id) as EngineView,
      );
    }
  };

  const hardwareLoaded = systemInfoLoaded && gpuEnvLoaded;
  const recommendedEngineViewId = hardwareLoaded
    ? recommendLocalEngine(hardwareProfile).viewId
    : null;

  // 总览数据：本地就绪数 / 云配置数 / 起步路径就绪态
  const localReadyCount = LOCAL_ENGINE_VIEWS.filter(
    (v) => engineTone(v) === 'ready',
  ).length;
  const cloudConfiguredCount = cloudViews.filter((v) => v.configured).length;
  const firstCloudViewId =
    cloudViews.find((v) => v.configured)?.viewId ??
    cloudViews[0]?.viewId ??
    null;

  const renderRuntimePanel = () => {
    if (
      !asr.loaded &&
      (selectedRaw === 'cloud' || selectedRaw.startsWith('cloud:'))
    )
      return null;
    if (isOverview) {
      return (
        <EngineOverviewPanel
          localReadyCount={localReadyCount}
          localTotal={LOCAL_ENGINE_VIEWS.length}
          cloudConfiguredCount={cloudConfiguredCount}
          cloudTotal={cloudViews.length}
          builtinReady={(systemInfo.modelsInstalled?.length ?? 0) > 0}
          firstCloudViewId={firstCloudViewId}
          anyCloudConfigured={cloudConfiguredCount > 0}
          hardwareProfile={hardwareProfile}
          hardwareLoaded={hardwareLoaded}
          onOpenView={(viewId) => setSelectedView(viewId as EngineView)}
        />
      );
    }
    if (activeCloudView) {
      return (
        <CloudProviderPanel
          view={activeCloudView}
          onUpdateField={asr.updateInstanceField}
          onMaterialize={asr.addInstance}
          onRemove={asr.removeInstance}
          drafts={asr.persistence}
        />
      );
    }
    if (effectiveLocalView === 'fasterWhisper') {
      if (!engineSettings.persistence.loaded) return null;
      return <FasterWhisperPanel {...fasterWhisperPanelProps} />;
    }
    if (effectiveLocalView === 'qwenGpu') {
      if (!engineSettings.persistence.loaded) return null;
      return (
        <QwenGpuPanel
          status={qwenGpuStatus?.runtimeStatus || engineStatuses.qwenGpu}
          runtimeInstalled={qwenGpuRuntimeInstalled}
          isInstalling={qwenGpuInstalling}
          installProgress={qwenGpuRuntimeProgress}
          taskBusy={taskBusy || !statusLoaded || engineOperation.busy}
          device={qwenGpuDevice}
          dtype={qwenGpuDtype}
          gpuName={qwenGpuStatus?.gpuName}
          cudaAvailable={qwenGpuStatus?.cudaAvailable}
          platformSupport={qwenGpuStatus?.platformSupport}
          nvidiaSupported={nvidiaSupported}
          onInstall={handleQwenGpuInstallRuntime}
          onCancelInstall={handleQwenGpuCancelRuntime}
          onUninstall={() => setShowQwenGpuUninstallConfirm(true)}
          onDeviceChange={handleQwenGpuDeviceChange}
          onDtypeChange={handleQwenGpuDtypeChange}
        />
      );
    }
    if (effectiveLocalView === 'sherpa') {
      return (
        <SherpaEngineGroupPanel
          runtime={sherpa}
          families={sherpaFamilies}
          systemInfo={systemInfo}
          systemInfoLoaded={systemInfoLoaded}
          hardwareProfile={hardwareProfile}
          hardwareLoaded={hardwareLoaded}
          globalDownloading={globalDownloading}
          onUpdate={handleResourcesUpdate}
        />
      );
    }
    if (effectiveLocalView === 'localCli') {
      if (!engineSettings.persistence.loaded) return null;
      return (
        <LocalCliPanel
          whisperCommand={whisperCommand}
          onCommandChange={(value) =>
            engineSettings.change({ whisperCommand: value }, null)
          }
          onSave={handleSaveWhisperCommand}
          enabled={localCliEnabled}
          onToggleEnabled={handleToggleLocalCli}
          hardwareProfile={hardwareProfile}
          hardwareLoaded={hardwareLoaded}
        />
      );
    }
    return <BuiltinPanel />;
  };

  return (
    <TooltipProvider delayDuration={150}>
      {/* 主从双栏面板：左 = 听写引擎清单（总览 + 本地组 + 云端组），右 = 详情。 */}
      <div className="flex h-full min-h-0 flex-col gap-2">
        {engineOperation.error && (
          <div
            role="alert"
            data-engine-operation-error
            className="shrink-0 max-h-48 overflow-y-auto space-y-2 bg-destructive/10 p-3 text-sm"
          >
            <p>{t('engines.operationFailed')}</p>
            <p>{t('engines.operationRepair')}</p>
            <details>
              <summary>{commonT('saveState.details')}</summary>
              <p className="break-all whitespace-pre-wrap">
                {engineOperation.error}
              </p>
            </details>
            <Button
              size="sm"
              variant="outline"
              disabled={engineOperation.busy}
              onClick={engineOperation.retry}
            >
              <RefreshCw className="mr-2 h-4 w-4" />
              {t('engines.operationRetry')}
            </Button>
          </div>
        )}
        {(statusError || modelError) && (
          <div
            role="alert"
            data-engine-status-error
            className="shrink-0 max-h-48 overflow-y-auto space-y-2 bg-destructive/10 p-3 text-sm"
          >
            <p>{t('engines.statusReadFailed')}</p>
            <details>
              <summary>{commonT('saveState.details')}</summary>
              <p className="break-all whitespace-pre-wrap">
                {[statusError, modelError].filter(Boolean).join('\n')}
              </p>
            </details>
            <Button size="sm" variant="outline" onClick={handleResourcesUpdate}>
              <RefreshCw className="mr-2 h-4 w-4" />
              {t('engines.operationRetry')}
            </Button>
          </div>
        )}
        <ProviderPersistenceStatus
          state={asr.persistence}
          quiet={!activeCloudView}
        />
        {(engineSettings.persistence.loadError ||
          engineSettings.persistence.error ||
          engineSettings.persistence.isDirty ||
          (!activeCloudView &&
            !isOverview &&
            ['localCli', 'fasterWhisper', 'qwenGpu'].includes(
              effectiveLocalView,
            ))) && (
          <SettingsPersistenceStatus state={engineSettings.persistence} />
        )}
        <div className="grid flex-1 min-h-0 grid-cols-1 gap-2.5 md:grid-cols-[248px_minmax(0,1fr)]">
          <Panel className="min-h-0 overflow-hidden">
            <PanelHeader
              title={t('engines.masterTitle')}
              actions={
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-6 w-6"
                  disabled={!asr.loaded}
                  aria-label={t('cloudAsr.addCustom')}
                  onClick={() => setAddCustomOpen(true)}
                >
                  <Plus className="h-3.5 w-3.5" />
                </Button>
              }
            />
            <nav className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-1.5">
              {/* 总览首项：三个配置页统一的落地视图 */}
              <button
                type="button"
                aria-current={isOverview ? 'true' : undefined}
                onClick={() => setSelectedView('overview' as EngineView)}
                className={cn(
                  'relative flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-[13px] transition-colors',
                  isOverview
                    ? 'bg-primary/10 font-medium text-primary before:absolute before:inset-y-2 before:-left-1.5 before:w-[3px] before:rounded-r-full before:bg-primary'
                    : 'text-foreground hover:bg-accent',
                )}
              >
                <span
                  className={cn(
                    'flex h-6 w-6 flex-none items-center justify-center rounded-md',
                    isOverview
                      ? 'bg-primary/15 text-primary'
                      : 'bg-muted text-muted-foreground',
                  )}
                >
                  <LayoutGrid className="h-3.5 w-3.5" />
                </span>
                <span className="flex min-w-0 flex-col">
                  <span className="truncate">{t('engines.overview.name')}</span>
                  <span className="truncate text-[11px] font-normal text-muted-foreground">
                    {t('engines.overview.subtitle')}
                  </span>
                </span>
              </button>

              <div className="label-caps px-2 pb-1 pt-2.5">
                {t('engines.groups.local')}
              </div>
              {LOCAL_ENGINE_VIEWS.map((id) => {
                const active =
                  !activeCloudView && !isOverview && effectiveLocalView === id;
                const tone = engineTone(id);
                const tags = engineTags(id);
                return (
                  <button
                    key={id}
                    type="button"
                    aria-current={active ? 'true' : undefined}
                    onClick={() => setSelectedView(id)}
                    className={cn(
                      'relative flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors',
                      active
                        ? 'bg-primary/10 font-medium text-primary before:absolute before:inset-y-2 before:-left-1.5 before:w-[3px] before:rounded-r-full before:bg-primary'
                        : 'text-foreground hover:bg-accent',
                    )}
                  >
                    <EngineIcon engine={id} className="mt-1 h-4 w-4 shrink-0" />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="flex items-center gap-2">
                        <span className="min-w-0 truncate">
                          {engineName(id)}
                        </span>
                        {recommendedEngineViewId === id && (
                          <Badge className="shrink-0 px-1 py-0 text-[10px]">
                            <Star className="mr-0.5 h-2.5 w-2.5" />
                            {t('engines.hardwareRec.badge')}
                          </Badge>
                        )}
                        <span className="ml-auto flex shrink-0">
                          <StatusDot tone={tone} label={statusLabel(tone)} />
                        </span>
                      </span>
                      {tags.length > 0 && (
                        <span className="mt-1 flex flex-wrap gap-1">
                          {tags.map((tag) => (
                            <span
                              key={tag}
                              className={cn(
                                'rounded px-1.5 py-0.5 text-[10px] font-normal leading-none',
                                active
                                  ? 'bg-primary/15 text-primary'
                                  : 'bg-muted text-muted-foreground',
                              )}
                            >
                              {tag}
                            </span>
                          ))}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}

              <div className="label-caps px-2 pb-1 pt-2.5">
                {t('engines.groups.cloud')}
              </div>
              {(asr.loaded ? cloudViews : []).map((v) => {
                const active = activeCloudView?.viewId === v.viewId;
                const tone: StatusTone = v.configured ? 'ready' : 'pending';
                return (
                  <button
                    key={v.viewId}
                    type="button"
                    aria-current={active ? 'true' : undefined}
                    onClick={() => setSelectedView(v.viewId as EngineView)}
                    className={cn(
                      'relative flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors',
                      active
                        ? 'bg-primary/10 font-medium text-primary before:absolute before:inset-y-1.5 before:-left-1.5 before:w-[3px] before:rounded-r-full before:bg-primary'
                        : 'text-foreground hover:bg-accent',
                    )}
                  >
                    <ProviderBrandIcon icon={v.icon} iconImg={v.iconImg} />
                    <span className="min-w-0 flex-1 truncate" title={v.label}>
                      {v.label}
                    </span>
                    <StatusDot
                      tone={tone}
                      label={
                        v.configured
                          ? t('engines.cloud.configured')
                          : t('engines.cloud.notConfigured')
                      }
                    />
                  </button>
                );
              })}
              {/* 固定在云组末尾的「添加自定义」：接入任意 OpenAI 兼容端点 */}
              <button
                type="button"
                onClick={() => setAddCustomOpen(true)}
                disabled={!asr.loaded}
                className="flex w-full items-center gap-2 rounded-md border border-dashed border-border-strong px-2 py-1.5 text-left text-[13px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center">
                  <Plus className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1 truncate">
                  {t('cloudAsr.addCustom')}
                </span>
              </button>
            </nav>
          </Panel>

          {/* 右栏：选中引擎运行时 / 云服务商配置 + 模型清单（独立纵向滚动） */}
          <Panel className="min-h-0 overflow-hidden">
            <div className="flex flex-none flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2.5">
              <div className="min-w-0">
                <h2 className="text-[15px] font-semibold leading-tight">
                  {isOverview
                    ? t('engines.overview.name')
                    : activeCloudView
                      ? activeCloudView.kind === 'brand'
                        ? activeCloudView.type.name
                        : activeCloudView.label
                      : engineName(effectiveLocalView)}
                </h2>
                {/* 预设槽位/自定义条目以类型全名作副标题（标明协议归属） */}
                {isOverview && (
                  <p className="text-xs text-muted-foreground">
                    {t('engines.overview.subtitle')}
                  </p>
                )}
                {activeCloudView &&
                  (activeCloudView.kind === 'preset' ||
                    activeCloudView.kind === 'custom') && (
                    <p className="text-xs text-muted-foreground">
                      {activeCloudView.type.name}
                    </p>
                  )}
                {!isOverview &&
                  !activeCloudView &&
                  effectiveLocalView === 'sherpa' && (
                    <p className="text-xs text-muted-foreground">
                      {t('engines.sherpa.subtitle')}
                    </p>
                  )}
              </div>
              {!isOverview &&
                (activeCloudView ? (
                  activeCloudView.configured ? (
                    <Badge variant="secondary">
                      {t('engines.cloud.configured')}
                    </Badge>
                  ) : (
                    <Badge
                      variant="outline"
                      className="border-primary/40 text-primary"
                    >
                      {t('engines.cloud.notConfigured')}
                    </Badge>
                  )
                ) : (
                  renderEngineBadge(effectiveLocalView)
                ))}
            </div>

            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
              {renderRuntimePanel()}

              {/* sherpa 组的模型清单由组面板内联渲染；云服务商无本地模型清单（模型在面板内配置）。 */}
              {!isOverview &&
                !activeCloudView &&
                effectiveLocalView !== 'sherpa' && (
                  <div className="border-t pt-4">
                    <ModelLibrarySection
                      engine={effectiveLocalView}
                      systemInfo={systemInfo}
                      systemInfoLoaded={systemInfoLoaded}
                      hardwareProfile={hardwareProfile}
                      hardwareLoaded={hardwareLoaded}
                      globalDownloading={globalDownloading}
                      onUpdate={handleResourcesUpdate}
                    />
                  </div>
                )}
            </div>
          </Panel>
        </div>
      </div>

      {/* 添加自定义 OpenAI 兼容实例 */}
      <Dialog open={addCustomOpen} onOpenChange={setAddCustomOpen}>
        <DialogContent className="sm:max-w-[400px]">
          <DialogHeader>
            <DialogTitle>{t('cloudAsr.addCustom')}</DialogTitle>
            <DialogDescription>{t('cloudAsr.addCustomDesc')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <label htmlFor="asr-custom-name" className="text-sm font-medium">
                {t('cloudAsr.instanceName')}
                <span className="text-destructive"> *</span>
              </label>
              <Input
                id="asr-custom-name"
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && customName.trim()) handleAddCustom();
                }}
              />
            </div>
            <div className="space-y-2">
              <label htmlFor="asr-custom-url" className="text-sm font-medium">
                {t('cloudAsr.baseUrlOptional')}
              </label>
              <Input
                id="asr-custom-url"
                value={customApiUrl}
                onChange={(e) => setCustomApiUrl(e.target.value)}
                placeholder="https://api.openai.com/v1"
                className="font-mono"
              />
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              className="gap-1.5"
              onClick={() => {
                setAddCustomOpen(false);
                setCustomName('');
                setCustomApiUrl('');
              }}
            >
              <X className="h-4 w-4" />
              {commonT('cancel')}
            </Button>
            <Button
              className="gap-1.5"
              disabled={!customName.trim()}
              onClick={handleAddCustom}
            >
              <Plus className="h-4 w-4" />
              {t('cloudAsr.addCustom')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={showUninstallConfirm}
        onOpenChange={setShowUninstallConfirm}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('engines.fasterWhisper.uninstall')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('engines.fasterWhisper.uninstallConfirm')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="gap-1.5">
              <X className="h-4 w-4" />
              {commonT('cancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              className="gap-1.5 bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={handleUninstall}
            >
              <Trash2 className="h-4 w-4" />
              {t('engines.fasterWhisper.uninstall')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={showQwenGpuUninstallConfirm}
        onOpenChange={setShowQwenGpuUninstallConfirm}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('engines.qwenGpu.uninstall')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('engines.qwenGpu.uninstallConfirm')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="gap-1.5">
              <X className="h-4 w-4" />
              {commonT('cancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              className="gap-1.5 bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={handleQwenGpuUninstallRuntime}
            >
              <Trash2 className="h-4 w-4" />
              {t('engines.qwenGpu.uninstall')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </TooltipProvider>
  );
};

export default EngineModelTab;
