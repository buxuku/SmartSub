/**
 * cudaUtils 的接线：Windows 上 getGpuEnvironment() 只走单个 PowerShell 探测、绝不调用
 * systeminformation.graphics()；并发的调用共享同一次探测；探测失败时降级，并把原因写进日志。
 *
 * gpuEnumeration / singleFlightCache 自身的逻辑在各自的单测里验证。这里验证的是它们真的被
 * cudaUtils 用上了——以后谁把 si.graphics() 重新接回 Windows 的路径，这个测试会失败。
 *
 * cudaUtils 依赖 electron（经 storeManager / utils），所以沿用仓库里其他测试的办法：
 * 拦截 require，把这几个依赖换成桩；保留真实的 gpuEnumeration / singleFlightCache，模拟 nvidia-smi 输出。
 * 平台用 process.platform 伪装成 win32 / darwin，因此这个测试在任何系统上都能跑，
 * 也不会真的去起 PowerShell（run 被换成了可控的桩）。
 */
import Module from 'node:module';
import { promisify } from 'node:util';
import { applyCudaDeviceSelection } from '../../main/helpers/cudaDeviceSelection';
import os from 'node:os';
import { assert, finish, test } from './testkit';

type Loader = (
  this: unknown,
  request: string,
  parent: { filename?: string } | null,
  isMain: boolean,
) => unknown;
const moduleInternals = Module as unknown as { _load: Loader };
const originalLoad = moduleInternals._load;

interface RunCall {
  file: string;
  args: string[];
  timeoutMs: number;
}
type Graphics = {
  controllers: Array<{ model?: string; vendor?: string }>;
};

// —— 桩的状态：每个用例开始前重置 ——
let smi = new Map<string, string>();
let graphicsCalls = 0;
let runCalls: RunCall[] = [];
let logs: Array<{ level: string; message: string }> = [];
let graphicsImpl: () => Promise<Graphics> = async () => ({ controllers: [] });
let runImpl: (call: RunCall) => Promise<string> = async () => '';

function resetStubs() {
  smi.clear();
  graphicsCalls = 0;
  runCalls = [];
  logs = [];
  graphicsImpl = async () => ({ controllers: [] });
  runImpl = async () => '';
}

moduleInternals._load = function (request, parent, isMain) {
  // 只替换 cudaUtils 自己的依赖，别的模块要同名的相对路径时不受影响
  if (parent?.filename && /[\\/]cudaUtils\.[tj]s$/.test(parent.filename)) {
    if (request === 'child_process') {
      const exec = Object.assign(() => {}, {
        [promisify.custom]: async (_file: string, args: string[]) => ({
          stdout: smi.get(args?.[0]) ?? '',
        }),
      });
      return { exec, execFile: exec };
    }
    if (request === 'systeminformation') {
      return {
        graphics: () => {
          graphicsCalls++;
          return graphicsImpl();
        },
      };
    }
    if (request === './storeManager') {
      return {
        logMessage: (message: string, level = 'info') => {
          logs.push({ level, message });
        },
      };
    }
    if (request === './utils') {
      return {
        getExtraResourcesPath: () => os.tmpdir(),
        isAppleSilicon: () => false,
      };
    }
    if (request === './runCommand') {
      return {
        runCommandOrThrow: (
          file: string,
          args: string[],
          timeoutMs: number,
        ) => {
          const call = { file, args, timeoutMs };
          runCalls.push(call);
          return runImpl(call);
        },
      };
    }
  }
  return originalLoad.call(this, request, parent, isMain);
};

// 先把 stdout/stderr 建好：别让它们在伪装的平台下才第一次初始化
void process.stdout;
void process.stderr;

// 开发模拟开关会让 cudaUtils 直接返回模拟结果，绕开要测的路径
for (const name of Object.keys(process.env)) {
  if (name.startsWith('DEV_SIMULATE_')) delete process.env[name];
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const cudaUtils =
  require('../../main/helpers/cudaUtils') as typeof import('../../main/helpers/cudaUtils');

async function withPlatform<T>(
  platform: NodeJS.Platform,
  run: () => Promise<T>,
): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  assert.ok(original, '拿不到 process.platform 的属性描述符');
  Object.defineProperty(process, 'platform', { ...original, value: platform });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
}

const INTEL_ROW = 'GPU=Intel(R) UHD Graphics 630|Intel Corporation\r\n';

