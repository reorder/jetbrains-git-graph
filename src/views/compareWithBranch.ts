import * as path from "node:path";
import * as vscode from "vscode";
import { GitService } from "../git/gitService";
import { createRevisionUri } from "./gitContentProvider";

interface RefItem extends vscode.QuickPickItem {
  hash?: string;
}

/**
 * IntelliJ-style "Compare with Branch": pick a branch or tag and diff its
 * version of the file (left) against the editable working tree file (right).
 */
export async function compareWithBranch(uri?: vscode.Uri): Promise<void> {
  const fileUri = uri ?? vscode.window.activeTextEditor?.document.uri;
  if (!fileUri) return;

  // The file may belong to another repository than the first workspace folder
  const { dir, base } = path.parse(fileUri.fsPath);
  const git = new GitService(dir);
  if (fileUri.scheme !== "file" || !(await git.isTracked(base))) {
    void vscode.window.showWarningMessage(
      "JetGit: This file is not under Git version control.",
    );
    return;
  }

  try {
    const items = await getRefItems(git);
    if (items.length === 0) {
      void vscode.window.showInformationMessage(
        "JetGit: There are no other branches or tags to compare with.",
      );
      return;
    }
    const picked = await vscode.window.showQuickPick(items, {
      title: `Compare ${base} with Branch`,
      placeHolder: "Select a branch or tag",
    });
    if (!picked?.hash) return;

    // Pin the commit, as documents of a moving ref would become stale
    const [commit, root, filePath] = await Promise.all([
      git.resolveCommit(picked.hash),
      git.getRepositoryRoot(),
      git.getPathFromRoot(base),
    ]);
    if (!(await git.fileExistsInCommit(commit, filePath))) {
      void vscode.window.showInformationMessage(
        `JetGit: "${filePath}" does not exist in ${picked.label}.`,
      );
      return;
    }
    await vscode.commands.executeCommand(
      "vscode.diff",
      createRevisionUri(filePath, commit, root),
      fileUri,
      `${base} (${picked.label} ↔ Working Tree)`,
    );
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr?.trim();
    const message = err instanceof Error ? err.message : String(err);
    void vscode.window.showErrorMessage(
      `JetGit: Compare with branch failed: ${stderr || message}`,
    );
  }
}

async function getRefItems(git: GitService): Promise<RefItem[]> {
  const [branches, tags] = await Promise.all([
    git.getBranches(),
    git.getTags(),
  ]);
  const local = branches.filter((b) => !b.isRemote && !b.isCurrent);
  // Git abbreviates refs/remotes/origin/HEAD to just "origin"
  const remote = branches.filter((b) => b.isRemote && b.name.includes("/"));

  const group = (
    label: string,
    refs: { name: string; hash: string }[],
  ): RefItem[] =>
    refs.length === 0
      ? []
      : [
          { label, kind: vscode.QuickPickItemKind.Separator },
          ...refs.map(({ name, hash }) => ({ label: name, hash })),
        ];
  const toRef = (b: { name: string; lastCommitHash: string }) => ({
    name: b.name,
    hash: b.lastCommitHash,
  });
  return [
    ...group("Local Branches", local.map(toRef)),
    ...group("Remote Branches", remote.map(toRef)),
    ...group("Tags", tags),
  ];
}
