import * as assert from "node:assert";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { GitService } from "../git/gitService";

suite("GitService", () => {
  let dir: string;
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Zoë (Test)",
        GIT_AUTHOR_EMAIL: "zoe@example.com",
        GIT_COMMITTER_NAME: "Zoë (Test)",
        GIT_COMMITTER_EMAIL: "zoe@example.com",
      },
    })
      .toString()
      .trim();

  setup(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "blame-test-"));
    git("init", "-q");
    fs.writeFileSync(path.join(dir, "[é].txt"), "one\ntwo\nthree\n");
    git("add", ".");
    git("commit", "-qm", "first");
  });

  teardown(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("attributes lines to commits and leaves unsaved lines empty", async () => {
    const first = git("rev-parse", "HEAD");
    fs.writeFileSync(path.join(dir, "[é].txt"), "one\nTWO\nthree\n");
    git("commit", "-qam", "second");
    const second = git("rev-parse", "HEAD");

    const service = new GitService(dir);
    const saved = await service.getBlame("[é].txt");
    assert.deepStrictEqual(
      saved.map((c) => c?.hash),
      [first, second, first],
    );
    assert.strictEqual(saved[0]?.author, "Zoë (Test)");
    assert.strictEqual(saved[0]?.authorEmail, "zoe@example.com");
    assert.strictEqual(saved[1]?.summary, "second");
    assert.strictEqual(saved[1]?.path, "[é].txt");
    assert.strictEqual(await service.getLastFileCommit("[é].txt"), second);

    const unsaved = await service.getBlame("[é].txt", "one\nnew\nTWO\nthree\n");
    assert.deepStrictEqual(
      Array.from(unsaved, (c) => c?.hash),
      [first, undefined, second, first],
    );
  });

  test("stages all untracked files but nothing else", async () => {
    fs.writeFileSync(path.join(dir, "[é].txt"), "modified\n");
    fs.writeFileSync(path.join(dir, ".gitignore"), "ignored.txt\n");
    fs.writeFileSync(path.join(dir, "ignored.txt"), "");
    fs.mkdirSync(path.join(dir, "sub"));
    fs.writeFileSync(path.join(dir, "sub", "中文 [a].txt"), "");
    fs.mkdirSync(path.join(dir, "nested"));
    execFileSync("git", ["init", "-q"], { cwd: path.join(dir, "nested") });
    fs.writeFileSync(path.join(dir, "nested", "file.txt"), "");

    // From a subdirectory, as the workspace may be only a part of the repo
    await new GitService(path.join(dir, "sub")).stageUntracked();
    assert.deepStrictEqual(
      git("diff", "--cached", "--name-only", "-z").split("\0").filter(Boolean),
      [".gitignore", "sub/中文 [a].txt"],
    );
  });

  test("reports paths with spaces and non-ASCII characters verbatim", async () => {
    const service = new GitService(dir);
    fs.writeFileSync(path.join(dir, "old name.txt"), "a\nb\nc\nd\n");
    fs.writeFileSync(path.join(dir, "a -> b.txt"), "1\n");
    git("add", ".");
    git("commit", "-qm", "second");
    assert.deepStrictEqual(
      (await service.getCommitFiles("HEAD")).map((f) => f.newPath),
      ["a -> b.txt", "old name.txt"],
    );

    git("mv", "old name.txt", "新 name.txt");
    fs.writeFileSync(path.join(dir, "a -> b.txt"), "2\n");
    fs.mkdirSync(path.join(dir, "新 dir"));
    fs.writeFileSync(path.join(dir, "新 dir", "é.txt"), "new\n");
    const changes = await service.getWorkingTreeChanges();
    assert.deepStrictEqual(
      changes.map((f) => [f.status, f.staged, f.path, f.oldPath]).sort(),
      [
        ["modified", false, "a -> b.txt", undefined],
        ["renamed", true, "新 name.txt", "old name.txt"],
        ["untracked", false, "新 dir/é.txt", undefined],
      ],
    );

    // The reported paths have to work for operations on single files
    await service.stageFiles(["新 dir/é.txt"]);
    assert.strictEqual(
      git("diff", "--cached", "--name-only", "-z", "--", "新 dir"),
      "新 dir/é.txt\0",
    );
    await service.unstageFile("新 dir/é.txt");
    await service.rollbackFile("a -> b.txt");
    assert.strictEqual(
      fs.readFileSync(path.join(dir, "a -> b.txt"), "utf-8"),
      "1\n",
    );
  });

  test("shelves and stashes files with spaces and non-ASCII names", async () => {
    const service = new GitService(dir);
    const file = path.join(dir, "中文 file.txt");
    const other = path.join(dir, "other é.txt");
    fs.writeFileSync(file, "old\n");
    fs.writeFileSync(other, "old\n");
    git("add", ".");
    git("commit", "-qm", "second");

    fs.writeFileSync(file, "new\n");
    await service.ideaShelveChanges("shelf", ["中文 file.txt"]);
    assert.strictEqual(fs.readFileSync(file, "utf-8"), "old\n");
    const [shelf] = await service.getIdeaShelves();
    assert.deepStrictEqual(shelf.files, ["中文 file.txt"]);
    await service.ideaUnshelveChanges(shelf.name, true);
    assert.strictEqual(fs.readFileSync(file, "utf-8"), "new\n");

    // Files staged before must still be staged after stashing another one
    fs.writeFileSync(other, "new\n");
    git("add", ".");
    await service.shelveChanges("stash", ["中文 file.txt"]);
    assert.deepStrictEqual((await service.getShelves())[0].files, [
      "中文 file.txt",
    ]);
    assert.ok(
      git("diff", "--cached", "--name-only", "-z")
        .split("\0")
        .includes("other é.txt"),
    );
  });

  test("resolves files of other branches from a subdirectory", async () => {
    const sub = path.join(dir, "sub é");
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, "a b.txt"), "old\n");
    git("add", ".");
    git("commit", "-qm", "second");
    git("tag", "-am", "message", "v1");
    const second = git("rev-parse", "HEAD");
    fs.writeFileSync(path.join(sub, "a b.txt"), "new\n");
    git("commit", "-qam", "third");

    const service = new GitService(sub);
    const filePath = await service.getPathFromRoot("a b.txt");
    assert.strictEqual(filePath, "sub é/a b.txt");
    const [tag] = await service.getTags();
    const commit = await service.resolveCommit(tag.hash);
    assert.strictEqual(commit, second);
    assert.strictEqual(
      await service.fileExistsInCommit(commit, filePath),
      true,
    );
    assert.strictEqual(
      await service.fileExistsInCommit(`${commit}^`, filePath),
      false,
    );
    assert.strictEqual(await service.getFileContent(commit, filePath), "old\n");
  });

  test("detects tracked files without expanding glob characters", async () => {
    fs.writeFileSync(path.join(dir, "[o].txt"), "");
    fs.writeFileSync(path.join(dir, "o.txt"), "");
    git("add", "o.txt");
    const service = new GitService(dir);
    assert.strictEqual(await service.isTracked("[é].txt"), true);
    assert.strictEqual(await service.isTracked("[o].txt"), false);
    assert.strictEqual(await service.isTracked("missing.txt"), false);
  });
});
