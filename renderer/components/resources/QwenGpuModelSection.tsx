import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'next-i18next';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Progress } from '@/components/ui/progress';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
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
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Download,
  Flame,
  Globe,
  Search,
  Sparkles,
  Star,
  Target,
  Trash2,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import { toast } from 'sonner';
import { importModelFromFolder } from 'lib/importModel';
import DownloadSourcePopover, {
  type DownloadSourceConfig,
} from '@/components/resources/engines/DownloadSourcePopover';
import { formatSize } from '@/components/settings/gpu/gpuUtils';
import { cn } from 'lib/utils';
import {
  QWEN_GPU_MODEL_CATALOG,
  getGpuModelSpec,
  type GpuModelCatalogItem,
  type GpuModelFamily,
} from '../../../types/qwenGpuModels';
import {
  buildHardwareProfile,
  formatHardwareBasisText,
  recommendQwenGpuModels,
  type HardwareProfile,
} from 'lib/hardwareRecommendation';
import type {
  QwenGpuModelDownloadProgress,
  QwenGpuModelSource,
  QwenGpuStatus,
} from '../../../types/engine';

const SOURCE_STORAGE_KEY = 'qwenGpuModelDownloadSource';

function readStoredSource(): QwenGpuModelSource {
  if (typeof window === 'undefined') return 'hf-mirror';
  const v = window.localStorage.getItem(SOURCE_STORAGE_KEY);
  return v === 'huggingface' || v === 'modelscope' || v === 'hf-mirror'
    ? v
    : 'hf-mirror';
}

function RatingDots({ value, max = 5 }: { value: number; max?: number }) {
  return (
    <span className="inline-flex gap-0.5">
      {Array.from({ length: max }, (_, i) => (
        <span
          key={i}
          className={cn(
            'h-2 w-2 rounded-full',
            i < value ? 'bg-primary' : 'bg-muted',
          )}
        />
      ))}
    </span>
  );
}

const GPU_GROUPS: Array<{
  family: GpuModelFamily;
  icon: typeof Sparkles;
}> = [
  { family: 'qwen3', icon: Sparkles },
  { family: 'canary', icon: Cpu },
  { family: 'firered2', icon: Flame },
  { family: 'omniasr', icon: Globe },
];

