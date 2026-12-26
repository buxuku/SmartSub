import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import https from 'https';
import path from 'path';

export interface ResumableDownloadOptions {
  url: string;
  destPath: string;
  expectedSize?: number;
  expectedSha256?: string;
  onDelta?: (bytes: number) => void;
  /** 当服务端返回 200（不支持 Range）重写旧 .tmp 时，回调减去旧字节数 */
  onResetOffset?: (discardedBytes: number) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxRedirects?: number;
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export function normalizeSha256(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.trim().replace(/^"+|"+$/g, '').replace(/^sha256:/i, '');
  return SHA256_HEX_RE.test(cleaned) ? cleaned.toLowerCase() : undefined;
}

export function extractHeaderSha256(
  headers: http.IncomingHttpHeaders,
): string | undefined {
  const candidates = [
    headers['x-linked-etag'],
    headers['x-amz-checksum-sha256'],
    headers.etag,
  ];
  for (const raw of candidates) {
    const first = Array.isArray(raw) ? raw[0] : raw;
    const hex = normalizeSha256(first);
    if (hex) return hex;
  }
  return undefined;
}

export function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function getFileSizeOrZero(filePath: string): number {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

function parseContentRangeStart(
  header: string | undefined,
): { start: number; end: number; total?: number } | null {
  if (!header) return null;
  const m = header.match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  const total = m[3] === '*' ? undefined : Number(m[3]);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return { start, end, total };
}

function removeIfExists(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) fs.rmSync(filePath, { force: true });
  } catch {
    // ignore cleanup error
  }
}

async function finalizeTempFile(
  tmpPath: string,
  destPath: string,
  expectedSize: number,
  expectedSha256?: string,
): Promise<void> {
  const actualSize = getFileSizeOrZero(tmpPath);
  if (expectedSize > 0 && actualSize !== expectedSize) {
    // 尺寸不匹配但小于预期时保留 .tmp 方便继续续传；超出预期才删掉重来
    if (actualSize > expectedSize) removeIfExists(tmpPath);
    throw new Error(
      `Incomplete download for ${path.basename(destPath)}: ${actualSize}/${expectedSize}`,
    );
  }
  const normalizedExpected = normalizeSha256(expectedSha256);
  if (normalizedExpected) {
    const actualHash = await computeFileSha256(tmpPath);
    if (actualHash !== normalizedExpected) {
      removeIfExists(tmpPath);
      throw new Error(
        `SHA256 mismatch for ${path.basename(destPath)}: expected ${normalizedExpected}, got ${actualHash}`,
      );
    }
  }
  if (fs.existsSync(destPath)) fs.rmSync(destPath, { force: true });
  fs.renameSync(tmpPath, destPath);
}

