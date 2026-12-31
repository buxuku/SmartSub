// 必须是第一个 import：放大 libuv 线程池（首个异步 I/O 后定型，不可再改）
import './helpers/uvThreadPool';
import './helpers/stdio';
import { backgroundOnly } from './automation/bootstrap';
import {
  recoverTaskStorageMigration,
  setupTaskStorageHandlers,
  cleanTaskStorage,
  taskRunMigration,
} from './helpers/taskRuns/storageRuntime';
import { setupModelDiscoveryHandlers } from './helpers/ipcModelDiscoveryHandlers';
import { createWindowPort } from './automation/events';
import { startAutomationServer } from './automation/server';
import { AutomationService } from './automation/service';
import { setupAssistantHandlers } from './assistant/ipc';
import { setupMcpConfigHandlers } from './automation/mcpSetup';

// 在最开始加载环境变量（仅开发模式；路径相对 app/ 编译产物）
if (process.env.NODE_ENV !== 'production') {
  require('dotenv').config({
    path: require('path').join(__dirname, '../../.env.development.local'),
  });
}

import path from 'path';
import { app, dialog, protocol } from 'electron';
import serve from 'electron-serve';
import { createWindow } from './helpers/create-window';
import { setupIpcHandlers } from './helpers/ipcHandlers';
import { setupTaskProcessor } from './helpers/taskProcessor';
import { setupSystemInfoManager } from './helpers/systemInfoManager';
import { setupStoreHandlers, store, logMessage } from './helpers/storeManager';
import { setupTaskManager } from './helpers/taskManager';
import { setAutomationReclaimer } from './helpers/taskDataReclaim';
import {
  initializeTaskRuns,
  flushTaskRunProgress,
} from './helpers/taskRuns/runtime';
import {
  initializeWorkItemStore,
  flushWorkItemStore,
} from './helpers/workItemStore';
import { setupWorkItemHandlers } from './helpers/workItemHandlers';
import { setupRecipeHandlers } from './helpers/ipcRecipeHandlers';
import { setupGlossaryHandlers } from './helpers/ipcGlossaryHandlers';
import { setupDiagnosticsHandlers } from './helpers/ipcDiagnosticsHandlers';
import { setupAutoUpdater } from './helpers/updater';
import {
  initCrashDiagnostics,
  markCrashMonitorShuttingDown,
} from './helpers/crash/crashReporting';
import { markCleanExit } from './helpers/crash/runLifecycle';
import { setupAppMenu } from './helpers/menu';
import {
  setupWindowCloseBehavior,
  markQuitting,
  getIsQuitting,
  confirmUnsavedWindows,
} from './helpers/windowClose';
import { setupRendererRecovery } from './helpers/rendererRecovery';
import { setupParameterHandlers } from './helpers/ipcParameterHandlers';
import { setupProofreadHandlers } from './helpers/ipcProofreadHandlers';
import { setupSubtitleMergeHandlers } from './helpers/ipcSubtitleMergeHandlers';
import { setupDubbingHandlers } from './helpers/ipcDubbingHandlers';
import { setupPipelineHandlers } from './helpers/ipcPipelineHandlers';
import { setupVoiceCloneHandlers } from './helpers/ipcVoiceCloneHandlers';
import { setupVideoDownloadHandlers } from './helpers/ipcVideoDownloadHandlers';
import {
  setupToolboxHandlers,
  shutdownToolboxProcesses,
} from './helpers/toolbox/ipcToolboxHandlers';
import { shutdownVideoDownloads } from './helpers/videoDownload/scheduler';
import { configurationManager } from './service/configurationManager';
import {
  registerAddonIpcHandlers,
  setMainWindowForAddon,
} from './helpers/ipcAddonHandlers';
import {
  registerEngineIpcHandlers,
  setMainWindowForEngine,
} from './helpers/ipcEngineHandlers';
import { shutdownPythonRuntime } from './helpers/pythonRuntime';
import { maybeAutoCheckPyEngineUpdate } from './helpers/pythonRuntime/autoUpdateCheck';
import { cleanupLegacyPyEngine } from './helpers/pythonRuntime/legacyCleanup';
import { applyProxyFromSettings } from './helpers/network/proxyManager';
import { setupNetworkHandlers } from './helpers/ipcNetworkHandlers';
import { setupEmbeddedSubtitleHandlers } from './helpers/ipcEmbeddedSubtitleHandlers';
import {
  applyMacAppBranding,
  resolveAppIcon,
  setAppDisplayNameEarly,
} from './helpers/appBranding';
import {
  enumerateNvidiaGpus,
  getDevSimulationConfig,
  getGpuEnvironment,
} from './helpers/cudaUtils';
import {
  applyCudaDeviceSelection,
  resolveStartupCudaDeviceSelection,
} from './helpers/cudaDeviceSelection';
import { sanitizeSelectedCudaDevice } from '../types/gpuDevice';
import { cleanupOldLogs } from './helpers/logStorage';
import { cancelProofreadWaveforms } from './helpers/proofreadWaveform';
import {
  getHiddenNativeTitleBarOptions,
  setupWindowChromeHandlers,
} from './helpers/windowChrome';

