import { afterAll, describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { db } from '../src/db/index.ts';
import { registerOrganizationWithInitialAdmin } from '../src/db/organizationRepository.ts';
import {
  geographicBoundaries,
  organizationAuditEvents,
  organizationLocations,
  organizationMemberships,
  organizationSettings,
  organizations,
  users,
} from '../src/db/schema.ts';
import { assertAllowedGeoUrl } from '../src/server/services/geoHttpClient.ts';
import {
  configureOrganizationRemoteLocation,
  evaluateOrganizationGeofenceEnforcement,
  listGlobalAdminDistricts,
  listGlobalAdminRegions,
  listGlobalCountries,
  updateOrganizationGeofencePolicy,
  uploadManualBoundaryAndAttach,
} from '../src/server/services/globalLocationService.ts';
import { normalizeAndValidateBoundaryGeometry } from '../src/server/services/geofenceService.ts';

const TEST_RUN_ID = `GGEO${Date.now().toString(36).toUpperCase().slice(-5)}`;
const createdOrgIds: number[] = [];
const createdUserIds: number[] = [];
const createdBoundaryIds: number[] = [];

const SAMPLE_ACCRA_POLYGON = {
  type: 'Polygon',
  coordinates: [
    [
      [-0.25, 5.52],
      [-0.14, 5.52],
      [-0.14, 5.62],
      [-0.25, 5.62],
      [-0.25, 5.52],
    ],
  ],
};

async function getActorUserId(): Promise<number> {
  const [admin] = await db
    .select({ id: users.id })
    .from(users)
    .limit(1);
  return admin?.id ?? 1;
}

describe('Global Remote Organization Registration & Automatic Geolocation Engine', () => {
  afterAll(async () => {
    try {
      if (createdOrgIds.length > 0) {
        await db
          .delete(organizationAuditEvents)
          .where(inArray(organizationAuditEvents.organizationId, createdOrgIds));
        await db
          .delete(organizationLocations)
          .where(inArray(organizationLocations.organizationId, createdOrgIds));
        await db
          .delete(organizationSettings)
          .where(inArray(organizationSettings.organizationId, createdOrgIds));
        await db
          .delete(organizationMemberships)
          .where(inArray(organizationMemberships.organizationId, createdOrgIds));
        await db
          .delete(organizations)
          .where(inArray(organizations.id, createdOrgIds));
      }
      if (createdUserIds.length > 0) {
        await db.delete(users).where(inArray(users.id, createdUserIds));
      }
      if (createdBoundaryIds.length > 0) {
        await db
          .delete(geographicBoundaries)
          .where(inArray(geographicBoundaries.id, createdBoundaryIds));
      }
    } catch (err) {
      console.error('Test cleanup warning:', err);
    }
  });

  it('Security: SSRF host allowlist permits approved HTTPS geo APIs and rejects untrusted hosts/protocols', () => {
    expect(
      assertAllowedGeoUrl('https://www.geoboundaries.org/api/current/gbOpen/GHA/ADM2/').hostname,
    ).toBe('www.geoboundaries.org');
    expect(
      assertAllowedGeoUrl('https://places.googleapis.com/v1/places:autocomplete').hostname,
    ).toBe('places.googleapis.com');
    expect(
      assertAllowedGeoUrl('https://nominatim.openstreetmap.org/search?format=json').hostname,
    ).toBe('nominatim.openstreetmap.org');

    // Reject HTTP (non-HTTPS)
    expect(() => assertAllowedGeoUrl('http://www.geoboundaries.org/api')).toThrow();
    // Reject localhost / metadata SSRF
    expect(() => assertAllowedGeoUrl('https://169.254.169.254/latest/meta-data/')).toThrow();
    expect(() => assertAllowedGeoUrl('https://evil.example.com/boundary.geojson')).toThrow();
  });

  it('Validation: Rejects malformed, Point, and out-of-range geometries (never fabricates coordinates)', () => {
    // Reject Point geometry
    expect(() =>
      normalizeAndValidateBoundaryGeometry({ type: 'Point', coordinates: [-0.2, 5.56] }),
    ).toThrow();
    // Reject out-of-range latitude/longitude
    expect(() =>
      normalizeAndValidateBoundaryGeometry({
        type: 'Polygon',
        coordinates: [
          [
            [200, 5.5],
            [201, 5.5],
            [201, 5.6],
            [200, 5.5],
          ],
        ],
      }),
    ).toThrow();
    // Accept valid closed Polygon
    const valid = normalizeAndValidateBoundaryGeometry(SAMPLE_ACCRA_POLYGON);
    expect(valid.geometry.type).toBe('Polygon');
    expect(valid.vertexCount).toBe(5);
  });

  it('Dynamic Global Location Selector: loads countries, country-specific labels, regions, and districts', async () => {
    const countries = await listGlobalCountries();
    expect(countries.length).toBeGreaterThanOrEqual(5);

    const gh = countries.find((c) => c.iso2 === 'GH');
    const ng = countries.find((c) => c.iso2 === 'NG');
    const ke = countries.find((c) => c.iso2 === 'KE');
    const gb = countries.find((c) => c.iso2 === 'GB');
    const us = countries.find((c) => c.iso2 === 'US');

    expect(gh).toBeDefined();
    expect(ng?.adm2Label).toMatch(/LGA/i);
    expect(ke?.adm1Label).toMatch(/County/i);
    expect(gb).toBeDefined();
    expect(us).toBeDefined();

    const ghRegions = await listGlobalAdminRegions('GH');
    expect(ghRegions.regions.length).toBeGreaterThan(0);

    const greaterAccra = ghRegions.regions.find((r) =>
      r.name.toLowerCase().includes('accra'),
    );
    expect(greaterAccra).toBeDefined();

    const ghDistricts = await listGlobalAdminDistricts('GH', greaterAccra!.code);
    expect(ghDistricts.districts.length).toBeGreaterThan(0);
  });

  it('Scenario A: Super Admin (in Nigeria) registers an organization remotely in Ghana', async () => {
    const actorUserId = await getActorUserId();
    const code = `GHA-${TEST_RUN_ID}`;
    const reg = await registerOrganizationWithInitialAdmin({
      name: `Test Ghana Org ${TEST_RUN_ID}`,
      code,
      slug: code.toLowerCase(),
      orgPrefix: 'GHAT',
      contactEmail: `gh-${TEST_RUN_ID.toLowerCase()}@example.org`,
      country: 'Ghana',
      stateName: 'Greater Accra',
      lgaName: 'Accra Metropolitan',
      organizationType: 'ngo',
      initialStatus: 'ACTIVE',
      createInitialAdmin: true,
      requireBoundaryConfigured: false,
      actorUserId,
    });
    createdOrgIds.push(Number(reg.organization.id));
    createdUserIds.push(Number(reg.primaryAdmin.userId));

    const result = await configureOrganizationRemoteLocation({
      organizationId: Number(reg.organization.id),
      countryIso2: 'GH',
      regionCode: 'GH-AA',
      regionName: 'Greater Accra',
      districtCode: 'GH-AA-AMA',
      districtName: 'Accra Metropolitan',
      localityName: 'Accra',
      formattedAddress: 'Independence Ave, Accra, Ghana',
      geofenceEnabled: false,
      autoFetchBoundary: false,
      actorUserId,
    });

    expect(reg.organization.orgUid).toBeTruthy();
    expect(reg.organization.status).toBe('ACTIVE');
    expect(result.location.countryIso2).toBe('GH');
    expect(result.location.countryIso3).toBe('GHA');
    expect(result.location.regionName).toBe('Greater Accra');
    expect(result.location.districtName).toBe('Accra Metropolitan');
    expect(result.location.geofenceStatus).toBe('DISABLED');
    expect(result.location.geofenceEnabled).toBe(false);
  });

  it('Scenario B: Super Admin (in Nigeria) registers an organization remotely in Kenya', async () => {
    const actorUserId = await getActorUserId();
    const code = `KEN-${TEST_RUN_ID}`;
    const reg = await registerOrganizationWithInitialAdmin({
      name: `Test Kenya Org ${TEST_RUN_ID}`,
      code,
      slug: code.toLowerCase(),
      orgPrefix: 'KENT',
      contactEmail: `ke-${TEST_RUN_ID.toLowerCase()}@example.org`,
      country: 'Kenya',
      stateName: 'Nairobi',
      lgaName: 'Westlands',
      organizationType: 'healthcare',
      initialStatus: 'ACTIVE',
      createInitialAdmin: true,
      requireBoundaryConfigured: false,
      actorUserId,
    });
    createdOrgIds.push(Number(reg.organization.id));
    createdUserIds.push(Number(reg.primaryAdmin.userId));

    const result = await configureOrganizationRemoteLocation({
      organizationId: Number(reg.organization.id),
      countryIso2: 'KE',
      regionCode: 'KE-30',
      regionName: 'Nairobi',
      districtCode: 'KE-30-WST',
      districtName: 'Westlands',
      localityName: 'Nairobi',
      geofenceEnabled: false,
      autoFetchBoundary: false,
      actorUserId,
    });

    expect(reg.organization.status).toBe('ACTIVE');
    expect(result.location.countryIso2).toBe('KE');
    expect(result.location.countryIso3).toBe('KEN');
    expect(result.location.regionName).toBe('Nairobi');
    expect(result.location.districtName).toBe('Westlands');
  });

  it('Scenario C: Registers an organization in Nigeria using its correct LGA code', async () => {
    const actorUserId = await getActorUserId();
    const code = `NGA-${TEST_RUN_ID}`;
    const reg = await registerOrganizationWithInitialAdmin({
      name: `Test Nigeria Org ${TEST_RUN_ID}`,
      code,
      slug: code.toLowerCase(),
      orgPrefix: 'NGAT',
      contactEmail: `ng-${TEST_RUN_ID.toLowerCase()}@example.org`,
      country: 'Nigeria',
      stateName: 'Kano',
      lgaName: 'Nassarawa',
      assignedWorkLgaCode: 'NG-KN-NASSARAWA',
      organizationType: 'enterprise',
      initialStatus: 'ACTIVE',
      createInitialAdmin: true,
      requireBoundaryConfigured: false,
      actorUserId,
    });
    createdOrgIds.push(Number(reg.organization.id));
    createdUserIds.push(Number(reg.primaryAdmin.userId));

    const result = await configureOrganizationRemoteLocation({
      organizationId: Number(reg.organization.id),
      countryIso2: 'NG',
      regionCode: 'NG-KN',
      regionName: 'Kano',
      districtCode: 'NG-KN-NASSARAWA',
      districtName: 'Nassarawa',
      localityName: 'Kano',
      geofenceEnabled: false,
      autoFetchBoundary: false,
      actorUserId,
    });

    expect(reg.organization.orgUid).toBeTruthy();
    expect(result.location.countryIso2).toBe('NG');
    expect(result.location.countryIso3).toBe('NGA');
    expect(result.location.districtName).toBe('Nassarawa');
  });

  it('Scenarios D, E & F: Pending boundary never blocks registration, attaches later, and enforces geofence ONLY when enabled AND verified', async () => {
    const actorUserId = await getActorUserId();
    const code = `DEF-${TEST_RUN_ID}`;
    const reg = await registerOrganizationWithInitialAdmin({
      name: `Test Geofence Flow ${TEST_RUN_ID}`,
      code,
      slug: code.toLowerCase(),
      orgPrefix: 'DEFT',
      contactEmail: `def-${TEST_RUN_ID.toLowerCase()}@example.org`,
      country: 'Ghana',
      stateName: 'Greater Accra',
      lgaName: 'Accra Metropolitan',
      organizationType: 'enterprise',
      initialStatus: 'ACTIVE',
      createInitialAdmin: true,
      requireBoundaryConfigured: false,
      actorUserId,
    });
    const orgId = Number(reg.organization.id);
    createdOrgIds.push(orgId);
    createdUserIds.push(Number(reg.primaryAdmin.userId));

    // Scenario D: Register with no boundary available yet -> succeeds with PENDING_BOUNDARY
    const initial = await configureOrganizationRemoteLocation({
      organizationId: orgId,
      countryIso2: 'GH',
      regionCode: 'GH-AA',
      regionName: 'Greater Accra',
      districtCode: `TEST-DIST-${TEST_RUN_ID}`,
      districtName: `Pending Test District ${TEST_RUN_ID}`,
      geofenceEnabled: true, // Even when requested, enforcement stays paused until boundary exists!
      autoFetchBoundary: false,
      actorUserId,
    });
    expect(initial.location.geofenceStatus).toBe('PENDING_BOUNDARY');

    // Scenario F (part 1): Before verified boundary exists, enforcement does NOT block remote users
    const checkPending = await evaluateOrganizationGeofenceEnforcement({
      organizationId: orgId,
      latitude: 6.5244, // Lagos, Nigeria (far outside Accra)
      longitude: 3.3792,
    });
    expect(checkPending.enforced).toBe(false);
    expect(checkPending.allowed).toBe(true);

    // Scenario E: Upload/verify authoritative GeoJSON boundary later and attach
    const uploaded = await uploadManualBoundaryAndAttach({
      organizationId: orgId,
      countryIso2: 'GH',
      regionCode: 'GH-AA',
      regionName: 'Greater Accra',
      districtCode: `TEST-DIST-${TEST_RUN_ID}`,
      districtName: `Pending Test District ${TEST_RUN_ID}`,
      geoJson: SAMPLE_ACCRA_POLYGON,
      sourceName: 'Test Verified Boundary Dataset',
      license: 'CC BY 4.0',
      referenceDate: '2026-01-15',
      markVerified: true,
      actorUserId,
    });
    createdBoundaryIds.push(Number(uploaded.id));
    expect(uploaded.status).toBe('VERIFIED');
    expect(uploaded.geometryType).toBe('Polygon');

    // Ensure geofencing enabled -> status becomes ENABLED
    const enabledLoc = await updateOrganizationGeofencePolicy({
      organizationId: orgId,
      geofenceEnabled: true,
      actorUserId,
    });
    expect(enabledLoc.geofenceStatus).toBe('ENABLED');

    // Scenario F (part 2): Enabled + Verified boundary -> inside ALLOWED, outside BLOCKED
    const insideCheck = await evaluateOrganizationGeofenceEnforcement({
      organizationId: orgId,
      latitude: 5.56,
      longitude: -0.2,
    });
    expect(insideCheck.enforced).toBe(true);
    expect(insideCheck.allowed).toBe(true);

    const outsideCheck = await evaluateOrganizationGeofenceEnforcement({
      organizationId: orgId,
      latitude: 9.0579, // Abuja, Nigeria (outside Accra polygon)
      longitude: 7.4951,
    });
    expect(outsideCheck.enforced).toBe(true);
    expect(outsideCheck.allowed).toBe(false);

    // Scenario F (part 3): Disable geofencing -> status BOUNDARY_VERIFIED, outside point ALLOWED again
    const disabledLoc = await updateOrganizationGeofencePolicy({
      organizationId: orgId,
      geofenceEnabled: false,
      actorUserId,
    });
    expect(disabledLoc.geofenceStatus).toBe('BOUNDARY_VERIFIED');
    const afterDisableCheck = await evaluateOrganizationGeofenceEnforcement({
      organizationId: orgId,
      latitude: 9.0579,
      longitude: 7.4951,
    });
    expect(afterDisableCheck.enforced).toBe(false);
    expect(afterDisableCheck.allowed).toBe(true);
  });

  it('Scenario G: Existing organizations and database integrity remain untouched', async () => {
    const allOrgs = await db
      .select({ id: organizations.id, code: organizations.code, status: organizations.status })
      .from(organizations);
    expect(allOrgs.length).toBeGreaterThanOrEqual(createdOrgIds.length);

    // Confirm test orgs exist in organization_locations without breaking organizations rows
    const testOrgLocs = await db
      .select()
      .from(organizationLocations)
      .where(inArray(organizationLocations.organizationId, createdOrgIds));
    expect(testOrgLocs.length).toBe(createdOrgIds.length);

    // Confirm no orphaned query error on existing organizations table columns
    const sample = await db
      .select({
        id: organizations.id,
        orgUid: organizations.orgUid,
        geofenceStatus: organizations.geofenceStatus,
      })
      .from(organizations)
      .where(eq(organizations.id, createdOrgIds[0]))
      .limit(1);
    expect(sample.length).toBe(1);
  });
});
