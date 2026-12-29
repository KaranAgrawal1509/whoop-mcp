// Personal WHOOP MCP server for Claude, on Cloudflare Workers.
// Claude logs in here with OAuth; you prove it's you by logging in to WHOOP.
import {
  AuthorizationError, authorizationErrorRedirect, CimdFetchError, OAuthProvider,
} from "@cloudflare/workers-oauth-provider";
import { mcpHandler } from "./mcp.js";
import { requestToken, tokenStore, whoopGet } from "./whoop.js";

export { WhoopTokens } from "./whoop.js";

// Access can only ever be handed to Claude.
const CLAUDE_CALLBACKS = ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"];
const WHOOP_SCOPES = "offline read:recovery read:cycles read:sleep read:workout read:profile read:body_measurement";

const escape = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title, body, { status = 200, headers = new Headers() } = {}) {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>:root{color-scheme:light dark}body{font:17px/1.5 system-ui;max-width:26rem;margin:15vh auto;padding:0 1.25rem}
h1{font-size:1.5rem;line-height:1.25}button{font:inherit;padding:.7rem 1.2rem;border-radius:.6rem;border:1px solid #8888;cursor:pointer}
button[value=approve]{background:#0a7d4f;border-color:#0a7d4f;color:#fff}</style>
<h1>${title}</h1>${body}</html>`, { status, headers });
}

const redirect = (headers, to) => {
  headers.set("Location", to);
  return new Response(null, { status: 302, headers });
};

async function showConsent(request, oauth) {
  const auth = await oauth.parseAuthRequest(request);
  if (!CLAUDE_CALLBACKS.includes(auth.redirectUri)) {
    return page("Not allowed", "<p>This server only connects to Claude.</p>", { status: 403 });
  }
  const details = await oauth.describeConsent(auth);
  const { handle, headers } = await oauth.beginConsent(auth);
  return page("Let Claude read your WHOOP data?", `
<p>Claude will be able to read your recovery, sleep, workouts, strain and body measurements. It can't change anything.</p>
<p>Requested by <strong>${escape(details.clientName)}</strong>. Access goes to <strong>${escape(details.redirectHost)}</strong>.</p>
<p>Continue only if you just started this from your own Claude account.</p>
<form method="post"><input type="hidden" name="handle" value="${escape(handle)}">
<button name="decision" value="approve">Continue to WHOOP</button> <button name="decision" value="deny">Cancel</button></form>`,
  { headers });
}

async function answerConsent(request, env, oauth, origin) {
  const form = await request.formData();
  const handle = String(form.get("handle"));
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const approved = await oauth.approveConsent(request, handle);
  const { state, headers } = await oauth.beginUpstream(approved.request, { headers: approved.headers });
  const base = env.WHOOP_BASE ?? "https://api.prod.whoop.com";
  return redirect(headers, `${base}/oauth/oauth2/auth?${new URLSearchParams({
    response_type: "code", client_id: env.WHOOP_CLIENT_ID, redirect_uri: `${origin}/callback`,
    scope: WHOOP_SCOPES, state,
  })}`);
}

async function whoopCallback(request, env, oauth, origin) {
  const { request: auth, headers } = await oauth.finishUpstream(request);
  const code = new URL(request.url).searchParams.get("code");
  if (!code) return redirect(headers, authorizationErrorRedirect(auth, "access_denied"));

  const token = await requestToken(env, { grant_type: "authorization_code", code, redirect_uri: `${origin}/callback` });
  if (token.error) {
    console.error("WHOOP token exchange failed", token.error);
    return page("WHOOP login failed", `<p>WHOOP returned error ${token.error}. Go back to Claude and try again.</p>`, { status: 502, headers });
  }
  const me = await whoopGet(env, "/v2/user/profile/basic", token.access);
  if (!me.ok) return page("WHOOP login failed", "<p>Could not read your WHOOP profile. Try again.</p>", { status: 502, headers });
  if (!env.OWNER_ID || String((await me.json()).user_id) !== String(env.OWNER_ID)) {
    return page("Not your server", "<p>This server is private to one WHOOP account, and it isn't this one.</p>", { status: 403, headers });
  }
  await tokenStore(env).set(token);
  const { redirectTo } = await oauth.completeAuthorization({
    request: auth, userId: String(env.OWNER_ID), metadata: {}, scope: auth.scope, props: {},
  });
  return redirect(headers, redirectTo);
}

const site = {
  async fetch(request, env) {
    const { pathname, origin } = new URL(request.url);
    const oauth = env.OAUTH_PROVIDER;
    try {
      if (pathname === "/authorize" && request.method === "GET") return await showConsent(request, oauth);
      if (pathname === "/authorize" && request.method === "POST") return await answerConsent(request, env, oauth, origin);
      if (pathname === "/callback" && request.method === "GET") return await whoopCallback(request, env, oauth, origin);
    } catch (e) {
      if (!(e instanceof AuthorizationError || e instanceof CimdFetchError)) throw e;
      return page("That didn't work", `<p>${escape(e.description ?? "Claude could not be verified.")}</p><p>Go back to Claude and connect again.</p>`, { status: 400 });
    }
    return new Response("Not found", { status: 404 });
  },
};

const providers = new Map();
function provider(origin) {
  if (!providers.has(origin)) {
    providers.set(origin, new OAuthProvider({
      apiRoute: "/mcp",
      apiHandler: mcpHandler,
      defaultHandler: site,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: ["whoop:read", "offline_access"],
      requiredScopes: ["whoop:read"],
      resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin], resource_name: "WHOOP" },
      clientRegistrationCallback: ({ clientMetadata }) => {
        const uris = clientMetadata.redirect_uris;
        if (!Array.isArray(uris) || !uris.length || !uris.every((u) => CLAUDE_CALLBACKS.includes(u))) {
          return { code: "access_denied", status: 403, description: "Only Claude can register with this server." };
        }
      },
    }));
  }
  return providers.get(origin);
}

export default {
  fetch: (request, env, ctx) => provider(new URL(request.url).origin).fetch(request, env, ctx),
};
