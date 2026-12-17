import { tr } from "./i18n.ts";
import { Icon } from "./ui.tsx";

// First-run screen shown while no library is open.
export default function Onboarding({ actionsDisabled, createLibrary, openLibrary }: {
  actionsDisabled: boolean;
  createLibrary: (chooseLocation: boolean) => void;
  openLibrary: () => void;
}) {
  return (
    <main className="onboarding">
      <section className="setup-card" aria-labelledby="setup-title">
        <h1 id="setup-title">{tr("Bibliothek einrichten")}</h1>
        <p>{tr("Lege einen lokalen Katalog für deine Assets an oder öffne eine bestehende Bibliothek.")}</p>
        <button className="setup-action primary" onClick={() => createLibrary(false)} disabled={actionsDisabled}>
          <Icon name="plus" />
          <span>{tr("Standardbibliothek anlegen")}<small>{tr("Im Benutzerordner unter „Lootbag Library“")}</small></span>
          <Icon name="arrow" />
        </button>
        <button className="setup-action" onClick={() => createLibrary(true)} disabled={actionsDisabled}>
          <Icon name="folder" />
          <span>{tr("Eigenen Speicherort wählen")}<small>{tr("Neue Bibliothek in einem anderen Ordner anlegen")}</small></span>
          <Icon name="arrow" />
        </button>
        <button className="setup-action" onClick={openLibrary} disabled={actionsDisabled}>
          <Icon name="library" />
          <span>{tr("Bibliothek öffnen")}<small>{tr("Mit einem vorhandenen Katalog weiterarbeiten")}</small></span>
          <Icon name="arrow" />
        </button>
        <p className="storage-hint">{tr("S3 und den Sync-Server kannst du später unter „Speicher & Geräte“ verbinden.")}</p>
      </section>
    </main>
  );
}
