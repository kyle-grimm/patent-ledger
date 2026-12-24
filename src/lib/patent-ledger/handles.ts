import type {
  Candidate,
  EnrichTarget,
  HandleAttempt,
  HandleCandidate,
  HandleLink,
  HandlesRequest,
  HandlesResponse,
  LedgerKeys,
} from "./types";
import { UPSTREAM } from "./upstream";
import { employerFromAssignee } from "./company";
import { score } from "./enrich";
import { needsAiReview, reviewCandidates } from "./llm";

/**
 * "Fast / broad" social-handle discovery for one inventor.
 *
 * This is the low-certainty, lead-generation tier: it is meant to surface things to *check*,
 * never ground truth, so nothing here is auto-saved to the ledger.
 *
 *  - GitHub (real API): GET /search/users by name (+ location), then GET /users/{login} on the
 *    top few, scored against the inventor with the same 0–100 scorer the LinkedIn enrichment uses.
 *  - X-ray searches (links only, instant): one-click Google / Scholar / ORCID searches across
 *    GitHub, X/Twitter, GitLab, personal sites — the "broad net" the user clicks through.
 *  - Username pivot (links only): the best GitHub login guessed across other sites that put the
 *    username in the profile URL. Same handle ≠ same person, so these are flagged as guesses.
 *  - Lightweight-model review: the medium-confidence GitHub candidates (the ones a shared name
 *    alone can't settle) are handed to a small, fast model to look for real commonalities with the
 *    inventor. Advisory only, and skipped when no Anthropic key is configured.
 *
 * GitHub works unauthenticated (low rate limit); a server GITHUB_TOKEN raises the limit.
 */
export async function findHandles(req: HandlesRequest, keys: LedgerKeys): Promise<HandlesResponse> {
  const t = normalise(req.inventor);
  const attempts: HandleAttempt[] = [];
  let github: HandleCandidate[] = [];

  const started = Date.now();
  try {
    github = await viaGithub(t, keys.github);
    attempts.push({
      source: "github",
      status: github.length ? "match" : "no_match",
      detail: github.length ? `${github.length} candidate(s)` : undefined,
      ms: Date.now() - started,
    });
  } catch (err) {
    attempts.push({ source: "github", status: "error", detail: err instanceof Error ? err.message : String(err), ms: Date.now() - started });
  }

  // Lightweight-model pass over the ambiguous middle band, when a key is available.
  const toReview = github.filter(needsAiReview);
  if (keys.anthropic && toReview.length) {
    const aiStarted = Date.now();
    try {
      const verdicts = await reviewCandidates(t, github, req.searchQuery, keys.anthropic);
      const byUser = new Map(verdicts.map((v) => [v.username, v]));
      github = github.map((c) => {
        const v = byUser.get(c.username);
        return v ? { ...c, ai: { verdict: v.verdict, confidence: v.confidence, commonalities: v.commonalities, note: v.note } } : c;
      });
      attempts.push({
        source: "anthropic",
        status: verdicts.length ? "match" : "no_match",
        detail: `reviewed ${toReview.length}, ${verdicts.length} verdict(s)`,
        ms: Date.now() - aiStarted,
      });
    } catch (err) {
      attempts.push({ source: "anthropic", status: "error", detail: err instanceof Error ? err.message : String(err), ms: Date.now() - aiStarted });
    }
  } else if (toReview.length) {
    attempts.push({ source: "anthropic", status: "skipped", detail: "no Anthropic key", ms: 0 });
  }

  const links = buildLinks(t, req.searchQuery, github[0]?.username);
  return { github, links, attempts };
}

type Target = Required<Pick<EnrichTarget, "firstName" | "lastName" | "fullName">> & EnrichTarget;

function normalise(t: EnrichTarget): Target {
  const firstName = (t.firstName || "").trim();
  const lastName = (t.lastName || "").trim();
  return {
    ...t,
    firstName,
    lastName,
    fullName: (t.fullName || `${firstName} ${lastName}`).trim(),
    assignee: t.assignee?.trim() || undefined,
  };
}

/* ───────────────────────── GitHub ───────────────────────── */

interface GithubUser {
  login?: string;
  html_url?: string;
  avatar_url?: string;
  name?: string | null;
  company?: string | null;
  location?: string | null;
  bio?: string | null;
}

