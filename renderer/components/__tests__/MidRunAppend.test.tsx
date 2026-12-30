import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { enqueueMidRunAppendFiles } from '../../lib/midRunAppend';
import TaskControls from '../TaskControls';
import useIpcCommunication from '../../hooks/useIpcCommunication';
import { TASK_TYPES, type TaskTypeValue } from '../../lib/taskTypes';
import type { IFiles } from '../../../types';
import type { TaskRun } from '../../../types/taskRun';

jest.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

const makeFile = (uuid: string, filePath: string, extra: Partial<IFiles> = {}) =>
  ({
    uuid,
    filePath,
    fileName: filePath.split('/').pop()?.replace(/\.[^.]+$/, '') || uuid,
    fileExtension: filePath.slice(filePath.lastIndexOf('.')),
    directory: '/media',
    ...extra,
  }) as IFiles;

const makeRun = (
  status: TaskRun['status'],
  files: IFiles[],
  taskType: TaskTypeValue = 'generateAndTranslate',
): TaskRun => ({
  schemaVersion: 1,
  projectId: 'proj-1',
  runId: 'run-1',
  requestId: 'req-1',
  requestFingerprint: 'fp-1',
  revision: 1,
  status,
  createdAt: 1,
  updatedAt: 1,
  config: {
    taskType,
    transcriptionEngine: 'cloud',
    model: 'whisper-1',
  },
  resolvedConfig: {},
  commands: {},
  files: files.map((file) => ({
    fileId: file.uuid,
    input: file,
    projection: file,
    stages: {},
  })),
});

