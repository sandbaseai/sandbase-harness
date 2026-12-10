/// <reference types="node" />
/**
 * Sandbox Provider Types
 *
 * Pluggable execution backend interface for running tool commands.
 * Session state machine and Sandbox are separate concerns — the Session
 * owns the control plane (Event_Log, status), the Sandbox owns the
 * execution plane (file system, process execution).
 *
 * Providers declare what they can actually do through `capabilities` rather
 * than letting callers infer it from optional fields. A backend that silently
 * ignores a requested feature (resource limits, snapshots) is worse than one
 * that reports it cannot honor the request, so every capability consumed by
 * the runtime has an explicit bit here.
 */

// ============================================================
// Provider Identity
// ============================================================

/**
 * Sandbox backend identifier.
 *
 * The listed values are the backends this repository ships. The `(string & {})`
 * arm keeps literal autocomplete while allowing an out-of-tree provider to
 * register its own type: the registry — not this union — is the authority on
 * what is actually available at runtime. Unknown types are preserved through
 * configuration normalization and rejected at provision time with a message
 * naming the registered backends (fail loud rather than silently downgrading
 * to local execution).
 */
export type SandboxProviderType =
  | 'local'
  | 'docker'
  | 'kubernetes'
  | 'self_hosted'
  | 'floo'
  // eslint-disable-next-line @typescript-eslint/ban-types
  | (string & {});

/** Backends shipped in this repository, for docs, UI listings, and hints. */
export const SHIPPED_SANDBOX_PROVIDER_TYPES = [
  'local',
  'docker',
  'kubernetes',
  'self_hosted',
  'floo',
] as const;

// ============================================================
// Capabilities
// ============================================================

export interface SandboxCapabilities {
  /**
   * Commands do not run unconfined on the runtime host.
   *
   * `true` covers two shapes: a kernel or container boundary on this machine
   * (docker, kubernetes), and execution on separate infrastructure entirely
   * (the self-hosted worker, whose own hardening is the operator's to
   * configure and is outside this process's knowledge — this bit says the
   * runtime host is not what is exposed, not that the worker is hardened).
   *
   * `false` means commands run as the same OS user on the same machine as the
   * runtime, with only path-level confinement of the file tools: the agent can
   * still read outside the workspace and reach the network.
   */
  isolatedExecution: boolean;

  /**
   * The working directory is a host path the runtime process can read
   * directly (exposed as `SandboxInstance.hostWorkDir`). Required for
   * workspace snapshots.
   */
  hostFilesystem: boolean;

  /**
   * `EnvironmentConfig.resources` limits (memory / CPU) are enforced by the
   * backend. When `false`, a configured limit is not silently honored and the
   * runtime reports the gap instead of pretending it applied.
   */
  resourceLimits: boolean;

  /**
   * Command output can be delivered incrementally rather than only as the
   * buffered result of `execute()`.
   *
   * No backend implements this yet and there is no consumer: tool results reach
   * the model as a single value, so there is nowhere for partial output to go.
   * The bit exists so the gap is visible and declared rather than discovered
   * when someone assumes streaming works; a provider may only set it once the
   * incremental interface exists.
   */
  streamingExec: boolean;

  /**
   * How the backend applies an Environment's `limited` network policy.
   *
   * - `enforced`: sandbox egress can only leave through the policy (for docker,
   *   an `--internal` network whose only reachable peer is the runtime's
   *   allowlist proxy).
   * - `best_effort`: subprocesses receive proxy variables pointing at the
   *   allowlist proxy, but a process that ignores them egresses freely — the
   *   local provider runs on the host with no kernel boundary, so its
   *   enforcement is advisory by construction.
   * - `none`: the backend cannot apply the policy; the runtime reports the gap
   *   rather than claiming the declared limit holds.
   */
  networkPolicyEnforcement: 'enforced' | 'best_effort' | 'none';
}

/**
 * Build a capability set from the bits a provider actually supports.
 *
 * Defaults are deliberately the most conservative answer for every axis, so a
 * provider that forgets to declare a capability is treated as not having it
 * rather than as silently having it.
 */
export function sandboxCapabilities(
  overrides: Partial<SandboxCapabilities> = {},
): SandboxCapabilities {
  return {
    isolatedExecution: false,
    hostFilesystem: false,
    resourceLimits: false,
    streamingExec: false,
    networkPolicyEnforcement: 'none',
    ...overrides,
  };
}

// ============================================================
// Sandbox Provider Interface
// ============================================================

export interface SandboxProvider {
  readonly type: SandboxProviderType;

  /** What this backend can actually do. See {@link SandboxCapabilities}. */
  readonly capabilities: SandboxCapabilities;

  /** Create and initialize a Sandbox instance bound to a session */
  provision(
    sessionId: string,
    config: EnvironmentConfig,
  ): Promise<SandboxInstance>;
}

// ============================================================
// Sandbox Instance Interface
// ============================================================

export interface SandboxInstance {
  readonly sessionId: string;

  /** Execute a shell command */
  execute(command: string, options?: ExecOptions): Promise<ExecResult>;

  /**
   * Write a file, named relative to the sandbox root or by a canonical
   * in-sandbox path such as `/workspace/...` or `/mnt/session/...`.
   *
   * Each backend honours that spelling to the extent its own confinement allows,
   * so a canonical path is not portable: the local backend maps the canonical
   * roots into its sandbox directory, docker serves them verbatim inside the
   * container and refuses any other absolute path, kubernetes accepts a path
   * under its `/workspace` and refuses the upload root, and a self-hosted
   * worker decides for itself. The relative spelling is the one every backend
   * accepts.
   */
  writeFile(path: string, content: string | Buffer): Promise<void>;

