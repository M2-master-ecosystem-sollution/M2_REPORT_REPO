import crypto from 'node:crypto';
import { eq, or, sql } from 'drizzle-orm';
import { db } from '../../db/index.ts';
import { organizations, userInvitations, users } from '../../db/schema.ts';
import { ValidationError } from '../errors/AppError.ts';

export type DrizzleTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const PREFIX_PATTERN = /^[A-Z0-9]{2,8}$/;
const ORG_IDENTITY_CODE_LENGTH = 6;
const ORG_IDENTITY_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ORG_IDENTITY_CODE_PATTERN = /^[A-Z0-9]{6,10}$/;
const USER_UID_V2_PATTERN = /^M2-([A-Z0-9]{6,10})-USER-(\d{3,})-M2$/i;
const UID_PATTERN = /^([A-Z0-9]{2,8})(?:-(?:TAD|USER))?-(\d{3,})-M2$/;

/**
 * Generates a collision-resistant uppercase alphanumeric organization identity code
 * using a cryptographically secure PRNG. Never derived from the organization name.
 */
export function generateRandomOrgIdentityCode(
  length = ORG_IDENTITY_CODE_LENGTH,
): string {
  const safeLen = Math.max(ORG_IDENTITY_CODE_LENGTH, Math.min(10, Math.floor(length)));
  let out = '';
  for (let i = 0; i < safeLen; i += 1) {
    out +=
      ORG_IDENTITY_CODE_ALPHABET[
        crypto.randomInt(0, ORG_IDENTITY_CODE_ALPHABET.length)
      ];
  }
  return out;
}

export function isValidOrgIdentityCode(code?: string | null): boolean {
  if (!code) return false;
  return ORG_IDENTITY_CODE_PATTERN.test(code.trim().toUpperCase());
}

export function parseUserIdentityUid(uid?: string | null): {
  valid: boolean;
  orgIdentityCode?: string;
  serial?: number;
  canonicalUid?: string;
} {
  if (!uid) return { valid: false };
  const trimmed = uid.trim().toUpperCase();
  const match = USER_UID_V2_PATTERN.exec(trimmed);
  if (!match) {
    return { valid: false };
  }
  const orgIdentityCode = match[1];
  const serial = Number(match[2]);
  if (!Number.isInteger(serial) || serial < 1) {
    return { valid: false };
  }
  return {
    valid: true,
    orgIdentityCode,
    serial,
    canonicalUid: `M2-${orgIdentityCode}-USER-${match[2]}-M2`,
  };
}

export function formatUserIdentityUid(
  orgIdentityCode: string,
  serial: number,
): string {
  const normalizedCode = orgIdentityCode.trim().toUpperCase();
  if (!ORG_IDENTITY_CODE_PATTERN.test(normalizedCode)) {
    throw new ValidationError(
      'Organization identity code must be 6 to 10 uppercase alphanumeric characters.',
    );
  }
  const safeSerial = Math.max(1, Math.floor(serial));
  return `M2-${normalizedCode}-USER-${String(safeSerial).padStart(3, '0')}-M2`;
}

/**
 * Reserves a permanent, globally unique, never-reused organization identity code.
 * Checks all organizations (including soft-deleted/archived rows) under advisory lock.
 */
