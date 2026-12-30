import crypto from 'node:crypto';
import { and, eq, or } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import {
  geoBoundaryFetchLogs,
  geographicBoundaries,
  lgaBoundaries,
} from '../../db/schema.ts';
import {
  buildGlobalAdminCode,
  normalizeGlobalAdminName,
} from '../../shared/data/globalCountries.ts';
import { findNigeriaLgaByName } from '../../shared/data/nigeriaLgas.ts';
import type { LgaBoundaryGeometry } from '../../shared/types/attendanceGps.ts';
import type {
  GeoBoundaryDetail,
  GeoBoundarySourceProvider,
  GeoBoundarySummary,
} from '../../shared/types/globalGeo.ts';
import { normalizeAndValidateBoundaryGeometry } from './geofenceService.ts';
import { GeoHttpError, fetchGeoJson } from './geoHttpClient.ts';

interface GeoBoundariesMetaPayload {
  boundaryID?: string;
  boundaryName?: string;
  boundaryISO?: string;
  boundaryYearRepresented?: string;
  boundaryYear?: string;
  boundaryType?: string;
  boundaryCanonical?: string;
  boundarySource?: string;
  boundarySourceURL?: string;
  boundaryLicense?: string;
  buildDate?: string;
  simplifiedGeometryGeoJSON?: string;
  gjDownloadURL?: string;
}

interface GeoJsonFeatureItem {
  type?: string;
  properties?: Record<string, unknown>;
  geometry?: { type?: string; coordinates?: unknown };
}

interface GeoJsonFeatureCollectionPayload {
  type?: string;
  features?: GeoJsonFeatureItem[];
}

interface CachedGeoJsonDataset {
  meta: GeoBoundariesMetaPayload;
  collection: GeoJsonFeatureCollectionPayload;
  fetchedAtMs: number;
}

const GEO_BOUNDARIES_BASE = (
  process.env.GEOBOUNDARIES_API_BASE_URL ||
  'https://www.geoboundaries.org/api/current/gbOpen'
).replace(/\/+$/, '');

// Short-lived in-memory dataset cache to avoid re-downloading the same country GeoJSON
const DATASET_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const datasetCache = new Map<string, CachedGeoJsonDataset>();

export function mapGeoBoundarySummary(
  row: typeof geographicBoundaries.$inferSelect,
): GeoBoundarySummary {
  return {
    id: String(row.id),
    boundaryCode: row.boundaryCode,
    countryIso2: row.countryIso2,
    countryIso3: row.countryIso3,
    adminLevel: row.adminLevel,
    regionCode: row.regionCode ?? null,
    regionName: row.regionName ?? null,
    districtCode: row.districtCode ?? null,
    districtName: row.districtName ?? null,
    geometryType:
      row.geometryType === 'MultiPolygon' ? 'MultiPolygon' : 'Polygon',
    boundingBox: row.boundingBox,
    vertexCount: row.vertexCount,
    sourceProvider: row.sourceProvider as GeoBoundarySourceProvider,
    sourceName: row.sourceName,
    sourceUrl: row.sourceUrl ?? null,
    license: row.license ?? null,
    referenceDate: row.referenceDate ?? null,
    boundaryExternalId: row.boundaryExternalId ?? null,
    retrievedAt: row.retrievedAt.toISOString(),
    status: row.status as GeoBoundarySummary['status'],
    verifiedAt: row.verifiedAt ? row.verifiedAt.toISOString() : null,
  };
}

export function mapGeoBoundaryDetail(
  row: typeof geographicBoundaries.$inferSelect,
): GeoBoundaryDetail {
  return {
    ...mapGeoBoundarySummary(row),
    geometry: {
      type: row.geometryType === 'MultiPolygon' ? 'MultiPolygon' : 'Polygon',
      coordinates: row.coordinatesJson,
    },
  };
}

export function computeBoundaryCentroid(
  boundingBox: readonly [number, number, number, number],
): { latitude: number; longitude: number } {
  const [south, north, west, east] = boundingBox;
  return {
    latitude: Number(((south + north) / 2).toFixed(6)),
    longitude: Number(((west + east) / 2).toFixed(6)),
  };
}

