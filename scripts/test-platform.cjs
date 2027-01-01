const assert = require("node:assert/strict");
const fs = require("node:fs");
const { after, test: nodeTest } = require("node:test");
const posixSkip =
  process.platform === "win32" ? "Requires POSIX process groups, signals or shell fixtures" : false;

/** Registers portable/POSIX tests and rejects an entirely skipped file on Linux CI. */
function platformTests() {
  let executed = 0;
  after(() => {
    if (process.platform === "linux")
      assert.ok(executed > 0, "Linux must execute tests in this file");
  });
  const test = (name, options, run) =>
    nodeTest(name, options, async (context) => {
      executed += 1;
      await run(context);
    });
  return {
    test,
    posixTest: (name, options, run) => test(name, { ...options, skip: posixSkip }, run),
  };
}

function alive(pid) {
  assert.ok(Number.isInteger(pid) && pid > 1, "expected a fixture PID");
  try {
    // A reparented zombie has stopped and cannot receive signals or hold descriptors.
    if (
      process.platform === "linux" &&
      fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].startsWith("Z")
    )
      return false;
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes(error.code)) return false;
    throw error;
  }
}
async function waitFor(check) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error("probe timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
async function gone(pid) {
  await waitFor(() => !alive(pid));
}

// The fixture owns its lifetime. Removing a private file releases it even after reparenting.
// The timeout covers an interrupted test. A recorded PID is only for observing exit.
function holdWhilePresent(file) {
  return `
    const hold = setInterval(() => {
      if (!require("node:fs").existsSync(${JSON.stringify(file)})) clearInterval(hold);
    }, 20);
    setTimeout(() => clearInterval(hold), 10000).unref();
  `;
}

async function stopFixture(pidFile) {
  fs.rmSync(`${pidFile}.hold`, { force: true });
  if (fs.existsSync(pidFile)) await gone(Number(fs.readFileSync(pidFile, "utf8")));
}

// Publish the whole PID separately from the launcher's mixed output.
function retainOutput(pidFile, detached) {
  const lease = `${pidFile}.hold`;
  return `
    const fs = require("node:fs");
    fs.writeFileSync(${JSON.stringify(lease)}, "");
    const child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(holdWhilePresent(lease))}],
      { detached: ${detached}, stdio: ["ignore", 1, 2] });
    const pending = ${JSON.stringify(`${pidFile}.tmp`)};
    fs.writeFileSync(pending, String(child.pid));
    fs.renameSync(pending, ${JSON.stringify(pidFile)});
    child.unref();
  `;
}

module.exports = {
  platformTests,
  alive,
  waitFor,
  gone,
  holdWhilePresent,
  retainOutput,
  stopFixture,
};
