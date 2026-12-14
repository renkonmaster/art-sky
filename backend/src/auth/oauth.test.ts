import { OAuthResponseError, TokenRefreshError } from "@atproto/oauth-client";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../db/database.ts";
import { JobError } from "../jobs/runner.ts";
import { SessionExpiredError } from "../jobs/worker.ts";
import {
  createOAuthClient,
  createRequestLock,
  generateOAuthPrivateKey,
  hasUsableOAuthSession,
  parseOAuthKeyset,
  restoreUserAgent,
} from "./oauth.ts";

describe("トークン更新のロック", () => {
  it("同じキーの処理は、別のインスタンスからでも 1 つずつ実行される", async () => {
    const db = openDatabase(":memory:");
    // Workers の別インスタンスに見立てて、ロック関数を 2 つ作る（同じ DB を使う）
    const a = createRequestLock(db);
    const b = createRequestLock(db);
    const log: string[] = [];
    const task = (name: string) => async () => {
      log.push(`${name}:start`);
      await new Promise((r) => setTimeout(r, 30));
      log.push(`${name}:end`);
      return name;
    };
    const results = await Promise.all([a("did:plc:x", task("a")), b("did:plc:x", task("b")), a("did:plc:y", task("y"))]);
    expect(results).toEqual(["a", "b", "y"]);
    const x = log.filter((l) => !l.startsWith("y"));
    expect(x).toEqual([`${x[0]!.split(":")[0]}:start`, `${x[0]!.split(":")[0]}:end`, `${x[2]!.split(":")[0]}:start`, `${x[2]!.split(":")[0]}:end`]);
    expect(db.raw.prepare("SELECT COUNT(*) AS n FROM kv WHERE key LIKE 'lock:%'").get()).toEqual({ n: 0 }); // 終わったら印は消える
  });

  it("期限の切れた印は無視して取れる（途中で落ちたインスタンスの印）", async () => {
    const db = openDatabase(":memory:");
    db.raw.prepare("INSERT INTO kv (key, value) VALUES ('lock:did:plc:x', ?)").run(`${Date.now() - 1}|dead`);
    expect(await createRequestLock(db)("did:plc:x", async () => "ok")).toBe("ok");
  });

  it("処理が失敗しても印は消える", async () => {
    const db = openDatabase(":memory:");
    const lock = createRequestLock(db);
    await expect(lock("k", async () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    expect(await lock("k", async () => "ok")).toBe("ok");
  });
});

describe("コンフィデンシャルクライアントと鍵の読み込み", () => {
  it("publicUrl と privateKey があると private_key_jwt のコンフィデンシャルクライアントになり、公開鍵だけを jwks に出す", async () => {
    const db = openDatabase(":memory:");
    const privateJwk = await generateOAuthPrivateKey("artsky-test-1");
    const oauth = await createOAuthClient({
      db,
      publicUrl: "https://art-sky.example/",
      port: 8787,
      privateKey: JSON.stringify(privateJwk),
    });

    expect(oauth.clientMetadata.client_id).toBe("https://art-sky.example/client-metadata.json");
    expect(oauth.clientMetadata.token_endpoint_auth_method).toBe("private_key_jwt");
    expect(oauth.clientMetadata.token_endpoint_auth_signing_alg).toBe("ES256");
    expect(oauth.clientMetadata.jwks_uri).toBe("https://art-sky.example/jwks.json");

    expect(oauth.jwks.keys).toHaveLength(1);
    const pub = oauth.jwks.keys[0] as Record<string, unknown>;
    expect(pub.kty).toBe("EC");
    expect(pub.kid).toBe("artsky-test-1");
    expect(pub.alg).toBe("ES256");
    expect(pub.d).toBeUndefined(); // 秘密鍵は公開 JWKS に含めない
  });

  it("publicUrl がないループバック環境では privateKey があってもパブリッククライアントのまま", async () => {
    const db = openDatabase(":memory:");
    const privateJwk = await generateOAuthPrivateKey("artsky-test-1");
    const oauth = await createOAuthClient({
      db,
      port: 8787,
      privateKey: JSON.stringify(privateJwk),
    });
    expect(oauth.clientMetadata.token_endpoint_auth_method).toBe("none");
    expect(oauth.clientMetadata.jwks_uri).toBeUndefined();
    expect(oauth.jwks.keys).toEqual([]);
  });

  it("publicUrl があっても privateKey が未設定ならパブリッククライアントにフォールバックする", async () => {
    const db = openDatabase(":memory:");
    const oauth = await createOAuthClient({
      db,
      publicUrl: "https://art-sky.example",
      port: 8787,
    });
    expect(oauth.clientMetadata.token_endpoint_auth_method).toBe("none");
    expect(oauth.clientMetadata.jwks_uri).toBeUndefined();
    expect(oauth.jwks.keys).toEqual([]);
  });

  it("parseOAuthKeyset は単一 JWK・kid 省略・配列・JWKS 形式をすべて読める", async () => {
    const k1 = await generateOAuthPrivateKey("k1");
    const k2 = await generateOAuthPrivateKey("k2");
    const { kid: _omitted, ...withoutKid } = k1;

    expect((await parseOAuthKeyset(JSON.stringify(withoutKid)))?.map((k) => k.kid)).toEqual(["key-1"]);
    expect((await parseOAuthKeyset(JSON.stringify([k1, k2])))?.map((k) => k.kid)).toEqual(["k1", "k2"]);
    expect((await parseOAuthKeyset(JSON.stringify({ keys: [k1, k2] })))?.map((k) => k.kid)).toEqual(["k1", "k2"]);
    expect(await parseOAuthKeyset("   ")).toBeUndefined();
  });
});

describe("OAuth セッションの有効性確認と復元エラー分類", () => {
  it("hasUsableOAuthSession は認証方式が一致するセッションだけを有効とみなす", async () => {
    const db = openDatabase(":memory:");
    expect(await hasUsableOAuthSession(db, "did:plc:alice", "private_key_jwt")).toBe(false);

    await db.run(
      "INSERT INTO oauth_sessions (key, value, updated_at) VALUES (?, ?, ?)",
      "did:plc:alice",
      JSON.stringify({ authMethod: { method: "none" } }),
      "2026-12-01T00:00:00.000Z",
    );
    expect(await hasUsableOAuthSession(db, "did:plc:alice", "none")).toBe(true);
    expect(await hasUsableOAuthSession(db, "did:plc:alice", "private_key_jwt")).toBe(false);

    await db.run(
      "UPDATE oauth_sessions SET value = ? WHERE key = ?",
      JSON.stringify({ authMethod: { method: "private_key_jwt", kid: "k1" } }),
      "did:plc:alice",
    );
    expect(await hasUsableOAuthSession(db, "did:plc:alice", "private_key_jwt")).toBe(true);
  });

  it("restoreUserAgent は失効・認証方式不一致のときだけ古いセッションを消して SessionExpiredError を投げる", async () => {
    const db = openDatabase(":memory:");
    const seed = () =>
      db.run(
        "INSERT OR REPLACE INTO oauth_sessions (key, value, updated_at) VALUES (?, ?, ?)",
        "did:plc:alice",
        JSON.stringify({ authMethod: { method: "none" } }),
        "2026-12-01T00:00:00.000Z",
      );

    // 1. TokenRefreshError → SessionExpiredError かつ DB から削除
    await seed();
    await expect(
      restoreUserAgent({ restore: async () => Promise.reject(new TokenRefreshError("did:plc:alice", "expired")) }, db, "did:plc:alice"),
    ).rejects.toBeInstanceOf(SessionExpiredError);
    expect(await db.get("SELECT key FROM oauth_sessions WHERE key = ?", "did:plc:alice")).toBeUndefined();

    // 2. OAuthResponseError (invalid_client) → SessionExpiredError かつ DB から削除
    await seed();
    const invalidClient = new OAuthResponseError(new Response(null, { status: 400 }), { error: "invalid_client" });
    await expect(restoreUserAgent({ restore: async () => Promise.reject(invalidClient) }, db, "did:plc:alice")).rejects.toBeInstanceOf(
      SessionExpiredError,
    );
    expect(await db.get("SELECT key FROM oauth_sessions WHERE key = ?", "did:plc:alice")).toBeUndefined();

    // 3. 一時的な通信エラー → upstream_error（セッションは消さない）
    await seed();
    const err = await restoreUserAgent({ restore: async () => Promise.reject(new Error("network timeout")) }, db, "did:plc:alice").catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(JobError);
    expect((err as JobError).code).toBe("upstream_error");
    expect(await db.get("SELECT key FROM oauth_sessions WHERE key = ?", "did:plc:alice")).toBeDefined();
  });
});
