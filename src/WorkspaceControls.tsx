import { useRef } from "react";
import { defaultLayout, dimensions } from "./workspace";
import type { Workspace } from "./useWorkspace";

export function PaneToggle({ ws, side }: { ws: Workspace; side: "left" | "right" }) {
  const key = side === "left" ? "hideLeft" : "hideRight";
  const label = (side === "left" ? "Seitenleiste" : "Details") + (ws.layout[key] ? " einblenden" : " ausblenden");
  return <button className="icon-button pane-toggle" onClick={() => ws.toggle(key)} aria-label={label} title={label} aria-pressed={!ws.layout[key]}>
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2" /><path d={side === "left" ? "M9 4v16" : "M15 4v16"} />
    </svg>
  </button>;
}

export function Divider({ ws, side, size }: { ws: Workspace; side: "left" | "right"; size: number }) {
  const start = useRef<number | null>(null);
  if (!size) return null;
  const direction = side === "left" ? 1 : -1;
  return <div role="separator" aria-label={side === "left" ? "Breite der Seitenleiste" : "Breite der Details"}
    aria-orientation="vertical" aria-valuenow={size} aria-valuemin={dimensions[side][0]} aria-valuemax={dimensions[side][1]}
    tabIndex={0} className={`pane-divider ${side}`}
    onDoubleClick={() => ws.resize(side, defaultLayout[side])}
    onKeyDown={e => {
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        ws.resize(side, size + direction * (e.key === "ArrowRight" ? 12 : -12));
      }
    }}
    onPointerDown={e => {
      if (e.button !== 0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      start.current = size - direction * e.clientX;
    }}
    onPointerMove={e => { if (start.current !== null && e.currentTarget.hasPointerCapture(e.pointerId)) ws.resize(side, start.current + direction * e.clientX); }}
    onLostPointerCapture={() => { start.current = null; }} />;
}
