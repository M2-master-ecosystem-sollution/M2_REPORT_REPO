import type {
  GlobalGeocodeResult,
  GlobalPlaceDetails,
  GlobalPlaceSuggestion,
} from '../../shared/types/globalGeo.ts';
import { AppError } from '../errors/AppError.ts';
import { GeoHttpError, fetchGeoJson } from './geoHttpClient.ts';

function getServerGoogleMapsApiKey(): string | null {
  const serverKey = process.env.GOOGLE_MAPS_API_KEY?.trim();
  if (serverKey) return serverKey;
  const fallbackKey = process.env.VITE_GOOGLE_MAPS_API_KEY?.trim();
  if (fallbackKey) return fallbackKey;
  return null;
}

export function isGoogleMapsServerConfigured(): boolean {
  return Boolean(getServerGoogleMapsApiKey());
}

function handleGoogleError(err: unknown, context: string): never {
  if (err instanceof GeoHttpError) {
    if (err.code === 'QUOTA_EXCEEDED' || err.status === 429) {
      throw new AppError(
        'Google Maps Platform quota reached. Please wait or update billing/quota settings.',
        429,
        'MAPS_QUOTA_EXCEEDED',
      );
    }
    if (err.code === 'PERMISSION_DENIED' || err.status === 403) {
      throw new AppError(
        `Google Maps ${context} denied access. Verify enabled APIs and key restrictions.`,
        403,
        'MAPS_PERMISSION_DENIED',
      );
    }
    throw new AppError(
      err.message || `Google Maps ${context} failed.`,
      err.status && err.status >= 400 && err.status < 600 ? err.status : 502,
      'MAPS_PROVIDER_ERROR',
    );
  }
  throw new AppError(
    `Unable to complete Google Maps ${context}.`,
    502,
    'MAPS_PROVIDER_ERROR',
  );
}

/**
 * Server-side Places API (New) Autocomplete proxy.
 * Uses strict haltOnClientOrQuotaError so 429/403/400 responses are never auto-retried.
 */
