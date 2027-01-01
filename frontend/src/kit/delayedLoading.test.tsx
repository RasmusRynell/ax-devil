import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { useDelayedLoading, useHeldWhileLoading } from "./delayedLoading";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function elapse(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

describe("useDelayedLoading", () => {
  it("cancels a fast load, then shows a slow one at the requested delay until it completes", () => {
    const { result, rerender } = renderHook((loading: boolean) => useDelayedLoading(loading, 50), {
      initialProps: true,
    });
    elapse(49);
    expect(result.current).toBe(false);
    rerender(false);
    // The first timer would expire during this load.
    rerender(true);
    elapse(49);
    expect(result.current).toBe(false);
    elapse(1);
    expect(result.current).toBe(true);
    rerender(false);
    expect(result.current).toBe(false);
  });

  it("continues timing the same object and starts a fresh delay for another", () => {
    const { result, rerender } = renderHook((key: string) => useDelayedLoading(true, 60, key), {
      initialProps: "a",
    });
    elapse(40);
    rerender("a");
    elapse(20);
    expect(result.current).toBe(true);
    rerender("b");
    expect(result.current).toBe(false);
    elapse(59);
    expect(result.current).toBe(false);
    elapse(1);
    expect(result.current).toBe(true);
  });
});

describe("useHeldWhileLoading", () => {
  type Frame = { value: string | null; loading: boolean; scope: string };
  const first: Frame = { value: "frame-1", loading: false, scope: "a" };
  const hold = () =>
    renderHook(
      ({ value, loading, scope }: Frame) => useHeldWhileLoading(value, loading, scope, 80),
      {
        initialProps: first,
      },
    );

  it("keeps the previous frame until the same object's grace period runs out", () => {
    const { result, rerender } = hold();
    expect(result.current).toEqual({ value: "frame-1", showLoading: false });
    rerender({ value: null, loading: true, scope: "a" });
    elapse(79);
    expect(result.current).toEqual({ value: "frame-1", showLoading: false });
    elapse(1);
    expect(result.current).toEqual({ value: null, showLoading: true });
    rerender({ value: "frame-2", loading: false, scope: "a" });
    expect(result.current).toEqual({ value: "frame-2", showLoading: false });
  });

  it("never lends a held value to another scope or past a settled empty result", () => {
    const { result, rerender } = hold();
    rerender({ value: null, loading: true, scope: "b" });
    expect(result.current).toEqual({ value: null, showLoading: false });
    rerender({ value: "frame-2", loading: false, scope: "b" });
    rerender({ value: null, loading: false, scope: "b" });
    expect(result.current).toEqual({ value: null, showLoading: false });
    rerender({ value: null, loading: true, scope: "b" });
    expect(result.current).toEqual({ value: null, showLoading: false });
  });
});
