import React from 'react';
import { render, screen } from '@testing-library/react';
import AccessPage from '../AccessPage';

// ============ Mocks ============

let flagOn = true;
let canManageRowAccess = true;

jest.mock('@/hooks/api/useFeatureFlags', () => ({
  ...jest.requireActual('@/hooks/api/useFeatureFlags'),
  useFeatureFlags: () => ({ isFeatureFlagEnabled: () => flagOn }),
}));

// breaks the lib/rbac → no-access → request-access-dialog → lib/rbac import loop
jest.mock('@/components/no-access', () => ({}));

jest.mock('@/lib/rbac', () => ({
  ...jest.requireActual('@/lib/rbac'),
  useRbac: () => ({
    hasPermission: (perm: string) => perm !== 'can_manage_row_access' || canManageRowAccess,
  }),
}));

jest.mock('@/hooks/api/useAccess', () => ({
  usePeople: () => ({ mutate: jest.fn() }),
  useUserGroups: () => ({ mutate: jest.fn() }),
}));

jest.mock('../PeopleTab', () => ({ PeopleTab: (): null => null }));
jest.mock('../GroupsTab', () => ({ GroupsTab: (): null => null }));
jest.mock('../RolesTab', () => ({ RolesTab: (): null => null }));
jest.mock('../row-access/RowAccessTab', () => ({ RowAccessTab: (): null => null }));
jest.mock('../CreateGroupDialog', () => ({ CreateGroupDialog: (): null => null }));
jest.mock('@/components/settings/user-management/InviteUserDialog', () => ({
  InviteUserDialog: (): null => null,
}));
jest.mock('@/lib/analytics', () => ({ trackFeatureView: jest.fn() }));

// ============ Tests ============

describe('AccessPage row level security tab', () => {
  it('shows only with the ROW_ACCESS flag and the permission', () => {
    flagOn = true;
    canManageRowAccess = true;
    const { unmount } = render(<AccessPage />);
    expect(screen.getByTestId('tab-row-access')).toBeInTheDocument();
    unmount();

    flagOn = false;
    const flagOff = render(<AccessPage />);
    expect(screen.queryByTestId('tab-row-access')).not.toBeInTheDocument();
    flagOff.unmount();

    flagOn = true;
    canManageRowAccess = false;
    render(<AccessPage />);
    expect(screen.queryByTestId('tab-row-access')).not.toBeInTheDocument();
  });
});
