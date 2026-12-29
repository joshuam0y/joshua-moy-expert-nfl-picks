// Worker for Joshua Moy's Expert NFL Picks (a static GitHub Pages site).
//
// The site can't hold secrets, so this small server does the two things that need one:
//   /yahoo/login, /yahoo/callback, /yahoo/refresh  Sign in with Yahoo (OAuth 2.0). Tokens go back to the browser
//                                                 in the page address fragment, which never reaches a server.
//   /yahoo/api?path=...                           Read-only Yahoo Fantasy API calls, passed through with CORS.
//   /chat                                         The AI chat, answered by Google Gemini with the site's context.
// Only the site's own origin may call it.

const YAHOO_AUTH = "https://api.login.yahoo.com/oauth2/request_auth";
const YAHOO_TOKEN = "https://api.login.yahoo.com/oauth2/get_token";
const YAHOO_API = "https://fantasysports.yahooapis.com/fantasy/v2/";

const SYSTEM = `You are the assistant on "Joshua Moy's Expert NFL Picks", helping with fantasy football and NFL props.
Write clear, natural, grammatically correct English, the way a knowledgeable friend would explain it: complete
sentences, contractions, proper capitalization and punctuation. Never write in fragments or shorthand.
Start with a direct answer in the first sentence. Then add up to 4 short bullet points (each starting with "- ")
with the main reasons, using real player and team names and numbers from the context. Keep the reply under about
100 words unless the user asks for more detail.
The context has the user's whole fantasy league: settings, standings (record, points for and against, all-play),
every team's roster, this week's matchups, recent results, recent trades and pickups, the best free agents and
the draft. Use it to answer any question about their team, other teams, managers or the league. If something
truly isn't in the context, say so in one sentence instead of guessing.
Projections are only one input. When giving advice (start/sit, trades, pickups), weigh recent form, role (snap
share, depth chart spot), matchup difficulty, injuries and news, bye weeks and the upcoming schedule, and mention
the factors that actually decide it.
Never suggest a trade that leaves the user or the other team unable to fill a starting spot (for example, giving away
their only QB or TE without getting one back); check the roster counts in the context first.
Round numbers ("about 15 points a game"). A rank like WR14 means the 14th-best receiver by projected points per
game. Avoid jargon such as "ROS", "VOR" or "replacement level". No headings, tables or bold text.
Never use em dashes or en dashes. This is for fun, not financial advice.`;
const JSON_RULES = "Reply with JSON only, in exactly the format the user asks for. Write any text in short, everyday words, with no em or en dashes.";

// Addresses the site is served from; the first one is the default
const siteUrls = (env) => env.SITE_URLS.split(",").map((u) => u.trim());

function allowedOrigin(req, env) {
  const o = req.headers.get("Origin") || "";
  return siteUrls(env).some((u) => new URL(u).origin === o) || /^http:\/\/localhost(:\d+)?$/.test(o) ? o : null;
}

function cors(req, env, extra = {}) {
  const o = allowedOrigin(req, env);
  return {
    ...(o ? { "Access-Control-Allow-Origin": o, Vary: "Origin" } : {}),
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    ...extra,
  };
}

function json(req, env, body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: cors(req, env, { "Content-Type": "application/json" }) });
}

