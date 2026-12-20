// Local, read-only search across a Bot's own memory: `memory/MEMORY.md`, `memory/log.md`, the notes
// in `memory/notes/` and the shared memory file. A Bot half-remembers a decision from weeks ago; the
// snapshot in `AGENTS.md` is bounded and the notes are long, so reading everything to find one line
// costs a whole session. This returns the few blocks that match, with the file and line range to read
// for the rest. It only reads: nothing here writes, and nothing outside the Bot's memory is opened.
import { constants, promises as fs } from "node:fs";
import path from "node:path";

/** Normalize line endings and strip control or bidi characters before indexing or returning snippets. */
function cleanText(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "");
}

/** Where a hit comes from: the Bot's main file, the shared one, a topic note or the work journal. */
export type MemorySearchScope = "all" | "memory" | "shared" | "notes" | "log";
export type MemorySearchSource = Exclude<MemorySearchScope, "all">;

export type MemorySearchHit = {
  source: MemorySearchSource;
  /** `/`-separated, so a Windows path reads like the docs. */
  path: string;
  heading: string | null;
  /** 1-based, inclusive. */
  startLine: number;
  endLine: number;
  snippet: string;
  score: number;
};

export type MemorySearchResult = {
  query: string;
  scope: MemorySearchScope;
  /** Blocks that matched, before `limit`. */
  totalMatches: number;
  /** Files actually read. */
  searchedFiles: number;
  /** Something was left out: a file past its size, more notes than the cap, or hits past `limit`. */
  truncated: boolean;
  results: MemorySearchHit[];
};

const SCOPES: readonly MemorySearchScope[] = ["all", "memory", "shared", "notes", "log"];
export const MEMORY_SEARCH_MAX_QUERY_CHARS = 500;
export const MEMORY_SEARCH_DEFAULT_LIMIT = 10;
export const MEMORY_SEARCH_MAX_LIMIT = 30;
/** One file bigger than this is skipped, so a runaway log never loads whole. */
const MAX_FILE_BYTES = 256 * 1024;
/** Notes are walked this deep under `memory/notes`, and no deeper. */
const MAX_NOTE_DEPTH = 3;
const MAX_NOTE_FILES = 200;
/** A snippet is an excerpt, not the block; the Bot reads the file when it needs the rest. */
const SNIPPET_CHARS = 400;
/** Bound heading strings too, so a single pathological heading line can't bloat search output. */
const MAX_HEADING_CHARS = 200;
/** A long section is split, so one heading can't swallow a whole file into a single hit. */
const MAX_BLOCK_LINES = 40;

const MARKS = /[\u0300-\u036f]/gu;
const WORD_CHAR = /[\p{L}\p{N}_]/u;
const HEADING = /^#{1,6}\s+(.*)$/u;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/u;
const NOTE_FILE = /\.md$/iu;

/** Lowercase and accent-free, so "decisión" and "decision" are the same word in Spanish and English. */
function foldText(value: string): string {
  return foldWithMap(value).text;
}

/** The folded text plus, for each of its characters, the offset in `value` it came from. */
function foldWithMap(value: string): { text: string; starts: number[] } {
  let text = "";
  const starts: number[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const folded = value[index].normalize("NFKD").replace(MARKS, "").toLowerCase();
    for (let at = 0; at < folded.length; at += 1) {
      text += folded[at];
      starts.push(index);
    }
  }
  return { text, starts };
}

function tokensOf(folded: string): string[] {
  return folded.match(/[\p{L}\p{N}_]+/gu) ?? [];
}

/** Whether `term` sits on its own words here, so "ai" isn't found inside "said". */
function wholeWordsAt(folded: string, term: string, at: number): boolean {
  if (!WORD_CHAR.test(term[0] ?? "") || !WORD_CHAR.test(term[term.length - 1] ?? "")) return true;
  return !WORD_CHAR.test(at > 0 ? folded[at - 1] : "") && !WORD_CHAR.test(folded[at + term.length] ?? "");
}

