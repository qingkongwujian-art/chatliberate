import type { ChatGPTSession } from './types.js';

export type { ChatGPTSession };

const DEFAULT_API_BASE = 'https://chatgpt.com/backend-api';
const KNOWN_HOSTS = ['chatgpt.com', 'chat.openai.com'];

/**
 * In the browser, call the backend on the SAME origin the user is on — hitting
 * chatgpt.com from a chat.openai.com page is a cross-origin request the session
 * cookie/CORS won't allow. In Node (CLI) there's no location, so use the default.
 */
export function getApiBase(): string {
  const origin =
    typeof location !== 'undefined' && location?.origin ? location.origin : '';
  if (origin) {
    try {
      const { hostname } = new URL(origin);
      if (KNOWN_HOSTS.includes(hostname)) {
        return `${origin}/backend-api`;
      }
    } catch {
      // Fall through to default.
    }
  }
  return DEFAULT_API_BASE;
}

export function createHeaders(session: ChatGPTSession): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${session.accessToken}`,
    'User-Agent':
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  };
  if (session.accountId) {
    headers['chatgpt-account-id'] = session.accountId;
  }
  return headers;
}

export async function fetchSessionFromPage(): Promise<ChatGPTSession> {
  const response = await fetch('/api/auth/session', { credentials: 'include', cache: 'no-store' });
  if (!response.ok) {
    throw new Error('Not logged in to ChatGPT. Open chatgpt.com and sign in first.');
  }
  const data = await response.json();
  if (!data.accessToken) {
    throw new Error('No access token in session. Refresh chatgpt.com and try again.');
  }

  const accountId = getAccountIdFromCookie();
  return {
    accessToken: data.accessToken,
    accountId: accountId ?? data.account?.id,
    reportedAccountId: data.account?.id,
    userId: data.user?.id,
    email: data.user?.email,
  };
}

export function getAccountIdFromCookie(): string | undefined {
  if (typeof document === 'undefined') return undefined;
  const match = document.cookie.match(/(?:^|;\s*)_account=([^;]+)/);
  return match?.[1] ? decodeURIComponent(match[1]) : undefined;
}

export function decodeUserIdFromToken(token: string): string | undefined {
  try {
    const payload = JSON.parse(atob(token.split('.')[1]));
    return (
      payload?.['https://api.openai.com/auth']?.chatgpt_user_id ??
      payload?.chatgpt_user_id ??
      payload?.sub
    );
  } catch {
    return undefined;
  }
}

export async function fetchWithRetry(
  url: string,
  options: RequestInit,
  retries = 5,
): Promise<Response> {
  // Retry waits are bounded so a hostile/unexpected Retry-After can never turn
  // a rate limit into an unbounded sleep or a retry storm.
  const MAX_RETRY_WAIT_MS = 120_000;
  const retryWait = (response: Response, attempt: number): number => {
    const header = response.headers.get('retry-after');
    const seconds = header === null ? NaN : Number.parseInt(header, 10);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, MAX_RETRY_WAIT_MS);
    }
    return Math.min(1000 * 2 ** attempt, MAX_RETRY_WAIT_MS);
  };

  for (let attempt = 0; attempt < retries; attempt++) {
    const response = await fetch(url, { ...options, cache: 'no-store' });

    if (response.status === 401 || response.status === 403) {
      const error = new Error(
        `Authentication failed (${response.status}). Refresh ChatGPT and try again.`,
      );
      (error as Error & { authError?: boolean }).authError = true;
      throw error;
    }

    if (response.status === 429) {
      if (attempt === retries - 1) throw new Error('Rate limited after maximum retries');
      await sleep(retryWait(response, attempt));
      continue;
    }

    if (!response.ok) {
      if (response.status === 404) {
        const error = new Error(`Not found: ${url}`) as Error & { noRetry?: boolean; status?: number };
        error.noRetry = true;
        error.status = response.status;
        throw error;
      }
      if (attempt === retries - 1) {
        const error = new Error(`HTTP ${response.status}: ${response.statusText}`) as Error & { status?: number };
        error.status = response.status;
        throw error;
      }
      await sleep(Math.min(2000 * (attempt + 1), MAX_RETRY_WAIT_MS));
      continue;
    }

    return response;
  }

  throw new Error('Request failed after maximum retries');
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class Throttle {
  private lastRequest = 0;

  constructor(private ms: number) {}

  async wait(): Promise<void> {
    if (this.ms <= 0) return;
    const elapsed = Date.now() - this.lastRequest;
    const remaining = this.ms - elapsed;
    if (remaining > 0) await sleep(remaining);
    this.lastRequest = Date.now();
  }

  onRateLimit(): void {
    this.ms = Math.min(this.ms + 2000, 120_000);
  }
}
