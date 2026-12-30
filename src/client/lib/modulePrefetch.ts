import { lazy, type ComponentType, type LazyExoticComponent } from 'react';
import type { PlatformRole as EffectiveRole } from '../../shared/types/tenant.ts';
import type { NavViewId } from '../config/navigation.ts';

type ModuleLoader = () => Promise<unknown>;

const CHUNK_RELOAD_KEY = 'm2_chunk_reload_attempted';

export function isChunkLoadError(err: unknown): boolean {
  const message =
    err instanceof Error
      ? `${err.name} ${err.message}`
      : typeof err === 'string'
        ? err
        : '';
  return /Failed to fetch dynamically imported module|Importing a module script failed|ChunkLoadError|Loading chunk \d+ failed|error loading dynamically imported module/i.test(
    message,
  );
}

/**
 * Wraps React.lazy with automatic retry + one-time reload recovery when a
 * lazy module chunk becomes stale after a rebuild/restart or hits a brief blip.
 */
export function lazyWithRetry<T extends ComponentType<any>>(
  factory: () => Promise<{ default: T }>,
  chunkKey: string,
): LazyExoticComponent<T> {
  return lazy(async () => {
    try {
      const mod = await factory();
      try {
        window.sessionStorage.removeItem(`${CHUNK_RELOAD_KEY}:${chunkKey}`);
      } catch {
        // Ignore storage errors
      }
      return mod;
    } catch (firstErr) {
      // One quiet retry after brief pause for transient network blips
      await new Promise((resolve) => window.setTimeout(resolve, 250));
      try {
        return await factory();
      } catch (retryErr) {
        if (isChunkLoadError(retryErr) || isChunkLoadError(firstErr)) {
          try {
            const flag = `${CHUNK_RELOAD_KEY}:${chunkKey}`;
            if (!window.sessionStorage.getItem(flag)) {
              window.sessionStorage.setItem(flag, '1');
              window.location.reload();
              return new Promise<{ default: T }>(() => undefined);
            }
          } catch {
            // Fall through to ErrorBoundary
          }
        }
        throw retryErr;
      }
    }
  });
}

/**
 * Centralized dynamic import factories so each module view is truly lazy-loaded
 * on demand AND can be prefetched on hover/focus/idle without duplicate requests.
 */
export const VIEW_LOADERS = {
  overview: () => import('../views/OverviewView.tsx'),
  organizations: () => import('../views/OrganizationsView.tsx'),
  org_profile: () => import('../views/OrgProfileView.tsx'),
  audit: () => import('../views/AuditTrailView.tsx'),
  team: () => import('../views/TeamLimitsView.tsx'),
  roles: () => import('../views/RolesAccessView.tsx'),
  activity: () => import('../views/PersonalActivityView.tsx'),
  queue: () => import('../views/SubmissionQueueView.tsx'),
  my_submissions: () => import('../views/MySubmissionsView.tsx'),
  submission_history: () => import('../views/SubmissionHistoryView.tsx'),
  module_workspace: () => import('../views/ModuleWorkspaceView.tsx'),
  admin_plans: () => import('../views/AdminPlansView.tsx'),
  admin_billing: () => import('../views/AdminBillingView.tsx'),
  admin_terms: () => import('../views/AdminTermsView.tsx'),
  org_billing: () => import('../views/OrgBillingView.tsx'),
  users: () => import('../views/UsersView.tsx'),
  invites: () => import('../views/InvitesView.tsx'),
  permissions: () => import('../views/PermissionsView.tsx'),
  files: () => import('../views/FilesView.tsx'),
  exports: () => import('../views/ExportsView.tsx'),
  validation: () => import('../views/ValidationView.tsx'),
  collect: () => import('../views/CollectView.tsx'),
  analysis: () => import('../views/AnalysisView.tsx'),
  reports: () => import('../views/ReportingView.tsx'),
  sync_jobs: () => import('../views/SyncJobsView.tsx'),
  security: () => import('../views/SecurityMonitoringView.tsx'),
  attendance_gps: () => import('../views/AttendanceGpsView.tsx'),
  payroll: () => import('../views/PayrollView.tsx'),
  personnel: () => import('../views/PersonnelCredentialsView.tsx'),
  notifications: () => import('../views/NotificationsView.tsx'),
  settings: () => import('../views/SettingsView.tsx'),
  help: () => import('../views/HelpSupportView.tsx'),
  skin: () => import('../views/M2SkinView.tsx'),
  user_registration: () => import('../views/UserRegistrationView.tsx'),
  chat: () => import('../views/ChatView.tsx'),
  ask_alpha: () => import('../views/AskAlphaView.tsx'),
} as const satisfies Record<string, ModuleLoader>;

/**
 * Single source of truth mapping every registered module card to its working
 * workspace view so no module opens an empty dead-end page.
 */
export function resolveModuleTargetView(
  moduleId: string,
  role?: EffectiveRole | null,
): NavViewId | null {
  switch (moduleId) {
    case 'm2-core':
      return role === 'super_admin'
        ? 'organizations'
        : role === 'org_admin'
          ? 'org_profile'
          : null;
    case 'm2-users':
      return role === 'org_user' ? 'personnel' : 'users';
    case 'm2-approval':
      return role === 'org_user' ? 'my_submissions' : 'queue';
    case 'm2-storage':
      return 'files';
    case 'm2-validation':
      return 'validation';
    case 'm2-collect':
      return 'collect';
    case 'm2-analysis':
      return 'analysis';
    case 'm2-reporting':
      return role === 'org_user' ? null : 'reports';
    case 'm2-sync-jobs':
      return role === 'super_admin' ? 'sync_jobs' : null;
    case 'm2-attendance-gps':
      return 'attendance_gps';
    case 'm2-skin':
      return role === 'super_admin' ? 'skin' : null;
    case 'm2-security':
      return role === 'super_admin' ? 'security' : null;
    default:
      return null;
  }
}

