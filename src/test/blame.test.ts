import * as assert from "node:assert";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { GitService } from "../git/gitService";

suite("git blame", () => {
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