export async function reserveOrgIdentityCodeTx(tx: DrizzleTx): Promise<string> {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const candidate = generateRandomOrgIdentityCode(ORG_IDENTITY_CODE_LENGTH);
    const lockKey = `m2_org_identity_code_${candidate}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);

    const [existing] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(sql`upper(${organizations.orgIdentityCode}) = ${candidate}`)
      .limit(1);

    if (!existing) {
      return candidate;
    }
  }
  throw new Error(
    'Unable to allocate a unique permanent organization identity code. Please retry.',
  );
}

/**
 * Returns the organization's immutable identity code, allocating and persisting one
 * ONLY when a legacy organization record has a null org_identity_code.
 */
export async function ensureOrganizationIdentityCodeTx(
  tx: DrizzleTx,
  organizationId: number,
): Promise<string> {
  const lockResult = await tx.execute<{
    id: number;
    org_identity_code: string | null;
  }>(
    sql`SELECT id, org_identity_code FROM organizations WHERE id = ${organizationId} FOR UPDATE`,
  );

  const row = lockResult.rows[0];
  if (!row) {
    throw new ValidationError('Organization was not found.');
  }

  if (row.org_identity_code && row.org_identity_code.trim().length > 0) {
    return row.org_identity_code.trim().toUpperCase();
  }

  const freshCode = await reserveOrgIdentityCodeTx(tx);
  await tx
    .update(organizations)
    .set({
      orgIdentityCode: freshCode,
      updatedAt: new Date(),
    })
    .where(eq(organizations.id, organizationId));

  return freshCode;
}

export function normalizeAndValidateOrgPrefix(rawPrefix: string): string {
  const cleaned = rawPrefix.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!PREFIX_PATTERN.test(cleaned)) {
    throw new ValidationError(
      'Organization prefix must be 2 to 8 uppercase alphanumeric characters (e.g., CRC).',
      [
        {
          field: 'orgPrefix',
          message:
            'Organization prefix must be 2 to 8 uppercase letters or digits.',
        },
      ],
    );
  }
  return cleaned;
}

export function deriveOrgPrefixFromCode(code: string, explicitPrefix?: string | null): string {
  if (explicitPrefix && explicitPrefix.trim().length > 0) {
    return normalizeAndValidateOrgPrefix(explicitPrefix);
  }
  const stripped = code.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (stripped.length >= 2) {
    return stripped.slice(0, 8);
  }
  return 'ORG';
}

/**
 * Extracts a 3-character uppercase prefix from the organization name (preferred)
 * or code (e.g. "Babycare organisation" -> "BAB").
 */
export function deriveThreeLetterOrgPrefix(
  orgName?: string | null,
  fallbackCode?: string | null,
): string {
  const fromName = (orgName ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (fromName.length >= 3) {
    return fromName.slice(0, 3);
  }
  const fromCode = (fallbackCode ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (fromCode.length >= 3) {
    return fromCode.slice(0, 3);
  }
  if (fromName.length >= 2) {
    return fromName;
  }
  if (fromCode.length >= 2) {
    return fromCode;
  }
  return 'ORG';
}

/**
 * Formats a normalized org prefix with an uppercase first character and
 * lowercase remaining characters (e.g. "BAB" -> "Bab", "ACM" -> "Acm").
 */
export function formatTitlePrefix(prefix: string): string {
  const validPrefix = normalizeAndValidateOrgPrefix(prefix);
  return validPrefix.charAt(0).toUpperCase() + validPrefix.slice(1).toLowerCase();
}

/**
 * Normalizes any M2 username matching `<prefix>-(TAD|user)-<serial>-m2`
 * to its canonical casing:
 * - Team Admin: `<TitlePrefix>-TAD-<serial>-m2` (`TAD` always capital)
 * - User:       `<TitlePrefix>-user-<serial>-m2` (`user` always lowercase)
 * Non-matching custom IDs are returned trimmed without changing casing.
 */
export function canonicalizeM2Username(raw: string): string {
  const trimmed = raw.trim();
  const v2 = parseUserIdentityUid(trimmed);
  if (v2.valid && v2.canonicalUid) {
    return v2.canonicalUid;
  }
  const match = /^([a-zA-Z0-9]{2,8})-(tad|user)-(\d{3,})-m2$/i.exec(trimmed);
  if (match) {
    const titlePrefix = formatTitlePrefix(match[1]);
    const roleToken = match[2].toLowerCase() === 'tad' ? 'TAD' : 'user';
    const serial = match[3];
    return `${titlePrefix}-${roleToken}-${serial}-m2`;
  }
  return trimmed;
}

export function formatM2Uid(prefix: string, serial: number): string {
  const validPrefix = normalizeAndValidateOrgPrefix(prefix);
  const safeSerial = Math.max(1, Math.floor(serial));
  return `${validPrefix}-${String(safeSerial).padStart(3, '0')}-M2`;
}

export function formatUserUid(prefix: string, serial: number): string {
  const titlePrefix = formatTitlePrefix(prefix);
  const safeSerial = Math.max(1, Math.floor(serial));
  return `${titlePrefix}-user-${String(safeSerial).padStart(3, '0')}-m2`;
}

export function formatTeamAdminUid(prefix: string, serial: number): string {
  const titlePrefix = formatTitlePrefix(prefix);
  const safeSerial = Math.max(1, Math.floor(serial));
  return `${titlePrefix}-TAD-${String(safeSerial).padStart(3, '0')}-m2`;
}

export function validateGeneratedUidFormat(
  uid: string,
  expectedPrefix?: string,
): { valid: boolean; prefix?: string; serial?: number } {
  const match = UID_PATTERN.exec(uid.trim().toUpperCase());
  if (!match) {
    return { valid: false };
  }
  const prefix = match[1];
  const serial = Number(match[2]);
  if (expectedPrefix && prefix !== normalizeAndValidateOrgPrefix(expectedPrefix)) {
    return { valid: false };
  }
  return { valid: true, prefix, serial };
}

export async function isUidTakenTx(
  tx: DrizzleTx,
  candidateUid: string,
): Promise<boolean> {
  const normalizedUpper = candidateUid.trim().toUpperCase();
  const normalizedLower = candidateUid.trim().toLowerCase();

  const [orgMatch] = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(sql`upper(${organizations.orgUid}) = ${normalizedUpper}`)
    .limit(1);

  if (orgMatch) {
    return true;
  }

  const [userMatch] = await tx
    .select({ id: users.id })
    .from(users)
    .where(
      or(
        sql`upper(${users.assignedUid}) = ${normalizedUpper}`,
        sql`upper(${users.legacyAssignedUid}) = ${normalizedUpper}`,
        sql`lower(${users.loginId}) = ${normalizedLower}`,
      ),
    )
    .limit(1);

  if (userMatch) {
    return true;
  }

  const [inviteMatch] = await tx
    .select({ id: userInvitations.id })
    .from(userInvitations)
    .where(sql`upper(${userInvitations.assignedUid}) = ${normalizedUpper}`)
    .limit(1);

  return Boolean(inviteMatch);
}

/**
 * Reserves the server-generated organization UID (<PREFIX>-001-M2) transactionally,
 * protecting against concurrent registrations with advisory locks.
 */
export async function reserveOrganizationUidTx(
  tx: DrizzleTx,
  input: { prefix: string },
): Promise<{ orgPrefix: string; orgUid: string; nextSerial: number }> {
  const prefix = normalizeAndValidateOrgPrefix(input.prefix);
  const lockKey = `m2_uid_prefix_${prefix}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);

  let serial = 1;
  while (serial < 999999) {
    const candidate = formatM2Uid(prefix, serial);
    const taken = await isUidTakenTx(tx, candidate);
    if (!taken) {
      return {
        orgPrefix: prefix,
        orgUid: candidate,
        nextSerial: serial + 1,
      };
    }
    serial += 1;
  }

  throw new Error('Exhausted UID serial range for organization prefix.');
}

