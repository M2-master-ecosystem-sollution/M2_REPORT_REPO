/// <reference types="google.maps" />
import { useEffect, useMemo, useRef } from 'react';
import {
  APIProvider,
  AdvancedMarker,
  Map as GoogleMap,
  useMap,
} from '@vis.gl/react-google-maps';
import { ShieldAlert, ShieldCheck } from 'lucide-react';
import type {
  GeoBoundaryDetail,
  GeofencePolicyStatus,
} from '../../../shared/types/globalGeo.ts';

interface BoundaryOverlayProps {
  boundary: GeoBoundaryDetail | null;
  fallbackLat: number | null;
  fallbackLng: number | null;
}

function GeoJsonBoundaryOverlay({
  boundary,
  fallbackLat,
  fallbackLng,
}: BoundaryOverlayProps) {
  const map = useMap();
  const polygonsRef = useRef<google.maps.Polygon[]>([]);

  useEffect(() => {
    if (!map) return;

    // Clear previous imperative overlays cleanly
    for (const poly of polygonsRef.current) {
      poly.setMap(null);
    }
    polygonsRef.current = [];

    if (!boundary?.geometry) {
      if (fallbackLat !== null && fallbackLng !== null) {
        map.setCenter({ lat: fallbackLat, lng: fallbackLng });
        map.setZoom(11);
      }
      return;
    }

    const toPaths = (
      rings: readonly (readonly (readonly [number, number])[])[],
    ): google.maps.LatLngLiteral[][] =>
      rings.map((ring) => ring.map(([lng, lat]) => ({ lat, lng })));

    const geom = boundary.geometry;
    const polyCoordGroups =
      geom.type === 'Polygon'
        ? [geom.coordinates as readonly (readonly (readonly [number, number])[])[]]
        : (geom.coordinates as readonly (readonly (readonly (readonly [number, number])[])[])[]);

    const created: google.maps.Polygon[] = [];
    for (const rings of polyCoordGroups) {
      const poly = new google.maps.Polygon({
        paths: toPaths(rings),
        strokeColor: '#047857',
        strokeOpacity: 0.9,
        strokeWeight: 2,
        fillColor: '#10b981',
        fillOpacity: 0.2,
      });
      poly.setMap(map);
      created.push(poly);
    }
    polygonsRef.current = created;

    const [south, north, west, east] = boundary.boundingBox;
    if (
      Number.isFinite(south) &&
      Number.isFinite(north) &&
      Number.isFinite(west) &&
      Number.isFinite(east)
    ) {
      const bounds = new google.maps.LatLngBounds(
        { lat: south, lng: west },
        { lat: north, lng: east },
      );
      map.fitBounds(bounds, 24);
    }

    return () => {
      for (const poly of created) {
        poly.setMap(null);
      }
      polygonsRef.current = [];
    };
  }, [map, boundary, fallbackLat, fallbackLng]);

  return null;
}

interface GeoBoundaryMapPreviewProps {
  title: string;
  countryIso2?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  geofenceStatus: GeofencePolicyStatus;
  boundary: GeoBoundaryDetail | null;
}

export function GeoBoundaryMapPreview({
  title,
  countryIso2,
  latitude,
  longitude,
  geofenceStatus,
  boundary,
}: GeoBoundaryMapPreviewProps) {
  const apiKey = (import.meta.env.VITE_GOOGLE_MAPS_API_KEY as string | undefined)?.trim();

  const center = useMemo(() => {
    if (typeof latitude === 'number' && typeof longitude === 'number') {
      return { lat: latitude, lng: longitude };
    }
    if (boundary?.boundingBox) {
      const [south, north, west, east] = boundary.boundingBox;
      return { lat: (south + north) / 2, lng: (west + east) / 2 };
    }
    return null;
  }, [latitude, longitude, boundary]);

  const statusTone =
    geofenceStatus === 'ENABLED'
      ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
      : geofenceStatus === 'BOUNDARY_VERIFIED'
        ? 'bg-blue-50 text-blue-800 border-blue-200'
        : geofenceStatus === 'PENDING_BOUNDARY'
          ? 'bg-amber-50 text-amber-800 border-amber-200'
          : geofenceStatus === 'BOUNDARY_UNAVAILABLE'
            ? 'bg-red-50 text-red-800 border-red-200'
            : 'bg-slate-100 text-slate-700 border-slate-200';

  return (
    <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
      <div className="px-3.5 py-2.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-semibold text-slate-900">{title}</div>
        <span
          className={`inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-md border ${statusTone}`}
        >
          {geofenceStatus === 'ENABLED' || geofenceStatus === 'BOUNDARY_VERIFIED' ? (
            <ShieldCheck className="w-3 h-3" />
          ) : (
            <ShieldAlert className="w-3 h-3" />
          )}
          {geofenceStatus}
        </span>
      </div>

      {apiKey && center ? (
        <div className="h-72 w-full">
          <APIProvider
            apiKey={apiKey}
            language="en"
            region={(countryIso2 || 'US').toUpperCase()}
          >
            <GoogleMap
              defaultCenter={center}
              defaultZoom={boundary ? 10 : 12}
              mapId="DEMO_MAP_ID"
              internalUsageAttributionIds={['gmp_mcp_codeassist_v1_aistudio']}
              gestureHandling="cooperative"
              className="w-full h-full"
            >
              <AdvancedMarker position={center} title={title} />
              <GeoJsonBoundaryOverlay
                boundary={boundary}
                fallbackLat={center.lat}
                fallbackLng={center.lng}
              />
            </GoogleMap>
          </APIProvider>
        </div>
      ) : (
        <div className="h-44 px-4 flex flex-col items-center justify-center text-center bg-slate-50 text-slate-600 text-xs gap-1.5">
          <div className="font-medium text-slate-800">
            {center
              ? `Location Pin: ${center.lat.toFixed(5)}, ${center.lng.toFixed(5)}`
              : 'No geographic coordinates available yet.'}
          </div>
          <div className="max-w-sm text-[11px] text-slate-500">
            {!apiKey
              ? 'Interactive Google Maps preview activates once VITE_GOOGLE_MAPS_API_KEY is available in the runtime.'
              : 'Select a region, district, or place above to visualize the location and verified administrative boundary.'}
          </div>
        </div>
      )}

      {boundary && (
        <div className="px-3.5 py-2.5 border-t border-slate-100 bg-slate-50/60 text-[11px] text-slate-600 grid grid-cols-2 sm:grid-cols-4 gap-2">
          <div>
            <span className="text-slate-400 block">Geometry</span>
            <strong className="text-slate-800">
              {boundary.geometryType} ({boundary.vertexCount} pts)
            </strong>
          </div>
          <div>
            <span className="text-slate-400 block">Provider</span>
            <strong className="text-slate-800">{boundary.sourceProvider}</strong>
          </div>
          <div>
            <span className="text-slate-400 block">Reference Date</span>
            <strong className="text-slate-800">
              {boundary.referenceDate ?? 'N/A'}
            </strong>
          </div>
          <div className="truncate">
            <span className="text-slate-400 block">License</span>
            <strong className="text-slate-800" title={boundary.license ?? ''}>
              {boundary.license ?? 'Open Data'}
            </strong>
          </div>
        </div>
      )}
    </div>
  );
}
