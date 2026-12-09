import type {
  ChatGPTMessage,
  Conversation,
  ConversationSummary,
  ExportOptions,
  ExportProgressEvent,
  ExportResult,
  FileReference,
  ProjectInfo,
} from './types.js';
import {
  createHeaders,
  fetchWithRetry,
  getApiBase,
  Throttle,
} from './auth.js';
import type { ChatGPTSession } from './types.js';
import { countBranches } from './branches.js';
import {
  buildExportIndexMarkdown,
  conversationToMarkdown,
  extractFileReferences,
  markdownExportPath,
} from './formatter.js';

const CONVERSATIONS_PER_PAGE = 28;

/**
 * Decide which indexed conversations to actually download: restrict to
 * `conversationIds` when given, then drop anything already saved (`skipIds`)
 * so a resumed export only fetches what's missing. Pure — unit-testable.
 */
export function selectConversationsToDownload(
  index: ConversationSummary[],
  opts: { conversationIds?: string[]; skipIds?: Iterable<string> } = {},
): ConversationSummary[] {
  let selected = index;
  if (opts.conversationIds?.length) {
    const idSet = new Set(opts.conversationIds);
    selected = selected.filter((c) => idSet.has(c.id));
  }
  const skip = new Set(opts.skipIds ?? []);
  if (skip.size) {
    selected = selected.filter((c) => !skip.has(c.id));
  }
  return selected;
}