async function logBoundaryFetch(input: {
  organizationId?: number | null;
  countryIso3: string;
  regionName?: string | null;
  districtName?: string | null;
  provider: string;
  attemptNumber?: number;
  outcome:
    | 'CACHE_HIT'
    | 'FETCHED'
    | 'FALLBACK_USED'
    | 'NOT_FOUND'
    | 'TIMEOUT'
    | 'RATE_LIMITED'
    | 'ERROR';
  durationMs?: number | null;
  httpStatus?: number | null;
  errorMessage?: string | null;
  actorUserId?: number | null;
}): Promise<void> {
  try {
    await db.insert(geoBoundaryFetchLogs).values({
      organizationId: input.organizationId ?? null,
      countryIso3: input.countryIso3.toUpperCase(),
      regionName: input.regionName ?? null,
      districtName: input.districtName ?? null,
      provider: input.provider,
      attemptNumber: input.attemptNumber ?? 1,
      outcome: input.outcome,
      durationMs: input.durationMs ?? null,
      httpStatus: input.httpStatus ?? null,
      errorMessage: input.errorMessage?.slice(0, 500) ?? null,
      actorUserId: input.actorUserId ?? null,
    });
  } catch {
    // Non-blocking audit log write
  }
}

function extractFeatureName(props: Record<string, unknown> = {}): string {
  const candidates = [
    props.shapeName,
    props.NAME_2,
    props.ADM2_NAME,
    props.district,
    props.lgaName,
    props.lga_name,
    props.NAME_1,
    props.ADM1_NAME,
    props.name,
  ];
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

function scoreFeatureMatch(
  featureNameRaw: string,
  targetNameRaw: string,
  featureParentRaw: string,
  targetRegionRaw?: string | null,
): number {
  const fExact = featureNameRaw.toLowerCase().trim();
  const tExact = targetNameRaw.toLowerCase().trim();
  const fNorm = normalizeGlobalAdminName(featureNameRaw);
  const tNorm = normalizeGlobalAdminName(targetNameRaw);
  if (!fNorm || !tNorm) return 0;

  let score = 0;
  if (fExact === tExact) {
    score = 100;
  } else if (fNorm === tNorm) {
    score = 92;
  } else if (fNorm.includes(tNorm) || tNorm.includes(fNorm)) {
    const ratio = Math.min(fNorm.length, tNorm.length) / Math.max(fNorm.length, tNorm.length);
    if (ratio >= 0.65) {
      score = Math.round(70 + ratio * 15);
    }
  }

  if (score > 0 && targetRegionRaw && featureParentRaw) {
    const rNorm = normalizeGlobalAdminName(targetRegionRaw);
    const pNorm = normalizeGlobalAdminName(featureParentRaw);
    if (rNorm && pNorm && (pNorm === rNorm || pNorm.includes(rNorm) || rNorm.includes(pNorm))) {
      score += 10;
    }
  }
  return score;
}

export async function fetchGeoBoundariesMeta(
  iso3: string,
  admLevel: 'ADM1' | 'ADM2',
): Promise<GeoBoundariesMetaPayload | null> {
  const upperIso3 = iso3.trim().toUpperCase();
  const metaUrl = `${GEO_BOUNDARIES_BASE}/${encodeURIComponent(upperIso3)}/${admLevel}/`;
  try {
    const res = await fetchGeoJson<GeoBoundariesMetaPayload>(metaUrl, {
      timeoutMs: 10_000,
      maxRetries: 2,
      initialBackoffMs: 400,
      maxResponseBytes: 512 * 1024,
    });
    return res.data;
  } catch {
    return null;
  }
}

export async function fetchGeoBoundariesCollection(
  iso3: string,
  admLevel: 'ADM1' | 'ADM2',
): Promise<CachedGeoJsonDataset | null> {
  const upperIso3 = iso3.trim().toUpperCase();
  const cacheKey = `${upperIso3}:${admLevel}`;
  const cached = datasetCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAtMs < DATASET_CACHE_TTL_MS) {
    return cached;
  }

  const meta = await fetchGeoBoundariesMeta(upperIso3, admLevel);
  if (!meta) return null;

  const downloadUrl = meta.simplifiedGeometryGeoJSON || meta.gjDownloadURL;
  if (!downloadUrl) return null;

  const res = await fetchGeoJson<GeoJsonFeatureCollectionPayload>(downloadUrl, {
    timeoutMs: 18_000,
    maxRetries: 2,
    initialBackoffMs: 500,
    maxResponseBytes: 30 * 1024 * 1024,
  });

  if (!res.data || !Array.isArray(res.data.features)) {
    return null;
  }

  const entry: CachedGeoJsonDataset = {
    meta,
    collection: res.data,
    fetchedAtMs: Date.now(),
  };
  datasetCache.set(cacheKey, entry);
  return entry;
}

