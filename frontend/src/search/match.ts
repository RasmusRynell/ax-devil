/**
 * Which records a parsed search keeps, for the lists the client itself holds (Frame scope); File scope's backend judges
 * the same way over text. Every group must have a term that holds; a term holds when the record matches it, unless
 * negated.
 */

import type { SearchWire, TermWire } from "../generated/api";
import { numberOf } from "./query";

/** What a search looks at in one object: values by dotted field path, and the strings free text searches. */
export type SearchRecord = {
  fields: { readonly [path: string]: readonly (string | number | bigint)[] };
  text: readonly string[];
};

/** Whether `path` names `key`: it equals the key or a trailing run of its dotted parts, ignoring case. */
export const names = (path: string, key: string): boolean => {
  const name = key.toLowerCase();
  return name === path || name.endsWith(`.${path}`);
};

type CompiledTerm = {
  readonly op: TermWire["op"];
  readonly negated: boolean;
  readonly needle: string;
  readonly path: string | null;
  readonly dotPath: string;
  readonly wanted: number | bigint | null;
};

const compiledCache = new WeakMap<SearchWire, readonly (readonly CompiledTerm[])[]>();

function compile(search: SearchWire): readonly (readonly CompiledTerm[])[] {
  let groups = compiledCache.get(search);
  if (groups) return groups;
  groups = search.groups.map((group) =>
    group.map((term) => {
      const path = term.path === null ? null : term.path.toLowerCase();
      return {
        op: term.op,
        negated: term.negated,
        needle: term.value.toLowerCase(),
        path,
        dotPath: path === null ? "" : `.${path}`,
        wanted: path === null ? null : numberOf(term.value),
      };
    }),
  );
  compiledCache.set(search, groups);
  return groups;
}

/**
 * Text equals ignoring case and is never greater or less than anything; a number compares by value, a whole number
 * exactly even beside a float. `wanted` is the term's value as a number, if it reads as one.
 */
function compares(term: CompiledTerm, value: string | number | bigint): boolean {
  if (typeof value === "string") return term.op === "eq" && value.toLowerCase() === term.needle;
  const { wanted } = term;
  if (wanted === null) return false;
  switch (term.op) {
    case "eq":
      return !(value < wanted) && !(value > wanted);
    case "gt":
      return value > wanted;
    case "lt":
      return value < wanted;
    case "ge":
      return value >= wanted;
    case "le":
      return value <= wanted;
  }
}

function holds(term: CompiledTerm, record: SearchRecord): boolean {
  let hit = false;
  if (term.path === null) {
    const { text } = record;
    for (let i = 0; i < text.length; i++) {
      if (text[i].toLowerCase().includes(term.needle)) {
        hit = true;
        break;
      }
    }
  } else {
    const { fields } = record;
    for (const key in fields) {
      const lower = key.toLowerCase();
      if (lower !== term.path && !lower.endsWith(term.dotPath)) continue;
      const values = fields[key];
      for (let i = 0; i < values.length; i++) {
        if (compares(term, values[i])) {
          hit = true;
          break;
        }
      }
      if (hit) break;
    }
  }
  return hit !== term.negated;
}

/** Whether `record` passes the search; a search with no groups keeps everything. */
export function matches(search: SearchWire, record: SearchRecord): boolean {
  if (search.groups.length === 0) return true;
  const groups = compile(search);
  for (let g = 0; g < groups.length; g++) {
    const group = groups[g];
    let matched = false;
    for (let t = 0; t < group.length; t++) {
      if (holds(group[t], record)) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}

/**
 * The field paths the search names that no record in `records` has, in search order without repeats; none when
 * `records` is empty. A path counts as present when some record has a key it names, whatever the key's values.
 */
export function missingPaths(search: SearchWire, records: readonly SearchRecord[]): string[] {
  if (records.length === 0 || search.groups.length === 0) return [];
  const paths: string[] = [];
  const seenPaths = new Set<string>();
  for (const group of search.groups) {
    for (const term of group) {
      if (term.path !== null && !seenPaths.has(term.path)) {
        seenPaths.add(term.path);
        paths.push(term.path);
      }
    }
  }
  if (paths.length === 0) return [];
  const keys = new Set<string>();
  for (let i = 0; i < records.length; i++) {
    for (const key in records[i].fields) keys.add(key.toLowerCase());
  }
  return paths.filter((path) => {
    const lower = path.toLowerCase();
    const dot = `.${lower}`;
    for (const key of keys) if (key === lower || key.endsWith(dot)) return false;
    return true;
  });
}
