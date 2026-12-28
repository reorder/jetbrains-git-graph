/** Commit metadata shared by all lines the commit is blamed for */
export interface BlameCommit {
  hash: string;
  author: string;
  authorEmail: string;
  /** Unix timestamp in seconds */
  authorTime: number;
  summary: string;
  /** Path of the file in this commit, relative to the repository root */
  path: string;
}

/**
 * Blame of a whole file, indexed by zero-based line number.
 * Uncommitted lines are `undefined`.
 */
export type BlameLines = (BlameCommit | undefined)[];

const ENTRY_HEADER = /^([0-9a-f]{40,64}) \d+ (\d+) (\d+)$/;
const UNCOMMITTED = /^0+$/;

/**
 * Parse the output of `git blame --incremental`.
 *
 * Every entry starts with `<hash> <origLine> <finalLine> <lineCount>` and ends
 * with a `filename` line. Author and summary are only present in the first
 * entry of each commit.
 */
export function parseIncrementalBlame(output: string): BlameLines {
  const lines: BlameLines = [];
  const commits = new Map<string, BlameCommit>();
  let current: BlameCommit | undefined;
  let start = 0;
  let count = 0;

  for (const row of output.split("\n")) {
    const header = ENTRY_HEADER.exec(row);
    if (header) {
      const hash = header[1];
      start = Number(header[2]) - 1;
      count = Number(header[3]);
      current = commits.get(hash);
      if (!current) {
        current = {
          hash,
          author: "",
          authorEmail: "",
          authorTime: 0,
          summary: "",
          path: "",
        };
        commits.set(hash, current);
      }
      continue;
    }
    if (!current) continue;

    const space = row.indexOf(" ");
    const key = space === -1 ? row : row.slice(0, space);
    const value = space === -1 ? "" : row.slice(space + 1);
    switch (key) {
      case "author":
        current.author = value;
        break;
      case "author-mail":
        current.authorEmail = value.replace(/^<|>$/g, "");
        break;
      case "author-time":
        current.authorTime = Number(value);
        break;
      case "summary":
        current.summary = value;
        break;
      case "filename": {
        current.path = value;
        const blamed = UNCOMMITTED.test(current.hash) ? undefined : current;
        for (let i = start; i < start + count; i++) {
          lines[i] = blamed;
        }
        break;
      }
    }
  }
  return lines;
}
