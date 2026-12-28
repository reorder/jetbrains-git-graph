import * as path from "node:path";
import * as vscode from "vscode";
import type { BlameCommit, BlameLines } from "../git/blame";
import { GitService } from "../git/gitService";
import type { DiffEditorManager } from "./diffEditorManager";

const TRACKED_FILES_CONTEXT = "git-brains.trackedFiles";
const SHOW_IN_LOG_COMMAND = "git-brains.blame.showInLog";
const SHOW_DIFF_COMMAND = "git-brains.blame.showDiff";
const COPY_HASH_COMMAND = "git-brains.blame.copyHash";

const REFRESH_DELAY_MS = 300;
/** Time to wait for a drag or triple click to continue after a double click */
const DOUBLE_CLICK_SETTLE_MS = 200;
const MAX_AUTHOR_WIDTH = 20;
const DATE_WIDTH = 10;
const HEAT_LEVELS = 10;
const NBSP = "\u00a0";

/** An open annotation column for one document */
interface BlameSession {
  readonly uri: vscode.Uri;
  readonly git: GitService;
  lines: BlameLines;
  decorations: vscode.DecorationOptions[];
  /** True if the file belongs to the repository shown in the Git Log panel */
  inLogRepo: boolean;
  timer?: ReturnType<typeof setTimeout>;
  abort?: AbortController;
}

/** IntelliJ-style "Annotate with Git Blame" column next to the editor text */
export class BlameAnnotations implements vscode.Disposable {
  private readonly sessions = new Map<string, BlameSession>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly decorationType =
    vscode.window.createTextEditorDecorationType({
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedOpen,
    });
  private trackedFilesRequest = 0;
  private readonly lastSelections = new WeakMap<
    vscode.TextEditor,
    vscode.Selection
  >();
  private doubleClickTimer?: ReturnType<typeof setTimeout>;

  constructor(
    /** Service and diff manager of the repository shown in the Git Log panel */
    private readonly logGit: GitService | null,
    private readonly diffManager: DiffEditorManager | null,
    private readonly showInLog: (hash: string) => Promise<void>,
  ) {
    this.disposables.push(
      this.decorationType,
      vscode.commands.registerCommand(
        "git-brains.toggleBlame",
        (arg?: unknown) => this.toggle(arg),
      ),
      vscode.commands.registerCommand(SHOW_IN_LOG_COMMAND, (hash: string) =>
        this.showInLog(hash),
      ),
      vscode.commands.registerCommand(
        SHOW_DIFF_COMMAND,
        (hash: string, filePath: string) => this.showDiff(hash, filePath),
      ),
      vscode.commands.registerCommand(COPY_HASH_COMMAND, (hash: string) =>
        vscode.env.clipboard.writeText(hash),
      ),
      vscode.languages.registerHoverProvider(
        { scheme: "file" },
        { provideHover: (doc, pos) => this.provideHover(doc, pos) },
      ),
      vscode.window.onDidChangeVisibleTextEditors((editors) => {
        for (const editor of editors) this.render(editor);
        void this.updateTrackedFiles();
      }),
      vscode.window.onDidChangeTextEditorSelection((e) =>
        this.detectDoubleClick(e),
      ),
      vscode.workspace.onDidChangeTextDocument((e) => {
        const session = this.sessions.get(e.document.uri.toString());
        if (session && e.contentChanges.length > 0) {
          this.scheduleRefresh(session);
        }
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        const session = this.sessions.get(doc.uri.toString());
        if (session) this.close(session);
      }),
    );
    void this.updateTrackedFiles();
  }

  /** Re-annotate after commits, checkouts, or index changes */
  onGitStateChanged(): void {
    for (const session of this.sessions.values()) {
      this.scheduleRefresh(session);
    }
    void this.updateTrackedFiles();
  }

  dispose(): void {
    clearTimeout(this.doubleClickTimer);
    for (const session of [...this.sessions.values()]) this.close(session);
    for (const d of this.disposables) d.dispose();
  }

