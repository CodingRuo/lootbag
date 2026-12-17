import { english } from "./en.ts";
import { errorText } from "./errorText.ts";
import { language, tr } from "./i18n.ts";
import { nativeEnglish } from "./nativeMessages.ts";

function lookup(messages: Readonly<Record<string, string>>, text: string) {
  return Object.prototype.hasOwnProperty.call(messages, text) ? messages[text] : undefined;
}

function translated(text: string) {
  return lookup(nativeEnglish, text) ?? lookup(english, text);
}

// Only translate known diagnostics. Paths, user data and third-party errors stay literal.
export function diagnostic(text: string): string {
  if (language === "de") return text;
  const exact = translated(text);
  if (exact) return exact;

  const preview = /^(Aseprite|TGA)-Vorschau: (.+)$/.exec(text);
  if (preview) {
    const detail = preview[2];
    const chunk = /^Render-Semantik von Chunk 0x([0-9a-f]+) wird noch nicht unterstützt\.$/.exec(detail);
    return tr(preview[1] === "TGA" ? "TGA-Vorschau: {0}" : "Aseprite-Vorschau: {0}",
      chunk ? tr("Render-Semantik von Chunk 0x{0} wird noch nicht unterstützt.", chunk[1]) : translated(detail) ?? detail);
  }

  const split = text.indexOf(": ");
  if (split > 0) {
    const prefix = text.slice(0, split);
    const detail = text.slice(split + 2);
    const title = lookup(nativeEnglish, prefix);
    if (title) return title + text.slice(split);
    const reason = lookup(nativeEnglish, detail);
    if (reason) return text.slice(0, split + 2) + reason;
  }
  return text
    .replace(/^Speicher antwortet mit HTTP (\d{3}.*)$/, "Storage returned HTTP $1")
    .replace(/^Konflikt in (.+)\. Beide Stände bleiben erhalten\.$/, "Conflict in $1. Both versions are kept.")
    .replace(/^Asset (\d+) ist nicht mehr im aktiven Katalog\. Es wurde nichts geändert\.$/, "Asset $1 is no longer in the active catalog. Nothing changed.")
    .replace(/^(.+) wurde ersetzt und wird nicht übernommen\. Bitte die Quelle neu verknüpfen\.$/, "$1 was replaced and will be skipped. Relink the source.")
    .replace(/^(.+) kann nicht beobachtet werden: (.+)$/, "Cannot watch $1: $2")
    .replace(/^(.+) kann nicht vollständig gelesen werden: (.+)$/, "Cannot fully read $1: $2")
    .replace(/^Neue Dateien in (.+): (\d+ (?:neu|geändert|fehlen)(?:, \d+ (?:neu|geändert|fehlen))*)\.$/,
      (_, name, counts) => `Changes in ${name}: ${counts.replace("neu", "new").replace("geändert", "changed").replace("fehlen", "missing")}.`);
}

export function errorMessage(error: unknown, fallback = tr("Der Vorgang konnte nicht abgeschlossen werden.")) {
  return diagnostic(errorText(error, fallback));
}