  /** Read a file (same path spelling as {@link writeFile}). */
  readFile(path: string): Promise<string>;

  /**
   * List every file under `path`, recursively.
   *
   * The result is relative to the sandbox root with `/` separators, so a sandbox
   * holding `/mnt/session/outputs/report.md` answers `listFiles` for that
   * directory with `mnt/session/outputs/report.md` — a path this interface's
   * `readFile` accepts back. Callers must not assume bare child names: the
   * in-process providers answer with root-relative paths. A `self_hosted` worker
   * answers with whatever spelling its operator implemented, and reading an entry
   * as root-relative first, then as a name under the directory, is what the
   * session-output collector does to handle both.
   */
  listFiles(path: string): Promise<string[]>;

  /**
   * Local host path of the working directory. Present only when the provider
   * declares `hostFilesystem`; undefined for backends whose file system isn't
   * directly host-accessible (docker, kubernetes, self-hosted worker). Used
   * for workspace snapshots (R9.11).
   */
  readonly hostWorkDir?: string;

  /**
   * Environment variables a process spawned on the runtime host *for this
   * session* should receive so its HTTP(S) egress crosses the session's
   * network policy (an Environment `limited` policy for backends whose
   * enforcement is the runtime's egress proxy).
   *
   * Present only when the Environment declared a limited policy. The sandbox's
   * own command channel applies these itself; this copy exists for the
   * runtime-spawned processes the sandbox cannot reach, chiefly stdio MCP
   * servers. A backend with no egress boundary (kubernetes, self-hosted)
   * leaves it unset rather than fabricating one.
   */
  readonly egressEnvironment?: Record<string, string>;

  /**
   * Register placeholder substitutions on the session's egress boundary.
   *
   * A credential injected into a process environment travels as an opaque
   * token; the backend that owns a real egress boundary substitutes the real
   * value on the wire when the request's destination is inside the
   * credential's own host scope. Providers without a boundary leave the
   * method unset — callers must not assume placeholders are substituted.
   */
  configureEgressSubstitutions?(substitutions: readonly EgressSubstitution[]): void;

  /** Release all resources (remove working directory, kill processes) */
  cleanup(): Promise<void>;
}

/**
 * One placeholder→secret mapping the egress boundary may materialize.
 *
 * `allowedHosts` scopes where the real value may appear on the wire, in the
 * credential's own `allowed_hosts` pattern vocabulary; absent or null means
 * the credential's network policy places no host restriction.
 */
export interface EgressSubstitution {
  placeholder: string;
  value: string;
  allowedHosts?: readonly string[] | null;
}

// ============================================================
// Execution Options & Result
// ============================================================

export interface ExecOptions {
  /** Timeout in milliseconds (default: 300000 = 5 minutes) */
  timeout?: number;
  /** Working directory (relative to sandbox root) */
  cwd?: string;
  /** Additional environment variables */
  env?: Record<string, string>;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

// ============================================================
// Environment Configuration
// ============================================================

export interface EnvironmentConfig {
  name: string;
  /** The official CMA hosting declaration when one was written (`cloud` /
   * `self_hosted`). Resolution keeps it alongside the effective provider. */
  type?: string;
  sandbox_provider: SandboxProviderType;
  /** Default timeout in seconds (default: 300) */
  timeout?: number;
  /** Resource limits. Honored only by providers declaring `resourceLimits`. */
  resources?: {
    memory?: string; // e.g. '512m'
    cpu?: number; // e.g. 1.0
  };
  /** Workspace snapshot configuration */
  snapshot?: {
    enabled: boolean;
    interval_seconds?: number;
  };
  /** Container image (docker and kubernetes providers) */
  image?: string;
  /**
   * The normalized network policy (`config.network`, local spelling).
   *
   * Providers read `type === 'limited'` to decide whether egress needs a
   * boundary; the normalization rules live in
   * `core/config/environment-network.ts`.
   */
  network?: {
    type: 'limited' | 'unrestricted';
    allowed_hosts: string[];
    allow_mcp_server_network_access: boolean;
    allow_package_manager_network_access: boolean;
  } & Record<string, unknown>;
  /**
   * Declared packages (`config.packages`), in the stored spelling the
   * Environment row carries. Both the published per-manager object
   * (`{ pip: [...] }`) and the local `{manager, package}` array reach this
   * field; `core/sandbox/package-installer.ts` normalizes either into
   * `manager → package[]` at provisioning. Absent means no install phase.
   */
  packages?: Record<string, unknown> | Array<{ manager?: unknown; package?: unknown }>;
  /** Kubernetes-specific settings (kubernetes provider only) */
  kubernetes?: KubernetesEnvironmentConfig;
}

export interface KubernetesEnvironmentConfig {
  /** Namespace the session Pod is created in (default: 'default') */
  namespace?: string;
  /** kubeconfig context name; omit to use the current context */
  context?: string;
  /** Explicit kubeconfig path; omit to use the default resolution chain */
  kubeconfig?: string;
  /** ServiceAccount for the session Pod */
  service_account?: string;
  /** Extra labels applied to the session Pod */
  labels?: Record<string, string>;
}