describe('Mid-run append and terminal start submission', () => {
  const typeDef = TASK_TYPES.find((t) => t.taskType === 'generateAndTranslate')!;
  const generateOnlyTypeDef = TASK_TYPES.find((t) => t.taskType === 'generateOnly')!;

  test('a new file selection after switching projects targets only the visible run', async () => {
    const listeners = new Map<string, (files: IFiles[]) => void>();
    window.ipc = {
      on: (event, fn) => {
        listeners.set(event, fn);
        return () => listeners.delete(event);
      },
    } as any;
    const invokeAppend = jest.fn().mockResolvedValue({ addedFileIds: ['new'] });
    function Picker({ projectId }: { projectId: string }) {
      const [, setFiles] = React.useState<IFiles[]>([]);
      const run = {
        ...makeRun('running', [makeFile('old', '/' + projectId + '.mp4')]),
        projectId,
        runId: 'run-' + projectId,
      };
      useIpcCommunication(setFiles, (incomingFiles) => {
        void enqueueMidRunAppendFiles({
          projectId,
          currentRun: run,
          typeDef,
          incomingFiles,
          validateStart: jest.fn().mockResolvedValue({ valid: true }),
          requestConsent: jest.fn().mockResolvedValue(true),
          invokeAppend,
        });
      }, projectId);
      return null;
    }
    const { rerender } = render(<Picker projectId="a" />);
    rerender(<Picker projectId="b" />);
    const fresh = makeFile('new', '/a.mp4');
    await act(async () => {
      listeners.get('file-selected')!([makeFile('duplicate', '/b.mp4'), fresh]);
    });
    expect(invokeAppend).toHaveBeenCalledTimes(1);
    expect(invokeAppend).toHaveBeenCalledWith({
      projectId: 'b', expectedRunId: 'run-b', files: [fresh],
    });
  });

  test('refusing cloud upload consent blocks taskRuns:appendFiles completely', async () => {
    const invokeAppend = jest.fn();
    const requestConsent = jest.fn().mockResolvedValue(false);
    const validateStart = jest.fn().mockResolvedValue({
      valid: true,
      errors: [],
      needsTranscription: true,
      refine: {
        valid: true,
        isRefineActive: false,
        feature: null,
        setting: '',
        isFollow: false,
        provider: null,
      },
    });
    const run = makeRun('running', [makeFile('f0', '/media/a.mp4')]);

    const res = await enqueueMidRunAppendFiles({
      projectId: 'proj-1',
      currentRun: run,
      typeDef,
      incomingFiles: [makeFile('f1', '/media/b.mp4')],
      validateStart,
      requestConsent,
      invokeAppend,
    });

    expect(res).toBeNull();
    expect(validateStart).toHaveBeenCalledTimes(1);
    expect(requestConsent).toHaveBeenCalledWith(true, 'cloud');
    expect(invokeAppend).not.toHaveBeenCalled();
  });

  test('confirming consent appends only compatible non-duplicate files', async () => {
    const invokeAppend = jest.fn().mockImplementation(async (payload) => ({
      run: makeRun('running', [
        makeFile('f0', '/media/a.mp4'),
        ...payload.files,
      ]),
      addedFileIds: payload.files.map((f: IFiles) => f.uuid),
      skippedDuplicates: 0,
      rejectedIncompatible: 0,
    }));
    const onDuplicates = jest.fn();
    const onIncompatible = jest.fn();
    const run = makeRun('running', [makeFile('f0', '/media/a.mp4')]);

    const res = await enqueueMidRunAppendFiles({
      projectId: 'proj-1',
      currentRun: run,
      typeDef,
      incomingFiles: [
        makeFile('f0', '/media/a.mp4'),
        makeFile('bad', '/media/notes.srt'),
        makeFile('f1', '/media/b.wav'),
      ],
      validateStart: async () => ({
        valid: true,
        errors: [],
        needsTranscription: true,
        refine: {
          valid: true,
          isRefineActive: false,
          feature: null,
          setting: '',
          isFollow: false,
          provider: null,
        },
      }),
      requestConsent: async () => true,
      invokeAppend,
      onDuplicates,
      onIncompatible,
    });

    expect(invokeAppend).toHaveBeenCalledTimes(1);
    expect(invokeAppend.mock.calls[0][0].files.map((f: IFiles) => f.uuid)).toEqual([
      'f1',
    ]);
    expect(onDuplicates).toHaveBeenCalledWith(1);
    expect(onIncompatible).toHaveBeenCalledWith(1);
    expect(res?.addedFileIds).toEqual(['f1']);
  });

  test('TaskControls uses start label when preferStartLabel=true and submits terminal runs via submitTask preserving edited manuscript', async () => {
    const origIpc = (window as any).ipc;
    const f0Edited = makeFile('f0', '/media/a.mp4', {
      manuscriptPath: '/scripts/updated.txt',
      manuscriptName: 'updated',
    });
    const f1New = makeFile('f1', '/media/b.mp4');
    const completedRun = makeRun(
      'succeeded',
      [makeFile('f0', '/media/a.mp4')],
      'generateOnly',
    );
    const calls: Array<{ channel: string; payload: any }> = [];

    (window as any).ipc = {
      on: jest.fn(() => () => {}),
      invoke: jest.fn(async (channel: string, payload: any) => {
        calls.push({ channel, payload });
        if (channel === 'getTaskStatus') return 'succeeded';
        if (channel === 'taskRuns:get') return completedRun;
        if (channel === 'getSettings') return { cloudUploadConsent: true };
        if (channel === 'getSystemInfo')
          return { modelsInstalled: ['tiny'], fasterWhisperModelsInstalled: [] };
        if (channel === 'getTranslationProviders') return [];
        if (channel === 'getAsrProviders') return [];
        if (channel === 'checkFileExists') return { exists: true };
        if (channel === 'probeEmbeddedSubtitles') return [];
        if (channel === 'submitTask')
          return {
            success: true,
            projectId: payload.projectId,
            requestId: payload.requestId,
            acceptedFileUuids: payload.files.map((f: IFiles) => f.uuid),
          };
        return null;
      }),
    };

    try {
      await act(async () => {
        render(
          <TaskControls
            files={[f0Edited, f1New]}
            formData={{
              taskType: 'generateOnly',
              transcriptionEngine: 'builtin',
              model: 'tiny',
            }}
            typeDef={generateOnlyTypeDef}
            projectId="proj-1"
            preferStartLabel={true}
            promptEmbeddedSubtitles={false}
          />,
        );
      });

      const button = screen.getByRole('button', { name: 'home:startTask' });
      expect(button).toBeTruthy();

      await act(async () => {
        fireEvent.click(button);
      });

      const appendCalls = calls.filter((c) => c.channel === 'taskRuns:appendFiles');
      const submitCalls = calls.filter((c) => c.channel === 'submitTask');
      expect(appendCalls).toHaveLength(0);
      expect(submitCalls).toHaveLength(1);
      expect(submitCalls[0].payload.files.map((f: IFiles) => f.uuid)).toEqual([
        'f0',
        'f1',
      ]);
      expect(submitCalls[0].payload.files[0].manuscriptPath).toBe(
        '/scripts/updated.txt',
      );
    } finally {
      (window as any).ipc = origIpc;
    }
  });

  test('cancelled run with added file shows restart/start flow via submitTask without calling appendFiles', async () => {
    const origIpc = (window as any).ipc;
    const f0 = makeFile('f0', '/media/a.mp4');
    const f1 = makeFile('f1', '/media/b.mp4');
    const cancelledRun = makeRun('cancelled', [f0], 'generateOnly');
    const calls: Array<{ channel: string; payload: any }> = [];

    (window as any).ipc = {
      on: jest.fn(() => () => {}),
      invoke: jest.fn(async (channel: string, payload: any) => {
        calls.push({ channel, payload });
        if (channel === 'getTaskStatus') return 'cancelled';
        if (channel === 'taskRuns:get') return cancelledRun;
        if (channel === 'getSettings') return { cloudUploadConsent: true };
        if (channel === 'getSystemInfo')
          return { modelsInstalled: ['tiny'], fasterWhisperModelsInstalled: [] };
        if (channel === 'getTranslationProviders') return [];
        if (channel === 'getAsrProviders') return [];
        if (channel === 'checkFileExists') return { exists: true };
        if (channel === 'probeEmbeddedSubtitles') return [];
        if (channel === 'submitTask')
          return {
            success: true,
            projectId: payload.projectId,
            requestId: payload.requestId,
            acceptedFileUuids: payload.files.map((f: IFiles) => f.uuid),
          };
        return null;
      }),
    };

    try {
      await act(async () => {
        render(
          <TaskControls
            files={[f0, f1]}
            formData={{
              taskType: 'generateOnly',
              transcriptionEngine: 'builtin',
              model: 'tiny',
            }}
            typeDef={generateOnlyTypeDef}
            projectId="proj-1"
            preferStartLabel={true}
            promptEmbeddedSubtitles={false}
          />,
        );
      });

      const button = screen.getByRole('button', { name: 'home:restartTask' });
      expect(button).toBeTruthy();

      await act(async () => {
        fireEvent.click(button);
      });

      expect(
        calls.filter((c) => c.channel === 'taskRuns:appendFiles'),
      ).toHaveLength(0);
      expect(calls.filter((c) => c.channel === 'submitTask')).toHaveLength(1);
    } finally {
      (window as any).ipc = origIpc;
    }
  });
});
