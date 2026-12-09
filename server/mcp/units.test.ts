import { describe, expect, test } from "bun:test";
import { normalizeScopes, parseScopeParam, pkceChallenge } from "./oauth-store";
import { RateLimiter } from "./ratelimit";
import { redirectUriMatches, validateRedirectUri } from "./redirect-uri";
import { cleanClientName, parseRegistration } from "./registration";
import { queryString } from "./rest";
import { decodeBase64, decodeWindow, isBinaryMime, isTextMime, readBody, trimUtf8Window } from "./text";

describe("redirect URIs", () => {
  const ok = (uri: string) => expect(validateRedirectUri(uri)).toEqual({ ok: true, uri });
  const bad = (uri: unknown) => expect(validateRedirectUri(uri).ok).toBe(false);

  test("accepted forms", () => {
    for (const uri of [
      "https://claude.ai/api/mcp/auth_callback",
      "https://app.example/cb?x=1",
      "http://localhost:6274/oauth/callback",
      "http://127.0.0.1/cb",
      "http://[::1]:8080/cb",
      "cursor://anysphere.cursor-retrieval/oauth/callback",
      "vscode://vscode.github-authentication/did-authenticate",
      "com.example.app:/oauth2redirect",
      "myapp://callback",
    ])
      ok(uri);
  });

  test("rejected forms", () => {
    for (const uri of [
      "http://example.com/cb",
      "http://localhost.evil.example/cb",
      "http://127.0.0.1.evil.example/cb",
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "data:text/html;base64,AAAA",
      "file:///etc/passwd",
      "blob:https://app.example/uuid",
      "ftp://app.example/cb",
      "wss://app.example/cb",
      "https://app.example/cb#frag",
      "https://user@app.example/cb",
      "https://user:pw@app.example/cb",
      "https://app.example/*",
      "https://",
      "//app.example/cb",
      "/relative",
      "myapp:",
      "myapp:/",
      "",
      " https://app.example/cb",
      "https://app.example/c b",
      "https://app.example/cb\n",
      "https://app.example/\\cb",
      "https://app.example/" + "a".repeat(3000),
      42,
      null,
      undefined,
    ])
      bad(uri);
  });

  test("matching is exact, except for the port of loopback http URIs", () => {
    const registered = ["https://app.example/cb", "http://127.0.0.1/cb", "http://localhost:3000/cb?x=1", "cursor://a.b/c"];
    expect(redirectUriMatches(registered, "https://app.example/cb")).toBe(true);
    expect(redirectUriMatches(registered, "https://app.example/cb/")).toBe(false);
    expect(redirectUriMatches(registered, "https://app.example:444/cb")).toBe(false);
    expect(redirectUriMatches(registered, "https://APP.example/cb")).toBe(false); // plain string comparison, as RFC 6749 and 3986 6.2.1 prescribe
    expect(redirectUriMatches(registered, "http://127.0.0.1:50000/cb")).toBe(true);
    expect(redirectUriMatches(registered, "http://127.0.0.1:50000/other")).toBe(false);
    expect(redirectUriMatches(registered, "http://localhost:1/cb?x=1")).toBe(true);
    expect(redirectUriMatches(registered, "http://localhost:1/cb")).toBe(false);
    expect(redirectUriMatches(registered, "http://[::1]:5/cb")).toBe(false);
    expect(redirectUriMatches(registered, "https://127.0.0.1:50000/cb")).toBe(false);
    expect(redirectUriMatches(registered, "cursor://a.b/c")).toBe(true);
    expect(redirectUriMatches(registered, "cursor://a.b/d")).toBe(false);
    expect(redirectUriMatches(registered, "not a url")).toBe(false);
    expect(redirectUriMatches([], "https://app.example/cb")).toBe(false);
  });
});

