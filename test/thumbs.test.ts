import { describe, expect, it } from 'vitest';
import { pickThumbImage } from '../src/server/sync/plan.js';
import { secondsLeftInSlot, THUMB_SLOT_MS, thumbSlot, thumbUrl } from '../src/shared/thumbs.js';

describe('Ordner-Vorschau', () => {
  const images = Array.from({ length: 50 }, (_, i) => ({ rel: `a/IMG_${i}.jpg` }));

  it('wählt innerhalb eines Halbstunden-Fensters stabil dasselbe Bild', () => {
    const start = 1_000 * THUMB_SLOT_MS;
    const a = pickThumbImage(images, 'f1', thumbSlot(start));
    const b = pickThumbImage(images, 'f1', thumbSlot(start + THUMB_SLOT_MS - 1));
    expect(a).toBe(b);
  });

  it('wechselt das Bild über die Fenster und nimmt nicht immer das erste', () => {
    const picks = new Set(Array.from({ length: 20 }, (_, slot) => pickThumbImage(images, 'f1', slot)!.rel));
    expect(picks.size).toBeGreaterThan(5);
  });

  it('wählt je Ordner unabhängig und liefert bei leerem Ordner nichts', () => {
    const perFolder = new Set(Array.from({ length: 10 }, (_, i) => pickThumbImage(images, `f${i}`, 7)!.rel));
    expect(perFolder.size).toBeGreaterThan(3);
    expect(pickThumbImage([], 'f1', 7)).toBeUndefined();
  });

  it('rechnet Cache-Dauer und URL aus dem Fenster', () => {
    const start = 42 * THUMB_SLOT_MS;
    expect(secondsLeftInSlot(start)).toBe(1800);
    expect(secondsLeftInSlot(start + THUMB_SLOT_MS - 500)).toBe(1);
    expect(thumbUrl('abc', start + 10)).toBe('/api/thumbs/abc?v=42');
  });
});
