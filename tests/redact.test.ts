import { describe, expect, it } from "vitest";
import { redactUrls, videoRunKey } from "../src/index.js";
import { growth, LINEAR_GROWTH } from "./budget.js";

const M = "MARK3R";

describe("redactUrls", () => {
  it.each([
    `https://cdn.example.com/talk.mp4?signature=${M}`,
    `https://cdn.example.com/talk.mp4?a=1&X-Amz-Signature=${M}&X-Amz-Credential=${M}%2Fus&b=2`,
    `https://storage.example.com/o?X-Goog-Signature=${M}`,
    `https://acct.blob.example.com/v.mp4?sv=2024&se=2026&sig=${M}%3D`,
    `https://d1.example.com/v.mp4?Policy=${M}&Key-Pair-Id=${M}`,
    `https://example.com/v?access_token=${M}#id_token=${M}`,
    `https://example.com/v?apiKey=${M}&auth=${M}&password=${M}&hdnts=${M}`,
    `https://user:${M}@example.com/v.mp4`,
    `https://${M}@example.com/v.mp4`,
    // A value that holds a bracket, alone or in the address of another page.
    `https://example.com/v?token=a)${M}]`,
    `https://proxy.example.com/?url=https%3A%2F%2Fcdn.example.com%2Fv%3Fsignature%3D${M}%26x%3D1`,
  ])("takes the secret out of %s", (url) => {
    const out = redactUrls(url);
    expect(out).not.toContain(M);
    expect(new URL(out).pathname).toBe(new URL(url).pathname);
    expect(redactUrls(out)).toBe(out);
    // And within a sentence, a Markdown link or a page.
    if (!url.includes(")"))
      for (const text of [`ERROR: unable to read ${url}: HTTP Error 500`, `[video](${url})`, `<a href="${url.replace(/&/g, "&amp;")}">`])
        expect(redactUrls(text)).not.toContain(M);
  });

  it("keeps what is not a secret, to the character", () => {
    for (const text of [
      "https://www.youtube.com/watch?v=jNQXAC9IVRw&t=12s",
      "https://player.vimeo.com/video/76979871?h=8272103f6e",
      "https://example.com/v?session=42&key=7&author=me&design=flat&monkey=1",
      "https://example.com/v?url=https%3A%2F%2Fother.example%2Fv%3Fid%3D1",
      "write to user:pass@example.com, or read token=abc in the docs",
      "",
    ])
      expect(redactUrls(text)).toBe(text);
    expect(redactUrls(`(https://a.test/v?sig=${M}&x=1) and more)`)).toBe("(https://a.test/v?sig=REDACTED&x=1) and more)");
  });

  it("keeps what chooses a page under the name of a signature, and masks it where it signs", () => {
    for (const kept of [
      "policy=12",
      "policy=privacy",
      "cancellation_policy=non-refundable",
      "policy_id=12345678",
      "sign=Leo",
      "signature=GDPR",
      "sig=spring-2024",
    ])
      expect(redactUrls(`https://example.com/document?a=1&${kept}`), kept).toBe(`https://example.com/document?a=1&${kept}`);
    // What looks like a credential, whatever stands beside it.
    for (const secret of [
      "policy=eyJTdGF0ZW1lbnQi",
      "sig=a1b2c3",
      "signature=9f86d081884c7d65",
      "sign=dBjftJeZ4CVP",
      "signature=v1-abc123def456",
      "sig=x%2By%3D",
    ])
      expect(redactUrls(`https://example.com/document?${secret}`), secret).toContain("=REDACTED");
    // A name that says more than that is never content; nor is a plain value where a whole scheme stands.
    expect(redactUrls("https://example.com/d?token=one&password=leo&x-amz-signature=abc")).toBe(
      "https://example.com/d?token=REDACTED&password=REDACTED&x-amz-signature=REDACTED",
    );
    expect(redactUrls("https://example.com/d?Expires=1&Signature=abc&Key-Pair-Id=K&policy=12")).toBe(
      "https://example.com/d?Expires=1&Signature=REDACTED&Key-Pair-Id=REDACTED&policy=REDACTED",
    );
  });

  it("looks into an address within the address, whole or relative, encoded once or more or not at all", () => {
    const again = (s: string, times: number): string => (times ? again(encodeURIComponent(s), times - 1) : s);
    for (const inner of ["/report?token=", "report#access_token=", "/report?id=12&password=", "//user:pw@h.test/x?sig=a1", "https://h.test/x?jwt="])
      for (let times = 0; times < 4; times++) {
        const out = redactUrls(`https://example.com/login?next=${again(`${inner}${M}`, times)}&b=2`);
        for (const secret of [M, "pw"]) expect(out, inner).not.toContain(secret);
        expect(out.replace(/%(?:25)*/g, "%")).toMatch(/REDACTED&b=2$/);
      }
    expect(redactUrls(`https://example.com/login?next=%2Freport%3Ftoken%3D${M}`)).toBe("https://example.com/login?next=%2Freport%3Ftoken%3DREDACTED");
    // Badly encoded, or deeper than anybody means it.
    expect(redactUrls(`https://example.com/login?next=%2Freport%3Ftoken%3D${M}%zz`)).not.toContain(M);
    let deep = `token=${M}`;
    for (let i = 0; i < 12; i++) deep = `next=${encodeURIComponent(`/p?${deep}`)}`;
    expect(redactUrls(`https://example.com/login?${deep}`)).not.toContain(M);
    for (const kept of ["next=%2Freport%3Fid%3D12%26policy%3D7", "q=what%20is%20token%3Dabc", "q=why%3F", "q=100%25", "x=1?y=2"])
      expect(redactUrls(`https://example.com/login?${kept}`)).toBe(`https://example.com/login?${kept}`);
  });

  it("reads a long text once", () => {
    const shapes = [
      (n: number) => "a.".repeat(n),
      (n: number) => `https://a.test/?${"a".repeat(n)}`,
      (n: number) => `https://a.test/${"?sig=1&".repeat(Math.floor(n / 7))}`,
      (n: number) => `https://a.test/?sv=1&${"sig=a-&".repeat(Math.floor(n / 7))}`,
      (n: number) => `https://a.test/?a=${"?a=".repeat(Math.floor(n / 3))}`,
      (n: number) => `https://a.test/?a=%3F${"%25".repeat(Math.floor(n / 3))}`,
    ];
    for (const shape of shapes) expect(growth((n) => void redactUrls(shape(n)), 60_000)).toBeLessThan(LINEAR_GROWTH);
  });
});

