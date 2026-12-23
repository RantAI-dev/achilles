/* Asks for the pictures of the slide that comes next and loads them, so that it is whole when shown. */
import { useEffect } from 'react';
import type { Page } from '../deck';
import type { ImageUrl } from '../stage/pictures';
import { pagePictures } from './pagePictures';

export function usePreload(next: Page | null, imageUrl: ImageUrl) {
  const urls = (next ? pagePictures(next) : [])
    .map((picture) => imageUrl(picture))
    .flatMap((source) => (typeof source === 'string' ? [] : [source.url]))
    .join('\n');
  useEffect(() => {
    for (const url of urls.split('\n')) if (url) new Image().src = url;
  }, [urls]);
}
