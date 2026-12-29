// Only rewrite has both a push build and a long-lived PR into main. Reuse that build
// only when it exists for this exact head and the merge adds no changes to its tree.
const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { GITHUB_BASE_REF, GITHUB_EVENT_PATH, GITHUB_HEAD_REF, GITHUB_REF, GITHUB_REPOSITORY } =
  process.env;

function rewriteRun() {
  if (GITHUB_BASE_REF !== "main" || GITHUB_HEAD_REF !== "rewrite") return "";
  const head = JSON.parse(readFileSync(GITHUB_EVENT_PATH, "utf8")).pull_request?.head;
  if (head?.repo?.full_name !== GITHUB_REPOSITORY) return "";
  try {
    const tree = (rev) => execFileSync("git", ["rev-parse", `${rev}^{tree}`], { encoding: "utf8" });
    if (tree("HEAD") !== tree(head.sha)) return "";
    const runs = `repos/${GITHUB_REPOSITORY}/actions/workflows/ci.yml/runs`;
    return execFileSync(
      "gh",
      [
        "api",
        `${runs}?event=push&branch=rewrite&head_sha=${head.sha}`,
        "--jq",
        ".workflow_runs[0].id // empty",
      ],
      // The lookup is optional. Leave time to plan the full suite if the API stalls.
      { encoding: "utf8", timeout: 15_000 },
    ).trim();
  } catch {
    console.error("Could not look up rewrite CI. Running the full suite on the merge.");
    return "";
  }
}

const push = rewriteRun();
const packages = [];
if (!push) {
  packages.push(
    {
      name: "linux",
      runner: "ubuntu-22.04",
      artifact: "desktop/dist/*.AppImage\ndesktop/dist/*.deb",
    },
    { name: "win", runner: "windows-2022", artifact: "desktop/dist/*.exe\ndesktop/dist/*.zip" },
  );
}
if (
  GITHUB_BASE_REF === "main" ||
  GITHUB_REF === "refs/heads/main" ||
  GITHUB_REF.startsWith("refs/tags/v")
) {
  packages.push({
    name: "mac",
    runner: "macos-15",
    artifact: "desktop/dist/*.dmg",
    deployment_target: "13.0",
  });
}

console.log(`push=${push}`);
console.log(`packages=${JSON.stringify(packages)}`);
