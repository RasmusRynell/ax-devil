import type { FolderListing } from "../generated/api";
import { ChoiceDialog } from "./ChoiceDialog";
import { Dialog } from "./Dialog";
import { Form, FormInput } from "./Form";
import { PathPicker } from "./PathPicker";

/** A folder with a few entries, for the path picker. */
const listing = (): Promise<FolderListing> =>
  Promise.resolve({
    path: "/home/me/recordings",
    parent: "/home/me",
    entries: [
      { name: "2026-03-14", folder: true },
      { name: "gate", folder: true },
      { name: "marks.csv", folder: false },
      { name: "notes.csv", folder: false },
    ],
    places: [
      { name: "Home", path: "/home/me" },
      { name: "/", path: "/" },
    ],
  });

/** The modal dialogs opened from the kit gallery's Buttons section. */
export function GalleryDialogs({
  longText,
  text,
  onText,
  picking,
  onClosePicking,
  failing,
  onCloseFailing,
  asking,
  onAnswer,
}: {
  longText: string;
  text: string;
  onText: (value: string) => void;
  picking: boolean;
  onClosePicking: () => void;
  failing: boolean;
  onCloseFailing: () => void;
  asking: boolean;
  onAnswer: (choice: string) => void;
}) {
  return (
    <>
      {picking && (
        <PathPicker
          mode="save"
          list={listing}
          exists={() => Promise.resolve(false)}
          title="Save as"
          extensions={[".csv"]}
          name="marks.csv"
          onChoose={onClosePicking}
          onCancel={onClosePicking}
        />
      )}
      {failing && (
        <Dialog
          title="Save"
          error={`${longText}\n${longText}`}
          onOk={onCloseFailing}
          onCancel={onCloseFailing}
        >
          <Form>
            <FormInput label="Name" value={text} onChange={onText} />
            <FormInput label="Host" value="" error="Required" onChange={() => {}} />
            <FormInput label="Port" value="" onChange={() => {}} />
          </Form>
        </Dialog>
      )}
      {asking && (
        <ChoiceDialog
          title="Restart"
          message={`The update is ready. Restart now to use it, or later to finish what you are doing first.\n\n${longText}`}
          choices={[
            { id: "now", label: "Restart now" },
            { id: "later", label: "Later" },
          ]}
          defaultId="later"
          onChoose={onAnswer}
        />
      )}
    </>
  );
}
