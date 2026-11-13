// Ordner-Vorschauen: Server und Oberfläche rechnen mit demselben Zeitfenster.

/** Die Vorschau eines Ordners wechselt jede halbe Stunde. */
export const THUMB_SLOT_MS = 30 * 60 * 1000;

/** Nummer des aktuellen Halbstunden-Fensters (Seed für die Bildwahl). */
export function thumbSlot(now: number): number {
  return Math.floor(now / THUMB_SLOT_MS);
}

/** Sekunden bis zum Ende des aktuellen Fensters (für Cache-Control). */
export function secondsLeftInSlot(now: number): number {
  return Math.max(1, Math.ceil(((thumbSlot(now) + 1) * THUMB_SLOT_MS - now) / 1000));
}

/** URL der Vorschau; `v` sorgt dafür, dass der Browser je Fenster neu lädt. */
export function thumbUrl(folderId: string, now: number): string {
  return `/api/thumbs/${folderId}?v=${thumbSlot(now)}`;
}
