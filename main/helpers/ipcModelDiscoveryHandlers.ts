import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { store } from './store';
import {
  approvedModelEndpoint,
  fetchDiscoveredModels,
  prepareModelDiscovery,
  type ApprovedModelEndpoint,
} from './modelDiscovery';
import type {
  ModelDiscoveryRequest,
  ModelDiscoveryResult,
} from '../../types/modelDiscovery';

export function setupModelDiscoveryHandlers(
  getWindow: () => BrowserWindow | undefined,
  rendererUrl: string,
) {
  const renderer = new URL(rendererUrl);
  const allowed = (event: IpcMainInvokeEvent) => {
    if (
      event.sender !== getWindow()?.webContents ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame
    )
      return false;
    try {
      const url = new URL(event.senderFrame.url);
      return (
        url.protocol === renderer.protocol &&
        url.host === renderer.host &&
        /^\/[^/]+\/translation\/?$/.test(url.pathname)
      );
    } catch {
      return false;
    }
  };

  // One-time baseline for configurations that predate discovery (and default
  // Ollama). Subsequent autosaves must never create an approval.
  let approved: ApprovedModelEndpoint[] = store.get(
    'approvedModelDiscoveryEndpoints',
  );
  if (!Array.isArray(approved)) {
    const providers = store.get('translationProviders');
    approved = Array.isArray(providers)
      ? providers.flatMap((p) => {
          const endpoint = p && approvedModelEndpoint(p);
          return endpoint ? [endpoint] : [];
        })
      : [];
    try {
      store.set('approvedModelDiscoveryEndpoints', approved);
    } catch {
      // Settings can be read-only. Don't authorize a later autosave as an
      // initial configuration from this running instance.
      approved = [];
    }
  }

  let active: { requestId: number; controller: AbortController } | undefined;
  ipcMain.handle(
    'discoverProviderModels',
    async (
      event,
      request: ModelDiscoveryRequest,
    ): Promise<ModelDiscoveryResult> => {
      if (
        !request ||
        !Number.isSafeInteger(request.requestId) ||
        !allowed(event)
      )
        return { status: 'error' };
      active?.controller.abort();
      try {
        const providers = store.get('translationProviders');
        const prepared = prepareModelDiscovery(providers, approved, request);
        if (prepared.status !== 'ready') return { status: prepared.status };
        if (prepared.approval) {
          const next = approved.filter(
            (p) =>
              p.providerId !== request.providerId &&
              providers.some(
                (provider) =>
                  provider.id === p.providerId && provider.type === p.type,
              ),
          );
          next.push(prepared.approval);
          store.set('approvedModelDiscoveryEndpoints', next);
          approved = next;
        }
        const controller = new AbortController();
        const current = { requestId: request.requestId, controller };
        active = current;
        const abort = () => controller.abort();
        const sender = event.sender;
        sender.once('destroyed', abort);
        sender.once('render-process-gone', abort);
        // Covers reload as well as leaving the page; internal URL/Key edits send
        // the cancellation IPC from the model field itself.
        const abortNavigation = (
          _event: Electron.Event,
          _url: string,
          _inPlace: boolean,
          isMainFrame: boolean,
        ) => {
          if (isMainFrame) abort();
        };
        sender.on('did-start-navigation', abortNavigation);
        try {
          return await fetchDiscoveredModels(
            prepared.type,
            prepared.listUrl,
            prepared.key,
            controller,
          );
        } finally {
          sender.removeListener('destroyed', abort);
          sender.removeListener('render-process-gone', abort);
          sender.removeListener('did-start-navigation', abortNavigation);
          if (active === current) active = undefined;
        }
      } catch {
        return { status: 'error' };
      }
    },
  );

  ipcMain.handle('cancelProviderModelDiscovery', (event, requestId: number) => {
    if (active?.requestId === requestId && allowed(event))
      active.controller.abort();
  });
}
