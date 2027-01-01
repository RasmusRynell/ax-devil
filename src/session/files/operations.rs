//! New, Open, Save and Discard: the operations that replace the workspace or write its file.

use super::{Failure, SessionFiles, WorkspaceFiles, name_of};
use foundation::{ErrorCode, HostPath, UserError};
use sessions::session::{Command, Handle, Refusal, SessionState};
use std::{path::PathBuf, sync::Arc};
use workspace::Workspace;
use workspace::store::{DocCommand, Saved, WorkspaceState};
use workspace_files::{Claim, resolved};

pub(in crate::session) fn replacement(workspace: Workspace, file: Option<HostPath>) -> DocCommand {
    DocCommand::Replace {
        saved: Saved::As(workspace.clone()),
        workspace,
        file,
    }
}

fn changed() -> UserError {
    let reason = "The workspace changed. Review the latest edits and try again.";
    UserError::new(ErrorCode::InvalidRequest, reason)
}

pub(in crate::session) fn offer(
    state: &SessionState,
    epoch: u64,
) -> Result<&WorkspaceState, UserError> {
    let current = &state.doc.workspace;
    if current.epoch != epoch || !matches!(current.saved, Saved::Recovered { offer: true }) {
        return Err(changed());
    }
    Ok(current)
}

pub(super) fn keep(handle: &Handle, epoch: u64) -> Result<(), Failure> {
    commit(handle, offer(&handle.state(), epoch)?, DocCommand::Keep)
}

fn commit(handle: &Handle, outgoing: &WorkspaceState, command: DocCommand) -> Result<(), Failure> {
    if handle.commit_workspace(outgoing, command)? {
        return Ok(());
    }
    Err(changed().into())
}

impl WorkspaceFiles {
    /// Makes `workspace` current, keeping the copy of the work it replaces.
    pub(super) async fn replace(
        &self,
        handle: &Handle,
        files: &mut SessionFiles,
        workspace: Workspace,
        file: Option<PathBuf>,
    ) -> Result<(), Failure> {
        self.swap(
            handle,
            files,
            replacement(workspace, file.map(HostPath::new)),
        )
        .await
    }

    /// Sends `replace`, a command that replaces the workspace, after keeping the copy of the work it replaces.
    async fn swap(
        &self,
        handle: &Handle,
        files: &mut SessionFiles,
        replace: DocCommand,
    ) -> Result<(), Failure> {
        let state = handle.state();
        let outgoing = &state.doc.workspace;
        // Recovery failures are logged by sync; they do not prevent the requested workspace switch.
        let _ = self.sync(files, outgoing).await;
        // Other windows can push the copy out of the recents, so put it back before leaving.
        if let Some(copy) = files.copy.clone()
            && outgoing.modified()
            && copy.is_written()
        {
            self.record(
                files,
                copy.path(),
                outgoing.file.as_ref().map(HostPath::as_path),
            )
            .await;
        }
        // Another Owner may have edited during either write.
        commit(handle, outgoing, replace)?;
        // Nothing awaits between the replacement and releasing its old copy.
        files.copy = None;
        files.listed = false;
        files.synced = None;
        Ok(())
    }

    /// Opens the workspace file `path`, read already when `loaded`. A recovery copy is claimed first and read only
    /// once it is this window's.
    pub(super) async fn open(
        &self,
        handle: &Handle,
        files: &mut SessionFiles,
        path: PathBuf,
        loaded: Option<Workspace>,
    ) -> Result<(), Failure> {
        if self
            .storage
            .as_ref()
            .is_some_and(|storage| storage.recovery.contains(&path))
        {
            return self.restore(handle, files, path).await;
        }
        let read = path.clone();
        let workspace = match loaded {
            Some(workspace) => workspace,
            None => match files.off(move || workspace_files::load(&read)).await {
                Ok(workspace) => workspace,
                Err(error) => {
                    self.forget(files, &path).await;
                    return Err(error.into());
                }
            },
        };
        self.replace(handle, files, workspace, Some(path.clone()))
            .await?;
        self.record(files, &path, None).await;
        Ok(())
    }

