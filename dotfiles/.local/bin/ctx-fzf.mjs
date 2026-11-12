// Pull requests, Linear issues and Linear projects in one list, so an agent can
// be pointed at one by its id without going to look the id up.
//
//   ctx.fzf              pick from the list and print the chosen ids
//   ctx.fzf --list       write every record to stdout; what vim's :Ctx reads
//   ctx.fzf --cache      refetch the remote records
//   ctx.fzf --search Q   ask Linear and GitHub for Q; used by the finder
//   ctx.fzf --options    the finder's fzf options, so vim runs the same finder
//
// ctrl-s flips between filtering the cached list and searching for real. The
// list only holds what was touched recently, and search reaches the rest.
//
// A record is one line of tab separated fields: badge, id, title, detail. The id
// is what gets inserted, so it is the field fzf hands back.

import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The finder re-invokes itself for every search, through the wrapper.
const SELF = path.join(import.meta.dirname, "ctx.fzf");
const CACHE_DIR = path.join(
  process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache"),
  "ctx-fzf",
);
const CACHE_FILE = path.join(CACHE_DIR, "remote.tsv");

// prstatusd already polls GitHub for my own pull requests and the ones waiting
// on my review, so those are read from its state rather than fetched twice.
const PRSTATUS_FILE = path.join(os.homedir(), ".cache", "prstatus", "state.json");

// A cache older than this is still shown, so the list opens straight away, but
// it is refetched behind the finder for next time.
const STALE_SECS = 600;

const LINEAR_URL = "https://api.linear.app/graphql";
const ISSUE_PAGES = 4;
const PAGE_SIZE = 250;
const ORG = "Tactiq-HQ";
const ORG_PR_LIMIT = 300;
const SEARCH_LIMIT = 30;

// A search waits this long before asking anything. fzf kills a reload when the
// next keystroke starts another, so only the pause after the last key fetches.
const SEARCH_DEBOUNCE_SECS = 0.3;

// Plain words, so typing one narrows the list to that kind.
const BADGES = { pr: "pr  ", review: "rev ", issue: "iss ", project: "proj" };
const BADGE_COLOURS = { pr: 36, review: 33, issue: 35, project: 32 };
const DETAIL_COLOUR = "34;2";

const colour = (code, text) => `\x1b[${code}m${text}\x1b[0m`;
const clean = (text) => String(text ?? "").replaceAll(/[\t\n]/g, " ").trim();

function record(kind, id, title, detail = "") {
  return [
    colour(BADGE_COLOURS[kind], BADGES[kind]),
    id,
    clean(title),
    detail ? colour(DETAIL_COLOUR, clean(detail)) : "",
  ].join("\t");
}

const prId = (pr) => `${pr.repo}#${pr.number}`;

//
// Where the records come from
//

function prstatusRecords() {
  let state;
  try {
    state = JSON.parse(fs.readFileSync(PRSTATUS_FILE, "utf8"));
  } catch {
    return [];
  }
  const reviews = (state.reviews?.prs ?? []).map((pr) =>
    record("review", prId(pr), pr.title, `@${pr.author}`),
  );
  const mine = Object.values(state.prs ?? {}).map((pr) =>
    record("pr", prId(pr), pr.title, pr.state.toLowerCase()),
  );
  return [...reviews, ...mine];
}