describe("the key of a run read from a signed address", () => {
  const key = (url: string) => videoRunKey("web", "talk", url);
  it("does not change when the address is signed again", () => {
    const signed = (sig: string) =>
      `https://cdn.example.com/talk.mp4?v=1&X-Amz-Date=${sig}&X-Amz-Credential=${sig}&X-Amz-Signature=${sig}&X-Amz-Expires=${sig}`;
    expect(key(signed("one"))).toBe(key(signed("two")));
    const page = "https://cdn.example.com/talk.mp4?v=1";
    for (const scheme of [
      (sig: string) => `${page}&Expires=${sig}&Signature=${sig}&Key-Pair-Id=${sig}`,
      (sig: string) => `${page}&Policy=${sig}&Signature=${sig}&Key-Pair-Id=${sig}`,
      (sig: string) => `${page}&AWSAccessKeyId=id&Expires=${sig}&Signature=${sig}`,
      (sig: string) => `${page}&sv=2024-11-04&sr=b&sp=r&st=${sig}&se=${sig}&sig=${sig}`,
      (sig: string) => `${page}&hdnts=exp=${sig}~acl=/*~hmac=${sig}`,
    ])
      expect(key(scheme("one"))).toBe(key(scheme("two")));
  });
  it("tells apart two pages that differ by a parameter that only has the name of a signature", () => {
    for (const name of ["signature", "sig", "policy", "expires", "hmac", "hdnts", "Key-Pair-Id", "x-amz-id"])
      expect(key(`https://example.com/watch?${name}=one`), name).not.toBe(key(`https://example.com/watch?${name}=two`));
    // Beside a signature too.
    const signed = (v: string) => `https://example.com/watch?sig=${v}&X-Amz-Credential=c&X-Amz-Signature=s`;
    expect(key(signed("one"))).not.toBe(key(signed("two")));
  });
  it("still tells apart two pages that differ by a token or a session", () => {
    expect(key("https://example.com/talk?token=aaa")).not.toBe(key("https://example.com/talk?token=bbb"));
    expect(key("https://example.com/talk?session=1")).not.toBe(key("https://example.com/talk?session=2"));
    expect(key("https://a.example.com/talk?sig=1")).not.toBe(key("https://b.example.com/talk?sig=1"));
  });
});
