import { and, desc, eq } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  geoAdminDistricts,
  geoAdminRegions,
  geoCountries,
  geographicBoundaries,
  organizationAttendancePolicies,
  organizationLocations,
  organizations,
} from '../../db/schema.ts';
import {
  GLOBAL_ADMIN_SEED_BUNDLES,
  GLOBAL_COUNTRIES,
  buildGlobalAdminCode,
  findGlobalCountry,
  normalizeGlobalAdminName,
} from '../../shared/data/globalCountries.ts';
import {
  NIGERIA_STATES_AND_LGAS,
  buildNigeriaLgaCode,
  normalizeNigeriaAdminName,
} from '../../shared/data/nigeriaLgas.ts';
import type { LgaBoundaryGeometry } from '../../shared/types/attendanceGps.ts';
import type {
  BoundaryResolutionResult,
  GeoAdminDistrictRecord,
  GeoAdminRegionRecord,
  GeoBoundaryDetail,
  GeoBoundarySummary,
  GeoCountryRecord,
  GeofencePolicyStatus,
  OrganizationLocationRecord,
} from '../../shared/types/globalGeo.ts';
import { NotFoundError, ValidationError } from '../errors/AppError.ts';
import {
  computeBoundaryCentroid,
  listBoundaryUnitNamesFromGeoBoundaries,
  mapGeoBoundaryDetail,
  mapGeoBoundarySummary,
  retrieveOrFallbackGlobalBoundary,
  upsertValidatedBoundaryRecord,
} from './geoBoundariesService.ts';
import { isPointInLgaBoundaryGeometry } from './geofenceService.ts';
import { geocodeGlobalLocation } from './googleMapsProxyService.ts';

let seedPromise: Promise<void> | null = null;
let seeded = false;

export async function ensureGlobalGeoCatalogSeeded(): Promise<void> {
  if (seeded) return;
  if (seedPromise) return seedPromise;

  seedPromise = (async () => {
    try {
      // Seed ISO country catalog idempotently
      for (const country of GLOBAL_COUNTRIES) {
        await db
          .insert(geoCountries)
          .values({
            iso2: country.iso2,
            iso3: country.iso3,
            name: country.name,
            officialName: country.officialName,
            adm1Label: country.adm1Label,
            adm2Label: country.adm2Label,
            localityLabel: country.localityLabel,
            currencyCode: country.currencyCode,
            callingCode: country.callingCode,
            isActive: country.isActive,
            isProhibitedTerritory: country.isProhibitedTerritory,
          })
          .onConflictDoNothing({ target: geoCountries.iso2 });
      }

      // Check if regions already populated to skip repetitive bulk upsert
      const existingRegions = await db
        .select({ id: geoAdminRegions.id })
        .from(geoAdminRegions)
        .limit(1);

      if (existingRegions.length === 0) {
        // Seed Nigeria's 36 states + FCT and 774 LGAs
        const ngRegionValues = NIGERIA_STATES_AND_LGAS.map((st) => ({
          code: `NG-${st.stateCode}`,
          countryIso2: 'NG',
          countryIso3: 'NGA',
          name: st.stateName,
          nameNormalized: normalizeNigeriaAdminName(st.stateName),
          adminLevel: 1,
          source: 'nigeria_lga_registry',
        }));
        await db
          .insert(geoAdminRegions)
          .values(ngRegionValues)
          .onConflictDoNothing({ target: geoAdminRegions.code });

        const ngDistrictValues = NIGERIA_STATES_AND_LGAS.flatMap((st) =>
          st.lgas.map((lga) => ({
            code: buildNigeriaLgaCode(st.stateCode, lga),
            countryIso2: 'NG',
            countryIso3: 'NGA',
            regionCode: `NG-${st.stateCode}`,
            regionName: st.stateName,
            name: lga,
            nameNormalized: normalizeNigeriaAdminName(lga),
            adminLevel: 2,
            source: 'nigeria_lga_registry',
          })),
        );
        // Batch insert Nigerian LGAs
        for (let i = 0; i < ngDistrictValues.length; i += 200) {
          await db
            .insert(geoAdminDistricts)
            .values(ngDistrictValues.slice(i, i + 200))
            .onConflictDoNothing({ target: geoAdminDistricts.code });
        }

        // Seed global bundles (Ghana, Kenya, UK, USA, South Africa)
        for (const bundle of GLOBAL_ADMIN_SEED_BUNDLES) {
          const regionRows = bundle.regions.map((r) => ({
            code: r.code,
            countryIso2: bundle.iso2,
            countryIso3: bundle.iso3,
            name: r.name,
            nameNormalized: normalizeGlobalAdminName(r.name) || r.name.toLowerCase(),
            adminLevel: 1,
            source: 'global_admin_registry',
          }));
          if (regionRows.length > 0) {
            await db
              .insert(geoAdminRegions)
              .values(regionRows)
              .onConflictDoNothing({ target: geoAdminRegions.code });
          }

          const districtRows = bundle.regions.flatMap((r) =>
            r.districts.map((d) => ({
              code: buildGlobalAdminCode(bundle.iso2, r.code, d),
              countryIso2: bundle.iso2,
              countryIso3: bundle.iso3,
              regionCode: r.code,
              regionName: r.name,
              name: d,
              nameNormalized: normalizeGlobalAdminName(d) || d.toLowerCase(),
              adminLevel: 2,
              source: 'global_admin_registry',
            })),
          );
          if (districtRows.length > 0) {
            await db
              .insert(geoAdminDistricts)
              .values(districtRows)
              .onConflictDoNothing({ target: geoAdminDistricts.code });
          }
        }
      }

      seeded = true;
    } finally {
      seedPromise = null;
    }
  })();

  return seedPromise;
}