export async function listBoundaryUnitNamesFromGeoBoundaries(
  iso3: string,
  admLevel: 'ADM1' | 'ADM2',
): Promise<{ names: string[]; sourceUrl: string | null }> {
  const dataset = await fetchGeoBoundariesCollection(iso3, admLevel).catch(
    () => null,
  );
  if (!dataset) return { names: [], sourceUrl: null };
  const set = new Set<string>();
  for (const feat of dataset.collection.features ?? []) {
    const name = extractFeatureName(feat.properties);
    if (name) set.add(name);
  }
  return {
    names: Array.from(set).sort((a, b) => a.localeCompare(b)),
    sourceUrl: dataset.meta.boundarySourceURL ?? null,
  };
}

async function mirrorNigeriaLgaBoundaryIfApplicable(input: {
  countryIso3: string;
  regionName?: string | null;
  districtName?: string | null;
  geometry: LgaBoundaryGeometry;
  boundingBox: [number, number, number, number];
  vertexCount: number;
  sourceName: string;
  boundaryReference: string;
  actorUserId?: number | null;
}): Promise<void> {
  if (input.countryIso3.toUpperCase() !== 'NGA' || !input.districtName) {
    return;
  }
  const matched = findNigeriaLgaByName(
    input.regionName ?? null,
    input.districtName,
  );
  if (!matched) return;

  const now = new Date();
  await db
    .insert(lgaBoundaries)
    .values({
      lgaCode: matched.lgaCode,
      stateCode: matched.stateCode,
      stateName: matched.stateName,
      lgaName: matched.lgaName,
      lgaNormalized: matched.lgaNormalized,
      geometryType: input.geometry.type,
      coordinatesJson: input.geometry.coordinates,
      boundingBox: input.boundingBox,
      vertexCount: input.vertexCount,
      sourceName: input.sourceName,
      boundaryReference: input.boundaryReference,
      status: 'ACTIVE',
      importedByUserId: input.actorUserId ?? null,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [lgaBoundaries.lgaCode],
      set: {
        geometryType: input.geometry.type,
        coordinatesJson: input.geometry.coordinates,
        boundingBox: input.boundingBox,
        vertexCount: input.vertexCount,
        sourceName: input.sourceName,
        boundaryReference: input.boundaryReference,
        status: 'ACTIVE',
        importedByUserId: input.actorUserId ?? null,
        updatedAt: now,
      },
    })
    .catch(() => undefined);
}

