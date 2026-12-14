import { describe, expect, it } from "vitest";
import { createPublicAgent, createUserAgent, XrpcError } from "./xrpc.ts";

describe("軽量 XRPC クライアント", () => {
  it("createPublicAgent は公開 AppView の getProfile / getAuthorFeed を呼べる", async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    const agent = createPublicAgent("https://public.api.bsky.app/", async (input, init) => {
      calls.push({ url: String(input), method: init?.method });
      if (String(input).includes("getProfile")) {
        return new Response(JSON.stringify({ did: "did:plc:alice", handle: "alice.test" }), { status: 200 });
      }
      return new Response(JSON.stringify({ feed: [], cursor: "next" }), { status: 200 });
    });

    const profile = await agent.getProfile({ actor: "did:plc:alice" });
    expect(profile.data).toEqual({ did: "did:plc:alice", handle: "alice.test" });

    const feed = await agent.getAuthorFeed({ actor: "did:plc:alice", limit: 50, filter: "posts_no_replies" });
    expect(feed.data).toEqual({ feed: [], cursor: "next" });

    expect(calls).toEqual([
      { url: "https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=did%3Aplc%3Aalice", method: "GET" },
      {
        url: "https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=did%3Aplc%3Aalice&limit=50&filter=posts_no_replies",
        method: "GET",
      },
    ]);
  });

  it("createUserAgent は session.fetchHandler 経由で repo の CRUD を呼べる", async () => {
    const calls: Array<{ pathname: string; method?: string; body?: string }> = [];
    const agent = createUserAgent({
      async fetchHandler(pathname, init) {
        calls.push({ pathname, method: init?.method, body: typeof init?.body === "string" ? init.body : undefined });
        if (pathname.startsWith("/xrpc/com.atproto.repo.deleteRecord")) return new Response("", { status: 200 });
        if (pathname.startsWith("/xrpc/com.atproto.repo.putRecord")) {
          return new Response(JSON.stringify({ uri: "at://did:plc:a/c/self", cid: "cid1" }), { status: 200 });
        }
        if (pathname.startsWith("/xrpc/com.atproto.repo.listRecords")) {
          return new Response(JSON.stringify({ records: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ uri: "at://did:plc:a/c/self", cid: "cid1", value: { ok: true } }), { status: 200 });
      },
    });

    expect((await agent.com.atproto.repo.getRecord({ repo: "did:plc:a", collection: "c", rkey: "self" })).data.cid).toBe("cid1");
    expect((await agent.com.atproto.repo.listRecords({ repo: "did:plc:a", collection: "c", limit: 10 })).data.records).toEqual([]);
    expect((await agent.com.atproto.repo.putRecord({ repo: "did:plc:a", collection: "c", rkey: "self", record: { x: 1 } })).data.cid).toBe("cid1");
    expect((await agent.com.atproto.repo.deleteRecord({ repo: "did:plc:a", collection: "c", rkey: "old" })).data).toEqual({});

    expect(calls[0]?.pathname).toBe("/xrpc/com.atproto.repo.getRecord?repo=did%3Aplc%3Aa&collection=c&rkey=self");
    expect(calls[1]?.pathname).toBe("/xrpc/com.atproto.repo.listRecords?repo=did%3Aplc%3Aa&collection=c&limit=10");
    expect(calls[2]).toMatchObject({ pathname: "/xrpc/com.atproto.repo.putRecord", method: "POST" });
    expect(calls[3]).toMatchObject({ pathname: "/xrpc/com.atproto.repo.deleteRecord", method: "POST" });
  });

  it("エラー応答は XrpcError としてメッセージを引き継ぐ", async () => {
    const agent = createPublicAgent("https://public.api.bsky.app", async () =>
      new Response(JSON.stringify({ error: "RecordNotFound", message: "Could not locate record" }), { status: 400 }),
    );
    await expect(agent.getProfile({ actor: "missing" })).rejects.toMatchObject({
      name: "XrpcError",
      status: 400,
      error: "RecordNotFound",
      message: "Could not locate record",
    });
    const err = await agent.getProfile({ actor: "missing" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(XrpcError);
  });
});
