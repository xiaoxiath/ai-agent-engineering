/**
 * Sandbox Execution Boundary Abstraction & Local Trusted-Command Wrapper (Ch06).
 *
 * IMPORTANT BOUNDARY:
 * `LocalRestrictedSandbox` is a local developer-mode command wrapper (allowlisted
 * binaries, realpath cwd check, stripped env, process-group timeout/abort kill).
 * Because it still runs under the host OS user/kernel, it is NOT a filesystem or
 * multi-tenant isolation boundary—production untrusted code MUST swap in a
 * MicroVM (Firecracker / E2B) or user-space kernel (gVisor) behind `SandboxProvider`.
 */

import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

export interface SandboxExecRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly signal?: AbortSignal;
}

export interface SandboxExecResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly truncated: boolean;
}

export interface SandboxProvider {
  readonly isolationLevel: "process_restricted" | "gvisor" | "microvm";
  exec(request: SandboxExecRequest): Promise<SandboxExecResult>;
}

export interface LocalSandboxPolicy {
  readonly workspaceRoot: string;
  /** Explicit executable allowlist (never pass raw strings to `/bin/sh -c`). */
  readonly allowedCommands: readonly string[];
  /** Minimal allowlisted env keys; secrets & HOME are omitted by default. */
  readonly allowedEnvKeys?: readonly string[];
}

export class LocalRestrictedSandbox implements SandboxProvider {
  readonly isolationLevel = "process_restricted" as const;
  private readonly root: string;
  private readonly allowedCommands: Set<string>;
  private readonly allowedEnvKeys: Set<string>;

  constructor(policy: LocalSandboxPolicy) {
    this.root = path.resolve(policy.workspaceRoot);
    this.allowedCommands = new Set(policy.allowedCommands);
    // Omit HOME by default to reduce accidental credential-file discovery (~/.aws, ~/.ssh)
    this.allowedEnvKeys = new Set(policy.allowedEnvKeys ?? ["PATH", "LANG", "NODE_ENV"]);
  }

  async exec(request: SandboxExecRequest): Promise<SandboxExecResult> {
    if (!this.allowedCommands.has(request.command)) {
      throw new Error(
        `Sandbox blocked disallowed command "${request.command}". Allowed: ${[
          ...this.allowedCommands,
        ].join(", ")}`
      );
    }

    const canonicalRoot = await realpath(this.root);
    const candidateCwd = path.resolve(canonicalRoot, request.cwd ?? ".");
    const canonicalCwd = await realpath(candidateCwd);
    if (canonicalCwd !== canonicalRoot && !canonicalCwd.startsWith(canonicalRoot + path.sep)) {
      throw new Error(`Sandbox blocked cwd outside workspace root: "${request.cwd}"`);
    }

    // Strip host secrets (AWS_*, OPENAI_API_KEY, etc.) from child environment
    const sanitizedEnv: Record<string, string> = {};
    for (const key of this.allowedEnvKeys) {
      const val = process.env[key];
      if (val !== undefined) sanitizedEnv[key] = val;
    }

    const timeoutMs = Math.max(100, Math.min(request.timeoutMs ?? 10_000, 120_000));
    const maxBytes = Math.max(256, Math.min(request.maxOutputBytes ?? 32_768, 1_048_576));

    if (request.signal?.aborted) {
      return {
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        aborted: true,
        truncated: false,
      };
    }

    return new Promise<SandboxExecResult>((resolve, reject) => {
      const isPosix = process.platform !== "win32";
      const child = spawn(request.command, [...request.args], {
        cwd: canonicalCwd,
        env: sanitizedEnv,
        shell: false, // Prevents shell metacharacter injection
        detached: isPosix, // Enables killing the entire process group on timeout/abort
      });

      const outDecoder = new StringDecoder("utf8");
      const errDecoder = new StringDecoder("utf8");
      let stdout = "";
      let stderr = "";
      let totalBytes = 0;
      let truncated = false;
      let timedOut = false;
      let aborted = false;
      let settled = false;

      const killTree = () => {
        if (child.pid !== undefined) {
          try {
            if (isPosix) process.kill(-child.pid, "SIGKILL");
            else child.kill("SIGKILL");
          } catch {
            try {
              child.kill("SIGKILL");
            } catch {
              // Already exited
            }
          }
        }
        child.stdout.destroy();
        child.stderr.destroy();
      };

      const finish = (exitCode: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        request.signal?.removeEventListener("abort", onAbort);
        stdout += outDecoder.end();
        stderr += errDecoder.end();
        resolve({ exitCode, stdout, stderr, timedOut, aborted, truncated });
      };

      const onAbort = () => {
        aborted = true;
        killTree();
        finish(null);
      };
      request.signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        timedOut = true;
        killTree();
        finish(null);
      }, timeoutMs);

      const appendChunk = (chunk: Buffer, target: "out" | "err") => {
        if (totalBytes >= maxBytes) {
          truncated = true;
          return;
        }
        const remaining = maxBytes - totalBytes;
        const slice = chunk.subarray(0, remaining);
        totalBytes += slice.length;
        if (slice.length < chunk.length) truncated = true;
        if (target === "out") stdout += outDecoder.write(slice);
        else stderr += errDecoder.write(slice);
      };

      child.stdout.on("data", (d: Buffer) => appendChunk(d, "out"));
      child.stderr.on("data", (d: Buffer) => appendChunk(d, "err"));
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        request.signal?.removeEventListener("abort", onAbort);
        reject(err);
      });
      // Resolve on `exit` (after flush) so surviving grandchild pipes cannot hang settlement.
      child.on("close", (code) => finish(code));
      child.on("exit", (code) => {
        if (timedOut || aborted) finish(code);
      });
    });
  }
}
