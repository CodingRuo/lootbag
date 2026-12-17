import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { exportProject } from "./projectExport.ts";
import { english } from "./en.ts";
import { diagnostic, errorMessage } from "./errorMessage.ts";
import { chooseLanguage, locale, numberFormat, resolveLanguage, tr } from "./i18n.ts";

test("an explicit choice wins over the system language and other locales use English", () => {
  assert.equal(resolveLanguage("en", "de-AT"), "en");
  assert.equal(resolveLanguage("de", "en-US"), "de");
  assert.equal(resolveLanguage(null, "de"), "de");
  assert.equal(resolveLanguage("unknown", "DE-CH"), "de");
  assert.equal(resolveLanguage(null, "fr-FR"), "en");
});

test("English translations preserve the German source slots", () => {
  const slots = (text: string) => text.match(/\{\d+\}/g)?.sort() ?? [];
  for (const [source, translation] of Object.entries(english)) {
    assert.ok(translation.trim(), source);
    assert.deepEqual(slots(translation), slots(source), source);
  }
});

test("switching updates existing formatters and leaves substituted user text untouched", () => {
  const number = numberFormat();
  const name = "Höhle $& {0}";
  try {
    chooseLanguage("en");
    assert.equal(locale, "en-US");
    assert.equal(tr("Alle Assets"), "All assets");
    assert.equal(tr("{0} in den Papierkorb verschoben.", name), `Moved ${name} to trash.`);
    assert.equal(number.format(1234.5), "1,234.5");
  } finally { chooseLanguage("de"); }
  assert.equal(locale, "de-DE");
  assert.equal(number.format(1234.5), "1.234,5");
  assert.equal(tr("Alle Assets"), "Alle Assets");
});

test("translate native and decoder errors at display time without rewriting names or paths", () => {
  const raw = "Katalog nicht lesbar: /Paket/Datei nicht verfügbar.wav";
  try {
    chooseLanguage("en");
    assert.equal(errorMessage(new Error(raw)), "Cannot read catalog: /Paket/Datei nicht verfügbar.wav");
    assert.equal(diagnostic("Aseprite-Vorschau: Der Dateikopf ist unvollständig."), "Aseprite preview: Incomplete file header.");
    assert.equal(diagnostic("Neue Dateien in Spiel neu: 2 neu, 1 geändert, 1 fehlen."), "Changes in Spiel neu: 2 new, 1 changed, 1 missing.");
    assert.equal(diagnostic("Spiel (Sounds): Datei nicht verfügbar"), "Spiel (Sounds): File unavailable");
    assert.equal(diagnostic("Speicher antwortet mit HTTP 503"), "Storage returned HTTP 503");
    assert.equal(diagnostic("constructor"), "constructor");
    assert.equal(errorMessage("Some OS error"), "Some OS error");
  } finally { chooseLanguage("de"); }
  assert.equal(errorMessage(raw), raw);
});

test("the landing page includes English text for each localized element and both preview files", () => {
  const read = (file: string) => readFileSync(new URL("../site/" + file, import.meta.url));
  const html = read("index.html").toString();
  const dictionary = html.split("const EN = {")[1].split("};")[0];
  const keys = new Set([...dictionary.matchAll(/\b(\w+):\s*["'`]/g)].map(match => match[1]));
  for (const [, key] of html.matchAll(/data-i18n(?:-html|-aria)?="(\w+)"/g)) assert.ok(keys.has(key), key);
  for (const name of ["lootbag-catalog.png", "lootbag-catalog-en.png"]) {
    assert.ok(html.includes(name));
    assert.equal(read(name).toString("ascii", 1, 4), "PNG");
  }
});

test("the project export receives the selected credit language", async () => {
  const calls: unknown[] = [];
  try {
    chooseLanguage("en");
    await exportProject(2, async (command, args) => {
      if (command === "export_project") calls.push(args);
      return { missing: [] } as never;
    }, async () => "/Game", async () => true);
    assert.deepEqual(calls, [{ folderId: 2, parent: "/Game", language: "en" }]);
  } finally { chooseLanguage("de"); }
});
