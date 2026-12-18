# Chapter 6: Sandbox, Execution-Domain Isolation, and Credential Egress

A data analyst uploads a CSV. The agent reads the header, writes a script, and runs it inside a container. A line in the header influences what the script does. The container has a production database URL, a model API key, and an outbound network route. Everything needed to disclose both credentials is already inside the container. The host kernel can behave exactly as designed throughout the incident. *(Illustrative scenario.)*

A sandbox design must answer two separate questions. What can code inside this environment do to its neighbors? What can it ask a trusted service to do on its behalf? Giving each run a private kernel helps with the first question. The second requires a decision at every point where authority changes hands.

## 6.1 Start with the capabilities the job needs

Code execution has a real payoff. A short program can join paginated results, filter thousands of rows, and return a dozen useful records to the model. Anthropic's work on code execution with MCP and Cloudflare's Code Mode illustrate the savings. In the latter example, two operations, search and execute, expose more than 2,500 endpoints through roughly 1,000 tokens of interface description.

The same program can misinterpret a path, allocate memory without bound, or follow instructions embedded in a document. OWASP classifies unexpected code execution as ASI05. The combination of private data, untrusted content, and external communication deserves particular scrutiny. A model sees instructions and data in one context. Enforce the distinction outside that context, even when the model wrote every line of the program itself.

For general Linux workloads, compare three levels of isolation. For a small computation with no operating system dependencies, consider a separate runtime option.

| Execution environment | What enforces the boundary | Good fit | Cost or limit |
|---|---|---|---|
| Restricted host process | Application checks, optionally backed by kernel policy | Trusted local development | Same host kernel and, for a plain wrapper, the caller's user privileges |
| gVisor | The Sentry application kernel handles most Linux system calls in user space | Containers on hosts without nested virtualization, including suitable GPU workloads | Measure small-file I/O and check uncommon kernel features |
| MicroVM | A separate guest kernel, hardware virtualization, and a small virtual machine monitor | General-purpose, mutually untrusted Linux sessions | Requires appropriate hosts, images, networking, and device support |
| V8 isolate | Engine heap isolation and explicit runtime bindings | Short JavaScript, TypeScript, or WebAssembly computations | No general POSIX environment by default. Engine and JIT defects remain relevant |