/**
 * Allocates the next sequential member UID (M2-[ORG-CODE]-USER-[SERIAL]-M2, e.g. M2-7K4P9X-USER-001-M2)
 * using the organization's immutable identity code, row-level locking, and an advisory lock.
 */
export async function allocateNextMemberUidTx(
  tx: DrizzleTx,
  organizationId: number,
): Promise<{
  orgPrefix: string;
  orgIdentityCode: string;
  assignedUid: string;
  serial: number;
}> {
  const lockResult = await tx.execute<{
    id: number;
    org_identity_code: string | null;
    user_uid_next_serial: number;
  }>(
    sql`SELECT id, org_identity_code, user_uid_next_serial FROM organizations WHERE id = ${organizationId} FOR UPDATE`,
  );

  const row = lockResult.rows[0];
  if (!row) {
    throw new Error('Organization not found while allocating UID.');
  }

  const orgIdentityCode = row.org_identity_code?.trim().toUpperCase()
    ? row.org_identity_code.trim().toUpperCase()
    : await ensureOrganizationIdentityCodeTx(tx, organizationId);

  const codeLockKey = `m2_user_uid_code_${orgIdentityCode}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${codeLockKey}))`);

  let serial = Math.max(1, Number(row.user_uid_next_serial || 1));

  while (serial < 999999) {
    const candidate = formatUserIdentityUid(orgIdentityCode, serial);
    const taken = await isUidTakenTx(tx, candidate);
    if (!taken) {
      await tx
        .update(organizations)
        .set({
          userUidNextSerial: serial + 1,
          updatedAt: new Date(),
        })
        .where(eq(organizations.id, organizationId));

      return {
        orgPrefix: orgIdentityCode,
        orgIdentityCode,
        assignedUid: candidate,
        serial,
      };
    }
    serial += 1;
  }

  throw new Error('Exhausted sequential UID range for organization.');
}