const GpuCatalogModelRow: React.FC<{
  spec: GpuModelCatalogItem;
  isRecommended: boolean;
  installed: boolean;
  isThisDownloading: boolean;
  anyBusy: boolean;
  importing: boolean;
  progress: QwenGpuModelDownloadProgress | null;
  pickerOpen: boolean;
  source: QwenGpuModelSource;
  onSelectSource: (s: QwenGpuModelSource) => void;
  onPickerOpenChange: (open: boolean) => void;
  onDownload: (spec: GpuModelCatalogItem) => void;
  onImport: (spec: GpuModelCatalogItem) => void;
  onCancel: () => void;
  onRequestDelete: (spec: GpuModelCatalogItem) => void;
}> = ({
  spec,
  isRecommended,
  installed,
  isThisDownloading,
  anyBusy,
  importing,
  progress,
  pickerOpen,
  source,
  onSelectSource,
  onPickerOpenChange,
  onDownload,
  onImport,
  onCancel,
  onRequestDelete,
}) => {
  const { t } = useTranslation('resources');
  const { t: modelsT } = useTranslation('modelsControl');
  const { t: commonT } = useTranslation('common');

  const desc = t(`engines.qwenGpu.catalogModels.${spec.id}.desc`);
  const effectiveSource: QwenGpuModelSource = spec.sources.includes(source)
    ? source
    : spec.sources[0];

  const sourceConfig: DownloadSourceConfig = {
    value: effectiveSource,
    options: spec.sources.map((s) => ({
      value: s,
      label: t(`engines.qwenGpu.modelSources.${s}`),
    })),
    onChange: (v) => onSelectSource(v as QwenGpuModelSource),
    label: t('engines.qwenGpu.downloadSource'),
    confirmLabel: commonT('startDownload'),
    hint: t(`engines.qwenGpu.modelSourceHint.${effectiveSource}`),
  };

  const phaseText = isThisDownloading
    ? progress?.status === 'installing_runtime'
      ? progress.stageLabel || t('engines.qwenGpu.installingRuntimeForModel')
      : progress?.total
        ? `${formatSize(progress.downloaded)} / ${formatSize(progress.total)}`
        : progress?.stageLabel || t('engines.qwenGpu.downloading')
    : undefined;

  return (
    <div
      className={cn(
        'flex flex-col gap-2 py-2.5 px-3 rounded-lg transition-colors sm:flex-row sm:items-center sm:gap-3',
        isRecommended
          ? 'border border-primary/30 bg-primary/5'
          : 'hover:bg-muted/50',
      )}
    >
      {/* 左侧两行：模型名与徽章在上，模型介绍固定在模型名正下方 */}
      <div className="flex flex-col min-w-0 flex-1">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="font-mono text-sm font-medium">
            {spec.displayName}
          </span>
          {isRecommended && (
            <Badge className="text-[10px] px-1.5 py-0 flex-shrink-0">
              <Star className="h-3 w-3 mr-0.5" />
              {modelsT('recommended')}
            </Badge>
          )}
          {spec.badges.map((badgeKey) => (
            <Badge
              key={badgeKey}
              variant={badgeKey === 'ctc' || badgeKey === 'llm' ? 'outline' : 'secondary'}
              className="text-[10px] px-1.5 py-0 flex-shrink-0"
            >
              {t(`engines.qwenGpu.badges.${badgeKey}`)}
            </Badge>
          ))}
          {spec.releasedAt && (
            <Badge
              variant="outline"
              className="font-mono text-[10px] px-1.5 py-0 text-muted-foreground flex-shrink-0"
            >
              {spec.releasedAt}
            </Badge>
          )}
          {installed && !isThisDownloading && (
            <CheckCircle2 className="h-3.5 w-3.5 text-success flex-shrink-0" />
          )}
        </div>
        <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
          {desc}
        </p>
      </div>

      {/* 右侧：评分圆点、体积与下载/取消/删除操作 */}
      <div className="flex items-center justify-between gap-2 sm:justify-end sm:gap-3 flex-shrink-0">
        {isThisDownloading ? (
          <div className="flex items-center gap-2">
            <div className="w-36 sm:w-44 space-y-1">
              <div className="flex items-center justify-between gap-1 text-[11px] text-muted-foreground tabular-nums">
                <span className="truncate">{phaseText}</span>
                <span className="shrink-0 font-medium text-foreground">
                  {Math.round(progress?.progress ?? 0)}%
                </span>
              </div>
              <Progress
                value={Math.round(progress?.progress ?? 0)}
                className="h-1.5"
              />
            </div>
            <Button
              size="sm"
              variant="ghost"
              className="h-8 px-2 gap-1 text-muted-foreground"
              onClick={onCancel}
            >
              <X className="h-3.5 w-3.5" />
              {commonT('cancel')}
            </Button>
          </div>
        ) : (
          <>
            <div className="flex items-center gap-2 sm:gap-3">
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="hidden lg:inline-flex items-center gap-1 text-muted-foreground">
                    <Zap className="h-3 w-3" />
                    <RatingDots value={spec.speed} />
                  </span>
                </TooltipTrigger>
                <TooltipContent>
                  <p>{modelsT('speedRatingTip')}</p>
                </TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="hidden lg:inline-flex items-center gap-1 text-muted-foreground">
                    <Target className="h-3 w-3" />
                    <RatingDots value={spec.quality} />
                  </span>
                </TooltipTrigger>
                <TooltipContent>
                  <p>{modelsT('qualityRatingTip')}</p>
                </TooltipContent>
              </Tooltip>
              <span className="font-mono text-xs text-muted-foreground tabular-nums w-16 text-right">
                {spec.sizeLabel}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              {installed ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={anyBusy || importing}
                  className="h-8 gap-1.5 text-muted-foreground hover:text-destructive"
                  onClick={() => onRequestDelete(spec)}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {commonT('delete')}
                </Button>
              ) : (
                <>
                  <DownloadSourcePopover
                    open={pickerOpen}
                    onOpenChange={onPickerOpenChange}
                    config={sourceConfig}
                    onConfirm={() => onDownload(spec)}
                  >
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={anyBusy || importing}
                      className="h-8 gap-1.5"
                      onClick={() => onPickerOpenChange(true)}
                    >
                      <Download className="h-3.5 w-3.5" />
                      {t('engines.qwenGpu.downloadBtn')}
                    </Button>
                  </DownloadSourcePopover>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={anyBusy || importing}
                    className="h-8 gap-1.5 text-muted-foreground"
                    onClick={() => onImport(spec)}
                  >
                    <Upload className="h-3.5 w-3.5" />
                    {t('importFromFolder')}
                  </Button>
                </>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
};

const QwenGpuModelSection: React.FC<{
  hardwareProfile?: HardwareProfile;
  hardwareLoaded?: boolean;
  onUpdate?: () => void;
}> = ({ hardwareProfile, hardwareLoaded = true, onUpdate }) => {
  const { t } = useTranslation('resources');
  const { t: modelsT } = useTranslation('modelsControl');
  const { t: commonT } = useTranslation('common');

  const [status, setStatus] = useState<QwenGpuStatus | null>(null);
  const [progress, setProgress] = useState<QwenGpuModelDownloadProgress | null>(
    null,
  );
  const [pickerModelId, setPickerModelId] = useState<string | null>(null);
  const [confirmDeleteSpec, setConfirmDeleteSpec] =
    useState<GpuModelCatalogItem | null>(null);
  const [importingModelId, setImportingModelId] = useState<string | null>(null);
  const [source, setSource] = useState<QwenGpuModelSource>('hf-mirror');
  const [query, setQuery] = useState('');
  const [installedOnly, setInstalledOnly] = useState(false);

  useEffect(() => {
    setSource(readStoredSource());
  }, []);

  const handleSelectSource = (next: QwenGpuModelSource) => {
    setSource(next);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(SOURCE_STORAGE_KEY, next);
    }
  };

  const loadStatus = useCallback(async () => {
    try {
      const r = await window?.ipc?.invoke('qwen-gpu:get-status');
      if (r?.success) {
        setStatus(r as QwenGpuStatus);
        if (r.modelProgress) setProgress(r.modelProgress);
      }
    } catch {
      // keep previous
    }
  }, []);

  useEffect(() => {
    void loadStatus();
    const unsub = window?.ipc?.on(
      'qwen-gpu:model-progress',
      (next: QwenGpuModelDownloadProgress) => {
        setProgress(next);
        if (next.status === 'completed') {
          void loadStatus();
          onUpdate?.();
        } else if (next.status === 'error' && next.error) {
          toast.error(next.error);
          void loadStatus();
        }
      },
    );
    return () => {
      unsub?.();
    };
  }, [loadStatus, onUpdate]);

  const installedMap = new Map(
    (status?.models ?? []).map((m) => [m.id, m.installed]),
  );
  const anyBusy =
    progress?.status === 'installing_runtime' ||
    progress?.status === 'downloading' ||
    progress?.status === 'verifying';

  const handleDownload = async (spec: GpuModelCatalogItem) => {
    setPickerModelId(null);
    const effectiveSource = spec.sources.includes(source)
      ? source
      : spec.sources[0];
    try {
      const r = await window?.ipc?.invoke('qwen-gpu:download-model', {
        modelId: spec.id,
        source: effectiveSource,
        autoInstallRuntime: true,
      });
      if (r?.success !== true) {
        toast.error(r?.error || 'Failed to start download');
      }
    } catch (e) {
      toast.error(String(e));
    }
  };

  const handleCancel = async () => {
    await window?.ipc?.invoke('qwen-gpu:cancel-model-download');
    void loadStatus();
  };

  const handleImport = async (spec: GpuModelCatalogItem) => {
    setImportingModelId(spec.id);
    try {
      const o = await importModelFromFolder('qwenGpu', spec.id);
      if (o.kind === 'success') {
        toast.success(t('importModelSuccess'), { duration: 2000 });
        await loadStatus();
        onUpdate?.();
      } else if (o.kind === 'invalid-layout') {
        toast.error(t('importInvalidLayout', { files: o.missing.join(', ') }));
      } else if (o.kind === 'error') {
        toast.error(t('importModelFailed', { error: o.message }));
      }
    } finally {
      setImportingModelId(null);
    }
  };

  const handleDelete = async () => {
    if (!confirmDeleteSpec) return;
    const targetId = confirmDeleteSpec.id;
    setConfirmDeleteSpec(null);
    try {
      const r = await window?.ipc?.invoke('qwen-gpu:delete-model', {
        modelId: targetId,
      });
      if (r?.success) {
        await loadStatus();
        onUpdate?.();
      } else {
        toast.error(r?.error || 'Failed to delete model');
      }
    } catch (e) {
      toast.error(String(e));
    }
  };

  const effectiveProfile =
    hardwareProfile ?? buildHardwareProfile(undefined, null);
  const gpuRec = recommendQwenGpuModels(effectiveProfile);
  const primarySpec = getGpuModelSpec(gpuRec.primaryId);
  const omniSpec = getGpuModelSpec(gpuRec.omniasrId);
  const primaryInstalled = installedMap.get(primarySpec.id) ?? false;

  const trimmedQuery = query.trim().toLowerCase();
  const matchesFilter = (spec: GpuModelCatalogItem) => {
    const installed = installedMap.get(spec.id) ?? false;
    if (installedOnly && !installed) return false;
    if (!trimmedQuery) return true;
    const desc = t(`engines.qwenGpu.catalogModels.${spec.id}.desc`, {
      defaultValue: '',
    });
    const badgeTexts = spec.badges
      .map((b) => t(`engines.qwenGpu.badges.${b}`, { defaultValue: b }))
      .join(' ');
    const haystack =
      `${spec.displayName} ${spec.id} ${spec.asrRepo} ${desc} ${badgeTexts}`.toLowerCase();
    return haystack.includes(trimmedQuery);
  };

  const visibleGroups = GPU_GROUPS.map((group) => ({
    ...group,
    items: QWEN_GPU_MODEL_CATALOG.filter(
      (item) => item.family === group.family && matchesFilter(item),
    ),
  })).filter((g) => g.items.length > 0);

  return (
    <TooltipProvider delayDuration={250}>
      <div className="space-y-4">
        {/* 本机硬件检测与模型推荐卡 */}
        <div className="rounded-lg border border-primary/30 bg-gradient-to-r from-primary/5 to-transparent p-3.5 space-y-2">
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div className="flex items-start gap-2.5 min-w-0">
              <div className="h-9 w-9 rounded-full bg-primary/10 flex items-center justify-center shrink-0">
                {hardwareLoaded ? (
                  <Star className="h-4 w-4 text-primary" />
                ) : (
                  <Cpu className="h-4 w-4 text-primary animate-pulse" />
                )}
              </div>
              <div className="min-w-0">
                {!hardwareLoaded ? (
                  <p className="text-xs text-muted-foreground animate-pulse">
                    {modelsT('detectingHardware')}
                  </p>
                ) : (
                  <>
                    <div className="text-sm font-semibold">
                      {modelsT('recommendedHero', {
                        model: primarySpec.displayName,
                      })}
                    </div>
                    <div className="text-xs text-muted-foreground mt-0.5">
                      {t('engines.hardwareRec.qwenGpuOmniHint', {
                        omni: omniSpec.displayName,
                      })}
                    </div>
                    <div className="text-[11px] text-muted-foreground mt-0.5">
                      {formatHardwareBasisText(effectiveProfile, modelsT)}
                    </div>
                  </>
                )}
              </div>
            </div>
            {hardwareLoaded && primaryInstalled && (
              <Badge
                variant="outline"
                className="border-success/40 text-success gap-1 shrink-0"
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                {modelsT('alreadyInstalled')}
              </Badge>
            )}
          </div>
          {hardwareLoaded && gpuRec.warning && (
            <div className="flex items-center gap-1.5 text-xs text-warning">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span>
                {t(`engines.hardwareRec.warnings.${gpuRec.warning}`)}
              </span>
            </div>
          )}
        </div>

        {/* 搜索栏 + 只看已安装，与 faster-whisper 保持一致 */}
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative flex-1 min-w-[180px]">
            <Search className="absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground pointer-events-none" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={modelsT('modelSearchPlaceholder')}
              className="h-8 pl-8 pr-8 text-sm focus-visible:ring-offset-0 focus-visible:ring-inset"
            />
            {query && (
              <button
                type="button"
                aria-label={modelsT('clearSearch')}
                onClick={() => setQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          <label className="flex items-center gap-1.5 text-sm text-muted-foreground cursor-pointer shrink-0">
            <Switch
              checked={installedOnly}
              onCheckedChange={setInstalledOnly}
            />
            {modelsT('showInstalledOnly')}
          </label>
        </div>

        {visibleGroups.length === 0 ? (
          <p className="text-sm text-muted-foreground py-8 text-center">
            {installedOnly
              ? modelsT('noInstalledModels')
              : modelsT('noModelMatch')}
          </p>
        ) : (
          <div className="space-y-5">
            {visibleGroups.map((group) => (
              <section key={group.family} className="space-y-2">
                <div className="flex items-baseline gap-2 px-1 flex-wrap">
                  <group.icon className="h-4 w-4 text-muted-foreground self-center" />
                  <h3 className="text-sm font-semibold">
                    {t(`engines.qwenGpu.families.${group.family}.title`)}
                  </h3>
                  <span className="text-xs text-muted-foreground">
                    {t(`engines.qwenGpu.families.${group.family}.desc`)}
                  </span>
                </div>
                <Card>
                  <CardContent className="p-2 space-y-1">
                    {group.items.map((spec) => (
                      <GpuCatalogModelRow
                        key={spec.id}
                        spec={spec}
                        isRecommended={
                          hardwareLoaded &&
                          (spec.id === gpuRec.qwen3Id ||
                            spec.id === gpuRec.canaryId ||
                            spec.id === gpuRec.firered2Id ||
                            spec.id === gpuRec.omniasrId)
                        }
                        installed={installedMap.get(spec.id) ?? false}
                        isThisDownloading={
                          anyBusy && progress?.modelId === spec.id
                        }
                        anyBusy={anyBusy}
                        importing={importingModelId !== null}
                        progress={progress}
                        pickerOpen={pickerModelId === spec.id}
                        source={source}
                        onSelectSource={handleSelectSource}
                        onPickerOpenChange={(open) =>
                          setPickerModelId(open ? spec.id : null)
                        }
                        onDownload={handleDownload}
                        onImport={handleImport}
                        onCancel={handleCancel}
                        onRequestDelete={setConfirmDeleteSpec}
                      />
                    ))}
                  </CardContent>
                </Card>
              </section>
            ))}
          </div>
        )}

        <AlertDialog
          open={confirmDeleteSpec !== null}
          onOpenChange={(open) => {
            if (!open) setConfirmDeleteSpec(null);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {commonT('confirmDeleteModel')}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {confirmDeleteSpec
                  ? `${confirmDeleteSpec.displayName} — ${commonT('deleteModelDesc')}`
                  : commonT('deleteModelDesc')}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel className="gap-1.5">
                <X className="h-4 w-4" />
                {commonT('cancel')}
              </AlertDialogCancel>
              <AlertDialogAction
                className="gap-1.5 bg-destructive text-destructive-foreground hover:bg-destructive/90"
                onClick={handleDelete}
              >
                <Trash2 className="h-4 w-4" />
                {commonT('delete')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </TooltipProvider>
  );
};

export default QwenGpuModelSection;