/** The first occurrence of `term` in `folded`, or -1. */
function findTerm(folded: string, term: string): number {
  for (let at = folded.indexOf(term); at !== -1; at = folded.indexOf(term, at + 1)) {
    if (wholeWordsAt(folded, term, at)) return at;
  }
  return -1;
}

function countTerm(folded: string, term: string): number {
  let count = 0;
  for (let at = folded.indexOf(term); at !== -1; at = folded.indexOf(term, at + 1)) {
    if (wholeWordsAt(folded, term, at)) count += 1;
  }
  return count;
}

type Block = { heading: string | null; startLine: number; endLine: number; lines: string[] };

/** One Markdown file as the blocks a reader would look at: a heading's section, or one entry. */
function blocksOf(text: string): Block[] {
  const lines = cleanText(text).split("\n");
  const blocks: Block[] = [];
  let heading: string | null = null;
  let current: Block | null = null;
  let previous = "";
  const close = () => {
    if (current?.lines.some((line) => line.trim())) blocks.push(current);
    current = null;
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    const headingMatch = HEADING.exec(trimmed);
    if (headingMatch) {
      close();
      const rawHeading = headingMatch[1].trim();
      heading = rawHeading
        ? (rawHeading.length > MAX_HEADING_CHARS ? `${rawHeading.slice(0, MAX_HEADING_CHARS - 1).trimEnd()}…` : rawHeading)
        : null;
      current = { heading, startLine: index + 1, endLine: index + 1, lines: [line] };
      previous = trimmed;
      continue;
    }
    if (!trimmed) {
      close();
      previous = "";
      continue;
    }
    // Each dated entry is its own block, so a hit is the decision and not the whole list under a heading.
    const entry = LIST_ITEM.test(trimmed) && LIST_ITEM.test(previous);
    if (!current || entry || current.lines.length >= MAX_BLOCK_LINES) {
      close();
      current = { heading, startLine: index + 1, endLine: index + 1, lines: [line] };
      previous = trimmed;
      continue;
    }
    current.lines.push(line);
    current.endLine = index + 1;
    previous = trimmed;
  }
  close();
  return blocks;
}

type Query = { phrase: string; terms: string[] };

/** The query as it is matched: folded, whitespace collapsed, its words de-duplicated. */
function queryOf(query: string): Query {
  const phrase = foldText(query.trim()).replace(/\s+/gu, " ");
  const unique = new Set(tokensOf(phrase));
  const terms = [...unique].filter((token) => token.length > 1);
  return { phrase, terms: terms.length ? terms : [...unique] };
}

/**
 * How well one block answers the query: the exact phrase counts most, then how many of the query's
 * words it has, then how often (saturated, so a huge block can't win on size alone), then the heading
 * and the note's name, which say what the block is about.
 */
function scoreBlock(block: Block, query: Query, fileHint: string): number {
  const folded = foldText(block.lines.join("\n"));
  const heading = block.heading ? foldText(block.heading) : "";
  const hint = foldText(fileHint);
  let score = 0;
  let matched = 0;
  for (const term of query.terms) {
    const count = countTerm(folded, term);
    if (count === 0) continue;
    matched += 1;
    score += Math.log1p(count) * 2;
    if (findTerm(heading, term) !== -1) score += 1.5;
    if (hint && findTerm(hint, term) !== -1) score += 1.5;
  }
  const phraseHit = Boolean(query.phrase) && findTerm(folded, query.phrase) !== -1;
  if (matched === 0 && !phraseHit) return 0;
  if (phraseHit) score += 5;
  score += (matched / query.terms.length) * 5;
  return Math.round(score * 1000) / 1000;
}

