export type ModelDiscoveryType = 'openai' | 'ollama';

export function isModelDiscoveryType(
  type: unknown,
): type is ModelDiscoveryType {
  return type === 'openai' || type === 'ollama';
}

export interface ModelDiscoveryConfig {
  providerId: string;
  type: ModelDiscoveryType;
  apiUrl: string;
  apiKey: string;
}

export interface ModelDiscoveryRequest extends ModelDiscoveryConfig {
  requestId: number;
  refresh: boolean;
}

export type ModelDiscoveryResult =
  | { status: 'ok'; models: string[] }
  | { status: 'confirm' | 'error' };

/** Keep discovery on the configured HTTP(S) server. No userinfo, query or fragment. */
export function modelDiscoveryTarget(type: ModelDiscoveryType, apiUrl: string) {
  const input = apiUrl.trim();
  const authority = /^https?:\/\/([^/]+)/i.exec(input)?.[1];
  if (
    !authority ||
    authority.includes('@') ||
    /[\s\x00-\x1f\x7f\\?#]/.test(input)
  )
    return null;
  try {
    const url = new URL(input);
    if (!url.hostname) return null;
    const base = url.href;
    let path = url.pathname.replace(/\/+$/, '');
    if (type === 'openai') {
      if (/\/models(\/[^/]+)?$/i.test(path)) return null;
      path = path.replace(/\/chat\/completions$/i, '');
    }
    url.pathname =
      type === 'ollama'
        ? `${path.split(/\/api(?:\/|$)/)[0]}/api/tags`
        : `${path}/models`;
    return { base, listUrl: url.href };
  } catch {
    return null;
  }
}
