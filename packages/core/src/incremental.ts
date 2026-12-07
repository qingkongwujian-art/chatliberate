import type { ConversationSummary } from './types.js';

/**
 * Canonical, transport-neutral view of one conversation listing entry.
 *
 * The incremental backup compares cloud listings with persisted snapshots, so
 * every caller (extension, host, tests) must reduce an API summary to exactly
 * the same fields. `is_archived`/`_archived`, `_projectId`/`gizmo_id` and the
 * camelCase aliases all collapse here; no other field participates in the
 * freshness comparison.
 */
export interface ConversationIndexKey {
  id: string | null;
  title: string | null;
  update_time: number | null;
  create_time: number | null;
  archived: boolean;
  projectId: string | null;
  projectName: string | null;
}

const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const numberOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export function normalizeConversationSummary(
  summary: ConversationSummary | Record<string, unknown> | null | undefined,
): ConversationIndexKey {
  const value = (summary ?? {}) as Record<string, unknown>;
  return {
    id: textOrNull(value.id) ?? textOrNull(value.conversation_id),
    title: textOrNull(value.title),
    update_time: numberOrNull(value.update_time ?? value.updateTime),
    create_time: numberOrNull(value.create_time ?? value.createTime),
    archived: value.archived === true || value.is_archived === true || value._archived === true,
    projectId:
      textOrNull(value.projectId) ??
      textOrNull(value.project_id) ??
      textOrNull(value._projectId) ??
      textOrNull(value.gizmo_id),
    projectName:
      textOrNull(value.projectName) ?? textOrNull(value.project_name) ?? textOrNull(value._projectName),
  };
}

/** Stable alias used by the incremental protocol docs. */
export const conversationIndexKey = normalizeConversationSummary;