describe("client registration", () => {
  test("names are one clean line", () => {
    expect(cleanClientName("  Claude\n\tCode  ")).toBe("Claude Code");
    expect(cleanClientName("evil\u202Egnp.exe")).toBe("evil gnp.exe");
    expect(cleanClientName("\u0000\u0001")).toBe("MCP client");
    expect(cleanClientName(undefined)).toBe("MCP client");
    expect(cleanClientName("x".repeat(500))).toHaveLength(100);
    expect(cleanClientName("Cafe\u0301")).toBe("Caf\u00e9");
  });

  test("parseRegistration normalises metadata and drops duplicates", () => {
    const parsed = parseRegistration({
      client_name: "Tool",
      redirect_uris: ["https://a.example/cb", "https://a.example/cb"],
      client_uri: "https://a.example",
      software_id: "tool",
      logo_uri: "https://a.example/logo.png",
      unknown_field: { nested: true },
    });
    expect(parsed).toEqual({ ok: true, value: { name: "Tool", redirectUris: ["https://a.example/cb"], metadata: { client_uri: "https://a.example", software_id: "tool" } } });
    expect(parseRegistration({ redirect_uris: ["https://a.example/cb"], client_uri: "javascript:alert(1)" })).toMatchObject({ ok: true, value: { metadata: {} } });
    expect(parseRegistration(null)).toMatchObject({ ok: false, error: "invalid_client_metadata" });
    expect(parseRegistration({})).toMatchObject({ ok: false, error: "invalid_redirect_uri" });
    expect(parseRegistration({ redirect_uris: [1] })).toMatchObject({ ok: false, error: "invalid_redirect_uri" });
  });
});