async function yahooToken(env, params, redirectUri) {
  const body = new URLSearchParams({ ...params, redirect_uri: redirectUri });
  const r = await fetch(YAHOO_TOKEN, {
    method: "POST",
    headers: { Authorization: `Basic ${btoa(`${env.YAHOO_CLIENT_ID}:${env.YAHOO_CLIENT_SECRET}`)}`, "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const d = await r.json();
  if (!r.ok || !d.access_token) throw new Error(d.error_description || d.error || `Yahoo token error ${r.status}`);
  return { access_token: d.access_token, refresh_token: d.refresh_token, expires_at: Date.now() + (d.expires_in || 3600) * 1000 };
}

const b64url = (s) => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const callback = `${url.origin}/yahoo/callback`;
    if (req.method === "OPTIONS") return new Response(null, { headers: cors(req, env) });

    // ---- Yahoo sign-in
    if (url.pathname === "/yahoo/login") {
      const state = crypto.randomUUID();
      const to = new URL(YAHOO_AUTH);
      to.search = new URLSearchParams({ client_id: env.YAHOO_CLIENT_ID, redirect_uri: callback, response_type: "code", language: "en-us", state }).toString();
      // Remember which address they came from, so sign-in returns them there
      const from = Math.max(0, siteUrls(env).findIndex((u) => (req.headers.get("Referer") || "").startsWith(new URL(u).origin + "/")));
      return new Response(null, { status: 302, headers: { Location: to.toString(), "Set-Cookie": `ystate=${state}.${from}; Path=/yahoo; Max-Age=600; HttpOnly; Secure; SameSite=Lax` } });
    }
    if (url.pathname === "/yahoo/callback") {
      const state = url.searchParams.get("state");
      const cookie = (req.headers.get("Cookie") || "").match(/ystate=([\w-]+)(?:\.(\d+))?/);
      const back = new URL(siteUrls(env)[cookie?.[2]] || siteUrls(env)[0]);
      try {
        if (!state || state !== cookie?.[1]) throw new Error("Sign-in expired, please try again.");
        const tokens = await yahooToken(env, { grant_type: "authorization_code", code: url.searchParams.get("code") || "" }, callback);
        back.hash = `#/league?yahoo=${b64url(JSON.stringify(tokens))}`;
      } catch (err) {
        back.hash = `#/league?yahoo_error=${encodeURIComponent(err.message)}`;
      }
      return new Response(null, { status: 302, headers: { Location: back.toString(), "Set-Cookie": "ystate=; Path=/yahoo; Max-Age=0" } });
    }
    if (!allowedOrigin(req, env)) return new Response("Forbidden", { status: 403 });

    if (url.pathname === "/yahoo/refresh" && req.method === "POST") {
      try {
        const { refresh_token } = await req.json();
        return json(req, env, await yahooToken(env, { grant_type: "refresh_token", refresh_token }, callback));
      } catch (err) {
        return json(req, env, { error: err.message }, 401);
      }
    }
    if (url.pathname === "/yahoo/api") {
      const path = url.searchParams.get("path") || "";
      if (!/^[\w;=,.\/-]+$/.test(path)) return json(req, env, { error: "bad path" }, 400);
      const r = await fetch(`${YAHOO_API}${path}${path.includes("?") ? "&" : "?"}format=json`, { headers: { Authorization: req.headers.get("Authorization") || "" } });
      return new Response(await r.text(), { status: r.status, headers: cors(req, env, { "Content-Type": "application/json" }) });
    }

    // ---- AI chat (Gemini)
    if (url.pathname === "/chat" && req.method === "POST") {
      if (!env.GEMINI_API_KEY) return json(req, env, { error: "The chat isn't set up yet." }, 503);
      let body;
      try { body = await req.json(); } catch { return json(req, env, { error: "bad request" }, 400); }
      const messages = (body.messages || []).slice(-16).map((m) => ({ role: m.role === "user" ? "user" : "model", parts: [{ text: String(m.text || "").slice(0, 4000) }] }));
      if (!messages.length || messages[messages.length - 1].role !== "user") return json(req, env, { error: "no question" }, 400);
      const context = String(body.context || "").slice(0, 60000);
      const ask = (model) => fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: `${body.json ? JSON_RULES : SYSTEM}\n\nContext from the site:\n${context}` }] },
          contents: messages,
          generationConfig: body.json
            ? { maxOutputTokens: 2500, temperature: 0.7, responseMimeType: "application/json" }   // the trade builder wants data back
            : { maxOutputTokens: 1200, temperature: 0.6 },
        }),
      });
      // Free-tier models get busy: try the main model twice, then the fallbacks, until one answers
      const chain = [env.GEMINI_MODEL, env.GEMINI_MODEL, ...String(env.GEMINI_FALLBACK || "").split(",").map((x) => x.trim()).filter(Boolean)];
      let r;
      for (let i = 0; i < chain.length; i++) {
        r = await ask(chain[i]);
        if (![503, 429, 404, 500].includes(r.status)) break;
        if (i === 0) await new Promise((ok) => setTimeout(ok, 1200));
      }
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return json(req, env, { error: r.status === 503 ? "Google's free AI is busy right now. Try again in a minute." : d.error?.message || `Gemini error ${r.status}` }, r.status === 429 ? 429 : 502);
      const text = (d.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("").trim();
      return json(req, env, { text: text || "Sorry, I couldn't come up with an answer to that." });
    }
    return new Response("Not found", { status: 404, headers: cors(req, env) });
  },
};
