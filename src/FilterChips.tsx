import { EMPTY_AUDIO_FILTERS, Icon, type AudioFilters } from "./ui";
import type { CatalogQuery } from "./useCatalogQuery";

export default function FilterChips({ query: q, scope }: { query: CatalogQuery; scope?: string }) {
  const chips: [string, () => void][] = [];
  if (q.collection) chips.push([q.collection.name, () => q.setCollection(null)]);
  if (scope) chips.push([scope, () => { q.setFolderId(null); q.setPackageId(null); }]);
  if (q.text) chips.push(["„" + q.text + "“", () => q.setText("")]);
  if (q.originalFolder !== null) chips.push([q.originalFolder || "Paketwurzel", () => q.setOriginalFolder(null)]);
  if (q.format) chips.push([q.format, () => q.setFormat(null)]);
  if (q.tag) chips.push(["#" + q.tag, () => q.setTag(null)]);
  if (q.duplicates) chips.push(["Duplikate", () => q.setDuplicates(false)]);
  const a = q.audioFilters;
  function audio(key: keyof AudioFilters, label: string) {
    chips.push([label, () => q.changeAudioFilters({ ...a, [key]: EMPTY_AUDIO_FILTERS[key] })]);
  }
  if (a.minDurationSeconds) audio("minDurationSeconds", "Ab " + a.minDurationSeconds + " s");
  if (a.maxDurationSeconds) audio("maxDurationSeconds", "Bis " + a.maxDurationSeconds + " s");
  if (a.channels !== "any") audio("channels", { mono: "Mono", stereo: "Stereo", multi: "Mehr als 2 Kanäle" }[a.channels]);
  if (a.analysis !== "any") audio("analysis", { notAnalysed: "Nicht analysiert", ready: "Analysiert", error: "Analysefehler" }[a.analysis]);
  return chips.length ? <div className="filter-chips" aria-label="Aktive Filter">
    {chips.map(([label, clear], i) => <button key={i} title={label} aria-label={label + " entfernen"}
      onClick={() => { clear(); q.setOffset(0); }}><span>{label}</span><Icon name="close" /></button>)}
  </div> : null;
}
