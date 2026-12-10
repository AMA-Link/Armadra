import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cleanupFixtures, repository, service, settle } from "./fixture";
import type { BaselineOutcome } from "./repository/baseline";
import { startOperation } from "./repository/queue";
import type { RepositoryService } from "./repository/service";
import type { RepositoryAction } from "./repository/types";

/**
 * `captureBaseline`: the dispatcher's uncommitted changes as a snapshot commit
 * (设计稿 §3.3). Real Git in temporary repositories.
 */

afterAll(cleanupFixtures);

async function capture(
  repositoryService: RepositoryService,
  root: string,
  overrides: Partial<
    Extract<RepositoryAction, { kind: "captureBaseline" }>
  > = {},
): Promise<{ state: string; outcome: BaselineOutcome | undefined }> {
  const head = await repositoryService.head(root);
  const snapshot = await startOperation(
    repositoryService,
    root,
    ".",
    {
      kind: "captureBaseline",
      slugs: ["item-1"],
      carry: true,
      reuse: [],
      ...overrides,
    },
    head,
  );
  const done = await settle(repositoryService, snapshot.id);
  return {
    state: done.state,
    outcome: repositoryService.entry(snapshot.id)?.outcome as
      BaselineOutcome | undefined,
  };
}

function digest(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Everything `git status` would show plus the index bytes: unchanged = untouched. */
function fingerprint(repo: ReturnType<typeof repository>): string {
  return [
    repo.git("status", "--porcelain=v1", "--untracked-files=all"),
    repo.git("rev-parse", "HEAD").trim(),
    digest(join(repo.path, ".git", "index")),
  ].join("\n");
}

describe("captureBaseline", () => {
  it("snapshots staged, unstaged, untracked and deleted files without touching the dispatcher", async () => {
    const repo = repository("baseline-dirty");
    repo.write("tracked.txt", "one\n");
    repo.write("gone.txt", "bye\n");
    repo.write("staged.txt", "s0\n");
    repo.git("add", ".");
    repo.commit("more");
    const head = repo.head();
    // staged edit, unstaged edit, untracked file, deletion
    repo.write("staged.txt", "s1\n");
    repo.git("add", "staged.txt");
    repo.write("tracked.txt", "two\n");
    repo.write("fresh.txt", "new\n");
    rmSync(join(repo.path, "gone.txt"));
    const before = fingerprint(repo);

    const { state, outcome } = await capture(service(), repo.path);

    expect(state).toBe("succeeded");
    expect(outcome).toMatchObject({ carried: true, head });
    expect(outcome?.oid).not.toBe(head);
    const oid = outcome!.oid!;
    // The snapshot is a child of HEAD whose tree holds all four changes.
    expect(repo.git("rev-parse", `${oid}^`).trim()).toBe(head);
    expect(repo.git("show", `${oid}:staged.txt`)).toBe("s1\n");
    expect(repo.git("show", `${oid}:tracked.txt`)).toBe("two\n");
    expect(repo.git("show", `${oid}:fresh.txt`)).toBe("new\n");
    expect(repo.git("ls-tree", "--name-only", oid)).not.toContain("gone.txt");
    // Pinned, and the dispatcher's index, working tree and branch are untouched.
    expect(repo.git("rev-parse", "refs/armadra/baseline/item-1").trim()).toBe(
      oid,
    );
    expect(fingerprint(repo)).toBe(before);
    // No scratch index left behind.
    expect(
      readdirSync(join(repo.path, ".git")).filter((name) =>
        name.startsWith("armadra-carry-"),
      ),
    ).toEqual([]);
  });

  it("answers HEAD for a clean checkout", async () => {
    const repo = repository("baseline-clean");
    const { outcome } = await capture(service(), repo.path);
    expect(outcome).toEqual({
      oid: repo.head(),
      head: repo.head(),
      carried: false,
      reason: "CLEAN",
    });
    expect(repo.git("rev-parse", "refs/armadra/baseline/item-1").trim()).toBe(
      repo.head(),
    );
  });

  it("reuses a snapshot of the same tree and parent", async () => {
    const repo = repository("baseline-reuse");
    repo.write("a.txt", "dirty\n");
    const first = (await capture(service(), repo.path)).outcome!;
    const second = (
      await capture(service(), repo.path, {
        slugs: ["item-2"],
        reuse: [first.oid!],
      })
    ).outcome!;
    expect(second.oid).toBe(first.oid);
    expect(repo.git("rev-parse", "refs/armadra/baseline/item-2").trim()).toBe(
      first.oid,
    );
    // Without the candidate a new commit is made (the timestamp or identity
    // may even match, so only the pin is asserted for the unrelated tree).
    repo.write("b.txt", "other\n");
    const third = (
      await capture(service(), repo.path, {
        slugs: ["item-3"],
        reuse: [first.oid!],
      })
    ).outcome!;
    expect(third.oid).not.toBe(first.oid);
  });

  it("falls back to HEAD while a merge is in progress", async () => {
    const repo = repository("baseline-merging");
    repo.git("checkout", "-q", "-b", "side");
    repo.write("c.txt", "side\n");
    repo.git("add", ".");
    repo.commit("side");
    repo.git("checkout", "-q", "main");
    repo.write("c.txt", "main\n");
    repo.git("add", ".");
    repo.commit("main");
    try {
      repo.git("merge", "side");
    } catch {
      // the conflict is the point
    }
    expect(existsSync(join(repo.path, ".git", "MERGE_HEAD"))).toBe(true);
    const { outcome } = await capture(service(), repo.path);
    expect(outcome).toMatchObject({ carried: false, reason: "IN_PROGRESS" });
    expect(outcome?.oid).toBe(repo.head());
  });

  it("does not carry a pile of untracked files", async () => {
    const repo = repository("baseline-large");
    for (let index = 0; index < 5_001; index += 1) {
      repo.write(`junk/f${index}.txt`, "x");
    }
    const { outcome } = await capture(service(), repo.path);
    expect(outcome).toMatchObject({
      carried: false,
      reason: "UNTRACKED_TOO_LARGE",
    });
  });

  it("carry:false pins HEAD and ignores the changes", async () => {
    const repo = repository("baseline-nocarry");
    repo.write("a.txt", "dirty\n");
    const { outcome } = await capture(service(), repo.path, { carry: false });
    expect(outcome).toMatchObject({
      oid: repo.head(),
      carried: false,
      reason: "NO_CARRY",
    });
  });

  it("refuses a name that is not a plain slug", async () => {
    const repo = repository("baseline-slug");
    await expect(
      capture(service(), repo.path, { slugs: ["../evil"] }),
    ).rejects.toThrow();
  });
});
