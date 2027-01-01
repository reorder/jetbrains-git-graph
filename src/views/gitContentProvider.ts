import * as vscode from "vscode";
import { GitService } from "../git/gitService";

export const GIT_BRAINS_SCHEME = "git-brains";

/** Uri of a file revision in the repository at `root` */
export function createRevisionUri(
  filePath: string,
  ref: string,
  root: string,
): vscode.Uri {
  return vscode.Uri.from({
    scheme: GIT_BRAINS_SCHEME,
    path: `/${filePath}`,
    query: new URLSearchParams({ ref, root }).toString(),
  });
}

/**
 * Provides virtual file content for git file revisions.
 * Uri format: git-brains:/<filePath>?ref=<commitHash>[&root=<repositoryRoot>]
 * Without a root, the repository of the first workspace folder is used.
 *
 * Implements both TextDocumentContentProvider (for text diff) and
 * FileSystemProvider (for binary files like images).
 */
export class GitContentProvider
  implements vscode.TextDocumentContentProvider, vscode.FileSystemProvider
{
  private externalContent: Map<string, string> | null = null;

  private _onDidChangeFile = new vscode.EventEmitter<
    vscode.FileChangeEvent[]
  >();
  readonly onDidChangeFile = this._onDidChangeFile.event;

  constructor(private readonly gitService: GitService | null) {}

  setExternalContentMap(map: Map<string, string>): void {
    this.externalContent = map;
  }

  private serviceFor(uri: vscode.Uri): GitService | null {
    const root = new URLSearchParams(uri.query).get("root");
    return root ? new GitService(root) : this.gitService;
  }

  // ─── TextDocumentContentProvider ──────────────────────────────────

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    // Check external content map first (used for shelf diffs)
    if (this.externalContent) {
      const external = this.externalContent.get(uri.toString());
      if (external !== undefined) {
        return external;
      }
    }

    const ref = new URLSearchParams(uri.query).get("ref") ?? "";
    const filePath = uri.path.startsWith("/") ? uri.path.slice(1) : uri.path;
    if (!ref || !filePath) {
      return "";
    }
    return this.serviceFor(uri)?.getFileContent(ref, filePath) ?? "";
  }

  // ─── FileSystemProvider (for binary files) ────────────────────────

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }

  async stat(_uri: vscode.Uri): Promise<vscode.FileStat> {
    return {
      type: vscode.FileType.File,
      ctime: 0,
      mtime: 0,
      size: 0,
    };
  }

  readDirectory(): Thenable<[string, vscode.FileType][]> {
    return Promise.resolve([]);
  }

  createDirectory(): void {}

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const ref = new URLSearchParams(uri.query).get("ref") ?? "";
    const filePath = uri.path.startsWith("/") ? uri.path.slice(1) : uri.path;
    if (!ref || !filePath) {
      return new Uint8Array(0);
    }
    const buffer = await this.serviceFor(uri)?.getFileContentBuffer(
      ref,
      filePath,
    );
    if (!buffer) return new Uint8Array(0);
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  }

  writeFile(): void {
    throw vscode.FileSystemError.NoPermissions("Read-only git content");
  }

  delete(): void {
    throw vscode.FileSystemError.NoPermissions("Read-only git content");
  }

  rename(): void {
    throw vscode.FileSystemError.NoPermissions("Read-only git content");
  }
}
