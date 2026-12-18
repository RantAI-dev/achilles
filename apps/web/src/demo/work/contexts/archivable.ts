import type { WorkState } from '../state';

function itemContributesToProduct(
  state: WorkState,
  itemId: string,
  productId: string
): boolean {
  const item = state.items.get(itemId);
  if (!item) return false;
  if (item.productIds.includes(productId)) return true;
  for (const featureId of item.featureIds) {
    if (state.features.get(featureId)?.productId === productId) return true;
  }
  if (item.projectId) {
    const links = state.projectLinks.get(item.projectId) ?? [];
    if (
      links.some(
        (link) =>
          link.productId === productId &&
          (link.mode === 'all' || link.itemIds.includes(item.id))
      )
    ) {
      return true;
    }
  }
  return false;
}

/** P01 preconditions: zero planned releases, active linked projects, and open attributed work. */
export function productCanArchive(state: WorkState, productId: string): boolean {
  for (const release of state.releases.values()) {
    if (release.productId === productId && release.status === 'planned') return false;
  }
  for (const project of state.projects.values()) {
    if (project.state !== 'active') continue;
    const links = state.projectLinks.get(project.id) ?? [];
    if (links.some((link) => link.productId === productId)) return false;
  }
  for (const item of state.items.values()) {
    if (item.category === 'done' || item.category === 'declined') continue;
    if (itemContributesToProduct(state, item.id, productId)) return false;
  }
  return true;
}