export async function searchGlobalPlaceSuggestions(input: {
  query: string;
  countryIso2?: string | null;
  sessionToken?: string | null;
}): Promise<{
  provider: 'google_maps' | 'openstreetmap_nominatim';
  suggestions: GlobalPlaceSuggestion[];
}> {
  const trimmed = input.query.trim();
  if (trimmed.length < 2) {
    return { provider: 'google_maps', suggestions: [] };
  }

  const apiKey = getServerGoogleMapsApiKey();
  if (apiKey) {
    try {
      const payload: Record<string, unknown> = {
        input: trimmed,
        languageCode: 'en',
      };
      if (input.countryIso2 && /^[A-Za-z]{2}$/.test(input.countryIso2.trim())) {
        payload.includedRegionCodes = [input.countryIso2.trim().toUpperCase()];
      }
      if (input.sessionToken && input.sessionToken.trim().length > 0) {
        payload.sessionToken = input.sessionToken.trim().slice(0, 128);
      }

      const res = await fetchGeoJson<{
        suggestions?: Array<{
          placePrediction?: {
            placeId?: string;
            text?: { text?: string };
            structuredFormat?: {
              mainText?: { text?: string };
              secondaryText?: { text?: string };
            };
          };
        }>;
        error?: { status?: string; message?: string };
      }>('https://places.googleapis.com/v1/places:autocomplete', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
        },
        body: JSON.stringify(payload),
        timeoutMs: 8000,
        maxRetries: 0,
        haltOnClientOrQuotaError: true,
        maxResponseBytes: 512 * 1024,
      });

      if (res.data.error?.status === 'RESOURCE_EXHAUSTED') {
        throw new AppError(
          'Google Maps Platform quota reached.',
          429,
          'MAPS_QUOTA_EXCEEDED',
        );
      }

      const suggestions: GlobalPlaceSuggestion[] = (res.data.suggestions ?? [])
        .map((s) => s.placePrediction)
        .filter((p): p is NonNullable<typeof p> => Boolean(p?.placeId))
        .map((p) => {
          const fullText = p.text?.text ?? '';
          const mainText = p.structuredFormat?.mainText?.text ?? fullText;
          const secondaryText = p.structuredFormat?.secondaryText?.text ?? '';
          return {
            placeId: p.placeId!,
            mainText,
            secondaryText,
            fullText: fullText || [mainText, secondaryText].filter(Boolean).join(', '),
          };
        });

      return { provider: 'google_maps', suggestions };
    } catch (err) {
      if (err instanceof AppError && err.code === 'MAPS_QUOTA_EXCEEDED') {
        throw err;
      }
      // Fall through to OpenStreetMap Nominatim only for non-quota lookup failures
      if (err instanceof GeoHttpError && err.code === 'QUOTA_EXCEEDED') {
        handleGoogleError(err, 'Places Autocomplete');
      }
    }
  }

  // Fallback to OpenStreetMap Nominatim search when Google server key is absent
  const url = new URL('https://nominatim.openstreetmap.org/search');
  url.searchParams.set('q', trimmed);
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('addressdetails', '1');
  url.searchParams.set('limit', '6');
  if (input.countryIso2 && /^[A-Za-z]{2}$/.test(input.countryIso2.trim())) {
    url.searchParams.set('countrycodes', input.countryIso2.trim().toLowerCase());
  }

  const res = await fetchGeoJson<
    Array<{
      osm_type?: string;
      osm_id?: number;
      name?: string;
      display_name?: string;
    }>
  >(url.toString(), {
    timeoutMs: 8000,
    maxRetries: 1,
    maxResponseBytes: 512 * 1024,
  });

  const suggestions: GlobalPlaceSuggestion[] = (res.data ?? [])
    .filter((item) => Boolean(item.display_name))
    .map((item) => {
      const parts = (item.display_name ?? '').split(',').map((p) => p.trim());
      return {
        placeId: `osm:${item.osm_type ?? 'node'}:${item.osm_id ?? 0}`,
        mainText: item.name || parts[0] || trimmed,
        secondaryText: parts.slice(1).join(', '),
        fullText: item.display_name ?? trimmed,
      };
    });

  return { provider: 'openstreetmap_nominatim', suggestions };
}

function parseGoogleAddressComponents(
  components: Array<{
    longText?: string;
    shortText?: string;
    long_name?: string;
    short_name?: string;
    types?: string[];
  }> = [],
) {
  let countryIso2: string | null = null;
  let countryName: string | null = null;
  let regionName: string | null = null;
  let districtName: string | null = null;
  let localityName: string | null = null;

  for (const c of components) {
    const types = c.types ?? [];
    const longVal = c.longText ?? c.long_name ?? null;
    const shortVal = c.shortText ?? c.short_name ?? null;
    if (types.includes('country')) {
      countryIso2 = shortVal ? shortVal.toUpperCase() : countryIso2;
      countryName = longVal ?? countryName;
    } else if (types.includes('administrative_area_level_1')) {
      regionName = longVal ?? regionName;
    } else if (types.includes('administrative_area_level_2')) {
      districtName = longVal ?? districtName;
    } else if (types.includes('locality') || types.includes('postal_town')) {
      localityName = longVal ?? localityName;
    }
  }
  return { countryIso2, countryName, regionName, districtName, localityName };
}

/**
 * Server-side Places API (New) Place Details proxy.
 */
