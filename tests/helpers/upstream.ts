import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { git, tempDir } from "./git.js";

export interface Upstream {
  bare: string;
  url: string;
  head: () => string;
  commit: (files: Record<string, string | null>, message?: string) => string;
}

export function makeUpstream(files: Record<string, string>): Upstream {
  const root = tempDir();
  const work = join(root, "work");
  const bare = join(root, "upstream.git");
  mkdirSync(work);
  git(work, "init", "-q", "-b", "main");
  const write = (changes: Record<string, string | null>) => {
    for (const [rel, text] of Object.entries(changes)) {
      const path = join(work, rel);
      if (text === null) rmSync(path, { force: true });
      else {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
      }
    }
  };
  write(files);
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "initial");
  git(root, "clone", "--bare", "-q", work, bare);
  git(work, "remote", "add", "origin", bare);
  const head = () => git(bare, "rev-parse", "refs/heads/main");
  return {
    bare,
    url: pathToFileURL(bare).href,
    head,
    commit(changes, message = "update") {
      write(changes);
      git(work, "add", "-A");
      git(work, "commit", "-q", "-m", message);
      git(work, "push", "-q", "origin", "main");
      return head();
    },
  };
}
