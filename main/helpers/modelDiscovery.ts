import axios from 'axios';
import {
  isModelDiscoveryType,
  modelDiscoveryTarget,
  type ModelDiscoveryType,
  type ModelDiscoveryRequest,
  type ModelDiscoveryResult,
} from '../../types/modelDiscovery';
import type { Provider } from '../../types/provider';

export interface ApprovedModelEndpoint {
  providerId: string;
  type: ModelDiscoveryType;
  base: string;
}

export function approvedModelEndpoint(
  provider: Provider,
): ApprovedModelEndpoint | null {
  if (
    !isModelDiscoveryType(provider.type) ||
    typeof provider.apiUrl !== 'string'
  )
    return null;
  const target = modelDiscoveryTarget(provider.type, provider.apiUrl);
  return (
    target && {
      providerId: provider.id,
      type: provider.type,
      base: target.base,
    }
  );
}

export function prepareModelDiscovery(
  providers: Provider[],
  approved: ApprovedModelEndpoint[],
  request: ModelDiscoveryRequest,
) {
  // Only read the currently registered instance. Snapshot fields from IPC are
  // equality guards against a racing save; never use them to build the request.
  const provider =
    Array.isArray(providers) &&
    providers.find((p) => p?.id === request.providerId);
  if (
    !provider ||
    !isModelDiscoveryType(provider.type) ||
    provider.type !== request.type ||
    typeof provider.apiUrl !== 'string' ||
    provider.apiUrl !== request.apiUrl
  )
    return { status: 'error' } as const;
  const key = provider.type === 'openai' ? (provider.apiKey ?? '') : '';
  if (typeof key !== 'string' || key !== request.apiKey)
    return { status: 'error' } as const;
  const target = modelDiscoveryTarget(provider.type, provider.apiUrl);
  if (!target) return { status: 'error' } as const;
  const { id: providerId, type } = provider;
  const { base, listUrl } = target;
  const confirmed = approved.some(
    (p) => p.providerId === providerId && p.type === type && p.base === base,
  );
  if (!confirmed && request.refresh !== true)
    return { status: 'confirm' } as const;
  return {
    status: 'ready',
    type,
    listUrl,
    key: key.trim(),
    approval: confirmed ? null : { providerId, type, base },
  } as const;
}

export async function fetchDiscoveredModels(
  type: ModelDiscoveryType,
  url: string,
  key: string,
  controller: AbortController,
  timeoutMs = 5000,
): Promise<ModelDiscoveryResult> {
  // Abort even when a peer keeps the connection alive by trickling bytes.
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await axios.get(url, {
      signal: controller.signal,
      maxRedirects: 0,
      maxContentLength: 1024 * 1024,
      // Use the app's existing http(s) agents, not axios's environment proxy.
      proxy: false,
      headers: {
        Accept: 'application/json',
        ...(type === 'openai' && key ? { Authorization: `Bearer ${key}` } : {}),
      },
    });
    const entries =
      type === 'ollama' ? response.data?.models : response.data?.data;
    if (!Array.isArray(entries)) return { status: 'error' };
    const models = new Set<string>();
    for (const entry of entries) {
      const name = type === 'ollama' ? entry?.name : entry?.id;
      if (typeof name === 'string' && name.trim() && !/[\r\n\x00]/.test(name))
        models.add(name);
    }
    return { status: 'ok', models: Array.from(models) };
  } catch {
    // axios errors can include the URL, the remote response and Authorization.
    return { status: 'error' };
  } finally {
    clearTimeout(timeout);
  }
}