export async function exportAllConversations(
  session: ChatGPTSession,
  options: ExportOptions = {},
): Promise<ExportResult> {
  const {
    includeArchived = true,
    includeProjects = true,
    downloadFiles = true,
    downloadImages = true,
    throttleMs = 1500,
    onProgress,
    signal,
    conversationIds,
    skipIds,
    onConversationDownloaded,
  } = options;

  const throttle = new Throttle(throttleMs);
  const emit = (event: ExportProgressEvent) => onProgress?.(event);

  const index: ConversationSummary[] = [];
  const conversations: Conversation[] = [];
  const files = new Map<string, Uint8Array>();
  const fileMeta = new Map<string, { contentType: string; fileName?: string }>();

  emit({ phase: 'indexing', message: 'Indexing conversations…' });

  try {
    await indexConversations(session, index, { includeArchived, includeProjects }, throttle, emit, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    // Preserve already discovered chats, but make incomplete scope explicit.
    emit({ phase: 'error', message: `Incomplete index: ${(error as Error).message}` });
  }

  const toDownload = selectConversationsToDownload(index, { conversationIds, skipIds });

  emit({
    phase: 'downloading',
    message: `Downloading ${toDownload.length} conversations…`,
    total: toDownload.length,
    current: 0,
  });

  let branchCount = 0;
  let archivedCount = 0;
  let projectCount = 0;

  for (let i = 0; i < toDownload.length; i++) {
    if (signal?.aborted) throw new Error('Export cancelled');

    const summary = toDownload[i];
    await throttle.wait();

    try {
      const conv = await fetchConversation(session, summary.id);
      if (summary._projectId || summary._projectName) {
        conv._projectId = summary._projectId;
        conv._projectName = summary._projectName;
        if (!conv.gizmo_id && summary._projectId) conv.gizmo_id = summary._projectId;
      }
      if (summary._archived) conv.is_archived = true;
      conversations.push(conv);
      branchCount += countBranches(conv);
      if (summary._archived) archivedCount++;
      if (summary._projectId) projectCount++;

      emit({
        phase: 'downloading',
        message: `Downloaded: ${summary.title ?? summary.id}`,
        current: i + 1,
        total: toDownload.length,
        conversationId: summary.id,
      });

      const convFiles = new Map<string, Uint8Array>();
      const convFileMeta = new Map<string, { contentType: string; fileName?: string }>();

      if (downloadFiles) {
        const refs = extractFileReferences(conv).filter((ref) => {
          if (ref.type === 'image') return downloadImages;
          return true;
        });

        for (const ref of refs) {
          const cached = files.get(ref.fileId);
          if (cached) {
            // Already downloaded for an earlier conversation — reuse for this
            // conversation's resume payload so it stays self-contained.
            convFiles.set(ref.fileId, cached);
            const meta = fileMeta.get(ref.fileId);
            if (meta) convFileMeta.set(ref.fileId, meta);
            continue;
          }
          await throttle.wait();
          try {
            const downloaded = await downloadFile(session, ref);
            if (downloaded && 'data' in downloaded) {
              const meta = { contentType: downloaded.contentType, fileName: downloaded.fileName };
              files.set(ref.fileId, downloaded.data);
              fileMeta.set(ref.fileId, meta);
              convFiles.set(ref.fileId, downloaded.data);
              convFileMeta.set(ref.fileId, meta);
            } else {
              const reason = downloaded && 'unavailable' in downloaded ? ` (${downloaded.reason})` : '';
              emit({ phase: 'error', message: `File unavailable: ${ref.fileId}${reason}`, conversationId: summary.id, fileId: ref.fileId });
            }
          } catch (error) {
            emit({ phase: 'error', message: `File failed: ${ref.fileId} — ${(error as Error).message}`, conversationId: summary.id, fileId: ref.fileId });
          }
        }
      }

      if (onConversationDownloaded) {
        await onConversationDownloaded({ conversation: conv, files: convFiles, fileMeta: convFileMeta });
      }
    } catch (error) {
      emit({
        phase: 'error',
        message: `Failed: ${summary.title ?? summary.id} — ${(error as Error).message}`,
        conversationId: summary.id,
      });
    }
  }

  emit({ phase: 'complete', message: 'Export complete', current: conversations.length, total: toDownload.length });

  return {
    conversations,
    files,
    fileMeta,
    index: toDownload,
    stats: {
      conversationCount: conversations.length,
      fileCount: files.size,
      branchCount,
      archivedCount,
      projectCount,
    },
  };
}

export interface ConversationIndexPage {
  items: ConversationSummary[];
  total: number | null;
  has_more: boolean;
}

/**
 * Fetch one page of the ordinary or archived conversation listing.
 * Returns freshly allocated summaries so callers may annotate them freely.
 */
export async function fetchConversationIndexPage(
  session: ChatGPTSession,
  options: { offset?: number; limit?: number; archived?: boolean } = {},
): Promise<ConversationIndexPage> {
  const { offset = 0, limit = 100, archived = false } = options;
  if (!Number.isInteger(offset) || offset < 0) throw new Error('Invalid conversation index offset');
  if (!Number.isInteger(limit) || limit < 1) throw new Error('Invalid conversation index limit');

  const url = `${getApiBase()}/conversations?offset=${offset}&limit=${limit}&order=updated&is_archived=${archived}`;
  const response = await fetchWithRetry(url, { headers: createHeaders(session) });
  const data = await response.json();

  if (!Array.isArray(data.items) || data.items.some((item: ConversationSummary) => !item?.id)) {
    throw new Error('Unexpected conversations index response');
  }
  const items: ConversationSummary[] = data.items.map((item: ConversationSummary) => ({ ...item }));
  const total = typeof data.total === 'number' ? data.total : null;
  const has_more = typeof data.has_more === 'boolean'
    ? data.has_more
    : total !== null
      ? offset + items.length < total
      : items.length === limit;
  return { items, total, has_more };
}

async function indexConversations(
  session: ChatGPTSession,
  index: ConversationSummary[],
  opts: { includeArchived: boolean; includeProjects: boolean },
  throttle: Throttle,
  emit: (e: ExportProgressEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const seen = new Set<string>();

  for (const archived of [false, ...(opts.includeArchived ? [true] : [])]) {
    let offset = 0;
    let hasMore = true;
    const pageIds = new Set<string>();

    while (hasMore) {
      if (signal?.aborted) throw new Error('Export cancelled');
      await throttle.wait();

      const { items, has_more: pageHasMore } = await fetchConversationIndexPage(session, {
        offset,
        limit: CONVERSATIONS_PER_PAGE,
        archived,
      });
      if (items.some((item) => pageIds.has(item.id))) throw new Error('Repeated conversation page; index changed or pagination failed');
      for (const item of items) {
        pageIds.add(item.id);
        if (!seen.has(item.id)) {
          seen.add(item.id);
          index.push({ ...item, _archived: archived });
        }
      }

      emit({
        phase: 'indexing',
        message: `Found ${index.length} conversations…`,
        current: index.length,
      });

      offset += items.length;
      hasMore = pageHasMore;
      if (hasMore && !items.length) throw new Error('Empty conversation page before end of index');
    }
  }

  if (opts.includeProjects) {
    await throttle.wait();
    const projects = await fetchProjects(session);

    for (const project of projects) {
      if (signal?.aborted) throw new Error('Export cancelled');

      let cursor: string | null = null;
      let hasMore = true;

      while (hasMore) {
        await throttle.wait();
        const { items, nextCursor } = await fetchProjectConversationPage(session, project.id, cursor);

        for (const item of items) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            index.push({
              ...item,
              _projectName: project.name,
              _projectId: project.id,
            });
          } else {
            const existing = index.find((summary) => summary.id === item.id);
            if (existing) {
              existing._projectName = project.name;
              existing._projectId = project.id;
            }
          }
        }

        if (nextCursor && nextCursor === cursor) throw new Error(`Repeated project cursor: ${project.id}`);
        if (nextCursor && !items.length) throw new Error(`Empty project conversation page before end: ${project.id}`);
        cursor = nextCursor;
        hasMore = Boolean(nextCursor);
      }
    }
  }
}