const prefetchedKeys = new Set<string>();

function runPrefetch(key: string, loader: ModuleLoader): void {
  if (prefetchedKeys.has(key)) {
    return;
  }
  prefetchedKeys.add(key);
  void loader().catch(() => {
    // Allow retry if a transient network error occurred
    prefetchedKeys.delete(key);
  });
}

function getLoaderForView(
  viewId: NavViewId,
  role?: EffectiveRole | null,
): ModuleLoader | null {
  switch (viewId) {
    case 'overview':
      return VIEW_LOADERS.overview;
    case 'modules':
      return VIEW_LOADERS.module_workspace;
    case 'organizations':
      return VIEW_LOADERS.organizations;
    case 'org_profile':
      return VIEW_LOADERS.org_profile;
    case 'plans':
      return role === 'super_admin'
        ? VIEW_LOADERS.admin_plans
        : VIEW_LOADERS.org_billing;
    case 'terms':
      return role === 'super_admin' ? VIEW_LOADERS.admin_terms : null;
    case 'billing':
      return VIEW_LOADERS.admin_billing;
    case 'payments':
      return role === 'super_admin'
        ? VIEW_LOADERS.admin_billing
        : VIEW_LOADERS.org_billing;
    case 'subscription':
      return VIEW_LOADERS.org_billing;
    case 'roles':
      return VIEW_LOADERS.roles;
    case 'queue':
      return VIEW_LOADERS.queue;
    case 'my_submissions':
      return VIEW_LOADERS.my_submissions;
    case 'submission_history':
      return VIEW_LOADERS.submission_history;
    case 'files':
      return VIEW_LOADERS.files;
    case 'exports':
      return VIEW_LOADERS.exports;
    case 'validation':
      return VIEW_LOADERS.validation;
    case 'collect':
      return VIEW_LOADERS.collect;
    case 'analysis':
      return VIEW_LOADERS.analysis;
    case 'reports':
      return role === 'org_user' ? null : VIEW_LOADERS.reports;
    case 'sync_jobs':
      return role === 'super_admin' ? VIEW_LOADERS.sync_jobs : null;
    case 'attendance_gps':
      return VIEW_LOADERS.attendance_gps;
    case 'payroll':
      return role === 'org_user' ? null : VIEW_LOADERS.payroll;
    case 'skin':
      return role === 'super_admin' ? VIEW_LOADERS.skin : null;
    case 'security':
      return role === 'super_admin' ? VIEW_LOADERS.security : null;
    case 'users':
      return VIEW_LOADERS.users;
    case 'invites':
      return VIEW_LOADERS.invites;
    case 'permissions':
      return VIEW_LOADERS.permissions;
    case 'team':
      return VIEW_LOADERS.team;
    case 'audit':
      return VIEW_LOADERS.audit;
    case 'personnel':
      return VIEW_LOADERS.personnel;
    case 'activity':
      return VIEW_LOADERS.activity;
    case 'notifications':
      return VIEW_LOADERS.notifications;
    case 'chat':
      return VIEW_LOADERS.chat;
    case 'ask_alpha':
      return VIEW_LOADERS.ask_alpha;
    case 'settings':
      return VIEW_LOADERS.settings;
    case 'help':
      return VIEW_LOADERS.help;
    default:
      return null;
  }
}

export function prefetchView(
  viewId: NavViewId,
  role?: EffectiveRole | null,
): void {
  const loader = getLoaderForView(viewId, role);
  if (!loader) return;
  const key = `${role ?? 'any'}:${viewId}`;
  runPrefetch(key, loader);
}

export function prefetchModuleById(
  moduleId: string,
  role?: EffectiveRole | null,
): void {
  const targetView = resolveModuleTargetView(moduleId, role);
  if (targetView) {
    prefetchView(targetView, role);
    return;
  }
  runPrefetch('module_workspace', VIEW_LOADERS.module_workspace);
}

/**
 * Quietly warms up the most frequently opened modules for the active role
 * during browser idle time so opening them feels instant without blocking boot.
 */
export function scheduleIdlePrefetchForRole(role: EffectiveRole): () => void {
  if (typeof window === 'undefined') {
    return () => undefined;
  }

  const topViewsByRole: Record<EffectiveRole, readonly NavViewId[]> = {
    super_admin: ['organizations', 'users', 'billing', 'chat', 'notifications'],
    org_admin: [
      'users',
      'attendance_gps',
      'collect',
      'validation',
      'reports',
      'chat',
      'subscription',
    ],
    org_user: [
      'attendance_gps',
      'collect',
      'validation',
      'analysis',
      'my_submissions',
      'chat',
    ],
  };

  const targets = topViewsByRole[role] ?? [];
  let cancelled = false;
  let timerId: number | null = null;
  let idleId: number | null = null;

  const prefetchNext = (index: number) => {
    if (cancelled || index >= targets.length) return;
    prefetchView(targets[index], role);
    timerId = window.setTimeout(() => prefetchNext(index + 1), 350);
  };

  const win = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };

  if (typeof win.requestIdleCallback === 'function') {
    idleId = win.requestIdleCallback(() => prefetchNext(0), { timeout: 2500 });
  } else {
    timerId = window.setTimeout(() => prefetchNext(0), 1200);
  }

  return () => {
    cancelled = true;
    if (timerId !== null) window.clearTimeout(timerId);
    if (idleId !== null && typeof win.cancelIdleCallback === 'function') {
      win.cancelIdleCallback(idleId);
    }
  };
}
