import { tr } from "./i18n.ts";
import { useEffect, useRef, type ReactNode } from "react";
import { assetKey } from "./imageWorkflows";
import { Icon, type Asset, type CatalogPage } from "./ui";
import { WorkspaceDialog } from "./CommandPalette";

export default function QuickLook({ page, selected, loading, select, changePage, close, children }: {
  page: CatalogPage | null; selected: Asset | null; loading: boolean;
  select: (asset: Asset) => void; changePage: (offset: number) => void; close: () => void; children: ReactNode;
}) {
  const edge = useRef<"first" | "last" | null>(null);
  const index = page?.items.findIndex(item => assetKey(item) === assetKey(selected)) ?? -1;
  const position = (page?.offset ?? 0) + index;
  const previous = !loading && index >= 0 && position > 0;
  const next = !loading && index >= 0 && position + 1 < (page?.total ?? 0);
  useEffect(() => {
    if (loading) return;
    if (!selected) { close(); return; }
    if (!edge.current || !page) return;
    const asset = page.items[edge.current === "first" ? 0 : page.items.length - 1];
    edge.current = null;
    if (asset) select(asset);
  }, [page, loading, selected]);

  function step(direction: number) {
    if (!page || !(direction > 0 ? next : previous)) return;
    const asset = page.items[index + direction];
    if (asset) select(asset);
    else {
      edge.current = direction > 0 ? "first" : "last";
      changePage(page.offset + direction * page.limit);
    }
  }

  // Loading a new page disables both navigation buttons. WebKit can move focus to the body.
  useEffect(() => {
    function navigate(event: KeyboardEvent) {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
      const target = event.target as HTMLElement;
      if (target.closest("input, select, textarea, audio, video, [contenteditable], [role=tablist], canvas, [popover]")) return;
      if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        event.preventDefault();
        step(event.key === "ArrowRight" ? 1 : -1);
      } else if (event.key === " " && (target.closest(".quick-nav") || !target.closest("button, a, summary"))) {
        event.preventDefault();
        if (!event.repeat) close();
      }
    }
    document.addEventListener("keydown", navigate);
    return () => document.removeEventListener("keydown", navigate);
  });

  return <WorkspaceDialog name="Schnellvorschau" close={close} className="quick-look">
    <div className="quick-content">
      <div className="quick-nav">
        <strong>{tr("Schnellvorschau")}</strong>
        <button className="icon-button" disabled={!previous} aria-label={tr("Vorheriges Asset")} onClick={() => step(-1)}><Icon name="back" /></button>
        <span role="status">{index < 0 ? "–" : position + 1} / {page?.total ?? 0}</span>
        <button className="icon-button" disabled={!next} aria-label={tr("Nächstes Asset")} onClick={() => step(1)}><Icon name="arrow" /></button>
        <button autoFocus className="icon-button" aria-label={tr("Vorschau schließen")} onClick={close}><Icon name="close" /></button>
      </div>
      {children}
    </div>
  </WorkspaceDialog>;
}
