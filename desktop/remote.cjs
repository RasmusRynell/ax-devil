// Another machine's server: what to load, whether this shell may load it, and what to ask when that fails.
// Electron is loaded where it is used, so a test of the pure parts needs none.

const crypto = require("node:crypto");
const https = require("node:https");
const net = require("node:net");
const tls = require("node:tls");
const { fetchInfo } = require("./backend.cjs");
const { shellApi } = require("./generated/api.json");

// Session-scoped certificate pins approved by the user: origin -> uppercase SHA-256 fingerprint.
const trustedCertificates = new Map();

const UNTRUSTED_CERT_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_HAS_EXPIRED",
  "CERT_UNTRUSTED",
]);

function isUntrustedCertError(error) {
  const code = error?.cause?.code ?? error?.code;
  return typeof code === "string" && UNTRUSTED_CERT_CODES.has(code);
}

function isLoopbackHost(hostname) {
  return (
    hostname === "127.0.0.1" ||
    hostname === "localhost" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

function pemFingerprint256(pem) {
  return new crypto.X509Certificate(pem).fingerprint256;
}

function inspectTlsCertificate(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const socket = tls.connect({
      host,
      port: Number(url.port || 443),
      servername: net.isIP(host) ? undefined : host,
      rejectUnauthorized: false,
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    }, timeoutMs);
    const done = (error, value) => {
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    socket.once("error", (error) => done(error));
    socket.once("secureConnect", () => {
      const cert = socket.getPeerCertificate(false);
      if (!cert?.fingerprint256) {
        done(new Error("server did not present a TLS certificate"));
        return;
      }
      done(null, { fingerprint256: cert.fingerprint256 });
    });
  });
}

function fetchInfoPinned(base, expectedFingerprint, timeoutMs) {
  return new Promise((resolve, reject) => {
    const url = new URL(`${base}/api/info`);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const request = https.request(
      {
        hostname: host,
        port: Number(url.port || 443),
        path: `${url.pathname}${url.search}`,
        method: "GET",
        servername: net.isIP(host) ? undefined : host,
        rejectUnauthorized: false,
      },
      (response) => {
        const cert = response.socket.getPeerCertificate(false);
        if (cert?.fingerprint256 !== expectedFingerprint) {
          response.destroy();
          finish(new Error("TLS certificate fingerprint changed"));
          return;
        }
        if (response.statusCode >= 300 && response.statusCode < 400) {
          response.destroy();
          finish(new Error("unexpected redirect"));
          return;
        }
        if (response.statusCode < 200 || response.statusCode >= 300) {
          response.destroy();
          finish(new Error(`${base} answered ${response.statusCode}`));
          return;
        }
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("error", (error) => finish(error));
        response.on("aborted", () =>
          finish(new Error("connection closed before response completed")),
        );
        response.on("close", () => {
          if (!response.complete) {
            finish(new Error("connection closed before response completed"));
          }
        });
        response.on("end", () => {
          try {
            finish(null, JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (error) {
            finish(error);
          }
        });
      },
    );
    const timer = setTimeout(() => {
      const error = new DOMException("The operation was aborted due to timeout", "TimeoutError");
      request.destroy(error);
      finish(error);
    }, timeoutMs);
    request.on("error", (error) => finish(error));
    request.end();
  });
}

async function askTrustCertificate(parent, origin, fingerprint256) {
  if (process.argv.includes("--smoke-test") && isLoopbackHost(new URL(origin).hostname)) {
    return true;
  }
  const { dialog } = require("electron");
  const options = {
    type: "warning",
    title: "ax-devil",
    message: "Untrusted HTTPS certificate",
    detail:
      `${origin} presented a self-signed or untrusted certificate.\n\n` +
      `SHA-256 fingerprint:\n${fingerprint256}\n\n` +
      "Trust this certificate for this session?",
    buttons: ["Trust for this session", "Cancel"],
    defaultId: 1,
    cancelId: 1,
  };
  const { response } = await (parent && !parent.isDestroyed()
    ? dialog.showMessageBox(parent, options)
    : dialog.showMessageBox(options));
  return response === 0;
}

/**
 * Reports whether `certificateData` (PEM) matches the SHA-256 fingerprint previously approved by the user for the
 * exact origin of `url` in this session.
 */
function isTrustedCertificate(url, certificateData) {
  if (typeof certificateData !== "string" || !certificateData) return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const scheme = parsed.protocol === "wss:" ? "https:" : parsed.protocol;
  const origin = `${scheme}//${parsed.host}`;
  const expected = trustedCertificates.get(origin);
  if (!expected) return false;
  try {
    return pemFingerprint256(certificateData) === expected;
  } catch {
    return false;
  }
}

/**
 * Reports whether `certificateData` (PEM) matches a SHA-256 fingerprint previously approved by the user for
 * `hostname` in this session. Used by Electron's `setCertificateVerifyProc`, which covers `wss://` connections and
 * provides `hostname` without a port.
 */
function isTrustedHostCertificate(hostname, certificateData) {
  if (typeof hostname !== "string" || !hostname) return false;
  if (typeof certificateData !== "string" || !certificateData) return false;
  let fingerprint;
  try {
    fingerprint = pemFingerprint256(certificateData);
  } catch {
    return false;
  }
  const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  for (const [origin, expected] of trustedCertificates) {
    if (expected !== fingerprint) continue;
    try {
      const originHost = new URL(origin).hostname.replace(/^\[|\]$/g, "").toLowerCase();
      if (originHost === normalized) return true;
    } catch {
      continue;
    }
  }
  return false;
}

/**
 * Splits a server address or join link into `base` (where the server's routes live), `origin` (the only origin its
 * window trusts) and `url` (what to load). The password rides in the fragment, as a copied link carries it.
 */
function parseTarget(text, password) {
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`"${text}" is not a web address.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error(`"${text}" is not an http or https address.`);
  const base = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  const fragment = url.hash || (password ? `#password=${encodeURIComponent(password)}` : "");
  return { base, origin: url.origin, url: `${base}/${fragment}` };
}

// Why a connection fails, in the words of someone joining a share from the same network, by the code Node (fetch) or
// Chromium (a page) reports. The code stays in the reason for whoever has to look it up.
const REASONS = {
  ECONNREFUSED: "nothing is listening there; the host may have stopped sharing",
  ERR_CONNECTION_REFUSED: "nothing is listening there; the host may have stopped sharing",
  TimeoutError: "no answer; check the address and that both machines share a network",
  ETIMEDOUT: "no answer; check the address and that both machines share a network",
  ERR_CONNECTION_TIMED_OUT: "no answer; check the address and that both machines share a network",
  EHOSTUNREACH: "this network cannot reach the host",
  ENETUNREACH: "this network cannot reach the host",
  ERR_ADDRESS_UNREACHABLE: "this network cannot reach the host",
  ERR_INTERNET_DISCONNECTED: "this machine is offline",
  ENOTFOUND: "the host name is unknown",
  EAI_AGAIN: "the host name is unknown",
  ERR_NAME_NOT_RESOLVED: "the host name is unknown",
  ECONNRESET: "the host closed the connection",
  ERR_CONNECTION_RESET: "the host closed the connection",
};

/** Why a connection failed: `failure` is a thrown `fetch` error or a Chromium error name such as `ERR_CONNECTION_REFUSED`. */
function explainFailure(failure) {
  const detail = typeof failure === "string" ? failure.replace(/^net::/, "") : undefined;
  const code = detail ?? failure.cause?.code ?? failure.name;
  const reason = REASONS[code];
  if (reason) return `${reason} (${code})`;
  return detail ?? failure.cause?.code ?? failure.cause?.message ?? failure.message;
}

/** Rejects, saying why, unless `base` is an ax-devil server whose frontend needs the shell interface this app has. */
async function verifyServer(base, { parent, askTrust = askTrustCertificate } = {}) {
  let info;
  try {
    info = await fetchInfo(base, 5000);
  } catch (error) {
    if (base.startsWith("https://") && isUntrustedCertError(error)) {
      info = await verifyWithPinnedCertificate(base, parent, askTrust);
    } else {
      throw new Error(`Cannot reach ${base}: ${explainFailure(error)}`);
    }
  }
  if (info.app !== "ax-devil") throw new Error(`${base} is not an ax-devil server.`);
  if (info.shell !== shellApi)
    throw new Error(
      `The server at ${base} (ax-devil ${info.version ?? "unknown"}) needs desktop shell version ` +
        `${info.shell ?? "unknown"}; this app is version ${shellApi}.`,
    );
}

async function verifyWithPinnedCertificate(base, parent, askTrust) {
  const url = new URL(base);
  const { fingerprint256 } = await inspectTlsCertificate(url, 5000);
  if (trustedCertificates.get(url.origin) !== fingerprint256) {
    const trusted = await askTrust(parent, url.origin, fingerprint256);
    if (!trusted) {
      throw new Error(`Cannot reach ${base}: HTTPS certificate was not trusted`);
    }
    trustedCertificates.set(url.origin, fingerprint256);
  }
  try {
    return await fetchInfoPinned(base, fingerprint256, 5000);
  } catch (error) {
    throw new Error(`Cannot reach ${base}: ${explainFailure(error)}`);
  }
}

/** Asks what to do about a failure: `"retry"`, `"local"` (back to the local backend) or `"quit"`. */
async function askAfterFailure(parent, reason) {
  const { dialog } = require("electron");
  const options = {
    type: "error",
    title: "ax-devil",
    message: "Cannot open the server",
    detail: reason,
    buttons: ["Retry", "Return to local", "Quit"],
    defaultId: 0,
    cancelId: 1,
  };
  const { response } = await (parent && !parent.isDestroyed()
    ? dialog.showMessageBox(parent, options)
    : dialog.showMessageBox(options));
  return ["retry", "local", "quit"][response];
}

module.exports = {
  askAfterFailure,
  explainFailure,
  isTrustedCertificate,
  isTrustedHostCertificate,
  parseTarget,
  verifyServer,
};
