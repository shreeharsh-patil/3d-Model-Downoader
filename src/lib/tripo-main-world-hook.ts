import { BRIDGE_SOURCE, CONTENT_SOURCE } from './messages';
import { findProvider } from './providers/registry';
import { getTripoAssetTaskKey } from './providers/tripo/model-state';
import { tripoProvider } from './providers/tripo/tripo-provider';

const INSTALLED_KEY = '__3d_model_downloader_tripo_hook_installed__';

function getUrlString(input: unknown): string | undefined {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (typeof Request !== 'undefined' && input instanceof Request) return input.url;
  return undefined;
}

const MODEL_URL_MARKER = /(?:\.(?:glb|fbx)(?:[?#]|$)|meshopt|\.gltf(?:[?#]|$)|file\.osgjs(?:[?#]|$)|model_file\.bin(?:[?#]|$))/i;

function resolveAssetUrl(value: string, baseUrl: string): string | undefined {
  try {
    const resolved = new URL(value, baseUrl);
    return /^https?:$/.test(resolved.protocol) ? resolved.href : undefined;
  } catch {
    return undefined;
  }
}

export function selectApiModelUrls(glbUrls: string[], routeHint?: string): string[] {
  if (glbUrls.length === 0) return [];
  if (glbUrls.length === 1) return glbUrls;

  const hint = routeHint?.toLowerCase();
  if (hint) {
    const matched = glbUrls.filter((url) => url.toLowerCase().includes(hint));
    if (matched.length > 0) return matched;
  }

  // Multiple variants of a single task/model (e.g., base_model + pbr_model)
  // share the same normalized task/model ID. Group by task ID rather than
  // parent folder so gallery/list APIs that share a date folder are skipped.
  const taskKeys = glbUrls.map((url) => getTripoAssetTaskKey(url));
  if (taskKeys.every((key): key is string => Boolean(key)) && new Set(taskKeys).size === 1) {
    return glbUrls;
  }
  return [];
}

export function findGlbUrlsInObject(
  obj: unknown,
  baseUrl: string,
  found: string[] = [],
  seen = new Set<object>(),
): string[] {
  if (!obj || typeof obj !== 'object' || seen.has(obj)) return found;
  seen.add(obj);

  if (Array.isArray(obj)) {
    for (const item of obj) {
      findGlbUrlsInObject(item, baseUrl, found, seen);
    }
    return found;
  }

  for (const [, val] of Object.entries(obj as Record<string, unknown>)) {
    if (typeof val === 'string') {
      if (MODEL_URL_MARKER.test(val)) {
        const resolved = resolveAssetUrl(val, baseUrl);
        if (resolved && !found.includes(resolved)) found.push(resolved);
      }
    } else if (typeof val === 'object' && val !== null) {
      findGlbUrlsInObject(val, baseUrl, found, seen);
    }
  }

  return found;
}

function findThumbnailsInObject(
  obj: unknown,
  found: string[] = [],
  seen = new Set<object>(),
): string[] {
  if (!obj || typeof obj !== 'object' || seen.has(obj)) return found;
  seen.add(obj);

  if (Array.isArray(obj)) {
    for (const item of obj) {
      findThumbnailsInObject(item, found, seen);
    }
    return found;
  }

  const thumbKeyRegex = /(thumb|preview|cover|rendered_image|image_url|snapshot)/i;
  const imageExtRegex = /\.(webp|png|jpe?g)(\?|$)/i;

  for (const [key, val] of Object.entries(obj as Record<string, unknown>)) {
    if (typeof val === 'string' && (val.startsWith('http://') || val.startsWith('https://'))) {
      if (thumbKeyRegex.test(key) || imageExtRegex.test(val)) {
        if (!/avatar|logo|favicon|badge|icon/i.test(val)) {
          found.push(val);
        }
      }
    } else if (typeof val === 'object' && val !== null) {
      findThumbnailsInObject(val, found, seen);
    }
  }

  return found;
}

export function installTripoMainWorldHook() {
  const w = window as typeof window & Record<string, unknown>;
  if (w[INSTALLED_KEY]) return;
  w[INSTALLED_KEY] = true;

  type RecordedDetection = {
    url: string;
    previewUrl?: string;
    provider: string;
    capturedAt: number;
    pageUrl: string;
    source: 'api-response' | 'network';
  };
  const recentDetections = new Map<string, RecordedDetection>();
  const MAX_RECENT_DETECTIONS = 32;

  function postToContent(type: string, payload: Record<string, unknown>) {
    try {
      const targetOrigin = window.location.origin && window.location.origin !== 'null'
        ? window.location.origin
        : '*';
      window.postMessage(
        { source: BRIDGE_SOURCE, type, payload },
        targetOrigin,
      );
    } catch {
      // ignore
    }
  }

  function handleDetectedUrl(rawUrl: string, previewUrl?: string, source: 'api-response' | 'network' = 'network') {
    const url = resolveAssetUrl(rawUrl, window.location.href);
    if (!url) return;
    const provider = findProvider(window.location.href) ?? tripoProvider;
    if (provider.isModelAsset(url)) {
      const record: RecordedDetection = {
        url,
        previewUrl,
        provider: provider.id,
        capturedAt: Date.now(),
        pageUrl: window.location.href,
        source,
      };
      let key = url;
      try {
        const parsed = new URL(url);
        key = `${parsed.origin}${parsed.pathname}`;
      } catch {
        // keep full url as key
      }
      recentDetections.delete(key);
      recentDetections.set(key, record);
      while (recentDetections.size > MAX_RECENT_DETECTIONS) {
        recentDetections.delete(recentDetections.keys().next().value!);
      }
      postToContent('tripo-glb-url-detected', record);
    } else if (/\.(?:glb|gltf|fbx|drc)(?:[?#]|$)/i.test(url)) {
      postToContent('tripo-unmatched-asset', {
        url: `${new URL(url).origin}${new URL(url).pathname}`,
        reason: source,
      });
    }
  }

  function inspectApiPayload(payload: unknown, responseUrl = window.location.href) {
    const glbUrls = findGlbUrlsInObject(payload, responseUrl);
    const thumbUrls = findThumbnailsInObject(payload);
    const previewUrl = thumbUrls[0];
    const routeHint = (findProvider(window.location.href) ?? tripoProvider).extractModelId(window.location.href);
    const selectedUrls = selectApiModelUrls(glbUrls, routeHint);
    for (const glbUrl of selectedUrls) handleDetectedUrl(glbUrl, previewUrl, 'api-response');
    if (previewUrl && selectedUrls.length === 0) {
      postToContent('tripo-preview-detected', { previewUrl, capturedAt: Date.now() });
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (typeof data !== 'object' || data === null || data.source !== CONTENT_SOURCE) return;
    if (data.type === 'clear-detections') {
      recentDetections.clear();
      return;
    }
    if (data.type === 'status-request') {
      postToContent('installed', { at: Date.now(), url: window.location.href });
      for (const record of recentDetections.values()) {
        postToContent('tripo-glb-url-detected', record);
      }
    }
  });

  // SPA route navigation tracking
  if (typeof history !== 'undefined') {
    const nativePushState = history.pushState;
    if (nativePushState) {
      history.pushState = function (...args) {
        const res = nativePushState.apply(this, args);
        postToContent('route-changed', { url: window.location.href, at: Date.now() });
        return res;
      };
    }

    const nativeReplaceState = history.replaceState;
    if (nativeReplaceState) {
      history.replaceState = function (...args) {
        const res = nativeReplaceState.apply(this, args);
        postToContent('route-changed', { url: window.location.href, at: Date.now() });
        return res;
      };
    }
  }

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('popstate', () => {
      postToContent('route-changed', { url: window.location.href, at: Date.now() });
    });
  }

  // Intercept fetch
  const nativeFetch = window.fetch;
  window.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
    const urlStr = getUrlString(input);

    const promise = init === undefined
      ? nativeFetch.call(this, input)
      : nativeFetch.call(this, input, init);

    // Studio API routes change over time. Inspect redirects and JSON by response
    // content type instead of relying on a short allowlist of URL path fragments.
    promise
      .then((res) => {
        if (!res.ok && res.type !== 'opaque') return undefined;
        const resolvedRequestUrl = urlStr ? resolveAssetUrl(urlStr, window.location.href) : undefined;
        const resolvedResponseUrl = res.url ? resolveAssetUrl(res.url, window.location.href) : undefined;
        if (resolvedRequestUrl) {
          handleDetectedUrl(resolvedRequestUrl);
        }
        if (resolvedResponseUrl && resolvedResponseUrl !== resolvedRequestUrl) {
          handleDetectedUrl(resolvedResponseUrl);
        }
        const contentType = res.headers.get('content-type')?.toLowerCase() ?? '';
        if (contentType.includes('model/gltf-binary') || contentType.includes('model/gltf+json')) {
          const modelUrl = res.url || urlStr;
          if (modelUrl) {
            const resolved = resolveAssetUrl(modelUrl, window.location.href);
            const provider = findProvider(window.location.href) ?? tripoProvider;
            if (resolved && !provider.isModelAsset(resolved)) {
              const parsed = new URL(resolved);
              postToContent('tripo-unmatched-asset', {
                url: `${parsed.origin}${parsed.pathname}`,
                reason: `content-type:${contentType}`,
              });
            }
          }
        }
        if (!contentType.includes('json')) return undefined;
        return res.clone().json().then((json) => ({ json, responseUrl: res.url || urlStr || window.location.href }));
      })
      .then((result) => {
        if (result) inspectApiPayload(result.json, result.responseUrl);
      })
      .catch(() => {});

    return promise;
  };

  // Intercept XMLHttpRequest
  if (typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype?.open) {
    const nativeXhrOpen = XMLHttpRequest.prototype.open;
    const attachedXhrs = new WeakSet<XMLHttpRequest>();
    const xhrUrls = new WeakMap<XMLHttpRequest, string | undefined>();
    XMLHttpRequest.prototype.open = function (method: string, url: string | URL, ...rest: unknown[]) {
      xhrUrls.set(this, getUrlString(url));

      if (!attachedXhrs.has(this)) {
        attachedXhrs.add(this);
        this.addEventListener('load', () => {
          try {
            if (this.status !== 0 && (this.status < 200 || this.status >= 300)) return;
            const urlStr = xhrUrls.get(this);
            const resolvedRequestUrl = urlStr ? resolveAssetUrl(urlStr, window.location.href) : undefined;
            const resolvedResponseUrl = this.responseURL ? resolveAssetUrl(this.responseURL, window.location.href) : undefined;
            if (resolvedRequestUrl) {
              handleDetectedUrl(resolvedRequestUrl);
            }
            if (resolvedResponseUrl && resolvedResponseUrl !== resolvedRequestUrl) {
              handleDetectedUrl(resolvedResponseUrl);
            }
            const contentType = this.getResponseHeader('content-type')?.toLowerCase() ?? '';
            let json: unknown;
            if (this.responseType === 'json' && this.response) {
              json = this.response;
            } else if ((this.responseType === '' || this.responseType === 'text') && contentType.includes('json')) {
              json = JSON.parse(this.responseText);
            }
            if (json) inspectApiPayload(json, this.responseURL || urlStr || window.location.href);
          } catch {
            // ignore non-JSON, inaccessible, and malformed responses
          }
        });
      }

      return (nativeXhrOpen as Function).apply(this, [method, url, ...rest]);
    };
  }

  postToContent('installed', { at: Date.now(), url: window.location.href });
}
