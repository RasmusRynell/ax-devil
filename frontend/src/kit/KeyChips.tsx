import { shortcutDisplay } from "./shortcut";

/** A shortcut drawn as one chip per key. */
export function KeyChips({ shortcut }: { shortcut: string }) {
  const { parts, text } = shortcutDisplay(shortcut);
  return (
    <span className="flex shrink-0 gap-xs" data-agent-shortcut={text}>
      {parts.map((key) => (
        <kbd
          key={key}
          className="rounded-control border border-line-strong px-s font-sans text-small text-muted"
        >
          {key}
        </kbd>
      ))}
    </span>
  );
}
