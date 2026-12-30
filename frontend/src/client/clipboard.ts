// All copy actions in a window supersede a pending fallback, including native-only copies.
let latest: symbol | undefined;

function write(text: string, request?: symbol): Promise<void> {
  latest = request;
  return navigator.clipboard.writeText(text);
}

/** Copies through the browser alone when the caller provides its own handling for a refusal. */
export const writeNativeClipboard = async (text: string): Promise<void> => write(text);

/**
 * Copies the text, distinguishing a refusal the caller can retry from a superseded request.
 * Only the latest copy from a current owner can fall back to a hidden field, for example on plain HTTP.
 * A provider lets a closing owner release its string while the native write is pending.
 */
export async function writeClipboard(
  source: string | (() => string),
  current: () => boolean = () => true,
): Promise<"copied" | "refused" | "superseded"> {
  if (!current()) return "superseded";
  const request = Symbol();
  const active = () => request === latest && current();
  const read = () => (typeof source === "function" ? source() : source);
  let text = read();
  try {
    const writing = write(text, request);
    text = "";
    await writing;
    return active() ? "copied" : "superseded";
  } catch {
    if (!active()) return "superseded";
    text = read();
    const field = document.createElement("textarea");
    const focused = document.activeElement;
    field.value = text;
    document.body.append(field);
    field.select();
    try {
      return document.execCommand("copy") ? "copied" : "refused";
    } catch {
      return "refused";
    } finally {
      field.remove();
      if (focused instanceof HTMLElement) focused.focus();
    }
  }
}
