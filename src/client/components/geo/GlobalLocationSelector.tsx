import { useEffect, useMemo, useRef, useState } from 'react';
import { Globe2, Loader2, MapPin, Search, ShieldCheck } from 'lucide-react';
import { GLOBAL_COUNTRIES } from '../../../shared/data/globalCountries.ts';
import type {
  GeoAdminDistrictRecord,
  GeoAdminRegionRecord,
  GeoCountryRecord,
  GlobalPlaceDetails,
  GlobalPlaceSuggestion,
} from '../../../shared/types/globalGeo.ts';
import { M2ApiClientError } from '../../../shared/api/client.ts';
import { usePlatform } from '../../context/PlatformContext.tsx';

export interface GlobalLocationValue {
  countryIso2: string;
  countryName: string;
  regionCode: string;
  regionName: string;
  districtCode: string;
  districtName: string;
  localityName: string;
  formattedAddress: string;
  placeId: string;
  latitude: number | null;
  longitude: number | null;
  coordinateSource: string | null;
  geofenceEnabled: boolean;
  autoFetchBoundary: boolean;
}

interface GlobalLocationSelectorProps {
  value: GlobalLocationValue;
  onChange: (next: GlobalLocationValue) => void;
  compact?: boolean;
}

function generateSessionToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `sess_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function GlobalLocationSelector({
  value,
  onChange,
  compact = false,
}: GlobalLocationSelectorProps) {
  const { apiClient } = usePlatform();

  const [countries, setCountries] = useState<GeoCountryRecord[]>([...GLOBAL_COUNTRIES]);
  const [regions, setRegions] = useState<GeoAdminRegionRecord[]>([]);
  const [districts, setDistricts] = useState<GeoAdminDistrictRecord[]>([]);
  const [loadingRegions, setLoadingRegions] = useState(false);
  const [loadingDistricts, setLoadingDistricts] = useState(false);

  // Server-proxied Place Search & Autocomplete state
  const [searchText, setSearchText] = useState('');
  const [suggestions, setSuggestions] = useState<GlobalPlaceSuggestion[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [showDropdown, setShowDropdown] = useState(false);

  const sessionTokenRef = useRef<string>(generateSessionToken());
  const lastFetchedQueryRef = useRef<string>('');
  const onChangeRef = useRef(onChange);
  const valueRef = useRef(value);
  onChangeRef.current = onChange;
  valueRef.current = value;

  // Load dynamic country catalog from backend (seeded in PostgreSQL)
  useEffect(() => {
    let cancelled = false;
    apiClient
      .get<{ countries: GeoCountryRecord[] }>('/geo/countries')
      .then((res) => {
        if (!cancelled && res.data?.countries?.length) {
          setCountries(res.data.countries);
        }
      })
      .catch(() => {
        // Retain static ISO catalog fallback for selector UI
      });
    return () => {
      cancelled = true;
    };
  }, [apiClient]);

  const selectedCountry = useMemo(
    () =>
      countries.find((c) => c.iso2 === value.countryIso2.toUpperCase()) ??
      countries[0],
    [countries, value.countryIso2],
  );

  // Load ADM1 regions dynamically when country changes
  useEffect(() => {
    if (!value.countryIso2) {
      setRegions([]);
      return;
    }
    let cancelled = false;
    setLoadingRegions(true);
    apiClient
      .get<{ country: GeoCountryRecord; regions: GeoAdminRegionRecord[] }>(
        `/geo/countries/${encodeURIComponent(value.countryIso2)}/regions`,
      )
      .then((res) => {
        if (!cancelled) {
          setRegions(res.data?.regions ?? []);
        }
      })
      .catch(() => {
        if (!cancelled) setRegions([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingRegions(false);
      });
    return () => {
      cancelled = true;
    };
  }, [apiClient, value.countryIso2]);

  // Load ADM2 districts/LGAs dynamically when region changes
  useEffect(() => {
    if (!value.countryIso2 || !value.regionCode) {
      setDistricts([]);
      return;
    }
    let cancelled = false;
    setLoadingDistricts(true);
    apiClient
      .get<{ districts: GeoAdminDistrictRecord[] }>(
        `/geo/countries/${encodeURIComponent(value.countryIso2)}/regions/${encodeURIComponent(value.regionCode)}/districts`,
      )
      .then((res) => {
        if (!cancelled) {
          setDistricts(res.data?.districts ?? []);
        }
      })
      .catch(() => {
        if (!cancelled) setDistricts([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingDistricts(false);
      });
    return () => {
      cancelled = true;
    };
  }, [apiClient, value.countryIso2, value.regionCode]);

  // Debounced (>=350ms) server-proxied Places API (New) Autocomplete
  useEffect(() => {
    const trimmed = searchText.trim();
    if (trimmed.length < 3) {
      setSuggestions([]);
      setSearchError(null);
      return;
    }
    const queryKey = `${value.countryIso2}:${trimmed.toLowerCase()}`;
    if (lastFetchedQueryRef.current === queryKey) {
      return;
    }

    const timer = window.setTimeout(() => {
      lastFetchedQueryRef.current = queryKey;
      setSearching(true);
      setSearchError(null);
      apiClient
        .post<{
          provider: string;
          suggestions: GlobalPlaceSuggestion[];
        }>('/geo/places/autocomplete', {
          query: trimmed,
          countryIso2: value.countryIso2 || null,
          sessionToken: sessionTokenRef.current,
        })
        .then((res) => {
          setSuggestions(res.data?.suggestions ?? []);
          setShowDropdown(true);
        })
        .catch((err: unknown) => {
          const message =
            err instanceof Error ? err.message : 'Unable to fetch place suggestions.';
          const isQuotaError =
            (err instanceof M2ApiClientError &&
              (err.status === 429 || err.code === 'MAPS_QUOTA_EXCEEDED')) ||
            message.toLowerCase().includes('quota') ||
            message.includes('429');
          if (isQuotaError) {
            window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
          }
          setSearchError(message);
          setSuggestions([]);
        })
        .finally(() => {
          setSearching(false);
        });
    }, 350);

    return () => window.clearTimeout(timer);
  }, [apiClient, searchText, value.countryIso2]);

  const handleSelectSuggestion = async (item: GlobalPlaceSuggestion) => {
    setShowDropdown(false);
    setSearchText(item.fullText);
    setSearching(true);
    setSearchError(null);
    try {
      const res = await apiClient.get<GlobalPlaceDetails>(
        `/geo/places/${encodeURIComponent(item.placeId)}?sessionToken=${encodeURIComponent(sessionTokenRef.current)}`,
      );
      const d = res.data;
      // Rotate session token after a completed Place Details lookup
      sessionTokenRef.current = generateSessionToken();
      const current = valueRef.current;
      const nextIso2 = d.countryIso2 || current.countryIso2;
      const matchedCountry = countries.find((c) => c.iso2 === nextIso2);
      onChangeRef.current({
        ...current,
        countryIso2: nextIso2,
        countryName: d.countryName || matchedCountry?.name || current.countryName,
        regionName: d.regionName || current.regionName,
        districtName: d.districtName || current.districtName,
        localityName: d.localityName || current.localityName,
        formattedAddress: d.formattedAddress || item.fullText,
        placeId: d.placeId,
        latitude: d.latitude,
        longitude: d.longitude,
        coordinateSource: d.placeId.startsWith('osm:')
          ? 'openstreetmap_nominatim'
          : 'google_maps',
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Unable to load place details.';
      const isQuotaError =
        (err instanceof M2ApiClientError &&
          (err.status === 429 || err.code === 'MAPS_QUOTA_EXCEEDED')) ||
        message.toLowerCase().includes('quota') ||
        message.includes('429');
      if (isQuotaError) {
        window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
      }
      setSearchError(message);
    } finally {
      setSearching(false);
    }
  };

  return (
    <div className={`space-y-4 ${compact ? 'p-3' : 'p-4'} rounded-xl border border-slate-200 bg-slate-50/70`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
          <Globe2 className="w-4 h-4 text-emerald-700" />
          <span>Global Remote Organization Location</span>
        </div>
        <span className="text-[11px] font-medium text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-md px-2 py-0.5">
          Remote registration — physical visit not required
        </span>
      </div>

      {/* Places Search & Autocomplete (Server-Side Proxy) */}
      <div className="relative">
        <label className="block text-xs font-medium text-slate-700 mb-1">
          Search Address or Place (Optional Autocomplete)
        </label>
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={searchText}
            onChange={(e) => {
              setSearchText(e.target.value);
              if (e.target.value.trim().length < 3) setShowDropdown(false);
            }}
            onFocus={() => {
              if (suggestions.length > 0) setShowDropdown(true);
            }}
            placeholder={`Search street, landmark, or city in ${selectedCountry?.name ?? 'selected country'}...`}
            className="w-full pl-8 pr-8 py-2 text-sm rounded-lg border border-slate-300 bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600/30 focus:border-emerald-600"
          />
          {searching && (
            <Loader2 className="w-3.5 h-3.5 text-emerald-700 animate-spin absolute right-3 top-1/2 -translate-y-1/2" />
          )}
        </div>
        {searchError && (
          <p className="text-[11px] text-amber-700 mt-1">{searchError}</p>
        )}
        {showDropdown && suggestions.length > 0 && (
          <div className="absolute z-30 mt-1 w-full rounded-lg border border-slate-200 bg-white shadow-lg max-h-56 overflow-y-auto">
            {suggestions.map((item) => (
              <button
                key={item.placeId}
                type="button"
                onClick={() => void handleSelectSuggestion(item)}
                className="w-full text-left px-3 py-2 text-xs hover:bg-emerald-50 border-b border-slate-100 last:border-b-0 flex items-start gap-2"
              >
                <MapPin className="w-3.5 h-3.5 text-emerald-700 mt-0.5 shrink-0" />
                <div className="min-w-0">
                  <div className="font-medium text-slate-900 truncate">
                    {item.mainText}
                  </div>
                  {item.secondaryText && (
                    <div className="text-slate-500 truncate">
                      {item.secondaryText}
                    </div>
                  )}
                </div>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Dynamic Cascading Selector */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {/* 1. Country */}
        <div>
          <label className="block text-xs font-medium text-slate-700 mb-1">
            Country (ISO) *
          </label>
          <select
            value={value.countryIso2}
            onChange={(e) => {
              const iso2 = e.target.value;
              const match = countries.find((c) => c.iso2 === iso2);
              lastFetchedQueryRef.current = '';
              setSuggestions([]);
              onChange({
                ...value,
                countryIso2: iso2,
                countryName: match?.name ?? iso2,
                regionCode: '',
                regionName: '',
                districtCode: '',
                districtName: '',
                localityName: '',
                latitude: null,
                longitude: null,
                coordinateSource: null,
                placeId: '',
              });
            }}
            className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600/30 focus:border-emerald-600"
          >
            {countries.map((c) => (
              <option key={c.iso2} value={c.iso2}>
                {c.name} ({c.iso2} / {c.iso3})
              </option>
            ))}
          </select>
        </div>

        {/* 2. Dynamic ADM1 Region */}
        <div>
          <label className="block text-xs font-medium text-slate-700 mb-1">
            {selectedCountry?.adm1Label ?? 'State / Province / Region'} *
            {loadingRegions && (
              <span className="ml-1.5 text-[10px] text-slate-500">Loading...</span>
            )}
          </label>
          {regions.length > 0 ? (
            <select
              value={value.regionCode}
              onChange={(e) => {
                const code = e.target.value;
                const matched = regions.find((r) => r.code === code);
                onChange({
                  ...value,
                  regionCode: code,
                  regionName: matched?.name ?? code,
                  districtCode: '',
                  districtName: '',
                });
              }}
              className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600/30 focus:border-emerald-600"
            >
              <option value="">
                Select {selectedCountry?.adm1Label ?? 'Region'}...
              </option>
              {regions.map((r) => (
                <option key={r.code} value={r.code}>
                  {r.name}
                </option>
              ))}
            </select>
          ) : (
            <input
              type="text"
              value={value.regionName}
              onChange={(e) =>
                onChange({
                  ...value,
                  regionName: e.target.value,
                  regionCode: e.target.value
                    ? `${value.countryIso2}-${e.target.value.toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 24)}`
                    : '',
                })
              }
              placeholder={`Enter ${selectedCountry?.adm1Label ?? 'Region'}`}
              className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600/30 focus:border-emerald-600"
            />
          )}
        </div>

        {/* 3. Dynamic ADM2 District / LGA / County */}
        <div>
          <label className="block text-xs font-medium text-slate-700 mb-1">
            {selectedCountry?.adm2Label ?? 'District / County / LGA'}
            {loadingDistricts && (
              <span className="ml-1.5 text-[10px] text-slate-500">Loading...</span>
            )}
          </label>
          {districts.length > 0 ? (
            <select
              value={value.districtCode}
              onChange={(e) => {
                const code = e.target.value;
                const matched = districts.find((d) => d.code === code);
                onChange({
                  ...value,
                  districtCode: code,
                  districtName: matched?.name ?? code,
                });
              }}
              className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600/30 focus:border-emerald-600"
            >
              <option value="">
                Select {selectedCountry?.adm2Label ?? 'District'}...
              </option>
              {districts.map((d) => (
                <option key={d.code} value={d.code}>
                  {d.name}
                  {d.hasVerifiedBoundary ? ' ✓ Boundary Cached' : ''}
                </option>
              ))}
            </select>
          ) : (
            <input
              type="text"
              value={value.districtName}
              onChange={(e) =>
                onChange({
                  ...value,
                  districtName: e.target.value,
                  districtCode:
                    e.target.value && value.regionCode
                      ? `${value.regionCode}-${e.target.value.toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 32)}`
                      : '',
                })
              }
              placeholder={`Enter ${selectedCountry?.adm2Label ?? 'District'}`}
              className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600/30 focus:border-emerald-600"
            />
          )}
        </div>

        {/* 4. Optional City / Locality */}
        <div>
          <label className="block text-xs font-medium text-slate-700 mb-1">
            {selectedCountry?.localityLabel ?? 'City / Locality'} (Optional)
          </label>
          <input
            type="text"
            value={value.localityName}
            onChange={(e) =>
              onChange({ ...value, localityName: e.target.value })
            }
            placeholder={`Enter ${selectedCountry?.localityLabel ?? 'City / Locality'}`}
            className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600/30 focus:border-emerald-600"
          />
        </div>
      </div>

      {/* Formatted / Street Address */}
      <div>
        <label className="block text-xs font-medium text-slate-700 mb-1">
          Office / Formatted Address (Optional)
        </label>
        <input
          type="text"
          value={value.formattedAddress}
          onChange={(e) =>
            onChange({ ...value, formattedAddress: e.target.value })
          }
          placeholder="Street address or headquarters description"
          className="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 bg-white focus:outline-none focus:ring-2 focus:ring-emerald-600/30 focus:border-emerald-600"
        />
      </div>

      {/* Separate Geofencing Policy Controls */}
      <div className="pt-2 border-t border-slate-200 space-y-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800">
          <ShieldCheck className="w-3.5 h-3.5 text-emerald-700" />
          <span>Geofencing &amp; Boundary Retrieval Policy</span>
        </div>
        <label className="flex items-start gap-2 text-xs text-slate-700 cursor-pointer">
          <input
            type="checkbox"
            checked={value.autoFetchBoundary}
            onChange={(e) =>
              onChange({ ...value, autoFetchBoundary: e.target.checked })
            }
            className="mt-0.5 rounded border-slate-300 text-emerald-700 focus:ring-emerald-600"
          />
          <span>
            Automatically retrieve &amp; validate Polygon/MultiPolygon boundary from{' '}
            <strong>geoBoundaries</strong> (with OpenStreetMap fallback). If temporarily
            unavailable, registration still succeeds with status{' '}
            <code className="text-[11px] bg-slate-200/70 px-1 rounded">PENDING_BOUNDARY</code>.
          </span>
        </label>
        <label className="flex items-start gap-2 text-xs text-slate-700 cursor-pointer">
          <input
            type="checkbox"
            checked={value.geofenceEnabled}
            onChange={(e) =>
              onChange({ ...value, geofenceEnabled: e.target.checked })
            }
            className="mt-0.5 rounded border-slate-300 text-emerald-700 focus:ring-emerald-600"
          />
          <span>
            Enable physical-location geofencing enforcement{' '}
            <strong>only after</strong> a verified geographic boundary exists.
          </span>
        </label>
      </div>

      {value.latitude !== null && value.longitude !== null && (
        <div className="text-[11px] text-slate-600 flex flex-wrap items-center gap-x-3 gap-y-1">
          <span>
            Resolved Point: <strong>{value.latitude.toFixed(5)}</strong>,{' '}
            <strong>{value.longitude.toFixed(5)}</strong>
          </span>
          {value.coordinateSource && (
            <span>Source: {value.coordinateSource}</span>
          )}
          {value.placeId && (
            <span className="truncate max-w-[220px]">Place ID: {value.placeId}</span>
          )}
        </div>
      )}
    </div>
  );
}
