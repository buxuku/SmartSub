import type { IFiles } from '../../types';
import type { TaskRun } from '../../types/taskRun';
import type { TaskTypeDef } from './taskTypes';
import type { ValidationReadyResult } from './taskReadiness';

const COMPATIBLE_MEDIA_EXTS = new Set([
  'mp4',
  'avi',
  'mov',
  'mkv',
  'flv',
  'wmv',
  'webm',
  'mp3',
  'wav',
  'ogg',
  'aac',
  'wma',
  'flac',
  'm4a',
  'aiff',
  'ape',
  'opus',
  'ac3',
  'amr',
  'au',
  'mid',
  '3gp',
  'asf',
  'rm',
  'rmvb',
  'vob',
  'ts',
  'mts',
  'm2ts',
]);

const COMPATIBLE_SUBTITLE_EXTS = new Set([
  'srt',
  'vtt',
  'ass',
  'ssa',
  'lrc',
  'txt',
]);

export function isMidRunFileCompatible(
  filePath: string | undefined,
  accepts: TaskTypeDef['accepts'],
): boolean {
  if (!filePath) return false;
  const match = /\.([^.\\/]+)$/.exec(filePath.trim());
  const ext = match ? match[1].toLowerCase() : '';
  if (!ext) return false;
  return accepts === 'subtitle'
    ? COMPATIBLE_SUBTITLE_EXTS.has(ext)
    : COMPATIBLE_MEDIA_EXTS.has(ext);
}

export function partitionMidRunAppendFiles(
  existingFiles: ReadonlyArray<{ fileId: string; filePath: string }>,
  incomingFiles: readonly IFiles[],
  accepts: TaskTypeDef['accepts'],
): {
  validNewFiles: IFiles[];
  skippedDuplicates: number;
  rejectedIncompatible: number;
} {
  const seenIds = new Set(existingFiles.map((f) => f.fileId));
  const seenPaths = new Set(existingFiles.map((f) => f.filePath));
  const validNewFiles: IFiles[] = [];
  let skippedDuplicates = 0;
  let rejectedIncompatible = 0;

  for (const file of incomingFiles) {
    if (!file?.uuid || !file.filePath) {
      rejectedIncompatible++;
      continue;
    }
    if (!isMidRunFileCompatible(file.filePath, accepts)) {
      rejectedIncompatible++;
      continue;
    }
    if (seenIds.has(file.uuid) || seenPaths.has(file.filePath)) {
      skippedDuplicates++;
      continue;
    }
    seenIds.add(file.uuid);
    seenPaths.add(file.filePath);
    validNewFiles.push(file);
  }

  return { validNewFiles, skippedDuplicates, rejectedIncompatible };
}

export interface AppendFilesResponse {
  run: TaskRun;
  addedFileIds: string[];
  skippedDuplicates: number;
  rejectedIncompatible: number;
}

export interface EnqueueMidRunAppendParams {
  projectId: string;
  currentRun: TaskRun;
  typeDef: TaskTypeDef;
  incomingFiles: readonly IFiles[];
  validateStart: (files: IFiles[]) => Promise<ValidationReadyResult>;
  requestConsent: (
    needsTranscription: boolean,
    engine?: string,
  ) => Promise<boolean>;
  invokeAppend: (payload: {
    projectId: string;
    expectedRunId: string;
    files: IFiles[];
  }) => Promise<AppendFilesResponse>;
  onInvalid?: (readiness: ValidationReadyResult) => void;
  onAdded?: (res: AppendFilesResponse) => void;
  onDuplicates?: (count: number) => void;
  onIncompatible?: (count: number) => void;
  onError?: (error: unknown) => void;
}

export async function enqueueMidRunAppendFiles({
  projectId,
  currentRun,
  typeDef,
  incomingFiles,
  validateStart,
  requestConsent,
  invokeAppend,
  onInvalid,
  onAdded,
  onDuplicates,
  onIncompatible,
  onError,
}: EnqueueMidRunAppendParams): Promise<AppendFilesResponse | null> {
  if (!projectId || !currentRun || !incomingFiles?.length) return null;

  const { validNewFiles, skippedDuplicates, rejectedIncompatible } =
    partitionMidRunAppendFiles(
      currentRun.files.map((f) => ({
        fileId: f.fileId,
        filePath: f.input.filePath,
      })),
      incomingFiles,
      typeDef.accepts,
    );

  if (validNewFiles.length === 0) {
    if (skippedDuplicates > 0) onDuplicates?.(skippedDuplicates);
    if (rejectedIncompatible > 0) onIncompatible?.(rejectedIncompatible);
    return null;
  }

  try {
    const readiness = await validateStart(validNewFiles);
    if (!readiness.valid) {
      onInvalid?.(readiness);
      return null;
    }

    const consented = await requestConsent(
      readiness.needsTranscription,
      currentRun.config?.transcriptionEngine,
    );
    if (!consented) return null;

    const res = await invokeAppend({
      projectId,
      expectedRunId: currentRun.runId,
      files: validNewFiles,
    });
    if (res?.addedFileIds?.length > 0) onAdded?.(res);
    const totalDupes = skippedDuplicates + (res?.skippedDuplicates || 0);
    const totalRejected =
      rejectedIncompatible + (res?.rejectedIncompatible || 0);
    if (totalDupes > 0) onDuplicates?.(totalDupes);
    if (totalRejected > 0) onIncompatible?.(totalRejected);
    return res;
  } catch (error) {
    onError?.(error);
    return null;
  }
}
