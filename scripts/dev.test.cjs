const { test, posixTest } = require("./test-platform.cjs").platformTests();
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const events = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const { localPassword } = require("../desktop/local-owner.cjs");
const { STARTUP_TIMEOUT_MS, PROBE_TIMEOUT_MS } = require("./dev.cjs");
// Allow for the initial port probe, startup and the last polling interval of each service.
const START_LIMIT_MS = 2 * (STARTUP_TIMEOUT_MS + 2 * PROBE_TIMEOUT_MS);

async function freePorts() {
  const servers = [net.createServer(), net.createServer()];
  try {
    // Keep both reservations alive until the kernel has allocated distinct ports.
    await Promise.all(
      servers.map(async (server) => {
        server.listen(0, "127.0.0.1");
        await events.once(server, "listening");
      }),
    );
    return servers.map((server) => server.address().port);
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  }
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check, limitMs = 10000) {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error("Timed out waiting for development services");
}
async function listening(port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

function diagnostics(output) {
  return output.replace(/#password=\S*/g, "#password=[redacted]");
}

// A Windows desktop belongs to a disposable runner. The web supervisor needs only loopback.
const windows = process.platform === "win32";
const modes = windows && process.env.GITHUB_ACTIONS === "true" ? ["web", "desktop"] : ["web"];
for (const mode of modes) {
  const limit = mode === "desktop" ? 2 * START_LIMIT_MS : START_LIMIT_MS;
  void test(
    `${mode} supervisor starts a debug backend and stops the full service tree`,
    { timeout: limit + 20000 },
    async (t) => {
      const [port, uiPort] = await freePorts();
      const command = [process.execPath, "scripts/dev.cjs", mode];
      if (windows) command.unshift("python3", "scripts/windows-ctrl-c.py");
      const child = spawn(command[0], command.slice(1), {
        env: { ...process.env, PORT: String(port), UI_PORT: String(uiPort) },
        stdio: [windows ? "pipe" : "ignore", "pipe", "pipe"],
      });
      const interrupt = () => (windows ? child.stdin.end() : child.kill("SIGINT"));
      let output = "";
      child.stdout.on("data", (chunk) => {
        output += chunk;
      });
      child.stderr.on("data", (chunk) => {
        output += chunk;
      });
      const exited = events.once(child, "exit", {
        signal: AbortSignal.timeout(limit + 10000),
      });
      // Observe spawn failure immediately even while the startup condition is still being checked.
      void exited.catch(() => undefined);
      try {
        const origin = `http://127.0.0.1:${port}`;
        const ready = () =>
          waitFor(async () => {
            assert.ok(
              child.exitCode === null && child.signalCode === null,
              `Supervisor exited before readiness:\n${diagnostics(output)}`,
            );
            if (mode === "web") return output.includes("Website:");
            // Vite can try to reconnect during the rebuild. Wait for the new backend's Owner.
            if (!output.includes(`ax-devil: ${origin}`)) return false;
            const response = await fetch(`${origin}/api/sessions`, {
              headers: { Authorization: `Bearer ${localPassword(origin)}` },
              redirect: "error",
              signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
            });
            assert.equal(response.status, 200);
            return (await response.json()).some((session) => session.ownerPresent);
          }, START_LIMIT_MS);
        await ready();
        assert.doesNotMatch(
          diagnostics(output),
          /Reusing (backend|frontend)/,
          "the run must own both services",
        );
        const services = () =>
          Promise.all(
            [port, uiPort].map(async (servicePort) => {
              const response = await fetch(`http://127.0.0.1:${servicePort}/api/info`, {
                signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
              });
              assert.equal(response.ok, true);
              return response.json();
            }),
          );
        const info = await services();
        assert.equal(info[0].development, true);
        assert.equal(info[1].pid, info[0].pid, "frontend must proxy this run's backend");
        assert.equal(info[1].api, info[0].api);
        assert.equal(info[0].owner, false);
        if (mode === "desktop") {
          output = "";
          const folder = fs.mkdtempSync("src/dev-reload-");
          t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
          fs.writeFileSync(`${folder}/change.rs`, "// watched edit\n");
          await ready();
          const [backend, proxy] = await services();
          assert.notEqual(backend.pid, info[0].pid, "the watched change must restart the backend");
          assert.equal(proxy.pid, backend.pid);
        } else {
          const privateLink = new URL(output.match(/Website: (\S+)/)[1]);
          const password = new URLSearchParams(privateLink.hash.slice(1)).get("password");
          const signed = await fetch(`${privateLink.origin}/api/info`, {
            headers: { Authorization: `Bearer ${password}` },
          });
          assert.equal((await signed.json()).owner, true);
        }
        interrupt();
        assert.deepEqual(await exited, [0, null], diagnostics(output));
        await waitFor(async () => !(await listening(port)) && !(await listening(uiPort)));
        assert.throws(
          () => localPassword(origin),
          { code: "ENOENT" },
          "the backend released its key",
        );
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          interrupt();
          await exited;
        }
      }
    },
  );
}

void posixTest(
  "terminal SIGHUP and SIGTERM stop the fake owned service and preserve the reused frontend",
  { timeout: 10000 },
  async () => {
    const os = require("node:os");
    const path = require("node:path");
    const http = require("node:http");
    const { apiVersion } = require("../desktop/generated/api-version.json");
    for (const signal of ["SIGHUP", "SIGTERM"]) {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "dev-signal-"));
      const [port, uiPort] = await freePorts();
      const pidFile = path.join(folder, "pid");
      const stoppedFile = path.join(folder, "stopped");
      const service = path.join(folder, "service");
      const keys = path.join(folder, "ax-devil", "local");
      fs.mkdirSync(keys, { recursive: true });
      fs.writeFileSync(
        path.join(keys, `${port}.key`),
        require("node:crypto").randomBytes(16).toString("hex"),
      );
      fs.writeFileSync(
        service,
        `#!${process.execPath}
      const fs = require('node:fs');
      const server = require('node:http').createServer((_, res) => res.end(JSON.stringify({ app: 'ax-devil', api: ${JSON.stringify(apiVersion)}, development: true, pid: process.pid })));
      server.listen(process.env.PORT, '127.0.0.1', () => fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)));
      process.on('SIGINT', () => { fs.writeFileSync(${JSON.stringify(stoppedFile)}, 'SIGINT'); server.close(() => process.exit(0)); });
    `,
        { mode: 0o755 },
      );
      const frontend = http.createServer((req, res) => {
        if (req.url === "/@vite/client") res.end("WebSocket");
        else
          res.end(
            JSON.stringify({
              app: "ax-devil",
              api: apiVersion,
              development: true,
              pid: Number(fs.readFileSync(pidFile, "utf8")),
            }),
          );
      });
      frontend.listen(uiPort, "127.0.0.1");
      await events.once(frontend, "listening");
      const child = spawn(process.execPath, ["scripts/dev.cjs", "web"], {
        env: {
          ...process.env,
          XDG_STATE_HOME: folder,
          PORT: String(port),
          UI_PORT: String(uiPort),
          WATCHEXEC: service,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const exited = events.once(child, "exit", { signal: AbortSignal.timeout(5000) });
      void exited.catch(() => undefined);
      let output = "";
      child.stdout.on("data", (chunk) => {
        output = `${output}${chunk}`;
      });
      child.stderr.on("data", (chunk) => {
        output = `${output}${chunk}`;
      });
      try {
        await waitFor(() => {
          assert.equal(child.exitCode, null, diagnostics(output));
          return output.includes("Website:");
        }, 4000);
        child.kill(signal);
        assert.deepEqual(await exited, [0, null], diagnostics(output));
        assert.equal(fs.readFileSync(stoppedFile, "utf8"), "SIGINT");
        assert.equal(await listening(port), false);
        assert.equal(await listening(uiPort), true);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
          await exited;
        }
        await new Promise((resolve) => frontend.close(resolve));
        fs.rmSync(folder, { recursive: true, force: true });
      }
    }
  },
);
