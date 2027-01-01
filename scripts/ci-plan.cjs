const { GITHUB_BASE_REF, GITHUB_REF } = process.env;

const packages = [
  {
    name: "linux",
    runner: "ubuntu-22.04",
    artifact: "desktop/dist/*.AppImage\ndesktop/dist/*.deb",
  },
  { name: "win", runner: "windows-2022", artifact: "desktop/dist/*.exe\ndesktop/dist/*.zip" },
];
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

console.log(`packages=${JSON.stringify(packages)}`);
