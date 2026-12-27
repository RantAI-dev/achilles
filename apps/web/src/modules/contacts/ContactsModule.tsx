import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Layers, MessageSquarePlus, Network, SearchX, Users } from 'lucide-react';
import { cn } from '../../lib/cn';
import { AddExternalContact } from './AddExternalContact';
import { TeamMenu } from './TeamMenu';
import { ServerContexts } from '../tasks/serverWork/contexts';
import { useServerNavigation } from '../tasks/serverWork/navigation';
import { useAccess } from '../../api/AccessProvider';
import { useDirectory, useExternalContacts } from '../../api/queries/useContacts';
import { useDepartments } from '../../api/queries/useDepartments';
import { chatNav } from '../chat/state/chatNav';
import { useAchilles } from '../../store/AchillesContext';
import { ManageTeamDialog } from '../../components/overlays/ManageTeamDialog';
import { ContactsHeaderActions, contactsSearchLabel } from './ContactsHeaderActions';
import { PageHeader } from '../../components/layout/PageHeader';
import { AchillesLoader } from '../../components/ui/AchillesLoader';
import { ExpandingSearch } from '../../components/ui/ExpandingSearch';
import { SearchInput } from '../../components/ui/SearchInput';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { canViewAgent } from '../../lib/permissions';
import { ContactProfilePanel, rememberProfileOpener } from './ContactProfilePanel';
import { setContactsPageOpen } from './contactsPageState';
import { ContactsFab } from './ContactsFab';
import { createPortal } from 'react-dom';
import { FLOAT_BUTTON } from '../../components/layout/phone/PhoneTitleBar';
import { usePhoneBarSlot, usePhoneBarTitle } from '../../components/layout/phone/phoneBarSlot';
import { CONTACTS_SEARCH_ID, setContactsSearchOpen, useContactsSearchOpen } from './contactsSearchState';
import { useIsPhone } from '../../lib/phone';
import { usePhoneBack } from '../../lib/usePhoneBack';
import { ContactsAgentsTab, InlineAgentsSearch } from './ContactsAgentsTab';
import { effectiveContactsTab } from './contactsAccess';
import { matchesPerson, useScopedPeople, type ContactPerson } from './contactPeople';
import { useContactsStore } from './contactsStore';
import { ExternalContactsTab, filterExternalContacts } from './ExternalContactsTab';
import { OrgChartView } from './OrgChartView';
import { ListEmpty, PeopleList } from './PeopleList';
import { ScopeIcon } from './ScopeIcon';
import { useWorkTeams } from '../tasks/workTeams/useWorkTeams';
import { PeopleTeamsDirectory, teamMatchesQuery } from '../tasks/workTeams/ui/PeopleTeamsDirectory';

/** Tailwind's `max-lg`: the width below which the profile panel overlays the list instead of sitting beside it. */
const PROFILE_OVERLAY_QUERY = '(width < 64rem)';

/**
 * Contacts: one list for every way to narrow the directory (everyone, a department, a team, a group,
 * external contacts, agents), with the chosen person's profile beside it.
 */