async function main() {
  const uncaught: Error[] = [];
  const onUncaught = (error: Error) => uncaught.push(error);
  process.on('uncaughtException', onUncaught);

  await test('CUDA：按 UUID 绑定乱序显存，缺失项不借用同名卡，按生效的可见性选择', async () => {
    resetStubs();
    const saved = process.env.CUDA_VISIBLE_DEVICES;
    const env = { CUDA_VISIBLE_DEVICES: 'GPU-b,GPU-A' };
    runImpl = async () =>
      'GPU2=RTX 3060|NVIDIA|32.0\nVRAM=RTX 3060|12884901888';
    smi.set(
      '--query-gpu=index,uuid,name',
      '0,GPU-A,RTX 3060\n1,GPU-B,RTX 3060',
    );
    const memory = '--query-gpu=uuid,memory.total';
    const probe = () =>
      withPlatform('win32', () => cudaUtils.getGpuEnvironment(true));
    try {
      smi.set(memory, 'GPU-b,12288');
      applyCudaDeviceSelection('GPU-a', env);
      process.env.CUDA_VISIBLE_DEVICES = env.CUDA_VISIBLE_DEVICES;
      const selected = await probe();
      assert.deepEqual(
        selected.gpus.map((g) => g.vramMB),
        [undefined, 12288],
      );
      assert.equal(selected.cudaDeviceUuid, 'GPU-A');
      assert.equal(selected.arch, process.arch);
      smi.set(memory, 'GPU-b,12288\nGPU-a,8192');
      applyCudaDeviceSelection('', env);
      process.env.CUDA_VISIBLE_DEVICES = env.CUDA_VISIBLE_DEVICES;
      const inherited = await probe();
      assert.deepEqual(
        inherited.gpus.map((g) => g.vramMB),
        [8192, 12288],
      );
      assert.equal(inherited.cudaDeviceUuid, 'GPU-B');
      for (const unsupported of ['', '-1', 'GPU-gone', '1']) {
        process.env.CUDA_VISIBLE_DEVICES = unsupported;
        assert.equal((await probe()).cudaDeviceUuid, null);
      }
      delete process.env.CUDA_VISIBLE_DEVICES;
      assert.equal((await probe()).cudaDeviceUuid, undefined);
    } finally {
      if (saved === undefined) delete process.env.CUDA_VISIBLE_DEVICES;
      else process.env.CUDA_VISIBLE_DEVICES = saved;
      cudaUtils.clearGpuEnvironmentCache();
    }
  });

  await test('Windows：并发的 getGpuEnvironment() 共享同一次探测，只起一个 PowerShell，从不调用 si.graphics()', async () => {
    resetStubs();
    cudaUtils.clearGpuEnvironmentCache();
    // 让探测在途一会儿，三路并发才会真正重叠（启动期就是这样：预热 + 渲染进程的几处 IPC）
    runImpl = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return INTEL_ROW;
    };

    const environments = await withPlatform('win32', () =>
      Promise.all([
        cudaUtils.getGpuEnvironment(),
        cudaUtils.getGpuEnvironment(),
        cudaUtils.getGpuEnvironment(),
      ]),
    );

    assert.equal(runCalls.length, 1, '三路并发只应起一次 PowerShell');
    assert.equal(graphicsCalls, 0, 'Windows 上不应调用 si.graphics()');
    const [call] = runCalls;
    assert.match(
      call.file,
      /System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i,
    );
    assert.deepEqual(call.args.slice(0, 3), [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
    ]);
    assert.match(call.args[3], /Get-CimInstance Win32_VideoController/);
    assert.ok(
      call.timeoutMs > 10_000,
      `探测预算 ${call.timeoutMs} ms 覆盖不了冷启动的 PowerShell`,
    );
    assert.equal(environments[0], environments[1]);
    assert.equal(environments[1], environments[2]);
    assert.ok(
      environments[0].gpus.some(
        (gpu) =>
          gpu.name === 'Intel(R) UHD Graphics 630' && gpu.vendor === 'intel',
      ),
      `应当解析出 Intel 显卡：${JSON.stringify(environments[0].gpus)}`,
    );
  });

  await test('Windows：算完后命中缓存；forceRefresh 和 clearGpuEnvironmentCache 都会重新探测', async () => {
    resetStubs();
    cudaUtils.clearGpuEnvironmentCache();
    runImpl = async () => INTEL_ROW;

    await withPlatform('win32', async () => {
      await cudaUtils.getGpuEnvironment();
      await cudaUtils.getGpuEnvironment();
      assert.equal(runCalls.length, 1, '第二次应命中缓存');

      await cudaUtils.getGpuEnvironment(true);
      assert.equal(runCalls.length, 2, 'forceRefresh 必须重新探测');

      // get-gpu-environment 的 IPC 处理就是这么用的：先 clear，再按 forceRefresh 取
      cudaUtils.clearGpuEnvironmentCache();
      await cudaUtils.getGpuEnvironment(true);
      assert.equal(runCalls.length, 3);

      cudaUtils.clearGpuEnvironmentCache();
      await cudaUtils.getGpuEnvironment();
      assert.equal(runCalls.length, 4, 'clear 之后的下一次调用应重新探测');
    });
    assert.equal(graphicsCalls, 0);
  });

  await test('AMD driver version reaches the GPU environment used by diagnostics', async () => {
    resetStubs();
    cudaUtils.clearGpuEnvironmentCache();
    runImpl = async () =>
      'GPU2=AMD Radeon(TM) 780M|Advanced Micro Devices, Inc.|32.0.21013.1000\n';
    const env = await withPlatform('win32', () =>
      cudaUtils.getGpuEnvironment(),
    );
    assert.deepEqual(env.gpus, [
      {
        name: 'AMD Radeon(TM) 780M',
        vendor: 'amd',
        driverVersion: '32.0.21013.1000',
      },
    ]);
  });

  await test('Windows：探测失败 → getGpuEnvironment() 不抛错，失败原因写进警告日志', async () => {
    resetStubs();
    cudaUtils.clearGpuEnvironmentCache();
    runImpl = async () => {
      throw new Error('exit code 1: Access is denied');
    };

    const environment = await withPlatform('win32', () =>
      cudaUtils.getGpuEnvironment(),
    );

    assert.equal(runCalls.length, 1);
    assert.equal(graphicsCalls, 0, '探测失败也不能退回 si.graphics()');
    assert.ok(Array.isArray(environment.gpus));
    const warning = logs.find(
      (entry) =>
        entry.level === 'warning' &&
        /GPU enumeration failed: .*Windows GPU probe failed: exit code 1: Access is denied/.test(
          entry.message,
        ),
    );
    assert.ok(
      warning,
      `应当有带原因的 GPU enumeration failed 警告：${JSON.stringify(logs)}`,
    );
  });

  await test('非 Windows：沿用 si.graphics()，不起 PowerShell', async () => {
    resetStubs();
    cudaUtils.clearGpuEnvironmentCache();
    graphicsImpl = async () => ({
      controllers: [{ model: 'Intel Iris Plus', vendor: 'Intel' }],
    });

    const environment = await withPlatform('darwin', () =>
      cudaUtils.getGpuEnvironment(),
    );

    assert.equal(graphicsCalls, 1);
    assert.equal(runCalls.length, 0, '非 Windows 不应起 PowerShell');
    assert.deepEqual(environment.gpus, [
      { name: 'Intel Iris Plus', vendor: 'intel' },
    ]);
  });

  for (const scenario of [
    {
      toolkit: '12.6.20',
      driver: '13.3',
      addon: '13.0.2',
      type: 'tar.gz',
      reason: 'toolkitIncompatible',
    },
    {
      toolkit: '13.0.88',
      driver: '13.3',
      addon: '13.0.2',
      type: 'node.gz',
      reason: 'toolkitInstalled',
    },
    {
      toolkit: '13.0.0',
      driver: '13.0',
      addon: '13.0.2',
      type: 'node.gz',
      reason: 'toolkitInstalled',
    },
    {
      toolkit: '13.0.88',
      driver: '12.9',
      addon: '12.4.0',
      type: 'tar.gz',
      reason: 'toolkitIncompatible',
    },
    {
      toolkit: '12.3.99',
      driver: '12.9',
      addon: '12.4.0',
      type: 'tar.gz',
      reason: 'toolkitIncompatible',
    },
    {
      toolkit: '12.6.20',
      driver: '12.9',
      addon: '12.4.0',
      type: 'node.gz',
      reason: 'toolkitInstalled',
    },
    {
      toolkit: '',
      driver: '13.3',
      addon: '13.0.2',
      type: 'tar.gz',
      reason: 'toolkitIncompatible',
    },
    {
      toolkit: 'unknown',
      driver: '13.3',
      addon: '13.0.2',
      type: 'tar.gz',
      reason: 'toolkitIncompatible',
    },
    {
      toolkit: null,
      driver: '13.3',
      addon: '13.0.2',
      type: 'tar.gz',
      reason: 'toolkitMissing',
    },
  ]) {
    await test(`CUDA 推荐：Toolkit=${scenario.toolkit ?? '未安装'} / driver=${scenario.driver} → ${scenario.addon} ${scenario.type}`, async () => {
      const names = [
        'NODE_ENV',
        'DEV_SIMULATE_CUDA',
        'DEV_SIMULATE_HAS_TOOLKIT',
        'DEV_SIMULATE_CUDA_TOOLKIT',
        'DEV_SIMULATE_GPU_CUDA_VERSION',
      ];
      const saved = names.map((name) => process.env[name]);
      try {
        process.env.NODE_ENV = 'test';
        process.env.DEV_SIMULATE_CUDA = 'true';
        process.env.DEV_SIMULATE_HAS_TOOLKIT = String(
          scenario.toolkit !== null,
        );
        process.env.DEV_SIMULATE_CUDA_TOOLKIT = scenario.toolkit ?? '';
        process.env.DEV_SIMULATE_GPU_CUDA_VERSION = scenario.driver;
        const { recommendation } = await cudaUtils.getCudaEnvironment();
        assert.equal(recommendation.recommendedVersion, scenario.addon);
        assert.equal(recommendation.downloadType, scenario.type);
        assert.equal(recommendation.needsDlls, scenario.type === 'tar.gz');
        assert.equal(recommendation.reasonKey, scenario.reason);
      } finally {
        names.forEach((name, index) => {
          if (saved[index] === undefined) delete process.env[name];
          else process.env[name] = saved[index];
        });
      }
    });
  }

  process.off('uncaughtException', onUncaught);
  moduleInternals._load = originalLoad;
  assert.deepEqual(
    uncaught.map((error) => error.message),
    [],
    '整个套件期间不应有未捕获异常',
  );
  finish('cudaUtils 接线');
}

void main();