export async function listGlobalCountries(search?: string): Promise<GeoCountryRecord[]> {
  await ensureGlobalGeoCatalogSeeded();
  const rows = await db
    .select()
    .from(geoCountries)
    .where(eq(geoCountries.isActive, true))
    .orderBy(geoCountries.name);

  const term = search?.trim().toLowerCase() || '';
  return rows
    .filter((r) => {
      if (!term) return true;
      return (
        r.name.toLowerCase().includes(term) ||
        r.officialName.toLowerCase().includes(term) ||
        r.iso2.toLowerCase().includes(term) ||
        r.iso3.toLowerCase().includes(term)
      );
    })
    .map((r) => ({
      iso2: r.iso2,
      iso3: r.iso3,
      name: r.name,
      officialName: r.officialName,
      adm1Label: r.adm1Label,
      adm2Label: r.adm2Label,
      localityLabel: r.localityLabel,
      currencyCode: r.currencyCode ?? null,
      callingCode: r.callingCode ?? null,
      isActive: r.isActive,
      isProhibitedTerritory: r.isProhibitedTerritory,
    }));
}

export async function getGlobalCountryByIso(iso: string): Promise<GeoCountryRecord | null> {
  await ensureGlobalGeoCatalogSeeded();
  const upper = iso.trim().toUpperCase();
  const rows = await db
    .select()
    .from(geoCountries)
    .where(eq(geoCountries.iso2, upper))
    .limit(1);
  if (rows[0]) {
    const r = rows[0];
    return {
      iso2: r.iso2,
      iso3: r.iso3,
      name: r.name,
      officialName: r.officialName,
      adm1Label: r.adm1Label,
      adm2Label: r.adm2Label,
      localityLabel: r.localityLabel,
      currencyCode: r.currencyCode ?? null,
      callingCode: r.callingCode ?? null,
      isActive: r.isActive,
      isProhibitedTerritory: r.isProhibitedTerritory,
    };
  }
  const fallback = findGlobalCountry(upper);
  return fallback ?? null;
}

export async function listGlobalAdminRegions(
  countryIso2: string,
  search?: string,
): Promise<{
  country: GeoCountryRecord;
  regions: GeoAdminRegionRecord[];
  source: string;
}> {
  const country = await getGlobalCountryByIso(countryIso2);
  if (!country) {
    throw new NotFoundError(`Country "${countryIso2}" was not found.`);
  }

  let rows = await db
    .select()
    .from(geoAdminRegions)
    .where(eq(geoAdminRegions.countryIso2, country.iso2))
    .orderBy(geoAdminRegions.name);

  let source = 'database_cache';

  // Dynamically fetch ADM1 names from geoBoundaries for countries not yet seeded
  if (rows.length === 0) {
    const live = await listBoundaryUnitNamesFromGeoBoundaries(country.iso3, 'ADM1');
    if (live.names.length > 0) {
      source = 'geoboundaries_live';
      const toInsert = live.names.map((name) => ({
        code: buildGlobalAdminCode(country.iso2, name),
        countryIso2: country.iso2,
        countryIso3: country.iso3,
        name,
        nameNormalized: normalizeGlobalAdminName(name) || name.toLowerCase(),
        adminLevel: 1,
        source: 'geoboundaries',
      }));
      for (let i = 0; i < toInsert.length; i += 100) {
        await db
          .insert(geoAdminRegions)
          .values(toInsert.slice(i, i + 100))
          .onConflictDoNothing({ target: geoAdminRegions.code });
      }
      rows = await db
        .select()
        .from(geoAdminRegions)
        .where(eq(geoAdminRegions.countryIso2, country.iso2))
        .orderBy(geoAdminRegions.name);
    }
  }

  const term = search?.trim().toLowerCase() || '';
  const regions = rows
    .filter((r) => !term || r.name.toLowerCase().includes(term) || r.code.toLowerCase().includes(term))
    .map((r) => ({
      code: r.code,
      countryIso2: r.countryIso2,
      countryIso3: r.countryIso3,
      name: r.name,
      adminLevel: r.adminLevel,
      source: r.source,
      externalId: r.externalId ?? null,
    }));

  return { country, regions, source };
}

