import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";

// --- Scenario knobs the mock reads -----------------------------------------
// `mockUser`         — whose token getClaims() verifies (a refreshed session ⇒
//                      user, or null for the logged-out path).
// `refreshedCookies` — cookies Supabase writes via setAll() during getClaims(),
//                      i.e. the freshly *rotated* auth token. The whole point
//                      of the test is that these must survive onto whatever
//                      response the middleware returns — including redirects.
let mockUser: { id: string } | null = null;
let refreshedCookies: Array<{
  name: string;
  value: string;
  options: Record<string, unknown>;
}> = [];

vi.mock("@supabase/ssr", () => ({
  createServerClient: (
    _url: string,
    _key: string,
    opts: {
      cookies: { setAll: (c: typeof refreshedCookies) => void };
    },
  ) => ({
    auth: {
      // Mirrors real auth-js: an expired access token is transparently
      // refreshed inside getClaims(), which rotates the refresh token and
      // pushes the new cookies through setAll() before resolving.
      getClaims: async () => {
        if (refreshedCookies.length) opts.cookies.setAll(refreshedCookies);
        const user = mockUser as
          | { id: string; app_metadata?: Record<string, unknown> }
          | null;
        return user
          ? { data: { claims: { sub: user.id, app_metadata: user.app_metadata } }, error: null }
          : { data: null, error: null };
      },
    },
  }),
}));

// Imported after the mock is registered.
const { middleware } = await import("./middleware");

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://test.supabase.co";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key";
  mockUser = null;
  refreshedCookies = [];
});

afterEach(() => vi.clearAllMocks());

const ROTATED = {
  name: "sb-test-auth-token",
  value: "rotated-refresh-token",
  options: { path: "/", httpOnly: true },
};

describe("middleware — refreshed auth cookies survive redirects", () => {
  it("carries the rotated token when redirecting a signed-in user off /login", async () => {
    mockUser = { id: "user-1" };
    refreshedCookies = [ROTATED];

    const res = await middleware(
      new NextRequest("https://app.test/login"),
    );

    // Redirect to /dashboard…
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/dashboard");
    // …and the rotated cookie MUST ride along, otherwise the browser keeps
    // replaying the now-consumed refresh token and the session wedges until
    // the user manually clears cookies.
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });

  it("carries the rotated token when redirecting an unauth user to /login", async () => {
    mockUser = null;
    // Even on the logged-out path getClaims() may emit cookie writes (e.g.
    // clearing a dead session); those must not be dropped on the redirect.
    refreshedCookies = [{ ...ROTATED, value: "cleared" }];

    const res = await middleware(
      new NextRequest("https://app.test/dashboard"),
    );

    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/login");
    expect(res.cookies.get(ROTATED.name)?.value).toBe("cleared");
  });

  it("redirects a signed-in user with an invite token to /join/<token>", async () => {
    mockUser = { id: "user-1" };
    refreshedCookies = [ROTATED];

    const res = await middleware(
      new NextRequest("https://app.test/login?invite=abc123"),
    );

    expect(res.headers.get("location")).toContain("/join/abc123");
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });

  it("passes through (no redirect) for a signed-in user on a protected page", async () => {
    mockUser = { id: "user-1" };
    refreshedCookies = [ROTATED];

    const res = await middleware(
      new NextRequest("https://app.test/dashboard"),
    );

    // No redirect — the normal NextResponse.next() already carries cookies.
    expect(res.headers.get("location")).toBeNull();
    expect(res.cookies.get(ROTATED.name)?.value).toBe(ROTATED.value);
  });
});

describe("middleware — every dashboard route requires a session", () => {
  // Read the route group rather than hard-coding a list, so a new page added
  // under src/app/(dashboard)/ fails here until it is added to
  // protectedPaths. /flows, /agents and /notifications were missed that way
  // and rendered a broken page to signed-out visitors instead of redirecting.
  const dashboardRoutes = readdirSync(join(__dirname, "app", "(dashboard)"), {
    withFileTypes: true,
  })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `/${entry.name}`);

  it("finds the dashboard route group", () => {
    expect(dashboardRoutes).toContain("/dashboard");
  });

  it.each(dashboardRoutes)("redirects a signed-out visitor from %s to /login", async (route) => {
    mockUser = null;

    const res = await middleware(new NextRequest(`https://app.test${route}`));

    expect(res.status).toBe(307);
    expect(new URL(res.headers.get("location")!).pathname).toBe("/login");
  });
});