/** The line to center a snippet on: the first one with a match. */
function focusLine(lines: string[], query: Query): number {
  for (let index = 0; index < lines.length; index += 1) {
    const folded = foldText(lines[index]);
    if (findTerm(folded, query.phrase) !== -1 || query.terms.some((term) => findTerm(folded, term) !== -1)) return index;
  }
  return 0;
}

/** Cut one long line around its first match, so the words that matched stay visible. */
function clipAroundMatch(line: string, query: Query): string {
  if (line.length <= SNIPPET_CHARS) return line;
  const { text, starts } = foldWithMap(line);
  const found = [query.phrase, ...query.terms].filter(Boolean).map((term) => findTerm(text, term)).find((at) => at !== -1);
  const center = found === undefined ? 0 : (starts[found] ?? 0);
  const from = Math.max(0, center - Math.floor(SNIPPET_CHARS / 3));
  return `${from > 0 ? "…" : ""}${line.slice(from, from + SNIPPET_CHARS).trim()}…`;
}

/** An excerpt of the block, centered on the match and bounded, with `…` where it was cut. */
function snippetOf(block: Block, query: Query): string {
  const lines = block.lines;
  const focus = focusLine(lines, query);
  let start = focus;
  let end = focus;
  let length = lines[focus].trim().length;
  // Grow around the match while it fits, nearer side first, so the window stays centered.
  while (length < SNIPPET_CHARS) {
    const before = start > 0 ? lines[start - 1].trim().length + 1 : Number.POSITIVE_INFINITY;
    const after = end < lines.length - 1 ? lines[end + 1].trim().length + 1 : Number.POSITIVE_INFINITY;
    if (before <= after) {
      start -= 1;
      length += before;
    } else if (after !== Number.POSITIVE_INFINITY) {
      end += 1;
      length += after;
    } else {
      break;
    }
  }
  const picked = lines.slice(start, end + 1).map((line) => line.trim());
  const focused = picked[focus - start] ?? "";
  if (focused.length > SNIPPET_CHARS) picked[focus - start] = clipAroundMatch(focused, query);
  const joined = picked.filter(Boolean).join("\n");
  const body = joined.slice(0, SNIPPET_CHARS);
  const clippedEnd = joined.length > SNIPPET_CHARS || end < lines.length - 1;
  return `${start > 0 ? "…" : ""}${body}${clippedEnd && !body.endsWith("…") ? "…" : ""}`.trim();
}

type Candidate = { source: MemorySearchSource; path: string; fileHint: string; file: string; root: string };
type ReadResult = { status: "ok"; real: string; text: string } | { status: "oversize"; real: string };

