import type { LgaBoundaryGeometry } from './attendanceGps.ts';

export type GeofencePolicyStatus =
  | 'DISABLED'
  | 'ENABLED'
  | 'PENDING_BOUNDARY'
  | 'BOUNDARY_UNAVAILABLE'
  | 'BOUNDARY_VERIFIED';

export type GeoBoundarySourceProvider =
  | 'geoboundaries'
  | 'openstreetmap_nominatim'
  | 'manual_upload';

export type GeoBoundaryRecordStatus =
  | 'VERIFIED'
  | 'PENDING_REVIEW'
  | 'SUPERSEDED'
  | 'UNAVAILABLE';

export interface GeoCountryRecord {
  readonly iso2: string;
  readonly iso3: string;
  readonly name: string;
  readonly officialName: string;
  readonly adm1Label: string;
  readonly adm2Label: string;
  readonly localityLabel: string;
  readonly currencyCode: string | null;
  readonly callingCode: string | null;
  readonly isActive: boolean;
  readonly isProhibitedTerritory: boolean;
}

export interface GeoAdminRegionRecord {
  readonly code: string;
  readonly countryIso2: string;
  readonly countryIso3: string;
  readonly name: string;
  readonly adminLevel: number;
  readonly source: string;
  readonly externalId: string | null;
}

export interface GeoAdminDistrictRecord {
  readonly code: string;
  readonly countryIso2: string;
  readonly countryIso3: string;
  readonly regionCode: string;
  readonly regionName: string;
  readonly name: string;
  readonly adminLevel: number;
  readonly source: string;
  readonly externalId: string | null;
  readonly hasVerifiedBoundary?: boolean;
  readonly boundaryStatus?: GeoBoundaryRecordStatus | null;
}

export interface GeoBoundarySummary {
  readonly id: string;
  readonly boundaryCode: string;
  readonly countryIso2: string;
  readonly countryIso3: string;
  readonly adminLevel: number;
  readonly regionCode: string | null;
  readonly regionName: string | null;
  readonly districtCode: string | null;
  readonly districtName: string | null;
  readonly geometryType: 'Polygon' | 'MultiPolygon';
  readonly boundingBox: readonly [number, number, number, number];
  readonly vertexCount: number;
  readonly sourceProvider: GeoBoundarySourceProvider;
  readonly sourceName: string;
  readonly sourceUrl: string | null;
  readonly license: string | null;
  readonly referenceDate: string | null;
  readonly boundaryExternalId: string | null;
  readonly retrievedAt: string;
  readonly status: GeoBoundaryRecordStatus;
  readonly verifiedAt: string | null;
}

export interface GeoBoundaryDetail extends GeoBoundarySummary {
  readonly geometry: LgaBoundaryGeometry;
}

export interface OrganizationLocationRecord {
  readonly organizationId: string;
  readonly countryIso2: string | null;
  readonly countryIso3: string | null;
  readonly countryName: string | null;
  readonly regionCode: string | null;
  readonly regionName: string | null;
  readonly districtCode: string | null;
  readonly districtName: string | null;
  readonly localityName: string | null;
  readonly formattedAddress: string | null;
  readonly placeId: string | null;
  readonly latitude: number | null;
  readonly longitude: number | null;
  readonly coordinateSource: string | null;
  readonly coordinateExpiresAt: string | null;
  readonly geofenceEnabled: boolean;
  readonly geofenceStatus: GeofencePolicyStatus;
  readonly boundaryId: string | null;
  readonly boundary: GeoBoundarySummary | null;
  readonly lastBoundaryAttemptAt: string | null;
  readonly lastBoundaryError: string | null;
  readonly updatedAt: string | null;
}

export interface GlobalPlaceSuggestion {
  readonly placeId: string;
  readonly mainText: string;
  readonly secondaryText: string;
  readonly fullText: string;
}

export interface GlobalPlaceDetails {
  readonly placeId: string;
  readonly displayName: string;
  readonly formattedAddress: string;
  readonly latitude: number | null;
  readonly longitude: number | null;
  readonly countryIso2: string | null;
  readonly countryName: string | null;
  readonly regionName: string | null;
  readonly districtName: string | null;
  readonly localityName: string | null;
}

export interface GlobalGeocodeResult {
  readonly formattedAddress: string;
  readonly placeId: string | null;
  readonly latitude: number;
  readonly longitude: number;
  readonly countryIso2: string | null;
  readonly countryName: string | null;
  readonly regionName: string | null;
  readonly districtName: string | null;
  readonly localityName: string | null;
  readonly provider: 'google_maps' | 'openstreetmap_nominatim';
}

export interface BoundaryResolutionResult {
  readonly success: boolean;
  readonly status: GeofencePolicyStatus;
  readonly cacheHit: boolean;
  readonly providerUsed: GeoBoundarySourceProvider | null;
  readonly fallbackAttempted: boolean;
  readonly boundary: GeoBoundarySummary | null;
  readonly message: string;
  readonly errorDetail?: string | null;
}
