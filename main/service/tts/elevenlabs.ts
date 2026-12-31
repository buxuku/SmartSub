import type {
  TtsProvider,
  TtsSegmentRequest,
} from '../../../types/ttsProvider';
import type { TtsVoiceEntry } from '../../../types/ttsVoice';
import type { TtsSynthesizeResult } from './types';
import { streamPreviewAudio } from './previewStream';
import { TaskCancelledError } from '../../helpers/taskContext';
import { writePcmAsWav } from '../../helpers/dubbing/audioPipeline';
import {
  ELEVENLABS_PCM_SAMPLE_RATE,
  buildElevenLabsBody,
  buildElevenLabsTtsURL,
  buildElevenLabsVoiceSearchURL,
  mapElevenLabsVoices,
  normalizeElevenLabsTtsBaseURL,
} from './elevenlabsTtsUtils';

/**
 * ElevenLabs TTS（REST text-to-speech/{voiceId}，xi-api-key）。
 *
 * - `output_format=pcm_24000` 直出裸 PCM，本地拼 WAV 头零 ffmpeg 转码；
 * - speedControl='native'：voice_settings.speed（provider 内 clamp [0.7,1.2]，
 *   超出部分由对齐引擎云端 atempo 复测分支补足）；
 * - 国内无法直连：网络类失败附代理引导文案。
 */

/** 网络不可达类错误的引导文案（拼在原始错误后，UI 直接展示）。 */
const ELEVEN_NETWORK_HINT =
  'ElevenLabs 国内无法直连，请配置系统网络代理后重试，或切换其它配音服务商。';

function toPositiveNumber(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

async function readErrorDetail(res: Response): Promise<string> {
  let text = '';
  try {
    text = await res.text();
  } catch {
    return '';
  }
  try {
    // ElevenLabs 错误形态：{ detail: { status, message } } 或 { detail: '...' }
    const j = JSON.parse(text) as {
      detail?: { status?: unknown; message?: unknown } | string;
    };
    if (typeof j?.detail === 'string') return j.detail;
    if (j?.detail?.message)
      return [j.detail.status, j.detail.message].filter(Boolean).join(': ');
  } catch {
    /* 非 JSON */
  }
  return text.slice(0, 200);
}

export async function synthesizeWithElevenLabs(
  provider: TtsProvider,
  request: TtsSegmentRequest,
): Promise<TtsSynthesizeResult> {
  const apiKey = String(provider.apiKey ?? '').trim();
  if (!apiKey) throw new Error('ElevenLabs TTS: API key is required');
  if (!request.voice?.trim())
    throw new Error(
      'ElevenLabs TTS: 请在「配音服务」拉取账号音色并重新选择，或输入可用的 voice_id。',
    );
  const model = String(provider.model ?? '').trim() || 'eleven_multilingual_v2';
  const base = normalizeElevenLabsTtsBaseURL(provider.apiUrl);
  const url = buildElevenLabsTtsURL(base, request.voice).replace(
    '?',
    request.preview ? '/stream?' : '?',
  );
  const timeoutMs = toPositiveNumber(provider.requestTimeoutSec, 60) * 1000;

  const signals = [AbortSignal.timeout(timeoutMs)];
  if (request.signal) signals.push(request.signal);

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'xi-api-key': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(
        buildElevenLabsBody(request.text, model, request.speed),
      ),
      signal: AbortSignal.any(signals),
    });
  } catch (e) {
    if (request.signal?.aborted) throw new TaskCancelledError();
    const msg = e instanceof Error ? e.message : String(e);
    // 超时（AbortSignal.timeout）与连接失败统一按网络类引导。
    throw new Error(
      `ElevenLabs TTS: 请求失败（${msg}）。${ELEVEN_NETWORK_HINT}`,
    );
  }
  if (!res.ok) {
    const detail = await readErrorDetail(res);
    if (res.status === 401) {
      // 受限权限 Key（missing_permissions）与无效 Key 分开引导。
      const hint = /missing[_ ](?:the )?permission/i.test(detail)
        ? '该 Key 为受限权限 Key：请到 ElevenLabs dashboard ▸ API Keys 编辑此 Key，勾选 Text to Speech 权限（或改用不受限的 Key）'
        : '请检查 xi-api-key 是否有效';
      throw new Error(
        `ElevenLabs TTS: HTTP 401${detail ? ` - ${detail}` : ''}。${hint}`,
      );
    }
    if (
      res.status === 402 ||
      res.status === 404 ||
      ([400, 403, 422].includes(res.status) && /voice/i.test(detail))
    ) {
      const plan =
        res.status === 402
          ? '免费账号不能通过 API 使用 Voice Library 音色。'
          : '';
      throw new Error(
        `ElevenLabs TTS: HTTP ${res.status} - ${detail}。${plan}请检查音色 ${request.voice} 的账号权限；在「配音服务」拉取当前账号音色或输入可用的 voice_id，并在项目中重新选择音色。`,
      );
    }
    throw new Error(
      `ElevenLabs TTS: HTTP ${res.status}${detail ? ` - ${detail}` : ''}`,
    );
  }
  if (request.preview) return streamPreviewAudio(res.body, request, true);
  const pcm = Buffer.from(await res.arrayBuffer());
  if (pcm.length === 0) {
    throw new Error('ElevenLabs TTS: empty audio response');
  }
  const durationMs = writePcmAsWav(
    pcm,
    ELEVENLABS_PCM_SAMPLE_RATE,
    request.outWavPath,
  );
  return { wavPath: request.outWavPath, durationMs };
}

