import { beforeEach, describe, expect, it } from 'bun:test';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Conversation } from '../../../api/clients/chat';
import { TooltipProvider } from '../../../components/ui/tooltip';
import { ChatFolderDialog } from '../ChatFolderDialog';
import { readFolders, removeFolder, saveFolder } from '../state/chatFolders';

const launch = { id: 'f-1', name: 'Launch', conversationIds: ['c-1', 'c-2'] };
const sales = { id: 'f-2', name: 'Sales', conversationIds: ['c-3'] };

describe('chat folders', () => {
  beforeEach(() => window.localStorage.clear());

  it('keeps folders per user, in the order they were made', () => {
    saveFolder('u-1', launch);
    saveFolder('u-1', sales);
    expect(readFolders('u-1')).toEqual([launch, sales]);
    expect(readFolders('u-2')).toEqual([]);
  });

  it('edits a folder in place', () => {
    saveFolder('u-1', launch);
    saveFolder('u-1', sales);
    saveFolder('u-1', { ...launch, name: 'Q4 launch' });
    expect(readFolders('u-1').map((f) => f.name)).toEqual(['Q4 launch', 'Sales']);
  });

  it('puts a removed folder back where it was', () => {
    saveFolder('u-1', launch);
    saveFolder('u-1', sales);
    const at = removeFolder('u-1', 'f-1');
    expect(readFolders('u-1')).toEqual([sales]);
    saveFolder('u-1', launch, at);
    expect(readFolders('u-1')).toEqual([launch, sales]);
  });

  it('ignores saved data it cannot read', () => {
    window.localStorage.setItem('achilles.chat.folders.v1.u-1', '[{"id":1},null]');
    expect(readFolders('u-1')).toEqual([]);
    window.localStorage.setItem('achilles.chat.folders.v1.u-1', '{oops');
    expect(readFolders('u-1')).toEqual([]);
  });

  it('makes a folder from the dialog once it has a name and a conversation', async () => {
    const user = userEvent.setup();
    const conversations = ['General', 'Design'].map(
      (name, i) => ({ id: `c-${i}`, kind: 'channel', name, peer: null }) as Conversation
    );
    const saved: string[] = [];
    render(
      <TooltipProvider>
        <ChatFolderDialog
          open
          folder={null}
          userId="u-1"
          conversations={conversations}
          usersById={new Map()}
          onSaved={(id) => saved.push(id)}
          onOpenChange={() => {}}
        />
      </TooltipProvider>
    );
    const create = screen.getByRole('button', { name: 'Create folder' }) as HTMLButtonElement;
    await user.type(screen.getByLabelText('Name'), 'Launch');
    expect(create.disabled).toBe(true);
    await user.click(screen.getByRole('checkbox', { name: /Design/ }));
    await user.click(create);
    expect(readFolders('u-1')).toEqual([{ id: saved[0], name: 'Launch', conversationIds: ['c-1'] }]);
  });

  it('drops a conversation the user has left when the folder is saved', async () => {
    const user = userEvent.setup();
    const conversations = [{ id: 'c-1', kind: 'channel', name: 'General', peer: null } as Conversation];
    render(
      <TooltipProvider>
        <ChatFolderDialog
          open
          folder={launch}
          userId="u-1"
          conversations={conversations}
          usersById={new Map()}
          onSaved={() => {}}
          onOpenChange={() => {}}
        />
      </TooltipProvider>
    );
    expect(screen.getByText(/1 selected/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(readFolders('u-1')).toEqual([{ ...launch, conversationIds: ['c-1'] }]);
  });
});
