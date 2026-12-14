/**
 * AT Protocol OAuth クライアント。skymood の oauth.js を移植したもの。
 * - publicUrl なし：開発用のループバッククライアント（http://127.0.0.1 で開く、パブリッククライアント）
 * - publicUrl あり＋privateKey あり：/client-metadata.json と /jwks.json を公開するコンフィデンシャルクライアント
 *   （private_key_jwt。セッション全体の上限がなくなり、リフレッシュトークンも 180 日まで延びる）
 * - publicUrl あり＋privateKey なし：パブリッククライアント（セッション上限は約 2 週間）
 *
 * Node.js と Cloudflare Workers の両方で動くよう、Node.js 専用の部品は使わない。
 *   - ハンドル名の解決：DNS ではなく公開 AppView の XRPC（resolveHandle）
 *   - 鍵・乱数・ハッシュ：WebCrypto（jose）
 * state と session は DB に保存する（db/oauthStores.ts）。保存形式は以前の NodeOAuthClient と同じ。
 */
import { JoseKey } from "@atproto/jwk-jose";
import { isExpectedSessionError, OAuthClient, OAuthResponseError } from "@atproto/oauth-client";
import { createUserAgent, type UserAgent } from "../bluesky/xrpc.ts";
import type { Sql } from "../db/sql.ts";
import { createOAuthStores } from "../db/oauthStores.ts";
import { ARTWORK_COLLECTION } from "../generation/record.ts";
import { JobError } from "../jobs/runner.ts";
import { SessionExpiredError } from "../jobs/worker.ts";

/** 必要な操作だけに絞る（docs/tech-stack.md「ログインの権限」） */
/** このサイトからは投稿しないので、作品レコードの読み書きだけを求める。 */
export const SCOPE = ["atproto", `repo:${ARTWORK_COLLECTION}`].join(" ");

/** ハンドル名の解決に使う公開 AppView。 */
const HANDLE_RESOLVER = "https://public.api.bsky.app";

/**
 * トークンの更新を同じキーごとに 1 つずつ行うロック。API と定期実行が同じ人のセッションを
 * 同時に更新すると、片方の更新トークンが失効してログインが切れるため。
 *   1. 同じプロセスの中では Promise をつないで順番にする
 *   2. プロセス（Workers のインスタンス）をまたぐ分は、DB の kv テーブルに期限つきの印を置く
 */
export function createRequestLock(db: Sql, { ttlMs = 30_000, waitMs = 15_000 } = {}) {
  const tails = new Map<string, Promise<unknown>>();
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  async function withDbLock<T>(name: string, fn: () => T | PromiseLike<T>): Promise<T> {
    const key = `lock:${name}`;
    const token = crypto.randomUUID();
    const deadline = Date.now() + waitMs;
    for (;;) {
      const now = Date.now();
      // 印がないか、期限が切れていれば取る（値は「期限|持ち主」）
      const { changes } = await db.run(
        `INSERT INTO kv (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value
         WHERE CAST(substr(kv.value, 1, instr(kv.value, '|') - 1) AS INTEGER) < ?`,
        key,
        `${now + ttlMs}|${token}`,
        now,
      );
      if (changes > 0) break;
      if (now > deadline) throw new Error(`ロックを取れませんでした: ${name}`);
      await sleep(100);
    }
    try {
      return await fn();
    } finally {
      await db.run("DELETE FROM kv WHERE key = ? AND value LIKE ?", key, `%|${token}`);
    }
  }

  return async <T>(name: string, fn: () => T | PromiseLike<T>): Promise<T> => {
    const prev = tails.get(name) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(() => withDbLock(name, fn));
    tails.set(name, run);
    try {
      return await run;
    } finally {
      if (tails.get(name) === run) tails.delete(name);
    }
  };
}

/**
 * Workers の fetch は redirect: "error" に対応していない（"follow" と "manual" だけ）。
 * OAuth クライアントは ID の解決などで "error" を使うので、"manual" に替え、リダイレクトが返ったら失敗にする。
 * Node.js でも同じ結果になる。
 */
export const redirectSafeFetch: typeof fetch = async (input, init) => {
  if (init?.redirect !== "error") return fetch(input, init);
  const res = await fetch(input, { ...init, redirect: "manual" });
  if (res.status >= 300 && res.status < 400) {
    throw new TypeError(`リダイレクトは許可されていません（${res.status}）`);
  }
  return res;
};

/** WebCrypto の digest。OAuth クライアントは { name: "sha256" } の形でアルゴリズムを渡す。 */
async function digest(bytes: Uint8Array, algorithm: { name: string }): Promise<Uint8Array> {
  const name = algorithm.name.replace(/^sha(\d+)$/, "SHA-$1");
  return new Uint8Array(await crypto.subtle.digest(name, bytes as Uint8Array<ArrayBuffer>));
}

/** コンフィデンシャルクライアント用の ES256 秘密鍵（JWK）を生成する。 */
export async function generateOAuthPrivateKey(kid = `artsky-${new Date().toISOString().slice(0, 10)}`): Promise<Record<string, unknown>> {
  const key = await JoseKey.generate(["ES256"], kid);
  if (!key.privateJwk) throw new Error("秘密鍵（JWK）の生成に失敗しました");
  return { ...key.privateJwk, alg: "ES256", key_ops: ["sign"] };
}

/**
 * 環境変数・Secret（OAUTH_PRIVATE_KEY）の JWK JSON を鍵の配列に読み込む。
 * 鍵のローテーションに備え、単一の JWK オブジェクト・JWK の配列・{ keys: [...] } の JWKS 形式のいずれも受け付ける。
 */
