import type { WebContents } from 'electron';

// ERR_PROXY_CONNECTION_FAILED happens before the initial request reaches the proxy.
// Never replay a form, a redirect, an established page or a different navigation.
export function recoverPopupConnection(guest: WebContents, initial: string, canRetry: () => boolean): void {
  let started = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function stop() {
    clearTimeout(timer);
    guest.removeListener('did-start-navigation', start);
    guest.removeListener('did-fail-load', failed);
    guest.removeListener('did-navigate', stop);
    guest.removeListener('will-redirect', stop);
    guest.removeListener('destroyed', stop);
  }
  function start(event: { isMainFrame: boolean; url: string }) {
    if (!event.isMainFrame) return;
    if (started || event.url !== initial) stop();
    started = true;
  }
  function failed(_event: unknown, code: number, _description: string, url: string, mainFrame: boolean) {
    if (!mainFrame) return;
    guest.removeListener('did-fail-load', failed);
    if (code !== -130 || url !== initial) return stop();
    started = true;
    timer = setTimeout(() => {
      stop();
      if (!guest.isDestroyed() && !guest.isLoadingMainFrame() && guest.getURL() === initial && canRetry()) {
        guest.reload();
      }
    }, 500);
  }
  guest.on('did-start-navigation', start);
  guest.on('did-fail-load', failed);
  guest.once('did-navigate', stop);
  guest.once('will-redirect', stop);
  guest.once('destroyed', stop);
}