export async function fetchConversation(
  session: ChatGPTSession,
  conversationId: string,
): Promise<Conversation> {
  const url = `${getApiBase()}/conversation/${conversationId}`;
  const response = await fetchWithRetry(url, { headers: createHeaders(session) });
  return response.json();
}

export async function fetchProjects(session: ChatGPTSession): Promise<ProjectInfo[]> {
  const projects = new Map<string, ProjectInfo>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const params = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
    const response = await fetchWithRetry(`${getApiBase()}/gizmos/snorlax/sidebar${params}`, { headers: createHeaders(session) });
    const data = await response.json();
    if (!Array.isArray(data.items)) throw new Error('Unexpected projects index response');
    for (const item of data.items) {
      const gizmo = item.gizmo ?? item;
      if (!gizmo?.id || !gizmo?.display?.name) throw new Error('Unexpected project entry');
      projects.set(gizmo.id, { id: gizmo.id, name: gizmo.display.name });
    }
    cursor = data.next_cursor ?? data.cursor ?? null;
    if (data.has_more === false) cursor = null;
    if (data.has_more && !cursor) throw new Error('Project index has more entries without a cursor');
    if (cursor) {
      if (cursors.has(cursor)) throw new Error('Repeated projects index cursor');
      cursors.add(cursor);
    }
  } while (cursor);
  return [...projects.values()];
}

export async function fetchProjectConversationPage(
  session: ChatGPTSession,
  projectId: string,
  cursor: string | null = null,
): Promise<{ items: ConversationSummary[]; nextCursor: string | null }> {
  const params = new URLSearchParams({ limit: '50' });
  if (cursor) params.set('cursor', cursor);

  const url = `${getApiBase()}/gizmos/${projectId}/conversations?${params}`;
  const response = await fetchWithRetry(url, { headers: createHeaders(session) });
  const data = await response.json();

  if (!Array.isArray(data.items) || data.items.some((item: ConversationSummary) => !item.id)) throw new Error('Unexpected project conversations response');
  let nextCursor = data.next_cursor ?? data.cursor ?? null;
  if (data.has_more === false) nextCursor = null;
  if (data.has_more && !nextCursor) throw new Error('Project conversations have more entries without a cursor');
  return {
    // Keep every listing field (archive/project annotations included) and stamp
    // the project id so incremental planning sees the same scope identity.
    items: data.items.map((item: ConversationSummary) => ({
      ...item,
      id: item.id,
      _projectId: (item as unknown as Record<string, unknown>)._projectId ?? projectId,
    })),
    nextCursor: data.has_more === false ? null : nextCursor,
  };
}