export async function parseOAuthKeyset(raw?: string): Promise<JoseKey[] | undefined> {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`OAUTH_PRIVATE_KEY の JSON を読めませんでした: ${(err as Error).message}`);
  }
  const items = Array.isArray(parsed)
    ? parsed
    : typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { keys?: unknown }).keys)
      ? (parsed as { keys: unknown[] }).keys
      : [parsed];
  if (items.length === 0) throw new Error("OAUTH_PRIVATE_KEY に鍵が含まれていません");
  return Promise.all(
    items.map((item, i) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error("OAUTH_PRIVATE_KEY は JWK（JSON オブジェクト）で指定してください");
      }
      const jwk = item as Record<string, unknown>;
      const fallbackKid = typeof jwk.kid === "string" && jwk.kid ? undefined : `key-${i + 1}`;
      return JoseKey.fromJWK(jwk, fallbackKid);
    }),
  );
}

/**
 * DB に保存されている OAuth セッションが、今のクライアントの認証方式で使えるかを調べる。
 * 失効して消えたセッションや、パブリッククライアント（none）からコンフィデンシャル（private_key_jwt）へ
 * 切り替えたあとの古いセッションを検出して、画面側で再ログインへ案内するために使う。
 */
export async function hasUsableOAuthSession(db: Sql, did: string, expectedAuthMethod: string): Promise<boolean> {
  const row = await db.get<{ value: string }>("SELECT value FROM oauth_sessions WHERE key = ?", did);
  if (!row) return false;
  try {
    const saved = JSON.parse(row.value) as { authMethod?: { method?: string } };
    const method = saved.authMethod?.method ?? "none";
    return method === expectedAuthMethod;
  } catch {
    return false;
  }
}

/** セッションの失効・認証方式の不一致など、再ログインが必要なエラーかどうか。 */
export function isSessionExpiredError(err: unknown): boolean {
  if (isExpectedSessionError(err)) return true;
  if (err instanceof OAuthResponseError && (err.error === "invalid_grant" || err.error === "invalid_client")) {
    return true;
  }
  return false;
}

/** 現在の設定で使われる OAuth クライアント認証方式。OAuthClient を組み立てずに判定できる。 */
export function expectedOAuthAuthMethod(publicUrl?: string, privateKey?: string): "private_key_jwt" | "none" {
  return publicUrl && privateKey?.trim() ? "private_key_jwt" : "none";
}

/**
 * 保存済みの OAuth セッションから本人の PDS 用 Agent を復元する。
 * - 失効や認証方式の不一致：古いセッションを消して SessionExpiredError（再ログインが必要）を投げる
 * - 通信エラーなど一時的な失敗：セッションは残したまま upstream_error（再試行で回復しうる）を投げる
 */
export async function restoreUserAgent(oauth: Pick<OAuthClient, "restore">, db: Sql, did: string): Promise<UserAgent> {
  try {
    return createUserAgent(await oauth.restore(did));
  } catch (err) {
    if (isSessionExpiredError(err)) {
      await db.run("DELETE FROM oauth_sessions WHERE key = ?", did).catch(() => {});
      throw new SessionExpiredError(`セッションを復元できません: ${(err as Error).message}`);
    }
    throw new JobError(`Bluesky の認証サーバーに接続できませんでした: ${(err as Error).message}`, "upstream_error");
  }
}

export async function createOAuthClient({
  db,
  publicUrl,
  port,
  privateKey,
  keyset: providedKeyset,
}: {
  db: Sql;
  publicUrl?: string;
  port: number;
  privateKey?: string;
  keyset?: JoseKey[];
}): Promise<OAuthClient> {
  const isLoopback = !publicUrl;
  const base = isLoopback ? `http://127.0.0.1:${port}` : publicUrl.replace(/\/$/, "");
  const redirectUri = `${base}/oauth/callback` as const;

  const clientId = isLoopback
    ? `http://localhost?redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent(SCOPE)}`
    : `${base}/client-metadata.json`;

  // ローカルのループバッククライアントは仕様上パブリッククライアント（none）のみ。
  // 公開 URL と秘密鍵の両方があるときにコンフィデンシャルクライアント（private_key_jwt）にする。
  const keyset = !isLoopback ? (providedKeyset ?? (await parseOAuthKeyset(privateKey))) : undefined;
  const confidential = keyset !== undefined && keyset.length > 0;

  return new OAuthClient({
    clientMetadata: {
      client_id: clientId,
      client_name: "art-sky",
      ...(isLoopback ? {} : { client_uri: base }),
      redirect_uris: [redirectUri],
      scope: SCOPE,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      application_type: "web",
      ...(confidential
        ? {
            token_endpoint_auth_method: "private_key_jwt" as const,
            token_endpoint_auth_signing_alg: "ES256" as const,
            jwks_uri: `${base}/jwks.json` as const,
          }
        : {
            token_endpoint_auth_method: "none" as const,
          }),
      dpop_bound_access_tokens: true,
    },
    ...(keyset ? { keyset } : {}),
    responseMode: "query",
    handleResolver: HANDLE_RESOLVER,
    fetch: redirectSafeFetch,
    ...createOAuthStores(db),
    runtimeImplementation: {
      requestLock: createRequestLock(db),
      createKey: (algs) => JoseKey.generate(algs),
      getRandomValues: (length) => crypto.getRandomValues(new Uint8Array(length)),
      digest,
    },
  });
}
