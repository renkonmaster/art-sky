/**
 * AT Protocol の軽量 XRPC クライアント。
 *
 * @atproto/api の AtpAgent / Agent は生成時に全 Lexicon（400 種以上）を構築するため、
 * Cloudflare Workers 無料プランの CPU 10ms 上限を大きく超える。
 * art-sky で使う 6 つの XRPC だけを直接 fetch / OAuthSession.fetchHandler で呼ぶことで、
 * リクエストごとの初期化コストとコールドスタート時間を大幅に削減する。
 */

export interface ProfileData {
  did: string;
  handle: string;
  displayName?: string;
  avatar?: string;
  postsCount?: number;
  followersCount?: number;
  followsCount?: number;
  createdAt?: string;
}

export interface AuthorFeedItem {
  post: {
    uri: string;
    cid: string;
    author: { did: string };
    record: unknown;
    indexedAt: string;
    likeCount?: number;
  };
  reason?: unknown;
}

export interface PublicAgent {
  getProfile(params: { actor: string }): Promise<{ data: ProfileData }>;
  getAuthorFeed(params: {
    actor: string;
    limit?: number;
    cursor?: string;
    filter?: string;
  }): Promise<{ data: { cursor?: string; feed: AuthorFeedItem[] } }>;
}

export interface RepoClient {
  getRecord(params: {
    repo: string;
    collection: string;
    rkey: string;
  }): Promise<{ data: { uri: string; cid?: string; value: Record<string, unknown> } }>;
  listRecords(params: {
    repo: string;
    collection: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ data: { cursor?: string; records: Array<{ uri: string; cid: string; value: Record<string, unknown> }> } }>;
  putRecord(body: {
    repo: string;
    collection: string;
    rkey: string;
    record: Record<string, unknown>;
  }): Promise<{ data: { uri: string; cid: string } }>;
  deleteRecord(body: {
    repo: string;
    collection: string;
    rkey: string;
  }): Promise<{ data: Record<string, unknown> }>;
}

export interface UserAgent {
  com: { atproto: { repo: RepoClient } };
}

export interface SessionFetchHandler {
  fetchHandler(pathname: string, init?: RequestInit): Promise<Response>;
}

export class XrpcError extends Error {
  override name = "XrpcError";
  readonly status: number;
  readonly error?: string;
  constructor(status: number, message: string, error?: string) {
    super(message);
    this.status = status;
    this.error = error;
  }
}

type FetchPath = (pathname: string, init?: RequestInit) => Promise<Response>;

function buildQuery(params: Record<string, string | number | undefined>): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) qs.set(key, String(value));
  }
  return qs.toString();
}

async function readXrpcResponse<T>(res: Response): Promise<{ data: T }> {
  const text = await res.text();
  let parsed: unknown;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
  }
  if (!res.ok) {
    const body = parsed as { error?: string; message?: string } | undefined;
    const message = body?.message || body?.error || `XRPC リクエストに失敗しました（HTTP ${res.status}）`;
    throw new XrpcError(res.status, message, body?.error);
  }
  return { data: (parsed ?? {}) as T };
}

async function xrpcQuery<T>(fetchPath: FetchPath, nsid: string, params: Record<string, string | number | undefined>): Promise<{ data: T }> {
  const qs = buildQuery(params);
  const path = qs ? `/xrpc/${nsid}?${qs}` : `/xrpc/${nsid}`;
  const res = await fetchPath(path, { method: "GET", headers: { accept: "application/json" } });
  return readXrpcResponse<T>(res);
}

async function xrpcProcedure<T>(fetchPath: FetchPath, nsid: string, body: Record<string, unknown>): Promise<{ data: T }> {
  const res = await fetchPath(`/xrpc/${nsid}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  return readXrpcResponse<T>(res);
}

/** 公開 AppView 用の軽量クライアント（プロフィール・投稿の取得）。 */
export function createPublicAgent(service = "https://public.api.bsky.app", fetchImpl: typeof fetch = fetch): PublicAgent {
  const base = service.replace(/\/$/, "");
  const fetchPath: FetchPath = (pathname, init) => fetchImpl(`${base}${pathname}`, init);
  return {
    getProfile: (params) => xrpcQuery(fetchPath, "app.bsky.actor.getProfile", params),
    getAuthorFeed: (params) => xrpcQuery(fetchPath, "app.bsky.feed.getAuthorFeed", params),
  };
}

/** OAuthSession から本人の PDS 用クライアントを作る（Agent の軽量版）。 */
export function createUserAgent(session: SessionFetchHandler): UserAgent {
  const fetchPath: FetchPath = (pathname, init) => session.fetchHandler(pathname, init);
  return {
    com: {
      atproto: {
        repo: {
          getRecord: (params) => xrpcQuery(fetchPath, "com.atproto.repo.getRecord", params),
          listRecords: (params) => xrpcQuery(fetchPath, "com.atproto.repo.listRecords", params),
          putRecord: (body) => xrpcProcedure(fetchPath, "com.atproto.repo.putRecord", body),
          deleteRecord: (body) => xrpcProcedure(fetchPath, "com.atproto.repo.deleteRecord", body),
        },
      },
    },
  };
}
