import type { DateRangePreset } from '../../shared/types/reporting.ts';

export interface WorkspaceUiPreferences {
  readonly compactSidebar: boolean;
  readonly defaultDashboardPreset: DateRangePreset;
}

const PREFS_KEY_PREFIX = 'm2_workspace_prefs_v1';

export function loadWorkspaceUiPreferences(
  userId: string | undefined,
): WorkspaceUiPreferences {
  const defaults: WorkspaceUiPreferences = {
    compactSidebar: false,
    defaultDashboardPreset: 'last_30_days',
  };
  if (typeof window === 'undefined' || !userId) {
    return defaults;
  }
  try {
    const raw = window.localStorage.getItem(`${PREFS_KEY_PREFIX}:${userId}`);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<WorkspaceUiPreferences>;
    const validPreset: DateRangePreset =
      parsed.defaultDashboardPreset === 'today' ||
      parsed.defaultDashboardPreset === 'last_7_days' ||
      parsed.defaultDashboardPreset === 'last_30_days' ||
      parsed.defaultDashboardPreset === 'this_month' ||
      parsed.defaultDashboardPreset === 'previous_month'
        ? parsed.defaultDashboardPreset
        : 'last_30_days';
    return {
      compactSidebar: Boolean(parsed.compactSidebar),
      defaultDashboardPreset: validPreset,
    };
  } catch {
    return defaults;
  }
}

export function saveWorkspaceUiPreferences(
  userId: string | undefined,
  prefs: WorkspaceUiPreferences,
): void {
  if (typeof window === 'undefined' || !userId) return;
  try {
    window.localStorage.setItem(
      `${PREFS_KEY_PREFIX}:${userId}`,
      JSON.stringify(prefs),
    );
    window.dispatchEvent(new CustomEvent('m2-workspace-prefs-updated'));
  } catch {
    // Ignore storage errors
  }
}