describe("middleware — gateway agents stay inside the embedded inbox", () => {
  const gateway = (scope: "all" | "assigned") => ({
    id: "agent-1",
    app_metadata: { source: "upc-gateway", inbox_scope: scope },
  });

  it.each(["all", "assigned"] as const)("redirects a %s-scope gateway agent off the dashboard to /embed/inbox", async (scope) => {
    mockUser = gateway(scope) as never;
    const res = await middleware(new NextRequest("https://app.test/inbox?c=abc"));
    expect(res.status).toBe(307);
    expect(new URL(res.headers.get("location")!).pathname).toBe("/embed/inbox");
  });

  it("redirects other dashboard pages too (contacts, settings, /)", async () => {
    mockUser = gateway("all") as never;
    for (const path of ["/contacts", "/settings/team", "/broadcasts", "/"]) {
      const res = await middleware(new NextRequest(`https://app.test${path}`));
      expect(res.status, path).toBe(307);
      expect(new URL(res.headers.get("location")!).pathname, path).toBe("/embed/inbox");
    }
  });

  it("lets them use /embed pages", async () => {
    mockUser = gateway("all") as never;
    const res = await middleware(new NextRequest("https://app.test/embed/chat?c=abc"));
    expect(res.status).toBe(200);
  });

  it("lets them call the APIs the embedded inbox uses", async () => {
    mockUser = gateway("all") as never;
    for (const path of ["/api/whatsapp/send", "/api/whatsapp/health", "/api/quick-replies", "/api/ai/draft"]) {
      const res = await middleware(new NextRequest(`https://app.test${path}`));
      expect(res.status, path).toBe(200);
    }
  });

  it("blocks the other APIs with 403", async () => {
    mockUser = gateway("all") as never;
    for (const path of ["/api/account/members", "/api/automations", "/api/flows", "/api/contacts/1", "/api/v1/contacts", "/api/whatsapp/config", "/api/whatsapp/broadcast", "/api/ai/knowledge"]) {
      const res = await middleware(new NextRequest(`https://app.test${path}`));
      expect(res.status, path).toBe(403);
    }
  });

  it("leaves normal CRM users alone", async () => {
    mockUser = { id: "owner", app_metadata: { provider: "email" } } as never;
    for (const path of ["/inbox", "/settings", "/api/account/members"]) {
      const res = await middleware(new NextRequest(`https://app.test${path}`));
      expect(res.status, path).toBe(200);
    }
  });
});

describe("middleware — a frame of the admin app whose session died", () => {
  it("sends an embed page to /embed/expired, not /login, when the frame has the embed cookie", async () => {
    mockUser = null;
    const res = await middleware(
      new NextRequest("https://app.test/embed/chat?c=abc", { headers: { cookie: "wacrm-embed=1" } }),
    );
    expect(res.status).toBe(307);
    const location = new URL(res.headers.get("location")!);
    expect(location.pathname).toBe("/embed/expired");
    expect(location.search).toBe("");
  });

  it("still sends a plain browser (no embed cookie) to /login", async () => {
    mockUser = null;
    const res = await middleware(new NextRequest("https://app.test/embed/chat"));
    expect(new URL(res.headers.get("location")!).pathname).toBe("/login");
  });

  it("does not loop: /embed/expired itself is reachable without a session", async () => {
    mockUser = null;
    const res = await middleware(
      new NextRequest("https://app.test/embed/expired", { headers: { cookie: "wacrm-embed=1" } }),
    );
    expect(res.status).toBe(200);
  });

  it("keeps the dashboard on /login even with the embed cookie", async () => {
    mockUser = null;
    const res = await middleware(
      new NextRequest("https://app.test/dashboard", { headers: { cookie: "wacrm-embed=1" } }),
    );
    expect(new URL(res.headers.get("location")!).pathname).toBe("/login");
  });
});