export async function upsertValidatedBoundaryRecord(input: {
  countryIso2: string;
  countryIso3: string;
  adminLevel: 1 | 2;
  regionCode?: string | null;
  regionName?: string | null;
  districtCode?: string | null;
  districtName?: string | null;
  geometry: unknown;
  sourceProvider: GeoBoundarySourceProvider;
  sourceName: string;
  sourceUrl?: string | null;
  license?: string | null;
  referenceDate?: string | null;
  boundaryExternalId?: string | null;
  status?: 'VERIFIED' | 'PENDING_REVIEW';
  actorUserId?: number | null;
}): Promise<typeof geographicBoundaries.$inferSelect> {
  const normalizedGeom = normalizeAndValidateBoundaryGeometry(input.geometry);
  const digest = crypto
    .createHash('sha256')
    .update(JSON.stringify(normalizedGeom.geometry))
    .digest('hex');

  const iso2 = input.countryIso2.trim().toUpperCase();
  const iso3 = input.countryIso3.trim().toUpperCase();
  const targetName =
    input.adminLevel === 2
      ? input.districtName || input.regionName || iso3
      : input.regionName || iso3;
  const nameNormalized = normalizeGlobalAdminName(targetName) || targetName.toLowerCase();

  const boundaryCode =
    (input.adminLevel === 2 && input.districtCode) ||
    (input.adminLevel === 1 && input.regionCode) ||
    buildGlobalAdminCode(
      iso2,
      input.regionCode || input.regionName || 'REG',
      input.adminLevel === 2 ? input.districtName || undefined : undefined,
    );

  const now = new Date();
  const resolvedStatus = input.status ?? 'VERIFIED';

  const [saved] = await db
    .insert(geographicBoundaries)
    .values({
      boundaryCode,
      countryIso2: iso2,
      countryIso3: iso3,
      adminLevel: input.adminLevel,
      regionCode: input.regionCode ?? null,
      regionName: input.regionName ?? null,
      districtCode: input.districtCode ?? null,
      districtName: input.districtName ?? null,
      nameNormalized,
      geometryType: normalizedGeom.geometry.type,
      coordinatesJson: normalizedGeom.geometry.coordinates,
      boundingBox: normalizedGeom.boundingBox,
      vertexCount: normalizedGeom.vertexCount,
      sourceProvider: input.sourceProvider,
      sourceName: input.sourceName.trim(),
      sourceUrl: input.sourceUrl ?? null,
      license: input.license ?? null,
      referenceDate: input.referenceDate ?? null,
      boundaryExternalId: input.boundaryExternalId ?? null,
      sha256Digest: digest,
      status: resolvedStatus,
      retrievedAt: now,
      verifiedByUserId: resolvedStatus === 'VERIFIED' ? input.actorUserId ?? null : null,
      verifiedAt: resolvedStatus === 'VERIFIED' ? now : null,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [geographicBoundaries.boundaryCode],
      set: {
        regionCode: input.regionCode ?? null,
        regionName: input.regionName ?? null,
        districtCode: input.districtCode ?? null,
        districtName: input.districtName ?? null,
        nameNormalized,
        geometryType: normalizedGeom.geometry.type,
        coordinatesJson: normalizedGeom.geometry.coordinates,
        boundingBox: normalizedGeom.boundingBox,
        vertexCount: normalizedGeom.vertexCount,
        sourceProvider: input.sourceProvider,
        sourceName: input.sourceName.trim(),
        sourceUrl: input.sourceUrl ?? null,
        license: input.license ?? null,
        referenceDate: input.referenceDate ?? null,
        boundaryExternalId: input.boundaryExternalId ?? null,
        sha256Digest: digest,
        status: resolvedStatus,
        retrievedAt: now,
        verifiedByUserId: resolvedStatus === 'VERIFIED' ? input.actorUserId ?? null : null,
        verifiedAt: resolvedStatus === 'VERIFIED' ? now : null,
        updatedAt: now,
      },
    })
    .returning();

  await mirrorNigeriaLgaBoundaryIfApplicable({
    countryIso3: iso3,
    regionName: input.regionName,
    districtName: input.districtName,
    geometry: normalizedGeom.geometry,
    boundingBox: normalizedGeom.boundingBox,
    vertexCount: normalizedGeom.vertexCount,
    sourceName: input.sourceName.trim(),
    boundaryReference: input.boundaryExternalId || `${boundaryCode}-${digest.slice(0, 8).toUpperCase()}`,
    actorUserId: input.actorUserId ?? null,
  });

  return saved;
}

