import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'next-i18next';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { SearchableModelSelect } from './SearchableModelSelect';
import {
  modelDiscoveryTarget,
  type ModelDiscoveryConfig,
  type ModelDiscoveryResult,
} from '../../types/modelDiscovery';

const OLLAMA_FALLBACK = ['llama2', 'mistral', 'gemma'];
let nextRequestId = 0;

type Props = ModelDiscoveryConfig & {
  id: string;
  modelName: string;
  onChange: (name: string) => void;
  flushProviderChanges?: () => Promise<boolean>;
};

export function DiscoverableModelField({
  id,
  providerId,
  type,
  apiUrl,
  apiKey,
  modelName,
  onChange,
  flushProviderChanges,
}: Props) {
  const { t } = useTranslation('translateControl');
  const config = useMemo(
    () => ({ providerId, type, apiUrl, apiKey }),
    [providerId, type, apiUrl, apiKey],
  );
  const initial = useRef(config);
  const current = useRef(config);
  current.current = config;
  const [refresh, setRefresh] = useState<{ config: ModelDiscoveryConfig }>();
  const [response, setResponse] = useState<{
    config: ModelDiscoveryConfig;
    refresh: typeof refresh;
    result: ModelDiscoveryResult;
  }>();
  const valid = !!modelDiscoveryTarget(type, apiUrl);
  const explicit = refresh?.config === config;
  const shouldDiscover = valid && (initial.current === config || explicit);
  const result =
    response?.config === config && response.refresh === refresh
      ? response.result
      : undefined;
  const loading = shouldDiscover && !result;

  useEffect(() => {
    if (!shouldDiscover) return;
    let live = true;
    let pending = false;
    const requestId = ++nextRequestId;
    const publish = (result: ModelDiscoveryResult) => {
      if (live && current.current === config)
        setResponse({ config, refresh, result });
    };
    void (async () => {
      try {
        // Refresh is explicit consent to contact this exact endpoint. Flush the
        // debounced save, but never send a lookup for a newer value typed meanwhile.
        if (
          explicit &&
          flushProviderChanges &&
          !(await flushProviderChanges())
        ) {
          publish({ status: 'error' });
          return;
        }
        if (!live || current.current !== config) return;
        pending = true;
        publish(
          await window.ipc.invoke('discoverProviderModels', {
            ...config,
            requestId,
            refresh: explicit,
          }),
        );
      } catch {
        publish({ status: 'error' });
      } finally {
        pending = false;
      }
    })();
    return () => {
      live = false;
      if (pending)
        void window.ipc
          .invoke('cancelProviderModelDiscovery', requestId)
          .catch(() => {});
    };
  }, [config, explicit, flushProviderChanges, refresh, shouldDiscover]);

  const models =
    result?.status === 'ok'
      ? result.models
      : result?.status === 'error' && type === 'ollama'
        ? OLLAMA_FALLBACK
        : [];
  const status = !apiUrl.trim()
    ? 'modelDiscoveryUnconfigured'
    : !valid
      ? 'modelDiscoveryInvalid'
      : loading
        ? 'modelDiscoveryLoading'
        : result?.status === 'error'
          ? 'modelDiscoveryFailed'
          : result?.status === 'ok'
            ? models.length
              ? 'modelDiscoveryManual'
              : 'modelDiscoveryEmpty'
            : 'modelDiscoveryConfirm';
  return (
    <div className="space-y-2">
      <Input
        id={id}
        value={modelName}
        onChange={(e) => onChange(e.currentTarget.value)}
        onBlur={(e) => {
          const value = e.currentTarget.value;
          if (value !== value.trim()) onChange(value.trim());
        }}
        placeholder={t(
          type === 'ollama'
            ? 'modelDiscoveryOllamaPlaceholder'
            : 'modelDiscoveryPlaceholder',
        )}
        aria-describedby={`${id}-discovery-status`}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!valid || loading}
          onClick={() => setRefresh({ config })}
        >
          {t(
            result?.status === 'error'
              ? 'retryModelDiscovery'
              : 'refreshModelDiscovery',
          )}
        </Button>
        {models.length > 0 && (
          <div className="min-w-0 flex-1">
            <SearchableModelSelect
              value=""
              onChange={onChange}
              options={models}
              placeholder={t(
                result?.status === 'error'
                  ? 'modelDiscoveryFallback'
                  : 'modelDiscoveryChoose',
              )}
            />
          </div>
        )}
      </div>
      <p
        id={`${id}-discovery-status`}
        role="status"
        className="text-xs text-muted-foreground"
      >
        {t(status)}
      </p>
    </div>
  );
}