Ordinary Linux containers use namespaces to separate views of resources and cgroups to account for consumption. Their processes still reach a shared kernel. A local tool can add Linux controls such as Bubblewrap, Landlock, and seccomp, or use Seatbelt on macOS. A useful developer workflow classifies commands as allow, ask, or deny, tries permitted work under restrictions first, then requests approval for the specific additional capability a blocked operation needs. Keep the preconditions and limits of a local OS sandbox clear (detailed in Anthropic's Dec 2026 Claude Code playbook, Appendix B): command-text rules alone miss a compromised `npm test` dependency reading `.env` or SSH keys at runtime, whereas enabling the local sandbox enforces **explicit `Read(.env)` deny rules** at the OS level for child processes (blocking `.env` still requires those deny rules; SSH keys are blocked by default except in some desktop sessions and older versions, so keep `Read(~/.ssh/**)`). Strict local settings—`allowUnsandboxedCommands: false` (no unsandboxed retry), `failIfUnavailable: true` (refuse to start without the sandbox), and explicit `mode: "deny"` entries under `sandbox.credentials.envVars` to strip exported shell tokens—still catch mistakes rather than form a hard security boundary: the sandbox wraps shell commands only (leaving host file tools, MCP servers, and local hooks outside it), a cloned repo's `.claude/settings.json` can weaken or disable local sandbox settings, and the session still runs on a developer laptop holding personal files.

Firecracker uses KVM and a small virtual device model to make a private Linux kernel practical for short sessions. The guest can have root privileges while KVM and the monitor remain part of the host's trusted computing base. Keep both patched. Cloud Hypervisor and VM-backed container systems such as Kata offer related deployment choices. A V8 isolate sits on a different branch of this decision tree. Removing the shell and native extensions changes the workload and the components you must trust. Keep additional process isolation where tenants share infrastructure.

## 6.2 Choose how long state should survive

The following platform comparison reflects the book's [reference snapshot](../../appendix/appendix-b-references.md). Verify the specific deployment tier when selecting an isolation boundary.

| Option | Isolation and state | Choose it when |
|---|---|---|
| E2B | Firecracker, disk and memory pause/resume subject to retention | A CPU job waits for human approval with expensive state in memory |
| Modal Sandboxes | gVisor, mounted volumes and snapshots | GPU access matters more than a separate guest kernel |
| Daytona | OCI workspaces or an explicit VM tier with a private kernel | Reuse development dependencies or select a VM for stronger isolation and suspension |
| Fly.io Sprites | Firecracker, persistent disk, idle suspension and filesystem checkpoints | A long coding session needs frequent rollback |
| Turso AgentFS | SQLite stores files, key-value state and audit history with copy-on-write forks | Local experiments need portable, queryable state. Supply compute isolation separately |
| Self-managed hybrid | Separate MicroVM CPU and gVisor GPU pools | Private network and audit requirements justify dedicated operators |

> **Engineering note:** Destroy single-use conversion and evaluation environments after each job. For long waits, give suspended snapshots an explicit expiration time. Handle failed suspension and failed memory restore separately. A usable disk checkpoint may let a fresh process reconstruct the job. For iterative development, keep a session workspace and its build cache, but bind both to a tenant and privilege level. Startup files, hooks, and build scripts survive along with the useful artifacts. Rebuild from a clean image after risky input or before changing trust levels.

## 6.3 Keep credentials outside the sandbox

A secret-free sandbox still needs a way to fetch private dependencies. Put the real credentials in an egress proxy and make it the only path to the authorized service.

Start with default-deny networking. A local conversion needs no external interface. A dependency install might need a single controlled mirror. Deny direct access to private networks and instance metadata services. Grant no general route around the proxy.

For an authenticated HTTPS call, give the sandbox a run-bound placeholder with no independent upstream authority. A TLS-terminating egress proxy accepts the connection using a certificate authority trusted by the sandbox and verifies the upstream server's certificate on a separate connection. A transparent CONNECT tunnel leaves the headers encrypted and cannot perform credential injection.

The proxy checks the authenticated task identity, method, destination host, path, resource, parameters, and quota. Reading a repository and deleting it can use the same URL. Only after authorization does the proxy substitute the real credential. Reject unvalidated redirects. Keep redacted decision metadata for audit and exclude secrets and sensitive bodies. Review the permitted data flow as carefully as the destination. An authorized write can still disclose private data.

Hosted cloud coding sessions increasingly apply this split in product form: Claude Code cloud environments separate plain `Environment variables` (readable by the agent; test/config values only) from **`Network secrets`** (real API keys injected *after* requests leave the container so the agent never sees the secret; Appendix B, Dec 2026). Note the enterprise compliance boundary too: that same Dec 2026 playbook notes that hosted cloud sessions do not work with direct API keys, third-party cloud providers, Zero Data Retention (ZDR), or customer-managed encryption keys (CMEK), with self-hosted environments still in beta. Regulated enterprises therefore still need the self-managed MicroVM + TLS-terminating egress proxy architecture in this chapter alongside the protocol-native gateways in [Chapter 12](./ch12-production-platform.md).

Apply the same discipline to files. Copy inputs or mount them read-only, collect outputs in a separate directory, and check canonical paths, types, and sizes before importing results. Reject symbolic links. Enforce wall time, CPU, memory, disk writes, and output budgets from outside the guest. A runaway program should exhaust its own allocation without taking down the scheduler.

## 6.4 Isolate execution domains cleanly

> **Engineering note:** Within one run, separate the process that interprets content, the process that operates privileged tools, and the service that owns credentials. [Chapter 12](./ch12-production-platform.md) divides a cloud service into Connection, Orchestration, and Execution planes for scaling and recovery. This division answers a different question: which resources can each participant in a single execution see?

![Execution-Domain Tripartite Isolation](../../assets/diagrams-en/en-ch06-tripartite-isolation.svg)

| Resource | Agent domain | Tool/MCP domain | Remote Credential Proxy domain |
|---|---|---|---|
| Workspace | Read and write | Only required paths | No mount |
| Model channel and session files | Controlled access | Hidden | No access needed |
| Offline dependency cache | Read-only or copy-on-write | Hidden | No access needed |
| Platform publishing tools | Hidden | Read-only mount as needed | No local tools needed |
| Long-lived credentials and public writes | None | Run token only | Exclusive authority |

Sibling namespaces can separate process visibility, networks, environments, capabilities, and mounts. They still share a kernel and portions of the workspace. Place them inside a stronger outer boundary when tenants require it.

Open the proxy's run context before starting the sandbox. To close it, refuse new requests first, then drain admitted writes before committing terminal state. A local timeout only limits waiting. Resolve any uncertain remote outcome against the service's records. Accept publication receipts from the proxy and its private manifest. A success marker in a writable workspace proves only that someone could write a file.

Publish hash-named assets first, verify them, and write the entry manifest last. This reduces the time during which a reader can encounter partial results. For an atomic switch, use immutable version paths and a conditional update of the entry pointer. Coordinate that update with the [durable commit](./ch08-control-plane-and-durability.md).

> **Field note (Keith):** Consider a read-only inbox assistant whose dispatch token can assign arbitrary jobs to a workstation with full disk and messaging privileges. The workstation can become a confused deputy. Count delegated authority when reviewing a service. Expose narrow read operations to the inbox, and have a trusted controller obtain a single-use approval bound to the exact write parameters.

## 6.5 Make the execution boundary explicit

The reference [sandbox runner](../../code-examples/src/sandbox/sandbox-runner.ts) exposes the provider's isolation level so admission code can reject an unsuitable deployment before accepting work. For example, a service that requires a private guest kernel can reject any provider whose `isolationLevel` differs from `"microvm"`. The interface supplies the declaration. Deployment policy must enforce it.

```ts
export interface SandboxProvider {
  readonly isolationLevel: "process_restricted" | "gvisor" | "microvm";
  exec(request: SandboxExecRequest): Promise<SandboxExecResult>;
}
```

`LocalRestrictedSandbox` checks the executable allowlist, resolves both root and working directory with `realpath`, and accepts equality or a prefix ending in the path separator. This excludes a similarly named sibling directory. It passes an argument array with `shell: false` and copies only approved environment keys, defaulting to `PATH`, `LANG`, and `NODE_ENV`. It omits `HOME` by default.

> **Scope boundary:** This is a trusted-command wrapper for a controlled local machine. It provides no filesystem jail or multi-tenant security boundary. The working directory check does not constrain paths opened by the program. An interpreter or package script still runs with the host user's authority. Supply a suitable isolated provider for untrusted code and enforce egress independently.

A subtler failure concerns completion. A grandchild can inherit the output pipes and keep them open after its parent exits. On POSIX the runner spawns a detached process group. Both timeout and cancellation call the same helper.

```ts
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
```

The negative process ID (PID) targets the group. The fallback targets only the child. The runner settles once, clears the timer, removes the abort listener, and distinguishes `aborted` from `timedOut`. Time limits range from 100 ms to 120 seconds. Standard output and error share a byte budget of 256 bytes to 1 MiB, defaulting to 32,768 bytes. Separate UTF-8 decoders preserve characters split across ordinary chunks. A hard byte cutoff can still split a character. Treat `truncated` as a reason to request a smaller result.

For watch processes, use a persistent pseudoterminal with an ID, bounded scrollback, reconnection, and explicit process cleanup. Keep large logs on disk. Exercise the one-shot path in the [runtime tests](../../code-examples/tests/sandbox-multiagent-runtime.test.ts) by cancelling a process with descendants and checking that the caller returns promptly. Test directory rejection and output truncation independently. Each assertion covers a different promise the provider makes.

---

## Verify Locally & References

- Run sandbox confinement, process-group `SIGKILL`, and output truncation tests: `cd code-examples && npm ci && npm test`
- Continue to [Chapter 7: Multi-Agent Orchestration, Subagents, and Git Worktrees](./ch07-multi-agent-and-worktrees.md) · Canonical sources: [Appendix B (150 Primary References)](../../appendix/appendix-b-references.md)