//控制台出现中文乱码，需要去node_modules\electron\cli.js中修改启动代码页

const isProd = process.env.NODE_ENV === 'production';

// media:// 需在 webSecurity:true 下注册为 privileged scheme（必须在 app ready 之前）
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'media',
    privileges: {
      bypassCSP: true,
      stream: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
]);

/** 回退开关：SMARTSUB_LEGACY_WEB_SECURITY=true 恢复旧行为 */
const useLegacyWebSecurity =
  process.env.SMARTSUB_LEGACY_WEB_SECURITY === 'true';

// macOS 开发态：须在 ready 前设置，否则菜单栏仍显示 Electron
setAppDisplayNameEarly();

if (isProd) {
  serve({ directory: 'app' });
}

let initializing = true;
let showDesktop: (() => Promise<void>) | undefined;
let desktopRequested = !backgroundOnly;
app.on('second-instance', (_event, _argv, _cwd, data: any) => {
  if (!data?.backgroundOnly) {
    desktopRequested = true;
    void showDesktop?.();
  }
});

let runtimeShutdownDone = false;
app.on('before-quit', (event) => {
  if (!runtimeShutdownDone && !confirmUnsavedWindows()) {
    event.preventDefault();
    return;
  }
  try {
    flushTaskRunProgress();
    flushWorkItemStore();
  } catch (error) {
    event.preventDefault();
    const zh = store.get('settings')?.language === 'zh';
    dialog.showErrorBox(
      zh ? '任务状态保存失败' : 'Task state could not be saved',
      `${zh ? '退出已取消。请检查磁盘空间和目录权限后重试。' : 'Quit was cancelled. Check disk space and directory permissions, then retry.'}\n${String(error)}`,
    );
    return;
  }
  // 真退出标记集中在 windowClose 模块，close 监听据此放行
  markQuitting();
  // 退出过程中子进程被终止属于正常现象，崩溃监视器此后只记真正的崩溃
  markCrashMonitorShuttingDown();
  if (!runtimeShutdownDone) {
    event.preventDefault();
    runtimeShutdownDone = true;
    // 同步终止下载器子进程并清理 cookie 临时副本（否则子进程变孤儿继续下载）
    shutdownVideoDownloads();
    shutdownToolboxProcesses();
    cancelProofreadWaveforms();
    void shutdownPythonRuntime().finally(() => {
      // 走到这里才算“正常退出”：之后进程被收尾崩溃的话，下次启动仍能看到证据
      markCleanExit();
      app.exit(0);
    });
  } else {
    markCleanExit();
  }
});