/**
 * Allocates the next sequential Team Admin UID (<3-LETTER-ORG>-TAD-NNN-M2, e.g. BAB-TAD-001-M2).
 */
export async function allocateNextTeamAdminUidTx(
  tx: DrizzleTx,
  organizationId: number,
): Promise<{ orgPrefix: string; assignedUid: string; serial: number }> {
  const lockResult = await tx.execute<{
    id: number;
    name: string;
    code: string;
  }>(
    sql`SELECT id, name, code FROM organizations WHERE id = ${organizationId} FOR UPDATE`,
  );

  const row = lockResult.rows[0];
  if (!row) {
    throw new Error('Organization not found while allocating Team Admin UID.');
  }

  const prefix = deriveThreeLetterOrgPrefix(row.name, row.code);
  const prefixLockKey = `m2_tad_prefix_${prefix}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${prefixLockKey}))`);

  let serial = 1;
  while (serial < 999999) {
    const candidate = formatTeamAdminUid(prefix, serial);
    const taken = await isUidTakenTx(tx, candidate);
    if (!taken) {
      return {
        orgPrefix: prefix,
        assignedUid: candidate,
        serial,
      };
    }
    serial += 1;
  }

  throw new Error('Exhausted sequential Team Admin UID range for organization.');
}

/**
 * Checks whether an organization prefix is unclaimed by any other organization.
 */
