/**
 * Sandbox Execution Boundary Abstraction & Local Restricted Runner (Ch06).
 *
 * Production multi-tenant systems swap `LocalRestrictedSandbox` for a MicroVM
 * provider (Firecracker / E2B / Modal / Daytona) behind the same `SandboxProvider`
 * interface—never running untrusted LLM code directly on a shared host kernel.
 */

import { spawn } from "node:child_process";
import path from "node:path";

export interface SandboxExecRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

export interface SandboxExecResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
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
  /** Minimal allowlisted env keys; secrets like API keys are never forwarded. */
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
    this.allowedEnvKeys = new Set(policy.allowedEnvKeys ?? ["PATH", "HOME", "LANG", "NODE_ENV"]);
  }

  async exec(request: SandboxExecRequest): Promise<SandboxExecResult> {
    if (!this.allowedCommands.has(request.command)) {
      throw new Error(
        `Sandbox blocked disallowed command "${request.command}". Allowed: ${[
          ...this.allowedCommands,
        ].join(", ")}`
      );
    }

    const resolvedCwd = path.resolve(this.root, request.cwd ?? ".");
    if (resolvedCwd !== this.root && !resolvedCwd.startsWith(this.root + path.sep)) {
      throw new Error(`Sandbox blocked cwd outside workspace root: "${request.cwd}"`);
    }

    // Strip host secrets (AWS_*, OPENAI_API_KEY, etc.) before spawning child process
    const sanitizedEnv: Record<string, string> = {};
    for (const key of this.allowedEnvKeys) {
      const val = process.env[key];
      if (val !== undefined) sanitizedEnv[key] = val;
    }

    const timeoutMs = request.timeoutMs ?? 10_000;
    const maxBytes = request.maxOutputBytes ?? 32_768;

    return new Promise<SandboxExecResult>((resolve, reject) => {
      const child = spawn(request.command, [...request.args], {
        cwd: resolvedCwd,
        env: sanitizedEnv,
        shell: false, // Prevents shell metacharacter injection
      });

      let stdout = "";
      let stderr = "";
      let totalBytes = 0;
      let truncated = false;
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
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
        if (target === "out") stdout += slice.toString("utf8");
        else stderr += slice.toString("utf8");
      };

      child.stdout.on("data", (d: Buffer) => appendChunk(d, "out"));
      child.stderr.on("data", (d: Buffer) => appendChunk(d, "err"));
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ exitCode: code, stdout, stderr, timedOut, truncated });
      });
    });
  }
}
