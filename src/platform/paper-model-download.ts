import { parseAbsoluteURL } from './url';

export class PaperModelDownloadError extends Error {}

function downloadURL(value: string): URL {
  let url: URL;
  try {
    url = parseAbsoluteURL(value);
  } catch {
    throw new PaperModelDownloadError();
  }
  if (
    url.username ||
    url.password ||
    url.hash ||
    (url.protocol !== 'https:' &&
      !(
        url.protocol === 'http:' &&
        /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/u.test(url.hostname)
      ))
  ) {
    throw new PaperModelDownloadError();
  }
  return url;
}

export function resolvePaperModelURL(source: string, proxy: string): string {
  const target = downloadURL(source.trim()).href;
  if (!proxy.trim()) return target;
  const prefix = downloadURL(proxy.trim());
  if (prefix.search) throw new PaperModelDownloadError();
  return downloadURL(`${prefix.href.replace(/\/+$/u, '')}/${target}`).href;
}

/** A chrome channel can reject a redirect before sending the next request. Fetch cannot inspect it. */
export async function streamPaperModel(
  url: string,
  expectedBytes: number,
  write: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>,
  invalidSize: () => Error,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const original = downloadURL(url);
  const ci = Components.interfaces;
  const cr = Components.results;
  const principal = Services.scriptSecurityManager.getSystemPrincipal();
  const channel = Services.io.newChannelFromURI(
    Services.io.newURI(original.href),
    null!, // Gecko permits a null loading node for privileged requests.
    principal,
    principal,
    ci.nsILoadInfo.SEC_ALLOW_CROSS_ORIGIN_SEC_CONTEXT_IS_NULL! | ci.nsILoadInfo.SEC_COOKIES_OMIT!,
    ci.nsIContentPolicy.TYPE_OTHER,
  );
  channel.loadFlags |=
    ci.nsIRequest.LOAD_ANONYMOUS! |
    ci.nsIRequest.INHIBIT_CACHING! |
    ci.nsIRequest.LOAD_BYPASS_CACHE!;

  const { promise, resolve, reject } = Promise.withResolvers<void>();
  let active: nsIRequest = channel;
  let bytes = 0;
  let failure: { error: unknown } | undefined;
  let writing = Promise.resolve();
  function cancel(error: unknown) {
    failure ??= { error };
    active.cancel(cr.NS_BINDING_ABORTED);
  }
  const onAbort = () => cancel(signal?.reason);

  const redirects = {
    QueryInterface: ChromeUtils.generateQI(['nsIInterfaceRequestor', 'nsIChannelEventSink']),
    getInterface<T extends nsIID>(iid: T): nsQIResult<T> {
      return this.QueryInterface(iid);
    },
    asyncOnChannelRedirect(
      oldChannel: nsIChannel,
      next: nsIChannel,
      _flags: number,
      callback: nsIAsyncVerifyRedirectCallback,
    ) {
      try {
        const nextURL = downloadURL(next.URI.spec);
        if (oldChannel.URI.scheme === 'https' && nextURL.protocol !== 'https:')
          throw new PaperModelDownloadError();
        signal?.throwIfAborted();
      } catch (error) {
        failure ??= { error };
        callback.onRedirectVerifyCallback(cr.NS_ERROR_ABORT);
        return;
      }
      active = next;
      callback.onRedirectVerifyCallback(cr.NS_OK);
    },
  };
  channel.notificationCallbacks = redirects;
  const listener = {
    QueryInterface: ChromeUtils.generateQI(['nsIStreamListener']),
    onStartRequest(request: nsIRequest) {
      if (!Components.isSuccessCode(request.status)) return;
      const response = request.QueryInterface!(ci.nsIHttpChannel);
      if (response.responseStatus !== 200) cancel(new PaperModelDownloadError());
    },
    onDataAvailable(request: nsIRequest, stream: nsIInputStream, _offset: number, count: number) {
      if (bytes + count > expectedBytes) {
        cancel(invalidSize());
        throw cr.NS_ERROR_ABORT;
      }
      try {
        const chunk = new Uint8Array(count);
        const classes = Components.classes as unknown as typeof Cc;
        const input = classes['@mozilla.org/binaryinputstream;1'].createInstance(
          ci.nsIBinaryInputStream,
        );
        input.setInputStream(stream);
        if (input.readArrayBuffer(count, chunk.buffer) !== count) throw invalidSize();
        bytes += count;
        request.suspend();
        writing = writing
          .then(() => write(chunk))
          .catch(cancel)
          .finally(() => request.resume());
      } catch (error) {
        cancel(error);
        throw cr.NS_ERROR_ABORT;
      }
    },
    onStopRequest(_request: nsIRequest, status: nsresult) {
      void writing.then(() => {
        if (failure) reject(failure.error);
        else if (!Components.isSuccessCode(status)) reject(new PaperModelDownloadError());
        else if (bytes !== expectedBytes) reject(invalidSize());
        else resolve();
      }, reject);
    },
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    channel.asyncOpen(listener);
    await promise;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}
