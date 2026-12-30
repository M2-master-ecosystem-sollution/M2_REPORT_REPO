import { Router } from 'express';
import { z } from 'zod';
import { recordOrganizationAuditEvent } from '../../../db/organizationRepository.ts';
import {
  AuthorizationError,
  NotFoundError,
  ValidationError,
  sendSuccess,
} from '../../errors/AppError.ts';
import { requireAuth, requirePermission } from '../../middleware/auth.ts';
import { retrieveOrFallbackGlobalBoundary } from '../../services/geoBoundariesService.ts';
import {
  configureOrganizationRemoteLocation,
  evaluateOrganizationGeofenceEnforcement,
  getGeographicBoundaryDetail,
  getGlobalCountryByIso,
  getOrganizationLocationRecord,
  listCachedGeographicBoundaries,
  listGlobalAdminDistricts,
  listGlobalAdminRegions,
  listGlobalCountries,
  updateOrganizationGeofencePolicy,
  uploadManualBoundaryAndAttach,
} from '../../services/globalLocationService.ts';
import {
  fetchGlobalPlaceDetails,
  geocodeGlobalLocation,
  isGoogleMapsServerConfigured,
  searchGlobalPlaceSuggestions,
} from '../../services/googleMapsProxyService.ts';
import { auditLogger } from '../../services/platformServices.ts';

const PlaceAutocompleteSchema = z
  .object({
    query: z.string().trim().min(2).max(200),
    countryIso2: z.string().trim().regex(/^[A-Za-z]{2}$/).optional().nullable(),
    sessionToken: z.string().trim().max(128).optional().nullable(),
  })
  .strict();

const GeocodeSchema = z
  .object({
    address: z.string().trim().min(2).max(300).optional().nullable(),
    countryIso2: z.string().trim().regex(/^[A-Za-z]{2}$/).optional().nullable(),
    latitude: z.number().min(-90).max(90).optional().nullable(),
    longitude: z.number().min(-180).max(180).optional().nullable(),
  })
  .strict();

const ResolveBoundarySchema = z
  .object({
    countryIso2: z.string().trim().regex(/^[A-Za-z]{2}$/),
    regionCode: z.string().trim().max(64).optional().nullable(),
    regionName: z.string().trim().max(120).optional().nullable(),
    districtCode: z.string().trim().max(96).optional().nullable(),
    districtName: z.string().trim().max(120).optional().nullable(),
    forceRefresh: z.boolean().optional(),
  })
  .strict();

const UploadBoundarySchema = z
  .object({
    organizationId: z.coerce.number().int().positive().optional().nullable(),
    countryIso2: z.string().trim().regex(/^[A-Za-z]{2}$/),
    regionCode: z.string().trim().max(64).optional().nullable(),
    regionName: z.string().trim().max(120).optional().nullable(),
    districtCode: z.string().trim().max(96).optional().nullable(),
    districtName: z.string().trim().max(120).optional().nullable(),
    geoJson: z.unknown(),
    sourceName: z.string().trim().min(2).max(160),
    license: z.string().trim().max(160).optional().nullable(),
    referenceDate: z.string().trim().max(40).optional().nullable(),
    markVerified: z.boolean().optional(),
  })
  .strict();

const UpdateOrgLocationSchema = z
  .object({
    countryIso2: z.string().trim().regex(/^[A-Za-z]{2}$/),
    regionCode: z.string().trim().max(64).optional().nullable(),
    regionName: z.string().trim().max(120).optional().nullable(),
    districtCode: z.string().trim().max(96).optional().nullable(),
    districtName: z.string().trim().max(120).optional().nullable(),
    localityName: z.string().trim().max(120).optional().nullable(),
    formattedAddress: z.string().trim().max(300).optional().nullable(),
    placeId: z.string().trim().max(200).optional().nullable(),
    latitude: z.number().min(-90).max(90).optional().nullable(),
    longitude: z.number().min(-180).max(180).optional().nullable(),
    coordinateSource: z.string().trim().max(60).optional().nullable(),
    geofenceEnabled: z.boolean().optional(),
    autoFetchBoundary: z.boolean().optional(),
    forceRefreshBoundary: z.boolean().optional(),
  })
  .strict();