export async function listGlobalAdminDistricts(
  countryIso2: string,
  regionCode: string,
  search?: string,
): Promise<{
  country: GeoCountryRecord;
  region: GeoAdminRegionRecord | null;
  districts: GeoAdminDistrictRecord[];
  source: string;
}> {
  const country = await getGlobalCountryByIso(countryIso2);
  if (!country) {
    throw new NotFoundError(`Country "${countryIso2}" was not found.`);
  }

  const normalizedRegionCode = regionCode.trim().toUpperCase();
  const [regionRow] = await db
    .select()
    .from(geoAdminRegions)
    .where(
      and(
        eq(geoAdminRegions.countryIso2, country.iso2),
        eq(geoAdminRegions.code, normalizedRegionCode),
      ),
    )
    .limit(1);

  let rows = await db
    .select()
    .from(geoAdminDistricts)
    .where(
      and(
        eq(geoAdminDistricts.countryIso2, country.iso2),
        eq(geoAdminDistricts.regionCode, normalizedRegionCode),
      ),
    )
    .orderBy(geoAdminDistricts.name);

  let source = 'database_cache';

  // If no region-scoped districts are cached yet, attempt dynamic geoBoundaries ADM2 fetch
  if (rows.length === 0) {
    const live = await listBoundaryUnitNamesFromGeoBoundaries(country.iso3, 'ADM2');
    if (live.names.length > 0) {
      source = 'geoboundaries_live';
      const fallbackRegionName = regionRow?.name ?? normalizedRegionCode;
      const toInsert = live.names.slice(0, 400).map((name) => ({
        code: buildGlobalAdminCode(country.iso2, normalizedRegionCode, name),
        countryIso2: country.iso2,
        countryIso3: country.iso3,
        regionCode: normalizedRegionCode,
        regionName: fallbackRegionName,
        name,
        nameNormalized: normalizeGlobalAdminName(name) || name.toLowerCase(),
        adminLevel: 2,
        source: 'geoboundaries',
      }));
      for (let i = 0; i < toInsert.length; i += 100) {
        await db
          .insert(geoAdminDistricts)
          .values(toInsert.slice(i, i + 100))
          .onConflictDoNothing({ target: geoAdminDistricts.code });
      }
      rows = await db
        .select()
        .from(geoAdminDistricts)
        .where(
          and(
            eq(geoAdminDistricts.countryIso2, country.iso2),
            eq(geoAdminDistricts.regionCode, normalizedRegionCode),
          ),
        )
        .orderBy(geoAdminDistricts.name);
    }
  }

  // Enrich with cached boundary status
  const boundaryRows = await db
    .select({
      boundaryCode: geographicBoundaries.boundaryCode,
      districtCode: geographicBoundaries.districtCode,
      nameNormalized: geographicBoundaries.nameNormalized,
      status: geographicBoundaries.status,
    })
    .from(geographicBoundaries)
    .where(eq(geographicBoundaries.countryIso3, country.iso3));

  const byCode = new Map<string, string>();
  const byNorm = new Map<string, string>();
  for (const b of boundaryRows) {
    byCode.set(b.boundaryCode, b.status);
    if (b.districtCode) byCode.set(b.districtCode, b.status);
    byNorm.set(b.nameNormalized, b.status);
  }

  const term = search?.trim().toLowerCase() || '';
  const districts: GeoAdminDistrictRecord[] = rows
    .filter((r) => !term || r.name.toLowerCase().includes(term) || r.code.toLowerCase().includes(term))
    .map((r) => {
      const bStatus =
        byCode.get(r.code) ?? byNorm.get(r.nameNormalized) ?? null;
      return {
        code: r.code,
        countryIso2: r.countryIso2,
        countryIso3: r.countryIso3,
        regionCode: r.regionCode,
        regionName: r.regionName,
        name: r.name,
        adminLevel: r.adminLevel,
        source: r.source,
        externalId: r.externalId ?? null,
        hasVerifiedBoundary: bStatus === 'VERIFIED',
        boundaryStatus: bStatus as GeoAdminDistrictRecord['boundaryStatus'],
      };
    });

  return {
    country,
    region: regionRow
      ? {
          code: regionRow.code,
          countryIso2: regionRow.countryIso2,
          countryIso3: regionRow.countryIso3,
          name: regionRow.name,
          adminLevel: regionRow.adminLevel,
          source: regionRow.source,
          externalId: regionRow.externalId ?? null,
        }
      : null,
    districts,
    source,
  };
}