export const ContactsModule: React.FC = () => {
  const { currentUser, contactsTab, users, teams, projects, agents, setAppMode, setActiveModule } = useAchilles();
  const { canAccess, route } = useAccess();
  const isGuest = currentUser.orgRole === 'guest';
  const tab = effectiveContactsTab(contactsTab, isGuest, canAccess);
  const showDepartments = !isGuest && canAccess('contacts.departments');
  const showAgents = canAccess('agents');
  const { profileId, setProfileId, chartOpen, setChartOpen, teamsDirectory: teamsDirectoryOpen } = useContactsStore();
  const workTeams = useWorkTeams();
  const { open } = useServerNavigation();
  const liveTeams = !isGuest && route('tasks') === 'api';
  const openContexts = (teamId: string) => liveTeams
    ? open({ kind: 'team', id: teamId, tab: 'contexts' })
    : workTeams.navigate({ kind: 'team', teamId, tab: 'contexts' });
  const teamsDirectory = tab === 'teams' && teamsDirectoryOpen && workTeams.enabled;
  // The server's own directory page, which has its own search field.
  const serverDirectory = tab === 'teams' && teamsDirectoryOpen && liveTeams;
  const [search, setSearch] = useState('');
  const visibleTeams = useMemo(
    () => (teamsDirectory ? teams.filter((t) => teamMatchesQuery(t, search)) : []),
    [teamsDirectory, teams, search]
  );
  const isPhone = useIsPhone();
  const searchOpen = useContactsSearchOpen();
  const [managingTeamId, setManagingTeamId] = useState<string | null>(null);

  const { scope, people, loading, failed } = useScopedPeople();
  const { data: directory = [] } = useDirectory({ enabled: !isGuest && canAccess('contacts') });
  const { data: departments = [] } = useDepartments({ enabled: showDepartments });
  const { data: external = [] } = useExternalContacts(undefined, { enabled: tab === 'external' });

  // A new list starts unsearched; the open profile stays, since it may be the person you came for.
  useEffect(() => setSearch(''), [tab, scope?.kind, scope && 'id' in scope ? scope.id : null]);

  const visiblePeople = useMemo(() => people.filter((p) => matchesPerson(p, search)), [people, search]);

  const viewableAgents = useMemo(
    () =>
      showAgents
        ? agents.filter((a) => a.status === 'published' && canViewAgent(currentUser, a, teams, projects))
        : [],
    [showAgents, agents, currentUser, teams, projects]
  );
  const filteredAgents = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return viewableAgents;
    return viewableAgents.filter((a) =>
      [a.name, a.handle, a.tagline, a.description].some((v) => v.toLowerCase().includes(q))
    );
  }, [viewableAgents, search]);

  // The profile may be someone outside the current list (a manager, a report), so it is looked up
  // in the whole directory, then the shell's users.
  const profile: ContactPerson | null = useMemo(() => {
    if (!profileId) return null;
    const listed = people.find((p) => p.id === profileId);
    if (listed) return listed;
    const entry = directory.find((e) => e.id === profileId);
    const user = users.find((u) => u.id === profileId);
    if (entry) {
      const departmentName = showDepartments && entry.departmentId ? (departments.find((d) => d.id === entry.departmentId)?.name ?? '') : '';
      return { id: entry.id, name: entry.displayName, title: entry.jobTitle, email: entry.email, departmentName, status: user?.status };
    }
    if (user && !isGuest) {
      return { id: user.id, name: user.name, title: user.role, email: user.email, departmentName: showDepartments ? (user.departmentName ?? '') : '', status: user.status };
    }
    return null;
  }, [profileId, people, directory, departments, showDepartments, users, isGuest]);

  const closeProfile = useCallback(() => setProfileId(null), [setProfileId]);
  const openProfile = useCallback((id: string) => setProfileId(profileId === id ? null : id), [profileId, setProfileId]);

  const peopleTab = tab === 'org' || tab === 'teams' || tab === 'groups';
  const showChart = tab === 'org' && chartOpen && showDepartments;
  // On a phone the profile is a page over the list: browser back closes it, and the list is out of reach meanwhile.
  const phoneProfile = isPhone && !!profile && peopleTab && !showChart;
  usePhoneBack(phoneProfile, closeProfile);
  // The profile page has its own back button, so the shell's title bar and tab bar step aside (as for a task).
  useEffect(() => setContactsPageOpen(phoneProfile), [phoneProfile]);
  useEffect(() => () => setContactsPageOpen(false), []);
  // Below `lg` the profile lies over the list (see ContactProfilePanel), so the list is out of reach meanwhile.
  const overlaysList = useMediaQuery(PROFILE_OVERLAY_QUERY);
  const listCovered = (isPhone || overlaysList) && !!profile && peopleTab && !showChart;
  // The Search button at the top opens the field. A result opens its profile over the search, and Back
  // returns to the results with the query kept, as in iOS Contacts and Slack.
  const phoneSearching = isPhone && searchOpen && !showChart && !serverDirectory;
  usePhoneBack(phoneSearching, () => setContactsSearchOpen(false));
  useEffect(() => () => setContactsSearchOpen(false), []);
  useEffect(() => {
    if (!isPhone) setContactsSearchOpen(false);
  }, [isPhone]);
  // Whenever the phone field closes (Cancel, Back), the list is whole again: nothing on screen says it is filtered.
  useEffect(() => {
    if (isPhone && !searchOpen) setSearch('');
  }, [isPhone, searchOpen]);
  // Search from the org chart goes back to the list and opens the field there, so it never stays open without one.
  useEffect(() => {
    if (isPhone && searchOpen && showChart) setChartOpen(false);
  }, [isPhone, searchOpen, showChart, setChartOpen]);
  const title = teamsDirectory || serverDirectory
    ? 'Teams'
    : tab === 'agents'
      ? 'AI agents'
      : tab === 'external'
        ? 'External'
        : chartOpen && tab === 'org'
          ? 'Org chart'
          : scope && scope.kind !== 'everyone'
            ? scope.name
            : tab === 'groups'
              ? 'Groups'
              : isGuest
              ? 'Collaborators'
              : 'Everyone';
  const count = teamsDirectory
    ? visibleTeams.length
    : tab === 'agents'
      ? filteredAgents.length
      : tab === 'external'
        ? filterExternalContacts(external, search).length
        : chartOpen && tab === 'org'
          ? undefined
          : visiblePeople.length;

  const startGroupChat = () => {
    const preselect = scope && scope.kind !== 'everyone' ? people.filter((p) => p.id !== currentUser.id).map((p) => p.id) : [];
    setAppMode('prototype');
    setActiveModule('chat');
    chatNav.openGroupDialog(preselect);
  };

  const searchLabel = contactsSearchLabel(teamsDirectory, tab);
  const canGroupChat = peopleTab && !isGuest && canAccess('chat');

  const team = tab === 'teams' && !teamsDirectory && !teamsDirectoryOpen && scope?.kind === 'team' ? teams.find((t) => t.id === scope.id) ?? null : null;
  const orgChartShown = tab === 'org' && showDepartments && (departments.length > 0 || chartOpen);
  // On a phone the page's extra actions are round buttons in the title bar, left of Search, and the bar names the list.
  usePhoneBarTitle(isPhone ? (title === 'Everyone' || title === 'Collaborators' ? 'Contacts' : title) : null);
  const barSlot = usePhoneBarSlot();
  const barButtons =
    isPhone && barSlot
      ? createPortal(
          <>
            {orgChartShown && (
              <button
                type="button"
                aria-label="Org chart"
                aria-pressed={chartOpen}
                onClick={() => setChartOpen(!chartOpen)}
                className={cn(FLOAT_BUTTON, chartOpen ? 'bg-brand-soft text-brand-text' : 'text-foreground')}
              >
                <Network aria-hidden="true" className="h-5 w-5" />
              </button>
            )}
            {team && (workTeams.enabled || liveTeams) && (
              <button type="button" aria-label="Team contexts" className={FLOAT_BUTTON} onClick={() => openContexts(team.id)}>
                <Layers aria-hidden="true" className="h-5 w-5" />
              </button>
            )}
            {team && <TeamMenu team={team} float onManage={() => setManagingTeamId(team.id)} />}
          </>,
          barSlot
        )
      : null;

  // The org chart picks a department rather than people, so it offers no group chat.
  const fab = !isPhone || phoneSearching || phoneProfile || showChart ? null : tab === 'external' ? 'external' : canGroupChat ? 'group' : null;

  const managingTeam = managingTeamId ? teams.find((t) => t.id === managingTeamId) ?? null : null;

  if (serverDirectory) {
    return <ServerContexts view="directory" open={open} />;
  }

  let body: React.ReactNode;
  if (teamsDirectory) {
    body = <PeopleTeamsDirectory search={search} />;
  } else if (tab === 'external') {
    body = <ExternalContactsTab search={search} />;
  } else if (tab === 'agents') {
    body = <ContactsAgentsTab agents={filteredAgents} search={search} isGuest={isGuest} />;
  } else if (showChart) {
    body = <OrgChartView />;
  } else if (loading) {
    body = <AchillesLoader label="Loading people" className="py-24" />;
  } else if (failed) {
    body = <ListEmpty role="alert">The directory could not be loaded. Refresh to try again.</ListEmpty>;
  } else {
    body = (
      <>
        <PeopleList
          people={visiblePeople}
          label={title}
          selectedId={profileId}
          leadId={team?.leadId}
          onOpen={openProfile}
          empty={
            <ListEmpty icon={search.trim() ? SearchX : Users}>
              {search.trim()
                ? `No one matches “${search}”.`
                : scope?.kind === 'group' || scope?.kind === 'team'
                  ? `No one is in this ${scope.kind} yet.`
                  : scope?.kind === 'department'
                    ? 'No one is in this department yet.'
                    : 'No contacts yet.'}
            </ListEmpty>
          }
        />
        {showAgents && !isGuest && tab === 'org' && search.trim() && filteredAgents.length > 0 && (
          <InlineAgentsSearch agents={filteredAgents} />
        )}
      </>
    );
  }

  return (
    <div className="relative flex h-full overflow-hidden bg-background">
      <div
        inert={listCovered}
        onClickCapture={(e) => {
          const row = (e.target as Element).closest<HTMLElement>('[role="listitem"] button[aria-pressed]');
          if (row) rememberProfileOpener(row);
        }}
        className="flex min-w-0 flex-1 flex-col"
      >
        {isPhone ? (
          phoneSearching ? (
            <div id={CONTACTS_SEARCH_ID} className="flex h-14 shrink-0 items-center gap-2 px-4">
              <SearchInput
                autoFocus
                className="min-w-0 flex-1"
                inputClassName="h-12 rounded-full border-transparent bg-muted pl-11 text-base focus:border-transparent focus:ring-0"
                value={search}
                onChange={setSearch}
                placeholder={searchLabel}
              />
              <button
                type="button"
                onClick={() => {
                  setSearch('');
                  setContactsSearchOpen(false);
                }}
                className="h-11 shrink-0 cursor-pointer rounded-md px-1 text-[15px] font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                Cancel
              </button>
            </div>
          ) : null
        ) : (
          <PageHeader
            title={title}
            count={count}
            leading={peopleTab && !showChart && !teamsDirectory && scope && scope.kind !== 'everyone' ? <ScopeIcon scope={scope} /> : undefined}
            className={showChart ? 'border-b border-border' : undefined}
          >
            {!showChart && (
              <ExpandingSearch
                value={search}
                onChange={setSearch}
                label={contactsSearchLabel(teamsDirectory, tab)}
              />
            )}
            <ContactsHeaderActions
              isPhone={false}
              tab={tab}
              chartOpen={chartOpen}
              showDepartments={showDepartments}
              departmentsCount={departments.length}
              setChartOpen={setChartOpen}
              team={team}
              onManageTeam={setManagingTeamId}
              workTeamsEnabled={liveTeams || workTeams.enabled}
              onOpenTeamContexts={openContexts}
              peopleTab={peopleTab}
              isGuest={isGuest}
              canChat={canAccess('chat')}
              startGroupChat={startGroupChat}
            />
          </PageHeader>
        )}
        {isGuest && tab === 'org' && (
          <p className="px-6 pb-2 text-[13px] text-fg-2">
            Only people who share a channel, project or Space with you.
          </p>
        )}
        {team?.description && !phoneSearching && <p className="-mt-2 max-w-[80ch] px-6 pb-2 text-[13px] text-fg-2 max-md:mt-0">{team.description}</p>}
        {/* The column labels stick to the top of a list, so only the chart and a phone fade there. */}
        <div className={cn('min-h-0 flex-1 overflow-y-auto', (isPhone || showChart) && 'scroll-fade-y', fab && 'max-md:pb-16')}>{body}</div>
      </div>

      {barButtons}

      {/* The page's primary action on a phone, floating over the list as Compose does in Mail. */}
      {fab === 'group' && (
        <ContactsFab
          icon={<MessageSquarePlus aria-hidden="true" className="h-[18px] w-[18px]" />}
          label="New group chat"
          onClick={startGroupChat}
        />
      )}
      {fab === 'external' && <AddExternalContact phone />}

      {profile && peopleTab && !showChart && <ContactProfilePanel key={profile.id} person={profile} onClose={closeProfile} />}

      <ManageTeamDialog
        team={managingTeam}
        open={Boolean(managingTeam)}
        onOpenChange={(open) => {
          if (!open) setManagingTeamId(null);
        }}
      />
    </div>
  );
};
