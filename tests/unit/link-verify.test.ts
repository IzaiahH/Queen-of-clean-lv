import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, set: () => {} }) }));
process.env.SESSION_SECRET ??= "test-secret-test-secret-123";
const { codeMatches, currentCode, maskEmail } = await import("@/lib/server/link-verify");

const H = "a".repeat(64);
const T = Date.UTC(2026, 11, 8, 12, 0, 0);

describe("emailed link codes", () => {
  it("accepts the current code and the previous window's, nothing older", () => {
    const code = currentCode("quote", H, "Pat@Example.com", T);
    expect(code).toMatch(/^\d{6}$/);
    expect(codeMatches("quote", H, "pat@example.com", code, T)).toBe(true);
    expect(codeMatches("quote", H, "pat@example.com", code, T + 10 * 60 * 1000)).toBe(true);
    expect(codeMatches("quote", H, "pat@example.com", code, T + 20 * 60 * 1000)).toBe(false);
  });
  it("is bound to the link, its kind and the email", () => {
    const code = currentCode("quote", H, "pat@example.com", T);
    expect(codeMatches("appointment", H, "pat@example.com", code, T)).toBe(false);
    expect(codeMatches("quote", "b".repeat(64), "pat@example.com", code, T)).toBe(false);
    expect(codeMatches("quote", H, "someone@else.com", code, T)).toBe(false);
    expect(codeMatches("quote", H, "pat@example.com", "12345", T)).toBe(false);
  });
  it("masks the email", () => {
    expect(maskEmail("joleen@gmail.com")).toBe("jo•••@gmail.com");
    expect(maskEmail(null)).toBeNull();
  });
});
