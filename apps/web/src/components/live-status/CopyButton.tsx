import React, { useState } from 'react';
import { Button } from '../ui/button';

/** Copies what `getText` returns at the click, and says whether that worked. */
export const CopyButton: React.FC<{ label: string; getText: () => string }> = ({ label, getText }) => {
  const [result, setResult] = useState<'copied' | 'failed' | null>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(getText());
      setResult('copied');
    } catch {
      setResult('failed');
    }
  };
  return (
    <>
      <Button type="button" variant="outline" size="sm" onClick={() => void copy()}>
        {label}
      </Button>
      <span aria-live="polite" className="text-xs text-muted-foreground">
        {result === 'copied' ? 'Copied' : result === 'failed' ? 'Could not copy' : null}
      </span>
    </>
  );
};
