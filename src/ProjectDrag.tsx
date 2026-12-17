import { tr } from "./i18n.ts";
import { useEffect, useRef } from "react";
import { Icon } from "./ui";

// The card itself starts an OS file drag. This handle stays inside the webview.
export default function ProjectDrag({ name, version, choose, drop }: {
  name: string; version: object; choose: () => void; drop: (id: number) => void;
}) {
  const start = useRef<{ x: number; y: number; version: object } | null>(null);
  const dragged = useRef(false);
  const target = useRef<HTMLElement | null>(null);
  function clear() {
    start.current = null;
    target.current?.classList.remove("drop-target");
    target.current = null;
    document.body.classList.remove("project-dragging");
  }
  useEffect(() => () => { if (start.current) clear(); }, []);
  return <button className="project-drag" aria-label={tr("{0} zum Projektordner ziehen", name)} title={tr("Zum Projektordner ziehen oder klicken")}
    onPointerDown={event => {
      if (event.button !== 0) return;
      if (event.isTrusted) event.currentTarget.setPointerCapture(event.pointerId);
      dragged.current = false;
      start.current = { x: event.clientX, y: event.clientY, version };
    }}
    onPointerMove={event => {
      const press = start.current;
      if (!press) return;
      if (!dragged.current && Math.hypot(event.clientX - press.x, event.clientY - press.y) < 5) return;
      if (!dragged.current) {
        dragged.current = true;
        document.body.classList.add("project-dragging");
        document.querySelector(".project-folders")?.scrollIntoView({ block: "nearest" });
      }
      target.current?.classList.remove("drop-target");
      target.current = document.elementFromPoint(event.clientX, event.clientY)?.closest("[data-project-drop]") ?? null;
      target.current?.classList.add("drop-target");
    }}
    onPointerUp={event => {
      const id = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-project-drop]")?.dataset.projectDrop;
      if (id && dragged.current && start.current?.version === version) drop(Number(id));
      clear();
    }}
    onLostPointerCapture={clear} onPointerCancel={clear}
    onClick={event => { if (!dragged.current || !event.detail) choose(); }}>
    <Icon name="folder" />
  </button>;
}
