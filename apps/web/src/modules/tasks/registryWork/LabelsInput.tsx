import React, { useEffect, useRef, useState } from 'react';
import { propInputClass } from '../workDetail/detailStyles';

function parseUniqueLabels(raw: string): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    labels.push(trimmed);
  }
  return labels;
}

export const LabelsInput: React.FC<{
  labels: readonly string[] | undefined;
  readOnly: boolean;
  onCommit: (labels: string[]) => boolean;
}> = ({ labels, readOnly, onCommit }) => {
  const formatted = (labels ?? []).join(', ');
  const labelsKey = (labels ?? []).join('\u0000');
  const [text, setText] = useState(formatted);
  const dirtyRef = useRef(false);
  const latestRef = useRef({ text, labelsKey, readOnly, onCommit });
  latestRef.current = { text, labelsKey, readOnly, onCommit };

  useEffect(() => {
    if (!dirtyRef.current) setText(formatted);
  }, [formatted]);

  useEffect(() => {
    return () => {
      if (!dirtyRef.current) return;
      const latest = latestRef.current;
      if (latest.readOnly) return;
      const parsed = parseUniqueLabels(latest.text);
      if (parsed.join('\u0000') !== latest.labelsKey) {
        latest.onCommit(parsed);
      }
    };
  }, []);

  const commit = (raw: string) => {
    dirtyRef.current = false;
    if (readOnly) {
      setText(formatted);
      return;
    }
    const parsed = parseUniqueLabels(raw);
    setText(parsed.join(', '));
    if (parsed.join('\u0000') !== labelsKey) {
      onCommit(parsed);
    }
  };

  return (
    <input
      aria-label="Labels"
      value={text}
      disabled={readOnly}
      onChange={(event) => {
        dirtyRef.current = true;
        setText(event.target.value);
      }}
      onBlur={(event) => commit(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          commit(event.currentTarget.value);
        }
      }}
      placeholder="Comma separated"
      className={propInputClass}
    />
  );
};
