/**
 * Floo Sandbox Provider
 *
 * Runs agent commands in an isolated micro-VM on Floo (https://getfloo.com),
 * one sandbox per session, so untrusted code never touches the runtime host
 * and no local Docker daemon or cluster is needed. A sandbox's files live in
 * a Floo workspace; a micro-VM attaches while a command runs.
 *
 * Transport is Floo's sandbox wire API, the same one the published
 * `floo-sandbox` Python SDK speaks: each call is a POST to
 * `/v1/sandbox/<call>` on `https://api.getfloo.com`, signed with a Floo API
 * key (`Authorization: Bearer`, plus the `Floo-Sandbox-Wire` protocol
 * version). The body is one line of JSON arguments followed by any raw bytes
 * the call carries (file content); the answer has the same shape. No SDK
 * dependency is added: the calls this provider needs (`app`, `create`,
 * `run`, `output`, `kill`, `read`, `write`, `children`, `mkdir`,
 * `terminate`) are plain HTTPS.
 *
 * Configuration is by environment, matching the SDK: `FLOO_KEY` (or
 * `FLOO_API_KEY`) holds the API key, `FLOO_ORG_ID` optionally names the org
 * a person's key acts in, and `FLOO_API_URL` overrides the API base. The
 * provider is only registered when a key is present (see sandbox-bootstrap),
 * so selecting `sandbox_provider: "floo"` without one fails loud at resolve
 * time instead of downgrading to local execution.
 */

import { posix } from 'node:path';
import {
  sandboxCapabilities,
  type SandboxProvider,
  type SandboxInstance,
  type EnvironmentConfig,
  type ExecOptions,
  type ExecResult,
} from '@/types/sandbox.js';
import { withAgentIdentity } from './agent-identity.js';
import { canonicalRootRelativePath } from './local-provider.js';

const DEFAULT_API_URL = 'https://api.getfloo.com';
/** Wire protocol version this provider speaks; Floo refuses others by name. */
const WIRE_VERSION = '1';
/** Same reference image the docker backend defaults to, built by Floo. */
const DEFAULT_IMAGE = 'ghcr.io/sandbaseai/sandbase-harness-sandbox:latest';
const WORKDIR = '/workspace';
/** How long one `output` call waits server-side for more command output. */
const OUTPUT_WAIT_SECONDS = 20;
/** Sandbox lifetime when the Environment declares no timeout. */
const DEFAULT_LIFETIME_SECONDS = 24 * 60 * 60;

export interface FlooProviderOptions {
  apiKey?: string;
  orgId?: string;
  apiUrl?: string;
  /** Injectable for tests; defaults to the global fetch. */
  fetchFn?: typeof fetch;
}

/** True when a Floo API key is configured in the environment. */
export function isFlooConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.FLOO_KEY?.trim() || env.FLOO_API_KEY?.trim());
}

interface WireAnswer {
  fields: Record<string, unknown>;
  payload: Buffer;
}

class FlooWireClient {
  private readonly apiKey: string;
  private readonly orgId?: string;
  private readonly apiUrl: string;
  private readonly fetchFn: typeof fetch;
  private appId?: Promise<string>;

  constructor(options: FlooProviderOptions = {}) {
    const apiKey = options.apiKey ?? process.env.FLOO_KEY ?? process.env.FLOO_API_KEY;
    if (!apiKey?.trim()) {
      throw new Error(
        'The floo sandbox provider needs a Floo API key. Set FLOO_KEY (or FLOO_API_KEY) '
          + 'in the runtime environment, or declare a different backend.',
      );
    }
    this.apiKey = apiKey.trim();
    this.orgId = options.orgId ?? process.env.FLOO_ORG_ID?.trim() ?? undefined;
    this.apiUrl = (options.apiUrl ?? process.env.FLOO_API_URL ?? DEFAULT_API_URL).replace(/\/+$/, '');
    this.fetchFn = options.fetchFn ?? fetch;
  }

