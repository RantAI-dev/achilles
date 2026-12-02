import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Menu } from '@base-ui/react/menu';
import { Popover } from '@base-ui/react/popover';
import {
  ArrowUpRight,
  AtSign,
  BellRing,
  Bot,
  Bug,
  Building2,
  Check,
  CheckCircle2,
  CheckSquare,
  ExternalLink,
  FileText,
  Globe,
  Lock,
  Paperclip,
  Pin,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import {
  canDecideApproval,
  canInviteAgentToChannel,
  canManageAgent,
  canViewAgent,
  canViewApproval,
  canViewAsset,
  canViewChannel,
  getCollaboratorIdsForGuest,
  getDmPartnerId,
} from '../../lib/permissions';
import type { AgentDefinition, ChatLinkPreview } from '../../types/achilles';
import { AgentAvatar } from '../../components/ui/AgentAvatar';
import { AssetIcon } from '../../components/ui/AssetBadge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { GroupAvatar } from '../../components/ui/GroupAvatar';
import { Tooltip } from '../../components/ui/tooltip';
import { UserAvatar } from '../../components/ui/UserAvatar';

export const ChatModule: React.FC = () => {
  const {
    currentUser,
    users,
    channels,
    projects,
    spaces,
    teams,
    agents,
    activeChannelId,
    messages,
    sendMessage,
    toggleReaction,
    convertMessageToTask,
    reportIssue,
    getUserById,
    assets,
    openWorkspaceAsset,
    approvals,
    decideApproval,
    summarizeActiveChatThread,
    navigateToEntity,
    openDmWithUser,
    openAgent,
    inviteAgentToChannel,
    removeAgentFromChannel,
    invokeAgentPrompt,
    confirmChatAgentAction,
    dismissChatAgentAction,
    createGroupOpen,
    setCreateGroupOpen,
    createGroupPreselectedUserIds,
    createGroupChat,
    startDmOpen,
    setStartDmOpen,
    addMembersOpen,
    setAddMembersOpen,
    addMembersToChannel,
  } = useAchilles();

  const [draft, setDraft] = useState('');
  const [urgent, setUrgent] = useState(false);
  const [attachedAssetId, setAttachedAssetId] = useState<string | null>(null);
  const [reportedMsgIds, setReportedMsgIds] = useState<Record<string, boolean>>({});
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const composerInputRef = useRef<HTMLInputElement>(null);

  // Create Group Modal State
  const [groupName, setGroupName] = useState('');
  const [groupDesc, setGroupDesc] = useState('');
  const [groupVisibility, setGroupVisibility] = useState<'public' | 'private' | 'org'>('public');
  const [groupMemberSearch, setGroupMemberSearch] = useState('');
  const [selectedGroupMemberIds, setSelectedGroupMemberIds] = useState<string[]>([]);

  // Start DM Modal State
  const [dmSearch, setDmSearch] = useState('');

  // Add Members Modal State
  const [addMemberSearch, setAddMemberSearch] = useState('');
  const [selectedAddMemberIds, setSelectedAddMemberIds] = useState<string[]>([]);

  useEffect(() => {
    if (createGroupOpen) {
      setGroupName('');
      setGroupDesc('');
      setGroupVisibility('public');
      setGroupMemberSearch('');
      setSelectedGroupMemberIds(createGroupPreselectedUserIds.filter((id) => id !== currentUser.id));
    }
  }, [createGroupOpen, createGroupPreselectedUserIds, currentUser.id]);

  useEffect(() => {
    if (startDmOpen) {
      setDmSearch('');
    }
  }, [startDmOpen]);

  useEffect(() => {
    if (addMembersOpen) {
      setAddMemberSearch('');
      setSelectedAddMemberIds([]);
    }
  }, [addMembersOpen]);

  const isGuest = currentUser.orgRole === 'guest';

  const visibleChannels = useMemo(
    () =>
      channels.filter((c) => {
        if (!canViewChannel(currentUser, c)) return false;
        if (!c.agentDmId) return true;
        const ag = agents.find((a) => a.id === c.agentDmId);
        return Boolean(ag && canViewAgent(currentUser, ag, teams, projects));
      }),
    [channels, currentUser, agents, teams, projects]
  );
  const channel =
    visibleChannels.find((c) => c.id === activeChannelId) ??
    visibleChannels[0] ??
    null;
  const dmAgent = useMemo(
    () => (channel?.agentDmId ? agents.find((a) => a.id === channel.agentDmId) ?? null : null),
    [channel?.agentDmId, agents]
  );
  const dmPartnerId = channel && !dmAgent ? getDmPartnerId(channel, currentUser.id) : null;
  const dmPartner = dmPartnerId ? getUserById(dmPartnerId) : null;
  const resolvedDmUser =
    dmPartner ??
    (channel?.dmUserId ? users.find((u) => u.id === channel.dmUserId) : undefined) ??
    users.find((u) => u.id !== currentUser.id) ??
    currentUser;
  const channelMessages = channel ? messages.filter((m) => m.channelId === channel.id) : [];

  const channelInvitedAgents = useMemo<AgentDefinition[]>(() => {
    if (!channel || channel.kind !== 'channel') return [];
    return (channel.agentIds ?? [])
      .map((id) => agents.find((a) => a.id === id))
      .filter(
        (a): a is AgentDefinition =>
          Boolean(a && a.status === 'published' && canViewAgent(currentUser, a, teams, projects))
      );
  }, [channel, agents, currentUser, teams, projects]);

  const invitableAgentCandidates = useMemo(() => {
    if (!channel || channel.kind !== 'channel') return [];
    const currentSet = new Set(channel.agentIds ?? []);
    return agents
      .filter((a) => !currentSet.has(a.id) && canViewAgent(currentUser, a, teams, projects))
      .map((agent) => ({
        agent,
        check: canInviteAgentToChannel(
          currentUser,
          agent,
          channel,
          users,
          teams,
          spaces,
          projects
        ),
      }));
  }, [channel, agents, currentUser, users, teams, spaces, projects]);

  const mentionMatch = useMemo(() => {
    if (!channel || channel.kind !== 'channel' || channelInvitedAgents.length === 0) return null;
    return /(?:^|\s)@([a-z0-9-]*)$/i.exec(draft);
  }, [channel, channelInvitedAgents.length, draft]);

  const mentionSuggestions = useMemo(() => {
    if (!mentionMatch || mentionDismissed) return [];
    const q = mentionMatch[1].toLowerCase();
    return channelInvitedAgents.filter(
      (ag) =>
        !q ||
        ag.handle.toLowerCase().includes(q) ||
        ag.name.toLowerCase().includes(q)
    );
  }, [mentionMatch, mentionDismissed, channelInvitedAgents]);

  const attachableAssets = useMemo(
    () => assets.filter((a) => canViewAsset(currentUser, a, spaces, teams)),
    [assets, currentUser, spaces, teams]
  );

  const attachedAsset = attachedAssetId
    ? attachableAssets.find((a) => a.id === attachedAssetId)
    : undefined;

  const pinnedAsset = channel?.pinnedAssetId
    ? attachableAssets.find((a) => a.id === channel.pinnedAssetId)
    : undefined;

  const hasExternalMember = useMemo(
    () =>
      Boolean(
        channel &&
          channel.memberIds.some(
            (uid) => users.find((u) => u.id === uid)?.orgRole === 'guest'
          )
      ),
    [channel, users]
  );

  const guestCollaboratorIds = useMemo(
    () =>
      isGuest
        ? getCollaboratorIdsForGuest(currentUser, channels, projects, spaces, teams)
        : null,
    [isGuest, currentUser, channels, projects, spaces, teams]
  );

  const otherUsers = useMemo(
    () =>
      users.filter((u) => {
        if (u.id === currentUser.id) return false;
        if (guestCollaboratorIds) return guestCollaboratorIds.has(u.id);
        return true;
      }),
    [users, currentUser.id, guestCollaboratorIds]
  );

  const filteredGroupCandidates = useMemo(() => {
    const q = groupMemberSearch.trim().toLowerCase();
    if (!q) return otherUsers;
    return otherUsers.filter(
      (u) =>
        u.name.toLowerCase().includes(q) ||
        u.role.toLowerCase().includes(q) ||
        u.departmentName.toLowerCase().includes(q)
    );
  }, [otherUsers, groupMemberSearch]);

  const filteredDmCandidates = useMemo(() => {
    const q = dmSearch.trim().toLowerCase();
    if (!q) return otherUsers;
    return otherUsers.filter(
      (u) =>
        u.name.toLowerCase().includes(q) ||
        u.role.toLowerCase().includes(q) ||
        u.departmentName.toLowerCase().includes(q)
    );
  }, [otherUsers, dmSearch]);

  const addableMembers = useMemo(() => {
    if (!channel) return [];
    const q = addMemberSearch.trim().toLowerCase();
    return otherUsers.filter((u) => {
      if (channel.memberIds.includes(u.id)) return false;
      if (!q) return true;
      return (
        u.name.toLowerCase().includes(q) ||
        u.role.toLowerCase().includes(q) ||
        u.departmentName.toLowerCase().includes(q)
      );
    });
  }, [otherUsers, channel, addMemberSearch]);

  const insertMention = (handle: string) => {
    const token = `@${handle} `;
    if (mentionMatch) {
      const idx = draft.lastIndexOf('@');
      if (idx >= 0) {
        setDraft(`${draft.slice(0, idx)}${token}`);
      } else {
        setDraft(`${draft}${token}`);
      }
    } else {
      const needsSpace = draft.length > 0 && !/\s$/.test(draft);
      setDraft(`${draft}${needsSpace ? ' ' : ''}${token}`);
    }
    setMentionDismissed(false);
    requestAnimationFrame(() => composerInputRef.current?.focus());
  };

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    if (!channel) return;
    const trimmed = draft.trim();
    if (!trimmed && !attachedAsset) return;
    let preview: ChatLinkPreview | undefined;
    if (attachedAsset) {
      preview = {
        assetId: attachedAsset.id,
        title: attachedAsset.title,
        type: attachedAsset.type,
        ownerName: getUserById(attachedAsset.ownerId).name,
        updatedAt: attachedAsset.updatedAt,
      };
    }
    sendMessage(channel.id, draft, urgent, preview);
    setDraft('');
    setUrgent(false);
    setAttachedAssetId(null);
    setMentionDismissed(false);

    if (dmAgent && trimmed) {
      invokeAgentPrompt({
        agentId: dmAgent.id,
        prompt: trimmed,
        surface: 'chat-dm',
        channelId: channel.id,
        skipUserMessage: true,
      });
    } else if (channel.kind === 'channel' && trimmed) {
      const lowerPrompt = trimmed.toLowerCase();
      const mentionedAgent = channelInvitedAgents.find(
        (ag) =>
          new RegExp(`@${ag.handle}\\b`, 'i').test(trimmed) ||
          lowerPrompt.includes(`@${ag.name.toLowerCase()}`)
      );
      if (mentionedAgent) {
        invokeAgentPrompt({
          agentId: mentionedAgent.id,
          prompt: trimmed,
          surface: 'chat-group',
          channelId: channel.id,
          skipUserMessage: true,
        });
      }
    }
  };

  const handleAgentStarterClick = (promptText: string) => {
    if (!dmAgent || !channel) return;
    sendMessage(channel.id, promptText, false);
    invokeAgentPrompt({
      agentId: dmAgent.id,
      prompt: promptText,
      surface: 'chat-dm',
      channelId: channel.id,
      skipUserMessage: true,
    });
  };

  const toggleGroupMember = (id: string) => {
    setSelectedGroupMemberIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const toggleAddMember = (id: string) => {
    setSelectedAddMemberIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const handleCreateGroupSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!groupName.trim()) return;
    createGroupChat({
      name: groupName,
      description: groupDesc,
      memberIds: selectedGroupMemberIds,
      isPrivate: groupVisibility === 'private',
      deptSynced: groupVisibility === 'org',
    });
  };

  if (!channel) {
    return (
      <div className="h-full flex items-center justify-center bg-background p-8">
        <div className="max-w-sm text-center space-y-2">
          <p className="text-base font-semibold text-foreground">No channels available</p>
          <p className="text-sm text-muted-foreground">
            You do not currently have access to any chat channels or direct messages.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col bg-background">
      {/* Flush h-14 Channel / DM Header */}
      <header className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          {channel.kind === 'channel' ? (
            <GroupAvatar name={channel.name} id={channel.id} isPrivate={channel.private} size="sm" />
          ) : dmAgent ? (
            <AgentAvatar icon={dmAgent.icon} tone={dmAgent.accentTone} size="sm" />
          ) : (
            <UserAvatar user={resolvedDmUser} size="sm" showPresence />
          )}
          <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
            {channel.kind === 'channel'
              ? channel.name
              : dmAgent
                ? dmAgent.name
                : (dmPartner?.name ?? channel.name)}
          </h1>
          {dmAgent ? (
            <>
              <span className="hidden sm:inline-flex items-center gap-1 rounded border border-primary/25 bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary shrink-0">
                <Bot className="h-3.5 w-3.5" />
                AI Agent · Scoped Knowledge
              </span>
              <span className="hidden md:inline rounded bg-muted px-2 py-0.5 text-xs font-mono text-muted-foreground shrink-0">
                @{dmAgent.handle}
              </span>
            </>
          ) : (
            <>
              {channel.deptSynced && (
                <span className="hidden sm:inline-flex rounded bg-emerald-500/10 border border-emerald-500/25 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300 shrink-0">
                  Team Synced
                </span>
              )}
              {hasExternalMember ? (
                <span className="hidden md:inline-flex items-center gap-1 rounded border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300 shrink-0">
                  <Globe className="h-3.5 w-3.5" />
                  External Guest
                </span>
              ) : (
                <span className="hidden md:inline-flex items-center gap-1 rounded bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground shrink-0">
                  <ShieldCheck className="h-3.5 w-3.5 text-primary" />
                  Internal Only
                </span>
              )}
            </>
          )}
          <span className="hidden xl:inline text-xs text-muted-foreground truncate">
            · {dmAgent ? dmAgent.tagline : channel.description}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {pinnedAsset && (
            <Button
              variant="outline"
              size="sm"
              className="hidden md:inline-flex"
              onClick={() => openWorkspaceAsset(pinnedAsset.id)}
            >
              <Pin className="h-3.5 w-3.5 text-primary" />
              Pinned Tab
            </Button>
          )}
          {dmAgent ? (
            (() => {
              const canManageDmAgent =
                !isGuest && canManageAgent(currentUser, dmAgent, teams);
              return (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    openAgent(dmAgent.id, canManageDmAgent ? 'studio' : 'playground')
                  }
                >
                  <Bot className="h-3.5 w-3.5 text-primary" />
                  {canManageDmAgent ? 'View Agent Studio' : 'View Agent Info'}
                </Button>
              );
            })()
          ) : (
            <>
              <Button variant="copilot" size="sm" onClick={summarizeActiveChatThread}>
                <Sparkles className="h-3.5 w-3.5 text-primary" />
                <span className="hidden sm:inline">Summarize Thread</span>
                <span className="sm:hidden">Summarize</span>
              </Button>
              {channel.kind === 'channel' && (
                <Popover.Root>
                  <Popover.Trigger
                    render={
                      <Button variant="outline" size="sm">
                        <Bot className="h-3.5 w-3.5 text-primary" />
                        <span>Agents</span>
                        <span className="font-mono text-xs tabular-nums text-muted-foreground">
                          ({channelInvitedAgents.length})
                        </span>
                      </Button>
                    }
                  />
                  <Popover.Portal>
                    <Popover.Positioner side="bottom" align="end" sideOffset={8} className="z-50">
                      <Popover.Popup className="w-80 max-h-[70vh] overflow-y-auto rounded-xl border border-border bg-popover text-popover-foreground shadow-lg p-3 space-y-3 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
                        <div>
                          <p className="text-xs font-semibold text-foreground">
                            Channel Agents in #{channel.name}
                          </p>
                          <p className="text-[11px] text-muted-foreground mt-0.5 tabular-nums">
                            Intersection RBAC across {channel.memberIds.length} channel members
                          </p>
                        </div>

                        <div className="space-y-1.5">
                          <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                            Active in Channel ({channelInvitedAgents.length})
                          </p>
                          {channelInvitedAgents.length === 0 ? (
                            <p className="rounded-md border border-border bg-muted/25 px-3 py-2 text-xs text-muted-foreground">
                              No agents invited yet.
                            </p>
                          ) : (
                            <div className="space-y-1.5">
                              {channelInvitedAgents.map((ag) => (
                                <div
                                  key={ag.id}
                                  className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-2.5 py-2"
                                >
                                  <div className="flex items-center gap-2 min-w-0">
                                    <AgentAvatar icon={ag.icon} tone={ag.accentTone} size="xs" />
                                    <div className="min-w-0">
                                      <p className="text-xs font-semibold text-foreground truncate">
                                        {ag.name}
                                      </p>
                                      <p className="text-[11px] font-mono text-muted-foreground truncate">
                                        @{ag.handle}
                                      </p>
                                    </div>
                                  </div>
                                  {!isGuest && (
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="sm"
                                      className="h-7 px-2 text-xs text-muted-foreground hover:text-rose-600 dark:hover:text-rose-400"
                                      onClick={() => removeAgentFromChannel(channel.id, ag.id)}
                                    >
                                      Remove
                                    </Button>
                                  )}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>

                        {!isGuest && invitableAgentCandidates.length > 0 && (
                          <div className="space-y-1.5 pt-2 border-t border-border">
                            <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                              Invite Agent
                            </p>
                            <div className="space-y-1.5">
                              {invitableAgentCandidates.map(({ agent: ag, check }) => (
                                <div
                                  key={ag.id}
                                  className="rounded-lg border border-border bg-muted/25 px-2.5 py-2 space-y-1.5"
                                >
                                  <div className="flex items-center justify-between gap-2">
                                    <div className="flex items-center gap-2 min-w-0">
                                      <AgentAvatar icon={ag.icon} tone={ag.accentTone} size="xs" />
                                      <div className="min-w-0">
                                        <p className="text-xs font-semibold text-foreground truncate">
                                          {ag.name}
                                        </p>
                                        <p className="text-[11px] font-mono text-muted-foreground truncate">
                                          @{ag.handle}
                                        </p>
                                      </div>
                                    </div>
                                    <Button
                                      type="button"
                                      variant={check.allowed ? 'outline' : 'ghost'}
                                      size="sm"
                                      disabled={!check.allowed}
                                      onClick={() => inviteAgentToChannel(channel.id, ag.id)}
                                      className="h-7 px-2 text-xs shrink-0"
                                    >
                                      {check.allowed ? (
                                        '+ Add'
                                      ) : (
                                        <>
                                          <Lock className="h-3 w-3" />
                                          <span>Blocked</span>
                                        </>
                                      )}
                                    </Button>
                                  </div>
                                  {!check.allowed && check.reason && (
                                    <p className="text-[11px] text-amber-700 dark:text-amber-300 leading-snug">
                                      {check.reason}
                                    </p>
                                  )}
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </Popover.Popup>
                    </Popover.Positioner>
                  </Popover.Portal>
                </Popover.Root>
              )}
              {channel.kind === 'channel' && !isGuest ? (
                <Tooltip content="Add members to this group">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setAddMembersOpen(true)}
                  >
                    <UserPlus className="h-3.5 w-3.5" />
                    <span className="tabular-nums">{channel.memberIds.length}</span>
                  </Button>
                </Tooltip>
              ) : (
                <span className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 h-8 text-xs text-muted-foreground tabular-nums">
                  <Users className="h-3.5 w-3.5" />
                  {channel.memberIds.length}
                </span>
              )}
            </>
          )}
        </div>
      </header>

      {/* Messages Feed */}
      <div className="flex-1 overflow-y-auto px-6 py-4 space-y-3.5">
        {dmAgent && channelMessages.length === 0 && (
          <div className="h-full min-h-[260px] flex flex-col items-center justify-center text-center px-4 py-8">
            <AgentAvatar icon={dmAgent.icon} tone={dmAgent.accentTone} size="lg" />
            <h2 className="mt-3 text-base font-semibold text-foreground">{dmAgent.name}</h2>
            <p className="mt-1 text-xs text-muted-foreground max-w-md">{dmAgent.description}</p>
            <div className="mt-2 inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/40 px-2.5 py-0.5 text-[11px] text-muted-foreground">
              <ShieldCheck className="h-3 w-3 text-primary" />
              <span>Scoped to your authorized workspace knowledge</span>
            </div>
            {dmAgent.starterPrompts.length > 0 && (
              <div className="mt-5 flex flex-wrap items-center justify-center gap-2 max-w-xl">
                {dmAgent.starterPrompts.map((sp) => (
                  <button
                    key={sp}
                    type="button"
                    onClick={() => handleAgentStarterClick(sp)}
                    className="rounded-full border border-border bg-card hover:border-primary/40 hover:bg-accent px-3 py-1.5 text-xs font-medium text-foreground transition-[transform,background-color,border-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.98]"
                  >
                    {sp}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {channelMessages.map((msg) => {
          if (msg.isSystem) {
            return (
              <div key={msg.id} className="flex justify-center py-1">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/50 px-3 py-1 text-xs text-muted-foreground">
                  <Users className="h-3.5 w-3.5" />
                  <span>{msg.content}</span>
                  <span className="font-mono text-xs opacity-70 tabular-nums">{msg.timestamp}</span>
                </span>
              </div>
            );
          }

          const msgAgent = msg.senderAgentId
            ? agents.find((a) => a.id === msg.senderAgentId)
            : undefined;
          const sender = getUserById(msg.senderId);
          const linkedApproval = msg.approvalId ? approvals.find((a) => a.id === msg.approvalId) : undefined;

          return (
            <div
              key={msg.id}
              className={`group relative flex items-start gap-3 rounded-lg p-3 -mx-3 transition-colors duration-150 ${
                msg.urgent
                  ? 'bg-amber-500/[0.08] border border-amber-500/30'
                  : msgAgent
                    ? 'bg-primary/[0.03] border border-primary/15'
                    : 'hover:bg-muted/45'
              }`}
            >
              {msgAgent ? (
                <AgentAvatar icon={msgAgent.icon} tone={msgAgent.accentTone} size="md" />
              ) : (
                <UserAvatar user={sender} size="md" showPresence />
              )}
              <div className="flex-1 min-w-0">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-sm font-semibold text-foreground">
                      {msgAgent ? msgAgent.name : sender.name}
                    </span>
                    {msgAgent ? (
                      <>
                        <span className="inline-flex items-center gap-1 rounded border border-primary/25 bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold text-primary">
                          <Bot className="h-3 w-3" />
                          AI Agent
                        </span>
                        <span className="text-xs font-mono text-muted-foreground">
                          @{msgAgent.handle}
                        </span>
                      </>
                    ) : (
                      <span className="text-xs text-muted-foreground">{sender.role}</span>
                    )}
                    <span className="text-xs font-mono text-muted-foreground tabular-nums">
                      {msg.timestamp}
                    </span>
                    {msg.urgent && (
                      <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                        <BellRing className="h-3 w-3" />
                        URGENT BUZZ
                      </span>
                    )}
                  </div>

                  {/* Subtle Lark Hover Action Bar with touch & keyboard fallback */}
                  <div className="flex items-center gap-1.5 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity duration-150">
                    <Tooltip content="Quick react">
                      <button
                        type="button"
                        onClick={() => toggleReaction(msg.id, '👍')}
                        aria-label="Quick react"
                        className="rounded-md border border-border bg-card px-2 py-1 text-xs text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
                      >
                        👍
                      </button>
                    </Tooltip>
                    <button
                      type="button"
                      onClick={() => convertMessageToTask(msg.id)}
                      className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                        msg.convertedTaskId
                          ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                          : 'border-border bg-card text-muted-foreground hover:border-primary/50 hover:text-primary'
                      }`}
                    >
                      <CheckSquare className="h-3.5 w-3.5" />
                      {msg.convertedTaskId ? 'Synced in Tasks' : 'Turn into Task'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const snippet = msg.content.trim()
                          ? msg.content.trim().length > 72
                            ? `${msg.content.trim().slice(0, 69).trimEnd()}...`
                            : msg.content.trim()
                          : `Bug report from ${channel.kind === 'channel' ? '#' + channel.name : (msgAgent ? msgAgent.name : sender.name)}`;
                        reportIssue({
                          title: snippet,
                          notes: msg.content,
                          issueType: 'bug',
                          sourceType: 'chat',
                          sourceLabel:
                            channel.kind === 'channel'
                              ? `#${channel.name}`
                              : `DM: ${msgAgent ? msgAgent.name : sender.name}`,
                          sourceModule: 'chat',
                          sourceEntityId: channel.id,
                          reporterId: msgAgent ? currentUser.id : msg.senderId,
                        });
                        setReportedMsgIds((prev) => ({ ...prev, [msg.id]: true }));
                      }}
                      className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                        reportedMsgIds[msg.id]
                          ? 'border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                          : 'border-border bg-card text-muted-foreground hover:border-rose-500/40 hover:text-rose-600 dark:hover:text-rose-400'
                      }`}
                    >
                      <Bug className="h-3.5 w-3.5" />
                      {reportedMsgIds[msg.id] ? 'Sent to Triage' : 'Report Issue'}
                    </button>
                  </div>
                </div>

                {msg.rbacFilterNotice && (
                  <div className="mt-2 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                    <ShieldAlert className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                    <span>{msg.rbacFilterNotice}</span>
                  </div>
                )}

                <div className="mt-1 text-sm text-foreground/90 leading-relaxed whitespace-pre-wrap">
                  {msg.content.split('**').map((part, i) =>
                    i % 2 === 1 ? (
                      <strong key={i} className="font-semibold text-foreground">
                        {part}
                      </strong>
                    ) : (
                      <span key={i}>{part}</span>
                    )
                  )}
                </div>

                {/* Agent Grounded Citations */}
                {msg.citations && msg.citations.length > 0 && (
                  <div className="mt-2.5 pt-2 border-t border-border/60 flex flex-wrap items-center gap-1.5">
                    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground mr-1">
                      <FileText className="h-3 w-3" />
                      <span className="tabular-nums">
                        {msg.citations.length} source{msg.citations.length === 1 ? '' : 's'}:
                      </span>
                    </span>
                    {msg.citations.map((cit, idx) => (
                      <button
                        key={`${cit.label}-${idx}`}
                        type="button"
                        onClick={() => navigateToEntity(cit.module, cit.entityId)}
                        className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2.5 py-0.5 text-xs font-medium text-foreground hover:border-primary/40 hover:bg-accent transition-colors cursor-pointer"
                      >
                        <span className="truncate max-w-[180px]">{cit.label}</span>
                        <ArrowUpRight className="h-3 w-3 text-muted-foreground shrink-0" />
                      </button>
                    ))}
                  </div>
                )}

                {/* Agent HITL Action Proposal Card */}
                {msg.proposedAction && (
                  <div className="mt-2.5 max-w-lg rounded-lg border border-border bg-card p-3 space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <p className="text-xs font-medium text-foreground leading-snug">
                        {msg.proposedAction.description}
                      </p>
                      {msg.proposedAction.confirmed && (
                        <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-600 dark:text-emerald-400 shrink-0">
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          <span>Done</span>
                        </span>
                      )}
                      {msg.proposedAction.cancelled && !msg.proposedAction.confirmed && (
                        <span className="text-xs font-medium text-muted-foreground shrink-0">
                          Canceled
                        </span>
                      )}
                    </div>
                    {!msg.proposedAction.confirmed && !msg.proposedAction.cancelled ? (
                      <div className="flex items-center gap-2">
                        <Button
                          type="button"
                          variant="default"
                          size="sm"
                          onClick={() => confirmChatAgentAction(msg.id)}
                          className="h-7 px-3 text-xs"
                        >
                          <Check className="h-3.5 w-3.5" />
                          <span>{msg.proposedAction.label}</span>
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => dismissChatAgentAction(msg.id)}
                          className="h-7 px-3 text-xs text-muted-foreground"
                        >
                          Cancel
                        </Button>
                      </div>
                    ) : msg.proposedAction.confirmed ? (
                      <div className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                        <Check className="h-3.5 w-3.5" />
                        <span>Completed</span>
                      </div>
                    ) : null}
                  </div>
                )}

                {/* Rich Workspace Link Preview */}
                {msg.linkPreview && (() => {
                  const linkedAsset = assets.find((a) => a.id === msg.linkPreview!.assetId);
                  const canViewPreview = Boolean(
                    linkedAsset && canViewAsset(currentUser, linkedAsset, spaces, teams)
                  );
                  if (!canViewPreview) {
                    return (
                      <div className="mt-2.5 w-full max-w-md flex items-center gap-2.5 rounded-lg border border-border bg-muted/40 p-3 text-left text-muted-foreground">
                        <Lock className="h-4 w-4 shrink-0" />
                        <div className="min-w-0">
                          <p className="text-xs font-medium text-foreground">
                            Restricted workspace link
                          </p>
                          <p className="text-[11px] text-muted-foreground">
                            You don&apos;t have permission to view this workspace item.
                          </p>
                        </div>
                      </div>
                    );
                  }
                  return (
                    <button
                      type="button"
                      onClick={() => openWorkspaceAsset(msg.linkPreview!.assetId)}
                      className="mt-2.5 w-full max-w-md flex items-center justify-between gap-3 rounded-lg border border-border bg-card hover:border-primary/50 p-3 text-left transition-colors cursor-pointer"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <AssetIcon type={msg.linkPreview.type} size="md" />
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-foreground truncate">
                            {msg.linkPreview.title}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {msg.linkPreview.type.toUpperCase()} · {msg.linkPreview.ownerName} · {msg.linkPreview.updatedAt}
                          </p>
                        </div>
                      </div>
                      <ExternalLink className="h-4 w-4 text-primary shrink-0" />
                    </button>
                  );
                })()}

                {/* Interactive Approval Card (Synced live with Approvals Inbox & Badge, RBAC-gated) */}
                {msg.approvalId && (() => {
                  const canViewCard = Boolean(
                    linkedApproval && canViewApproval(currentUser, linkedApproval)
                  );
                  if (!canViewCard || !linkedApproval) {
                    return (
                      <div className="mt-2.5 w-full max-w-lg flex items-center gap-2.5 rounded-lg border border-border bg-muted/40 p-3.5 text-left text-muted-foreground">
                        <Lock className="h-4 w-4 shrink-0" />
                        <div className="min-w-0">
                          <p className="text-xs font-medium text-foreground">
                            Approval Request · Restricted
                          </p>
                          <p className="text-[11px] text-muted-foreground">
                            Details visible only to the requester, approvers, and workspace admins.
                          </p>
                        </div>
                      </div>
                    );
                  }
                  return (
                    <div className="mt-2.5 max-w-lg rounded-lg border border-border bg-card p-4">
                      <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-border">
                        <div className="flex items-center gap-2">
                          <CheckCircle2 className="h-4 w-4 text-amber-500" />
                          <span className="text-xs font-semibold text-foreground">
                            Approval Action Card · {linkedApproval.code}
                          </span>
                        </div>
                        <span
                          className={`rounded-full px-2 py-0.5 text-xs font-semibold uppercase ${
                            linkedApproval.status === 'pending'
                              ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                              : linkedApproval.status === 'approved'
                                ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                : 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                          }`}
                        >
                          {linkedApproval.status}
                        </span>
                      </div>

                      <div className="mt-3 space-y-1">
                        <p className="text-sm font-semibold text-foreground">{linkedApproval.title}</p>
                        <p className="text-xs text-muted-foreground">{linkedApproval.summary}</p>
                        {linkedApproval.amount && (
                          <p className="text-sm font-mono font-semibold text-primary pt-1 tabular-nums">
                            {linkedApproval.amount}
                          </p>
                        )}
                      </div>

                      <div className="mt-3 flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => navigateToEntity('approvals', linkedApproval.id)}
                          className="text-xs font-medium text-primary hover:underline cursor-pointer"
                        >
                          View Approval Chain →
                        </button>

                        {linkedApproval.status === 'pending' ? (
                          canDecideApproval(currentUser, linkedApproval) ? (
                            <div className="flex items-center gap-2">
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => decideApproval(linkedApproval.id, 'rejected')}
                                className="hover:bg-rose-500/10 hover:text-rose-600"
                              >
                                <X className="h-3.5 w-3.5" /> Reject
                              </Button>
                              <Button
                                variant="default"
                                size="sm"
                                onClick={() => decideApproval(linkedApproval.id, 'approved')}
                              >
                                <Check className="h-3.5 w-3.5" /> Approve
                              </Button>
                            </div>
                          ) : (
                            <span className="text-xs text-muted-foreground">
                              Waiting on{' '}
                              <strong className="font-medium text-foreground">
                                {(() => {
                                  const step = linkedApproval.chain.find((s) => s.state === 'current');
                                  return step ? getUserById(step.approverId).name : 'approver';
                                })()}
                              </strong>
                            </span>
                          )
                        ) : (
                          <span className="text-xs text-muted-foreground italic">
                            Synced live with Approvals Inbox
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })()}

                {/* Reactions */}
                {(msg.reactions?.length ?? 0) > 0 && (
                  <div className="mt-2 flex items-center gap-1.5 flex-wrap">
                    {(msg.reactions ?? []).map((r) => (
                      <button
                        key={r.emoji}
                        type="button"
                        onClick={() => toggleReaction(msg.id, r.emoji)}
                        className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs transition-colors cursor-pointer ${
                          r.reacted
                            ? 'border-primary/40 bg-primary/10 text-primary font-medium'
                            : 'border-border bg-muted/40 text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        <span>{r.emoji}</span>
                        <span className="font-mono text-xs tabular-nums">{r.count}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Working Composer (bottom Copilot pill hidden on Chat) */}
      <form onSubmit={handleSend} className="p-4 border-t border-border bg-card">
        <div className="relative rounded-lg border border-input bg-background p-2.5 focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/15">
          {/* Lightweight @mention Autocomplete Popover */}
          {mentionSuggestions.length > 0 && (
            <div className="absolute left-2 bottom-full mb-2 z-40 w-80 max-w-[calc(100%-1rem)] rounded-xl border border-border bg-popover text-popover-foreground shadow-lg p-1.5 space-y-0.5 origin-bottom-left transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] starting:opacity-0 starting:scale-[0.96]">
              <div className="px-2 py-1 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                <span>Mention Channel Agent</span>
                <button
                  type="button"
                  onClick={() => setMentionDismissed(true)}
                  className="text-muted-foreground hover:text-foreground cursor-pointer"
                  aria-label="Close mention menu"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
              {mentionSuggestions.map((ag) => (
                <button
                  key={ag.id}
                  type="button"
                  onClick={() => insertMention(ag.handle)}
                  className="w-full flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-accent transition-colors cursor-pointer"
                >
                  <AgentAvatar icon={ag.icon} tone={ag.accentTone} size="xs" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-semibold text-foreground truncate">{ag.name}</span>
                      <span className="text-[11px] font-mono text-muted-foreground">@{ag.handle}</span>
                    </div>
                    <p className="text-[11px] text-muted-foreground truncate">{ag.tagline}</p>
                  </div>
                </button>
              ))}
            </div>
          )}

          {attachedAsset && (
            <div className="mb-2 flex items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-1.5">
              <div className="flex items-center gap-2 min-w-0">
                <AssetIcon type={attachedAsset.type} size="sm" />
                <span className="text-sm font-medium text-foreground truncate">{attachedAsset.title}</span>
                <span className="text-xs font-mono text-muted-foreground uppercase">
                  {attachedAsset.type}
                </span>
              </div>
              <Tooltip content="Remove attachment">
                <button
                  type="button"
                  onClick={() => setAttachedAssetId(null)}
                  className="p-1 rounded text-muted-foreground hover:text-foreground cursor-pointer"
                  aria-label="Remove attachment"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </Tooltip>
            </div>
          )}

          {channel.kind === 'channel' && channelInvitedAgents.length > 0 && (
            <div className="mb-1.5 flex items-center gap-1.5 flex-wrap px-1">
              <span className="text-[11px] text-muted-foreground flex items-center gap-1">
                <AtSign className="h-3 w-3" />
                <span>Agents:</span>
              </span>
              {channelInvitedAgents.map((ag) => (
                <button
                  key={ag.id}
                  type="button"
                  onClick={() => insertMention(ag.handle)}
                  className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/40 hover:border-primary/40 hover:bg-accent px-2 py-0.5 text-[11px] font-mono text-foreground transition-colors cursor-pointer"
                >
                  <span>@{ag.handle}</span>
                </button>
              ))}
            </div>
          )}

          <input
            ref={composerInputRef}
            type="text"
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              setMentionDismissed(false);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && mentionSuggestions.length > 0) {
                e.preventDefault();
                setMentionDismissed(true);
              }
            }}
            placeholder={
              dmAgent
                ? `Ask ${dmAgent.name} (@${dmAgent.handle})...`
                : channel.kind === 'channel'
                  ? channelInvitedAgents.length > 0
                    ? `Message #${channel.name} (type @ to mention ${channelInvitedAgents.map((a) => `@${a.handle}`).join(', ')})...`
                    : `Message #${channel.name}...`
                  : `Message ${resolvedDmUser.name}...`
            }
            className="w-full h-9 px-2 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          <div className="mt-1.5 pt-2 border-t border-border flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Menu.Root>
                <Menu.Trigger
                  type="button"
                  className="inline-flex items-center gap-1.5 rounded-md px-2.5 h-8 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97]"
                >
                  <Paperclip className="h-3.5 w-3.5" />
                  <span>Attach Workspace Asset</span>
                </Menu.Trigger>
                <Menu.Portal>
                  <Menu.Positioner side="top" align="start" sideOffset={8} className="z-50">
                    <Menu.Popup className="w-72 max-h-64 overflow-y-auto rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-1.5 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
                      <div className="px-2 py-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                        Link Workspace Asset
                      </div>
                      {attachableAssets.map((a) => (
                        <Menu.Item
                          key={a.id}
                          onClick={() => setAttachedAssetId(a.id)}
                          className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                        >
                          <AssetIcon type={a.type} size="sm" />
                          <div className="min-w-0 flex-1">
                            <p className="truncate font-medium">{a.title}</p>
                            <p className="text-xs text-muted-foreground truncate">{a.folder}</p>
                          </div>
                        </Menu.Item>
                      ))}
                    </Menu.Popup>
                  </Menu.Positioner>
                </Menu.Portal>
              </Menu.Root>

              <button
                type="button"
                onClick={() => setUrgent((u) => !u)}
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 h-8 text-xs font-medium transition-[transform,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97] ${
                  urgent
                    ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                    : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                }`}
              >
                <BellRing className="h-3.5 w-3.5" />
                {urgent ? 'Urgent Buzz ON' : 'Buzz'}
              </button>

              <span className="text-xs text-muted-foreground hidden md:inline">
                Press Enter to send
              </span>
            </div>

            <Button type="submit" size="sm">
              <Send className="h-3.5 w-3.5" />
              Send
            </Button>
          </div>
        </div>
      </form>

      {/* CREATE GROUP MODAL */}
      <Dialog open={createGroupOpen && !isGuest} onOpenChange={setCreateGroupOpen}>
        <DialogContent
          title="New Group Chat"
          description="Create a team group conversation synced with Contacts."
          className="max-w-lg p-0 overflow-hidden max-h-[82vh] flex flex-col"
        >
          <form onSubmit={handleCreateGroupSubmit} className="flex flex-col min-h-0 flex-1 overflow-hidden">
            <div className="p-5 space-y-3.5 flex-1 min-h-0 overflow-y-auto">
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-1.5">
                  Group Name
                </label>
                <input
                  type="text"
                  required
                  value={groupName}
                  onChange={(e) => setGroupName(e.target.value)}
                  placeholder="e.g. q4-launch or design-reviews"
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-1.5">
                  Description (Optional)
                </label>
                <input
                  type="text"
                  value={groupDesc}
                  onChange={(e) => setGroupDesc(e.target.value)}
                  placeholder="Purpose of this group..."
                  className="w-full h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-1.5">
                  Visibility
                </label>
                <div className="grid grid-cols-3 gap-2">
                  {(
                    [
                      { id: 'public', label: 'Public', Icon: Globe },
                      { id: 'private', label: 'Private', Icon: Lock },
                      { id: 'org', label: 'Team-Synced', Icon: Building2 },
                    ] as const
                  ).map(({ id, label, Icon }) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setGroupVisibility(id)}
                      className={`flex items-center justify-center gap-1.5 rounded-md border h-9 text-xs font-medium transition-colors cursor-pointer ${
                        groupVisibility === id
                          ? 'border-primary bg-primary/10 text-primary'
                          : 'border-border text-muted-foreground hover:bg-accent'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="text-xs font-semibold uppercase tracking-wider text-muted-foreground tabular-nums">
                    Add Members ({selectedGroupMemberIds.length} selected)
                  </label>
                </div>

                {selectedGroupMemberIds.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 mb-2">
                    {selectedGroupMemberIds.map((uid) => {
                      const u = getUserById(uid);
                      return (
                        <button
                          key={uid}
                          type="button"
                          onClick={() => toggleGroupMember(uid)}
                          className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/60 pl-1.5 pr-2.5 py-0.5 text-xs font-medium text-foreground hover:bg-accent cursor-pointer"
                        >
                          <UserAvatar user={u} size="xs" />
                          <span>{u.name}</span>
                          <X className="h-3.5 w-3.5 text-muted-foreground" />
                        </button>
                      );
                    })}
                  </div>
                )}

                <div className="relative mb-2">
                  <Search className="h-4 w-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={groupMemberSearch}
                    onChange={(e) => setGroupMemberSearch(e.target.value)}
                    placeholder="Search Contacts by name, role, or department..."
                    className="w-full h-9 rounded-md border border-input bg-background pl-9 pr-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                  />
                </div>

                <div className="max-h-44 overflow-y-auto rounded-md border border-border divide-y divide-border">
                  {filteredGroupCandidates.map((u) => {
                    const selected = selectedGroupMemberIds.includes(u.id);
                    return (
                      <button
                        key={u.id}
                        type="button"
                        onClick={() => toggleGroupMember(u.id)}
                        className={`w-full flex items-center justify-between gap-2 px-3 py-2 text-left transition-colors cursor-pointer ${
                          selected ? 'bg-primary/8' : 'hover:bg-accent/60'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <UserAvatar user={u} size="sm" showPresence />
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-foreground truncate">{u.name}</p>
                            <p className="text-xs text-muted-foreground truncate">
                              {u.role} · {u.departmentName}
                            </p>
                          </div>
                        </div>
                        <span
                          className={`h-4 w-4 rounded border flex items-center justify-center shrink-0 ${
                            selected
                              ? 'bg-primary border-primary text-primary-foreground'
                              : 'border-input'
                          }`}
                        >
                          {selected && <Check className="h-3 w-3" />}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            <div className="px-5 py-3 bg-muted/40 border-t border-border flex items-center justify-end gap-2 shrink-0">
              <Button variant="ghost" size="sm" onClick={() => setCreateGroupOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={!groupName.trim()}>
                Create Group
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* START NEW DM MODAL */}
      <Dialog open={startDmOpen} onOpenChange={setStartDmOpen}>
        <DialogContent
          title="New Direct Message"
          description="Select a colleague from Contacts to open a 1:1 conversation."
          className="max-w-md p-0 overflow-hidden max-h-[80vh] flex flex-col"
        >
          <div className="p-5 space-y-3 flex-1 min-h-0 overflow-y-auto">
            <div className="relative">
              <Search className="h-4 w-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                autoFocus
                value={dmSearch}
                onChange={(e) => setDmSearch(e.target.value)}
                placeholder="Search colleagues..."
                className="w-full h-9 rounded-md border border-input bg-background pl-9 pr-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
              />
            </div>

            <div className="max-h-64 overflow-y-auto rounded-md border border-border divide-y divide-border">
              {filteredDmCandidates.map((u) => (
                <button
                  key={u.id}
                  type="button"
                  onClick={() => openDmWithUser(u.id)}
                  className="w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left hover:bg-accent/70 transition-colors cursor-pointer"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <UserAvatar user={u} size="sm" showPresence />
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-foreground truncate">{u.name}</p>
                      <p className="text-xs text-muted-foreground truncate">
                        {u.role} · {u.departmentName}
                      </p>
                    </div>
                  </div>
                  <span className="text-xs font-medium text-primary shrink-0">Message →</span>
                </button>
              ))}
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* ADD MEMBERS TO ACTIVE GROUP MODAL */}
      <Dialog open={addMembersOpen && !isGuest} onOpenChange={setAddMembersOpen}>
        <DialogContent
          title={`Add Members to ${channel.name}`}
          description="Invite additional colleagues from Contacts into this group."
          className="max-w-md p-0 overflow-hidden max-h-[80vh] flex flex-col"
        >
          <div className="p-5 space-y-3 flex-1 min-h-0 overflow-y-auto">
            <div className="relative">
              <Search className="h-4 w-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={addMemberSearch}
                onChange={(e) => setAddMemberSearch(e.target.value)}
                placeholder="Search Contacts..."
                className="w-full h-9 rounded-md border border-input bg-background pl-9 pr-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
              />
            </div>

            {addableMembers.length === 0 ? (
              <p className="py-6 text-center text-sm text-muted-foreground">
                Everyone in Contacts is already in {channel.name}.
              </p>
            ) : (
              <div className="max-h-56 overflow-y-auto rounded-md border border-border divide-y divide-border">
                {addableMembers.map((u) => {
                  const selected = selectedAddMemberIds.includes(u.id);
                  return (
                    <button
                      key={u.id}
                      type="button"
                      onClick={() => toggleAddMember(u.id)}
                      className={`w-full flex items-center justify-between gap-2 px-3 py-2 text-left transition-colors cursor-pointer ${
                        selected ? 'bg-primary/8' : 'hover:bg-accent/60'
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <UserAvatar user={u} size="sm" showPresence />
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-foreground truncate">{u.name}</p>
                          <p className="text-xs text-muted-foreground truncate">{u.role}</p>
                        </div>
                      </div>
                      <span
                        className={`h-4 w-4 rounded border flex items-center justify-center shrink-0 ${
                          selected ? 'bg-primary border-primary text-primary-foreground' : 'border-input'
                        }`}
                      >
                        {selected && <Check className="h-3 w-3" />}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="px-5 py-3 bg-muted/40 border-t border-border flex items-center justify-end gap-2 shrink-0">
            <Button variant="ghost" size="sm" onClick={() => setAddMembersOpen(false)}>
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={selectedAddMemberIds.length === 0}
              onClick={() => addMembersToChannel(channel.id, selectedAddMemberIds)}
              className="tabular-nums"
            >
              Add Selected ({selectedAddMemberIds.length})
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
};
