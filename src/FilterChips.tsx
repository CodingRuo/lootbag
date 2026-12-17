import { tr } from "./i18n.ts";
import { EMPTY_AUDIO_FILTERS, Icon, type AudioFilters } from "./ui";
import type { CatalogQuery } from "./useCatalogQuery";

export default function FilterChips({ query: q, scope }: { query: CatalogQuery; scope?: string }) {
  const chips: [string, () => void][] = [];
  if (q.collection) chips.push([tr(q.collection.name), () => q.setCollection(null)]);
  if (scope) chips.push([scope, () => { q.setFolderId(null); q.setPackageId(null); }]);
  if (q.text) chips.push([tr("„{0}“", q.text), () => q.setText("")]);
  if (q.originalFolder !== null) chips.push([q.originalFolder || tr("Paketwurzel"), () => q.setOriginalFolder(null)]);
  if (q.format) chips.push([q.format, () => q.setFormat(null)]);
  if (q.tag) chips.push(["#" + q.tag, () => q.setTag(null)]);
  if (q.duplicates) chips.push([tr("Duplikate"), () => q.setDuplicates(false)]);
  const a = q.audioFilters;
  function audio(key: keyof AudioFilters, label: string) {
    chips.push([label, () => q.changeAudioFilters({ ...a, [key]: EMPTY_AUDIO_FILTERS[key] })]);
  }
  if (a.minDurationSeconds) audio("minDurationSeconds", tr("Ab ") + a.minDurationSeconds + " s");
  if (a.maxDurationSeconds) audio("maxDurationSeconds", tr("Bis ") + a.maxDurationSeconds + " s");
  if (a.channels !== "any") audio("channels", { mono: "Mono", stereo: "Stereo", multi: tr("Mehr als 2 Kanäle") }[a.channels]);
  if (a.analysis !== "any") audio("analysis", { notAnalysed: tr("Nicht analysiert"), ready: tr("Analysiert"), error: tr("Analysefehler") }[a.analysis]);
  return chips.length ? <div className="filter-chips" aria-label={tr("Aktive Filter")}>
    {chips.map(([label, clear], i) => <button key={i} title={label} aria-label={tr("{0} entfernen", label)}
      onClick={() => { clear(); q.setOffset(0); }}><span>{label}</span><Icon name="close" /></button>)}
  </div> : null;
}