export type FileDownloadResult =
  | { data: Uint8Array; contentType: string; fileName?: string }
  | { unavailable: true; reason: string };

function permanentFailureReason(error: unknown): string | null {
  const candidate = error as { status?: number; noRetry?: boolean } | null;
  if (candidate && (candidate.status === 404 || candidate.status === 410)) return `http-${candidate.status}`;
  // `noRetry` marks a 404 surfaced by fetchWithRetry.
  if (candidate && candidate.noRetry === true) return 'not-found';
  return null;
}

export async function downloadFile(
  session: ChatGPTSession,
  ref: FileReference,
): Promise<FileDownloadResult> {
  const sandbox = ref.metadata?.sandboxPath;
  const metaUrl = typeof sandbox === 'string'
    ? `${getApiBase()}/conversation/${encodeURIComponent(ref.conversationId)}/interpreter/download?${new URLSearchParams({ message_id: String(ref.metadata?.messageId ?? ''), sandbox_path: sandbox })}`
    : `${getApiBase()}/files/download/${encodeURIComponent(ref.fileId)}?conversation_id=${encodeURIComponent(ref.conversationId)}&inline=false`;
  let meta: Record<string, unknown>;
  try {
    const metaResponse = await fetchWithRetry(metaUrl, { headers: createHeaders(session) });
    meta = await metaResponse.json();
  } catch (error) {
    const permanent = permanentFailureReason(error);
    if (permanent) return { unavailable: true, reason: permanent };
    throw error;
  }

  // A missing/failed metadata payload or a 404/410 download is permanent: the
  // file will never be downloadable, so callers must stop retrying it. Unknown
  // metadata states stay retryable (the next run repairs them).
  const status = typeof meta.status === 'string' ? meta.status : null;
  if (status !== 'success') {
    if (status === null || status === 'failed' || status === 'error' || status === 'not_found') {
      return { unavailable: true, reason: status ? `metadata-${status}` : 'metadata-missing' };
    }
    throw new Error(`File metadata status: ${status}`);
  }
  if (!meta.download_url) return { unavailable: true, reason: 'download-url-missing' };

  // Only send the Bearer token to the ChatGPT API origin. download_url often
  // points at a pre-signed (SAS) URL on files.oaiusercontent.com / Azure Blob,
  // where the token is redundant and would leak the session JWT onto a
  // cross-origin request.
  const downloadUrl = new URL(String(meta.download_url), getApiBase());
  const apiOrigin = new URL(getApiBase()).origin;
  const headers = downloadUrl.origin === apiOrigin ? createHeaders(session) : {};

  let fileResponse: Response;
  try {
    fileResponse = await fetchWithRetry(downloadUrl.href, { headers });
  } catch (error) {
    const permanent = permanentFailureReason(error);
    if (permanent) return { unavailable: true, reason: permanent };
    throw error;
  }

  const buffer = new Uint8Array(await fileResponse.arrayBuffer());
  return {
    data: buffer,
    contentType: fileResponse.headers.get('content-type') || 'application/octet-stream',
    fileName: (meta.file_name as string | undefined) ?? (typeof ref.metadata?.fileName === 'string' ? ref.metadata.fileName : undefined),
  };
}

export interface MemoryItem {
  id?: string;
  content?: string;
  enabled?: boolean;
  created_at?: number;
  updated_at?: number;
}

export interface CustomInstructions {
  about_user?: string;
  about_model?: string;
  enabled_for_chat?: boolean;
}

export async function fetchMemories(session: ChatGPTSession): Promise<MemoryItem[]> {
  const url = `${getApiBase()}/memories`;
  const response = await fetchWithRetry(url, { headers: createHeaders(session) });
  const data = await response.json();
  // API returns { memories: [...] } or a direct array
  return data.memories ?? data ?? [];
}

