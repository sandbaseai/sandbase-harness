import type { AgentDefinition } from '@/types/agent.js';
import type { Session, SessionStatus } from '@/types/session.js';
import { parseSqliteTimestamp } from '@/core/db/sqlite-timestamp.js';
import { deserializeBudget } from './session-budget.js';

export interface SessionRow {
  id: string;
  agent_id: string;
  agent_name: string;
  agent_version: number | null;
  agent_definition: string | null;
  loop_engine: string | null;
  environment_id: string;
  status: string;
  title: string | null;
  context_id: string | null;
  resources: string;
  vault_ids: string;
  metadata: string | null;
  archived_at: string | null;
  /** `null` for a session that never had a budget; `'null'` for a removal. */
  budget: string | null;
  sandbox_type: string | null;
  sandbox_state: string | null;
  usage_tokens_in: number;
  usage_tokens_out: number;
  usage_cache_read_tokens: number;
  usage_cache_write_tokens: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export function rowToSession(row: SessionRow): Session {
  return {
    id: row.id,
    agentId: row.agent_id,
    agentName: row.agent_name,
    agentVersion: row.agent_version ?? undefined,
    agentDefinition: row.agent_definition ? JSON.parse(row.agent_definition) as AgentDefinition : undefined,
    loopEngine: row.loop_engine === 'pi' ? 'pi' : 'builtin',
    environmentId: row.environment_id,
    status: row.status as SessionStatus,
    title: row.title ?? undefined,
    contextId: row.context_id ?? undefined,
    resources: JSON.parse(row.resources ?? '[]'),
    vaultIds: JSON.parse(row.vault_ids ?? '[]'),
    metadata: row.metadata ? JSON.parse(row.metadata) : undefined,
    archivedAt: row.archived_at ? parseSqliteTimestamp(row.archived_at) : undefined,
    sandboxType: row.sandbox_type ?? undefined,
    sandboxState: row.sandbox_state ? JSON.parse(row.sandbox_state) : undefined,
    usage: {
      tokensIn: row.usage_tokens_in,
      tokensOut: row.usage_tokens_out,
      cacheReadTokens: row.usage_cache_read_tokens,
      cacheWriteTokens: row.usage_cache_write_tokens,
    },
    budget: deserializeBudget(row.budget),
    createdAt: parseSqliteTimestamp(row.created_at),
    updatedAt: parseSqliteTimestamp(row.updated_at),
    completedAt: row.completed_at ? parseSqliteTimestamp(row.completed_at) : undefined,
  };
}
