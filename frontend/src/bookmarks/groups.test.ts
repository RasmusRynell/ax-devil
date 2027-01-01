import { expect, it } from "vite-plus/test";
import type { BookmarkKind } from "../generated/api";
import { scenario } from "../session/fakeScenario";
import { filterGroups } from "./groups";

const marks = scenario("bookmarks");

it("filters by bookmark text or group title and narrows either match by kind", () => {
  const groups = marks.doc().workspace.bookmarks;
  const frames = (query: string, kind: BookmarkKind | null = null) =>
    filterGroups(groups, query, kind).map(({ bookmarks }) => bookmarks.map(({ frame }) => frame));
  expect(frames("  BLUR ")).toEqual([[90]]);
  expect(frames("Blur", "note")).toEqual([]);
  expect(frames("v.mp4")).toEqual([[75, 90]]);
  expect(frames("v.mp4", "note")).toEqual([[75]]);
  expect(frames("mot")).toEqual([[6], [4]]);
  expect(frames("MOT/Z")).toEqual([[4]]);
});

it("keeps a reviewed-only group when its title matches and no kind is selected", () => {
  const reviewed = marks.doc("reviewed").workspace.bookmarks;
  expect(filterGroups(reviewed, "mot", null)).toMatchObject([
    { entry: "A", reviewed: true, bookmarks: [] },
  ]);
  expect(filterGroups(reviewed, "mot", "issue")).toEqual([]);
  expect(filterGroups(reviewed, "elsewhere", null)).toEqual([]);
});

it("folds the long s in a query to match Sharp", () => {
  const groups = marks.doc("sharp").workspace.bookmarks;
  const found = filterGroups(groups, "ſharp", null);
  expect(found.map(({ bookmarks }) => bookmarks.map(({ note }) => note))).toEqual([["Sharp"]]);
});
