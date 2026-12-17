import { afterEach, describe, expect, it } from 'bun:test';
import { render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { AccessProvider } from '../../../api/AccessProvider';
import type { ApiConfig } from '../../../api/config';
import { seedWorkspaceDataSource } from '../../../demo/seedDataSource';
import { AchillesProvider, useAchilles } from '../../../store/AchillesContext';
import { TooltipProvider } from '../../ui/tooltip';
import { AgentDialog } from '../AgentDialog';
import { BaseTemplateModal } from '../BaseTemplateModal';
import { CommandPalette } from '../CommandPalette';
import { CopilotDrawer } from '../CopilotDrawer';
import { GuestShareModal } from '../GuestShareModal';
import { ProjectDialog } from '../ProjectDialog';
import { WatermarkOverlay } from '../WatermarkOverlay';

const API_ONLY: Pick<ApiConfig, 'mode' | 'hybrid'> = { mode: 'api', hybrid: false };

function mountWithAccess(features: string[], node: React.ReactNode) {
  window.history.replaceState(null, '', '/tasks');
  return render(
    <AccessProvider config={API_ONLY} capabilities={features} migrated={features}>
      <AchillesProvider dataSource={seedWorkspaceDataSource}>
        <TooltipProvider>{node}</TooltipProvider>
      </AchillesProvider>
    </AccessProvider>
  );
}

afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 20));
});

describe('overlay feature gates', () => {
  it('hides CommandPalette when search is hidden, and filters its groups when search is enabled', () => {
    const OpenSearch = () => {
      const { setSearchOpen } = useAchilles();
      useEffect(() => {
        setSearchOpen(true);
      }, [setSearchOpen]);
      return <CommandPalette />;
    };

    const hiddenView = mountWithAccess(['tasks'], <OpenSearch />);
    expect(screen.queryByPlaceholderText(/Search Agents, Docs/)).toBeNull();
    hiddenView.unmount();

    mountWithAccess(['search', 'tasks'], <OpenSearch />);
    expect(screen.getByPlaceholderText(/Search Agents, Docs/)).toBeTruthy();
    expect(screen.getByText('Quick Actions')).toBeTruthy();
    expect(screen.getByText('New Issue')).toBeTruthy();
    expect(screen.getByText('Project Scope')).toBeTruthy();
    expect(screen.queryByText('New Event')).toBeNull();
    expect(screen.queryByText('Compose Email')).toBeNull();
    expect(screen.queryByText('Workspace Assets')).toBeNull();
    expect(screen.queryByText('Chats & Groups')).toBeNull();
    expect(screen.queryByText('Requirements & Architecture')).toBeNull();
  });

  it('hides CopilotDrawer when copilot is hidden', () => {
    const OpenCopilot = () => {
      const { setCopilotOpen } = useAchilles();
      useEffect(() => {
        setCopilotOpen(true);
      }, [setCopilotOpen]);
      return <CopilotDrawer />;
    };

    const view = mountWithAccess(['tasks'], <OpenCopilot />);
    expect(screen.queryByPlaceholderText(/Ask Copilot/)).toBeNull();
    view.unmount();

    mountWithAccess(['tasks', 'copilot'], <OpenCopilot />);
    expect(screen.getByPlaceholderText(/Ask Copilot/)).toBeTruthy();
  });

  it('hides WatermarkOverlay when dlp is hidden', () => {
    const OpenWatermark = () => {
      const { setWatermarkEnabled } = useAchilles();
      useEffect(() => {
        setWatermarkEnabled(true);
      }, [setWatermarkEnabled]);
      return <WatermarkOverlay />;
    };

    const hiddenView = mountWithAccess(['tasks'], <OpenWatermark />);
    expect(screen.queryByText(/ACHILLES DLP/)).toBeNull();
    hiddenView.unmount();

    mountWithAccess(['dlp'], <OpenWatermark />);
    expect(screen.getAllByText(/ACHILLES DLP/).length).toBeGreaterThan(0);
  });

  it('hides BaseTemplateModal and GuestShareModal when workspace is hidden', () => {
    const OpenWorkspaceModals = () => {
      const { assets, setBaseTemplateModalOpen, setShareModalAssetId } = useAchilles();
      useEffect(() => {
        setBaseTemplateModalOpen(true);
        if (assets[0]) setShareModalAssetId(assets[0].id);
      }, [assets, setBaseTemplateModalOpen, setShareModalAssetId]);
      return (
        <>
          <BaseTemplateModal />
          <GuestShareModal />
        </>
      );
    };

    const hiddenView = mountWithAccess(['tasks'], <OpenWorkspaceModals />);
    expect(screen.queryByText('Create Base')).toBeNull();
    expect(screen.queryByText(/Guest Sharing/)).toBeNull();
    hiddenView.unmount();

    mountWithAccess(['workspace', 'workspace.base'], <OpenWorkspaceModals />);
    expect(screen.getByText('Create Base')).toBeTruthy();
    expect(screen.getByText(/Guest Sharing/)).toBeTruthy();
  });

  it('hides ProjectDialog when tasks is hidden', () => {
    const OpenProjectDialog = () => {
      const { openCreateProjectDialog } = useAchilles();
      useEffect(() => {
        openCreateProjectDialog();
      }, [openCreateProjectDialog]);
      return <ProjectDialog />;
    };

    const hiddenView = mountWithAccess(['workspace'], <OpenProjectDialog />);
    expect(screen.queryByText('New Project')).toBeNull();
    hiddenView.unmount();

    mountWithAccess(['tasks'], <OpenProjectDialog />);
    expect(screen.getByText('New Project')).toBeTruthy();
  });

  it('hides AgentDialog when agents is hidden', () => {
    const OpenAgentDialog = () => {
      const { setAgentDialogOpen } = useAchilles();
      useEffect(() => {
        setAgentDialogOpen(true);
      }, [setAgentDialogOpen]);
      return <AgentDialog />;
    };

    const hiddenView = mountWithAccess(['tasks'], <OpenAgentDialog />);
    expect(screen.queryByText('New Agent')).toBeNull();
    hiddenView.unmount();

    mountWithAccess(['agents'], <OpenAgentDialog />);
    expect(screen.getByText('New Agent')).toBeTruthy();
  });
});
