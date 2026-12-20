import { type Context, Hono } from "hono";
import { getCookie } from "hono/cookie";
import { csrf } from "hono/csrf";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { publicOrigin, resolveActor } from "./auth";
import type { AppEnv, Deps } from "./env";
import { ApiError } from "./lib/errors";
import { handleMcp } from "./mcp";
import { markdownError } from "./ops/messages";
import { api, wantsMarkdown } from "./routes/api";
import { assets } from "./routes/assets";
import { authRoutes } from "./routes/webauthn";
import { errorPage, INLINE_SCRIPT_SHA256 } from "./ui/layout";
import { NAV_COOKIE, ui, wantsHtml } from "./ui/routes";

export function createApp(deps: Deps) {
  const app = new Hono<AppEnv>();

  // Scripts and styles come only from /static (plus the one inline script, by hash).
  // Markdown written by agents may show images from anywhere, so img-src stays open, as before this policy. The risk:
  // an agent can put data in an image URL that the browser then requests. Close it with img-src 'self' (or a list of
  // hosts, or an image proxy) if that matters more than external images.
  // Decided (2026-12-20) to keep it open. Whoever writes such a URL already holds the data, and an image cannot read
  // the page or send this site's cookies to another site (Referrer-Policy keeps the page URL out too). Images pointing
  // at this site itself do carry the session cookie, with img-src 'self' as well, so GET routes must stay free of
  // side effects. What opening img-src adds is mainly what the viewer's browser reveals or does: its IP address,
  // User-Agent and when each page is opened, and GET requests to any host the browser can reach, including localhost
  // and the local network. If agents run without direct network access, image URLs become their way out, so revisit
  // this decision then.
  // Referrer-Policy must not be no-referrer: browsers then send "Origin: null" on form posts, and the CSRF checks
  // reject them. hono's defaults also send Cross-Origin-Resource-Policy: same-origin, so other sites cannot embed
  // these responses; nothing here is meant to be embedded.
  app.use(
    secureHeaders({
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", `'sha256-${INLINE_SCRIPT_SHA256}'`],
        styleSrc: ["'self'"],
        imgSrc: ["*"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
      referrerPolicy: "same-origin",
      strictTransportSecurity: "max-age=15552000",
      xFrameOptions: "DENY",
      // Passkeys (publickey-credentials-*) stay allowed.
      permissionsPolicy: { camera: [], microphone: [], geolocation: [] },
    }),
  );

  app.use(async (c, next) => {
    c.set("deps", deps);
    c.set("actor", null);
    await next();
  });

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      const isApi = isApiPath(c.req.path);
      // A page or form post goes to the login page. fetch() from app.js would follow the redirect and take the login
      // page as its answer (a 200), so it gets the 401 and its JSON.
      if (!isApi && err.status === 401 && wantsHtml(c)) return c.redirect("/login");
      if (!isApi && wantsHtml(c)) return htmlError(c, err.status, err.code, err.message);
      return errorResponse(c, err.status, err.code, err.message, err.details);
    }
    if (err instanceof HTTPException) {
      // e.g. the CSRF check's 403 for a form post from another origin.
      if (!isApiPath(c.req.path) && wantsHtml(c)) {
        return htmlError(c, err.status as ContentfulStatusCode, "rejected", err.message || "The request was rejected.");
      }
      return err.getResponse();
    }
    console.error(err);
    if (!isApiPath(c.req.path) && wantsHtml(c)) return htmlError(c, 500, "internal", "Internal server error.");
    return errorResponse(c, 500, "internal", "Internal server error.");
  });

  app.notFound((c) => {
    if (!isApiPath(c.req.path) && wantsHtml(c)) return htmlError(c, 404, "not_found", "There is no page at this address.");
    return c.text("404 Not Found", 404);
  });

  // API: bearer tokens (agents) or the browser session (web UI).
  app.use("/api/*", async (c, next) => {
    // The guide is public: a stale or malformed Authorization header must not turn it into a 401.
    if (c.req.path === "/api/guide") return next();
    const actor = await resolveActor(c);
    // Cookie-authenticated writes must come from our own pages.
    if (actor?.type === "owner" && !["GET", "HEAD", "OPTIONS"].includes(c.req.method) && !c.req.header("Authorization")) {
      if (c.req.header("Origin") !== publicOrigin(c)) {
        throw new ApiError(403, "forbidden", "Cross-origin request rejected.");
      }
    }
    c.set("actor", actor);
    await next();
  });
  app.route("/api", api);

  // MCP (Streamable HTTP): a thin adapter that calls the API above with the same bearer token.
  app.post("/mcp", (c) => handleMcp(c, (req) => app.fetch(req)));
  app.on(["GET", "DELETE"], "/mcp", (c) => {
    c.header("Allow", "POST");
    return c.json({ error: { code: "method_not_allowed", message: "This MCP server is stateless: use POST." } }, 405);
  });

  // Everything else is the web UI, authenticated by the session cookie only.
  app.use("*", csrf({ origin: (origin, c) => origin === publicOrigin(c) }));
  app.use("*", async (c, next) => {
    if (!c.req.header("Authorization")) c.set("actor", await resolveActor(c));
    await next();
  });
  app.route("/", assets);
  app.route("/auth", authRoutes);
  app.route("/", ui);

  return app;
}

/** An error as JSON, or as text when Markdown was asked for (the same choice as a successful response). */
function errorResponse(
  c: Context<AppEnv>,
  status: ContentfulStatusCode,
  code: string,
  message: string,
  details?: Record<string, unknown>,
) {
  if (wantsMarkdown(c)) return c.text(markdownError(code, message, details), status);
  return c.json({ error: { code, message, ...details } }, status);
}


const isApiPath = (path: string) => path.startsWith("/api/") || path.startsWith("/auth/") || path === "/mcp";


function htmlError(c: Context<AppEnv>, status: ContentfulStatusCode, code: string, message: string) {
  try {
    return c.html(
      errorPage({
        status,
        code,
        message,
        back: backLink(c),
        loggedIn: c.get("actor")?.type === "owner",
        navCollapsed: getCookie(c, NAV_COOKIE) === "collapsed",
      }),
      status,
    );
  } catch (err) {
    // An error page that fails to render must not hide the original error.
    console.error(err);
    return c.text(`Error (${code}): ${message}\n`, status);
  }
}

// The page the form was on, when the browser says so (Referrer-Policy is same-origin), else the state list.
function backLink(c: Context<AppEnv>): string {
  const referer = c.req.header("Referer");
  if (!referer) return "/";
  try {
    const url = new URL(referer);
    return url.origin === publicOrigin(c) ? url.pathname + url.search : "/";
  } catch {
    return "/";
  }
}