export async function getOrganizationLocationRecord(
  organizationId: number,
): Promise<OrganizationLocationRecord | null> {
  const [loc] = await db
    .select()
    .from(organizationLocations)
    .where(eq(organizationLocations.organizationId, organizationId))
    .limit(1);

  if (!loc) return null;

  let boundary: GeoBoundarySummary | null = null;
  if (loc.boundaryId) {
    const [bRow] = await db
      .select()
      .from(geographicBoundaries)
      .where(eq(geographicBoundaries.id, loc.boundaryId))
      .limit(1);
    if (bRow) {
      boundary = mapGeoBoundarySummary(bRow);
    }
  }

  return {
    organizationId: String(loc.organizationId),
    countryIso2: loc.countryIso2 ?? null,
    countryIso3: loc.countryIso3 ?? null,
    countryName: loc.countryName ?? null,
    regionCode: loc.regionCode ?? null,
    regionName: loc.regionName ?? null,
    districtCode: loc.districtCode ?? null,
    districtName: loc.districtName ?? null,
    localityName: loc.localityName ?? null,
    formattedAddress: loc.formattedAddress ?? null,
    placeId: loc.placeId ?? null,
    latitude: loc.latitude ?? null,
    longitude: loc.longitude ?? null,
    coordinateSource: loc.coordinateSource ?? null,
    coordinateExpiresAt: loc.coordinateExpiresAt
      ? loc.coordinateExpiresAt.toISOString()
      : null,
    geofenceEnabled: Boolean(loc.geofenceEnabled),
    geofenceStatus: (loc.geofenceStatus as GeofencePolicyStatus) || 'DISABLED',
    boundaryId: loc.boundaryId ? String(loc.boundaryId) : null,
    boundary,
    lastBoundaryAttemptAt: loc.lastBoundaryAttemptAt
      ? loc.lastBoundaryAttemptAt.toISOString()
      : null,
    lastBoundaryError: loc.lastBoundaryError ?? null,
    updatedAt: loc.updatedAt.toISOString(),
  };
}

