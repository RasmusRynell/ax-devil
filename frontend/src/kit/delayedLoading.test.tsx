import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { LOADING_DELAY_MS, useDelayedLoading, useHeldWhileLoading } from "./delayedLoading";

describe("useDelayedLoading", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  function Probe({ loading, resetKey }: { loading: boolean; resetKey?: string }) {
    const shown = useDelayedLoading(loading, LOADING_DELAY_MS, resetKey);
    return <span data-testid="shown">{String(shown)}</span>;
  }

  it("stays false for fast loads and flips true only after the delay", () => {
    const { getByTestId, rerender } = render(<Probe loading={true} />);
    expect(getByTestId("shown").textContent).toBe("false");

    act(() => {
      vi.advanceTimersByTime(LOADING_DELAY_MS - 1);
    });
    expect(getByTestId("shown").textContent).toBe("false");

    // Fast reply cancels the timer before the indicator shows.
    rerender(<Probe loading={false} />);
    act(() => {
      vi.advanceTimersByTime(LOADING_DELAY_MS);
    });
    expect(getByTestId("shown").textContent).toBe("false");

    // A slow load shows once the full delay elapses, and clears immediately when done.
    rerender(<Probe loading={true} />);
    act(() => {
      vi.advanceTimersByTime(LOADING_DELAY_MS);
    });
    expect(getByTestId("shown").textContent).toBe("true");
    rerender(<Probe loading={false} />);
    expect(getByTestId("shown").textContent).toBe("false");
  });

  it("does not reset the timer while loading stays true, unless resetKey changes", () => {
    const { getByTestId, rerender } = render(<Probe loading={true} resetKey="a" />);
    act(() => {
      vi.advanceTimersByTime(LOADING_DELAY_MS - 20);
    });
    // Same key re-render (e.g. next frame of same object): timer continues.
    rerender(<Probe loading={true} resetKey="a" />);
    act(() => {
      vi.advanceTimersByTime(20);
    });
    expect(getByTestId("shown").textContent).toBe("true");

    // Changing resetKey starts a fresh grace window.
    rerender(<Probe loading={true} resetKey="b" />);
    expect(getByTestId("shown").textContent).toBe("false");
    act(() => {
      vi.advanceTimersByTime(LOADING_DELAY_MS);
    });
    expect(getByTestId("shown").textContent).toBe("true");
  });
});

describe("useHeldWhileLoading", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  function Probe({
    value,
    loading,
    scope,
  }: {
    value: string | null;
    loading: boolean;
    scope: string;
  }) {
    const res = useHeldWhileLoading(value, loading, scope);
    return <span data-testid="out">{`${res.value ?? "null"}:${res.showLoading}`}</span>;
  }

  it("holds the previous value for the same scope during the grace window, then drops it", () => {
    const { getByTestId, rerender } = render(
      <Probe value="frame-1" loading={false} scope="obj-7" />,
    );
    expect(getByTestId("out").textContent).toBe("frame-1:false");

    // Next frame starts loading: previous value stays without showing loading.
    rerender(<Probe value={null} loading={true} scope="obj-7" />);
    expect(getByTestId("out").textContent).toBe("frame-1:false");

    // Past the delay: stale value is dropped and loading appears.
    act(() => {
      vi.advanceTimersByTime(LOADING_DELAY_MS);
    });
    expect(getByTestId("out").textContent).toBe("null:true");

    // Reply arrives.
    rerender(<Probe value="frame-2" loading={false} scope="obj-7" />);
    expect(getByTestId("out").textContent).toBe("frame-2:false");
  });

  it("never lends a held value to another scope or past a non-loading empty state", () => {
    const { getByTestId, rerender } = render(
      <Probe value="obj-7-data" loading={false} scope="obj-7" />,
    );

    // Switching to another scope clears the held value immediately without flashing loading.
    rerender(<Probe value={null} loading={true} scope="obj-8" />);
    expect(getByTestId("out").textContent).toBe("null:false");

    // Settle obj-8, then make it absent (non-loading null), then load again: old data is not resurrected.
    rerender(<Probe value="obj-8-data" loading={false} scope="obj-8" />);
    rerender(<Probe value={null} loading={false} scope="obj-8" />);
    expect(getByTestId("out").textContent).toBe("null:false");
    rerender(<Probe value={null} loading={true} scope="obj-8" />);
    expect(getByTestId("out").textContent).toBe("null:false");
  });
});