export async function findCachedGlobalBoundary(input: {
  countryIso3: string;
  regionCode?: string | null;
  regionName?: string | null;
  districtCode?: string | null;
  districtName?: string | null;
}): Promise<typeof geographicBoundaries.$inferSelect | null> {
  const iso3 = input.countryIso3.trim().toUpperCase();
  const targetName = input.districtName || input.regionName || '';
  const nameNormalized = targetName
    ? normalizeGlobalAdminName(targetName) || targetName.toLowerCase()
    : '';
  const adminLevel = input.districtName || input.districtCode ? 2 : 1;

  const conditions = [
    input.districtCode ? eq(geographicBoundaries.districtCode, input.districtCode) : undefined,
    input.districtCode ? eq(geographicBoundaries.boundaryCode, input.districtCode) : undefined,
    !input.districtCode && input.regionCode
      ? eq(geographicBoundaries.boundaryCode, input.regionCode)
      : undefined,
    nameNormalized
      ? and(
          eq(geographicBoundaries.countryIso3, iso3),
          eq(geographicBoundaries.adminLevel, adminLevel),
          eq(geographicBoundaries.nameNormalized, nameNormalized),
        )
      : undefined,
  ].filter((c): c is NonNullable<typeof c> => Boolean(c));

  if (conditions.length === 0) return null;

  const [row] = await db
    .select()
    .from(geographicBoundaries)
    .where(and(eq(geographicBoundaries.status, 'VERIFIED'), or(...conditions)))
    .limit(1);

  return row ?? null;
}

