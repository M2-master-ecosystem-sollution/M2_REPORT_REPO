const ALLOWED_GEO_HOSTS = new Set([
  'www.geoboundaries.org',
  'geoboundaries.org',
  'github.com',
  'raw.githubusercontent.com',
  'nominatim.openstreetmap.org',
  'maps.googleapis.com',
  'places.googleapis.com',
]);

export interface GeoHttpOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxRetries?: number;
  initialBackoffMs?: number;
  /** Disable auto-retry on 429/403/400 (required for Google Maps APIs). */
  haltOnClientOrQuotaError?: boolean;
  /** Max response bytes allowed (default 25 MiB for country GeoJSON files). */
  maxResponseBytes?: number;
}

export class GeoHttpError extends Error {
  public readonly status: number | null;
  public readonly code:
    | 'SSRF_BLOCKED'
    | 'TIMEOUT'
    | 'RATE_LIMITED'
    | 'QUOTA_EXCEEDED'
    | 'PERMISSION_DENIED'
    | 'PAYLOAD_TOO_LARGE'
    | 'HTTP_ERROR'
    | 'NETWORK_ERROR';
  public readonly attempts: number;

  constructor(
    code: GeoHttpError['code'],
    message: string,
    status: number | null = null,
    attempts = 1,
  ) {
    super(message);
    this.name = 'GeoHttpError';
    this.code = code;
    this.status = status;
    this.attempts = attempts;
  }
}

export function assertAllowedGeoUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new GeoHttpError('SSRF_BLOCKED', 'Invalid geographic provider URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new GeoHttpError(
      'SSRF_BLOCKED',
      'Only HTTPS geographic provider URLs are permitted.',
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_GEO_HOSTS.has(host)) {
    throw new GeoHttpError(
      'SSRF_BLOCKED',
      `Blocked outbound geographic request to untrusted host "${host}".`,
    );
  }
  return parsed;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function fetchGeoJson<T = unknown>(
  rawUrl: string,
  options: GeoHttpOptions = {},
): Promise<{ data: T; status: number; attempts: number; durationMs: number }> {
  const url = assertAllowedGeoUrl(rawUrl);
  const method = options.method ?? 'GET';
  const timeoutMs = options.timeoutMs ?? 12_000;
  const maxRetries = options.maxRetries ?? 2;
  const initialBackoffMs = options.initialBackoffMs ?? 400;
  const maxResponseBytes = options.maxResponseBytes ?? 25 * 1024 * 1024;
  const haltOnClientOrQuotaError = options.haltOnClientOrQuotaError ?? false;

  const startedAt = Date.now();
  let lastError: GeoHttpError | null = null;

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      const response = await fetch(url.toString(), {
        method,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'M2ReportGlobalGeoEngine/1.0',
          ...(options.headers ?? {}),
        },
        body: options.body,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (response.status === 429) {
        const err = new GeoHttpError(
          haltOnClientOrQuotaError ? 'QUOTA_EXCEEDED' : 'RATE_LIMITED',
          'Geographic provider rate limit or quota reached.',
          429,
          attempt,
        );
        if (haltOnClientOrQuotaError || attempt > maxRetries) {
          throw err;
        }
        lastError = err;
        const retryAfterHeader = Number(response.headers.get('retry-after'));
        const delay = Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
          ? Math.min(retryAfterHeader * 1000, 5000)
          : initialBackoffMs * Math.pow(2, attempt - 1);
        await sleep(delay);
        continue;
      }

      if (response.status === 403 && haltOnClientOrQuotaError) {
        throw new GeoHttpError(
          'PERMISSION_DENIED',
          'Geographic provider denied access (check API key restrictions or enabled APIs).',
          403,
          attempt,
        );
      }

      if (response.status === 400 && haltOnClientOrQuotaError) {
        throw new GeoHttpError(
          'HTTP_ERROR',
          'Geographic provider rejected the request parameters.',
          400,
          attempt,
        );
      }

      if (!response.ok) {
        const err = new GeoHttpError(
          'HTTP_ERROR',
          `Geographic provider returned HTTP ${response.status}.`,
          response.status,
          attempt,
        );
        const retryable = response.status >= 500 || response.status === 408;
        if (!retryable || attempt > maxRetries) {
          throw err;
        }
        lastError = err;
        await sleep(initialBackoffMs * Math.pow(2, attempt - 1));
        continue;
      }

      const contentLengthHeader = Number(response.headers.get('content-length'));
      if (
        Number.isFinite(contentLengthHeader) &&
        contentLengthHeader > maxResponseBytes
      ) {
        throw new GeoHttpError(
          'PAYLOAD_TOO_LARGE',
          'Geographic boundary payload exceeded maximum allowed size.',
          response.status,
          attempt,
        );
      }

      const text = await response.text();
      if (text.length > maxResponseBytes) {
        throw new GeoHttpError(
          'PAYLOAD_TOO_LARGE',
          'Geographic boundary response exceeded maximum allowed size.',
          response.status,
          attempt,
        );
      }

      const data = JSON.parse(text) as T;
      return {
        data,
        status: response.status,
        attempts: attempt,
        durationMs: Date.now() - startedAt,
      };
    } catch (rawErr) {
      if (rawErr instanceof GeoHttpError) {
        if (
          rawErr.code === 'SSRF_BLOCKED' ||
          rawErr.code === 'PAYLOAD_TOO_LARGE' ||
          rawErr.code === 'QUOTA_EXCEEDED' ||
          rawErr.code === 'PERMISSION_DENIED' ||
          (haltOnClientOrQuotaError && rawErr.status === 400) ||
          attempt > maxRetries
        ) {
          throw rawErr;
        }
        lastError = rawErr;
      } else if (
        rawErr instanceof Error &&
        (rawErr.name === 'TimeoutError' || rawErr.name === 'AbortError')
      ) {
        lastError = new GeoHttpError(
          'TIMEOUT',
          `Geographic provider request timed out after ${timeoutMs}ms.`,
          null,
          attempt,
        );
        if (haltOnClientOrQuotaError || attempt > maxRetries) {
          throw lastError;
        }
      } else {
        lastError = new GeoHttpError(
          'NETWORK_ERROR',
          rawErr instanceof Error
            ? rawErr.message
            : 'Unable to reach geographic provider.',
          null,
          attempt,
        );
        if (attempt > maxRetries) {
          throw lastError;
        }
      }
      await sleep(initialBackoffMs * Math.pow(2, attempt - 1));
    }
  }

  throw (
    lastError ??
    new GeoHttpError('NETWORK_ERROR', 'Geographic provider request failed.')
  );
}
