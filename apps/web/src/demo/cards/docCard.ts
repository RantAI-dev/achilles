// The `docs.document` card a Doc created from a chat posts, as the server writes it
// (crates/achilles-server/src/docs/card.rs). The client opens the asset itself, so `act`
// changes nothing.
import type { CardView } from '../chatStore';
import { CARD_TITLE_MAX, type DemoCardHandler } from '../chatStoreCards';

export const DOC_CARD_TYPE = 'docs.document';

/** A card title holds 200 characters and an asset title 255. */
function cardTitle(title: string): string {
  const chars = [...title];
  return chars.length <= CARD_TITLE_MAX ? title : `${chars.slice(0, CARD_TITLE_MAX - 1).join('')}…`;
}

export function docCardView(assetId: string, title: string, creatorName: string): CardView {
  return {
    cardType: DOC_CARD_TYPE,
    title: cardTitle(title),
    text: `${creatorName} created a document. Members of this chat in the same organization can edit it.`,
    status: null,
    fields: [],
    actions: [
      // The schema types a card action's `value` as `Record<string, never> | null`; the server writes `{ assetId }`.
      { id: 'open', label: 'Open document', style: 'primary', value: { assetId } as unknown as Record<string, never>, isDisabled: false, allowedUserIds: null, selectedUserIds: [] },
    ],
  };
}

export function createDocCardHandler(): DemoCardHandler {
  return {
    cardType: DOC_CARD_TYPE,
    isClientCreatable: false,
    create: () => ({ ok: false, errors: [] }),
    act: () => ({ kind: 'unchanged' }),
  };
}