(async () => {
  await app.whenReady();
  try {
    await recoverTaskStorageMigration();
  } catch (error) {
    dialog.showErrorBox('Task data migration', String(error));
    if (
      ['committing', 'rebinding', 'cleanup'].includes(
        taskRunMigration().journal()?.phase || '',
      )
    ) {
      app.exit(1);
      return; // incomplete publication must recover before editors open
    }
  }

  // CUDA reads CUDA_VISIBLE_DEVICES when its runtime first initializes. Apply
  // the persisted selection before any addon/utility/Python engine can start.
  const startupSettings = store.get('settings');
  const configuredCudaDevice = sanitizeSelectedCudaDevice(
    startupSettings?.selectedCudaDevice,
  );
  let startupCudaDevice = configuredCudaDevice;
  if (configuredCudaDevice) {
    const enumeration = await enumerateNvidiaGpus(3000);
    const resolution = resolveStartupCudaDeviceSelection(
      configuredCudaDevice,
      enumeration,
    );
    startupCudaDevice = resolution.selectedDevice;
    if (resolution.clearPersistedSelection) {
      store.set('settings', {
        ...startupSettings,
        selectedCudaDevice: '',
      });
      logMessage(
        `Configured CUDA GPU ${configuredCudaDevice} is no longer available; restored automatic selection`,
        'warning',
      );
    } else if (enumeration.status === 'failed') {
      logMessage(
        `Could not validate configured CUDA GPU ${configuredCudaDevice}; preserving the selection for this launch`,
        'warning',
      );
    }
  }
  applyCudaDeviceSelection(startupCudaDevice);

  applyMacAppBranding();

  const sim = getDevSimulationConfig();
  if (sim?.enabled) {
    console.log(
      `[SmartSub] CUDA dev simulation ON → platform=${sim.platform}, gpu=${sim.gpuName}`,
    );
  }

  // 注册自定义协议处理本地媒体文件
  protocol.registerFileProtocol('media', (request, callback) => {
    // 查询串仅作回放缓存击穿用（配音行重合成后同名 wav 内容已变，
    // Chromium 会按 URL 缓存媒体响应），取文件路径前剥离。
    const url = request.url.substr(8).split('?')[0]; // 移除 "media://" 部分
    try {
      const decodedUrl = decodeURIComponent(url);
      return callback({ path: decodedUrl });
    } catch (error) {
      console.error('Protocol handler error:', error);
      return callback({ error: -2 });
    }
  });

  setupStoreHandlers();
  // 崩溃事件接入应用日志，并清理过期的崩溃事件与转储（crashReporter 已在 bootstrap 中启动）
  initCrashDiagnostics(logMessage);
  // 日志已迁移到按日 JSONL 文件：清理过期文件，并移除旧版本遗留在 config.json 中的 logs 键
  void cleanupOldLogs();
  const legacyStore = store as unknown as {
    has(key: string): boolean;
    delete(key: string): void;
  };
  if (legacyStore.has('logs')) {
    legacyStore.delete('logs');
  }
  // 代理须在任何联网（providers 初始化 / 下载 / 更新检测）前生效
  applyProxyFromSettings();
  setupParameterHandlers();
  setupProofreadHandlers();
  registerAddonIpcHandlers();

  // Initialize configuration manager
  try {
    await configurationManager.initialize();
    console.log('Configuration Manager initialized');
  } catch (error) {
    console.error('Failed to initialize Configuration Manager:', error);
  }

  const settings = store.get('settings');
  const userLanguage = settings?.language || 'zh'; // 默认为中文

  let desktopWindow: Electron.BrowserWindow | undefined;
  let updaterRegistered = false;
  const mainWindow = createWindowPort(() => desktopWindow);
  const rendererUrl = isProd
    ? `app://./${userLanguage}/home/`
    : `http://localhost:${process.argv.find((arg) => /^\d+$/.test(arg)) || '8888'}/${userLanguage}/home/`;
  showDesktop = async () => {
    if (desktopWindow && !desktopWindow.isDestroyed()) {
      desktopWindow.show();
      desktopWindow.focus();
      return;
    }
    if (process.platform === 'darwin') app.dock?.show();
    desktopWindow = createWindow('main', {
      width: 1280,
      height: 900,
      minWidth: 1024,
      minHeight: 700,
      icon: resolveAppIcon(),
      ...getHiddenNativeTitleBarOptions(),
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        // 本地媒体经 media:// 协议加载；紧急回退 SMARTSUB_LEGACY_WEB_SECURITY=true
        webSecurity: !useLegacyWebSecurity,
      },
    });

    desktopWindow.webContents.on('will-navigate', (e) => {
      e.preventDefault();
    });

    // 关窗行为（macOS 智能模式 / Win·Linux 防误杀）+ Dock 激活恢复
    setupWindowCloseBehavior(desktopWindow);
    setupRendererRecovery(desktopWindow, {
      isQuitting: getIsQuitting,
      language: () => store.get('settings')?.language || userLanguage,
      showMessageBox: (window, options) =>
        dialog.showMessageBox(window, options),
    });
    setupWindowChromeHandlers(desktopWindow);
    setupAppMenu(desktopWindow);
    if (!updaterRegistered) {
      setupAutoUpdater(mainWindow);
      updaterRegistered = true;
    }
    await desktopWindow.loadURL(rendererUrl);
    if (!isProd) desktopWindow.webContents.openDevTools();
  };

  // Register every renderer dependency before the first page can invoke IPC.
  setupIpcHandlers(mainWindow);
  setupNetworkHandlers();
  setupModelDiscoveryHandlers(() => desktopWindow, rendererUrl);
  setupTaskProcessor(mainWindow);
  setupEmbeddedSubtitleHandlers();
  setupSystemInfoManager(mainWindow);
  initializeWorkItemStore();
  initializeTaskRuns();
  setupTaskStorageHandlers();
  await cleanTaskStorage();
  setupWorkItemHandlers();
  setupRecipeHandlers();
  setupGlossaryHandlers(mainWindow);
  setupDiagnosticsHandlers(mainWindow);
  setupTaskManager();
  setupSubtitleMergeHandlers(mainWindow, rendererUrl);
  setupDubbingHandlers(mainWindow);
  setupPipelineHandlers(mainWindow);
  setupVoiceCloneHandlers(mainWindow);
  setupVideoDownloadHandlers(mainWindow);
  setupToolboxHandlers(mainWindow);
  setMainWindowForAddon(mainWindow);
  registerEngineIpcHandlers();
  setMainWindowForEngine(mainWindow);
  const automationService = new AutomationService();
  // Deleting a task also removes the receipts and outputs automation kept for it.
  setAutomationReclaimer((scope) => automationService.reclaimWorkItems(scope));
  setupAssistantHandlers(automationService);
  setupMcpConfigHandlers();
  await startAutomationServer(automationService);
  if (desktopRequested) await showDesktop();
  app.on('activate', () => {
    desktopRequested = true;
    void showDesktop?.();
  });
  // 清理三层架构改造前遗留的旧 py-engine 目录/状态文件（幂等，失败静默）。
  cleanupLegacyPyEngine();
  // 启动后每日一次的节流静默检查 faster-whisper 运行时更新（非阻塞，失败静默）。
  initializing = false;
  void maybeAutoCheckPyEngineUpdate(mainWindow);
  // 后台预热 GPU/CUDA 环境检测缓存：首次探测（nvcc / nvidia-smi）较慢，提前异步完成并写入
  // 会话缓存，用户进入「引擎与模型」页时直接命中，避免首屏等待。非阻塞，失败静默。
  void getGpuEnvironment().catch(() => {});
})();

app.on('window-all-closed', () => {
  if (initializing) return;
  // macOS 惯例：关窗不退出（任务保活），其余平台正常退出
  if (process.platform !== 'darwin') {
    if (!backgroundOnly) app.quit();
  }
});
