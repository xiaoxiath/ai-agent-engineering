/**
 * Git Worktree Isolation Coordinator for Parallel Write Workers (Ch07 & Ch13).
 *
 * When parallel coding workers must edit files concurrently, sharing a single
 * working tree causes silent overwrites and race conditions. Each worker receives
 * its own `git worktree` and branch, and only clean verified diffs merge back.
 */

import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface WorktreeHandle {
  readonly workerId: string;
  readonly branchName: string;
  readonly worktreePath: string;
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], { cwd });
  return stdout.trim();
}

export class GitWorktreeCoordinator {
  private readonly repoRoot: string;
  private readonly worktreesBaseDir: string;

  constructor(repoRoot: string, worktreesBaseDir: string) {
    this.repoRoot = path.resolve(repoRoot);
    this.worktreesBaseDir = path.resolve(worktreesBaseDir);
  }

  /** Creates an isolated working directory + dedicated branch from `baseRef`. */
  async create(workerId: string, baseRef = "HEAD"): Promise<WorktreeHandle> {
    const safeId = workerId.replace(/[^a-zA-Z0-9_-]/g, "-");
    const branchName = `agent-worker/${safeId}`;
    const worktreePath = path.join(this.worktreesBaseDir, safeId);

    await runGit(this.repoRoot, [
      "worktree",
      "add",
      "-b",
      branchName,
      worktreePath,
      baseRef,
    ]);

    return { workerId: safeId, branchName, worktreePath };
  }

  /** Inspects the unified diff inside a worker's isolated worktree before integration. */
  async diff(handle: WorktreeHandle): Promise<string> {
    return runGit(handle.worktreePath, ["diff"]);
  }

  /** Removes the worktree directory and deletes the temporary worker branch cleanly. */
  async cleanup(handle: WorktreeHandle): Promise<void> {
    await runGit(this.repoRoot, ["worktree", "remove", "--force", handle.worktreePath]);
    await runGit(this.repoRoot, ["branch", "-D", handle.branchName]);
  }
}