export async function assertOrgPrefixUniqueTx(
  tx: DrizzleTx,
  input: { prefix: string; excludeOrganizationId?: number },
): Promise<string> {
  const normalized = normalizeAndValidateOrgPrefix(input.prefix);
  const lockKey = `m2_uid_prefix_${normalized}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);

  const existingOrgs = await tx
    .select({ id: organizations.id, orgPrefix: organizations.orgPrefix })
    .from(organizations)
    .where(eq(organizations.orgPrefix, normalized));

  const conflict = existingOrgs.find(
    (o) => o.id !== input.excludeOrganizationId,
  );
  if (conflict) {
    throw new ValidationError(
      `Organization prefix "${normalized}" is already assigned to another organization.`,
      [
        {
          field: 'orgPrefix',
          message: `Organization prefix "${normalized}" is already in use.`,
        },
      ],
    );
  }

  return normalized;
}

/**
 * Guarantees existing Organization UIDs remain immutable. Only permits assigning a UID
 * when a legacy organization record has a null orgUid.
 */
export async function updateOrganizationPrefixTx(
  tx: DrizzleTx,
  input: { organizationId: number; newPrefix: string },
): Promise<{ orgPrefix: string; orgUid: string }> {
  const lockResult = await tx.execute<{
    id: number;
    org_prefix: string | null;
    org_uid: string | null;
    uid_next_serial: number;
  }>(
    sql`SELECT id, org_prefix, org_uid, uid_next_serial FROM organizations WHERE id = ${input.organizationId} FOR UPDATE`,
  );

  const row = lockResult.rows[0];
  if (!row) {
    throw new Error('Organization not found while checking UID prefix.');
  }

  const normalized = normalizeAndValidateOrgPrefix(input.newPrefix);

  if (row.org_uid) {
    if (row.org_prefix === normalized) {
      return { orgPrefix: normalized, orgUid: row.org_uid };
    }
    throw new ValidationError(
      'Organization UID is permanent and immutable once generated.',
      [
        {
          field: 'orgPrefix',
          message:
            'Existing Organization UID cannot be edited or regenerated.',
        },
      ],
    );
  }

  const reserved = await reserveOrganizationUidTx(tx, { prefix: normalized });

  await tx
    .update(organizations)
    .set({
      orgPrefix: reserved.orgPrefix,
      orgUid: reserved.orgUid,
      uidNextSerial: reserved.nextSerial,
      updatedAt: new Date(),
    })
    .where(eq(organizations.id, input.organizationId));

  return { orgPrefix: reserved.orgPrefix, orgUid: reserved.orgUid };
}

/**
 * Generates an unused, collision-checked UID preview for the organization:
 * - mode='sequential' or mode='emergency': M2-[ORG-CODE]-USER-[SERIAL]-M2
 * - mode='team_admin': <3-LETTER-ORG>-TAD-NNN-m2 (legacy Team Admin format preserved)
 */
export async function generateAvailableMemberUid(input: {
  organizationId: number;
  mode?: 'sequential' | 'team_admin' | 'emergency';
}): Promise<{
  uid: string;
  orgPrefix: string;
  orgIdentityCode: string;
  serial?: number;
  mode: 'sequential' | 'team_admin' | 'emergency';
}> {
  const mode =
    input.mode === 'team_admin'
      ? 'team_admin'
      : input.mode === 'emergency'
        ? 'emergency'
        : 'sequential';

  return db.transaction(async (tx) => {
    const lockResult = await tx.execute<{
      id: number;
      name: string;
      code: string;
      org_identity_code: string | null;
      user_uid_next_serial: number;
    }>(
      sql`SELECT id, name, code, org_identity_code, user_uid_next_serial FROM organizations WHERE id = ${input.organizationId} FOR UPDATE`,
    );

    const org = lockResult.rows[0];
    if (!org) {
      throw new ValidationError('Organization was not found.');
    }

    const orgIdentityCode = org.org_identity_code?.trim().toUpperCase()
      ? org.org_identity_code.trim().toUpperCase()
      : await ensureOrganizationIdentityCodeTx(tx, input.organizationId);

    if (mode === 'team_admin') {
      const prefix = deriveThreeLetterOrgPrefix(org.name, org.code);
      let serial = 1;
      while (serial < 999999) {
        const candidate = formatTeamAdminUid(prefix, serial);
        const taken = await isUidTakenTx(tx, candidate);
        if (!taken) {
          return {
            uid: candidate,
            orgPrefix: prefix,
            orgIdentityCode,
            serial,
            mode: 'team_admin',
          };
        }
        serial += 1;
      }
      throw new Error('Exhausted sequential Team Admin UID range for organization.');
    }

    let serial = Math.max(1, Number(org.user_uid_next_serial || 1));
    while (serial < 999999) {
      const candidate = formatUserIdentityUid(orgIdentityCode, serial);
      const taken = await isUidTakenTx(tx, candidate);
      if (!taken) {
        return {
          uid: candidate,
          orgPrefix: orgIdentityCode,
          orgIdentityCode,
          serial,
          mode,
        };
      }
      serial += 1;
    }

    throw new Error('Exhausted sequential UID range for organization.');
  });
}