/** Only publish a complete account catalog. No cross-account cache and no
 * partial result if a later page fails, repeats or omits its cursor. */
export async function listElevenLabsVoices(
  provider: TtsProvider,
): Promise<TtsVoiceEntry[]> {
  const apiKey = String(provider.apiKey ?? '').trim();
  if (!apiKey) throw new Error('ElevenLabs TTS: API key is required');
  const base = normalizeElevenLabsTtsBaseURL(provider.apiUrl);
  const url = buildElevenLabsVoiceSearchURL(base);
  const signal = AbortSignal.timeout(
    toPositiveNumber(provider.requestTimeoutSec, 60) * 1000,
  );
  const voices = new Map<string, TtsVoiceEntry>();
  const seen = new Set<string>();
  while (true) {
    let res: Response;
    try {
      res = await fetch(url.toString(), {
        method: 'GET',
        headers: { 'xi-api-key': apiKey },
        signal,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(
        `ElevenLabs TTS: 请求失败（${msg}）。${ELEVEN_NETWORK_HINT}`,
      );
    }
    if (!res.ok) {
      const detail = await readErrorDetail(res);
      if (
        [401, 403].includes(res.status) &&
        /missing[_ ](?:the )?permission|voices_read/i.test(detail)
      ) {
        throw new Error(
          `ElevenLabs TTS: HTTP ${res.status} - ${detail}。请为此 Key 开启 Voices read 权限，或手动输入 voice_id。`,
        );
      }
      throw new Error(
        `ElevenLabs TTS: HTTP ${res.status}${detail ? ' - ' + detail : ''}`,
      );
    }
    const page = await res.json();
    if (!Array.isArray(page?.voices))
      throw new Error('ElevenLabs TTS: Invalid voice list');
    for (const voice of mapElevenLabsVoices(page)) voices.set(voice.id, voice);
    if (!page.has_more) return Array.from(voices.values());
    const next = page.next_page_token;
    if (typeof next !== 'string' || !next.trim() || seen.has(next)) {
      throw new Error(
        'ElevenLabs TTS: Incomplete voice list; retry fetching voices',
      );
    }
    seen.add(next);
    url.searchParams.set('next_page_token', next);
  }
}
