import React, { useRef, useState } from 'react';
import { Menu } from '@base-ui/react/menu';
import { ChevronDown, Database, FileUp, Lock, Plus, Upload } from 'lucide-react';
import { Button, buttonVariants } from '../../../components/ui/button';
import { Tooltip } from '../../../components/ui/tooltip';
import { ASSET_META } from '../../../components/ui/AssetBadge';
import { useAccess } from '../../../api/AccessProvider';
import { cn } from '../../../lib/cn';
import type { WorkspaceAssetType } from '../../../types/achilles';
import { useOpensNewSheets } from '../docs/liveEditor';
import { creatableKinds } from '../createKinds';
import { OFFICE_IMPORT_KINDS, type OfficeImportKind } from '../imports/importKinds';
import { OfficeImportDialog } from '../imports/OfficeImportDialog';

interface DriveNewMenuProps {
  canEdit: boolean;
  onCreateAsset: (type: WorkspaceAssetType) => void;
  onOpenBaseTemplate: () => void;
  /** Whether uploading is offered here: creating allowed, and not a guest into My Drive. */
  canUpload?: boolean;
  onUploadFiles?: (files: FileList) => void;
  /** Where an import lands and how its result opens; left out, no import is offered. */
  importPlace?: { spaceId: string | null; onOpenAsset: (assetId: string) => void };
  importKinds?: readonly OfficeImportKind[];
}

/** The "New" menu of the Drive header, or a read-only stand-in where the space forbids creating. */
export const DriveNewMenu: React.FC<DriveNewMenuProps> = ({
  canEdit,
  onCreateAsset,
  onOpenBaseTemplate,
  canUpload = false,
  onUploadFiles,
  importPlace,
  importKinds = OFFICE_IMPORT_KINDS,
}) => {
  const { canAccess, route, canSignOut } = useAccess();
  const opensNewSheets = useOpensNewSheets();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  // The place is kept from the moment the dialog opens.
  const [importing, setImporting] = useState<{ kind: OfficeImportKind; spaceId: string | null } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const showUpload = canUpload && onUploadFiles !== undefined;
  const kinds = creatableKinds(canAccess);
  const showBase = canAccess('workspace.base');
  // An import is an upload. The demo builds none, so it shows the items disabled; a server without
  // the capability (hybrid too, which a signed-in session tells apart from the demo) shows none.
  const importReady = route('office.import') === 'api';
  const imports = showUpload && importPlace !== undefined && (importReady || !canSignOut)
    ? importKinds.filter((kind) => kind.opensIn !== 'sheet-editor' || opensNewSheets)
    : [];
  if (!canEdit) {
    return (
      <Tooltip content="Read-only Space — contact a Space Manager or Admin to create files here">
        <span>
          <Button type="button" variant="outline" size="md" disabled>
            <Lock className="h-3.5 w-3.5" />
            <span>Read-only</span>
          </Button>
        </span>
      </Tooltip>
    );
  }
  // Upload alone keeps the menu visible where no kind is creatable (a server door without hybrid).
  if (kinds.length === 0 && !showBase && !showUpload) return null;
  return (
    <>
      {showUpload && (
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          aria-label="Upload files"
          onChange={(event) => {
            const files = event.currentTarget.files;
            if (files && files.length > 0) onUploadFiles?.(files);
            event.currentTarget.value = '';
          }}
        />
      )}
    <Menu.Root>
      <Menu.Trigger
        ref={triggerRef}
        className={cn(
          buttonVariants({ variant: 'default', size: 'md' }),
          'shrink-0'
        )}
      >
        <Plus className="h-4 w-4" />
        <span>New</span>
        <ChevronDown className="h-3.5 w-3.5 opacity-80" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner sideOffset={6} align="end" className="z-50">
          <Menu.Popup className="w-56 rounded-lg border border-border bg-popover text-popover-foreground shadow-lg p-1 outline-none origin-[var(--transform-origin)] transition-[transform,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] data-[starting-style]:opacity-0 data-[starting-style]:scale-[0.96] data-[ending-style]:opacity-0 data-[ending-style]:scale-[0.96]">
            {showUpload && (
              <Menu.Item
                onClick={() => fileInputRef.current?.click()}
                className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
              >
                <Upload className="h-4 w-4 text-foreground/75" />
                <span>Upload files</span>
              </Menu.Item>
            )}
            {imports.map((kind) => (
              <Menu.Item
                key={kind.id}
                disabled={!importReady}
                onClick={() => {
                  // The dialog gives the focus back to what had it when it opened.
                  triggerRef.current?.focus();
                  setImporting({ kind, spaceId: importPlace!.spaceId });
                }}
                className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent data-[disabled]:cursor-default data-[disabled]:text-muted-foreground"
              >
                <FileUp className="h-4 w-4 shrink-0 text-foreground/75" />
                <span className="min-w-0">
                  <span className="block">{kind.menuLabel}</span>
                  {!importReady && (
                    <span className="block text-xs font-normal text-muted-foreground">Needs a server</span>
                  )}
                </span>
              </Menu.Item>
            ))}
            {showUpload && (kinds.length > 0 || showBase) && <div className="my-1 border-t border-border" />}
            {kinds.map(({ type, label }) => {
              const meta = ASSET_META[type];
              return (
                <Menu.Item
                  key={type}
                  onClick={() => onCreateAsset(type)}
                  className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
                >
                  <meta.Icon className={`h-4 w-4 ${meta.colorClass}`} />
                  <span>{label}</span>
                </Menu.Item>
              );
            })}
            {kinds.length > 0 && showBase && <div className="my-1 border-t border-border" />}
            {showBase && (
              <Menu.Item
                onClick={() => onOpenBaseTemplate()}
                className="flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-foreground cursor-pointer outline-none data-[highlighted]:bg-accent"
              >
                <Database className="h-4 w-4 text-foreground/75" />
                <span>Base</span>
              </Menu.Item>
            )}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
      {importPlace && (
        <OfficeImportDialog
          kind={importing?.kind ?? null}
          spaceId={importing?.spaceId ?? null}
          onClose={() => setImporting(null)}
          onOpenAsset={importPlace.onOpenAsset}
        />
      )}
    </>
  );
};
