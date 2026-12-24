/* The toolbar's part for the look of a deck: of the chosen boxes, or else of the chosen slides. */
import { ArrangeMenu } from './ArrangeMenu';
import { arranging } from './arranging';
import { FillLine } from './FillLine';
import { chosenOf, type LooksGround } from './ground';

export function LooksTools({ ground }: { ground: LooksGround }) {
  if (chosenOf(ground).length === 0) return null;
  return (
    <>
      <FillLine ground={ground} />
      <ArrangeMenu arrange={arranging(ground)} />
    </>
  );
}
