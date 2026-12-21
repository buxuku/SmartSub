export { isProviderConfigured } from '../../types/providerUtils';
import type { Provider } from '../../types/provider';

function isCollisionAllocatedPrimary(
  providers: Provider[],
  provider: Provider,
): boolean {
  if (provider.type === 'openai') return false;
  if (!provider.id.startsWith(`${provider.type}_`)) return false;
  if (!/^\d+$/.test(provider.id.slice(provider.type.length + 1))) return false;
  return !providers.some(
    (item) => item.id === provider.type && item.type === provider.type,
  );
}

export function isFallbackProviderInstance(
  providers: Provider[],
  providerId: string,
): boolean {
  const provider = providers.find((item) => item.id === providerId);
  if (!provider) return false;
  const isFallbackTarget = providers.some(
    (item) =>
      Array.isArray(item.fallbackProviderIds) &&
      item.fallbackProviderIds.includes(providerId),
  );
  return (
    isFallbackTarget ||
    provider.id.startsWith(`provider_${provider.type}_`) ||
    (provider.type !== 'openai' &&
      provider.id !== provider.type &&
      !isCollisionAllocatedPrimary(providers, provider))
  );
}