export async function fetchGlobalPlaceDetails(input: {
  placeId: string;
  sessionToken?: string | null;
}): Promise<GlobalPlaceDetails> {
  const placeId = input.placeId.trim();
  if (placeId.startsWith('osm:')) {
    const [, osmTypeRaw, osmIdRaw] = placeId.split(':');
    const typePrefix =
      osmTypeRaw === 'way' ? 'W' : osmTypeRaw === 'relation' ? 'R' : 'N';
    const lookupUrl = new URL('https://nominatim.openstreetmap.org/lookup');
    lookupUrl.searchParams.set('osm_ids', `${typePrefix}${osmIdRaw}`);
    lookupUrl.searchParams.set('format', 'jsonv2');
    lookupUrl.searchParams.set('addressdetails', '1');

    const res = await fetchGeoJson<
      Array<{
        name?: string;
        display_name?: string;
        lat?: string;
        lon?: string;
        address?: Record<string, string | undefined>;
      }>
    >(lookupUrl.toString(), { timeoutMs: 8000, maxRetries: 1 });

    const item = res.data?.[0];
    if (!item) {
      throw new AppError('Place details could not be found.', 404, 'NOT_FOUND');
    }
    const addr = item.address ?? {};
    return {
      placeId,
      displayName: item.name || item.display_name || placeId,
      formattedAddress: item.display_name || '',
      latitude: item.lat ? Number(item.lat) : null,
      longitude: item.lon ? Number(item.lon) : null,
      countryIso2: addr.country_code ? addr.country_code.toUpperCase() : null,
      countryName: addr.country ?? null,
      regionName: addr.state ?? addr.region ?? addr.county ?? null,
      districtName: addr.state_district ?? addr.county ?? addr.municipality ?? null,
      localityName: addr.city ?? addr.town ?? addr.village ?? null,
    };
  }

  const apiKey = getServerGoogleMapsApiKey();
  if (!apiKey) {
    throw new AppError(
      'Google Maps API key is not configured on the server.',
      503,
      'MAPS_KEY_MISSING',
    );
  }

  try {
    const url = new URL(
      `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`,
    );
    if (input.sessionToken) {
      url.searchParams.set('sessionToken', input.sessionToken.trim().slice(0, 128));
    }

    const res = await fetchGeoJson<{
      id?: string;
      displayName?: { text?: string };
      formattedAddress?: string;
      location?: { latitude?: number; longitude?: number };
      addressComponents?: Array<{
        longText?: string;
        shortText?: string;
        types?: string[];
      }>;
    }>(url.toString(), {
      headers: {
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask':
          'id,displayName,formattedAddress,location,addressComponents',
      },
      timeoutMs: 8000,
      maxRetries: 0,
      haltOnClientOrQuotaError: true,
    });

    const parsed = parseGoogleAddressComponents(res.data.addressComponents);
    return {
      placeId: res.data.id ?? placeId,
      displayName: res.data.displayName?.text ?? res.data.formattedAddress ?? placeId,
      formattedAddress: res.data.formattedAddress ?? '',
      latitude:
        typeof res.data.location?.latitude === 'number'
          ? res.data.location.latitude
          : null,
      longitude:
        typeof res.data.location?.longitude === 'number'
          ? res.data.location.longitude
          : null,
      ...parsed,
    };
  } catch (err) {
    handleGoogleError(err, 'Place Details');
  }
}

/**
 * Server-side Geocoding REST API proxy (forward and reverse geocoding).
 * Falls back cleanly to OpenStreetMap Nominatim when the Google server key is absent.
 */