async function viaGithub(t: Target, token?: string): Promise<HandleCandidate[]> {
  const first = t.firstName.split(/\s+/)[0] || "";
  const name = [first, t.lastName].filter(Boolean).join(" ").trim();
  if (!name) return [];

  const q = [name, "in:name", t.city ? `location:"${t.city}"` : ""].filter(Boolean).join(" ");
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "patent-ledger",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const searchRes = await fetch(`${UPSTREAM.github}/search/users?q=${encodeURIComponent(q)}&per_page=10`, { headers, cache: "no-store" });
  if (searchRes.status === 401) throw new Error("GitHub rejected the token (401).");
  if (searchRes.status === 403) throw new Error("GitHub rate limit (403). Add a GITHUB_TOKEN for a higher limit.");
  if (searchRes.status === 422) throw new Error("GitHub rejected the search query (422).");
  if (!searchRes.ok) throw new Error(`GitHub search error ${searchRes.status}.`);

  const body = (await searchRes.json()) as { items?: GithubUser[] };
  const logins = (body.items || []).map((u) => u.login).filter((l): l is string => !!l).slice(0, 4);

  const details = await Promise.all(
    logins.map(async (login) => {
      try {
        const res = await fetch(`${UPSTREAM.github}/users/${encodeURIComponent(login)}`, { headers, cache: "no-store" });
        if (!res.ok) return { login } as GithubUser;
        return (await res.json()) as GithubUser;
      } catch {
        return { login } as GithubUser;
      }
    }),
  );

  const candidates = details.map((d) => {
    const login = d.login || "";
    const nameForScore = d.name || prettifyLogin(login);
    const scored = score(
      { provider: "apify", fullName: nameForScore, company: d.company || undefined, location: d.location || undefined, score: 0, reasons: [] } as Candidate,
      t,
      d.bio || undefined,
    );
    const c: HandleCandidate = {
      source: "github",
      username: login,
      url: d.html_url || `https://github.com/${login}`,
      name: d.name || undefined,
      company: d.company || undefined,
      location: d.location || undefined,
      bio: d.bio || undefined,
      avatarUrl: d.avatar_url || undefined,
      score: scored.score,
      reasons: scored.reasons,
    };
    return c;
  });

  return candidates.sort((a, b) => b.score - a.score);
}

/** "jane-smith" / "jane_smith" / "jane.smith" → "jane smith"; a run-together login is left as-is. */
function prettifyLogin(login: string): string {
  return login.replace(/[-_.]+/g, " ").trim().toLowerCase();
}

/* ─────────────────── x-ray + username pivot ─────────────────── */

function buildLinks(t: Target, searchQuery: string | undefined, topLogin: string | undefined): HandleLink[] {
  const brand = employerFromAssignee(t.assignee, t.fullName).brand || t.assignee || "";
  const kw = (searchQuery || "").trim();
  const name = t.fullName;
  const quoted = `"${name}"`;
  const g = (q: string) => `https://www.google.com/search?q=${encodeURIComponent(q)}`;
  const terms = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" ");

  const links: HandleLink[] = [
    { label: "GitHub", kind: "xray", url: g(terms("site:github.com", quoted, brand)) },
    { label: "X / Twitter", kind: "xray", url: g(terms("site:x.com OR site:twitter.com", quoted, brand)) },
    { label: "GitLab", kind: "xray", url: g(terms("site:gitlab.com", quoted, brand)) },
    { label: "Google Scholar", kind: "xray", url: `https://scholar.google.com/scholar?q=${encodeURIComponent(terms(quoted, brand, kw))}` },
    { label: "ORCID", kind: "xray", url: `https://orcid.org/orcid-search/search?searchQuery=${encodeURIComponent(name)}` },
    { label: "Personal site / web", kind: "xray", url: g(terms(quoted, brand, kw)) },
  ];

  if (topLogin) {
    const u = encodeURIComponent(topLogin);
    const pivots: [string, string][] = [
      ["GitHub", `https://github.com/${u}`],
      ["GitLab", `https://gitlab.com/${u}`],
      ["X / Twitter", `https://x.com/${u}`],
      ["Dev.to", `https://dev.to/${u}`],
      ["Keybase", `https://keybase.io/${u}`],
      ["Reddit", `https://www.reddit.com/user/${u}`],
      ["npm", `https://www.npmjs.com/~${u}`],
      ["Hacker News", `https://news.ycombinator.com/user?id=${u}`],
      ["Medium", `https://medium.com/@${u}`],
    ];
    for (const [label, url] of pivots) links.push({ label, kind: "pivot", url });
  }

  return links;
}
