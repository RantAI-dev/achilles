import React, { useMemo, useState } from 'react';
import NumberFlow from '@number-flow/react';
import {
  CheckCircle2,
  Cpu,
  Eye,
  FileSearch,
  KeyRound,
  Lock,
  Search,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import { useAchilles } from '../../store/AchillesContext';
import { Select } from '../../components/ui/select';
import { Switch } from '../../components/ui/switch';
import type { AiProviderMode } from '../../types/achilles';

const AUDIT_CATEGORY_OPTIONS = [
  { value: 'ALL', label: 'All Events' },
  { value: 'AI_RAG', label: 'AI Copilot' },
  { value: 'DLP', label: 'DLP' },
  { value: 'APPROVAL', label: 'Approvals' },
  { value: 'PERMISSION', label: 'Permissions' },
  { value: 'AUTH', label: 'Sign-In' },
];

export const AdminModule: React.FC = () => {
  const {
    currentUser,
    adminTab,
    watermarkEnabled,
    setWatermarkEnabled,
    dlpBlockDownload,
    setDlpBlockDownload,
    dlpBlockCopy,
    setDlpBlockCopy,
    aiProvider,
    setAiProvider,
    aiExcludedFolders,
    toggleAiExcludedFolder,
    auditLogs,
    getUserById,
  } = useAchilles();

  const [auditQuery, setAuditQuery] = useState('');
  const [auditCategory, setAuditCategory] = useState<string>('ALL');

  const filteredLogs = useMemo(() => {
    const q = auditQuery.trim().toLowerCase();
    return auditLogs.filter((log) => {
      if (auditCategory !== 'ALL' && log.category !== auditCategory) return false;
      if (!q) return true;
      return (
        log.action.toLowerCase().includes(q) ||
        log.target.toLowerCase().includes(q) ||
        log.detail.toLowerCase().includes(q)
      );
    });
  }, [auditLogs, auditQuery, auditCategory]);

  const excludedCount = aiExcludedFolders.filter((f) => f.excluded).length;

  return (
    <div className="h-full flex flex-col bg-muted/25 overflow-hidden">
      {/* Flush h-14 Header */}
      <header className="h-14 px-6 border-b border-border bg-card flex items-center justify-between gap-3 shrink-0">
        {adminTab === 'dlp' && (
          <>
            <div className="flex items-center gap-2.5 min-w-0">
              <ShieldAlert className="h-5 w-5 text-primary shrink-0" />
              <div className="min-w-0">
                <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
                  Security &amp; Data Loss Prevention
                </h1>
              </div>
            </div>
            <span className="rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300 tabular-nums shrink-0">
              SOC 2 / ISO 27001 Ready
            </span>
          </>
        )}

        {adminTab === 'sso' && (
          <div className="flex items-center gap-2.5 min-w-0">
            <KeyRound className="h-5 w-5 text-primary shrink-0" />
            <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
              Identity, SSO &amp; Directory Sync
            </h1>
          </div>
        )}

        {adminTab === 'ai_gov' && (
          <div className="flex items-center gap-2.5 min-w-0">
            <Cpu className="h-5 w-5 text-primary shrink-0" />
            <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
              AI Governance &amp; Model Routing
            </h1>
          </div>
        )}

        {adminTab === 'audit' && (
          <>
            <div className="flex items-center gap-2.5 min-w-0">
              <FileSearch className="h-5 w-5 text-primary shrink-0" />
              <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">
                Security Audit Logs
              </h1>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <div className="flex items-center gap-2 rounded-md border border-input bg-background px-3 h-9">
                <Search className="h-4 w-4 text-muted-foreground shrink-0" />
                <input
                  type="text"
                  value={auditQuery}
                  onChange={(e) => setAuditQuery(e.target.value)}
                  placeholder="Filter actions, targets..."
                  className="bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none w-44 sm:w-52"
                />
              </div>
              <Select
                value={auditCategory}
                onValueChange={setAuditCategory}
                options={AUDIT_CATEGORY_OPTIONS}
                aria-label="Filter audit log category"
                className="w-36"
              />
            </div>
          </>
        )}
      </header>

      <div className="flex-1 overflow-y-auto p-6 pb-24">
        <div className="max-w-5xl mx-auto space-y-5">
          {/* SECURITY & DLP */}
          {adminTab === 'dlp' && (
            <>
              <p className="text-xs text-muted-foreground">
                Encrypted in transit &amp; at rest · Workspace access controls · Non-removable UI watermark
              </p>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* Interactive Dynamic Watermark Preview Card */}
                <div
                  className={`rounded-lg border bg-card p-5 shadow-2xs space-y-3 transition-colors duration-150 ${
                    watermarkEnabled ? 'border-primary/50' : 'border-border'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <div className="h-9 w-9 rounded-md border border-primary/20 bg-primary/10 text-primary flex items-center justify-center shrink-0">
                        <Eye className="h-4 w-4" />
                      </div>
                      <div>
                        <h2 className="text-sm font-semibold text-foreground">
                          Dynamic User Watermark Overlay
                        </h2>
                        <p className="text-xs text-muted-foreground">
                          Live preview across Docs, Sheets, Slides &amp; Meetings
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-xs font-mono font-medium text-muted-foreground">
                        {watermarkEnabled ? 'Active' : 'Off'}
                      </span>
                      <Switch
                        checked={watermarkEnabled}
                        onCheckedChange={setWatermarkEnabled}
                        aria-label="Toggle Dynamic User Watermark Overlay"
                      />
                    </div>
                  </div>
                  <p className="text-sm text-muted-foreground leading-relaxed">
                    Toggle this switch to render a real-time, non-removable diagonal identity watermark (
                    <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
                      {currentUser.name} · {currentUser.email}
                    </code>
                    ) across the entire application viewport.
                  </p>
                </div>

                {/* Additional DLP Policies */}
                <div className="rounded-lg border border-border bg-card p-5 shadow-2xs space-y-4">
                  <h2 className="text-sm font-semibold text-foreground">Sensitive Asset Controls</h2>
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="text-sm font-medium text-foreground">Block External Guest Downloads</p>
                      <p className="text-xs text-muted-foreground">
                        Enforce viewer-only links on Finance and Legal drives
                      </p>
                    </div>
                    <Switch
                      checked={dlpBlockDownload}
                      onCheckedChange={setDlpBlockDownload}
                      aria-label="Block External Guest Downloads"
                    />
                  </div>
                  <div className="flex items-center justify-between gap-3 pt-3.5 border-t border-border">
                    <div>
                      <p className="text-sm font-medium text-foreground">Restrict Clipboard Copy/Print</p>
                      <p className="text-xs text-muted-foreground">
                        Applied to Confidential &amp; AI-Excluded documents
                      </p>
                    </div>
                    <Switch
                      checked={dlpBlockCopy}
                      onCheckedChange={setDlpBlockCopy}
                      aria-label="Restrict Clipboard Copy or Print"
                    />
                  </div>
                </div>
              </div>
            </>
          )}

          {/* SSO & SCIM */}
          {adminTab === 'sso' && (
            <div className="space-y-4">
              <p className="text-xs text-muted-foreground">
                Single Sign-On, automated team directory sync, and multi-factor authentication policies
              </p>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                {[
                  { name: 'Okta Enterprise (SAML 2.0)', status: 'Connected', detail: '36 active identities · MFA enforced' },
                  { name: 'SCIM 2.0 Org Chart Sync', status: 'Healthy', detail: 'Last sync 4 mins ago · 7 departments' },
                  { name: 'Passkey / WebAuthn + TOTP', status: 'Required', detail: 'Zero password-only admin logins' },
                ].map((card) => (
                  <div
                    key={card.name}
                    className="rounded-lg border border-border bg-card p-4 space-y-2 shadow-2xs"
                  >
                    <div className="flex items-center justify-between">
                      <CheckCircle2 className="h-4 w-4 text-emerald-500" />
                      <span className="rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                        {card.status}
                      </span>
                    </div>
                    <p className="text-sm font-semibold text-foreground">{card.name}</p>
                    <p className="text-xs text-muted-foreground tabular-nums">{card.detail}</p>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* AI GOVERNANCE */}
          {adminTab === 'ai_gov' && (
            <div className="space-y-5">
              <p className="text-xs text-muted-foreground">
                Zero training on customer data · Per-workspace provider switching · Confidential folder exclusions
              </p>

              {/* LLM Provider Switcher */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
                {(
                  [
                    {
                      id: 'managed_cloud',
                      title: 'Achilles Managed Cloud',
                      desc: 'Turnkey zero-retention enterprise AI routing with automatic failover.',
                      badge: 'Default',
                    },
                    {
                      id: 'byok',
                      title: 'BYOK (Bring Your Own Key)',
                      desc: 'Use your own OpenAI, Anthropic, or Gemini enterprise API keys.',
                      badge: 'Enterprise',
                    },
                    {
                      id: 'private_llm',
                      title: 'Private AI (Ollama / vLLM)',
                      desc: '100% private VPC / on-premise OpenAI-compatible inference.',
                      badge: 'Self-Host',
                    },
                  ] as { id: AiProviderMode; title: string; desc: string; badge: string }[]
                ).map((opt) => {
                  const active = aiProvider === opt.id;
                  return (
                    <button
                      key={opt.id}
                      onClick={() => setAiProvider(opt.id)}
                      className={`text-left rounded-lg border p-4 transition-[transform,background-color,border-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] active:scale-[0.985] cursor-pointer ${
                        active
                          ? 'border-primary/45 bg-primary/[0.06]'
                          : 'border-border bg-card hover:border-primary/30'
                      }`}
                    >
                      <div className="flex items-center justify-between mb-2">
                        <Sparkles
                          className={`h-4 w-4 ${
                            active ? 'text-primary' : 'text-muted-foreground'
                          }`}
                        />
                        <span
                          className={`rounded-md border px-2 py-0.5 text-xs font-mono font-medium ${
                            active
                              ? 'border-primary/30 bg-primary/10 text-primary'
                              : 'border-border bg-muted/50 text-muted-foreground'
                          }`}
                        >
                          {opt.badge}
                        </span>
                      </div>
                      <p className="text-sm font-semibold text-foreground">{opt.title}</p>
                      <p className="mt-1 text-xs text-muted-foreground leading-relaxed">{opt.desc}</p>
                    </button>
                  );
                })}
              </div>

              {/* AI-Excluded Folder Controls */}
              <div className="rounded-lg border border-border bg-card overflow-hidden shadow-2xs">
                <div className="px-4 py-3 border-b border-border flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Lock className="h-4 w-4 text-amber-500" />
                    <h2 className="text-sm font-semibold text-foreground">
                      AI-Excluded / Confidential Folders
                    </h2>
                  </div>
                  <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/50 px-2.5 py-0.5 text-xs font-mono tabular-nums text-muted-foreground">
                    <NumberFlow value={excludedCount} />
                    <span>excluded</span>
                  </span>
                </div>
                <div className="divide-y divide-border">
                  {aiExcludedFolders.map((folder) => (
                    <div key={folder.id} className="px-4 py-3.5 flex items-center justify-between gap-3">
                      <div>
                        <p className="text-sm font-medium text-foreground">{folder.name}</p>
                        <p className="text-xs text-muted-foreground tabular-nums mt-0.5">
                          {folder.department} · {folder.itemCount} documents
                        </p>
                      </div>
                      <div className="flex items-center gap-3 shrink-0">
                        <span
                          className={`rounded-md border px-2 py-0.5 text-xs font-medium ${
                            folder.excluded
                              ? 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                              : 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                          }`}
                        >
                          {folder.excluded ? 'AI-Excluded (Blocked)' : 'Indexed (ACL-Filtered)'}
                        </span>
                        <Switch
                          checked={folder.excluded}
                          onCheckedChange={() => toggleAiExcludedFolder(folder.id)}
                          aria-label={`Exclude ${folder.name} from AI indexing`}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* AUDIT LOGS */}
          {adminTab === 'audit' && (
            <div className="space-y-4">
              <p className="text-xs text-muted-foreground">
                Includes Copilot queries, permission checks, and DLP enforcement events
              </p>

              <div className="rounded-lg border border-border bg-card overflow-x-auto shadow-2xs">
                <table className="w-full text-left text-sm min-w-[740px]">
                  <thead>
                    <tr className="border-b border-border bg-muted/40 text-xs font-medium text-muted-foreground">
                      <th className="py-3 px-4">Time</th>
                      <th className="py-3 px-3">Category</th>
                      <th className="py-3 px-3">Actor</th>
                      <th className="py-3 px-3">Action &amp; Detail</th>
                      <th className="py-3 px-4">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {filteredLogs.map((log) => (
                      <tr key={log.id} className="hover:bg-muted/30 transition-colors duration-150">
                        <td className="py-3 px-4 font-mono text-xs tabular-nums text-muted-foreground whitespace-nowrap">
                          {log.timestamp}
                        </td>
                        <td className="py-3 px-3">
                          <span
                            className={`rounded-md border px-2 py-0.5 text-xs font-mono font-medium ${
                              log.category === 'AI_RAG'
                                ? 'border-primary/25 bg-primary/10 text-primary'
                                : log.category === 'DLP'
                                  ? 'border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                                  : 'border-border bg-muted/60 text-muted-foreground'
                            }`}
                          >
                            {log.category}
                          </span>
                        </td>
                        <td className="py-3 px-3 text-sm font-medium text-foreground whitespace-nowrap">
                          {getUserById(log.actorId).name}
                        </td>
                        <td className="py-3 px-3">
                          <p className="font-mono text-xs font-semibold text-foreground">
                            {log.action} ·{' '}
                            <span className="font-sans font-normal text-sm text-muted-foreground">{log.target}</span>
                          </p>
                          <p className="text-xs text-muted-foreground mt-0.5">{log.detail}</p>
                        </td>
                        <td className="py-3 px-4">
                          <span
                            className={`rounded-md border px-2 py-0.5 text-xs font-medium ${
                              log.status === 'BLOCKED'
                                ? 'border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                                : 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                            }`}
                          >
                            {log.status}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
