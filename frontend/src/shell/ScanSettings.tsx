import { useState } from "react";
import { useAccess } from "../client/access";
import { reasonOf } from "../client/errors";
import type { NetworkSnapshot } from "../generated/api";
import { type SettingKey } from "../generated/settings";
import { Button } from "../kit/Button";
import { Checkbox } from "../kit/Fields";
import { FIELD } from "../kit/look";
import { Icon } from "../kit/Icon";
import { Popover } from "../kit/Popover";
import { rescan, type ScanProblem } from "../live/network";
import { useSettings } from "../client/settings";
import { LoginsEditor } from "./LoginsEditor";
import { type Value } from "./SettingField";
import { useScanGuard } from "./useScanGuard";

const SIGN_IN_HINT =
  "Tries these logins in order on each Axis device found, to read more about it and add it with the login that worked.\nPasswords go only as HTTP Digest answers. Settings edits the same list.";

/**
 * The foot of the Live view: the settings of the network scan. The IP range with Rescan, which needs the snapshot
 * stream to be open and waits from the press until the scan it started has run, and for whoever may configure the
 * server with Full access, whether to sign in to found cameras and the logins to try. The sign-in box is this view's own choice for the scans it starts, which the `scan.sign_in`
 * setting only seeds; the logins are the setting's, saved as they are edited. Errors stay by the range, and a thin line shows a scan running.
 */
export function ScanSettings({
  snapshot,
  epoch,
  connected,
}: {
  snapshot: NetworkSnapshot | null;
  epoch: number;
  connected: boolean;
}) {
  const { values, set } = useSettings();
  const { owner } = useAccess();
  const range = values["scan.range"];
  const stored = typeof range === "string" ? range : "";
  // The field follows the setting until the user types in it.
  const [typed, setTyped] = useState<string | null>(null);
  /** Why the last scan was refused; shown until the next one starts. */
  const [refused, setRefused] = useState<ScanProblem | null>(null);
  // The box follows the setting until the user sets it, and again whenever the setting changes.
  const setting = values["scan.sign_in"] !== false;
  const [chosen, setChosen] = useState<boolean | null>(null);
  const [seen, setSeen] = useState(setting);
  if (seen !== setting) {
    setSeen(setting);
    setChosen(null);
  }
  const signIn = owner && (chosen ?? setting);
  const { scanning, press } = useScanGuard(snapshot, epoch);
  const logins = values["scan.logins"];

  /** Saves one setting; resolves to why the backend refused it, else `null`. */
  const store = (key: SettingKey, value: Value) =>
    set(key, value).then((refusal) => (refusal ? reasonOf(refusal) : null));

  const ready = connected && !scanning;
  const scan = () => {
    if (!ready) return;
    const range = typed?.trim();
    press(
      () => rescan(range === undefined || range === stored.trim() ? undefined : range, signIn),
      setRefused,
    );
  };
  const reason = snapshot?.failure;
  const failed = scanning
    ? null
    : (refused ?? (reason ? { text: "Scan failed" as const, reason } : null));
  return (
    <section
      aria-label="Scan settings"
      className="relative flex shrink-0 flex-col gap-s border-t border-line pt-s"
    >
      {scanning && (
        <div
          role="progressbar"
          aria-label="Scanning"
          className="absolute inset-x-0 top-0 h-xs bg-accent motion-safe:animate-pulse"
        />
      )}
      <div className="flex items-center justify-between gap-xs">
        <label htmlFor="scan-range" className="text-small font-medium">
          IP range
        </label>
        {owner && (
          <Popover
            label="Sign-in"
            trigger={
              <>
                Sign-in <Icon name="chevron-up" />
              </>
            }
            className="px-s text-small"
          >
            <div className="flex w-field-wide max-w-full flex-col gap-m">
              <Checkbox
                leading
                label="Try to sign in to found cameras"
                title={SIGN_IN_HINT}
                className="text-small"
                checked={signIn}
                onChange={setChosen}
              />
              {signIn && (
                <LoginsEditor
                  logins={Array.isArray(logins) ? logins : []}
                  onSave={(next) => store("scan.logins", next)}
                />
              )}
            </div>
          </Popover>
        )}
      </div>
      <div className="flex items-center gap-s">
        <input
          id="scan-range"
          placeholder="Local network"
          title="IP range, such as 192.168.1.0/24"
          value={typed ?? stored}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={failed?.text === "Invalid IP range" || undefined}
          aria-describedby={failed ? "scan-error" : undefined}
          onChange={(event) => {
            setTyped(event.target.value);
            if (refused?.text === "Invalid IP range") setRefused(null);
          }}
          onKeyDown={(event) => event.key === "Enter" && scan()}
          className={`${FIELD} min-w-0 flex-1 text-small`}
        />
        <Button size="small" aria-label="Rescan" disabled={!ready} onClick={scan}>
          {scanning ? "Scanning…" : "Rescan"}
        </Button>
      </div>
      {failed && (
        <div
          role="alert"
          id="scan-error"
          title={failed.reason}
          className="max-h-header overflow-y-auto text-small text-danger"
        >
          <span>{failed.text}</span>
          {failed.reason && failed.reason !== failed.text && ` · ${failed.reason}`}
        </div>
      )}
    </section>
  );
}
