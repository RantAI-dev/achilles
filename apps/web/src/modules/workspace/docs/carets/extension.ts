import { Extension } from '@tiptap/core';
import type { DocSession } from '../../../../lib/docSync/types';
import { browserEnv, type CaretEnv } from './env';
import { caretPlugin } from './plugin';

export const caretsExtension = (session: DocSession, env: CaretEnv = browserEnv) =>
  Extension.create({
    name: 'docCarets',
    addProseMirrorPlugins: () => [caretPlugin(session, env)],
  });