async function linear(query, variables) {
  const res = await fetch(LINEAR_URL, {
    method: "POST",
    headers: {
      Authorization: process.env.LINEAR_API_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = await res.json();
  if (body.errors?.length) throw new Error(`linear: ${body.errors[0].message}`);
  return body.data;
}

function issueRecord(issue) {
  const who = issue.assignee ? ` @${issue.assignee.displayName}` : "";
  return record("issue", issue.identifier, issue.title, `${issue.state.name}${who}`);
}

// A project has no short identifier, so the id is the last segment of its URL:
// readable, and something the Linear tools resolve on their own.
function projectRecord(project) {
  const lead = project.lead ? ` @${project.lead.displayName}` : "";
  return record(
    "project",
    project.url.split("/").pop(),
    project.name,
    `${project.state}${lead}`,
  );
}

// The most recently touched issues across the workspace, not only mine: the
// issue worth pointing an agent at is as often a teammate's.
async function issues() {
  const query = `query ($after: String) {
    issues(first: ${PAGE_SIZE}, after: $after, orderBy: updatedAt) {
      nodes { identifier title state { name } assignee { displayName } }
      pageInfo { hasNextPage endCursor }
    }
  }`;
  const out = [];
  let after = null;
  for (let page = 0; page < ISSUE_PAGES; page++) {
    const { issues } = await linear(query, { after });
    out.push(...issues.nodes.map(issueRecord));
    if (!issues.pageInfo.hasNextPage) break;
    after = issues.pageInfo.endCursor;
  }
  return out;
}

async function projects() {
  const { projects } = await linear(`{
    projects(first: ${PAGE_SIZE}, orderBy: updatedAt) {
      nodes { name url state lead { displayName } }
    }
  }`);
  return projects.nodes.map(projectRecord);
}

// Everyone's open pull requests, which prstatusd has no reason to know about.
function orgPrs() {
  const out = execFileSync(
    "gh",
    [
      "search", "prs",
      "--owner", ORG,
      "--state", "open",
      "--sort", "updated",
      "--limit", String(ORG_PR_LIMIT),
      "--json", "number,title,repository,author",
    ],
    { encoding: "utf8", timeout: 30_000 },
  );
  return JSON.parse(out).map((pr) =>
    record(
      "pr",
      `${pr.repository.nameWithOwner}#${pr.number}`,
      pr.title,
      `@${pr.author.login}`,
    ),
  );
}

// The linear CLI only lists issues by filter, with no text search, so search
// goes to the same GraphQL API the CLI uses, with the same key.
async function searchLinear(term) {
  const { searchIssues, searchProjects } = await linear(
    `query ($term: String!) {
      searchIssues(term: $term, first: ${SEARCH_LIMIT}) {
        nodes { identifier title state { name } assignee { displayName } }
      }
      searchProjects(term: $term, first: ${SEARCH_LIMIT}) {
        nodes { name url state lead { displayName } }
      }
    }`,
    { term },
  );
  return [
    ...searchIssues.nodes.map(issueRecord),
    ...searchProjects.nodes.map(projectRecord),
  ];
}

// Closed and merged as well as open: a search is usually for something that
// is no longer in flight.
function searchPrs(term) {
  return new Promise((resolve, reject) => {
    execFile(
      "gh",
      [
        "search", "prs", term,
        "--owner", ORG,
        "--sort", "updated",
        "--limit", String(SEARCH_LIMIT),
        "--json", "number,title,repository,author,state",
      ],
      { encoding: "utf8", timeout: 30_000 },
      (error, stdout) => {
        if (error) return reject(error);
        resolve(
          JSON.parse(stdout).map((pr) =>
            record(
              "pr",
              `${pr.repository.nameWithOwner}#${pr.number}`,
              pr.title,
              `${pr.state} @${pr.author.login}`,
            ),
          ),
        );
      },
    );
  });
}

async function search(term) {
  if (!term.trim()) return;
  const results = await Promise.allSettled([searchLinear(term), searchPrs(term)]);
  for (const result of results)
    if (result.status === "fulfilled")
      for (const line of result.value) process.stdout.write(line + "\n");
}

//
// The cache the finder reads
//

// Each source fails on its own, so a dead token for one does not empty the
// others out of the list.
async function cache() {
  const sources = [issues(), projects(), Promise.resolve().then(orgPrs)];
  const results = await Promise.allSettled(sources);
  for (const result of results)
    if (result.status === "rejected") console.error(result.reason.message);

  const lines = results.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const tmp = `${CACHE_FILE}.${process.pid}`;
  fs.writeFileSync(tmp, lines.join("\n") + "\n");
  fs.renameSync(tmp, CACHE_FILE);
}

function cacheAge() {
  try {
    return (Date.now() - fs.statSync(CACHE_FILE).mtimeMs) / 1000;
  } catch {
    return Infinity;
  }
}

async function list() {
  const age = cacheAge();
  if (age === Infinity) await cache();
  else if (age > STALE_SECS)
    spawn(process.execPath, [SELF, "--cache"], {
      detached: true,
      stdio: "ignore",
    }).unref();

  // The same pull request can arrive from prstatusd and from the org search;
  // the first copy wins, which keeps the review badge.
  const seen = new Set();
  const remote = fs.readFileSync(CACHE_FILE, "utf8").split("\n").filter(Boolean);
  for (const line of [...prstatusRecords(), ...remote]) {
    const id = line.split("\t")[1];
    if (seen.has(id)) continue;
    seen.add(id);
    process.stdout.write(line + "\n");
  }
}

//
// The finder itself
//

// Search mode hands matching to the server, so fzf's own matcher is disabled
// for it and every pause in typing reloads instead. The change binding exists
// only in search mode; it starts unbound. The query comes from $FZF_QUERY
// rather than {q}, so it reads the same whether a binding or --toggle wrote it.
const LIST = `"${SELF}" --list`;
const SEARCH = `sleep ${SEARCH_DEBOUNCE_SECS}; "${SELF}" --search "$FZF_QUERY"`;
const FILTER_PROMPT = "> ";
const SEARCH_PROMPT = "search> ";

// What ctrl-s does, decided from the prompt fzf is currently showing.
function toggle() {
  process.stdout.write(
    process.env.FZF_PROMPT === SEARCH_PROMPT
      ? `enable-search+change-prompt(${FILTER_PROMPT})+unbind(change)+reload(${LIST})`
      : `disable-search+change-prompt(${SEARCH_PROMPT})+rebind(change)+reload(${SEARCH})`,
  );
}

function options() {
  return [
    `--ansi --multi --style minimal --prompt '${FILTER_PROMPT}'`,
    "--delimiter '\\t' --accept-nth 2",
    "--header 'ctrl-s search/filter · ctrl-r refetch'",
    `--bind 'start:unbind(change)'`,
    `--bind 'change:first+reload(${SEARCH})'`,
    `--bind 'ctrl-s:transform("${SELF}" --toggle)'`,
    `--bind 'ctrl-r:reload("${SELF}" --cache; ${LIST})'`,
  ].join(" ");
}

function pick() {
  const result = spawnSync(
    "/bin/sh",
    ["-c", `"${SELF}" --list | fzf ${options()}`],
    { stdio: ["inherit", "pipe", "inherit"], encoding: "utf8" },
  );
  process.stdout.write(result.stdout.trim().split("\n").join(" "));
  process.exitCode = result.status ?? 1;
}

const [option] = process.argv.slice(2);
switch (option) {
  case undefined:
    pick();
    break;
  case "--search":
    await search(process.argv.slice(3).join(" "));
    break;
  case "--toggle":
    toggle();
    break;
  case "--options":
    process.stdout.write(options());
    break;
  case "--list":
    await list();
    break;
  case "--cache":
    await cache();
    break;
  default:
    console.error("Usage: ctx.fzf [--list|--cache|--search QUERY|--options]");
    process.exitCode = 2;
}
