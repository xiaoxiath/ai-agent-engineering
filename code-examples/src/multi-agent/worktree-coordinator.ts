/**
 * Git Worktree Isolation Coordinator for Parallel Write Workers (Ch07 & Ch13).
 *
 * BOUNDARY NOTE:
 * Git worktrees prevent concurrent working-tree file collisions across workers,
 * NOT OS-level privilege isolation (all worktrees share `.git` refs/config/hooks).
 * Production untrusted workers must combine worktrees with a Ch06 sandbox.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER = 16 * 1024 * 1024;

export interface WorktreeHandle {
  readonly workerId: string;
  readonly branchName: string;
  readonly worktreePath: string;
  /** Exact base commit SHA captured when the worktree was created. */
  readonly baseSha: string;
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    maxBuffer: GIT_MAX_BUFFER,
  });
  return stdout;
}

function makeUniqueSlug(workerId: string): string {
  const trimmed = workerId.trim();
  if (!trimmed) throw new Error("workerId must be non-empty");
  const slug = trimmed.replace(/[^a-zA-Z0-9_-]/g, "-");
  if (slug === trimmed) return slug;
  const hash = createHash("sha256").update(trimmed).digest("hex").slice(0, 8);
  return `${slug}-${hash}`;
}

export class GitWorktreeCoordinator {
  private readonly repoRoot: string;
  private readonly worktreesBaseDir: string;

  constructor(repoRoot: string, worktreesBaseDir: string) {
    this.repoRoot = path.resolve(repoRoot);
    this.worktreesBaseDir = path.resolve(worktreesBaseDir);
  }

  /** Creates an isolated working directory + dedicated branch from exact `baseRef` SHA. */
  async create(workerId: string, baseRef = "HEAD"): Promise<WorktreeHandle> {
    const safeId = makeUniqueSlug(workerId);
    const branchName = `agent-worker/${safeId}`;
    const worktreePath = path.join(this.worktreesBaseDir, safeId);
    const baseSha = (await runGit(this.repoRoot, ["rev-parse", "--verify", baseRef])).trim();

    await runGit(this.repoRoot, [
      "worktree",
      "add",
      "-b",
      branchName,
      worktreePath,
      baseSha,
    ]);

    return { workerId: safeId, branchName, worktreePath, baseSha };
  }

  /**
   * Returns the complete candidate diff relative to `handle.baseSha`, capturing
   * committed, staged, AND unstaged changes (plus listing any untracked files so
   * newly created tests or modules are never silently missed).
   */
  async diff(handle: WorktreeHandle): Promise<string> {
    const trackedDiff = await runGit(handle.worktreePath, ["diff", handle.baseSha]);
    const untrackedRaw = (
      await runGit(handle.worktreePath, ["ls-files", "--others", "--exclude-standard"])
    ).trim();
    if (!untrackedRaw) return trackedDiff;
    const untrackedHeader = untrackedRaw
      .split(/\r?\n/)
      .map((f) => `+++ untracked: ${f}`)
      .join("\n");
    return `${trackedDiff}${trackedDiff && !trackedDiff.endsWith("\n") ? "\n" : ""}${untrackedHeader}\n`;
  }

  /**
   * Removes the worktree directory and deletes the temporary worker branch cleanly.
   * Each step runs independently so partial prior cleanup does not orphan the branch.
   */
  async cleanup(handle: WorktreeHandle): Promise<void> {
    let removeErr: unknown;
    try {
      await runGit(this.repoRoot, ["worktree", "remove", "--force", handle.worktreePath]);
    } catch (err) {
      removeErr = err;
    }
    try {
      await runGit(this.repoRoot, ["branch", "-D", handle.branchName]);
    } catch (branchErr) {
      if (removeErr) throw removeErr;
      throw branchErr;
    }
  }
}