export async function geocodeGlobalLocation(input: {
  address?: string | null;
  countryIso2?: string | null;
  latitude?: number | null;
  longitude?: number | null;
}): Promise<GlobalGeocodeResult | null> {
  const apiKey = getServerGoogleMapsApiKey();
  const isReverse =
    typeof input.latitude === 'number' && typeof input.longitude === 'number';

  if (apiKey) {
    try {
      const url = new URL('https://maps.googleapis.com/maps/api/geocode/json');
      if (isReverse) {
        url.searchParams.set('latlng', `${input.latitude},${input.longitude}`);
      } else if (input.address?.trim()) {
        url.searchParams.set('address', input.address.trim());
        if (input.countryIso2 && /^[A-Za-z]{2}$/.test(input.countryIso2.trim())) {
          url.searchParams.set(
            'components',
            `country:${input.countryIso2.trim().toUpperCase()}`,
          );
        }
      } else {
        return null;
      }
      url.searchParams.set('key', apiKey);

      const res = await fetchGeoJson<{
        status?: string;
        results?: Array<{
          place_id?: string;
          formatted_address?: string;
          geometry?: { location?: { lat?: number; lng?: number } };
          address_components?: Array<{
            long_name?: string;
            short_name?: string;
            types?: string[];
          }>;
        }>;
      }>(url.toString(), {
        timeoutMs: 8000,
        maxRetries: 0,
        haltOnClientOrQuotaError: true,
      });

      if (res.data.status === 'OVER_QUERY_LIMIT') {
        throw new AppError(
          'Google Maps Geocoding quota reached.',
          429,
          'MAPS_QUOTA_EXCEEDED',
        );
      }

      const first = res.data.results?.[0];
      if (first?.geometry?.location) {
        const parsed = parseGoogleAddressComponents(first.address_components);
        return {
          formattedAddress: first.formatted_address ?? '',
          placeId: first.place_id ?? null,
          latitude: Number(first.geometry.location.lat),
          longitude: Number(first.geometry.location.lng),
          ...parsed,
          provider: 'google_maps',
        };
      }
    } catch (err) {
      if (err instanceof AppError && err.code === 'MAPS_QUOTA_EXCEEDED') {
        throw err;
      }
      if (err instanceof GeoHttpError && err.code === 'QUOTA_EXCEEDED') {
        handleGoogleError(err, 'Geocoding');
      }
    }
  }

  // Fallback to OpenStreetMap Nominatim
  try {
    if (isReverse) {
      const url = new URL('https://nominatim.openstreetmap.org/reverse');
      url.searchParams.set('lat', String(input.latitude));
      url.searchParams.set('lon', String(input.longitude));
      url.searchParams.set('format', 'jsonv2');
      url.searchParams.set('addressdetails', '1');
      const res = await fetchGeoJson<{
        display_name?: string;
        lat?: string;
        lon?: string;
        address?: Record<string, string | undefined>;
      }>(url.toString(), { timeoutMs: 8000, maxRetries: 1 });
      if (!res.data?.lat || !res.data?.lon) return null;
      const addr = res.data.address ?? {};
      return {
        formattedAddress: res.data.display_name ?? '',
        placeId: null,
        latitude: Number(res.data.lat),
        longitude: Number(res.data.lon),
        countryIso2: addr.country_code ? addr.country_code.toUpperCase() : null,
        countryName: addr.country ?? null,
        regionName: addr.state ?? addr.region ?? null,
        districtName: addr.state_district ?? addr.county ?? addr.municipality ?? null,
        localityName: addr.city ?? addr.town ?? addr.village ?? null,
        provider: 'openstreetmap_nominatim',
      };
    } else if (input.address?.trim()) {
      const url = new URL('https://nominatim.openstreetmap.org/search');
      url.searchParams.set('q', input.address.trim());
      url.searchParams.set('format', 'jsonv2');
      url.searchParams.set('addressdetails', '1');
      url.searchParams.set('limit', '1');
      if (input.countryIso2 && /^[A-Za-z]{2}$/.test(input.countryIso2.trim())) {
        url.searchParams.set(
          'countrycodes',
          input.countryIso2.trim().toLowerCase(),
        );
      }
      const res = await fetchGeoJson<
        Array<{
          display_name?: string;
          lat?: string;
          lon?: string;
          address?: Record<string, string | undefined>;
        }>
      >(url.toString(), { timeoutMs: 8000, maxRetries: 1 });
      const first = res.data?.[0];
      if (!first?.lat || !first?.lon) return null;
      const addr = first.address ?? {};
      return {
        formattedAddress: first.display_name ?? '',
        placeId: null,
        latitude: Number(first.lat),
        longitude: Number(first.lon),
        countryIso2: addr.country_code ? addr.country_code.toUpperCase() : null,
        countryName: addr.country ?? null,
        regionName: addr.state ?? addr.region ?? null,
        districtName: addr.state_district ?? addr.county ?? addr.municipality ?? null,
        localityName: addr.city ?? addr.town ?? addr.village ?? null,
        provider: 'openstreetmap_nominatim',
      };
    }
  } catch {
    return null;
  }

  return null;
}
