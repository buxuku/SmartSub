import { TaskActivityDetails } from './TaskActivityDetails';
import React, { useMemo, useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  AudioLines,
  Captions,
  CheckCircle2,
  ChevronRight,
  Circle,
  CircleAlert,
  Diamond,
  Edit2,
  FileText,
  FileUp,
  FolderOpen,
  Loader2,
  Minus,
  Play,
  RotateCcw,
  Settings2,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import StepGuide from '@/components/StepGuide';
import { Progress } from '@/components/ui/progress';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { cn } from 'lib/utils';
import type { TaskTypeDef } from 'lib/taskTypes';
import { useTranslation } from 'next-i18next';
import {
  getFileStages,
  getFileRail,
  getStageStatus,
  getTaskDisplayStatus,
  getGateStatus,
  getDockedGate,
  getFilePercent,
  getFileError,
  getFileWarning,
  hasFileError,
  isProofreadReady,
  getProofreadUnavailableReason,
  getRevealPath,
  formatBytes,
  formatMediaDuration,
  type RailItem,
  type StageDef,
} from './stageUtils';
import { formatTaskMessage } from './taskMessages';
import { ROW_TONE_BAR, ROW_TONE_BORDER, getRowTone } from './rowTone';
import { TaskFileName } from './TaskFileName';
import { ManuscriptRowBadge } from './ManuscriptRowBadge';
import { SpeechReviewBadge } from './SpeechReviewBadge';

interface TaskRowListProps {
  files: any[];
  typeDef: TaskTypeDef;
  formData: any;
  taskStatus: string;
  inputsLocked?: boolean;
  manuscriptPool?: any[];
  onProofread: (file: any) => void;
  onDelete: (uuid: string) => void;
  onRetry: (file: any) => void;
  /** 放行停靠在检查点的文件 */
  onReleaseGate?: (file: any, gate: 'subtitle' | 'dubbing') => void;
  /** 打开配音工作台检查该文件的配音 */
  onInspectDubbing?: (file: any) => void;
  onAssignManuscript?: (
    file: any,
    manuscriptPath: string,
    manuscriptName?: string,
  ) => void;
  onImport?: () => void;
  onImportFolder?: () => void;
  scrollElementRef?: React.RefObject<HTMLDivElement>;
}

export function RailChips({
  file,
  rail,
  t,
  className,
}: {
  file: any;
  rail: RailItem[];
  t: (key: string, options?: Record<string, unknown>) => string;
  className?: string;
}) {
  return (
    <div
      data-testid="task-stage-rail"
      className={cn(
        'flex min-w-0 flex-wrap items-center gap-x-1 gap-y-1.5',
        className,
      )}
    >
      {rail.map((item, index) => {
        if (item.kind === 'gate') {
          const status = getGateStatus(file, item.gate.key);
          return (
            <span
              className="inline-flex items-center gap-1"
              key={item.gate.key}
            >
              {index > 0 && <ChevronRight className="h-3 w-3 text-faint" />}
              <span
                data-testid="rail-chip"
                data-status={status}
                className={cn(
                  'inline-flex items-center gap-1 text-xs whitespace-nowrap',
                  status === 'pending' && 'text-faint',
                  status === 'review' && 'text-warning font-medium',
                  status === 'passed' && 'text-success',
                )}
                title={
                  status === 'review' ? t('gate.reviewTooltip') : undefined
                }
              >
                <Diamond
                  className={cn(
                    'h-3 w-3',
                    status === 'review' && 'animate-pulse fill-warning/30',
                    status === 'passed' && 'fill-success/30',
                  )}
                />
                {status === 'review'
                  ? t('gate.reviewBadge')
                  : t(item.gate.labelKey)}
              </span>
            </span>
          );
        }
        const stage = item.stage;
        const status = getStageStatus(file, stage.key);
        const manuscriptSummary =
          stage.key === 'manuscriptMatch' ? file?.manuscriptMatchSummary : null;
        const manuscriptWarning =
          stage.key === 'manuscriptMatch' && status === 'done'
            ? file?.manuscriptMatchError
            : '';
        const manuscriptWarningReason = manuscriptWarning
          ? t(`manuscript.error.${manuscriptWarning}`, {
              defaultValue:
                file?.manuscriptMatchErrorDetail || manuscriptWarning,
            })
          : '';
        const manuscriptTitle = manuscriptWarning
          ? t('manuscript.stageWarning', {
              reason: manuscriptWarningReason,
            })
          : manuscriptSummary
            ? t('manuscript.stageSummary', {
                replaced: manuscriptSummary.replacedCues,
                total: manuscriptSummary.totalCues,
                confidence: Math.round(
                  Number(manuscriptSummary.averageConfidence || 0) * 100,
                ),
              })
            : undefined;
        const missedSpeechSummary = file?.missedSpeechSummary;
        const missedSpeechTitle = missedSpeechSummary?.count
          ? t('row.missedSpeechWarning', {
              count: missedSpeechSummary.count,
              level: t(
                `row.missedSpeechLevel.${missedSpeechSummary.highestLevel || 'low'}`,
              ),
            })
          : undefined;
        const translationFailureCount = file?.translationFailures?.length || 0;
        const translationFailureTitle = translationFailureCount
          ? t('row.translationFailureWarning', {
              count: translationFailureCount,
            })
          : undefined;
        const stageWarning = Boolean(file?.[`${stage.key}Error`]);
        const summarizeWarning =
          stage.key === 'summarizeEpisode' && status === 'done'
            ? file?.summarizeEpisodeError
            : '';
        const summarizeTitle = summarizeWarning
          ? t(`summarize.error.${summarizeWarning}`, {
              defaultValue: summarizeWarning,
            })
          : undefined;
        const outcome = file.stageRuns?.[stage.key]?.outcome;
        const outcomeLabel = outcome ? t(`runs.outcome.${outcome}`) : '';
        const stageTitle = [
          t(stage.labelKey),
          outcomeLabel,
          stage.key === 'extractSubtitle' ? missedSpeechTitle : undefined,
          stage.key === 'translateSubtitle'
            ? translationFailureTitle
            : undefined,
          summarizeTitle,
          manuscriptTitle,
        ]
          .filter(Boolean)
          .join(' · ');
        return (
          <span className="inline-flex items-center gap-1" key={stage.key}>
            {index > 0 && <ChevronRight className="h-3 w-3 text-faint" />}
            <span
              data-testid="rail-chip"
              data-status={status}
              data-outcome={outcome}
              aria-label={stageTitle}
              className={cn(
                'inline-flex items-center gap-1 text-xs whitespace-nowrap',
                status === 'pending' && 'text-faint',
                status === 'loading' && 'text-primary font-medium',
                status === 'done' &&
                  (stageWarning ? 'text-warning' : 'text-success'),
                status === 'error' && 'text-destructive font-medium',
              )}
              title={stageTitle}
            >
              {/* 每种状态都占同样大小的图标位：阶段推进时标签不会左右跳动 */}
              {status === 'pending' && <Circle className="h-3 w-3" />}
              {status === 'loading' && (
                <Loader2 className="h-3 w-3 animate-spin" />
              )}
              {status === 'done' &&
                (stageWarning ? (
                  <CircleAlert className="h-3 w-3" />
                ) : outcome === 'reused' ? (
                  <RotateCcw className="h-3 w-3" aria-hidden="true" />
                ) : outcome === 'not_applicable' ? (
                  <Minus className="h-3 w-3" aria-hidden="true" />
                ) : (
                  <CheckCircle2 className="h-3 w-3" />
                ))}
              {status === 'error' && <CircleAlert className="h-3 w-3" />}
              {stage.key === 'extractSubtitle' &&
              status === 'loading' &&
              file.speechReviewStage
                ? t('row.speechReviewing')
                : t(stage.labelKey)}
              {stage.key === 'extractSubtitle' && status === 'done' ? (
                <SpeechReviewBadge file={file} />
              ) : null}
              {status === 'done' && manuscriptSummary && (
                <span className="text-[10px]">
                  {manuscriptSummary.replacedCues}/{manuscriptSummary.totalCues}
                </span>
              )}
              {status === 'loading' &&
                stage.key === 'extractSubtitle' &&
                file.whisperBackend && (
                  <span className="text-[10px] px-1 rounded bg-muted text-muted-foreground">
                    {file.whisperBackend}
                  </span>
                )}
              {stage.key === 'extractSubtitle' && missedSpeechSummary?.count ? (
                <span
                  className="inline-flex items-center gap-0.5 text-warning"
                  title={missedSpeechTitle}
                >
                  <CircleAlert className="h-3 w-3" />
                  <span className="text-[10px]">
                    {missedSpeechSummary.count}
                  </span>
                </span>
              ) : null}
              {stage.key === 'translateSubtitle' &&
              translationFailureCount > 0 ? (
                <span
                  className="inline-flex items-center gap-0.5 text-warning"
                  title={translationFailureTitle}
                >
                  <CircleAlert className="h-3 w-3" />
                  <span className="text-[10px]">{translationFailureCount}</span>
                </span>
              ) : null}
            </span>
          </span>
        );
      })}
    </div>
  );
}

const TaskRowList: React.FC<TaskRowListProps> = ({
  inputsLocked = false,
  files,
  typeDef,
  formData,
  taskStatus,
  manuscriptPool,
  onProofread,
  onDelete,
  onRetry,
  onReleaseGate,
  onInspectDubbing,
  onAssignManuscript,
  onImport,
  onImportFolder,
  scrollElementRef,
}) => {
  const { t } = useTranslation('tasks');
  const virtual = files.length >= 50 && Boolean(scrollElementRef);
  // Stable keys preserve measurements across progress snapshots, while still
  // invalidating them when files are inserted, removed or reordered.
  const keySignature = JSON.stringify(files.map((file) => file.uuid));
  const getItemKey = useMemo(() => {
    const keys = files.map((file) => file.uuid);
    return (index: number) => keys[index] ?? index;
  }, [keySignature]);
  const virtualizer = useVirtualizer({
    enabled: virtual,
    count: files.length,
    getScrollElement: () => scrollElementRef?.current ?? null,
    getItemKey,
    estimateSize: () => 112,
    gap: 8,
    overscan: 5,
  });
  const queueBusy =
    inputsLocked ||
    taskStatus === 'running' ||
    taskStatus === 'paused' ||
    taskStatus === 'cancelling';

  // 单文件 ETA：记录当前 loading 阶段首次观察到的时间与进度，按速率粗估剩余
  const etaRef = useRef<
    Record<string, { stage: string; t0: number; p0: number }>
  >({});

  const getEtaMinutes = (file: any, stages: StageDef[]): number | null => {
    const uuid = file?.uuid;
    if (!uuid) return null;
    const loadingStage = stages.find(
      (s) => getStageStatus(file, s.key) === 'loading',
    );
    if (!loadingStage) {
      delete etaRef.current[uuid];
      return null;
    }
    const percent = Number(file?.[`${loadingStage.key}Progress`] || 0);
    const rec = etaRef.current[uuid];
    if (!rec || rec.stage !== loadingStage.key || percent < rec.p0) {
      etaRef.current[uuid] = {
        stage: loadingStage.key,
        t0: Date.now(),
        p0: percent,
      };
      return null;
    }
    const dp = percent - rec.p0;
    // 至少观察到 5 个百分点的推进才给估算，避免初期乱跳
    if (dp < 5 || percent >= 100) return null;
    const elapsed = Date.now() - rec.t0;
    if (elapsed <= 0) return null;
    return ((elapsed / dp) * (100 - percent)) / 60000;
  };

  const handleImport = () => {
    if (onImport) {
      onImport();
      return;
    }
    const fileType =
      typeDef.accepts === 'subtitle'
        ? 'srt'
        : typeDef.needsModel
          ? 'media-and-manuscript'
          : 'media';
    window?.ipc?.send('openDialog', { dialogType: 'openDialog', fileType });
  };

  const handleImportFolder = () => {
    if (onImportFolder) {
      onImportFolder();
      return;
    }
    const fileType =
      typeDef.accepts === 'subtitle'
        ? 'srt'
        : typeDef.needsModel
          ? 'media-and-manuscript'
          : 'media';
    window?.ipc?.send('openDialog', {
      dialogType: 'openDialog',
      fileType,
      directory: true,
    });
  };

  const handleOpenFolder = (file: any) => {
    const filePath = getRevealPath(file);
    if (filePath) {
      window?.ipc?.invoke('subtitleMerge:openOutputFolder', { filePath });
    }
  };

  if (!files.length) {
    // 空态：统一三步引导（P0 动线统一，与配音/合成页同形态）
    const subtitleInput = typeDef.accepts === 'subtitle';
    const canAcceptManuscript = !subtitleInput && Boolean(typeDef.needsModel);
    return (
      <div
        className="h-[380px] cursor-pointer rounded-lg border-2 border-dashed border-border-strong transition-colors hover:border-primary/50"
        onClick={handleImport}
      >
        <StepGuide
          steps={[
            {
              icon: FileUp,
              title: t('empty.step1'),
              desc: subtitleInput
                ? t('empty.subtitleFormats')
                : canAcceptManuscript
                  ? t('empty.mediaAndManuscriptFormats')
                  : t('empty.mediaFormats'),
            },
            {
              icon: Settings2,
              title: t('empty.step2'),
              desc: t('empty.step2Desc'),
            },
            {
              icon: Play,
              title: t('empty.step3'),
              desc: t('empty.step3Desc'),
            },
          ]}
          actions={
            <div className="flex flex-col items-center gap-2">
              {Boolean(canAcceptManuscript && manuscriptPool?.length) && (
                <div className="flex items-center gap-1.5 rounded-full bg-primary/10 px-3 py-1 text-xs font-medium text-primary">
                  <FileText className="h-3.5 w-3.5" />
                  <span>
                    {t('manuscript.emptyWaitingVideos', {
                      count: manuscriptPool!.length,
                    })}
                  </span>
                </div>
              )}
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button
                  onClick={(e) => {
                    e.stopPropagation();
                    handleImport();
                  }}
                >
                  <FileUp className="h-4 w-4" />
                  {t('import')}
                </Button>
                <Button
                  variant="outline"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleImportFolder();
                  }}
                >
                  <FolderOpen className="h-4 w-4" />
                  {t('importFolder')}
                </Button>
              </div>
            </div>
          }
          dropHint={
            subtitleInput
              ? t('empty.dragSubtitle')
              : canAcceptManuscript
                ? t('empty.dragMediaAndManuscript')
                : t('empty.dragMedia')
          }
        />
      </div>
    );
  }

  return (
    <div
      data-testid="task-list"
      className={virtual ? 'relative' : 'space-y-2'}
      style={virtual ? { height: virtualizer.getTotalSize() } : undefined}
    >
      {(virtual
        ? virtualizer
            .getVirtualItems()
            .map((item) => ({ file: files[item.index], item }))
        : files.map((file) => ({ file, item: null }))
      ).map(({ file, item }) => {
        const stages = getFileStages(file, typeDef, formData);
        const rail = getFileRail(file, typeDef, formData);
        const dockedGate = getDockedGate(file, formData);
        const status = getTaskDisplayStatus(
          file,
          stages,
          taskStatus,
          dockedGate,
        );
        const percent = getFilePercent(file, stages);
        const failed = hasFileError(file, stages);
        const rawError = failed ? getFileError(file, stages) : '';
        const errorMsg = formatTaskMessage(
          rawError,
          t,
          file?.translationFailures?.length || 0,
        );
        const warningMsg = formatTaskMessage(
          getFileWarning(file, stages),
          t,
          file?.translationFailures?.length || 0,
        );
        const missedSpeechWarning = file?.missedSpeechSummary?.count
          ? t('row.missedSpeechWarning', {
              count: file.missedSpeechSummary.count,
              level: t(
                `row.missedSpeechLevel.${file.missedSpeechSummary.highestLevel || 'low'}`,
              ),
            })
          : '';
        const translationFailureWarning =
          !failed && file?.translationFailures?.length
            ? t('row.translationFailureWarning', {
                count: file.translationFailures.length,
              })
            : '';
        const displayWarning = Array.from(
          new Set(
            [warningMsg, missedSpeechWarning, translationFailureWarning].filter(
              Boolean,
            ),
          ),
        ).join(' · ');
        const tone = getRowTone(status.state, failed, Boolean(displayWarning));
        const started = stages.some(
          (s) => getStageStatus(file, s.key) !== 'pending',
        );
        const meta = [
          formatBytes(file?.fileSize),
          formatMediaDuration(file?.duration),
        ]
          .filter(Boolean)
          .join(' · ');
        const etaMinutes = getEtaMinutes(file, stages);
        const proofreadUnavailableReason = getProofreadUnavailableReason(
          file,
          typeDef,
        );
        const proofreadDisabled =
          !isProofreadReady(file, typeDef, formData) ||
          proofreadUnavailableReason !== null;
        const proofreadTooltip =
          proofreadUnavailableReason === 'txt'
            ? t('row.proofreadTxtUnsupported')
            : t('row.proofread');

        return (
          <div
            key={file?.uuid}
            data-index={item?.index}
            ref={item ? virtualizer.measureElement : undefined}
            style={
              item
                ? {
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${item.start}px)`,
                  }
                : undefined
            }
            data-testid="task-row"
            data-tone={tone}
            data-state={status.state}
            className={cn(
              'group rounded-lg border bg-card px-3 py-2.5 transition-colors hover:bg-muted/40',
              ROW_TONE_BORDER[tone],
            )}
          >
            <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_160px_64px_auto] items-center gap-x-3 gap-y-2">
              <div className="flex items-center gap-1.5 min-w-0 flex-1">
                <button
                  type="button"
                  aria-label={t('row.remove')}
                  className="flex-shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring rounded transition-opacity text-muted-foreground hover:text-destructive disabled:cursor-not-allowed disabled:opacity-0 disabled:group-hover:opacity-30 disabled:hover:text-muted-foreground"
                  disabled={queueBusy}
                  onClick={() => onDelete(file?.uuid)}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
                <TaskFileName file={file} className="text-sm font-medium" />
                {file?.embeddedSubtitle && (
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="flex-shrink-0 text-primary">
                          <Captions className="h-3.5 w-3.5" />
                        </span>
                      </TooltipTrigger>
                      <TooltipContent side="bottom" className="max-w-xs">
                        {t('row.embeddedSubtitle')}
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                )}
                {typeDef?.needsModel && (
                  <ManuscriptRowBadge
                    file={file}
                    formData={formData}
                    disabled={queueBusy}
                    manuscriptPool={manuscriptPool}
                    onAssignManuscript={onAssignManuscript}
                  />
                )}
                {meta && (
                  <span className="hidden md:inline text-[11px] text-muted-foreground whitespace-nowrap flex-shrink-0">
                    {meta}
                  </span>
                )}
              </div>

              <RailChips
                file={file}
                rail={rail}
                t={t}
                className="col-span-full row-start-2 pl-5"
              />

              <div className="flex items-center gap-2 w-[160px] flex-shrink-0">
                <Progress
                  value={percent}
                  className="h-1.5"
                  indicatorClassName={ROW_TONE_BAR[tone]}
                />
                <span className="text-[11px] tabular-nums text-muted-foreground w-[34px] text-right">
                  {started ? `${percent}%` : '--'}
                </span>
              </div>
              {/* 固定宽度槽位：某行开始计时不会把它的进度条推向别的行 */}
              <span
                data-testid="task-eta"
                className="w-16 shrink-0 whitespace-nowrap text-right text-[11px] text-muted-foreground"
              >
                {etaMinutes != null &&
                  (etaMinutes < 1
                    ? t('meta.etaLessMin')
                    : t('meta.etaMin', { min: Math.ceil(etaMinutes) }))}
              </span>

              <div className="flex items-center gap-1 flex-shrink-0">
                {/* 停靠在检查点：校对/检查配音 + 放行 */}
                {dockedGate && (
                  <>
                    {dockedGate.key === 'subtitleGate' ? (
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-7 text-xs gap-1 border-warning/50 text-warning hover:text-warning"
                        onClick={() => onProofread(file)}
                      >
                        <Edit2 className="h-3 w-3" />
                        {t('gate.review')}
                      </Button>
                    ) : (
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-7 text-xs gap-1 border-warning/50 text-warning hover:text-warning"
                        onClick={() => onInspectDubbing?.(file)}
                      >
                        <AudioLines className="h-3 w-3" />
                        {t('gate.inspectDubbing')}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      className="h-7 text-xs gap-1"
                      onClick={() =>
                        onReleaseGate?.(
                          file,
                          dockedGate.key === 'subtitleGate'
                            ? 'subtitle'
                            : 'dubbing',
                        )
                      }
                    >
                      <Play className="h-3 w-3" />
                      {t('gate.release')}
                    </Button>
                  </>
                )}
                {failed &&
                  file.dubbingSessionId &&
                  onInspectDubbing &&
                  !dockedGate && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-7 gap-1 text-xs"
                      disabled={queueBusy}
                      onClick={() => onInspectDubbing(file)}
                    >
                      <AudioLines className="h-3 w-3" />
                      {t('gate.inspectDubbing')}
                    </Button>
                  )}
                {failed && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 text-xs gap-1"
                    disabled={queueBusy}
                    onClick={() => onRetry(file)}
                  >
                    <RotateCcw className="h-3 w-3" />
                    {t('row.retry')}
                  </Button>
                )}
                {/* 字幕检查点的「校对」按钮就是同一个动作，不再并排放第二个铅笔图标 */}
                {dockedGate?.key !== 'subtitleGate' && (
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="inline-flex">
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7"
                            aria-label={t('row.proofread')}
                            disabled={proofreadDisabled}
                            onClick={() => onProofread(file)}
                          >
                            <Edit2 className="h-3.5 w-3.5" />
                          </Button>
                        </span>
                      </TooltipTrigger>
                      <TooltipContent className="max-w-[280px]">
                        {proofreadTooltip}
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                )}
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        aria-label={t('row.openFolder')}
                        onClick={() => handleOpenFolder(file)}
                      >
                        <FolderOpen className="h-3.5 w-3.5" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>{t('row.openFolder')}</TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              </div>
            </div>

            <TaskActivityDetails
              // 状态文字对齐文件名（跳过 ✕ 按钮占位），箭头对齐右侧操作图标
              className="pl-5 pr-1.5"
              activity={file.taskActivity}
              state={status.state}
              stage={status.stage}
              statusText={
                errorMsg ||
                t(`activity.status.${status.state}`, {
                  stage: status.labelKey ? t(status.labelKey) : '',
                })
              }
              warning={displayWarning}
              progress={
                file.taskActivity?.stage
                  ? file[`${file.taskActivity.stage}Progress`]
                  : undefined
              }
            />
          </div>
        );
      })}
    </div>
  );
};

export default TaskRowList;