    /// Takes over the recovery copy `path`: modified until saved, with Keep and Discard on offer.
    pub(super) async fn restore(
        &self,
        handle: &Handle,
        files: &mut SessionFiles,
        path: PathBuf,
    ) -> Result<(), Failure> {
        let Some(storage) = &self.storage else {
            return Ok(());
        };
        // Reopening the copy this window holds changes nothing.
        if files.copy.as_ref().is_some_and(|copy| copy.is_at(&path)) {
            return Ok(());
        }
        let claimed = match storage.recovery.claim(&path) {
            Ok(copy) => copy,
            Err(Claim::InUse) => {
                let reason = format!("{} is open in another window.", name_of(&path));
                return Err(UserError::new(ErrorCode::WorkspaceInUse, reason)
                    .at(HostPath::new(&path))
                    .into());
            }
            Err(Claim::Failed(error)) => {
                self.forget(files, &path).await;
                return Err(error.into());
            }
        };
        let (claimed, read) = files
            .off(move || {
                let read = claimed.read();
                (claimed, read)
            })
            .await;
        let (workspace, recovers) = match read {
            Ok(read) => read,
            Err(error) => {
                self.forget(files, &path).await;
                return Err(error.into());
            }
        };
        let saved = Saved::Recovered { offer: true };
        let replace = DocCommand::Replace {
            workspace: workspace.clone(),
            file: recovers.clone().map(HostPath::new),
            saved,
        };
        self.swap(handle, files, replace).await?;
        let copy = claimed.path().to_owned();
        files.copy = Some(Arc::new(claimed));
        // Marked synced only once listed: a command cancelled before that leaves the next sync to finish the job.
        files.listed = self.record(files, &copy, recovers.as_deref()).await;
        if files.listed {
            files.synced = Some((workspace, recovers, true));
        }
        Ok(())
    }

    pub(super) async fn save(
        &self,
        handle: &Handle,
        files: &mut SessionFiles,
        path: Option<PathBuf>,
        replace: bool,
    ) -> Result<(), Failure> {
        let state = handle.state();
        let doc = &state.doc.workspace;
        let own = doc.file.as_ref().map(|file| file.as_path().to_owned());
        // Without a file, the client runs Save As.
        let target = path.or(own).ok_or(Refusal::Invalid)?;
        // A recovery copy is written only by the window that holds it.
        if let Some(storage) = &self.storage
            && storage.recovery.contains(&target)
        {
            return Err(Refusal::Invalid.into());
        }
        // Save As onto another existing file asks first; the workspace's own file is always its to write.
        let own_file = |file: &HostPath| resolved(file.as_path()) == resolved(&target);
        if !replace && target.exists() && !doc.file.as_ref().is_some_and(own_file) {
            let reason = format!("{} already exists.", name_of(&target));
            let error =
                UserError::new(ErrorCode::WorkspaceExists, reason).at(HostPath::new(&target));
            return Err(error.into());
        }
        let snapshot = doc.workspace.clone();
        let (written, to) = (snapshot.clone(), target.clone());
        files
            .off(move || workspace_files::save(&written, &to))
            .await?;
        handle.command(Command::Content(DocCommand::MarkSaved {
            workspace: snapshot,
            file: HostPath::new(&target),
        }))?;
        let _ = self.sync(files, &handle.state().doc.workspace).await;
        self.record(files, &target, None).await;
        Ok(())
    }

    /// Writes every bookmark to the CSV file `path`.
    pub(super) async fn export_bookmarks(
        &self,
        handle: &Handle,
        files: &SessionFiles,
        path: PathBuf,
    ) -> Result<(), Failure> {
        let text = workspace::store::bookmarks_csv(&handle.state().doc.workspace);
        files
            .off(move || workspace_files::write_csv(&path, &text))
            .await?;
        Ok(())
    }

    /// Back to the saved file, or an empty Untitled workspace, dropping the changes and their copy. A saved file that
    /// cannot be reopened fails the Discard and keeps both the edits and their copy.
    pub(super) async fn discard(
        &self,
        handle: &Handle,
        files: &mut SessionFiles,
        epoch: u64,
    ) -> Result<(), Failure> {
        let state = handle.state();
        let outgoing = offer(&state, epoch)?;
        let file = outgoing.file.as_ref().map(|file| file.as_path().to_owned());
        let workspace = match file.clone() {
            Some(path) => files.off(move || workspace_files::load(&path)).await?,
            None => Workspace::default(),
        };
        let saved = replacement(workspace, outgoing.file.clone());
        // A fresh edit made during the read was never offered for discard.
        commit(handle, outgoing, saved)?;
        // Unmodified now, so the sync deletes the copy.
        let _ = self.sync(files, &handle.state().doc.workspace).await;
        if let Some(file) = file {
            self.record(files, &file, None).await;
        }
        Ok(())
    }
}
