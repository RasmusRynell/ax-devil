// CI consumes this calculation instead of maintaining a second list of groups or timeout totals.
const { loadScenarios, deadlineMs } = require("./smoke-desktop.cjs");
const groups = require("../desktop/smoke-groups.cjs");
const {
  FIXTURE_BUILD_MS,
  PACKAGE_SETUP_MS,
  LAUNCH_TEARDOWN_MS,
  EXIT_GRACE_MS,
} = require("../desktop/smoke-budget.cjs");
const scenarios = loadScenarios(groups);
const launches = Object.entries(groups).map(([group, names]) => ({
  group,
  deadline: deadlineMs(names, scenarios),
  teardown: LAUNCH_TEARDOWN_MS,
}));

// Share setup and compilation across groups. Place the longest launches first, always
// on the less loaded runner. The launcher still isolates each group and reports its verdict.
const batches = Array.from({ length: 2 }, () => ({ names: [], ms: 0 }));
for (const launch of launches.toSorted((a, b) => b.deadline - a.deadline)) {
  const batch = batches[0].ms <= batches[1].ms ? batches[0] : batches[1];
  batch.names.push(launch.group);
  batch.ms += launch.deadline + launch.teardown;
}
const desktopJobs = batches
  .filter(({ names }) => names.length)
  .map(({ names, ms }) => ({
    groups: names.join(","),
    // Keep 20 minutes for setup, fixtures and a cold debug build.
    minutes: Math.ceil(ms / 60000) + 20,
  }));

const inner =
  FIXTURE_BUILD_MS +
  EXIT_GRACE_MS +
  PACKAGE_SETUP_MS +
  launches.reduce((sum, row) => sum + row.deadline + row.teardown, 0);
const smokeMinutes = Math.ceil(inner / 60000) + 1;
const result = {
  launches,
  desktopJobs,
  fixtureBuildSeconds: FIXTURE_BUILD_MS / 1000,
  setupSeconds: PACKAGE_SETUP_MS / 1000,
  innerSeconds: inner / 1000,
  smokeMinutes,
  jobMinutes: smokeMinutes + 30,
};
if (process.argv.includes("--github")) {
  for (const key of ["desktopJobs", "smokeMinutes", "jobMinutes"])
    console.log(`${key}=${JSON.stringify(result[key])}`);
} else console.log(JSON.stringify(result, null, 2));