export async function retrieveOrFallbackGlobalBoundary(input: {
  organizationId?: number | null;
  countryIso2: string;
  countryIso3: string;
  countryName: string;
  regionCode?: string | null;
  regionName?: string | null;
  districtCode?: string | null;
  districtName?: string | null;
  actorUserId?: number | null;
  forceRefresh?: boolean;
}): Promise<{
  boundary: typeof geographicBoundaries.$inferSelect | null;
  cacheHit: boolean;
  providerUsed: GeoBoundarySourceProvider | null;
  fallbackAttempted: boolean;
  errorMessage: string | null;
}> {
  const iso2 = input.countryIso2.trim().toUpperCase();
  const iso3 = input.countryIso3.trim().toUpperCase();
  const targetName = (input.districtName || input.regionName || '').trim();
  const admLevel: 'ADM1' | 'ADM2' = input.districtName ? 'ADM2' : 'ADM1';
  const adminLevelNum: 1 | 2 = admLevel === 'ADM2' ? 2 : 1;

  if (!targetName) {
    return {
      boundary: null,
      cacheHit: false,
      providerUsed: null,
      fallbackAttempted: false,
      errorMessage: 'No region or district was provided for boundary lookup.',
    };
  }

  // 1. Check PostgreSQL cache first
  if (!input.forceRefresh) {
    const cached = await findCachedGlobalBoundary({
      countryIso3: iso3,
      regionCode: input.regionCode,
      regionName: input.regionName,
      districtCode: input.districtCode,
      districtName: input.districtName,
    });
    if (cached) {
      await logBoundaryFetch({
        organizationId: input.organizationId,
        countryIso3: iso3,
        regionName: input.regionName,
        districtName: input.districtName,
        provider: cached.sourceProvider,
        outcome: 'CACHE_HIT',
        actorUserId: input.actorUserId,
      });
      return {
        boundary: cached,
        cacheHit: true,
        providerUsed: cached.sourceProvider as GeoBoundarySourceProvider,
        fallbackAttempted: false,
        errorMessage: null,
      };
    }
  }

  // 2. Primary source: geoBoundaries API (authoritative open administrative boundaries)
  const gbStart = Date.now();
  let gbError: string | null = null;
  try {
    const dataset = await fetchGeoBoundariesCollection(iso3, admLevel);
    if (dataset && dataset.collection.features?.length) {
      let bestFeature: GeoJsonFeatureItem | null = null;
      let bestScore = 0;

      for (const feat of dataset.collection.features) {
        if (
          !feat.geometry ||
          (feat.geometry.type !== 'Polygon' &&
            feat.geometry.type !== 'MultiPolygon')
        ) {
          continue;
        }
        const fName = extractFeatureName(feat.properties);
        const fParent = String(
          feat.properties?.shapeGroup ??
            feat.properties?.NAME_1 ??
            feat.properties?.ADM1_NAME ??
            '',
        );
        const score = scoreFeatureMatch(
          fName,
          targetName,
          fParent,
          input.regionName,
        );
        if (score > bestScore) {
          bestScore = score;
          bestFeature = feat;
        }
      }

      if (bestFeature && bestScore >= 75 && bestFeature.geometry) {
        const saved = await upsertValidatedBoundaryRecord({
          countryIso2: iso2,
          countryIso3: iso3,
          adminLevel: adminLevelNum,
          regionCode: input.regionCode,
          regionName: input.regionName,
          districtCode: input.districtCode,
          districtName: input.districtName,
          geometry: bestFeature.geometry,
          sourceProvider: 'geoboundaries',
          sourceName:
            dataset.meta.boundarySource?.trim() ||
            `geoBoundaries ${iso3} ${admLevel}`,
          sourceUrl:
            dataset.meta.boundarySourceURL ||
            dataset.meta.gjDownloadURL ||
            `${GEO_BOUNDARIES_BASE}/${iso3}/${admLevel}/`,
          license: dataset.meta.boundaryLicense ?? 'Open Data (geoBoundaries)',
          referenceDate:
            dataset.meta.boundaryYearRepresented ||
            dataset.meta.boundaryYear ||
            dataset.meta.buildDate ||
            null,
          boundaryExternalId:
            typeof bestFeature.properties?.shapeID === 'string'
              ? bestFeature.properties.shapeID
              : dataset.meta.boundaryID ?? null,
          status: 'VERIFIED',
          actorUserId: input.actorUserId,
        });

        await logBoundaryFetch({
          organizationId: input.organizationId,
          countryIso3: iso3,
          regionName: input.regionName,
          districtName: input.districtName,
          provider: 'geoboundaries',
          outcome: 'FETCHED',
          durationMs: Date.now() - gbStart,
          httpStatus: 200,
          actorUserId: input.actorUserId,
        });

        return {
          boundary: saved,
          cacheHit: false,
          providerUsed: 'geoboundaries',
          fallbackAttempted: false,
          errorMessage: null,
        };
      }
      gbError = `geoBoundaries (${iso3} ${admLevel}) did not contain a matching Polygon/MultiPolygon for "${targetName}".`;
    } else {
      gbError = `geoBoundaries (${iso3} ${admLevel}) dataset is currently unavailable.`;
    }
  } catch (err) {
    gbError = err instanceof Error ? err.message : 'geoBoundaries lookup failed.';
    const outcome =
      err instanceof GeoHttpError && err.code === 'TIMEOUT'
        ? 'TIMEOUT'
        : err instanceof GeoHttpError && err.code === 'RATE_LIMITED'
          ? 'RATE_LIMITED'
          : 'ERROR';
    await logBoundaryFetch({
      organizationId: input.organizationId,
      countryIso3: iso3,
      regionName: input.regionName,
      districtName: input.districtName,
      provider: 'geoboundaries',
      attemptNumber: err instanceof GeoHttpError ? err.attempts : 1,
      outcome,
      durationMs: Date.now() - gbStart,
      httpStatus: err instanceof GeoHttpError ? err.status : null,
      errorMessage: gbError,
      actorUserId: input.actorUserId,
    });
  }

  // 3. Secondary provider fallback: OpenStreetMap Nominatim (polygon_geojson=1)
  const osmStart = Date.now();
  try {
    const queryParts = [input.districtName, input.regionName, input.countryName]
      .filter((p): p is string => Boolean(p && p.trim()))
      .join(', ');
    const osmUrl = new URL('https://nominatim.openstreetmap.org/search');
    osmUrl.searchParams.set('q', queryParts);
    osmUrl.searchParams.set('countrycodes', iso2.toLowerCase());
    osmUrl.searchParams.set('format', 'jsonv2');
    osmUrl.searchParams.set('polygon_geojson', '1');
    osmUrl.searchParams.set('limit', '5');

    const res = await fetchGeoJson<
      Array<{
        osm_type?: string;
        osm_id?: number;
        display_name?: string;
        geojson?: { type?: string; coordinates?: unknown };
      }>
    >(osmUrl.toString(), {
      timeoutMs: 10_000,
      maxRetries: 1,
      initialBackoffMs: 500,
      maxResponseBytes: 10 * 1024 * 1024,
    });

    const candidate = (res.data ?? []).find(
      (c) =>
        c.geojson &&
        (c.geojson.type === 'Polygon' || c.geojson.type === 'MultiPolygon'),
    );

    if (candidate?.geojson) {
      const saved = await upsertValidatedBoundaryRecord({
        countryIso2: iso2,
        countryIso3: iso3,
        adminLevel: adminLevelNum,
        regionCode: input.regionCode,
        regionName: input.regionName,
        districtCode: input.districtCode,
        districtName: input.districtName,
        geometry: candidate.geojson,
        sourceProvider: 'openstreetmap_nominatim',
        sourceName: 'OpenStreetMap Nominatim (Fallback Provider)',
        sourceUrl: candidate.osm_id
          ? `https://www.openstreetmap.org/${candidate.osm_type ?? 'relation'}/${candidate.osm_id}`
          : 'https://nominatim.openstreetmap.org/',
        license: 'ODbL 1.0 (OpenStreetMap Contributors)',
        referenceDate: new Date().toISOString().slice(0, 10),
        boundaryExternalId: candidate.osm_id
          ? `OSM-${candidate.osm_type ?? 'relation'}-${candidate.osm_id}`
          : null,
        status: 'VERIFIED',
        actorUserId: input.actorUserId,
      });

      await logBoundaryFetch({
        organizationId: input.organizationId,
        countryIso3: iso3,
        regionName: input.regionName,
        districtName: input.districtName,
        provider: 'openstreetmap_nominatim',
        attemptNumber: res.attempts,
        outcome: 'FALLBACK_USED',
        durationMs: Date.now() - osmStart,
        httpStatus: 200,
        actorUserId: input.actorUserId,
      });

      return {
        boundary: saved,
        cacheHit: false,
        providerUsed: 'openstreetmap_nominatim',
        fallbackAttempted: true,
        errorMessage: null,
      };
    }

    await logBoundaryFetch({
      organizationId: input.organizationId,
      countryIso3: iso3,
      regionName: input.regionName,
      districtName: input.districtName,
      provider: 'openstreetmap_nominatim',
      outcome: 'NOT_FOUND',
      durationMs: Date.now() - osmStart,
      httpStatus: 200,
      errorMessage: `No Polygon/MultiPolygon boundary returned for "${queryParts}".`,
      actorUserId: input.actorUserId,
    });
  } catch (err) {
    await logBoundaryFetch({
      organizationId: input.organizationId,
      countryIso3: iso3,
      regionName: input.regionName,
      districtName: input.districtName,
      provider: 'openstreetmap_nominatim',
      attemptNumber: err instanceof GeoHttpError ? err.attempts : 1,
      outcome:
        err instanceof GeoHttpError && err.code === 'TIMEOUT'
          ? 'TIMEOUT'
          : err instanceof GeoHttpError && err.code === 'RATE_LIMITED'
            ? 'RATE_LIMITED'
            : 'ERROR',
      durationMs: Date.now() - osmStart,
      httpStatus: err instanceof GeoHttpError ? err.status : null,
      errorMessage: err instanceof Error ? err.message : 'OSM fallback failed.',
      actorUserId: input.actorUserId,
    });
  }

  return {
    boundary: null,
    cacheHit: false,
    providerUsed: null,
    fallbackAttempted: true,
    errorMessage:
      gbError ||
      `No verified boundary polygon could be retrieved for ${targetName}, ${input.countryName}. You can complete registration now and retrieve or upload the boundary later.`,
  };
}
