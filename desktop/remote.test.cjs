const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const https = require("node:https");
const { test } = require("node:test");
const { shellApi } = require("./generated/api.json");
const { explainFailure, serverSession, verifyServer } = require("./remote.cjs");

function derLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function derWrap(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), derLen(buf.length), buf]);
}
function derInt(buf) {
  const b = buf[0] & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf;
  return derWrap(0x02, b);
}

// Build a minimal self-signed ECDSA P-256 X.509 certificate using only node:crypto (no openssl binary).
function makeSelfSignedCert() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const sigAlg = derWrap(0x30, Buffer.from("06082a8648ce3d040302", "hex")); // ecdsa-with-SHA256
  const cn = derWrap(0x30, [
    derWrap(
      0x31,
      derWrap(0x30, [Buffer.from("0603550403", "hex"), derWrap(0x0c, Buffer.from("127.0.0.1"))]),
    ),
  ]);
  const validity = derWrap(0x30, [
    derWrap(0x17, Buffer.from("250101000000Z")),
    derWrap(0x17, Buffer.from("350101000000Z")),
  ]);
  const tbs = derWrap(0x30, [
    derWrap(0xa0, derInt(Buffer.from([2]))), // v3
    derInt(Buffer.from([1])),
    sigAlg,
    cn,
    validity,
    cn,
    spki,
  ]);
  const sig = crypto.sign("sha256", tbs, privateKey);
  const certDer = derWrap(0x30, [
    tbs,
    sigAlg,
    derWrap(0x03, Buffer.concat([Buffer.from([0]), sig])),
  ]);
  const certPem = `-----BEGIN CERTIFICATE-----\n${certDer.toString("base64").replace(/.{1,64}/g, "$&\n")}-----END CERTIFICATE-----\n`;
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" });
  return { cert: certPem, key: keyPem };
}

async function startHttpsInfoServer(creds) {
  const server = https.createServer(creds, (req, res) => {
    if (req.url === "/api/info") {
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ app: "ax-devil", version: "test", shell: shellApi }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, base: `https://127.0.0.1:${port}` };
}

void test("a failed connection says why in plain words and keeps the code", () => {
  const refused = new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
  assert.match(explainFailure(refused), /host may have stopped sharing.*ECONNREFUSED/);
  const silent = new DOMException("The operation was aborted due to timeout", "TimeoutError");
  assert.match(explainFailure(silent), /no answer.*TimeoutError/);
  assert.match(
    explainFailure("net::ERR_ADDRESS_UNREACHABLE"),
    /cannot reach the host.*ERR_ADDRESS_UNREACHABLE/,
  );
});

void test("a failure without a known reason is reported as it came", () => {
  assert.equal(explainFailure("ERR_SOMETHING_NEW"), "ERR_SOMETHING_NEW");
  assert.equal(explainFailure(new Error("odd")), "odd");
  const redirected = new TypeError("fetch failed", { cause: { message: "unexpected redirect" } });
  assert.equal(explainFailure(redirected), "unexpected redirect");
});

void test("self-signed HTTPS server requires approval and pins exact certificate", async () => {
  const creds = makeSelfSignedCert();
  const other = makeSelfSignedCert();
  const { server, base } = await startHttpsInfoServer(creds);
  try {
    await assert.rejects(
      () => verifyServer(base, { askTrust: async () => false }),
      /HTTPS certificate was not trusted/,
    );

    let prompted = 0;
    const pin = await verifyServer(base, {
      askTrust: async (_parent, origin, fingerprint) => {
        prompted += 1;
        assert.equal(origin, base);
        assert.match(fingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
        return true;
      },
    });
    assert.equal(prompted, 1);

    // Reopening after the server closed its socket must verify the same pin without another prompt.
    await verifyServer(base, {
      askTrust: async () => {
        prompted += 1;
        return true;
      },
    });
    assert.equal(prompted, 1);

    let check;
    let before;
    const isolated = {
      setCertificateVerifyProc: (fn) => (check = fn),
      webRequest: { onBeforeRequest: (_filter, fn) => (before = fn) },
    };
    const sessions = { fromPartition: () => isolated };
    assert.equal(serverSession(sessions, base, undefined), undefined);
    assert.equal(serverSession(sessions, base, pin), isolated);
    const verify = (hostname, data) =>
      new Promise((resolve) => check({ hostname, certificate: { data } }, resolve));
    const blocked = async (url) =>
      (await new Promise((resolve) => before({ url }, resolve))).cancel;
    assert.equal(await verify("127.0.0.1", creds.cert), 0);
    assert.equal(await verify("127.0.0.1", other.cert), -2);
    assert.equal(await verify("127.0.0.2", creds.cert), -2);
    assert.equal(await blocked(`${base}/#join=abc`), false);
    assert.equal(await blocked(`${base.replace("https:", "wss:")}/api/session`), false);
    assert.equal(await blocked("wss://127.0.0.1:1/api/session"), true);
    assert.equal(await blocked("https://127.0.0.1:1"), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

void test("interrupted HTTPS response after headers rejects instead of hanging", async () => {
  const creds = makeSelfSignedCert();
  const server = https.createServer(creds, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json", "content-length": "100" });
    res.write('{"app":"ax-devil"');
    res.socket.destroy();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `https://127.0.0.1:${port}`;
  try {
    await assert.rejects(
      () => verifyServer(base, { askTrust: async () => true }),
      /connection closed before response completed|ECONNRESET|socket hang up/i,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
