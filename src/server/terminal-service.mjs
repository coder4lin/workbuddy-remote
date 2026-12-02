import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_SESSIONS = 20;
const MAX_SESSIONS_PER_SCOPE = 10;
const MAX_REPLAY_BUFFER_BYTES = 256 * 1024;
const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 32;
const TITLE_POLL_INTERVAL_MS = 3000;
const EXITED_SESSION_TTL_MS = 30 * 60 * 1000;

function basenameOfCmdline(value) {
  const text = String(value || "").replace(/\0/g, " ").trim();
  if (!text) return "";
  const first = text.split(/\s+/)[0] || "";
  return path.basename(first);
}

function readProcessTitle(pid) {
  try {
    const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    const name = basenameOfCmdline(cmdline);
    return name || "terminal";
  } catch {
    return "";
  }
}

function normalizeDimension(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed) || parsed < 2 || parsed > 1000) return fallback;
  return parsed;
}

function normalizeScopeId(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return text ? text.slice(0, 128) : "default";
}

function resolveTerminalShell() {
  const shell = process.env.SHELL && process.env.SHELL.trim() ? process.env.SHELL.trim() : "bash";
  return { command: shell, args: ["-i"] };
}

function buildTerminalEnv() {
  const env = { ...process.env };
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  if (!env.LANG) env.LANG = "zh_CN.UTF-8";
  delete env.NODE_OPTIONS;
  return env;
}

function loadNodePty(asarPath, logger) {
  const candidates = [];
  if (asarPath) {
    const resourcesDir = path.dirname(asarPath);
    candidates.push(path.join(resourcesDir, "app.asar.unpacked", "node_modules", "node-pty"));
    candidates.push(path.join(resourcesDir, "node_modules", "node-pty"));
  }
  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(path.join(candidate, "package.json"))) continue;
      const require = createRequire(path.join(candidate, "package.json"));
      const pty = require("node-pty");
      logger.info("terminal.pty", "node-pty loaded", { source: candidate });
      return pty;
    } catch (error) {
      logger.warn("terminal.pty", "Failed to load node-pty candidate", {
        source: candidate,
        error: String(error?.message || error),
      });
    }
  }
  return null;
}