  private async toggle(arg?: unknown): Promise<void> {
    const uri = resolveUri(arg) ?? vscode.window.activeTextEditor?.document.uri;
    if (!uri) return;

    const existing = this.sessions.get(uri.toString());
    if (existing) {
      this.close(existing);
      return;
    }

    if (!(await isTracked(uri))) {
      void vscode.window.showWarningMessage(
        "JetGit: This file is not under Git version control.",
      );
      return;
    }
    // A second toggle may have opened the annotations in the meantime
    if (this.sessions.has(uri.toString())) return;

    const session: BlameSession = {
      uri,
      git: new GitService(path.dirname(uri.fsPath)),
      lines: [],
      decorations: [],
      inLogRepo: false,
    };
    this.sessions.set(uri.toString(), session);
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: "Annotating…" },
      async () => {
        session.inLogRepo = await this.isInLogRepo(session.git);
        await this.refresh(session);
      },
    );
  }

  private close(session: BlameSession): void {
    clearTimeout(session.timer);
    session.abort?.abort();
    this.sessions.delete(session.uri.toString());
    for (const editor of this.editorsOf(session)) {
      editor.setDecorations(this.decorationType, []);
    }
  }

  private isOpen(session: BlameSession): boolean {
    return this.sessions.get(session.uri.toString()) === session;
  }

  private scheduleRefresh(session: BlameSession): void {
    clearTimeout(session.timer);
    // Results computed for the previous content are no longer usable
    session.abort?.abort();
    session.timer = setTimeout(
      () => void this.refresh(session),
      REFRESH_DELAY_MS,
    );
  }

  private async refresh(session: BlameSession): Promise<void> {
    const doc = vscode.workspace.textDocuments.find(
      (d) => d.uri.toString() === session.uri.toString(),
    );
    if (!doc || !this.isOpen(session)) return;

    session.abort?.abort();
    const abort = new AbortController();
    session.abort = abort;
    const fileName = path.basename(session.uri.fsPath);
    try {
      const [lines, currentRevision] = await Promise.all([
        session.git.getBlame(
          fileName,
          doc.isDirty ? doc.getText() : undefined,
          abort.signal,
        ),
        session.git.getLastFileCommit(fileName, abort.signal),
      ]);
      if (abort.signal.aborted) return;
      session.lines = lines;
      session.decorations = buildDecorations(
        lines,
        doc.lineCount,
        currentRevision,
      );
      for (const editor of this.editorsOf(session)) this.render(editor);
    } catch (err) {
      if (abort.signal.aborted) return;
      this.close(session);
      const stderr = (err as { stderr?: string }).stderr?.trim();
      const message = err instanceof Error ? err.message : String(err);
      void vscode.window.showErrorMessage(
        `JetGit: Git blame failed: ${stderr || message}`,
      );
    }
  }

  private render(editor: vscode.TextEditor): void {
    const session = this.sessions.get(editor.document.uri.toString());
    if (session) {
      if (!this.lastSelections.has(editor)) {
        this.lastSelections.set(editor, editor.selection);
      }
      editor.setDecorations(this.decorationType, session.decorations);
    }
  }

  private editorsOf(session: BlameSession): vscode.TextEditor[] {
    return vscode.window.visibleTextEditors.filter(
      (e) => e.document.uri.toString() === session.uri.toString(),
    );
  }

  private async provideHover(
    doc: vscode.TextDocument,
    position: vscode.Position,
  ): Promise<vscode.Hover | undefined> {
    // The annotation is rendered before the first character of the line
    if (position.character !== 0) return undefined;
    const session = this.sessions.get(doc.uri.toString());
    const commit = session?.lines[position.line];
    if (!session || !commit) return undefined;

    const message = await session.git
      .getCommitMessage(commit.hash)
      .catch(() => commit.summary);

    // Author and message are untrusted: only add them through appendText()
    const md = new vscode.MarkdownString("", true);
    md.isTrusted = {
      enabledCommands: [
        SHOW_IN_LOG_COMMAND,
        SHOW_DIFF_COMMAND,
        COPY_HASH_COMMAND,
      ],
    };
    md.appendMarkdown(`$(git-commit) \`${commit.hash.slice(0, 8)}\` `);
    md.appendText(
      `${commit.author} <${commit.authorEmail}>, ${new Date(
        commit.authorTime * 1000,
      ).toLocaleString()}`,
    );
    md.appendMarkdown("\n\n");
    md.appendText(message);
    md.appendMarkdown("\n\n---\n\n");
    const links: string[] = [];
    if (session.inLogRepo) {
      links.push(
        commandLink("Show in Git Log", SHOW_IN_LOG_COMMAND, commit.hash),
        commandLink("Show Diff", SHOW_DIFF_COMMAND, commit.hash, commit.path),
      );
    }
    links.push(
      commandLink("Copy Revision Number", COPY_HASH_COMMAND, commit.hash),
    );
    md.appendMarkdown(links.join(" &nbsp;|&nbsp; "));

    return new vscode.Hover(md, new vscode.Range(position, position));
  }

  /**
   * Show the commit in the log when its annotation is double-clicked.
   *
   * VS Code has no click events for decorations. A click on the annotation
   * puts the caret at the start of the line though, and a second one selects
   * the text there. Blank lines have nothing to select and thus no event.
   */
  private detectDoubleClick(e: vscode.TextEditorSelectionChangeEvent): void {
    const editor = e.textEditor;
    const selection = e.selections[0];
    const previous = this.lastSelections.get(editor);
    this.lastSelections.set(editor, selection);
    clearTimeout(this.doubleClickTimer);

    const session = this.sessions.get(editor.document.uri.toString());
    const caret = previous?.active;
    if (
      !session?.inLogRepo ||
      e.kind !== vscode.TextEditorSelectionChangeKind.Mouse ||
      e.selections.length !== 1 ||
      !previous?.isEmpty ||
      caret?.character !== 0 ||
      !isDoubleClickSelection(editor.document, caret, selection)
    ) {
      return;
    }
    const commit = session.lines[caret.line];
    if (!commit) return;

    this.doubleClickTimer = setTimeout(() => {
      // The selected code was not what the user clicked on
      editor.selection = new vscode.Selection(caret, caret);
      void this.showInLog(commit.hash);
    }, DOUBLE_CLICK_SETTLE_MS);
  }

  private async showDiff(hash: string, filePath: string): Promise<void> {
    if (!this.logGit || !this.diffManager) return;
    // Needed to diff renamed and newly added files against the right parent
    const files = await this.logGit.getCommitFiles(hash);
    await this.diffManager.openDiffEditor(
      hash,
      filePath,
      files.find((f) => f.newPath === filePath),
    );
  }

  private async isInLogRepo(git: GitService): Promise<boolean> {
    if (!this.logGit) return false;
    try {
      const [fileRoot, logRoot] = await Promise.all([
        git.getRepositoryRoot(),
        this.logGit.getRepositoryRoot(),
      ]);
      return fileRoot === logRoot;
    } catch {
      return false;
    }
  }

  /** Publish the tracked files among visible editors for menu `when` clauses */
  private async updateTrackedFiles(): Promise<void> {
    const request = ++this.trackedFilesRequest;
    const uris = new Map(
      vscode.window.visibleTextEditors.map((e) => [
        e.document.uri.toString(),
        e.document.uri,
      ]),
    );
    const tracked = await Promise.all(
      [...uris.values()].map(async (uri) =>
        (await isTracked(uri)) ? [uri.fsPath] : [],
      ),
    );
    if (request !== this.trackedFilesRequest) return;
    await vscode.commands.executeCommand(
      "setContext",
      TRACKED_FILES_CONTEXT,
      tracked.flat(),
    );
  }
}

