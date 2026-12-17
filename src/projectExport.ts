import { diagnostic } from "./errorMessage.ts";
import { language, tr } from "./i18n.ts";
// Project folder selections: per-member variant/role saving and the export flow (testable without Tauri).
export type FolderMember = { folderId: number; fileId: number | null; role: string | null };
export type ProjectExportPlan = { project: string; assetCount: number; sizeBytes: number; missing: string[]; substitutions: number; packagesWithoutLicense: number };
type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

export function saveFolderMember(invoke: Invoke, assetId: number, member: FolderMember) {
  return invoke<void>("set_folder_member", { folderId: member.folderId, assetId, fileId: member.fileId, role: member.role });
}

// Role shown in the catalog for the active folder filter, which includes subfolders.
export function memberRole(members: FolderMember[], folderId: number, folders: { id: number; parentId: number | null }[]) {
  const inside = (id: number | null): boolean => id === folderId || (id !== null && inside(folders.find((folder) => folder.id === id)?.parentId ?? null));
  return members.find((member) => member.folderId === folderId)?.role ?? members.find((member) => member.role && inside(member.folderId))?.role ?? null;
}

export function missingMessage(plan: ProjectExportPlan) {
  const shown = plan.missing.slice(0, 5).map((item) => `• ${diagnostic(item)}`).join("\n");
  const more = plan.missing.length > 5 ? tr("\n… und {0} weitere", plan.missing.length - 5) : "";
  const missing = plan.missing.length ? tr("{0} von {1} Assets sind nicht verfügbar und werden ohne Datei im Manifest vermerkt:\n{2}{3}\n\n", plan.missing.length, plan.assetCount, shown, more) : "";
  const substituted = plan.substitutions ? tr("{0} Texturen werden durch gleichnamige Dateien ersetzt; die Modelle verweisen weiter auf das Original (siehe Manifest).\n\n", plan.substitutions) : "";
  const unlicensed = plan.packagesWithoutLicense ? tr("{0} {1} ohne Lizenzangabe – CREDITS.md vermerkt „bitte prüfen“.\n\n", plan.packagesWithoutLicense, plan.packagesWithoutLicense === 1 ? tr("Paket") : tr("Pakete")) : "";
  return `${missing}${substituted}${unlicensed}${missing || substituted ? tr("Trotzdem exportieren?") : tr("Exportieren?")}`;
}

// Picks a destination, reports unavailable files, texture substitutions and packages without licence before copying and lets the user continue or cancel.
export async function exportProject(folderId: number, invoke: Invoke, pickDirectory: () => Promise<string | null>, confirmMissing: (message: string) => Promise<boolean>) {
  const parent = await pickDirectory();
  if (!parent) return null;
  const plan = await invoke<ProjectExportPlan>("plan_project_export", { folderId });
  if ((plan.missing.length || plan.substitutions || plan.packagesWithoutLicense) && !await confirmMissing(missingMessage(plan))) return null;
  return invoke<{ status: string; path?: string; sizeBytes?: number }>("export_project", { folderId, parent, language });
}