export async function configureOrganizationRemoteLocation(input: {
  organizationId: number;
  countryIso2?: string | null;
  countryName?: string | null;
  regionCode?: string | null;
  regionName?: string | null;
  districtCode?: string | null;
  districtName?: string | null;
  localityName?: string | null;
  formattedAddress?: string | null;
  placeId?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  coordinateSource?: string | null;
  geofenceEnabled?: boolean;
  autoFetchBoundary?: boolean;
  forceRefreshBoundary?: boolean;
  actorUserId: number;
}): Promise<{
  location: OrganizationLocationRecord;
  resolution: BoundaryResolutionResult;
}> {
  await ensureGlobalGeoCatalogSeeded();
  const country =
    (input.countryIso2 ? await getGlobalCountryByIso(input.countryIso2) : null) ??
    (input.countryName ? findGlobalCountry(input.countryName) ?? null : null);

  if (!country) {
    throw new ValidationError(
      'Please select a valid supported country from the global directory.',
    );
  }

  const regionName = input.regionName?.trim() || null;
  const districtName = input.districtName?.trim() || null;
  const regionCode =
    input.regionCode?.trim().toUpperCase() ||
    (regionName ? buildGlobalAdminCode(country.iso2, regionName) : null);
  const districtCode =
    input.districtCode?.trim().toUpperCase() ||
    (districtName && regionCode
      ? buildGlobalAdminCode(country.iso2, regionCode, districtName)
      : null);

  const shouldResolveBoundary =
    input.autoFetchBoundary !== false && Boolean(districtName || regionName);

  let resolvedBoundary: typeof geographicBoundaries.$inferSelect | null = null;
  let cacheHit = false;
  let providerUsed: BoundaryResolutionResult['providerUsed'] = null;
  let fallbackAttempted = false;
  let lastBoundaryError: string | null = null;
  const attemptAt = shouldResolveBoundary ? new Date() : null;

  if (shouldResolveBoundary) {
    const res = await retrieveOrFallbackGlobalBoundary({
      organizationId: input.organizationId,
      countryIso2: country.iso2,
      countryIso3: country.iso3,
      countryName: country.name,
      regionCode,
      regionName,
      districtCode,
      districtName,
      actorUserId: input.actorUserId,
      forceRefresh: input.forceRefreshBoundary,
    });
    resolvedBoundary = res.boundary;
    cacheHit = res.cacheHit;
    providerUsed = res.providerUsed;
    fallbackAttempted = res.fallbackAttempted;
    lastBoundaryError = res.errorMessage;
  }

  // Determine coordinates without ever fabricating them
  let latitude =
    typeof input.latitude === 'number' && Number.isFinite(input.latitude)
      ? input.latitude
      : null;
  let longitude =
    typeof input.longitude === 'number' && Number.isFinite(input.longitude)
      ? input.longitude
      : null;
  let coordinateSource = input.coordinateSource ?? (latitude !== null ? 'user_supplied' : null);
  let coordinateExpiresAt: Date | null = null;

  // Enforce Google Maps Platform 30-day lat/lng cache TTL when sourced from Google
  if (coordinateSource === 'google_maps' && latitude !== null && longitude !== null) {
    coordinateExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  }

  // If no coordinates were supplied, derive centroid from the verified open boundary OR live geocode
  if ((latitude === null || longitude === null) && resolvedBoundary) {
    const centroid = computeBoundaryCentroid(resolvedBoundary.boundingBox);
    latitude = centroid.latitude;
    longitude = centroid.longitude;
    coordinateSource = 'boundary_centroid';
    coordinateExpiresAt = null;
  } else if (
    (latitude === null || longitude === null) &&
    (input.formattedAddress || districtName || regionName)
  ) {
    const query = [input.formattedAddress, districtName, regionName, country.name]
      .filter((p): p is string => Boolean(p && p.trim()))
      .join(', ');
    const geocoded = await geocodeGlobalLocation({
      address: query,
      countryIso2: country.iso2,
    }).catch(() => null);
    if (geocoded) {
      latitude = geocoded.latitude;
      longitude = geocoded.longitude;
      coordinateSource = geocoded.provider;
      if (geocoded.provider === 'google_maps') {
        coordinateExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
      }
    }
  }

  // Compute geofencing status strictly separating registration from enforcement
  const wantEnabled = Boolean(input.geofenceEnabled);
  let geofenceStatus: GeofencePolicyStatus;
  let effectiveGeofenceEnabled = false;

  if (resolvedBoundary && resolvedBoundary.status === 'VERIFIED') {
    if (wantEnabled) {
      geofenceStatus = 'ENABLED';
      effectiveGeofenceEnabled = true;
    } else {
      geofenceStatus = 'BOUNDARY_VERIFIED';
      effectiveGeofenceEnabled = false;
    }
  } else if (wantEnabled) {
    geofenceStatus = 'PENDING_BOUNDARY';
    effectiveGeofenceEnabled = false;
  } else if (shouldResolveBoundary) {
    geofenceStatus = 'BOUNDARY_UNAVAILABLE';
    effectiveGeofenceEnabled = false;
  } else {
    geofenceStatus = 'DISABLED';
    effectiveGeofenceEnabled = false;
  }

  const now = new Date();
  await db
    .insert(organizationLocations)
    .values({
      organizationId: input.organizationId,
      countryIso2: country.iso2,
      countryIso3: country.iso3,
      countryName: country.name,
      regionCode,
      regionName,
      districtCode,
      districtName,
      localityName: input.localityName?.trim() || null,
      formattedAddress: input.formattedAddress?.trim() || null,
      placeId: input.placeId?.trim() || null,
      latitude,
      longitude,
      coordinateSource,
      coordinateExpiresAt,
      boundaryId: resolvedBoundary?.id ?? null,
      geofenceEnabled: effectiveGeofenceEnabled,
      geofenceStatus,
      lastBoundaryAttemptAt: attemptAt,
      lastBoundaryError,
      updatedByUserId: input.actorUserId,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [organizationLocations.organizationId],
      set: {
        countryIso2: country.iso2,
        countryIso3: country.iso3,
        countryName: country.name,
        regionCode,
        regionName,
        districtCode,
        districtName,
        localityName: input.localityName?.trim() || null,
        formattedAddress: input.formattedAddress?.trim() || null,
        placeId: input.placeId?.trim() || null,
        latitude,
        longitude,
        coordinateSource,
        coordinateExpiresAt,
        boundaryId: resolvedBoundary?.id ?? null,
        geofenceEnabled: effectiveGeofenceEnabled,
        geofenceStatus,
        lastBoundaryAttemptAt: attemptAt,
        lastBoundaryError,
        updatedByUserId: input.actorUserId,
        updatedAt: now,
      },
    });

  // Keep organizations & attendance policy synchronized
  await db
    .update(organizations)
    .set({
      country: country.name,
      stateName: regionName,
      lgaName: districtName,
      countryIso2: country.iso2,
      countryIso3: country.iso3,
      adminRegionCode: regionCode,
      adminRegionName: regionName,
      adminDistrictCode: districtCode,
      adminDistrictName: districtName,
      localityName: input.localityName?.trim() || null,
      formattedAddress: input.formattedAddress?.trim() || null,
      placeId: input.placeId?.trim() || null,
      geofenceConfigured: Boolean(resolvedBoundary && resolvedBoundary.status === 'VERIFIED'),
      geofenceEnabled: effectiveGeofenceEnabled,
      geofenceStatus,
      geofenceBoundaryId: resolvedBoundary?.id ?? null,
      updatedAt: now,
    })
    .where(eq(organizations.id, input.organizationId));

  await db
    .insert(organizationAttendancePolicies)
    .values({
      organizationId: input.organizationId,
      defaultLgaCode: districtCode,
      defaultStateName: regionName,
      defaultLgaName: districtName,
      geofenceEnforced: effectiveGeofenceEnabled,
      geofenceStatus,
      boundaryId: resolvedBoundary?.id ?? null,
      updatedByUserId: input.actorUserId,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [organizationAttendancePolicies.organizationId],
      set: {
        defaultLgaCode: districtCode,
        defaultStateName: regionName,
        defaultLgaName: districtName,
        geofenceEnforced: effectiveGeofenceEnabled,
        geofenceStatus,
        boundaryId: resolvedBoundary?.id ?? null,
        updatedByUserId: input.actorUserId,
        updatedAt: now,
      },
    });

  const savedLoc = await getOrganizationLocationRecord(input.organizationId);
  if (!savedLoc) {
    throw new Error('Failed to load saved organization location record.');
  }

  const message = resolvedBoundary
    ? effectiveGeofenceEnabled
      ? `Verified boundary active (${resolvedBoundary.sourceName}) and geofencing enforcement enabled.`
      : `Verified boundary cached (${resolvedBoundary.sourceName}). Geofencing enforcement is currently disabled until explicitly enabled.`
    : geofenceStatus === 'PENDING_BOUNDARY'
      ? 'Location saved with status PENDING_BOUNDARY. Registration succeeds remotely; retrieve or upload a verified boundary later to enable enforcement.'
      : geofenceStatus === 'BOUNDARY_UNAVAILABLE'
        ? 'Boundary dataset is currently unavailable. Location saved without blocking registration.'
        : 'Global remote location saved with geofencing disabled.';

  return {
    location: savedLoc,
    resolution: {
      success: Boolean(resolvedBoundary),
      status: geofenceStatus,
      cacheHit,
      providerUsed,
      fallbackAttempted,
      boundary: resolvedBoundary ? mapGeoBoundarySummary(resolvedBoundary) : null,
      message,
      errorDetail: lastBoundaryError,
    },
  };
}

