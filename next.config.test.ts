import { describe, expect, it } from "vitest";
import nextConfig from "./next.config";

// The login-code SMS links to aarnalabel.shopaarna.in (telecom reviewers want the
// business name in the link). That address must only ever forward to the real
// site — never serve the app itself, never touch any other host.
describe("brand-name subdomain redirect", async () => {
  const redirects = (await nextConfig.redirects?.()) ?? [];
  const rule = redirects.find((r) =>
    r.has?.some((h) => h.type === "host" && h.value === "aarnalabel.shopaarna.in"),
  );

  it("exists, and is the only redirect (so nothing else changes behaviour)", () => {
    expect(rule).toBeDefined();
    expect(redirects).toHaveLength(1);
  });

  it("forwards the whole path and query to the real site", () => {
    expect(rule?.source).toBe("/:path*");
    expect(rule?.destination).toBe("https://shopaarna.in/:path*");
  });

  it("is temporary, so it can be undone without browsers remembering it", () => {
    expect(rule?.permanent).toBe(false);
  });

  it("matches one exact host only — not the main site", () => {
    const hosts = (rule?.has ?? []).map((h) => ("value" in h ? h.value : undefined));
    expect(hosts).toEqual(["aarnalabel.shopaarna.in"]);
    expect(hosts).not.toContain("shopaarna.in");
  });
});