const skip = (error: unknown) => ["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException)?.code ?? "");

/** Whether `real` is strictly inside `root`; both are resolved paths. */
function inside(root: string, real: string): boolean {
  const relation = path.relative(root, real);
  return Boolean(relation) && relation !== ".." && !relation.startsWith(`..${path.sep}`) && !path.isAbsolute(relation);
}

/** The resolved folder `dir` when it is a real, non-symlink directory inside `root`, or "" otherwise. */
async function insideDir(dir: string, root: string): Promise<string> {
  try {
    const lstat = await fs.lstat(dir, { bigint: true });
    if (!lstat.isDirectory()) return "";
    const real = await fs.realpath(dir);
    if (!inside(root, real)) return "";
    const stat = await fs.stat(real, { bigint: true });
    return stat.isDirectory() && stat.dev === lstat.dev && stat.ino === lstat.ino ? real : "";
  } catch (error) {
    if (skip(error)) return "";
    throw error;
  }
}

/** Validate that `dir` itself is a real, non-symlink directory directly under its resolved parent. */
async function realOwnDir(dir: string): Promise<string> {
  try {
    const parent = await fs.realpath(path.dirname(dir));
    return await insideDir(path.join(parent, path.basename(dir)), parent);
  } catch (error) {
    if (skip(error)) return "";
    throw error;
  }
}

/**
 * Read a regular (non-symlink) file strictly inside `root` without exceeding `MAX_FILE_BYTES`.
 * Rejects symlinks (`lstat` + `O_NOFOLLOW`), binds the opened descriptor to the validated `(dev, ino)`
 * and resolved path (failing closed if a file or parent directory is replaced), and reads at most
 * `MAX_FILE_BYTES + 1` bytes so a growing file never allocates unbounded memory.
 */
async function readBoundedFile(file: string, root: string): Promise<ReadResult | null> {
  try {
    const before = await fs.lstat(file, { bigint: true });
    if (!before.isFile()) return null;
    const real = await fs.realpath(file);
    if (!inside(root, real)) return null;
    const fh = await fs.open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await fh.stat({ bigint: true });
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) return null;
      const afterReal = await fs.realpath(file);
      if (afterReal !== real || !inside(root, afterReal)) return null;
      const after = await fs.lstat(file, { bigint: true });
      if (!after.isFile() || after.dev !== opened.dev || after.ino !== opened.ino) return null;
      if (opened.size > BigInt(MAX_FILE_BYTES)) return { status: "oversize", real };
      const buf = Buffer.allocUnsafe(MAX_FILE_BYTES + 1);
      let total = 0;
      while (total < buf.length) {
        const { bytesRead } = await fh.read(buf, total, buf.length - total, null);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      if (total > MAX_FILE_BYTES) return { status: "oversize", real };
      return { status: "ok", real, text: buf.subarray(0, total).toString("utf8") };
    } finally {
      await fh.close();
    }
  } catch (error) {
    if (skip(error)) return null;
    throw error;
  }
}

/** Every regular `.md` file under `dir`, depth-first and bounded; true when caps cut the walk short. */
async function noteFiles(dir: string, root: string, depth: number, found: string[]): Promise<boolean> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (skip(error)) return false;
    throw error;
  }
  let truncated = false;
  for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth >= MAX_NOTE_DEPTH) {
        truncated = true;
        continue;
      }
      if (found.length >= MAX_NOTE_FILES) return true;
      const subDir = await insideDir(file, root);
      if (subDir && (await noteFiles(subDir, root, depth + 1, found))) truncated = true;
      continue;
    }
    if (!NOTE_FILE.test(entry.name)) continue;
    // Notes are regular Markdown files inside `memory/notes/`, never symlinks.
    if (!entry.isFile()) continue;
    if (found.length >= MAX_NOTE_FILES) return true;
    found.push(file);
  }
  return truncated;
}

/** The files a scope reads, in a fixed order so equal scores tie deterministically. */
async function candidatesOf({ botDir, sharedFile, scope, displayPrefix, sharedDisplayPath }: { botDir: string; sharedFile: string | null; scope: MemorySearchScope; displayPrefix: string; sharedDisplayPath: string }): Promise<{ candidates: Candidate[]; truncated: boolean }> {
  const candidates: Candidate[] = [];
  let truncated = false;
  if (scope !== "shared") {
    // Both the Bot folder (`.bot` for adopted Bots) and `memory/` must be real directories, not symlinks.
    const realBotDir = await realOwnDir(botDir);
    const memoryDir = realBotDir ? await insideDir(path.join(realBotDir, "memory"), realBotDir) : "";
    if (memoryDir) {
      const file = (name: string) => path.join(memoryDir, name);
      if (scope === "all" || scope === "memory") candidates.push({ source: "memory", path: `${displayPrefix}/MEMORY.md`, fileHint: "MEMORY", file: file("MEMORY.md"), root: memoryDir });
      if (scope === "all" || scope === "log") candidates.push({ source: "log", path: `${displayPrefix}/log.md`, fileHint: "log", file: file("log.md"), root: memoryDir });
      if (scope === "all" || scope === "notes") {
        const notesDir = await insideDir(file("notes"), memoryDir);
        const notes: string[] = [];
        if (notesDir && (await noteFiles(notesDir, notesDir, 1, notes))) truncated = true;
        for (const note of notes) {
          const name = path.relative(notesDir, note).replaceAll("\\", "/");
          candidates.push({ source: "notes", path: `${displayPrefix}/notes/${name}`, fileHint: path.basename(name, path.extname(name)), file: note, root: notesDir });
        }
      }
    }
  }
  if (sharedFile && (scope === "all" || scope === "shared")) {
    // Both `.botapp` (or Space dir) and `shared-memory.md` must be real, non-symlink entries in their parent directory.
    const root = await realOwnDir(path.dirname(sharedFile));
    if (root) {
      candidates.push({ source: "shared", path: sharedDisplayPath, fileHint: "shared", file: path.join(root, path.basename(sharedFile)), root });
    }
  }
  return { candidates, truncated };
}