export async function updateOrganizationGeofencePolicy(input: {
  organizationId: number;
  geofenceEnabled: boolean;
  actorUserId: number;
}): Promise<OrganizationLocationRecord> {
  const [loc] = await db
    .select()
    .from(organizationLocations)
    .where(eq(organizationLocations.organizationId, input.organizationId))
    .limit(1);

  if (!loc) {
    throw new NotFoundError(
      'Organization location has not been configured yet. Configure a global location first.',
    );
  }

  let hasVerifiedBoundary = false;
  if (loc.boundaryId) {
    const [b] = await db
      .select({ id: geographicBoundaries.id, status: geographicBoundaries.status })
      .from(geographicBoundaries)
      .where(eq(geographicBoundaries.id, loc.boundaryId))
      .limit(1);
    hasVerifiedBoundary = Boolean(b && b.status === 'VERIFIED');
  }

  if (input.geofenceEnabled && !hasVerifiedBoundary) {
    throw new ValidationError(
      'Cannot enable geofencing enforcement until a verified Polygon or MultiPolygon boundary exists for this organization. Retrieve or upload a boundary first.',
    );
  }

  const nextStatus: GeofencePolicyStatus = input.geofenceEnabled
    ? 'ENABLED'
    : hasVerifiedBoundary
      ? 'BOUNDARY_VERIFIED'
      : (loc.geofenceStatus as GeofencePolicyStatus) === 'BOUNDARY_UNAVAILABLE'
        ? 'BOUNDARY_UNAVAILABLE'
        : 'DISABLED';

  const now = new Date();
  await db
    .update(organizationLocations)
    .set({
      geofenceEnabled: input.geofenceEnabled,
      geofenceStatus: nextStatus,
      updatedByUserId: input.actorUserId,
      updatedAt: now,
    })
    .where(eq(organizationLocations.organizationId, input.organizationId));

  await db
    .update(organizations)
    .set({
      geofenceEnabled: input.geofenceEnabled,
      geofenceStatus: nextStatus,
      updatedAt: now,
    })
    .where(eq(organizations.id, input.organizationId));

  await db
    .update(organizationAttendancePolicies)
    .set({
      geofenceEnforced: input.geofenceEnabled,
      geofenceStatus: nextStatus,
      updatedByUserId: input.actorUserId,
      updatedAt: now,
    })
    .where(eq(organizationAttendancePolicies.organizationId, input.organizationId));

  const updated = await getOrganizationLocationRecord(input.organizationId);
  if (!updated) throw new NotFoundError('Organization location not found.');
  return updated;
}