describe("scopes and PKCE", () => {
  test("scope parameters", () => {
    expect(parseScopeParam(null)).toEqual(["read", "write"]);
    expect(parseScopeParam("")).toEqual(["read", "write"]);
    expect(parseScopeParam("read")).toEqual(["read"]);
    expect(parseScopeParam("write")).toEqual(["read", "write"]);
    expect(parseScopeParam("write  read")).toEqual(["read", "write"]);
    expect(parseScopeParam("read admin")).toBeNull();
    expect(parseScopeParam("admin")).toBeNull();
    expect(parseScopeParam("openid")).toBeNull();
    expect(normalizeScopes(["write"])).toEqual(["read", "write"]);
    expect(normalizeScopes(["admin", "read"] as string[])).toEqual(["read"]); // admin can never survive
  });

  test("the RFC 7636 example", () => {
    expect(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });
});

describe("rate limiter", () => {
  test("a fixed window per key", () => {
    const limiter = new RateLimiter(3, 1000);
    expect([1, 2, 3].map(() => limiter.hit("a", 0).ok)).toEqual([true, true, true]);
    const blocked = limiter.hit("a", 500);
    expect(blocked.ok).toBe(false);
    expect(blocked.retryAfter).toBe(1);
    expect(limiter.hit("b", 500).ok).toBe(true);
    expect(limiter.hit("a", 1001).ok).toBe(true); // a new window
  });
});

describe("text windows", () => {
  const enc = (s: string) => new TextEncoder().encode(s);

  test("trimUtf8Window drops a character cut by the window and keeps whole ones", () => {
    const bytes = enc("aé日🎉z"); // 1 + 2 + 3 + 4 + 1 bytes
    expect(bytes.length).toBe(11);
    // Window ends inside the emoji: drop its first bytes.
    expect(trimUtf8Window(bytes.subarray(0, 8), true, false)).toEqual({ start: 0, end: 6 });
    expect(trimUtf8Window(bytes.subarray(0, 9), true, false)).toEqual({ start: 0, end: 6 });
    expect(trimUtf8Window(bytes.subarray(0, 10), true, false)).toEqual({ start: 0, end: 10 }); // the emoji is complete
    expect(trimUtf8Window(bytes.subarray(0, 6), true, false)).toEqual({ start: 0, end: 6 });
    // At the end of the file nothing is dropped.
    expect(trimUtf8Window(bytes.subarray(0, 8), true, true)).toEqual({ start: 0, end: 8 });
    // Window starts inside a character: skip its tail.
    expect(trimUtf8Window(bytes.subarray(2), false, true)).toEqual({ start: 1, end: 9 });
    expect(trimUtf8Window(bytes.subarray(4), false, true)).toEqual({ start: 2, end: 7 });
    expect(trimUtf8Window(bytes.subarray(2), true, true)).toEqual({ start: 0, end: 9 });
    expect(trimUtf8Window(new Uint8Array(0), false, false)).toEqual({ start: 0, end: 0 });
    expect(trimUtf8Window(new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x80]), false, false).start).toBe(3);
  });

  test("every window of every size decodes to a slice of the text", () => {
    const text = "héllo 日本語 🎉 wörld\n".repeat(5);
    const bytes = enc(text);
    for (let length = 4; length < 40; length++) {
      let offset = 0;
      let assembled = "";
      while (offset < bytes.length) {
        const window = bytes.subarray(offset, offset + length);
        const decoded = decodeWindow(window, { atStart: offset === 0, atEnd: offset + length >= bytes.length, declaredText: true })!;
        expect(decoded.lossy).toBe(false);
        assembled += decoded.text;
        const step = decoded.end;
        expect(step).toBeGreaterThan(0);
        offset += step;
      }
      expect(assembled).toBe(text);
    }
  });

  test("binary detection and lossy decoding", () => {
    expect(decodeWindow(new Uint8Array([104, 0, 105]), { atStart: true, atEnd: true, declaredText: true })).toBeNull();
    expect(decodeWindow(new Uint8Array([0xff, 0xfe, 0x41]), { atStart: true, atEnd: true, declaredText: false })).toBeNull();
    expect(decodeWindow(new Uint8Array([0xff, 0x41]), { atStart: true, atEnd: true, declaredText: true })).toMatchObject({ text: "\uFFFDA", lossy: true });
    expect(decodeWindow(enc("plain"), { atStart: true, atEnd: true, declaredText: false })).toMatchObject({ text: "plain", lossy: false });
  });

  test("MIME classification", () => {
    for (const type of ["text/plain", "text/x-python; charset=utf-8", "application/json", "application/ld+json", "application/xml", "image/svg+xml", "application/yaml", "application/atom+xml"]) expect(isTextMime(type)).toBe(true);
    for (const type of ["image/png", "application/pdf", "application/zip", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "audio/mpeg", "video/mp4", "font/woff2"]) expect(isBinaryMime(type)).toBe(true);
    for (const type of ["application/octet-stream", "", null, undefined]) {
      expect(isTextMime(type)).toBe(false);
      expect(isBinaryMime(type)).toBe(false);
    }
    expect(isBinaryMime("image/svg+xml")).toBe(false);
  });

  test("base64 decoding", () => {
    expect(decodeBase64("aGVsbG8=")).toEqual(new Uint8Array(enc("hello")));
    expect(decodeBase64("aGVs\nbG8=")).toEqual(new Uint8Array(enc("hello")));
    expect(decodeBase64("aGVsbG8")).toEqual(new Uint8Array(enc("hello")));
    expect(decodeBase64("-_-_")).toEqual(new Uint8Array([0xfb, 0xff, 0xbf])); // URL-safe alphabet
    expect(decodeBase64("not base64!")).toBeNull();
    expect(decodeBase64("a")).toBeNull();
    expect(decodeBase64("")).toEqual(new Uint8Array(0));
  });

  test("readBody stops reading at the cap", async () => {
    const response = new Response(new ReadableStream({
      start(controller) {
        for (let i = 0; i < 10; i++) controller.enqueue(new Uint8Array(1000).fill(i));
        controller.close();
      },
    }));
    const { bytes, complete } = await readBody(response, 2500);
    expect(bytes.length).toBe(2500);
    expect(complete).toBe(false);
    const small = await readBody(new Response("abc"), 10);
    expect(new TextDecoder().decode(small.bytes)).toBe("abc");
    expect(small.complete).toBe(true);
    expect((await readBody(new Response(null), 10)).bytes.length).toBe(0);
  });
});

describe("REST helpers", () => {
  test("queryString skips empty values", () => {
    expect(queryString({ a: "1", b: undefined, c: null, d: "", e: 0, f: false })).toBe("?a=1&e=0&f=false");
    expect(queryString(undefined)).toBe("");
    expect(queryString({})).toBe("");
    expect(queryString({ q: "a b&c" })).toBe("?q=a+b%26c");
  });
});
