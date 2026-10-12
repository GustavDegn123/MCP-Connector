import * as z from "zod/v4";
import type { ConnectorTool, ToolSpec } from "../../tools/types.js";
import { formatGraphTime } from "../../lib/format.js";
import { personalConnectorBlocked } from "../../db/users.js";
import { githubRequest, withGitHubToken } from "./auth.js";

// Owner og repo indgår i URL-stien; kun GitHubs egne tegn tillades, så de ikke kan pege på andre endpoints.
const owner = z.string().min(1).max(100).regex(/^[A-Za-z0-9-]+$/, "Ugyldigt brugernavn/organisation").describe("Ejer (bruger eller organisation), fx octocat");
const repo = z.string().min(1).max(100).regex(/^[A-Za-z0-9._-]+$/, "Ugyldigt repo-navn").describe("Repository-navn, fx hello-world");
const listState = z.enum(["open", "closed", "all"]).default("open").describe("open, closed eller all");
const listLimit = z.number().int().min(1).max(30).default(10).describe("Antal (max 30)");

export const listReposSchema = z.object({
  sort: z.enum(["updated", "pushed", "name"]).default("updated").describe("Sortering: updated, pushed eller name"),
  limit: listLimit,
});

export const getRepoSchema = z.object({ owner, repo });

export const listIssuesSchema = z.object({ owner, repo, state: listState, limit: listLimit });

export const listPullRequestsSchema = z.object({ owner, repo, state: listState, limit: listLimit });

export const searchCodeSchema = z.object({
  query: z.string().min(1).max(256).describe("Søgeord, fx et funktionsnavn. GitHub-kvalifikatorer som language:ts virker også"),
  owner: owner.optional().describe("Begræns søgningen til en bruger eller organisation"),
});

export const createIssueSchema = z.object({
  owner,
  repo,
  title: z.string().min(1).max(256).describe("Titel på issuet"),
  body: z.string().max(65_536).optional().describe("Beskrivelse (markdown)"),
  labels: z.array(z.string().min(1).max(50)).max(20).optional().describe("Labels, fx [\"bug\"]"),
});

const MAX_CODE_RESULTS = 10;
const repoPath = (o: string, r: string) => `/repos/${encodeURIComponent(o)}/${encodeURIComponent(r)}`;

// --- Repositories ---

export async function listRepos(token: string, { sort, limit }: z.output<typeof listReposSchema>): Promise<string> {
  const params = new URLSearchParams({ sort, per_page: String(limit) });
  // name sorteres alfabetisk stigende; de andre nyeste først.
  params.set("direction", sort === "name" ? "asc" : "desc");
  const repos = await githubRequest<any[]>(token, `/user/repos?${params}`);
  return JSON.stringify(
    repos.map((r) => ({
      name: r.full_name,
      description: r.description || undefined,
      language: r.language || undefined,
      stars: r.stargazers_count,
      updated: formatGraphTime(r.pushed_at ?? r.updated_at),
      visibility: r.private ? "privat" : "public",
      url: r.html_url,
    })),
    null,
    2,
  );
}

export async function getRepo(token: string, { owner, repo }: z.output<typeof getRepoSchema>): Promise<string> {
  const r = await githubRequest<any>(token, repoPath(owner, repo));
  return JSON.stringify(
    {
      name: r.full_name,
      description: r.description || undefined,
      visibility: r.private ? "privat" : "public",
      defaultBranch: r.default_branch,
      language: r.language || undefined,
      license: r.license?.spdx_id && r.license.spdx_id !== "NOASSERTION" ? r.license.spdx_id : r.license?.name,
      topics: r.topics?.length ? r.topics : undefined,
      stars: r.stargazers_count,
      forks: r.forks_count,
      watchers: r.subscribers_count,
      openIssues: r.open_issues_count,
      fork: r.fork || undefined,
      archived: r.archived || undefined,
      created: formatGraphTime(r.created_at),
      lastPush: formatGraphTime(r.pushed_at),
      homepage: r.homepage || undefined,
      url: r.html_url,
    },
    null,
    2,
  );
}

// --- Issues og pull requests ---

export async function listIssues(token: string, { owner, repo, state, limit }: z.output<typeof listIssuesSchema>): Promise<string> {
  const params = new URLSearchParams({ state, per_page: String(limit) });
  const items = await githubRequest<any[]>(token, `${repoPath(owner, repo)}/issues?${params}`);
  // Issues-endpointet returnerer også pull requests; de har et pull_request-felt.
  const issues = items.filter((i) => !i.pull_request);
  return JSON.stringify(
    issues.map((i) => ({
      number: i.number,
      title: i.title,
      state: i.state,
      author: i.user?.login,
      labels: i.labels?.length ? i.labels.map((l: any) => (typeof l === "string" ? l : l.name)) : undefined,
      comments: i.comments || undefined,
      created: formatGraphTime(i.created_at),
      url: i.html_url,
    })),
    null,
    2,
  );
}

// Issues og pull requests brugeren er involveret i (forfatter, tildelt, nævnt eller kommenteret), nyeste først.
export async function searchIssues(token: string, { query, since, limit }: { query: string; since?: Date; limit: number }): Promise<string> {
  const q = [query, "involves:@me", since ? `updated:>=${since.toISOString().slice(0, 10)}` : ""].filter(Boolean).join(" ");
  const params = new URLSearchParams({ q, sort: "updated", order: "desc", per_page: String(limit) });
  const result = await githubRequest<{ total_count: number; items: any[] }>(token, `/search/issues?${params}`);
  return JSON.stringify(
    {
      total: result.total_count,
      results: result.items.map((i) => ({
        type: i.pull_request ? "pull request" : "issue",
        number: i.number,
        title: i.title,
        state: i.state,
        repo: i.repository_url?.split("/").slice(-2).join("/"),
        updated: formatGraphTime(i.updated_at),
        url: i.html_url,
      })),
    },
    null,
    2,
  );
}

