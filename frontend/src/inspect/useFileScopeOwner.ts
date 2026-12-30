import { useLayoutEffect } from "react";
import type { FileScope } from "./fileScope";

/**
 * Update access before painting. Following may change without any playback action or presenter clock.
 */
export function useFileScopeOwner(
  stream: { readonly files: Pick<FileScope, "setOwner"> } | null,
  following: boolean,
): void {
  useLayoutEffect(() => {
    stream?.files.setOwner(!following);
  }, [stream, following]);
}
