import React, { useState } from 'react';
import {
  Building2,
  Check,
  Copy,
  Globe,
  Lock,
  ShieldAlert,
  UserPlus,
} from 'lucide-react';
import { useAccess } from '../../api/AccessProvider';
import { useAchilles } from '../../store/AchillesContext';
import { canShareAsset } from '../../lib/permissions';
import { AssetIcon } from '../ui/AssetBadge';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../ui/dialog';
import { Select } from '../ui/select';
import { Switch } from '../ui/switch';

type GuestRole = 'Viewer' | 'Commenter' | 'Editor';

const GUEST_ROLE_OPTIONS: { value: GuestRole; label: string }[] = [
  { value: 'Viewer', label: 'Viewer' },
  { value: 'Commenter', label: 'Commenter' },
  { value: 'Editor', label: 'Editor' },
];

export const GuestShareModal: React.FC = () => {
  const {
    organization,
    currentUser,
    spaces,
    teams,
    shareModalAssetId,
    setShareModalAssetId,
    assets,
    updateAssetSharing,
    addGuestToAsset,
    showToast,
  } = useAchilles();
  const { canAccess } = useAccess();

  const [email, setEmail] = useState('');
  const [role, setRole] = useState<GuestRole>('Commenter');
  const [copied, setCopied] = useState(false);

  if (!canAccess('workspace')) return null;

  const asset = assets.find((a) => a.id === shareModalAssetId);
  const canShare = asset ? canShareAsset(currentUser, asset, spaces, teams) : false;

  const handleInvite = (e: React.FormEvent) => {
    e.preventDefault();
    if (!asset || !canShare) return;
    const cleaned = email.trim();
    if (!cleaned || !cleaned.includes('@')) return;
    const nameGuess = cleaned.split('@')[0].replace(/[._]/g, ' ');
    addGuestToAsset(asset.id, {
      email: cleaned,
      name: nameGuess.charAt(0).toUpperCase() + nameGuess.slice(1),
      role,
      external: !cleaned.toLowerCase().endsWith(`@${organization.domain.toLowerCase()}`),
    });
    setEmail('');
  };

  const handleCopyLink = () => {
    if (!asset || !canShare) return;
    navigator.clipboard
      ?.writeText(`${organization.webBaseUrl}/w/${asset.id}`)
      .catch(() => undefined);
    setCopied(true);
    showToast('Share link copied', `Scoped ${asset.linkAccess.toUpperCase()} link ready to paste.`, 'info');
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <Dialog
      open={Boolean(asset && canShare)}
      onOpenChange={(open) => {
        if (!open) setShareModalAssetId(null);
      }}
    >
      <DialogContent className="max-w-lg p-0 overflow-hidden" showCloseButton={false}>
        {asset && canShare && (
          <>
            <div className="px-5 py-4 border-b border-border flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-3 min-w-0">
                <AssetIcon type={asset.type} size="md" />
                <div className="min-w-0">
                  <DialogTitle className="truncate">
                    Share &ldquo;{asset.title}&rdquo;
                  </DialogTitle>
                  <DialogDescription>Guest Sharing &amp; Access Policy</DialogDescription>
                </div>
              </div>
              <DialogClose />
            </div>

            <div className="p-5 space-y-4">
              <form onSubmit={handleInvite} className="flex gap-2">
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="Add team member or external guest email..."
                  className="flex-1 h-9 rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                />
                <Select
                  value={role}
                  onValueChange={setRole}
                  options={GUEST_ROLE_OPTIONS}
                  aria-label="Guest permission role"
                  className="w-32"
                />
                <Button type="submit" size="md">
                  <UserPlus className="h-4 w-4" />
                  Invite
                </Button>
              </form>

              <div>
                <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2">
                  External Guests &amp; Direct Shares ({asset.guests.length})
                </p>
                {asset.guests.length === 0 ? (
                  <p className="rounded-md border border-border bg-muted/25 px-3.5 py-3 text-sm text-muted-foreground">
                    No external guests invited yet. Invite an email above to grant scoped access.
                  </p>
                ) : (
                  <div className="space-y-1.5 max-h-36 overflow-y-auto">
                    {asset.guests.map((g) => (
                      <div
                        key={g.email}
                        className="flex items-center justify-between rounded-md border border-border bg-muted/35 px-3 py-2"
                      >
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-medium text-foreground">{g.name}</span>
                            {g.external && (
                              <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300">
                                External Guest
                              </span>
                            )}
                          </div>
                          <p className="text-xs text-muted-foreground font-mono">{g.email}</p>
                        </div>
                        <span className="rounded-md border border-border bg-background px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
                          {g.role}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-border p-4 space-y-3">
                <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  General Link Access
                </p>
                <div className="grid grid-cols-3 gap-2">
                  {(
                    [
                      { id: 'private', label: 'Private', Icon: Lock },
                      { id: 'org', label: organization.name, Icon: Building2 },
                      { id: 'guest', label: 'External Link', Icon: Globe },
                    ] as const
                  ).map(({ id, label, Icon }) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => updateAssetSharing(asset.id, { linkAccess: id })}
                      className={`flex flex-col items-center gap-1.5 rounded-md border p-2.5 text-xs font-medium transition-[transform,background-color,border-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] cursor-pointer active:scale-[0.97] ${
                        asset.linkAccess === id
                          ? 'border-primary bg-primary/10 text-primary'
                          : 'border-border text-muted-foreground hover:bg-accent hover:text-foreground'
                      }`}
                    >
                      <Icon className="h-4 w-4" />
                      <span>{label}</span>
                    </button>
                  ))}
                </div>

                <div className="flex items-center justify-between pt-2.5 border-t border-border gap-3">
                  <div className="flex items-center gap-2.5">
                    <ShieldAlert className="h-4 w-4 text-amber-500 shrink-0" />
                    <div>
                      <p className="text-sm font-medium text-foreground">
                        Disable download, print &amp; copy for guests
                      </p>
                      <p className="text-xs text-muted-foreground">
                        Guests can only view this file in the browser
                      </p>
                    </div>
                  </div>
                  <Switch
                    checked={asset.disableDownload}
                    onCheckedChange={(checked) => updateAssetSharing(asset.id, { disableDownload: checked })}
                    aria-label="Disable download for guests"
                  />
                </div>
              </div>
            </div>

            <div className="px-5 py-3 bg-muted/40 border-t border-border flex items-center justify-between">
              <Button variant="outline" size="sm" onClick={handleCopyLink}>
                {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                {copied ? 'Copied Link' : 'Copy Scoped Link'}
              </Button>
              <Button variant="default" size="sm" onClick={() => setShareModalAssetId(null)}>
                Done
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
};