/**
 * Search the memory of the Bot whose folder is `botDir`. `query` is required (at most 500
 * characters); `scope` picks one source and `limit` caps the results (1–30, default 10). Throws a
 * plain Error with a message the Bot can act on; a missing file is simply no results.
 */
export async function searchBotMemory({
  botDir,
  sharedFile,
  query,
  scope = "all",
  limit = MEMORY_SEARCH_DEFAULT_LIMIT,
  displayPrefix = "memory",
  sharedDisplayPath = ".botapp/shared-memory.md",
}: {
  botDir: string;
  sharedFile: string | null;
  query: unknown;
  scope?: unknown;
  limit?: unknown;
  displayPrefix?: string;
  sharedDisplayPath?: string;
}): Promise<MemorySearchResult> {
  if (typeof query !== "string" || !query.trim()) throw new Error("query is required: what to look for in memory.");
  const trimmed = query.trim();
  if (trimmed.length > MEMORY_SEARCH_MAX_QUERY_CHARS) throw new Error(`query is limited to ${MEMORY_SEARCH_MAX_QUERY_CHARS} characters.`);
  const wanted = cleanText(trimmed).trim();
  if (!wanted) throw new Error("query is required: what to look for in memory.");
  if (typeof scope !== "string" || !SCOPES.includes(scope as MemorySearchScope)) throw new Error(`scope must be one of ${SCOPES.join(", ")}.`);
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MEMORY_SEARCH_MAX_LIMIT) {
    throw new Error(`limit must be a whole number from 1 to ${MEMORY_SEARCH_MAX_LIMIT}.`);
  }
  const parsed = queryOf(wanted);
  // A query with no word or number in it (only punctuation) would have nothing to match.
  if (parsed.terms.length === 0) throw new Error("query must contain at least one word or number.");
  const picked = scope as MemorySearchScope;
  const { candidates, truncated: capped } = await candidatesOf({ botDir, sharedFile, scope: picked, displayPrefix, sharedDisplayPath });
  const hits: MemorySearchHit[] = [];
  const seenFiles = new Set<string>();
  let searchedFiles = 0;
  let truncated = capped;
  for (const candidate of candidates) {
    const read = await readBoundedFile(candidate.file, candidate.root);
    if (!read || seenFiles.has(read.real)) continue;
    seenFiles.add(read.real);
    if (read.status === "oversize") {
      truncated = true;
      continue;
    }
    searchedFiles += 1;
    for (const block of blocksOf(read.text)) {
      const score = scoreBlock(block, parsed, candidate.fileHint);
      if (score <= 0) continue;
      hits.push({
        source: candidate.source,
        path: candidate.path.replaceAll("\\", "/"),
        heading: block.heading,
        startLine: block.startLine,
        endLine: block.endLine,
        snippet: snippetOf(block, parsed),
        score,
      });
    }
  }
  if (hits.length > limit) truncated = true;
  hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.startLine - b.startLine);
  return { query: wanted, scope: picked, totalMatches: hits.length, searchedFiles, truncated, results: hits.slice(0, limit) };
}