export async function listCachedGeographicBoundaries(filters?: {
  countryIso3?: string;
  status?: string;
}): Promise<GeoBoundarySummary[]> {
  const conditions = [];
  if (filters?.countryIso3?.trim()) {
    conditions.push(
      eq(geographicBoundaries.countryIso3, filters.countryIso3.trim().toUpperCase()),
    );
  }
  if (filters?.status?.trim()) {
    conditions.push(eq(geographicBoundaries.status, filters.status.trim().toUpperCase()));
  }
  const rows = await db
    .select()
    .from(geographicBoundaries)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(geographicBoundaries.updatedAt))
    .limit(200);

  return rows.map(mapGeoBoundarySummary);
}

export async function getGeographicBoundaryDetail(
  boundaryId: number,
): Promise<GeoBoundaryDetail | null> {
  const [row] = await db
    .select()
    .from(geographicBoundaries)
    .where(eq(geographicBoundaries.id, boundaryId))
    .limit(1);
  if (!row) return null;
  return mapGeoBoundaryDetail(row);
}

export async function uploadManualBoundaryAndAttach(input: {
  organizationId?: number | null;
  countryIso2: string;
  regionCode?: string | null;
  regionName?: string | null;
  districtCode?: string | null;
  districtName?: string | null;
  geoJson: unknown;
  sourceName: string;
  license?: string | null;
  referenceDate?: string | null;
  markVerified?: boolean;
  actorUserId: number;
}): Promise<GeoBoundaryDetail> {
  const country = await getGlobalCountryByIso(input.countryIso2);
  if (!country) {
    throw new ValidationError(`Unsupported country "${input.countryIso2}".`);
  }

  // Extract Polygon/MultiPolygon from FeatureCollection, Feature, or raw geometry
  let geometry: unknown = input.geoJson;
  if (geometry && typeof geometry === 'object') {
    const obj = geometry as { type?: string; geometry?: unknown; features?: Array<{ geometry?: unknown }> };
    if (obj.type === 'Feature' && obj.geometry) {
      geometry = obj.geometry;
    } else if (obj.type === 'FeatureCollection' && Array.isArray(obj.features) && obj.features[0]?.geometry) {
      geometry = obj.features[0].geometry;
    }
  }

  const saved = await upsertValidatedBoundaryRecord({
    countryIso2: country.iso2,
    countryIso3: country.iso3,
    adminLevel: input.districtName ? 2 : 1,
    regionCode: input.regionCode,
    regionName: input.regionName,
    districtCode: input.districtCode,
    districtName: input.districtName,
    geometry,
    sourceProvider: 'manual_upload',
    sourceName: input.sourceName,
    license: input.license ?? 'Admin-supplied authoritative dataset',
    referenceDate: input.referenceDate ?? new Date().toISOString().slice(0, 10),
    status: input.markVerified === false ? 'PENDING_REVIEW' : 'VERIFIED',
    actorUserId: input.actorUserId,
  });

  if (input.organizationId) {
    const nextStatus: GeofencePolicyStatus =
      saved.status === 'VERIFIED' ? 'BOUNDARY_VERIFIED' : 'PENDING_BOUNDARY';
    const now = new Date();
    await db
      .update(organizationLocations)
      .set({
        boundaryId: saved.id,
        geofenceStatus: nextStatus,
        lastBoundaryError: null,
        updatedByUserId: input.actorUserId,
        updatedAt: now,
      })
      .where(eq(organizationLocations.organizationId, input.organizationId));

    await db
      .update(organizations)
      .set({
        geofenceConfigured: saved.status === 'VERIFIED',
        geofenceStatus: nextStatus,
        geofenceBoundaryId: saved.id,
        updatedAt: now,
      })
      .where(eq(organizations.id, input.organizationId));

    await db
      .update(organizationAttendancePolicies)
      .set({
        geofenceStatus: nextStatus,
        boundaryId: saved.id,
        updatedByUserId: input.actorUserId,
        updatedAt: now,
      })
      .where(eq(organizationAttendancePolicies.organizationId, input.organizationId));
  }

  return mapGeoBoundaryDetail(saved);
}

