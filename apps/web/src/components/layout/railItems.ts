import {
  Bot,
  Calendar,
  CheckCircle2,
  CheckSquare,
  Folder,
  Home,
  Mail,
  MessageSquare,
  Shield,
  Users,
  Video,
} from 'lucide-react';
import type React from 'react';
import type { ModuleId } from '../../types/achilles';

export interface RailItem {
  id: ModuleId;
  label: string;
  Icon: React.FC<{ className?: string }>;
}

/** Every rail entry in its default order. Home stays first and Admin last; the rest are the user's apps. */
export const RAIL_ITEMS: Record<ModuleId, RailItem> = {
  home: { id: 'home', label: 'Home', Icon: Home },
  agents: { id: 'agents', label: 'Agents', Icon: Bot },
  chat: { id: 'chat', label: 'Chat', Icon: MessageSquare },
  mail: { id: 'mail', label: 'Mail', Icon: Mail },
  calendar: { id: 'calendar', label: 'Calendar', Icon: Calendar },
  meetings: { id: 'meetings', label: 'Meetings', Icon: Video },
  workspace: { id: 'workspace', label: 'Workspace', Icon: Folder },
  tasks: { id: 'tasks', label: 'Tasks', Icon: CheckSquare },
  approvals: { id: 'approvals', label: 'Approvals', Icon: CheckCircle2 },
  contacts: { id: 'contacts', label: 'Contacts', Icon: Users },
  admin: { id: 'admin', label: 'Admin', Icon: Shield },
};

export const DEFAULT_RAIL_ORDER = Object.keys(RAIL_ITEMS) as ModuleId[];