async function isTracked(uri: vscode.Uri): Promise<boolean> {
  if (uri.scheme !== "file") return false;
  const { dir, base } = path.parse(uri.fsPath);
  return new GitService(dir).isTracked(base);
}

/** Whether double-clicking at the line start `caret` results in `selection` */
function isDoubleClickSelection(
  doc: vscode.TextDocument,
  caret: vscode.Position,
  { anchor, active }: vscode.Selection,
): boolean {
  // In front of a closing bracket, the block before it gets selected. Dragging
  // and shift-clicking keep the caret as the anchor instead.
  if (active.isEqual(caret)) return anchor.isBefore(caret);
  if (!anchor.isEqual(caret) || active.line !== caret.line) return false;

  // Otherwise it is the leading run of whitespace, separators, or word
  // characters, as defined by the editor and not by the language
  const separators = vscode.workspace
    .getConfiguration("editor", doc)
    .get<string>("wordSeparators", "");
  const kindOf = (char: string) =>
    /\s/.test(char)
      ? "space"
      : separators.includes(char)
        ? "separator"
        : "word";
  const { text } = doc.lineAt(caret.line);
  let end = 1;
  while (end < text.length && kindOf(text[end]) === kindOf(text[0])) end++;
  return active.character === end;
}

/** Editor menus pass a Uri; the line number menu passes `{ uri, lineNumber }` */
function resolveUri(arg: unknown): vscode.Uri | undefined {
  if (arg instanceof vscode.Uri) return arg;
  const uri = (arg as { uri?: unknown } | undefined)?.uri;
  return uri instanceof vscode.Uri ? uri : undefined;
}

