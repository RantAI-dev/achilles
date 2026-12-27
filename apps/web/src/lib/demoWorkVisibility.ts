/**
 * Live ACL visibility hook for local-state demo Work items (`AchillesContext.tasks`) so
 * notifications emitted by Door 1 (`demoWorkNotify.ts`) are restricted when a recipient loses
 * access to the target item, matching the server's `item_read` rule.
 */
export type DemoWorkVisibilityChecker = (itemId: string, userId: string) => boolean;

let checker: DemoWorkVisibilityChecker | null = null;

export function setDemoWorkVisibilityChecker(next: DemoWorkVisibilityChecker | null): void {
  checker = next;
}

/** Returns null when no local-state demo Work provider is mounted. */
export function checkLocalDemoWorkVisibility(itemId: string, userId: string): boolean | null {
  return checker ? checker(itemId, userId) : null;
}
