import { FolderTree, MessagesSquare, UserCog, UsersRound, type LucideIcon } from 'lucide-react';

const SECTIONS: Record<'users' | 'departments' | 'groups' | 'chats', { title: string; Icon: LucideIcon }> = {
  users: { title: 'Users', Icon: UserCog },
  departments: { title: 'Departments', Icon: FolderTree },
  groups: { title: 'User Groups', Icon: UsersRound },
  chats: { title: 'Chats', Icon: MessagesSquare },
};

/** The title in the Admin header for the people sections. */
export function AdminSectionHeader({ tab }: { tab: keyof typeof SECTIONS }) {
  const { title, Icon } = SECTIONS[tab];
  return (
    <div className="flex items-center gap-2.5 min-w-0">
      <Icon className="h-5 w-5 text-primary shrink-0" />
      <h1 className="text-lg font-semibold tracking-[-0.02em] text-foreground truncate">{title}</h1>
    </div>
  );
}
