import crypto from 'node:crypto';
import type { Server } from 'node:http';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../src/db/index.ts';
import {
  organizationSubscriptions,
  organizations,
  subscriptionPlans,
  userCredentials,
  userRegistrationRequests,
  users,
} from '../src/db/schema.ts';
import express from 'express';
import { errorHandlerMiddleware } from '../src/server/errors/AppError.ts';
import { requestContextMiddleware } from '../src/server/middleware/auth.ts';
import { createV1Router } from '../src/server/routes/v1/index.ts';
import { generateRandomOrgIdentityCode } from '../src/server/services/uidService.ts';
import {
  hashPassword,
  validatePasswordStrength,
} from '../src/server/auth/password.ts';
import type { Organization, OrganizationMemberRecord } from '../src/shared/types/tenant.ts';

describe('M2 Report Simplified UID Generation & Flexible Password Upgrade', () => {
  const runId = crypto.randomBytes(4).toString('hex');
  const superAdminEmail = `super.uid.${runId}@m2test.local`;
  const superAdminPassword = `SupAdm!${runId}9A`;

  let server: Server;
  let baseUrl = '';
  let superToken = '';
  let orgAToken = '';
  let orgBToken = '';
  let orgAId = '';
  let orgBId = '';
  let orgACode = '';
  let orgBCode = '';
  const createdOrgIds: number[] = [];
  const createdUserIds: number[] = [];
  const createdPlanIds: number[] = [];

  async function api<T>(
    path: string,
    options: {
      method?: string;
      token?: string;
      orgId?: string;
      body?: unknown;
    } = {},
  ): Promise<{ status: number; data: T; raw: Record<string, unknown> }> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    if (options.orgId) headers['X-Organization-Id'] = options.orgId;
    const res = await fetch(`${baseUrl}/api/v1${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const raw = (await res.json()) as Record<string, unknown>;
    return { status: res.status, data: raw.data as T, raw };
  }

  beforeAll(async () => {
    const app = express();
    app.set('trust proxy', 1);
    app.use(requestContextMiddleware);
    app.use(express.json({ limit: '1mb' }));
    app.use('/api/v1', createV1Router());
    app.use(errorHandlerMiddleware);
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;

    // Create isolated test Super Admin (using @m2test.local allowed only under VITEST=true)
    const [sa] = await db
      .insert(users)
      .values({
        uid: `local_sa_uid_${runId}`,
        loginId: superAdminEmail,
        email: superAdminEmail,
        displayName: 'Test Super Admin',
        platformRole: 'super_admin',
        accountStatus: 'active',
      })
      .returning();
    createdUserIds.push(sa.id);
    await db.insert(userCredentials).values({
      userId: sa.id,
      passwordHash: await hashPassword(superAdminPassword),
      algorithm: 'scrypt',
      failedAttempts: 0,
      mustChangePassword: false,
      optionalPasswordChange: false,
    });

    const saLogin = await api<{ token: string }>('/auth/login', {
      method: 'POST',
      body: {
        identifier: superAdminEmail,
        password: superAdminPassword,
        accessScope: 'super_admin',
      },
    });
    expect(saLogin.status).toBe(200);
    superToken = saLogin.data.token;

    // Create active subscription plan for emergency user creation gating
    const planRes = await api<{ id: string }>('/admin/plans', {
      method: 'POST',
      token: superToken,
      body: {
        code: `UIDPLAN-${runId.toUpperCase()}`,
        name: `UID Upgrade Plan ${runId}`,
        description: 'Plan for UID & password upgrade tests',
        priceCents: 10000,
        currency: 'NGN',
        durationType: 'monthly',
        maxUsers: 50,
        features: {
          validation: true,
          collect: true,
          analysis: true,
          exportFormats: ['csv'],
          maxMonthlyRecords: 10000,
        },
        isActive: true,
      },
    });
    expect(planRes.status).toBe(201);
    const planId = Number(planRes.data.id);
    createdPlanIds.push(planId);

    // Create two organizations with IDENTICAL NAMES to prove random unique orgIdentityCode
    const orgARes = await api<{
      organization: Organization;
      primaryAdmin: { userId: string; loginId: string | null };
    }>('/organizations', {
      method: 'POST',
      token: superToken,
      body: {
        name: 'Similar Health Foundation',
        code: `SIMA-${runId.toUpperCase()}`,
        contactEmail: `sima.${runId}@m2test.local`,
        initialAdminPassword: 'pass',
        countryIso2: 'NG',
        country: 'Nigeria',
      },
    });
    expect(orgARes.status).toBe(201);
    orgAId = orgARes.data.organization.id;
    orgACode = orgARes.data.organization.orgIdentityCode ?? '';
    createdOrgIds.push(Number(orgAId));
    createdUserIds.push(Number(orgARes.data.primaryAdmin.userId));

    const orgBRes = await api<{
      organization: Organization;
      primaryAdmin: { userId: string; loginId: string | null };
    }>('/organizations', {
      method: 'POST',
      token: superToken,
      body: {
        name: 'Similar Health Foundation',
        code: `SIMB-${runId.toUpperCase()}`,
        contactEmail: `simb.${runId}@m2test.local`,
        initialAdminPassword: '9999',
        countryIso2: 'NG',
        country: 'Nigeria',
      },
    });
    expect(orgBRes.status).toBe(201);
    orgBId = orgBRes.data.organization.id;
    orgBCode = orgBRes.data.organization.orgIdentityCode ?? '';
    createdOrgIds.push(Number(orgBId));
    createdUserIds.push(Number(orgBRes.data.primaryAdmin.userId));

    // Activate subscriptions for both orgs directly in DB for test speed
    const now = new Date();
    const expires = new Date(now.getTime() + 30 * 86400 * 1000);
    for (const oid of [Number(orgAId), Number(orgBId)]) {
      await db.insert(organizationSubscriptions).values({
        organizationId: oid,
        planId,
        status: 'ACTIVE',
        startsAt: now,
        expiresAt: expires,
        approvedMaxUsers: 50,
        paymentVerifiedAt: now,
        approvedAt: now,
        approvalType: 'MANUAL',
      });
      await db
        .update(organizations)
        .set({
          subscriptionStatus: 'verified',
          onboardingSubscriptionStatus: 'COMPLETED',
        })
        .where(eq(organizations.id, oid));
    }

    const orgALogin = await api<{ token: string }>('/auth/login', {
      method: 'POST',
      body: {
        identifier: orgARes.data.organization.orgUid,
        password: 'pass',
        accessScope: 'team_admin',
      },
    });
    expect(orgALogin.status).toBe(200);
    orgAToken = orgALogin.data.token;

    const orgBLogin = await api<{ token: string }>('/auth/login', {
      method: 'POST',
      body: {
        identifier: orgBRes.data.organization.orgUid,
        password: '9999',
        accessScope: 'team_admin',
      },
    });
    expect(orgBLogin.status).toBe(200);
    orgBToken = orgBLogin.data.token;

    // Accept active terms for both org admins if required
    for (const [tok, oid] of [
      [orgAToken, orgAId],
      [orgBToken, orgBId],
    ]) {
      const curTerms = await api<{
        activeVersion: { id: string; versionCode: string; documentHash: string } | null;
      }>('/terms/current', { token: tok, orgId: oid });
      if (curTerms.status === 200 && curTerms.data?.activeVersion) {
        const av = curTerms.data.activeVersion;
        await api('/terms/accept', {
          method: 'POST',
          token: tok,
          orgId: oid,
          body: {
            termsVersionId: Number(av.id),
            versionCode: av.versionCode,
            documentHash: av.documentHash,
            accepted: true,
          },
        });
      }
    }
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (createdUserIds.length > 0) {
      await db
        .delete(userRegistrationRequests)
        .where(inArray(userRegistrationRequests.createdUserId, createdUserIds));
    }
    if (createdOrgIds.length > 0) {
      await db
        .delete(organizationSubscriptions)
        .where(inArray(organizationSubscriptions.organizationId, createdOrgIds));
      await db
        .delete(organizations)
        .where(inArray(organizations.id, createdOrgIds));
    }
    if (createdUserIds.length > 0) {
      await db.delete(users).where(inArray(users.id, createdUserIds));
    }
    if (createdPlanIds.length > 0) {
      await db
        .delete(subscriptionPlans)
        .where(inArray(subscriptionPlans.id, createdPlanIds));
    }
  });

  it('assigns unique, random, immutable identity codes even for identical org names', async () => {
    expect(orgACode).toMatch(/^[A-Z0-9]{6,10}$/);
    expect(orgBCode).toMatch(/^[A-Z0-9]{6,10}$/);
    expect(orgACode).not.toBe(orgBCode);
    expect(orgACode.startsWith('SIM')).toBe(false);
    expect(generateRandomOrgIdentityCode()).toMatch(/^[A-Z0-9]{6}$/);

    // Attempt to mutate orgIdentityCode is rejected (400)
    const patchRes = await api(`/organizations/${orgAId}`, {
      method: 'PATCH',
      token: superToken,
      body: { orgIdentityCode: 'HACK99' },
    });
    expect(patchRes.status).toBe(400);
  });

  it('supports name-only Emergency UID Generator with org-specific sequential UIDs and real registration records', async () => {
    // Create two users concurrently with ONLY displayName + emergencyCredentials: true
    const [u1, u2] = await Promise.all([
      api<OrganizationMemberRecord>('/org/users', {
        method: 'POST',
        token: orgAToken,
        orgId: orgAId,
        body: {
          displayName: 'Alpha Field Worker',
          emergencyCredentials: true,
          password: 'abcd',
        },
      }),
      api<OrganizationMemberRecord>('/org/users', {
        method: 'POST',
        token: orgAToken,
        orgId: orgAId,
        body: {
          displayName: 'Beta Field Worker',
          emergencyCredentials: true,
          password: '1234',
        },
      }),
    ]);

    expect(u1.status).toBe(201);
    expect(u2.status).toBe(201);
    createdUserIds.push(Number(u1.data.userId), Number(u2.data.userId));

    const uids = [u1.data.assignedUid ?? '', u2.data.assignedUid ?? ''].sort();
    expect(uids).toEqual([
      `M2-${orgACode}-USER-001-M2`,
      `M2-${orgACode}-USER-002-M2`,
    ]);

    // Org B starts its own org-specific serial at 001
    const ub1 = await api<OrganizationMemberRecord>('/org/users', {
      method: 'POST',
      token: orgBToken,
      orgId: orgBId,
      body: {
        displayName: 'Org B Worker',
        emergencyCredentials: true,
        password: '!@#$',
      },
    });
    expect(ub1.status).toBe(201);
    createdUserIds.push(Number(ub1.data.userId));
    expect(ub1.data.assignedUid).toBe(`M2-${orgBCode}-USER-001-M2`);

    // Real APPROVED registration record exists in DB linked to Org A
    const [reg] = await db
      .select()
      .from(userRegistrationRequests)
      .where(eq(userRegistrationRequests.createdUserId, Number(u1.data.userId)));
    expect(reg).toBeTruthy();
    expect(reg.status).toBe('APPROVED');
    expect(reg.organizationId).toBe(Number(orgAId));
    expect(reg.assignedUid).toBe(u1.data.assignedUid);

    // Cross-org UID spoofing during creation is blocked
    const spoofCreate = await api('/org/users', {
      method: 'POST',
      token: orgBToken,
      orgId: orgBId,
      body: {
        displayName: 'Spoofer',
        loginId: `M2-${orgACode}-USER-099-M2`,
        emergencyCredentials: true,
        password: 'pass',
      },
    });
    expect(spoofCreate.status).toBe(400);

    // UID is immutable after issuance
    const mutateUid = await api(`/org/users/${u1.data.userId}`, {
      method: 'PATCH',
      token: orgAToken,
      orgId: orgAId,
      body: { assignedUid: `M2-${orgACode}-USER-999-M2` },
    });
    expect(mutateUid.status).toBe(400);

    // Regular org_user cannot invoke generator
    const userLogin = await api<{ token: string }>('/auth/login', {
      method: 'POST',
      body: {
        identifier: u1.data.assignedUid,
        password: 'abcd',
        accessScope: 'user',
      },
    });
    expect(userLogin.status).toBe(200);
    const forbiddenGen = await api('/org/users/generate-uid', {
      token: userLogin.data.token,
      orgId: orgAId,
    });
    expect(forbiddenGen.status).toBe(403);

    // Cross-org login switching is blocked
    const crossOrgLogin = await api('/auth/login', {
      method: 'POST',
      body: {
        identifier: u1.data.assignedUid,
        password: 'abcd',
        accessScope: 'user',
        organizationId: orgBId,
      },
    });
    expect(crossOrgLogin.status).toBe(403);

    // Unregistered fabricated UID cannot log in
    const fakeUidLogin = await api('/auth/login', {
      method: 'POST',
      body: {
        identifier: `M2-${orgACode}-USER-777-M2`,
        password: 'abcd',
        accessScope: 'user',
      },
    });
    expect(fakeUidLogin.status).toBe(401);
  });

  it('validates simplified 4-char passwords, first-login change, and legacy UID access', async () => {
    expect(validatePasswordStrength('abc').valid).toBe(false);
    expect(validatePasswordStrength('abcd').valid).toBe(true);
    expect(validatePasswordStrength('ABCD').valid).toBe(true);
    expect(validatePasswordStrength('1234').valid).toBe(true);
    expect(validatePasswordStrength('!@#$').valid).toBe(true);
    expect(validatePasswordStrength('abcd').warnings.length).toBeGreaterThan(0);

    // Create user with temp password requiring first-login change
    const tempUser = await api<
      OrganizationMemberRecord & { temporaryPassword?: string }
    >('/org/users', {
      method: 'POST',
      token: orgAToken,
      orgId: orgAId,
      body: {
        displayName: 'First Login Worker',
        emergencyCredentials: true,
        password: 'init',
      },
    });
    expect(tempUser.status).toBe(201);
    const tempUserId = Number(tempUser.data.userId);
    createdUserIds.push(tempUserId);

    // Force mustChangePassword = true to verify first-login password change flow
    await db
      .update(userCredentials)
      .set({ mustChangePassword: true })
      .where(eq(userCredentials.userId, tempUserId));

    const firstLogin = await api<{
      token: string;
      principal: { mustChangePassword: boolean };
    }>('/auth/login', {
      method: 'POST',
      body: {
        identifier: tempUser.data.assignedUid,
        password: 'init',
        accessScope: 'user',
      },
    });
    expect(firstLogin.status).toBe(200);
    expect(firstLogin.data.principal.mustChangePassword).toBe(true);

    // Reject < 4 char password change
    const tooShort = await api('/auth/change-password', {
      method: 'POST',
      token: firstLogin.data.token,
      body: { currentPassword: 'init', newPassword: '123' },
    });
    expect(tooShort.status).toBe(400);

    // Accept simple 4-char password change
    const changed = await api('/auth/change-password', {
      method: 'POST',
      token: firstLogin.data.token,
      body: { currentPassword: 'init', newPassword: '9999' },
    });
    expect(changed.status).toBe(200);

    // Next ordinary login must NOT force password change again
    const nextLogin = await api<{
      token: string;
      principal: { mustChangePassword: boolean };
    }>('/auth/login', {
      method: 'POST',
      body: {
        identifier: tempUser.data.assignedUid,
        password: '9999',
        accessScope: 'user',
      },
    });
    expect(nextLogin.status).toBe(200);
    expect(nextLogin.data.principal.mustChangePassword).toBe(false);

    // Legacy UID mapping keeps existing users working
    const legacyUid = `LEG-user-${runId}-m2`;
    await db
      .update(users)
      .set({ legacyAssignedUid: legacyUid })
      .where(eq(users.id, tempUserId));

    const legacyLogin = await api<{
      token: string;
      principal: { assignedUid: string };
    }>('/auth/login', {
      method: 'POST',
      body: {
        identifier: legacyUid,
        password: '9999',
        accessScope: 'user',
      },
    });
    expect(legacyLogin.status).toBe(200);
    expect(legacyLogin.data.principal.assignedUid).toBe(tempUser.data.assignedUid);
  });
});
