const fs = require("node:fs");
const path = require("node:path");

const manifest = fs.readFileSync(path.join(__dirname, "../Cargo.toml"), "utf8");
const version = /^version = "([^"]+)"$/m.exec(manifest)?.[1];
if (!version) throw new Error("Missing application version in Cargo.toml");

module.exports = version;
if (require.main === module) process.stdout.write(`${version}\n`);