export async function fetchCustomInstructions(session: ChatGPTSession): Promise<CustomInstructions> {
  const url = `${getApiBase()}/user_system_messages`;
  const response = await fetchWithRetry(url, { headers: createHeaders(session) });
  return response.json();
}

export function memoriesToMarkdown(memories: MemoryItem[]): string {
  if (!memories.length) return '# ChatGPT Memories\n\n_No memories found._\n';
  const lines = memories
    .filter((m) => m.content)
    .map((m) => {
      const status = m.enabled === false ? ' _(disabled)_' : '';
      return `- ${m.content}${status}`;
    });
  return `# ChatGPT Memories\n\n${lines.join('\n')}\n`;
}

export function customInstructionsToMarkdown(ci: CustomInstructions): string {
  const sections: string[] = ['# Custom Instructions\n'];
  if (ci.about_user) sections.push(`## About You\n\n${ci.about_user}\n`);
  if (ci.about_model) sections.push(`## How You Want ChatGPT to Respond\n\n${ci.about_model}\n`);
  if (!ci.about_user && !ci.about_model) sections.push('_No custom instructions set._\n');
  return sections.join('\n');
}

/** Produce OpenAI-compatible conversations.json (array format Memory Forge expects). */
export function toOpenAIExportFormat(conversations: Conversation[]): Conversation[] {
  return conversations.map((conv) => ({
    ...conv,
    conversation_id: conv.conversation_id ?? conv.id,
  }));
}

export function toMarkdownBundle(
  conversations: Conversation[],
  fileMeta?: Map<string, { contentType: string; fileName?: string }>,
): Map<string, string> {
  // Build fileId -> extension map from downloaded file metadata
  const fileExtMap = new Map<string, string>();
  if (fileMeta) {
    for (const [fileId, meta] of fileMeta) {
      let ext = '';
      if (meta.fileName) {
        const dot = meta.fileName.lastIndexOf('.');
        if (dot !== -1) ext = meta.fileName.slice(dot);
      } else if (meta.contentType) {
        const mime: Record<string, string> = {
          'image/jpeg': '.jpeg', 'image/jpg': '.jpeg', 'image/png': '.png',
          'image/gif': '.gif', 'image/webp': '.webp',
        };
        ext = mime[meta.contentType.split(';')[0].trim()] ?? '';
      }
      if (ext) fileExtMap.set(fileId, ext);
    }
  }

  const bundle = new Map<string, string>();
  for (const conv of conversations) {
    const id = conv.conversation_id ?? conv.id ?? 'unknown';
    bundle.set(id, conversationToMarkdown(conv, { includeAllBranches: true, fileExtMap }));
  }
  return bundle;
}

export interface MarkdownExportLayout {
  /** Full export-relative paths → markdown content */
  files: Map<string, string>;
  indexMarkdown: string;
  entries: import('./formatter.js').ExportIndexEntry[];
}