// Seneste review pr. reviewer afgør status; ændringsønsker vejer tungest.
function reviewStatus(pr: any, reviews: any[] | undefined): string | undefined {
  if (pr.draft) return "kladde";
  if (pr.merged_at) return "merged";
  if (reviews) {
    const latest = new Map<string, string>();
    for (const r of reviews) {
      if (r.user?.login && r.state !== "COMMENTED" && r.state !== "PENDING") latest.set(r.user.login, r.state);
    }
    const states = [...latest.values()];
    if (states.includes("CHANGES_REQUESTED")) return "ændringer ønsket";
    if (states.includes("APPROVED")) return "godkendt";
  }
  if (pr.requested_reviewers?.length || pr.requested_teams?.length) return "afventer review";
  return reviews ? "intet review" : undefined;
}

export async function listPullRequests(token: string, { owner, repo, state, limit }: z.output<typeof listPullRequestsSchema>): Promise<string> {
  const params = new URLSearchParams({ state, per_page: String(limit) });
  const prs = await githubRequest<any[]>(token, `${repoPath(owner, repo)}/pulls?${params}`);
  // Pulls-listen har ingen review-status; den hentes pr. PR (højst 30 parallelle kald).
  const reviews = await Promise.all(
    prs.map((pr) => githubRequest<any[]>(token, `${repoPath(owner, repo)}/pulls/${pr.number}/reviews?per_page=100`).catch(() => undefined)),
  );
  return JSON.stringify(
    prs.map((pr, index) => ({
      number: pr.number,
      title: pr.title,
      state: pr.state,
      author: pr.user?.login,
      branch: `${pr.head?.label ?? pr.head?.ref} → ${pr.base?.ref}`,
      review: reviewStatus(pr, reviews[index]),
      created: formatGraphTime(pr.created_at),
      url: pr.html_url,
    })),
    null,
    2,
  );
}

export async function createIssue(token: string, { owner, repo, title, body, labels }: z.output<typeof createIssueSchema>): Promise<string> {
  const issue = await githubRequest<any>(token, `${repoPath(owner, repo)}/issues`, {
    method: "POST",
    body: { title, body, labels },
  });
  return `Issue #${issue.number} oprettet i ${owner}/${repo}: ${issue.html_url}`;
}

// --- Kodesøgning ---

export async function searchCode(token: string, { query, owner }: z.output<typeof searchCodeSchema>): Promise<string> {
  const q = owner ? `${query} user:${owner}` : query;
  const params = new URLSearchParams({ q, per_page: String(MAX_CODE_RESULTS) });
  const result = await githubRequest<{ total_count: number; items: any[] }>(token, `/search/code?${params}`, {
    accept: "application/vnd.github.text-match+json",
  });
  return JSON.stringify(
    {
      total: result.total_count,
      results: result.items.slice(0, MAX_CODE_RESULTS).map((item) => ({
        file: item.name,
        repo: item.repository?.full_name,
        path: item.path,
        matches: item.text_matches?.length ? item.text_matches.map((m: any) => m.fragment) : undefined,
        url: item.html_url,
      })),
    },
    null,
    2,
  );
}

// GitHub er en personlig connector: kræver at orgen har slået den til og at brugeren har forbundet GitHub.
function defineGitHubTool<S extends z.ZodObject>(tool: ToolSpec<S, string>): ConnectorTool {
  return {
    ...tool,
    run: async (ctx, input) => {
      const args = tool.schema.parse(input);
      const blocked = await personalConnectorBlocked(ctx.userId, "github");
      if (blocked) throw new Error(blocked);
      return withGitHubToken(ctx.userId, (token) => tool.run(token, args));
    },
  };
}

export const githubTools: ConnectorTool[] = [
  defineGitHubTool({
    name: "list_repos",
    description: "Viser brugerens GitHub-repositories (egne, som collaborator og i organisationer)",
    schema: listReposSchema,
    annotations: { readOnlyHint: true },
    run: listRepos,
  }),
  defineGitHubTool({
    name: "get_repo",
    description: "Henter detaljer om et GitHub-repository: default branch, sprog, licens, åbne issues m.m.",
    schema: getRepoSchema,
    annotations: { readOnlyHint: true },
    run: getRepo,
  }),
  defineGitHubTool({
    name: "list_issues",
    description: "Viser issues i et GitHub-repository (uden pull requests)",
    schema: listIssuesSchema,
    annotations: { readOnlyHint: true },
    run: listIssues,
  }),
  defineGitHubTool({
    name: "list_pull_requests",
    description: "Viser pull requests i et GitHub-repository med branch og review-status",
    schema: listPullRequestsSchema,
    annotations: { readOnlyHint: true },
    run: listPullRequests,
  }),
  defineGitHubTool({
    name: "search_code",
    description: "Søger i kode på tværs af de GitHub-repositories brugeren har adgang til (max 10 resultater)",
    schema: searchCodeSchema,
    annotations: { readOnlyHint: true },
    run: searchCode,
  }),
  defineGitHubTool({
    name: "create_issue",
    auditAction: "issue.create",
    description: "Opretter et issue i et GitHub-repository",
    schema: createIssueSchema,
    annotations: { destructiveHint: false, openWorldHint: true },
    run: createIssue,
  }),
];
