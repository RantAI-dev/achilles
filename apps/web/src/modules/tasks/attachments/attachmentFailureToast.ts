import { toast } from 'sonner';

/**
 * Surfaces an upload or link failure even when the user stays on the list, naming both the work
 * item and the file with an action to open the work item and retry.
 */
export function showAttachmentFailureToast(options: {
  itemLabel: string;
  fileName: string;
  reason: string;
  onOpenWork: () => void;
}) {
  toast.error(`Couldn't attach ${options.fileName} to ${options.itemLabel}`, {
    description: options.reason,
    action: {
      label: 'Open work',
      onClick: options.onOpenWork,
    },
  });
}
