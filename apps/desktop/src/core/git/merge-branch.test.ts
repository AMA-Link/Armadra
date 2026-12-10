import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cleanupFixtures, repository, service, settle } from "./fixture";
import type { MergeBranchOutcome } from "./repository/merge-branch";
import { startOperation } from "./repository/queue";
import type { RepositoryService } from "./repository/service";

/**
 * `mergeBranch`：汇合时把一个成员分支的顶端合进集成检出（设计稿 §4.3）。真 Git。
 */

afterAll(cleanupFixtures);

async function merge(
  repositoryService: RepositoryService,
  root: string,
  targetOid: string,
  branch = "armadra/m1",
): Promise<{ state: string; outcome: MergeBranchOutcome | undefined }> {
  const head = await repositoryService.head(root);
  const snapshot = await startOperation(
    repositoryService,
    root,
    ".",
    { kind: "mergeBranch", targetOid, branch },
    head,
  );
  const done = await settle(repositoryService, snapshot.id);
  return {
    state: done.state,
    outcome: repositoryService.entry(snapshot.id)?.outcome as
      MergeBranchOutcome | undefined,
  };
}

/** main 上有 a.txt；两条分支从同一点分出，各改一个文件。 */
function branches(name: string) {
  const repo = repository(name);
  repo.write("a.txt", "a0\n");
  repo.commit("a");
  const base = repo.head();
  repo.git("checkout", "-q", "-b", "armadra/m1");
  repo.write("m1.txt", "one\n");
  const tip1 = repo.commit("m1");
  repo.git("checkout", "-q", "-b", "armadra/m2", base);
  repo.write("m2.txt", "two\n");
  const tip2 = repo.commit("m2");
  repo.git("checkout", "-q", "main");
  return { repo, base, tip1, tip2 };
}

describe("mergeBranch", () => {
  it("makes a two-parent merge commit on a clean merge", async () => {
    const { repo, base, tip1 } = branches("merge-clean");
    const { state, outcome } = await merge(service(), repo.path, tip1);
    expect(state).toBe("succeeded");
    expect(outcome).toMatchObject({ state: "merged", contained: false });
    const merged = repo.head();
    expect(outcome).toMatchObject({ mergeOid: merged, headOid: merged });
    const parents = repo
      .git("rev-list", "--parents", "-n", "1", "HEAD")
      .trim()
      .split(" ");
    expect(parents.slice(1)).toEqual([base, tip1]);
    expect(repo.git("log", "-1", "--format=%s").trim()).toBe(
      "Merge armadra/m1",
    );
  });

  it("merges a second branch on top, keeping first-parent history", async () => {
    const { repo, tip1, tip2 } = branches("merge-two");
    const first = await merge(service(), repo.path, tip1);
    const second = await merge(service(), repo.path, tip2, "armadra/m2");
    expect(first.outcome?.state).toBe("merged");
    expect(second.outcome?.state).toBe("merged");
    const log = repo
      .git("log", "--first-parent", "--format=%s")
      .trim()
      .split("\n");
    expect(log.slice(0, 2)).toEqual(["Merge armadra/m2", "Merge armadra/m1"]);
    expect(existsSync(join(repo.path, "m1.txt"))).toBe(true);
    expect(existsSync(join(repo.path, "m2.txt"))).toBe(true);
  });

  it("answers contained when the tip is already an ancestor", async () => {
    const { repo, tip1 } = branches("merge-contained");
    await merge(service(), repo.path, tip1);
    const head = repo.head();
    const again = await merge(service(), repo.path, tip1);
    expect(again.outcome).toMatchObject({
      state: "merged",
      mergeOid: null,
      contained: true,
    });
    expect(repo.head()).toBe(head);
  });

  it("lists the conflicting files and aborts, leaving HEAD where it was", async () => {
    const repo = repository("merge-conflict");
    repo.write("a.txt", "a0\n");
    repo.commit("a");
    const base = repo.head();
    repo.git("checkout", "-q", "-b", "armadra/m1");
    repo.write("a.txt", "mine\n");
    const tip1 = repo.commit("m1");
    repo.git("checkout", "-q", "main");
    repo.write("a.txt", "theirs\n");
    const before = repo.commit("main edit");
    expect(base).not.toBe(before);

    const { state, outcome } = await merge(service(), repo.path, tip1);
    expect(state).toBe("succeeded");
    expect(outcome).toMatchObject({
      state: "conflicted",
      files: ["a.txt"],
      headOid: before,
    });
    expect(repo.head()).toBe(before);
    expect(existsSync(join(repo.path, ".git", "MERGE_HEAD"))).toBe(false);
    expect(repo.git("status", "--porcelain").trim()).toBe("");
  });

  it("heals a leftover MERGE_HEAD and a dirty tree before merging", async () => {
    const repo = repository("merge-heal");
    repo.write("a.txt", "a0\n");
    repo.commit("a");
    repo.git("checkout", "-q", "-b", "armadra/m1");
    repo.write("a.txt", "mine\n");
    const tip1 = repo.commit("m1");
    repo.git("checkout", "-q", "main");
    repo.write("a.txt", "theirs\n");
    const before = repo.commit("main edit");
    const tip2 = (() => {
      repo.git("checkout", "-q", "-b", "armadra/m2", "main");
      repo.write("c.txt", "c\n");
      const oid = repo.commit("m2");
      repo.git("checkout", "-q", "main");
      return oid;
    })();
    // 进程死在合并中：MERGE_HEAD 与冲突标记还在，另有一个未跟踪文件。
    expect(() => repo.git("merge", "--no-ff", "--no-edit", tip1)).toThrow();
    expect(existsSync(join(repo.path, ".git", "MERGE_HEAD"))).toBe(true);
    writeFileSync(join(repo.path, "stray.txt"), "x\n");

    const { outcome } = await merge(service(), repo.path, tip2, "armadra/m2");
    expect(outcome).toMatchObject({ state: "merged", contained: false });
    expect(existsSync(join(repo.path, ".git", "MERGE_HEAD"))).toBe(false);
    expect(existsSync(join(repo.path, "stray.txt"))).toBe(false);
    expect(repo.git("rev-parse", "HEAD^1").trim()).toBe(before);
    expect(repo.git("status", "--porcelain").trim()).toBe("");
  });

  it("refuses a target that is not an object id", async () => {
    const { repo } = branches("merge-bad");
    const head = await service().head(repo.path);
    await expect(
      startOperation(
        service(),
        repo.path,
        ".",
        { kind: "mergeBranch", targetOid: "main", branch: "armadra/m1" },
        head,
      ),
    ).rejects.toThrow();
  });
});
