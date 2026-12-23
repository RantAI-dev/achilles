import type { CSSProperties, ReactNode } from 'react';
import type { Link } from '../deck';
import { safeHref } from './links';

/** Set on a stage whose links work; `onPage` opens another slide. */
export type LiveLinks = { onPage?: (id: string) => void } | null;

/** The attributes of an `a` for this link, or `null` where it stays plain text. */
export function anchorProps(link: Link | null, live: LiveLinks) {
  if (!link || !live) return null;
  if ('href' in link) {
    const href = safeHref(link.href);
    return href ? { href, target: '_blank', rel: 'noopener noreferrer' } : null;
  }
  const { onPage } = live;
  if (!onPage) return null;
  return {
    href: '#',
    onClick: (event: { preventDefault: () => void }) => {
      event.preventDefault();
      onPage(link.page);
    },
  };
}

export function Linked({ link, live, style, children }: { link: Link | null; live: LiveLinks; style: CSSProperties; children: ReactNode }) {
  const anchor = anchorProps(link, live);
  if (!anchor) return <span style={style}>{children}</span>;
  return (
    <a {...anchor} style={{ ...style, pointerEvents: 'auto' }}>
      {children}
    </a>
  );
}