  /** One wire call: JSON arguments, a newline, then raw payload bytes. */
  async call(
    name: string,
    args: Record<string, unknown> = {},
    payload: Buffer = Buffer.alloc(0),
  ): Promise<WireAnswer> {
    const body = Buffer.concat([Buffer.from(`${JSON.stringify(args)}\n`, 'utf-8'), payload]);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      'Floo-Sandbox-Wire': WIRE_VERSION,
      'Content-Type': 'application/octet-stream',
    };
    if (this.orgId) headers['X-Floo-Org-Id'] = this.orgId;
    let response: Response;
    try {
      response = await this.fetchFn(`${this.apiUrl}/v1/sandbox/${name}`, {
        method: 'POST',
        headers,
        body,
      });
    } catch (error) {
      throw new Error(
        `Floo sandbox call "${name}" could not reach ${this.apiUrl}: `
          + `${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const raw = Buffer.from(await response.arrayBuffer());
    const newline = raw.indexOf(0x0a);
    let fields: Record<string, unknown> = {};
    if (newline >= 0) {
      try {
        fields = JSON.parse(raw.subarray(0, newline).toString('utf-8')) as Record<string, unknown>;
      } catch {
        fields = {};
      }
    }
    if (!response.ok || typeof fields.raised === 'string') {
      const detail = typeof fields.message === 'string'
        ? fields.message
        : raw.toString('utf-8').trim().slice(0, 500) || response.statusText;
      throw new Error(`Floo sandbox call "${name}" failed (${response.status}): ${detail}`);
    }
    return { fields, payload: newline >= 0 ? raw.subarray(newline + 1) : Buffer.alloc(0) };
  }

  /** The Floo app sandboxes are created under, looked up once per process. */
  app(): Promise<string> {
    this.appId ??= this.call('app', { name: 'sandbase-harness', create_if_missing: true })
      .then(({ fields }) => String(fields.app_id));
    return this.appId;
  }
}

export class FlooSandboxProvider implements SandboxProvider {
  readonly type = 'floo';

  readonly capabilities = sandboxCapabilities({
    // Commands run in a micro-VM on Floo's infrastructure, never on this host.
    isolatedExecution: true,
    // Files live in the sandbox's Floo workspace; there is no host path.
    hostFilesystem: false,
    // `resources` maps to the sandbox size (cpu/memory request and limit),
    // rounded up to the smallest Floo size that holds it.
    resourceLimits: true,
    // A `limited` network policy cannot be applied through the runtime's
    // egress proxy from here, so the gap is reported rather than claimed.
    networkPolicyEnforcement: 'none',
  });

  private readonly client: FlooWireClient;

  constructor(options: FlooProviderOptions = {}) {
    this.client = new FlooWireClient(options);
  }

  async provision(sessionId: string, config: EnvironmentConfig): Promise<SandboxInstance> {
    const image = config.image ?? DEFAULT_IMAGE;
    const args: Record<string, unknown> = {
      app_id: await this.client.app(),
      dockerfile: `FROM ${image}\n`,
      timeout: Math.max(config.timeout ?? 0, DEFAULT_LIFETIME_SECONDS),
      name: `sandbase-${sessionId}`.slice(0, 128),
      ...resourceFields(config),
    };
    const { fields } = await this.client.call('create', args);
    const sandboxId = String(fields.sandbox_id);
    const instance = new FlooSandboxInstance(sessionId, sandboxId, this.client);
    // The image may not carry the workspace root the runtime publishes.
    await instance.execute(`mkdir -p ${WORKDIR} /mnt/session/uploads /mnt/session/outputs`);
    return instance;
  }
}

/** Environment `resources` as Floo size fields: [request, limit] pairs. */
function resourceFields(config: EnvironmentConfig): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  const cpu = config.resources?.cpu;
  if (cpu && cpu > 0) fields.cpu = [cpu, Math.max(1, Math.ceil(cpu))];
  const memoryMiB = parseMemoryMiB(config.resources?.memory);
  if (memoryMiB) fields.memory = [memoryMiB, memoryMiB];
  return fields;
}

function parseMemoryMiB(memory: string | undefined): number | undefined {
  if (!memory) return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*([kmg])?b?$/i.exec(memory.trim());
  if (!match) return undefined;
  const value = Number(match[1]);
  const unit = (match[2] ?? 'm').toLowerCase();
  const mib = unit === 'g' ? value * 1024 : unit === 'k' ? value / 1024 : value;
  return Math.max(1, Math.round(mib));
}

class FlooSandboxInstance implements SandboxInstance {
  constructor(
    readonly sessionId: string,
    private readonly sandboxId: string,
    private readonly client: FlooWireClient,
  ) {}

  private ids(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { sandbox_id: this.sandboxId, ...extra };
  }

  async execute(command: string, options?: ExecOptions): Promise<ExecResult> {
    const timeoutMs = options?.timeout ?? 300_000;
    const deadline = Date.now() + timeoutMs;
    let stdout = '';
    let stderr = '';
    let taken = 0;
    try {
      let { fields, payload } = await this.client.call('run', this.ids({
        args: ['/bin/sh', '-c', command],
        workdir: options?.cwd ? flooWorkspacePath(options.cwd) : WORKDIR,
        env: withAgentIdentity(options?.env),
        timeout: Math.ceil(timeoutMs / 1000),
      }));
      const processId = String(fields.process_id);
      for (;;) {
        taken = (typeof fields.after === 'number' ? fields.after : taken)
          + appendChunks(fields, payload, (fd, text) => {
            if (fd === 1) stdout += text; else stderr += text;
          });
        if (fields.ended) {
          return {
            exitCode: typeof fields.returncode === 'number' ? fields.returncode : 1,
            stdout,
            stderr,
            timedOut: Boolean(fields.timed_out),
          };
        }
        if (Date.now() >= deadline) {
          await this.client.call('kill', this.ids({ process_id: processId })).catch(() => undefined);
          return { exitCode: 1, stdout, stderr, timedOut: true };
        }
        ({ fields, payload } = await this.client.call('output', this.ids({
          process_id: processId,
          after: taken,
          seconds: OUTPUT_WAIT_SECONDS,
        })));
      }
    } catch (error) {
      return {
        exitCode: 1,
        stdout,
        stderr: stderr || (error instanceof Error ? error.message : String(error)),
        timedOut: false,
      };
    }
  }

  async writeFile(path: string, content: string | Buffer): Promise<void> {
    const data = typeof content === 'string' ? Buffer.from(content, 'utf-8') : content;
    // `write` creates parent directories, like the docker cp path does.
    await this.client.call('write', this.ids({ path: flooWorkspacePath(path), mode: null }), data);
  }

  async readFile(path: string): Promise<string> {
    const { payload } = await this.client.call('read', this.ids({ path: flooWorkspacePath(path) }));
    return payload.toString('utf-8');
  }

  async listFiles(path: string): Promise<string[]> {
    const root = flooWorkspacePath(path);
    const found: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      let children: Record<string, { is_dir?: boolean }>;
      try {
        const { fields } = await this.client.call('children', this.ids({ path: dir }));
        children = (fields.children ?? {}) as Record<string, { is_dir?: boolean }>;
      } catch {
        return; // A missing directory lists as empty, as the docker backend does.
      }
      for (const [name, entry] of Object.entries(children)) {
        const child = posix.join(dir, name);
        if (entry.is_dir) await walk(child);
        else found.push(child.startsWith(`${WORKDIR}/`) ? child.slice(WORKDIR.length + 1) : child.replace(/^\/+/, ''));
      }
    };
    await walk(root);
    return found.sort();
  }

  async cleanup(): Promise<void> {
    await this.client.call('terminate', this.ids()).catch(() => undefined);
  }
}

/** Decode an answer's `[fd, size]` chunk table against its payload bytes. */
function appendChunks(
  fields: Record<string, unknown>,
  payload: Buffer,
  append: (fd: number, text: string) => void,
): number {
  const chunks = Array.isArray(fields.chunks) ? fields.chunks : [];
  let offset = 0;
  for (const chunk of chunks) {
    if (!Array.isArray(chunk)) continue;
    const [fd, size] = chunk as [number, number];
    append(fd, payload.subarray(offset, offset + size).toString('utf-8'));
    offset += size;
  }
  return chunks.length;
}

export function flooWorkspacePath(path: string): string {
  if (posix.isAbsolute(path)) {
    // Canonical absolute paths name the sandbox's own interior, exactly as
    // in the docker backend; anything else absolute is refused.
    const canonical = canonicalRootRelativePath(path);
    if (canonical !== undefined) return `/${canonical}`;
    throw new Error('Floo sandbox paths must stay inside /workspace or a canonical mount root');
  }
  const parts = path.split(/[\\/]+/).filter(Boolean);
  if (parts.some((part) => part === '..')) {
    throw new Error('Floo sandbox paths must stay inside /workspace or a canonical mount root');
  }
  const normalized = posix.normalize(parts.join('/'));
  if (!normalized || normalized === '.') return WORKDIR;
  return posix.join(WORKDIR, normalized);
}
