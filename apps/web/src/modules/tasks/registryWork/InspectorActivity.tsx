import React from 'react';
import { MarkdownView } from '../../../components/markdown/MarkdownView';
import type { MarkdownMention } from '../../../components/markdown/types';
import { UserAvatar } from '../../../components/ui/UserAvatar';
import type { TaskComment, TaskItem, TaskProject, Team, UserProfile } from '../../../types/achilles';
import { Section } from '../taskDetailParts';
import { useDemoWorkImages } from './useDemoWorkImages';
import { WorkCommentComposer } from './WorkCommentComposer';

export interface InspectorActivityProps {
  item: TaskItem;
  currentUser: UserProfile;
  users: readonly UserProfile[];
  projects: readonly TaskProject[];
  teams: readonly Team[];
  getUser: (id: string) => UserProfile;
  readOnly: boolean;
  /** True on phone when the composer is docked at the bottom of PhoneTaskPage. */
  hideComposer?: boolean;
  /** Returns false when posting failed, keeping the typed text and mentions intact. */
  onComment: (content: string, mentionIds: string[]) => boolean;
}

export const InspectorActivity: React.FC<InspectorActivityProps> = ({
  item,
  currentUser,
  users,
  projects,
  teams,
  getUser,
  readOnly,
  hideComposer = false,
  onComment,
}) => {
  const commentCount = item.comments?.length ?? 0;
  const { images } = useDemoWorkImages();

  const mentionsFor = (entry: TaskComment): MarkdownMention[] =>
    (entry.mentionIds ?? [])
      .map((id) => {
        const person = users.find((u) => u.id === id);
        return person ? { id: person.id, name: person.name } : null;
      })
      .filter((m): m is MarkdownMention => m !== null);

  return (
    <>
      <Section title="History" aside={`${item.activityLog?.length ?? 0} entries`}>
        {(item.activityLog?.length ?? 0) === 0 ? (
          <p className="text-xs text-fg-3">No history yet.</p>
        ) : (
          <ol className="space-y-2.5">
            {(item.activityLog ?? []).map((entry) => {
              const actor = getUser(entry.actorId);
              return (
                <li key={entry.id} className="flex items-start gap-2 text-[13px] text-fg-2">
                  <UserAvatar user={actor} size="xs" className="mt-0.5" />
                  <span className="min-w-0 flex-1 wrap-anywhere">{entry.text}</span>
                  <span className="shrink-0 text-xs tabular-nums text-fg-3">{entry.timestamp}</span>
                </li>
              );
            })}
          </ol>
        )}
      </Section>

      <Section title="Comments" aside={commentCount ? `${commentCount} ${commentCount === 1 ? 'comment' : 'comments'}` : undefined}>
        {commentCount === 0 && hideComposer && (
          <p className="text-xs text-fg-3">No comments yet.</p>
        )}
        <ol className="space-y-3">
          {(item.comments ?? []).map((entry) => {
            const author = getUser(entry.authorId);
            return (
              <li key={entry.id} className="flex gap-2.5">
                <UserAvatar user={author} size="xs" className="mt-0.5" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline gap-2">
                    <span className="truncate text-[13px] font-medium text-foreground">{author.name}</span>
                    <span className="shrink-0 text-xs tabular-nums text-fg-3">{entry.timestamp}</span>
                  </div>
                  <MarkdownView
                    source={entry.content}
                    images={images}
                    mentions={mentionsFor(entry)}
                    className="mt-0.5 text-fg-2"
                  />
                </div>
              </li>
            );
          })}
        </ol>
        {!hideComposer && (
          <WorkCommentComposer
            item={item}
            currentUser={currentUser}
            users={users}
            projects={projects}
            teams={teams}
            readOnly={readOnly}
            onComment={onComment}
          />
        )}
      </Section>
    </>
  );
};