function executeDownloadAttempt(
  opts: ResumableDownloadOptions,
  url: string,
  redirects: number,
  retried416: boolean,
): Promise<void> {
  const {
    destPath,
    expectedSize = 0,
    onDelta,
    onResetOffset,
    signal,
    timeoutMs = 60_000,
    maxRedirects = 8,
  } = opts;
  const tmpPath = `${destPath}.tmp`;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Download cancelled'));
      return;
    }
    if (redirects > maxRedirects) {
      reject(new Error(`Too many redirects for ${url}`));
      return;
    }

    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    let existingSize = getFileSizeOrZero(tmpPath);
    if (expectedSize > 0 && existingSize > expectedSize) {
      removeIfExists(tmpPath);
      onResetOffset?.(existingSize);
      existingSize = 0;
    }
    if (expectedSize > 0 && existingSize === expectedSize) {
      finalizeTempFile(tmpPath, destPath, expectedSize, opts.expectedSha256).then(
        resolve,
        reject,
      );
      return;
    }

    const headers: Record<string, string> = {
      'User-Agent': 'SmartSub-QwenGpuDownloader/1.0',
    };
    if (existingSize > 0) {
      headers.Range = `bytes=${existingSize}-`;
    }

    const client = url.startsWith('https') ? https : http;
    let settled = false;
    const req = client.get(url, { headers, timeout: timeoutMs }, (res) => {
      const status = res.statusCode ?? 0;

      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        signal?.removeEventListener('abort', onAbort);
        executeDownloadAttempt(opts, nextUrl, redirects + 1, retried416).then(
          resolve,
          reject,
        );
        return;
      }

      if (status === 416 && existingSize > 0 && !retried416) {
        res.resume();
        signal?.removeEventListener('abort', onAbort);
        const contentRange = res.headers['content-range'];
        const totalMatch =
          typeof contentRange === 'string'
            ? contentRange.match(/\/(\d+)$/)
            : null;
        const remoteTotal = totalMatch ? Number(totalMatch[1]) : 0;
        if (remoteTotal > 0 && existingSize === remoteTotal) {
          finalizeTempFile(
            tmpPath,
            destPath,
            remoteTotal,
            opts.expectedSha256 || extractHeaderSha256(res.headers),
          ).then(resolve, reject);
          return;
        }
        removeIfExists(tmpPath);
        onResetOffset?.(existingSize);
        executeDownloadAttempt(opts, url, redirects, true).then(
          resolve,
          reject,
        );
        return;
      }

      const isPartial = status === 206;
      const isOk = status === 200;
      if (!isPartial && !isOk) {
        res.resume();
        signal?.removeEventListener('abort', onAbort);
        reject(new Error(`HTTP ${status} downloading ${url}`));
        return;
      }

      let append = false;
      let targetExpectedSize = expectedSize;
      if (isPartial) {
        const range = parseContentRangeStart(
          typeof res.headers['content-range'] === 'string'
            ? res.headers['content-range']
            : undefined,
        );
        if (!range || range.start !== existingSize) {
          res.resume();
          signal?.removeEventListener('abort', onAbort);
          removeIfExists(tmpPath);
          onResetOffset?.(existingSize);
          executeDownloadAttempt(opts, url, redirects, true).then(
            resolve,
            reject,
          );
          return;
        }
        append = true;
        if (!targetExpectedSize && range.total) {
          targetExpectedSize = range.total;
        }
      } else {
        // 200 OK：服务端不支持 Range 续传，从 0 重写并通知进度回退
        if (existingSize > 0) {
          onResetOffset?.(existingSize);
          existingSize = 0;
        }
        const cl = Number(res.headers['content-length']);
        if (!targetExpectedSize && Number.isFinite(cl) && cl > 0) {
          targetExpectedSize = cl;
        }
      }

      const effectiveExpectedHash =
        normalizeSha256(opts.expectedSha256) ||
        (isOk ? extractHeaderSha256(res.headers) : undefined);

      const out = fs.createWriteStream(tmpPath, {
        flags: append ? 'a' : 'w',
      });
      let receivedThisAttempt = 0;

      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      const failKeepTmp = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        // 关键：网络失败、超时或取消时保留 .tmp 以便下次断点续传
        out.end(() => reject(err));
        out.once('error', () => reject(err));
      };
      const onResData = (chunk: Buffer) => {
        receivedThisAttempt += chunk.length;
        onDelta?.(chunk.length);
      };

      res.on('data', onResData);
      res.on('error', (err) => failKeepTmp(err));
      res.on('aborted', () => {
        failKeepTmp(new Error(`Connection aborted while downloading ${path.basename(destPath)}`));
      });
      res.pipe(out);
      out.on('error', (err) => failKeepTmp(err));
      out.on('finish', () => {
        if (settled) return;
        out.close(async (closeErr) => {
          if (settled) return;
          if (closeErr) {
            settled = true;
            cleanup();
            reject(closeErr);
            return;
          }
          try {
            if (signal?.aborted) {
              throw new Error('Download cancelled');
            }
            const totalWritten = existingSize + receivedThisAttempt;
            if (targetExpectedSize > 0 && totalWritten !== targetExpectedSize) {
              if (totalWritten > targetExpectedSize) {
                removeIfExists(tmpPath);
              }
              throw new Error(
                `Incomplete download for ${path.basename(destPath)}: ${totalWritten}/${targetExpectedSize}`,
              );
            }
            await finalizeTempFile(
              tmpPath,
              destPath,
              targetExpectedSize,
              effectiveExpectedHash,
            );
            settled = true;
            cleanup();
            resolve();
          } catch (err) {
            settled = true;
            cleanup();
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
      });

      const onStreamAbort = () => {
        req.destroy();
        failKeepTmp(new Error('Download cancelled'));
      };
      signal?.removeEventListener('abort', onAbort);
      signal?.addEventListener('abort', onStreamAbort, { once: true });
      req.once('close', () => {
        signal?.removeEventListener('abort', onStreamAbort);
      });
    });

    const onAbort = () => {
      req.destroy();
      if (!settled) {
        settled = true;
        reject(new Error('Download cancelled'));
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('close', () => signal?.removeEventListener('abort', onAbort));
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        reject(signal?.aborted ? new Error('Download cancelled') : err);
      }
    });
    req.on('timeout', () => {
      req.destroy();
      if (!settled) {
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        reject(new Error(`Timeout downloading ${path.basename(destPath)}`));
      }
    });
  });
}

/**
 * 支持 HTTP Range / 206 断点续传、200 回退重写、416 恢复与大小/SHA256 校验的文件下载器。
 * 断网、超时或取消时保留 `.tmp` 供下次续传；校验不通过时清除 `.tmp` 并报错。
 */
export function downloadFileResumable(
  opts: ResumableDownloadOptions,
): Promise<void> {
  return executeDownloadAttempt(opts, opts.url, 0, false);
}