function commandLink(
  label: string,
  command: string,
  ...args: string[]
): string {
  // encodeURIComponent leaves parentheses alone, which would end the link early
  const query = encodeURIComponent(JSON.stringify(args))
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29");
  return `[${label}](command:${command}?${query})`;
}

function buildDecorations(
  lines: BlameLines,
  lineCount: number,
  currentRevision: string,
): vscode.DecorationOptions[] {
  const commits = [...new Set(lines)]
    .filter((c): c is BlameCommit => c !== undefined)
    .sort((a, b) => a.authorTime - b.authorTime);

  const authors = new Map(
    commits.map((c) => [c, truncate(c.author, MAX_AUTHOR_WIDTH)]),
  );
  const authorWidth = Math.max(0, ...[...authors.values()].map(displayWidth));
  // date, two spaces, author, "*" marker, and one column of padding
  const width = `${DATE_WIDTH + 2 + authorWidth + 2}ch`;
  const base: vscode.ThemableDecorationAttachmentRenderOptions = {
    contentText: NBSP,
    width,
    height: "100%",
    margin: "0 1ch 0 0",
    color: new vscode.ThemeColor("descriptionForeground"),
    // Otherwise inherited from the first token of the line
    fontStyle: "normal",
    fontWeight: "normal",
  };

  const rendered = new Map<
    BlameCommit | undefined,
    vscode.DecorationInstanceRenderOptions
  >([[undefined, { before: base }]]);
  commits.forEach((commit, index) => {
    const isCurrent = commit.hash === currentRevision;
    const text = `${formatDate(commit.authorTime)}  ${authors.get(commit)}${isCurrent ? "*" : ""}`;
    rendered.set(commit, {
      before: {
        ...base,
        contentText: text.replace(/ /g, NBSP),
        fontWeight: isCurrent ? "bold" : "normal",
        backgroundColor: heatColor(index, commits.length),
      },
    });
  });

  // Lines without a commit still get an empty cell to keep the text aligned
  return Array.from({ length: lineCount }, (_, line) => ({
    range: new vscode.Range(line, 0, line, 0),
    renderOptions: rendered.get(lines[line]),
  }));
}

/** The more recent the commit, the stronger the background */
function heatColor(index: number, total: number): string {
  const age = total > 1 ? index / (total - 1) : 1;
  const level = Math.round(age * (HEAT_LEVELS - 1)) / (HEAT_LEVELS - 1);
  return `rgba(64, 128, 255, ${(0.04 + level * 0.28).toFixed(2)})`;
}

function formatDate(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${month}-${day}`;
}

/** Column count in a monospace font, where CJK characters take two columns */
function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) width += charWidth(char);
  return width;
}

function charWidth(char: string): number {
  return /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/.test(
    char,
  ) || (char.codePointAt(0) ?? 0) >= 0x1f300
    ? 2
    : 1;
}

function truncate(text: string, maxWidth: number): string {
  if (displayWidth(text) <= maxWidth) return text;
  let result = "";
  let width = 1; // ellipsis
  for (const char of text) {
    width += charWidth(char);
    if (width > maxWidth) break;
    result += char;
  }
  return `${result}…`;
}
