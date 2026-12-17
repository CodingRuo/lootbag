import { tr } from "./i18n.ts";
export const maxGifBytes = 32 * 1024 * 1024;

/** Validate container work and decoded canvas budgets before browser-native GIF decoding. */
export function preflightGif(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  const fail = (message: string): never => { throw new Error(tr("GIF-Vorschau: {0}", message)); };
  if (bytes.length > maxGifBytes) fail(tr("Die Datei überschreitet 32 MiB."));
  let cursor = 0, blocks = 0;
  const take = (count: number) => {
    if (cursor + count > bytes.length) fail(tr("Die Datei ist unvollständig."));
    const start = cursor; cursor += count; return start;
  };
  const byte = () => bytes[take(1)];
  const word = () => { const offset = take(2); return bytes[offset] | bytes[offset + 1] << 8; };
  const text = (count: number) => String.fromCharCode(...bytes.subarray(take(count), cursor));
  const subBlocks = () => {
    let count = 0;
    while (true) {
      if (++blocks > 100_000) fail(tr("Zu viele Datenblöcke."));
      const size = byte();
      if (!size) return count;
      take(size); count += size;
    }
  };
  const signature = text(6);
  if (signature !== "GIF87a" && signature !== "GIF89a") fail(tr("Kein unterstützter GIF-Header."));
  const width = word(), height = word(), screen = byte(), background = byte(); byte();
  if (!width || !height || width > 8192 || height > 8192 || width * height > 16 * 1024 * 1024) fail(tr("Ungültige Bildgröße oder Pixelbudget überschritten."));
  const globalColors = screen & 128 ? 2 ** ((screen & 7) + 1) : 0;
  if (globalColors) { take(globalColors * 3); if (background >= globalColors) fail(tr("Ungültige Hintergrundfarbe.")); }
  let frames = 0, transparent: number | null = null, control = false;
  while (true) {
    if (++blocks > 100_000) fail(tr("Zu viele Datenblöcke."));
    const marker = byte();
    if (marker === 0x3b) {
      if (!frames || control || cursor !== bytes.length) fail(tr("Ungültiges Dateiende."));
      return { width, height, frames, animated: frames > 1 };
    }
    if (marker === 0x21) {
      const label = byte();
      if (label === 0xf9) {
        if (control || byte() !== 4) fail(tr("Ungültiger Animationsblock."));
        const flags = byte(); word(); const color = byte();
        if (byte() !== 0 || flags & 0xe0 || flags & 2 || (flags >> 2 & 7) > 3) fail(tr("Diese Animationssteuerung wird nicht unterstützt."));
        transparent = flags & 1 ? color : null; control = true;
      } else if (label === 0xff) {
        if (byte() !== 11) fail(tr("Ungültiger Anwendungsblock."));
        take(11); subBlocks();
      } else if (label === 0xfe) subBlocks();
      else fail(tr("Diese GIF-Erweiterung wird nicht unterstützt."));
      continue;
    }
    if (marker !== 0x2c) fail(tr("Ungültiger Bildblock."));
    const left = word(), top = word(), frameWidth = word(), frameHeight = word(), flags = byte();
    if (!frameWidth || !frameHeight || left + frameWidth > width || top + frameHeight > height || flags & 0x18) fail(tr("Ungültige Frame-Grenzen."));
    const colors = flags & 128 ? 2 ** ((flags & 7) + 1) : globalColors;
    if (flags & 128) take(colors * 3);
    if (!colors || transparent !== null && transparent >= colors) fail(tr("Ungültige Farbpalette."));
    const codeSize = byte();
    if (codeSize < 2 || codeSize > 8 || !subBlocks()) fail(tr("Ungültige Bilddaten."));
    frames++;
    if (frames > 256 || width * height * frames > 32 * 1024 * 1024) fail(tr("Animationsbudget überschritten: maximal 256 Frames und 32 Megapixel über alle Bildflächen."));
    transparent = null; control = false;
  }
}