/**
 * Policy enforcement check (Requirement 6):
 * Physical-location restrictions are ONLY enforced when an organization explicitly enables
 * geofencing AND holds a verified Polygon/MultiPolygon boundary.
 */
export async function evaluateOrganizationGeofenceEnforcement(input: {
  organizationId: number;
  latitude: number;
  longitude: number;
}): Promise<{
  enforced: boolean;
  allowed: boolean;
  status: GeofencePolicyStatus;
  reason: string;
  boundaryCode: string | null;
}> {
  const [loc] = await db
    .select()
    .from(organizationLocations)
    .where(eq(organizationLocations.organizationId, input.organizationId))
    .limit(1);

  if (!loc || !loc.geofenceEnabled) {
    return {
      enforced: false,
      allowed: true,
      status: (loc?.geofenceStatus as GeofencePolicyStatus) ?? 'DISABLED',
      reason: 'Geofencing enforcement is disabled for this organization.',
      boundaryCode: null,
    };
  }

  if (!loc.boundaryId) {
    return {
      enforced: false,
      allowed: true,
      status: 'PENDING_BOUNDARY',
      reason:
        'Boundary dataset is pending verification; physical location restriction is paused until verified.',
      boundaryCode: null,
    };
  }

  const [boundary] = await db
    .select()
    .from(geographicBoundaries)
    .where(
      and(
        eq(geographicBoundaries.id, loc.boundaryId),
        eq(geographicBoundaries.status, 'VERIFIED'),
      ),
    )
    .limit(1);

  if (!boundary) {
    return {
      enforced: false,
      allowed: true,
      status: 'BOUNDARY_UNAVAILABLE',
      reason: 'No verified boundary polygon is available; enforcement paused.',
      boundaryCode: null,
    };
  }

  const geom: LgaBoundaryGeometry = {
    type: boundary.geometryType === 'MultiPolygon' ? 'MultiPolygon' : 'Polygon',
    coordinates: boundary.coordinatesJson,
  };
  const inside = isPointInLgaBoundaryGeometry(
    input.latitude,
    input.longitude,
    geom,
    boundary.boundingBox,
  );

  return {
    enforced: true,
    allowed: inside,
    status: 'ENABLED',
    reason: inside
      ? `Verified inside ${boundary.districtName || boundary.regionName || boundary.countryIso2} (${boundary.sourceName}).`
      : `Coordinates are outside the verified boundary for ${boundary.districtName || boundary.regionName || boundary.countryIso2}.`,
    boundaryCode: boundary.boundaryCode,
  };
}
