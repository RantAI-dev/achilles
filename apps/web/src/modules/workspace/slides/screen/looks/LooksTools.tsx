/* The toolbar's part for the look of a deck: of the chosen boxes, or else of the chosen slides. */
import { ArrangeMenu } from './ArrangeMenu';
import type { ImageUrl } from '../../stage/pictures';
import { arranging } from './arranging';
import { DeckLooks } from './DeckLooks';
import { FillLine } from './FillLine';
import { chosenOf, type LooksGround } from './ground';
import { SlideLooks } from './SlideLooks';

export function LooksTools({ ground, imageUrl }: { ground: LooksGround; imageUrl: ImageUrl }) {
  if (chosenOf(ground).length === 0) {
    return (
      ground.page && (
        <>
          <SlideLooks ground={ground} imageUrl={imageUrl} />
          <DeckLooks ground={ground} />
        </>
      )
    );
  }
  return (
    <>
      <FillLine ground={ground} />
      <ArrangeMenu arrange={arranging(ground)} />
    </>
  );
}
