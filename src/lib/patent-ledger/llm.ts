import type { EnrichTarget, HandleAiVerdict, HandleCandidate } from "./types";
import { UPSTREAM } from "./upstream";
import { employerFromAssignee } from "./company";

/**
 * Lightweight-model disambiguation for medium-confidence handle candidates.
 *
 * The deterministic scorer in enrich.ts is good at the clear cases (exact name + same employer →
 * high; nothing in common → low) but weak in the middle, where a shared name is all it can see.
 * This step hands those middle cases to a small, fast model (Claude Haiku) together with the
 * inventor's known facts, and asks it to look for *commonalities* — same employer, same field,
 * same city, overlapping bio — and say how likely the candidate is the same person.
 *
 * It is advisory only: it never changes the numeric score and never auto-saves anything. When no
 * Anthropic key is configured it is skipped entirely, so the rest of Enrich works unchanged.
 */

const MODEL = process.env.PATENT_LEDGER_LLM_MODEL || "claude-haiku-5-5";

/** Candidates scored in this band are the ambiguous "maybe" cases worth a second look. */
export const AI_REVIEW_MIN = 25;
export const AI_REVIEW_MAX = 69;

export function needsAiReview(c: HandleCandidate): boolean {
  return c.score >= AI_REVIEW_MIN && c.score <= AI_REVIEW_MAX;
}

type Verdict = HandleAiVerdict & { username: string };

/**
 * Review the medium-confidence GitHub candidates and return a verdict per username. Throws on a
 * hard API error (surfaced as an attempt by the caller); returns [] when there is nothing to do.
 */
export async function reviewCandidates(
  target: EnrichTarget,
  candidates: HandleCandidate[],
  searchQuery: string | undefined,
  apiKey: string,
): Promise<Verdict[]> {
  const review = candidates.filter(needsAiReview);
  if (!review.length) return [];

  const employer = employerFromAssignee(target.assignee, target.fullName || "");
  const inventor = {
    name: target.fullName || [target.firstName, target.lastName].filter(Boolean).join(" "),
    employer: target.assignee || undefined,
    employerBrand: employer.brand || undefined,
    location: [target.city, target.state, target.country].filter(Boolean).join(", ") || undefined,
    patentTopic: (searchQuery || "").trim() || undefined,
  };
  const profiles = review.map((c) => ({
    username: c.username,
    name: c.name || undefined,
    company: c.company || undefined,
    location: c.location || undefined,
    bio: c.bio || undefined,
  }));

  const system =
    "You disambiguate whether a GitHub profile belongs to a named patent inventor. " +
    "You are given the inventor's known facts and one or more GitHub profiles that share the name. " +
    "Judge each profile ONLY on concrete commonalities with the inventor: same employer (or a known " +
    "subsidiary/brand), same technical field as the patent topic, same city/region, or a bio that lines " +
    "up. A shared name alone is NOT evidence. Be skeptical: common names collide. " +
    'Reply with ONLY a JSON array, no prose, each item: ' +
    '{"username": string, "verdict": "same"|"likely"|"unclear"|"different", "confidence": 0-100, ' +
    '"commonalities": string[], "note": string}. ' +
    '"commonalities" lists the specific shared signals you found (empty if none). Keep "note" under 20 words.';

  const user =
    `Inventor:\n${JSON.stringify(inventor, null, 2)}\n\n` +
    `GitHub profiles sharing this name:\n${JSON.stringify(profiles, null, 2)}\n\n` +
    `Return the JSON array now.`;

  const res = await fetch(`${UPSTREAM.anthropic}/v1/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 700,
      temperature: 0,
      system,
      messages: [{ role: "user", content: user }],
    }),
    cache: "no-store",
  });
  if (res.status === 401 || res.status === 403) throw new Error(`Anthropic rejected the API key (${res.status}).`);
  if (res.status === 429) throw new Error("Anthropic rate limit (429).");
  if (!res.ok) throw new Error(`Anthropic error ${res.status}: ${(await res.text()).slice(0, 200)}`);

  const body = (await res.json()) as { content?: { type?: string; text?: string }[] };
  const text = (body.content || [])
    .map((b) => (b.type === "text" ? b.text || "" : ""))
    .join("")
    .trim();

  const parsed = parseVerdicts(text);
  // Keep only verdicts for usernames we actually asked about.
  const wanted = new Set(review.map((c) => c.username));
  return parsed.filter((v) => wanted.has(v.username));
}

/** Pull the first JSON array out of the model's reply, tolerating stray prose or code fences. */
function parseVerdicts(text: string): Verdict[] {
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start === -1 || end === -1 || end < start) return [];
  let arr: unknown;
  try {
    arr = JSON.parse(text.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(arr)) return [];
  const out: Verdict[] = [];
  for (const raw of arr) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const username = typeof r.username === "string" ? r.username : "";
    if (!username) continue;
    const verdict = (["same", "likely", "unclear", "different"] as const).includes(r.verdict as never)
      ? (r.verdict as Verdict["verdict"])
      : "unclear";
    const confidence = Math.max(0, Math.min(100, Math.round(Number(r.confidence) || 0)));
    const commonalities = Array.isArray(r.commonalities)
      ? r.commonalities.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 6)
      : [];
    const note = typeof r.note === "string" && r.note.trim() ? r.note.trim() : undefined;
    out.push({ username, verdict, confidence, commonalities, note });
  }
  return out;
}