export function createTerminalService({ logger, asarPath } = {}) {
  const pty = loadNodePty(asarPath, logger);
  if (!pty) {
    logger.warn("terminal.disabled", "node-pty unavailable, local terminal support is disabled");
    return { available: false };
  }

  const sessions = new Map();
  const subscriptions = new Map();
  const exitedTimers = new Map();

  const summarize = (terminal) => ({ ...terminal.session });

  const publishTo = (subscriptionId, payload) => {
    const subscription = subscriptions.get(subscriptionId);
    if (!subscription) return;
    try {
      subscription.socket.send(JSON.stringify({ event: true, subscriptionId, ...payload }));
    } catch (error) {
      logger.warn("terminal.publish", "Failed to publish terminal event", {
        subscriptionId,
        error: String(error?.message || error),
      });
    }
  };

  const detachSubscription = (subscriptionId) => {
    const subscription = subscriptions.get(subscriptionId);
    if (!subscription) return;
    const terminal = sessions.get(subscription.sessionId);
    if (terminal) terminal.subscriptions.delete(subscriptionId);
    subscriptions.delete(subscriptionId);
  };

  const detachAllForSocket = (socket) => {
    for (const [subscriptionId, subscription] of [...subscriptions.entries()]) {
      if (subscription.socket === socket) detachSubscription(subscriptionId);
    }
  };

  const scheduleExitedCleanup = (sessionId) => {
    if (exitedTimers.has(sessionId)) return;
    exitedTimers.set(
      sessionId,
      setTimeout(() => {
        exitedTimers.delete(sessionId);
        sessions.delete(sessionId);
      }, EXITED_SESSION_TTL_MS),
    );
  };

  const startTitlePolling = (terminal) => {
    const timer = setInterval(() => {
      if (terminal.exited || terminal.customTitle) {
        clearInterval(timer);
        return;
      }
      const nextTitle = readProcessTitle(terminal.pid) || terminal.title;
      if (nextTitle && nextTitle !== terminal.session.title) {
        terminal.title = nextTitle;
        terminal.session = { ...terminal.session, title: nextTitle };
        for (const subscriptionId of terminal.subscriptions) {
          publishTo(subscriptionId, { type: "title_changed", title: nextTitle });
        }
      }
    }, TITLE_POLL_INTERVAL_MS);
    timer.unref?.();
    terminal.titleTimer = timer;
  };

  const createSession = async ({ cwd, cols, rows, scopeId } = {}) => {
    if (sessions.size >= MAX_SESSIONS) {
      throw new Error(`Terminal limit exceeded: at most ${MAX_SESSIONS} sessions total`);
    }
    const normalizedScope = normalizeScopeId(scopeId);
    const inScope = [...sessions.values()].filter(
      (terminal) => !terminal.exited && terminal.scopeId === normalizedScope,
    );
    if (inScope.length >= MAX_SESSIONS_PER_SCOPE) {
      throw new Error(`TERMINAL_LIMIT_EXCEEDED:${MAX_SESSIONS_PER_SCOPE}`);
    }

    const resolvedCols = normalizeDimension(cols, DEFAULT_COLS);
    const resolvedRows = normalizeDimension(rows, DEFAULT_ROWS);
    let resolvedCwd = typeof cwd === "string" && cwd.trim() ? cwd.trim() : os.homedir();
    try {
      if (!fs.statSync(resolvedCwd).isDirectory()) resolvedCwd = os.homedir();
    } catch {
      resolvedCwd = os.homedir();
    }

    const shell = resolveTerminalShell();
    const sessionId = randomUUID();
    const ptyProcess = pty.spawn(shell.command, shell.args, {
      name: "xterm-256color",
      cols: resolvedCols,
      rows: resolvedRows,
      cwd: resolvedCwd,
      env: buildTerminalEnv(),
    });

    const terminal = {
      id: sessionId,
      pid: ptyProcess.pid,
      pty: ptyProcess,
      scopeId: normalizedScope,
      cols: resolvedCols,
      rows: resolvedRows,
      title: path.basename(shell.command) || "terminal",
      customTitle: false,
      exited: false,
      subscriptions: new Set(),
      replay: [],
      replayBytes: 0,
      session: {
        id: sessionId,
        title: path.basename(shell.command) || "terminal",
        cwd: resolvedCwd,
        status: "running",
      },
    };
    sessions.set(sessionId, terminal);

    ptyProcess.onData((chunk) => {
      const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      terminal.replay.push(text);
      terminal.replayBytes += Buffer.byteLength(text, "utf8");
      while (terminal.replayBytes > MAX_REPLAY_BUFFER_BYTES && terminal.replay.length > 1) {
        const dropped = terminal.replay.shift();
        terminal.replayBytes -= Buffer.byteLength(dropped, "utf8");
      }
      const encoded = Buffer.from(text, "utf8").toString("base64");
      for (const subscriptionId of terminal.subscriptions) {
        publishTo(subscriptionId, { type: "data", data: encoded });
      }
    });

    ptyProcess.onExit(({ exitCode }) => {
      terminal.exited = true;
      terminal.session = { ...terminal.session, status: "exited", exitCode };
      if (terminal.titleTimer) {
        clearInterval(terminal.titleTimer);
        terminal.titleTimer = undefined;
      }
      for (const subscriptionId of [...terminal.subscriptions]) {
        terminal.subscriptions.delete(subscriptionId);
        subscriptions.delete(subscriptionId);
        publishTo(subscriptionId, { type: "closed" });
      }
      scheduleExitedCleanup(sessionId);
    });

    startTitlePolling(terminal);
    logger.info("terminal.created", "Terminal session created", {
      sessionId,
      pid: terminal.pid,
      cwd: resolvedCwd,
      scopeId: normalizedScope,
    });
    return summarize(terminal);
  };

  const listSessions = ({ scopeId } = {}) => {
    const normalizedScope = normalizeScopeId(scopeId);
    return [...sessions.values()]
      .filter((terminal) => terminal.scopeId === normalizedScope)
      .map(summarize);
  };

  const closeSession = async (sessionId) => {
    const terminal = sessions.get(sessionId);
    if (!terminal || terminal.exited) return { ok: true };
    try {
      terminal.pty.kill();
    } catch (error) {
      logger.warn("terminal.close", "Failed to kill terminal process", {
        sessionId,
        error: String(error?.message || error),
      });
    }
    return { ok: true };
  };

  const renameSession = async (sessionId, title) => {
    const terminal = sessions.get(sessionId);
    if (!terminal) throw new Error("Terminal session not found");
    const nextTitle = String(title || "").trim().slice(0, 120) || terminal.title;
    terminal.customTitle = true;
    terminal.title = nextTitle;
    terminal.session = { ...terminal.session, title: nextTitle };
    for (const subscriptionId of terminal.subscriptions) {
      publishTo(subscriptionId, { type: "title_changed", title: nextTitle });
    }
    return summarize(terminal);
  };

  const resizeSession = async (sessionId, cols, rows) => {
    const terminal = sessions.get(sessionId);
    if (!terminal || terminal.exited) return { resized: false };
    const nextCols = normalizeDimension(cols, terminal.cols);
    const nextRows = normalizeDimension(rows, terminal.rows);
    try {
      terminal.pty.resize(nextCols, nextRows);
      terminal.cols = nextCols;
      terminal.rows = nextRows;
      return { resized: true };
    } catch (error) {
      logger.warn("terminal.resize", "Failed to resize terminal", {
        sessionId,
        error: String(error?.message || error),
      });
      return { resized: false };
    }
  };

  const attachSession = (sessionId, socket) => {
    const terminal = sessions.get(sessionId);
    if (!terminal) throw new Error("Terminal session not found");
    if (terminal.exited) throw new Error("Terminal session has exited");
    const subscriptionId = randomUUID();
    subscriptions.set(subscriptionId, { sessionId, socket });
    terminal.subscriptions.add(subscriptionId);
    const initialReplay = [
      {
        cols: terminal.cols,
        rows: terminal.rows,
        // 与桌面端一致：回放数据也是 base64 编码（视图用 atob 解码）
        data: Buffer.from(terminal.replay.join(""), "utf8").toString("base64"),
      },
    ];
    return { subscriptionId, initialReplay };
  };

  const detachSession = (subscriptionId) => {
    detachSubscription(subscriptionId);
  };

  const inputToSubscription = async (subscriptionId, data) => {
    const subscription = subscriptions.get(subscriptionId);
    if (!subscription) throw new Error("Terminal subscription is not attached");
    const terminal = sessions.get(subscription.sessionId);
    if (!terminal || terminal.exited) throw new Error("Terminal session has exited");
    terminal.pty.write(String(data ?? ""));
  };

  const isAvailable = () => true;

  return {
    available: true,
    createSession,
    listSessions,
    closeSession,
    renameSession,
    resizeSession,
    attachSession,
    detachSession,
    inputToSubscription,
    detachAllForSocket,
    isAvailable,
  };
}
