// W2-12 acceptance: @UserGroup mentions in the composer picker, the message chip, and the sender
// hint after a send. Pure helpers are checked directly; the chip and picker row render to the DOM.
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import { MessageText } from '../MessageText';
import { MentionPicker, filterMentionItems } from '../MentionPicker';
import { groupMentionHintLines, pruneGroupMentions, type MentionGroup } from '../mentionGroups';
import { mentionRanges } from '../state/mentions';

const ENGINEERS: MentionGroup = {
  groupId: '0193b2c4-0000-7000-8000-00000000e001',
  handle: 'engineer',
  memberCount: 3,
};
const DESIGN: MentionGroup = {
  groupId: '0193b2c4-0000-7000-8000-00000000e002',
  handle: 'design',
  memberCount: 1,
};
const ANN = { userId: '0193b2c4-0000-7000-8000-0000000000a1', displayName: 'Ann', isExternal: false };

afterEach(() => cleanup());

describe('W2-12: pruneGroupMentions', () => {
  it('keeps a picked group only while its @name is still in the text, once each', () => {
    const picked = [
      { groupId: ENGINEERS.groupId, handle: 'engineer' },
      { groupId: DESIGN.groupId, handle: 'design' },
      { groupId: ENGINEERS.groupId, handle: 'engineer' },
    ];
    expect(pruneGroupMentions('ping @engineer', picked)).toEqual([ENGINEERS.groupId]);
    expect(pruneGroupMentions('no mention', picked)).toEqual([]);
  });

  it('does not match a name inside a longer word', () => {
    expect(pruneGroupMentions('@engineers', [{ groupId: ENGINEERS.groupId, handle: 'engineer' }])).toEqual([]);
  });

  it('keeps the word boundary when a character before the mention changes length on lowercasing', () => {
    // "İ".toLowerCase() is two code units; a folded copy would shift every later index by one.
    expect(pruneGroupMentions('İ @engineers', [{ groupId: ENGINEERS.groupId, handle: 'engineer' }])).toEqual([]);
    expect(pruneGroupMentions('İ @Engineer', [{ groupId: ENGINEERS.groupId, handle: 'engineer' }])).toEqual([ENGINEERS.groupId]);
  });
});

describe('W2-12: groupMentionHintLines', () => {
  const name = (id: string) => (id === ENGINEERS.groupId ? 'engineer' : null);

  it('says how many members of the group were not notified', () => {
    expect(
      groupMentionHintLines([{ groupId: ENGINEERS.groupId, notInConversation: 2 }], name)
    ).toEqual(['2 members of @engineer are not in this chat and were not notified.']);
  });

  it('uses the singular for one member and falls back when the name is unknown', () => {
    expect(
      groupMentionHintLines([{ groupId: DESIGN.groupId, notInConversation: 1 }], name)
    ).toEqual(['1 member of @group is not in this chat and was not notified.']);
  });
});

describe('W2-12: picker lists groups after members', () => {
  it('appends matching groups with their member count, and filters them by the query', () => {
    const all = filterMentionItems([ANN], '', true, [ENGINEERS, DESIGN]);
    expect(all.map((item) => item.kind)).toEqual(['all', 'user', 'group', 'group']);
    expect(all[2]).toMatchObject({ kind: 'group', groupId: ENGINEERS.groupId, memberCount: 3 });

    // Neither @all nor Ann matches "e", so only the groups whose names contain it remain.
    const byQuery = filterMentionItems([ANN], 'engin', true, [ENGINEERS, DESIGN]);
    expect(byQuery.map((item) => item.displayName)).toEqual(['engineer']);
  });

  it('renders a group row with its icon and member count', () => {
    render(
      <MentionPicker
        open
        query=""
        candidates={[ANN]}
        groups={[ENGINEERS]}
        canMentionAll={false}
        activeIndex={0}
        onSelect={() => {}}
      />
    );
    const row = screen.getByRole('option', { name: /engineer/ });
    expect(row.textContent).toContain('3 members');
    expect(row.querySelector('[data-mention-group-icon]')).not.toBeNull();
  });
});

describe('W2-12: group chip in the message bubble', () => {
  it('marks @GroupName as a group range and leaves it plain when the name is unknown', () => {
    const body = 'ping @engineer and @ghost';
    const ranges = mentionRanges(body, [], false, () => null, [
      { groupId: ENGINEERS.groupId, handle: 'engineer' },
    ]);
    expect(ranges).toEqual([
      { start: 5, end: 14, userId: null, groupId: ENGINEERS.groupId },
    ]);
  });

  it('renders the stored handle, not the display-name form, and matches by handle only', () => {
    const { container } = render(
      <MessageText
        body="ping @engineer, not @Engineer"
        mentionGroupIds={[ENGINEERS.groupId]}
        groupHandleOf={(id) => (id === ENGINEERS.groupId ? 'engineer' : null)}
        selfUserId={ANN.userId}
      />
    );
    const chips = container.querySelectorAll(`[data-mention="group:${ENGINEERS.groupId}"]`);
    expect(chips.length).toBe(2);
    expect(chips[0]?.textContent).toBe('@engineer');
    expect(chips[1]?.textContent).toBe('@engineer');
  });

  it('renders an old body with @Engineer as the stored-handle chip', () => {
    const { container } = render(
      <MessageText
        body="ping @Engineer on the old message"
        mentionGroupIds={[ENGINEERS.groupId]}
        groupHandleOf={(id) => (id === ENGINEERS.groupId ? 'engineer' : null)}
        selfUserId={ANN.userId}
      />
    );
    const chips = container.querySelectorAll(`[data-mention="group:${ENGINEERS.groupId}"]`);
    expect(chips.length).toBe(1);
    expect(chips[0]?.textContent).toBe('@engineer');
  });

  it('renders the chip with the group id and does not style a group as @all', () => {
    const { container } = render(
      <MessageText
        body="ping @engineer and @ghost"
        mentionGroupIds={[ENGINEERS.groupId]}
        groupHandleOf={(id) => (id === ENGINEERS.groupId ? 'engineer' : null)}
        selfUserId={ANN.userId}
      />
    );
    const chip = container.querySelector(`[data-mention="group:${ENGINEERS.groupId}"]`);
    expect(chip?.textContent).toBe('@engineer');
    expect(chip?.getAttribute('data-mention-group')).toBe('true');
    expect(chip?.getAttribute('data-mention-self')).toBe('false');
    expect(container.querySelectorAll('[data-mention-group]').length).toBe(1);
    expect(container.textContent).toContain('@ghost');
  });
});
