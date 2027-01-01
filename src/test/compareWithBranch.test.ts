import * as assert from "node:assert";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";

suite("Compare with Branch", () => {
  let dir: string;
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      { cwd: dir },
    );

  setup(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "compare-test-"));
  });

  teardown(async () => {
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("diffs the picked branch against the working tree file", async () => {
    const extension = vscode.extensions.getExtension(
      "autemj.idea-like-git-graph",
    );
    await extension?.activate();

    const file = path.join(dir, "sub é", "a & b#1.txt");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, "branch\n");
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("commit", "-qm", "first");
    git("branch", "feature/a+b");
    fs.writeFileSync(file, "working tree\n");

    const uri = vscode.Uri.file(file);
    const original = vscode.window.showQuickPick;
    let labels: string[] = [];
    (vscode.window as { showQuickPick: unknown }).showQuickPick = async (
      items: vscode.QuickPickItem[],
    ) => {
      labels = items.map((i) => i.label);
      return items[1];
    };
    try {
      await vscode.commands.executeCommand("git-brains.compareWithBranch", uri);
    } finally {
      (vscode.window as { showQuickPick: unknown }).showQuickPick = original;
    }

    assert.deepStrictEqual(labels, ["Local Branches", "feature/a+b"]);
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    assert.strictEqual(tab?.label, "a & b#1.txt (feature/a+b ↔ Working Tree)");
    const input = tab?.input as vscode.TabInputTextDiff;
    assert.strictEqual(input.modified.toString(), uri.toString());
    const left = await vscode.workspace.openTextDocument(input.original);
    assert.strictEqual(left.getText(), "branch\n");
  });
});
