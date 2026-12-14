import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RowAccessTab } from '../RowAccessTab';

// ============ Mocks ============

const mutateMock = jest.fn();
let rowAccessEnabled = false;

jest.mock('@/hooks/api/useNotifications', () => ({
  useOrgPreferences: () => ({
    orgPreferences: { row_access_enabled: rowAccessEnabled },
    isLoading: false,
    mutate: mutateMock,
  }),
}));

jest.mock('@/hooks/api/useAccess', () => ({
  updateRowAccess: jest.fn(),
}));
import { updateRowAccess } from '@/hooks/api/useAccess';

jest.mock('@/hooks/api/useRowAccess', () => ({
  useRlsSheets: (): {
    sheets: { live: null; draft: null; reviewing_task_id: null };
    mutate: jest.Mock;
  } => ({
    sheets: { live: null, draft: null, reviewing_task_id: null },
    mutate: jest.fn(),
  }),
  useRlsReview: (): null => null,
  uploadAccessList: jest.fn(),
}));
import { uploadAccessList } from '@/hooks/api/useRowAccess';

jest.mock('@/lib/analytics', () => ({
  trackEvent: jest.fn(),
}));

// ============ Tests ============

describe('RowAccessTab', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (updateRowAccess as jest.Mock).mockResolvedValue(true);
    rowAccessEnabled = false;
  });

  it('starts off and turns row access on', async () => {
    render(<RowAccessTab />);
    expect(screen.queryByTestId('row-access-upload-btn')).not.toBeInTheDocument();

    await userEvent.click(screen.getByTestId('row-access-switch'));

    await waitFor(() => expect(updateRowAccess).toHaveBeenCalledWith(true));
    expect(mutateMock).toHaveBeenCalled();
  });

  it('asks before turning row access off', async () => {
    rowAccessEnabled = true;
    render(<RowAccessTab />);

    await userEvent.click(screen.getByTestId('row-access-switch'));
    expect(
      screen.getByText(/Every member will see all rows on shared dashboards again/)
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'CANCEL' }));
    expect(updateRowAccess).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId('row-access-switch'));
    await userEvent.click(screen.getByRole('button', { name: 'TURN OFF' }));
    await waitFor(() => expect(updateRowAccess).toHaveBeenCalledWith(false));
  });

  it('refuses a file that is not a CSV without uploading it', async () => {
    rowAccessEnabled = true;
    render(<RowAccessTab />);
    const file = new File(['email,district'], 'access.xlsx', { type: 'application/vnd.ms-excel' });

    // applyAccept off: the picker's .csv filter can be bypassed, which is what this guards
    await userEvent.upload(screen.getByTestId('row-access-file-input'), file, {
      applyAccept: false,
    });

    expect(screen.getByTestId('row-access-blocking-errors')).toHaveTextContent(
      'Only .csv files can be uploaded'
    );
    expect(uploadAccessList).not.toHaveBeenCalled();
  });
});