const UpdateGeofencePolicySchema = z
  .object({
    geofenceEnabled: z.boolean(),
  })
  .strict();

const GeofenceCheckSchema = z
  .object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
  })
  .strict();

export function createGlobalGeoRouter(): Router {
  const router = Router();

  // Provider configuration status (no secret values ever returned)
  router.get('/geo/status', requireAuth, async (req, res, next) => {
    try {
      return sendSuccess(req, res, {
        googleMapsServerConfigured: isGoogleMapsServerConfigured(),
        geoBoundariesProvider: 'https://www.geoboundaries.org/api/current/gbOpen',
        fallbackProvider: 'OpenStreetMap Nominatim',
      });
    } catch (err) {
      next(err);
    }
  });

  // Dynamic ISO country catalog with country-specific administrative labels
  router.get('/geo/countries', requireAuth, async (req, res, next) => {
    try {
      const search = typeof req.query.q === 'string' ? req.query.q : undefined;
      const countries = await listGlobalCountries(search);
      return sendSuccess(req, res, { countries, total: countries.length });
    } catch (err) {
      next(err);
    }
  });

  // Dynamic ADM1 regions (State / Province / Region / County / etc.)
  router.get(
    '/geo/countries/:iso2/regions',
    requireAuth,
    async (req, res, next) => {
      try {
        const search = typeof req.query.q === 'string' ? req.query.q : undefined;
        const result = await listGlobalAdminRegions(req.params.iso2, search);
        return sendSuccess(req, res, result);
      } catch (err) {
        next(err);
      }
    },
  );

  // Dynamic ADM2 districts / LGAs / Sub-Counties / Municipalities
  router.get(
    '/geo/countries/:iso2/regions/:regionCode/districts',
    requireAuth,
    async (req, res, next) => {
      try {
        const search = typeof req.query.q === 'string' ? req.query.q : undefined;
        const result = await listGlobalAdminDistricts(
          req.params.iso2,
          req.params.regionCode,
          search,
        );
        return sendSuccess(req, res, result);
      } catch (err) {
        next(err);
      }
    },
  );

  // Server-side Places API (New) Autocomplete proxy
  router.post(
    '/geo/places/autocomplete',
    requireAuth,
    async (req, res, next) => {
      try {
        const parsed = PlaceAutocompleteSchema.safeParse(req.body);
        if (!parsed.success) {
          throw new ValidationError('Valid search query is required.');
        }
        const result = await searchGlobalPlaceSuggestions(parsed.data);
        return sendSuccess(req, res, result);
      } catch (err) {
        next(err);
      }
    },
  );

  // Server-side Place Details proxy
  router.get('/geo/places/:placeId', requireAuth, async (req, res, next) => {
    try {
      const placeId = req.params.placeId?.trim();
      if (!placeId) {
        throw new ValidationError('Valid placeId is required.');
      }
      const sessionToken =
        typeof req.query.sessionToken === 'string'
          ? req.query.sessionToken
          : undefined;
      const details = await fetchGlobalPlaceDetails({ placeId, sessionToken });
      return sendSuccess(req, res, details);
    } catch (err) {
      next(err);
    }
  });

  // Server-side Geocoding REST proxy (forward & reverse)
  router.post('/geo/geocode', requireAuth, async (req, res, next) => {
    try {
      const parsed = GeocodeSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new ValidationError('Invalid geocode input.');
      }
      const result = await geocodeGlobalLocation(parsed.data);
      return sendSuccess(req, res, { result });
    } catch (err) {
      next(err);
    }
  });

  // List cached global boundaries
  router.get('/geo/boundaries', requireAuth, async (req, res, next) => {
    try {
      const countryIso3 =
        typeof req.query.countryIso3 === 'string'
          ? req.query.countryIso3
          : undefined;
      const status =
        typeof req.query.status === 'string' ? req.query.status : undefined;
      const boundaries = await listCachedGeographicBoundaries({
        countryIso3,
        status,
      });
      return sendSuccess(req, res, { boundaries, total: boundaries.length });
    } catch (err) {
      next(err);
    }
  });

  // Return GeoJSON geometry for a cached boundary (for map visualization)
  router.get(
    '/geo/boundaries/:boundaryId/geojson',
    requireAuth,
    async (req, res, next) => {
      try {
        const boundaryId = Number(req.params.boundaryId);
        if (!Number.isInteger(boundaryId) || boundaryId <= 0) {
          throw new ValidationError('Invalid boundary identifier.');
        }
        const detail = await getGeographicBoundaryDetail(boundaryId);
        if (!detail) {
          throw new NotFoundError('Geographic boundary not found.');
        }
        return sendSuccess(req, res, detail);
      } catch (err) {
        next(err);
      }
    },
  );

  // Super Admin: Retrieve & cache boundary via geoBoundaries (+ Nominatim fallback)
  router.post(
    '/geo/boundaries/resolve',
    requireAuth,
    requirePermission('platform:manage'),
    async (req, res, next) => {
      try {
        const principal = req.principal!;
        if (principal.platformRole !== 'super_admin') {
          throw new AuthorizationError(
            'Only Super Administrators can retrieve authoritative geographic boundaries.',
          );
        }
        const parsed = ResolveBoundarySchema.safeParse(req.body);
        if (!parsed.success) {
          throw new ValidationError('Invalid boundary lookup parameters.');
        }
        const country = await getGlobalCountryByIso(parsed.data.countryIso2);
        if (!country) {
          throw new ValidationError('Unsupported country code.');
        }

        const result = await retrieveOrFallbackGlobalBoundary({
          countryIso2: country.iso2,
          countryIso3: country.iso3,
          countryName: country.name,
          regionCode: parsed.data.regionCode,
          regionName: parsed.data.regionName,
          districtCode: parsed.data.districtCode,
          districtName: parsed.data.districtName,
          actorUserId: Number(principal.userId),
          forceRefresh: parsed.data.forceRefresh,
        });

        await auditLogger
          .record({
            organizationId: null,
            actorUserId: String(principal.userId),
            actorRole: principal.platformRole,
            action: result.boundary
              ? 'geo.boundary_retrieved'
              : 'geo.boundary_unavailable',
            resourceType: 'geographic_boundary',
            resourceId: result.boundary?.boundaryCode ?? null,
            metadata: {
              countryIso3: country.iso3,
              regionName: parsed.data.regionName ?? null,
              districtName: parsed.data.districtName ?? null,
              cacheHit: result.cacheHit,
              providerUsed: result.providerUsed,
              fallbackAttempted: result.fallbackAttempted,
            },
            requestId: req.requestId,
          })
          .catch(() => undefined);

        return sendSuccess(req, res, {
          success: Boolean(result.boundary),
          cacheHit: result.cacheHit,
          providerUsed: result.providerUsed,
          fallbackAttempted: result.fallbackAttempted,
          boundary: result.boundary
            ? await getGeographicBoundaryDetail(result.boundary.id)
            : null,
          errorMessage: result.errorMessage,
        });
      } catch (err) {
        next(err);
      }
    },
  );

  // Super Admin: Upload authoritative GeoJSON boundary manually (review/verify)
  router.post(
    '/geo/boundaries/upload',
    requireAuth,
    requirePermission('platform:manage'),
    async (req, res, next) => {
      try {
        const principal = req.principal!;
        if (principal.platformRole !== 'super_admin') {
          throw new AuthorizationError(
            'Only Super Administrators can upload or verify geographic boundaries.',
          );
        }
        const parsed = UploadBoundarySchema.safeParse(req.body);
        if (!parsed.success) {
          throw new ValidationError('Invalid GeoJSON boundary upload payload.');
        }

        const saved = await uploadManualBoundaryAndAttach({
          ...parsed.data,
          actorUserId: Number(principal.userId),
        });

        if (parsed.data.organizationId) {
          await recordOrganizationAuditEvent({
            organizationId: parsed.data.organizationId,
            actorUserId: Number(principal.userId),
            actorRole: principal.platformRole,
            action: 'geo.boundary_manual_uploaded',
            result: 'success',
            targetType: 'geographic_boundary',
            targetId: saved.id,
            details: {
              boundaryCode: saved.boundaryCode,
              sourceName: saved.sourceName,
              geometryType: saved.geometryType,
              vertexCount: saved.vertexCount,
              status: saved.status,
            },
            requestId: req.requestId,
          }).catch(() => undefined);
        }

        return sendSuccess(req, res, saved, 201);
      } catch (err) {
        next(err);
      }
    },
  );

  // Get organization's global location & geofence status
  router.get(
    '/geo/organizations/:organizationId/location',
    requireAuth,
    async (req, res, next) => {
      try {
        const orgIdNum = Number(req.params.organizationId);
        if (!Number.isInteger(orgIdNum) || orgIdNum <= 0) {
          throw new ValidationError('Invalid organization identifier.');
        }
        const location = await getOrganizationLocationRecord(orgIdNum);
        return sendSuccess(req, res, { location });
      } catch (err) {
        next(err);
      }
    },
  );

  // Super Admin: Update organization remote location & optionally resolve boundary
  router.patch(
    '/geo/organizations/:organizationId/location',
    requireAuth,
    requirePermission('platform:manage'),
    async (req, res, next) => {
      try {
        const principal = req.principal!;
        if (principal.platformRole !== 'super_admin') {
          throw new AuthorizationError(
            'Only Super Administrators can configure organization locations.',
          );
        }
        const orgIdNum = Number(req.params.organizationId);
        if (!Number.isInteger(orgIdNum) || orgIdNum <= 0) {
          throw new ValidationError('Invalid organization identifier.');
        }
        const parsed = UpdateOrgLocationSchema.safeParse(req.body);
        if (!parsed.success) {
          throw new ValidationError(
            'Invalid organization location parameters.',
            parsed.error.issues.map((i) => ({
              field: i.path.join('.'),
              message: i.message,
            })),
          );
        }

        const result = await configureOrganizationRemoteLocation({
          organizationId: orgIdNum,
          ...parsed.data,
          actorUserId: Number(principal.userId),
        });

        await recordOrganizationAuditEvent({
          organizationId: orgIdNum,
          actorUserId: Number(principal.userId),
          actorRole: principal.platformRole,
          action: 'organization.location_updated',
          result: 'success',
          targetType: 'organization_location',
          targetId: String(orgIdNum),
          details: {
            countryIso2: result.location.countryIso2,
            regionName: result.location.regionName,
            districtName: result.location.districtName,
            geofenceStatus: result.location.geofenceStatus,
            geofenceEnabled: result.location.geofenceEnabled,
            providerUsed: result.resolution.providerUsed,
            cacheHit: result.resolution.cacheHit,
          },
          requestId: req.requestId,
        }).catch(() => undefined);

        return sendSuccess(req, res, result);
      } catch (err) {
        next(err);
      }
    },
  );

  // Super Admin: Retrieve and activate a pending boundary later
  router.post(
    '/geo/organizations/:organizationId/boundary/retrieve',
    requireAuth,
    requirePermission('platform:manage'),
    async (req, res, next) => {
      try {
        const principal = req.principal!;
        if (principal.platformRole !== 'super_admin') {
          throw new AuthorizationError(
            'Only Super Administrators can retrieve pending organization boundaries.',
          );
        }
        const orgIdNum = Number(req.params.organizationId);
        if (!Number.isInteger(orgIdNum) || orgIdNum <= 0) {
          throw new ValidationError('Invalid organization identifier.');
        }

        const existing = await getOrganizationLocationRecord(orgIdNum);
        if (!existing || !existing.countryIso2) {
          throw new NotFoundError(
            'Organization location is not configured yet.',
          );
        }

        const forceRefresh = Boolean(req.body?.forceRefresh);
        const activateIfVerified = req.body?.activateIfVerified !== false;

        const result = await configureOrganizationRemoteLocation({
          organizationId: orgIdNum,
          countryIso2: existing.countryIso2,
          regionCode: existing.regionCode,
          regionName: existing.regionName,
          districtCode: existing.districtCode,
          districtName: existing.districtName,
          localityName: existing.localityName,
          formattedAddress: existing.formattedAddress,
          placeId: existing.placeId,
          latitude: existing.latitude,
          longitude: existing.longitude,
          coordinateSource: existing.coordinateSource,
          geofenceEnabled: activateIfVerified ? true : existing.geofenceEnabled,
          autoFetchBoundary: true,
          forceRefreshBoundary: forceRefresh,
          actorUserId: Number(principal.userId),
        });

        await recordOrganizationAuditEvent({
          organizationId: orgIdNum,
          actorUserId: Number(principal.userId),
          actorRole: principal.platformRole,
          action: result.resolution.success
            ? 'geo.boundary_verified_and_activated'
            : 'geo.boundary_retry_unavailable',
          result: result.resolution.success ? 'success' : 'failure',
          targetType: 'organization_location',
          targetId: String(orgIdNum),
          details: {
            geofenceStatus: result.location.geofenceStatus,
            providerUsed: result.resolution.providerUsed,
            cacheHit: result.resolution.cacheHit,
            errorDetail: result.resolution.errorDetail ?? null,
          },
          requestId: req.requestId,
        }).catch(() => undefined);

        return sendSuccess(req, res, result);
      } catch (err) {
        next(err);
      }
    },
  );

  // Super Admin: Toggle geofencing enforcement independently of registration
  router.patch(
    '/geo/organizations/:organizationId/geofence-policy',
    requireAuth,
    requirePermission('platform:manage'),
    async (req, res, next) => {
      try {
        const principal = req.principal!;
        if (principal.platformRole !== 'super_admin') {
          throw new AuthorizationError(
            'Only Super Administrators can update geofencing enforcement policy.',
          );
        }
        const orgIdNum = Number(req.params.organizationId);
        if (!Number.isInteger(orgIdNum) || orgIdNum <= 0) {
          throw new ValidationError('Invalid organization identifier.');
        }
        const parsed = UpdateGeofencePolicySchema.safeParse(req.body);
        if (!parsed.success) {
          throw new ValidationError('geofenceEnabled boolean is required.');
        }

        const updated = await updateOrganizationGeofencePolicy({
          organizationId: orgIdNum,
          geofenceEnabled: parsed.data.geofenceEnabled,
          actorUserId: Number(principal.userId),
        });

        await recordOrganizationAuditEvent({
          organizationId: orgIdNum,
          actorUserId: Number(principal.userId),
          actorRole: principal.platformRole,
          action: 'geo.geofence_policy_updated',
          result: 'success',
          targetType: 'organization_location',
          targetId: String(orgIdNum),
          details: {
            geofenceEnabled: updated.geofenceEnabled,
            geofenceStatus: updated.geofenceStatus,
            boundaryId: updated.boundaryId,
          },
          requestId: req.requestId,
        }).catch(() => undefined);

        return sendSuccess(req, res, { location: updated });
      } catch (err) {
        next(err);
      }
    },
  );

  // Verify whether coordinates fall inside the organization's enforced geofence
  router.post(
    '/geo/organizations/:organizationId/geofence-check',
    requireAuth,
    async (req, res, next) => {
      try {
        const orgIdNum = Number(req.params.organizationId);
        if (!Number.isInteger(orgIdNum) || orgIdNum <= 0) {
          throw new ValidationError('Invalid organization identifier.');
        }
        const parsed = GeofenceCheckSchema.safeParse(req.body);
        if (!parsed.success) {
          throw new ValidationError('Valid latitude and longitude are required.');
        }
        const check = await evaluateOrganizationGeofenceEnforcement({
          organizationId: orgIdNum,
          latitude: parsed.data.latitude,
          longitude: parsed.data.longitude,
        });
        return sendSuccess(req, res, check);
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