/** Markdown tree with project/archived folders + searchable INDEX.md */
export function toMarkdownExportLayout(
  conversations: Conversation[],
  opts: {
    fileMeta?: Map<string, { contentType: string; fileName?: string }>;
    index?: ConversationSummary[];
    exportedAt?: string;
  } = {},
): MarkdownExportLayout {
  const { fileMeta, index = [], exportedAt } = opts;

  const fileExtMap = new Map<string, string>();
  if (fileMeta) {
    for (const [fileId, meta] of fileMeta) {
      let ext = '';
      if (meta.fileName) {
        const dot = meta.fileName.lastIndexOf('.');
        if (dot !== -1) ext = meta.fileName.slice(dot);
      } else if (meta.contentType) {
        const mime: Record<string, string> = {
          'image/jpeg': '.jpeg', 'image/jpg': '.jpeg', 'image/png': '.png',
          'image/gif': '.gif', 'image/webp': '.webp',
        };
        ext = mime[meta.contentType.split(';')[0].trim()] ?? '';
      }
      if (ext) fileExtMap.set(fileId, ext);
    }
  }

  const summaryById = new Map(index.map((s) => [s.id, s]));
  const files = new Map<string, string>();
  const entries: import('./formatter.js').ExportIndexEntry[] = [];
  const projectNames = new Set<string>();

  for (const conv of conversations) {
    const id = conv.conversation_id ?? conv.id ?? 'unknown';
    const summary = summaryById.get(id);
    const projectName =
      (typeof conv._projectName === 'string' ? conv._projectName : undefined) ??
      summary?._projectName;
    const archived = Boolean(conv.is_archived ?? summary?._archived);

    const pathInfo = markdownExportPath(conv, { projectName, archived });
    const md = conversationToMarkdown(conv, {
      includeAllBranches: true,
      fileExtMap,
      filesRelPath: pathInfo.filesRelPath,
      projectName: pathInfo.projectName,
    });
    files.set(pathInfo.path, md);

    if (pathInfo.projectName) projectNames.add(pathInfo.projectName);

    entries.push({
      title: conv.title ?? 'Untitled',
      id,
      path: pathInfo.path,
      createTime: conv.create_time,
      updateTime: conv.update_time,
      projectName: pathInfo.projectName,
      archived: pathInfo.archived,
    });
  }

  const indexMarkdown = buildExportIndexMarkdown(entries, {
    exportedAt: exportedAt ?? new Date().toISOString(),
    conversationCount: entries.length,
    projectCount: projectNames.size,
  });

  return { files, indexMarkdown, entries };
}

export async function exportSingleConversation(
  session: ChatGPTSession,
  conversationId: string,
  options: Pick<ExportOptions, 'downloadFiles' | 'downloadImages' | 'onProgress'> = {},
): Promise<ExportResult> {
  const { downloadFiles = true, downloadImages = true, onProgress } = options;
  const emit = (event: ExportProgressEvent) => onProgress?.(event);

  // Fetch the one conversation directly — no need to index the whole account,
  // and /conversation/{id} works for archived and Project chats too.
  emit({ phase: 'downloading', message: 'Downloading conversation…', total: 1, current: 0 });

  const conv = await fetchConversation(session, conversationId);

  const files = new Map<string, Uint8Array>();
  const fileMeta = new Map<string, { contentType: string; fileName?: string }>();

  if (downloadFiles) {
    const throttle = new Throttle(800);
    const refs = extractFileReferences(conv).filter((ref) =>
      ref.type === 'image' ? downloadImages : true,
    );

    for (const ref of refs) {
      if (files.has(ref.fileId)) continue;
      await throttle.wait();
      try {
        const downloaded = await downloadFile(session, ref);
        if (downloaded && 'data' in downloaded) {
          files.set(ref.fileId, downloaded.data);
          fileMeta.set(ref.fileId, {
            contentType: downloaded.contentType,
            fileName: downloaded.fileName,
          });
        } else {
          const reason = downloaded && 'unavailable' in downloaded ? ` (${downloaded.reason})` : '';
          emit({ phase: 'error', message: `File unavailable: ${ref.fileId}${reason}`, conversationId, fileId: ref.fileId });
        }
      } catch (error) {
        emit({ phase: 'error', message: `File failed: ${ref.fileId} — ${(error as Error).message}`, conversationId, fileId: ref.fileId });
      }
    }
  }

  emit({ phase: 'complete', message: 'Export complete', current: 1, total: 1, conversationId });

  const id = conv.conversation_id ?? conv.id ?? conversationId;
  const index: ConversationSummary[] = [
    {
      id,
      title: conv.title,
      create_time: conv.create_time,
      update_time: conv.update_time,
      gizmo_id: conv.gizmo_id,
      _archived: conv.is_archived === true ? true : undefined,
    },
  ];

  return {
    conversations: [conv],
    files,
    fileMeta,
    index,
    stats: {
      conversationCount: 1,
      fileCount: files.size,
      branchCount: countBranches(conv),
      archivedCount: conv.is_archived === true ? 1 : 0,
      projectCount: conv.gizmo_id ? 1 : 0,
    },
  };
}
