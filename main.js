"use strict";

const {
  Plugin, Notice, Modal, Menu, PluginSettingTab, Setting, Platform, TextFileView,
  ToggleComponent, TextComponent, DropdownComponent,
  FileSystemAdapter, TFile, Keymap, normalizePath, debounce, setTooltip, setIcon, addIcon,
} = require("obsidian");
const { execFile, spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const DEFAULTS = {
  ssPath: "",
  ssHome: "",
  terminal: "",
  menuClaude: true,
  menuCodex: true,
  autoSync: true,
  syncToasts: true,
  broadcastToasts: true,
  broadcastMinSev: "medium",
  broadcastSeen: -1,
  tourDone: false,
};

const CUSTOM_KEY = "shadowsync-custom-terminal-command";

const ACTIONS = {
  folder: { title: "Folder", icon: "folder-open" },
  shell: { title: "Terminal", icon: "terminal" },
  terminal: { title: "Hooked terminal", icon: "radio", ss: "terminal" },
  claude: { title: "Claude Code", icon: "bot", ss: "claude", toggle: "menuClaude" },
  codex: { title: "Codex", icon: "terminal-square", ss: "codex", toggle: "menuCodex" },
};

const HOOK_AGENTS = {
  claude: { hint: ["In Claude, accept ", "Trust this folder", "."] },
  codex: { hint: ["In Codex, choose ", "Trust all and continue", "."] },
};
const HOOKS_POLL_MS = 1500;
const HOOKS_WAIT_MS = 5 * 60 * 1000;
const HOOKS_DONE_MS = 1500;

const MAX_OUTPUT_CHARS = 2 * 1024 * 1024;

const STATE_DIR = ".shadowsync";
const STATUS_FILE = "status.json";
const STATUS_STALE_MS = 30000;
const STARTING_MS = 20000;
const LOG_TAIL_LINES = 200;

const clampInt = (v) => (typeof v === "number" && isFinite(v) ? Math.max(0, Math.min(1e9, Math.floor(v))) : 0);
const shortText = (v) => str(v).slice(0, 500);

function syncStatus(text) {
  let o;
  try {
    o = JSON.parse(text);
  } catch {
    return null;
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const state = ["syncing", "idle", "offline", "error", "stopped"].includes(o.state) ? o.state : "";
  if (!state) return null;
  const total = clampInt(o.total);
  return {
    state,
    phase: o.phase === "download" || o.phase === "upload" ? o.phase : "",
    total,
    done: Math.min(clampInt(o.done), total),
    live: o.live === true,
    lastOK: Date.parse(str(o.last_ok)) || 0,
    updated: Date.parse(str(o.updated)) || 0,
    error: shortText(o.error),
    seq: clampInt(o.seq),
    inbox: isId(o.inbox) ? o.inbox : 0,
    held: o.held && typeof o.held === "object" && !Array.isArray(o.held) && clampInt(o.held.deletes) > 0
      ? { deletes: clampInt(o.held.deletes), tracked: clampInt(o.held.tracked), folder: shortText(o.held.folder).slice(0, 200) }
      : null,
    last: o.last && typeof o.last === "object" && !Array.isArray(o.last)
      ? Object.fromEntries(["pulled", "pushed", "deleted", "merged", "conflicts", "reverted", "skipped"].map((k) => [k, clampInt(o.last[k])]))
      : null,
    ssVersion: semver(o.ss_version),
    serverVersion: semver(o.server_version),
    update: o.update && typeof o.update === "object" && !Array.isArray(o.update)
      ? { ss: semver(o.update.ss), plugin: semver(o.update.plugin), required: o.update.required === true }
      : null,
  };
}

function semver(v) {
  const s = str(v).replace(/^v/, "");
  return /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(s) && s.length <= 40 ? s : "";
}

function versionLess(a, b) {
  const p = (v) => { const m = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(v || ""); return m ? [+m[1], +m[2], +m[3], m[4] || ""] : null; };
  const x = p(a), y = p(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i];
  if (x[3] === y[3] || !x[3]) return false;
  return !y[3] || x[3] < y[3];
}

const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

const INBOX_ITEMS = "inbox.jsonl";
const INBOX_META = "inbox.json";
const INBOX_CUR_DIR = "inbox.cur";
const INBOX_CURSOR = "plugin";
const INBOX_READ = "inbox.read";
const SYNC_ICONS = {
  "shadowsync-synced": '<circle cx="12" cy="12" r="9"/><path d="m8.5 12.2 2.4 2.4 4.6-4.8"/>',
  "shadowsync-syncing": '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  "shadowsync-sync-off": '<path d="M21 8 18.74 5.74A9.75 9.75 0 0 0 12 3c-1 0-1.97.16-2.87.47"/><path d="M8 16H3v5"/><path d="M3 12c0-2.49 1-4.74 2.64-6.36"/><path d="m3 16 2.26 2.26A9.75 9.75 0 0 0 12 21c2.49 0 4.74-1 6.36-2.64"/><path d="M21 12c0 1-.16 1.97-.47 2.87"/><path d="M21 3v5h-5"/><path d="M22 22 2 2"/>',
};

function registerSyncIcons() {
  for (const [id, body] of Object.entries(SYNC_ICONS)) {
    addIcon(id, '<g transform="scale(4.1667)" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + body + "</g>");
  }
}

function syncIcon(view) {
  if (view.update) return ["download", "mod-warning"];
  switch (view.tone) {
    case "ok": return ["shadowsync-synced", "mod-success"];
    case "busy": return ["shadowsync-syncing", "mod-working is-spinning"];
    case "warn": return ["shadowsync-syncing", "mod-warning is-retrying"];
    case "bad": return ["shadowsync-syncing", "mod-error is-retrying"];
    default: return view.click ? ["shadowsync-sync-off", ""] : ["shadowsync-syncing", "mod-working is-spinning"];
  }
}
const INBOX_MAX_BYTES = 8 << 20;
const BC_KINDS = ["finding", "data", "note"];
const BC_SEVS = ["info", "low", "medium", "high", "critical"];
const BC_TITLE_MAX = 120;
const BC_BODY_MAX = 1000;
const BC_PATH_MAX = 300;
const BC_DAYS = 30;
const BC_TOASTS_MAX = 3;
const BC_KIND_LABEL = { finding: "Finding", data: "Data", note: "Note" };
const BC_KIND_ICON = { finding: "bug", data: "database", note: "sticky-note" };

function isId(v) {
  return Number.isSafeInteger(v) && v > 0;
}
const sevRank = (s) => Math.max(0, BC_SEVS.indexOf(s));

const UNSAFE_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
function cleanText(v, max, multiline) {
  let s = str(v).replace(/\t/g, " ").replace(UNSAFE_CHARS, "");
  if (!multiline) s = s.replace(/\n+/g, " ");
  s = s.trim();
  const cps = Array.from(s);
  return cps.length > max ? cps.slice(0, max - 1).join("") + "…" : s;
}

function inboxItem(line) {
  let o;
  try {
    o = JSON.parse(line);
  } catch {
    return null;
  }
  if (!o || typeof o !== "object" || Array.isArray(o) || !isId(o.id)) return null;
  if (!BC_KINDS.includes(o.kind) || !BC_SEVS.includes(o.sev)) return null;
  const agent = str(o.agent);
  if (agent && !/^[a-z][a-z0-9-]{0,19}$/.test(agent)) return null;
  const title = cleanText(o.title, BC_TITLE_MAX, false);
  if (!title) return null;
  return {
    id: o.id,
    ts: Date.parse(str(o.ts)) || 0,
    op: cleanText(o.op, 64, false) || "unknown",
    device: cleanText(o.device, 100, false),
    agent,
    kind: o.kind,
    sev: o.sev,
    title,
    body: cleanText(o.body, BC_BODY_MAX, true),
    path: cleanText(o.path, BC_PATH_MAX, false),
  };
}

function parseInbox(text) {
  const byId = new Map();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const it = inboxItem(line);
    if (it) byId.set(it.id, it);
  }
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

function inboxMeta(text) {
  let o;
  try {
    o = JSON.parse(text);
  } catch {
    return null;
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  return { latest: isId(o.latest) ? o.latest : 0, fetched: Date.parse(str(o.fetched)) || 0, supported: o.supported !== false };
}

async function readSmall(p, max) {
  try {
    const st = await fs.promises.stat(p);
    if (!st.isFile() || st.size > max) return null;
    return await fs.promises.readFile(p, "utf8");
  } catch {
    return null;
  }
}

async function readTail(p, max) {
  let st;
  try {
    st = await fs.promises.stat(p);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  if (st.size <= max) return fs.promises.readFile(p, "utf8").catch(() => null);
  let fh;
  try {
    fh = await fs.promises.open(p, "r");
    const buf = Buffer.alloc(max);
    const { bytesRead } = await fh.read(buf, 0, max, st.size - max);
    const t = buf.toString("utf8", 0, bytesRead);
    return t.slice(t.indexOf("\n") + 1);
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

async function writeAtomic(dir, name, text) {
  const tmp = path.join(dir, ".tmp-" + name + "-" + process.pid + "-" + Math.random().toString(36).slice(2));
  try {
    await fs.promises.writeFile(tmp, text, { mode: 0o600, flag: "wx" });
    await fs.promises.rename(tmp, path.join(dir, name));
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

function watchState(modal, prefix) {
  const again = debounce(() => modal.load(), 300, true);
  try {
    const w = fs.watch(path.join(modal.plugin.vaultPath(), STATE_DIR), (_e, name) => { if (!name || String(name).startsWith(prefix)) again(); });
    w.on("error", () => w.close());
    modal.cleanup = () => w.close();
  } catch {
    const t = window.setInterval(() => modal.load(), 2000);
    modal.cleanup = () => window.clearInterval(t);
  }
}

function bcWho(it, me) {
  if (me && it.op === me) return it.agent ? "Your " + it.agent : "You";
  return it.op + (it.agent ? "'s " + it.agent : "");
}

function bcWhen(ms) {
  if (!ms) return "";
  const d = new Date(ms), now = new Date();
  if (d.toDateString() === now.toDateString()) return clock(ms);
  return d.toLocaleDateString([], { month: "short", day: "numeric" }) + ", " + clock(ms);
}

function bcToastKind(it) {
  if (it.sev === "critical") return "bad";
  if (it.sev === "high") return "warn";
  return "info";
}

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

const LIKELY_SECRET = /-----BEGIN|AKIA[0-9A-Z]{16}|[a-f0-9]{32}:[a-f0-9]{32}|passw(or)?d\s*[:=]/i;

const clip = (s, n) => (Array.from(s).length > n ? Array.from(s).slice(0, n - 1).join("").trimEnd() + "…" : s);

function shq(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function defaultTerminal() {
  return Platform.isMacOS ? "Terminal" : "auto";
}

function isInside(p, dir) {
  const rel = path.relative(dir, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

const LOG_VIEW = "shadowsync-command-log";
const OUT_VIEW = "shadowsync-output";
const MAX_ROWS = 1000;
const MAX_FIELD_CHARS = 64 * 1024;

class ReadOnlyView extends TextFileView {
  getViewData() { return this.data || ""; }
  clear() { this.data = ""; this.contentEl.empty(); }
  async save() {}
}

const str = (v) => (typeof v === "string" ? v : "");
const num = (v) => (typeof v === "number" && isFinite(v) ? v : null);

function record(line) {
  let o;
  try {
    o = JSON.parse(line);
  } catch {
    return { cmd: line, bad: true };
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) return { cmd: line, bad: true };
  return {
    ts: str(o.ts), operator: str(o.operator), device: str(o.device), agent: str(o.agent),
    tool: str(o.tool), cmd: str(o.cmd).slice(0, MAX_FIELD_CHARS), cwd: str(o.cwd), exit: num(o.exit), ms: num(o.ms),
    out: str(o.out).slice(0, MAX_FIELD_CHARS), out_file: str(o.out_file), truncated: o.truncated === true,
  };
}

class CommandLogView extends ReadOnlyView {
  getViewType() { return LOG_VIEW; }
  getIcon() { return "terminal"; }
  getDisplayText() { return this.file ? "Commands · " + this.file.basename : "Command log"; }
  setViewData(data) {
    this.data = data;
    const el = this.contentEl;
    el.empty();
    el.addClass("shadowsync-log");
    const recs = [];
    const tail = data.length > MAX_OUTPUT_CHARS ? data.slice(data.indexOf("\n", data.length - MAX_OUTPUT_CHARS) + 1) : data;
    for (const line of tail.split("\n")) {
      if (line.trim()) recs.push(record(line));
    }
    recs.reverse();
    const head = el.createDiv({ cls: "shadowsync-log-head" });
    head.createEl("strong", { text: recs.length + " command" + (recs.length === 1 ? "" : "s") });
    const first = recs.find((r) => r.operator);
    if (first) head.createSpan({ text: " · " + first.operator + (first.device ? " on " + first.device : ""), cls: "shadowsync-dim" });
    head.createSpan({ text: " · recorded terminal log, read-only", cls: "shadowsync-dim" });
    const table = el.createEl("table");
    const hr = table.createEl("thead").createEl("tr");
    for (const h of ["Time", "Who", "Tool", "Command", "Exit", "Output"]) hr.createEl("th", { text: h, attr: { scope: "col" } });
    const tbody = table.createEl("tbody");
    for (const r of recs.slice(0, MAX_ROWS)) {
      const tr = tbody.createEl("tr");
      const ts = r.ts ? new Date(r.ts) : null;
      tr.createEl("td", { text: ts && !isNaN(ts.getTime()) ? ts.toLocaleString() : "", cls: "shadowsync-nowrap" });
      tr.createEl("td", { text: r.bad ? "unreadable line" : r.agent, cls: "shadowsync-dim" });
      tr.createEl("td", { text: r.tool || "" });
      const cmd = tr.createEl("td");
      cmd.createEl("code", { text: r.cmd || "" });
      if (r.cwd && r.cwd !== ".") cmd.createDiv({ text: "in " + r.cwd, cls: "shadowsync-dim" });
      const exit = tr.createEl("td", { cls: "shadowsync-nowrap" });
      if (r.exit !== null && r.exit !== undefined) {
        exit.setText(r.exit === 0 ? "✓ 0" : "✗ " + r.exit);
        exit.addClass(r.exit === 0 ? "shadowsync-ok" : "shadowsync-fail");
        exit.setAttr("aria-label", "exit code " + r.exit);
      }
      if (r.ms) exit.createDiv({ text: r.ms >= 1000 ? (r.ms / 1000).toFixed(1) + " s" : r.ms + " ms", cls: "shadowsync-dim" });
      const out = tr.createEl("td");
      if (r.out_file) {
        const a = out.createEl("a", { text: r.out_file.split("/").pop(), href: "#" });
        a.addEventListener("click", (e) => {
          e.preventDefault();
          this.openOutput(r.out_file, Keymap.isModEvent(e));
        });
        if (r.truncated) out.createDiv({ text: "Truncated", cls: "shadowsync-dim" });
      } else if (r.out) {
        const d = out.createEl("details");
        d.createEl("summary", { text: r.out.split("\n")[0].slice(0, 60) || "Output" });
        d.createEl("pre", { text: r.out });
      }
    }
    if (recs.length > MAX_ROWS) el.createDiv({ text: "Showing the newest " + MAX_ROWS + ".", cls: "shadowsync-dim" });
  }

  openOutput(p, newTab) {
    const f = this.app.vault.getAbstractFileByPath(normalizePath(p));
    if (!(f instanceof TFile)) {
      toast({ kind: "warn", title: "File not found", desc: p + " isn't in this vault (yet)." });
      return;
    }
    this.app.workspace.getLeaf(newTab ? "tab" : false).openFile(f);
  }
}

class OutputView extends ReadOnlyView {
  getViewType() { return OUT_VIEW; }
  getIcon() { return "file-terminal"; }
  getDisplayText() { return this.file ? this.file.basename : "Output"; }
  setViewData(data) {
    this.data = data;
    this.contentEl.empty();
    const big = data.length > MAX_OUTPUT_CHARS;
    this.contentEl.createEl("pre", { text: big ? data.slice(0, MAX_OUTPUT_CHARS) : data, cls: "shadowsync-output" });
    if (big) this.contentEl.createDiv({ text: "Showing the first 2 MiB.", cls: "shadowsync-dim shadowsync-output" });
  }
}

const TOAST_ICONS = { ok: "check-circle-2", sync: "refresh-cw", warn: "alert-triangle", bad: "x-circle", info: "info" };

function toastBody(o, close) {
  const frag = document.createDocumentFragment();
  const root = frag.createDiv({ cls: "ssu-toast ssu-toast-" + (o.kind || "info"), attr: { role: o.kind === "bad" ? "alert" : "status" } });
  setIcon(root.createDiv({ cls: "ssu-toast-icon" }), o.icon || TOAST_ICONS[o.kind] || TOAST_ICONS.info);
  const main = root.createDiv({ cls: "ssu-toast-main" });
  const top = main.createDiv({ cls: "ssu-toast-top" });
  top.createDiv({ cls: "ssu-toast-title", text: o.title });
  if (o.progress !== undefined && o.progress !== null) top.createDiv({ cls: "ssu-toast-pct", text: Math.round(o.progress * 100) + "%" });
  const x = top.createEl("button", { cls: "ssu-toast-close", attr: { type: "button", "aria-label": "Dismiss" } });
  setIcon(x, "x");
  x.addEventListener("click", (e) => { e.stopPropagation(); close(); });
  if (o.desc) main.createDiv({ cls: "ssu-toast-desc", text: o.desc });
  if (o.progress !== undefined && o.progress !== null) {
    const bar = main.createDiv({ cls: "ssu-toast-bar" });
    bar.createDiv({ cls: "ssu-toast-fill" }).style.width = Math.round(Math.max(0, Math.min(1, o.progress)) * 100) + "%";
  }
  if (o.timeout === 0) root.addEventListener("click", (e) => e.stopPropagation());
  if (o.actions && o.actions.length) {
    const acts = main.createDiv({ cls: "ssu-toast-actions" });
    o.actions.forEach((a, i) => {
      const l = acts.createEl("a", { text: a.label, href: "#", cls: i === 0 ? "is-primary" : "" });
      l.addEventListener("click", (e) => { e.preventDefault(); close(); a.run(); });
    });
  }
  return frag;
}

function toast(o) {
  let notice;
  const close = () => notice && notice.hide();
  notice = new Notice(toastBody(o, close), o.timeout === undefined ? (o.kind === "bad" ? 10000 : 5000) : o.timeout);
  const el = notice.noticeEl;
  const box = el && (el.closest(".notice") || el);
  if (box) box.addClass("shadowsync-ui", "shadowsync-toast");
  return {
    update(n) {
      o = Object.assign({}, o, n);
      if (notice.setMessage) notice.setMessage(toastBody(o, close));
    },
    hide: close,
    shown: () => !!(el && el.isConnected),
  };
}

const fail = (title, err) => toast({ kind: "bad", title, desc: err ? (err.message || String(err)).replace(/^ss: /, "") : "" });

const BRIDGE_MAX = 64 * 1024;
const BRIDGE_STALE_MS = 60000;
const BRIDGE_REQ = /^req-([A-Za-z0-9_-]{1,64})\.json$/;
const BRIDGE_DIRS = new Set([".claude", ".codex", ".agents", ".gemini", ".cursor", ".vscode", ".idea", ".windsurf", ".roo", ".continue", ".clinerules", ".shadowsync", ".obsidian", ".trash", ".git", ".hg", ".svn", "not-synced", "target-files"]);
const BRIDGE_FILES = new Set(["claude.md", "claude.local.md", "agents.md", "agents.override.md", ".mcp.json", "gemini.md", ".cursorrules", "copilot-instructions.md", ".gitmodules", ".windsurfrules"]);
const IGNORABLE = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u3164\ufeff\uffa0\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufe00-\ufe0f\ufff0-\ufff8\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}]/u;

function foldPath(p) {
  let f = p;
  for (let i = 0; i < 8; i++) {
    const next = [...f.normalize("NFC")].filter((c) => !IGNORABLE.test(c)).join("").toUpperCase().toLowerCase().normalize("NFC");
    if (next === f) break;
    f = next;
  }
  return f;
}

function bridgePath(p) {
  if (typeof p !== "string" || !p || p.length > 1024 || p.startsWith("/") || /[\p{Cc}\p{Cf}\p{Co}\u2028\u2029\ufffd\\`:<>"|?*]/u.test(p) || IGNORABLE.test(p)) return null;
  const segs = foldPath(p).split("/");
  if (segs.some((s) => s === "" || s === "." || s === ".." || s.replace(/[. ]+$/, "") !== s || /^(?=[^.]{1,8}(\.|$))[^.]*~\d+(\.[^.]{0,3})?$/.test(s) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/.test(s))) return null;
  return segs.some((s) => BRIDGE_DIRS.has(s)) || BRIDGE_FILES.has(segs[segs.length - 1]) ? null : p;
}

function othersFolder(p, me) {
  const s = foldPath(p).split("/");
  return s[0] === "operators" && (s.length < 3 || !me || s[1] !== foldPath(me));
}

async function bridgeRun(app, req, me) {
  const a = req.args && typeof req.args === "object" ? req.args : {};
  const target = (p, must) => {
    const q = bridgePath(p);
    if (!q) throw new Error("path not allowed: " + str(p).slice(0, 200));
    const f = app.vault.getAbstractFileByPath(q);
    if (must && !f) throw new Error("no such file: " + q);
    return [q, f];
  };
  switch (req.op) {
    case "move": {
      const [from, f] = target(a.from, true);
      if (f.children) throw new Error("only files can be moved: " + from);
      const [to, taken] = target(a.to, false);
      if (taken) throw new Error("already exists: " + to);
      for (const q of [from, to]) if (othersFolder(q, me)) throw new Error("not yours to move: " + q + " is in another operator's folder");
      const links = (app.metadataCache && app.metadataCache.resolvedLinks) || {};
      const linker = Object.keys(links).find((q) => q !== from && links[q] && links[q][from] && (othersFolder(q, me) || !bridgePath(q)));
      if (linker) throw new Error("can't move " + from + ": " + linker + " links to it, and Obsidian would rewrite that note, which isn't yours to change");
      const dir = to.includes("/") ? to.slice(0, to.lastIndexOf("/")) : "";
      if (dir && !app.vault.getAbstractFileByPath(dir)) await app.vault.createFolder(dir);
      await app.fileManager.renameFile(f, to);
      return { from, to };
    }
    case "open": {
      const [p, f] = target(a.path, true);
      if (f.children) throw new Error("only files can be opened: " + p);
      await app.workspace.getLeaf(a.new_tab ? "tab" : false).openFile(f);
      return { path: p };
    }
    case "active": {
      const f = app.workspace.getActiveFile();
      return f ? { path: f.path } : null;
    }
    case "commands":
      return app.commands.listCommands().map((c) => ({ id: c.id, name: c.name }));
    case "exec": {
      const id = str(a.id);
      if (!id || !app.commands.findCommand(id)) throw new Error("unknown command: " + id.slice(0, 200));
      return { id, executed: !!app.commands.executeCommandById(id) };
    }
    default:
      throw new Error("unknown op: " + str(req.op).slice(0, 50));
  }
}

class Bridge {
  constructor(app, dir, me) {
    this.app = app;
    this.dir = dir;
    this.me = me;
    this.busy = false;
    this.again = false;
  }

  async start(pollMs = 1000) {
    await fs.promises.mkdir(this.dir, { recursive: true, mode: 0o700 });
    await this.sweep();
    const kick = () => this.drain();
    let w = null;
    try {
      w = fs.watch(this.dir, kick);
      w.on("error", () => w.close());
    } catch {}
    const t = setInterval(kick, pollMs);
    kick();
    return () => { clearInterval(t); if (w) w.close(); };
  }

  async sweep() {
    const now = Date.now();
    for (const n of await fs.promises.readdir(this.dir).catch(() => [])) {
      if (!/^(req|res)-|^\.tmp-/.test(n)) continue;
      const p = path.join(this.dir, n);
      const st = await fs.promises.stat(p).catch(() => null);
      if (st && now - st.mtimeMs > BRIDGE_STALE_MS) await fs.promises.rm(p, { force: true }).catch(() => {});
    }
  }

  async drain() {
    if (this.busy) { this.again = true; return; }
    this.busy = true;
    try {
      do {
        this.again = false;
        const reqs = [];
        for (const n of await fs.promises.readdir(this.dir).catch(() => [])) {
          const m = BRIDGE_REQ.exec(n);
          const st = m && (await fs.promises.stat(path.join(this.dir, n)).catch(() => null));
          if (st && st.isFile()) reqs.push({ n, id: m[1], at: st.mtimeMs, size: st.size });
        }
        reqs.sort((x, y) => x.at - y.at || (x.n < y.n ? -1 : 1));
        for (const r of reqs) await this.handle(r);
      } while (this.again);
    } finally {
      this.busy = false;
    }
  }

  async handle({ n, id, size }) {
    const p = path.join(this.dir, n);
    let res;
    try {
      if (size > BRIDGE_MAX) throw new Error("request too large");
      let req;
      try { req = JSON.parse(await fs.promises.readFile(p, "utf8")); } catch { throw new Error("malformed request"); }
      if (!req || typeof req !== "object" || req.id !== id) throw new Error("malformed request");
      res = { id, ok: true, result: await bridgeRun(this.app, req, await this.me()) };
    } catch (e) {
      res = { id, ok: false, error: String((e && e.message) || e).slice(0, 500) };
    }
    await fs.promises.rm(p, { force: true }).catch(() => {});
    await writeAtomic(this.dir, "res-" + id + ".json", JSON.stringify(res === undefined ? null : res)).catch((e) => console.warn("ShadowSync: bridge reply failed", e));
  }
}

const TOUR_NEVER = "shadowsync-tour-never";
const navItem = (p) => document.querySelector('.nav-folder-title[data-path="' + p + '"], .nav-file-title[data-path="' + p + '"]');
const settingsDoc = (p) => {
  const t = p.settingTab && p.settingTab.containerEl, s = p.app.setting, r = t && t.isConnected ? t : s && (s.containerEl || s.modalEl);
  return (r && r.ownerDocument) || document;
};
const setEl = (within, sel, text) => [...within.querySelectorAll(".shadowsync-settings " + sel)].find((e) => e.textContent.trim() === text);
const setSection = (p, t) => { const h = setEl(settingsDoc(p), ".sss-section-title", t); return h && h.closest(".sss-section"); };
const claudeCard = (p) => { const a = setSection(p, "Agent configuration"); return a && a.querySelector(".sss-card"); };
const TOUR_STEPS = [
  { target: (p) => [p.ribbonEl], menu: (p) => p.ribbonItems(), title: "The ShadowSync menu",
    text: "The radar icon opens this menu: the vault folder, a plain terminal, the recorded terminal (your commands and their output are saved to the vault), Claude Code or Codex. Each starts in this vault with ShadowSync's tools and hooks." },
  { target: (p) => [p.syncEl && p.syncEl.root], menu: (p) => p.syncItems(), at: "above", title: "Sync status",
    text: "Bottom right: Up to date, Syncing, Offline or Update needed. Click it for this menu: sync now, the engagement's status and sync activity." },
  { target: () => ["context", "engagement", "facts", "operators"].map(navItem), title: "The vault's folders",
    text: "engagement holds the scope and rules, context the client's information, facts what's confirmed, and operators each person's working notes. Everyone shares facts; your folder under operators is yours and your agents'." },
  { target: () => [navItem("engagement/scope.md"), navItem("engagement")].filter((e) => shownRect(e)).slice(0, 1), title: "Scope comes first",
    text: "engagement/scope.md lists what's in and out of scope. Nothing active happens until it's set: no scans or requests to a target, and agents ask you first." },
  { target: (p) => [p.syncEl && p.syncEl.root], menu: (p) => p.syncItems(), hl: "Team broadcasts", at: "above", title: "Team broadcasts",
    text: "Findings, data and notes from teammates and their agents pop up as notifications, and the status bar shows an unread count. Team broadcasts lists the last 30 days; Broadcast to team… sends one." },
  { target: () => [], menu: (p) => p.commandItems(), title: "Everything is a command",
    text: (Platform.isMacOS ? "Press ⌘P" : "Press Ctrl+P") + " and type ShadowSync to run any of these from the keyboard. Settings → Hotkeys gives them shortcuts." },
  { settings: true, target: (p) => [setSection(p, "Sync")], title: "Settings: sync",
    text: "Automatic sync, sync and broadcast notifications, and the minimum severity that pops up. Every ShadowSync setting stays on this machine and is never synced, so no teammate can change how your agents start." },
  { settings: true, target: (p) => [claudeCard(p)], title: "Agent configuration",
    text: "A card each for Claude Code and Codex, plus the hooked terminal's shell. Hide an agent from the ribbon menu, or point to another executable." },
  { settings: true, target: (p) => {
      const c = claudeCard(p);
      const els = c ? [setEl(c, ".sss-row-name", "Default arguments"), c.querySelector(".sss-env"), c.querySelector(".sss-preview")].map((e) => e && (e.closest(".sss-row") || e)) : [];
      return els.some((e) => shownRect(e, true)) ? els : [c];
    }, title: "Flags and environment",
    text: "Default arguments go first on every start, for example --model opus or --permission-mode plan. Environment variables such as HTTPS_PROXY are stored on this machine and their values never shown. The preview is the exact command; flags you type after ss claude in a terminal still win, and ss claude --dry-run prints the whole command." },
  { settings: true, target: (p) => [setSection(p, "Workspace")], title: "Workspace",
    text: "Where ss open puts new engagements, and which terminal app opens: Terminal, iTerm2 or a command of your own. That's the tour: replay it any time with ShadowSync: Show the tour." },
];

function tourNever() {
  try { return window.localStorage.getItem(TOUR_NEVER) === "1"; } catch { return false; }
}

function shownRect(el, anywhere) {
  if (!el || !el.isConnected) return null;
  const d = el.ownerDocument, w = d.defaultView || window;
  for (let a = el.parentElement; a && a !== d.body; a = a.parentElement) {
    const ar = a.getBoundingClientRect();
    if (!ar.width || !ar.height) return null;
  }
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && (anywhere || (r.right > 0 && r.bottom > 0 && r.left < w.innerWidth && r.top < w.innerHeight)) ? r : null;
}

function unionRect(rs) {
  rs = rs.filter(Boolean);
  return rs.length ? { left: Math.min(...rs.map((x) => x.left)), top: Math.min(...rs.map((x) => x.top)), right: Math.max(...rs.map((x) => x.right)), bottom: Math.max(...rs.map((x) => x.bottom)) } : null;
}

function showMenu(items, evt) {
  const menu = new Menu();
  for (const it of items) if (it) menu.addItem((i) => i.setTitle(it.title).setIcon(it.icon).onClick(it.run)); else menu.addSeparator();
  menu.showAtMouseEvent(evt);
}

function menuPreview(items, hl) {
  const m = document.body.createDiv({ cls: "menu ssu-tour-menu", attr: { "aria-hidden": "true" } });
  for (const it of items) {
    if (!it) { m.createDiv({ cls: "menu-separator" }); continue; }
    const row = m.createDiv({ cls: "menu-item" + (hl && it.title.startsWith(hl) ? " selected" : "") });
    if (it.icon) setIcon(row.createDiv({ cls: "menu-item-icon" }), it.icon);
    row.createDiv({ cls: "menu-item-title", text: it.title });
  }
  return m;
}

class Tour {
  constructor(plugin) {
    this.plugin = plugin;
    this.i = 0;
    this.els = [];
    this.place = () => this.position();
    this.doc = document;
  }
  move(doc) {
    if (doc === this.doc) return;
    const old = this.doc.defaultView;
    if (old) { old.removeEventListener("resize", this.place); old.removeEventListener("scroll", this.place, true); }
    this.doc = doc;
    doc.body.append(this.spot, this.pop);
    doc.defaultView.addEventListener("resize", this.place);
    doc.defaultView.addEventListener("scroll", this.place, true);
    this.next.focus();
  }
  start() {
    this.spot = document.body.createDiv({ cls: "ssu-tour-spot is-hidden", attr: { "aria-hidden": "true" } });
    const pop = this.pop = document.body.createDiv({ cls: "shadowsync-ui ssu-tour-pop", attr: { role: "dialog", "aria-labelledby": "ssu-tour-title", "aria-describedby": "ssu-tour-text", tabindex: "-1" } });
    this.count = pop.createDiv({ cls: "ssu-tour-count" });
    this.title = pop.createDiv({ cls: "ssu-title", attr: { id: "ssu-tour-title" } });
    this.text = pop.createDiv({ cls: "ssu-tour-text", attr: { id: "ssu-tour-text", "aria-live": "polite" } });
    const f = pop.createDiv({ cls: "ssu-foot" });
    const button = (text, cls, onClick) => {
      const b = f.createEl("button", { cls: "ssu-btn ssu-btn-sm" + cls, text, attr: { type: "button" } });
      b.addEventListener("click", onClick);
      return b;
    };
    button("End tour", "", () => this.plugin.endTour(true));
    f.createSpan({ cls: "ssu-spacer" });
    this.back = button("Back", "", () => this.go(this.i - 1));
    this.next = button("Next", " ssu-primary", () => this.go(this.i + 1));
    pop.addEventListener("keydown", (e) => {
      const act = { Escape: () => this.plugin.endTour(true), ArrowLeft: () => this.go(this.i - 1), ArrowRight: () => this.go(this.i + 1) }[e.key];
      if (!act) return;
      e.preventDefault();
      e.stopPropagation();
      act();
    });
    window.addEventListener("resize", this.place);
    window.addEventListener("scroll", this.place, true);
    this.go(0);
  }
  settings(open) {
    const s = this.plugin.app.setting;
    if (open) {
      if (!this.inSettings) {
        this.inSettings = true;
        this.plugin.openSettings();
        document.body.append(this.spot, this.pop);
        window.clearInterval(this.watch);
        this.watch = window.setInterval(() => {
          const w = this.doc.defaultView;
          if (this.inSettings && this.doc !== document && (!w || w.closed || !this.pop.isConnected)) this.plugin.endTour(true);
        }, 500);
      }
      this.move(settingsDoc(this.plugin));
    } else if (this.inSettings) {
      this.inSettings = false;
      window.clearInterval(this.watch);
      this.move(document);
      if (s && typeof s.close === "function") s.close();
    }
  }
  go(i, tries = 0) {
    if (i < 0) return;
    if (i >= TOUR_STEPS.length) return this.plugin.endTour(true);
    window.clearTimeout(this.wait);
    const s = TOUR_STEPS[i];
    this.i = i;
    this.settings(!!s.settings);
    if (this.menu) this.menu.remove();
    this.menu = s.menu ? menuPreview(s.menu(this.plugin), s.hl) : null;
    this.at = s.at;
    this.els = s.target(this.plugin).filter(Boolean);
    this.count.setText(i + 1 + " of " + TOUR_STEPS.length);
    this.title.setText(s.title);
    this.text.setText(s.text);
    this.back.disabled = i === 0;
    this.next.setText(i === TOUR_STEPS.length - 1 ? "Finish" : "Next");
    const first = this.els.find((e) => shownRect(e, true));
    if (first) first.scrollIntoView({ block: s.settings ? "center" : "nearest" });
    else if (s.settings && tries < 20) this.wait = window.setTimeout(() => this.i === i && this.go(i, tries + 1), 150);
    this.position();
    if (!tries) this.next.focus();
  }
  position() {
    const r = unionRect(this.els.map((e) => shownRect(e)));
    const win = this.doc.defaultView || window;
    const W = win.innerWidth, H = win.innerHeight, pop = this.pop, pw = pop.offsetWidth, ph = pop.offsetHeight, pad = 4, gap = 12;
    let box = r;
    if (this.menu) {
      const m = this.menu, mw = m.offsetWidth, mh = m.offsetHeight;
      let x = (W - mw - pw - gap) / 2, y = (H - mh) / 2;
      if (r && this.at === "above") { x = r.right - mw; y = r.top - 6 - mh; }
      else if (r) { x = r.right + 6; y = r.top; }
      x = Math.max(8, Math.min(x, W - mw - 8));
      y = Math.max(8, Math.min(y, H - mh - 8));
      Object.assign(m.style, { left: x + "px", top: y + "px" });
      box = unionRect([r, { left: x, top: y, right: x + mw, bottom: y + mh }]);
    }
    this.spot.toggleClass("is-hidden", !r);
    pop.toggleClass("is-centred", !box);
    let left = (W - pw) / 2, top = (H - ph) / 2;
    if (r) Object.assign(this.spot.style, { left: r.left - pad + "px", top: r.top - pad + "px", width: r.right - r.left + 2 * pad + "px", height: r.bottom - r.top + 2 * pad + "px" });
    if (box) {
      if (box.right + gap + pw <= W - 8) { left = box.right + gap; top = box.top; }
      else if (box.left - gap - pw >= 8) { left = box.left - gap - pw; top = box.bottom - ph; }
      else if (box.bottom + gap + ph <= H - 8) { left = box.left; top = box.bottom + gap; }
      else if (box.top - gap - ph >= 8) { left = box.left; top = box.top - gap - ph; }
      else { left = box.right - pw; top = H - ph - 8; }
    }
    pop.style.left = Math.max(8, Math.min(left, W - pw - 8)) + "px";
    pop.style.top = Math.max(8, Math.min(top, H - ph - 8)) + "px";
  }
  remove() {
    window.clearTimeout(this.wait);
    window.clearInterval(this.watch);
    this.settings(false);
    window.removeEventListener("resize", this.place);
    window.removeEventListener("scroll", this.place, true);
    if (this.menu) this.menu.remove();
    this.spot.remove();
    this.pop.remove();
  }
}

class WelcomeModal extends Modal {
  constructor(app, plugin, eng, replay) {
    super(app);
    this.plugin = plugin;
    this.eng = eng;
    this.replay = replay;
  }
  onOpen() {
    this.modalEl.addClass("shadowsync-ui", "shadowsync-modal", "ssu-welcome");
    const c = this.contentEl;
    c.createDiv({ cls: "ssu-logo ssu-welcome-logo", attr: { role: "img", "aria-label": "ShadowSync logo" } });
    c.createDiv({ cls: "ssu-welcome-title", text: "Welcome to ShadowSync" });
    c.createDiv({ cls: "ssu-sub", text: "A quick look around " + (this.eng ? "the " + this.eng + " " : "this ") + "engagement vault: where agents start, how it syncs and where notes go." });
    const meta = c.createDiv({ cls: "ssu-hint ssu-welcome-meta" });
    setIcon(meta.createSpan(), "clock");
    meta.createSpan({ text: "About 2 minutes · " + TOUR_STEPS.length + " steps" });
    c.createEl("hr", { cls: "ssu-welcome-rule" });
    const hint = c.createDiv({ cls: "ssu-hint" });
    hint.createSpan({ text: "You can restart the tour any time: " });
    hint.createEl("strong", { text: "ShadowSync: Show the tour" });
    const acts = c.createDiv({ cls: "ssu-welcome-actions" });
    const go = acts.createEl("button", { cls: "ssu-btn ssu-primary ssu-welcome-start", text: "Start guided tour →", attr: { type: "button" } });
    go.addEventListener("click", () => { this.start = true; this.close(); });
    acts.createEl("button", { cls: "ssu-link ssu-welcome-later", text: "Maybe later", attr: { type: "button" } }).addEventListener("click", () => this.close());
    if (!this.replay) {
      const label = acts.createEl("label", { cls: "ssu-hint ssu-welcome-never" });
      this.never = label.createEl("input", { attr: { type: "checkbox" } });
      label.createSpan({ text: "Don't show this again" });
    }
    window.setTimeout(() => go.focus(), 0);
  }
  onClose() {
    if (this.plugin.welcome === this) this.plugin.welcome = null;
    if (this.never && this.never.checked) {
      try { window.localStorage.setItem(TOUR_NEVER, "1"); } catch (e) { console.warn("ShadowSync: can't save Don't show this again", e); }
    }
    this.contentEl.empty();
    if (this.start) window.setTimeout(() => this.plugin.startTour(), 0);
  }
}

module.exports = class ShadowSyncPlugin extends Plugin {
  async onload() {
    const saved = (await this.loadData()) || {};
    this.settings = {
      ssPath: str(saved.ssPath),
      ssHome: str(saved.ssHome),
      terminal: str(saved.terminal) || DEFAULTS.terminal,
      menuClaude: saved.menuClaude !== false,
      menuCodex: saved.menuCodex !== false,
      autoSync: saved.autoSync !== false,
      syncToasts: saved.syncToasts !== false,
      broadcastToasts: saved.broadcastToasts !== false,
      broadcastMinSev: BC_SEVS.includes(saved.broadcastMinSev) ? saved.broadcastMinSev : DEFAULTS.broadcastMinSev,
      broadcastSeen: Number.isSafeInteger(saved.broadcastSeen) && saved.broadcastSeen >= 0 ? saved.broadcastSeen : -1,
      tourDone: saved.tourDone === true,
    };
    if (!["Terminal", "iTerm", "auto", "custom"].includes(this.settings.terminal)) this.settings.terminal = "";

    this.registerView(LOG_VIEW, (leaf) => new CommandLogView(leaf));
    this.registerView(OUT_VIEW, (leaf) => new OutputView(leaf));
    try { this.registerExtensions(["jsonl"], LOG_VIEW); } catch (e) { console.warn("ShadowSync: .jsonl is taken by another plugin", e); }
    try { this.registerExtensions(["out"], OUT_VIEW); } catch (e) { console.warn("ShadowSync: .out is taken by another plugin", e); }

    for (const [what, a] of Object.entries(ACTIONS)) {
      const name = what === "folder" ? "Open the vault folder" : "Open " + a.title + (what === "terminal" || what === "shell" ? " here" : " in a terminal");
      this.addCommand({ id: "open-" + what, name, callback: () => this.launch(what) });
    }
    this.addCommand({ id: "team-status", name: "Show team status", callback: () => this.team() });
    this.addCommand({ id: "start-sync", name: "Start sync", callback: () => this.startSync(false) });
    this.addCommand({ id: "sync-now", name: "Sync now", callback: () => (this.syncRunning() ? this.syncNow() : this.startSync(false)) });
    this.addCommand({ id: "sync-status", name: "Show engagement status", callback: () => this.showSyncStatus() });
    this.addCommand({ id: "sync-log", name: "Show sync activity", callback: () => this.showSyncLog() });
    this.addCommand({ id: "team-broadcasts", name: "Show team broadcasts", callback: () => this.showBroadcasts() });
    this.addCommand({ id: "broadcast", name: "Broadcast to team…", callback: () => this.composeBroadcast() });
    this.addCommand({ id: "open-settings", name: "Open ShadowSync settings", callback: () => this.openSettings() });
    this.addCommand({ id: "show-tour", name: "Show the tour", callback: () => this.showWelcome(true) });

    this.ribbonEl = this.addRibbonIcon("radar", "ShadowSync", (evt) => showMenu(this.ribbonItems(), evt));

    this.settingTab = new ShadowSyncSettings(this.app, this);
    this.addSettingTab(this.settingTab);

    this.app.workspace.onLayoutReady(() => {
      this.quietObsidianSync();
      this.syncIndicator();
      if (this.settings.autoSync) this.startSync(true);
      this.startBridge();
      this.maybeWelcome();
    });
  }

  ribbonItems() {
    const items = [];
    for (const [what, a] of Object.entries(ACTIONS)) {
      if (a.toggle && !this.settings[a.toggle]) continue;
      if (what === "claude") items.push(null);
      items.push({ title: "Open " + a.title, icon: a.icon, run: () => this.launch(what) });
    }
    items.push(null, { title: "ShadowSync settings…", icon: "settings", run: () => this.openSettings() });
    return items;
  }

  commandItems() {
    const pre = this.manifest.id + ":";
    return this.app.commands.listCommands().filter((c) => c.id.startsWith(pre)).map((c) => ({ title: c.name, icon: c.icon }));
  }

  async maybeWelcome() {
    if (this.settings.tourDone || tourNever()) return;
    this.showWelcome(false);
  }

  async showWelcome(replay) {
    if (this.welcome || this.tour) return;
    this.welcome = true;
    const { eng } = await this.identity().catch(() => ({}));
    this.welcome = new WelcomeModal(this.app, this, eng, replay);
    this.welcome.open();
  }

  startTour() {
    if (this.tour) return;
    this.tour = new Tour(this);
    this.tour.start();
  }

  endTour(done) {
    const t = this.tour;
    this.tour = null;
    if (t) t.remove();
    if (done) {
      this.settings.tourDone = true;
      this.saveSettings();
    }
  }

  async startBridge() {
    const vault = this.vaultPath();
    if (!vault) return;
    try {
      const problem = this.ssProblem(vault);
      if (problem) throw new Error(problem);
      const dir = (await this.ss(["bridge-dir", "--vault", vault])).trim();
      if (!path.isAbsolute(dir) || isInside(dir, vault) || isInside(safeReal(dir), safeReal(vault))) throw new Error("ss bridge-dir gave an unusable folder: " + dir);
      const stop = await new Bridge(this.app, dir, async () => (await this.identity()).op).start();
      this.register(stop);
    } catch (e) {
      console.warn("ShadowSync: agents can't reach Obsidian (bridge failed to start)", e);
    }
  }

  quietObsidianSync() {
    const core = this.app.internalPlugins;
    const sync = core && typeof core.getPluginById === "function" ? core.getPluginById("sync") : null;
    if (!sync || !sync.enabled || typeof sync.disable !== "function") return;
    if (sync.instance && sync.instance.vaultId) return;
    try { sync.disable(true); } catch (e) { console.warn("ShadowSync: can't turn off the unused Obsidian Sync plugin", e); }
  }

  startSync(quiet) {
    const vault = this.vaultPath();
    const problem = !vault ? "cannot determine the vault folder." : this.ssProblem(vault);
    if (problem) {
      this.syncProblem = problem;
      if (!quiet) toast({ kind: "bad", title: "Can't start sync", desc: problem });
      return this.renderSync();
    }
    this.syncProblem = "";
    this.startingUntil = Date.now() + STARTING_MS;
    this.renderSync();
    this.ss(["sync", "--start"]).then(
      (out) => {
        if (!quiet) toast({ kind: "ok", title: "Sync is running", desc: "Background sync keeps this vault up to date." });
      },
      (e) => {
        this.startingUntil = 0;
        this.syncProblem = e.message.replace(/^ss: /, "");
        if (!quiet) toast({ kind: "bad", title: "Can't start sync", desc: this.syncProblem, actions: [{ label: "View logs", run: () => this.showSyncLog() }] });
      },
    ).finally(() => this.renderSync());
  }

  statusPath() {
    const vault = this.vaultPath();
    return vault ? path.join(vault, STATE_DIR, STATUS_FILE) : null;
  }

  syncIndicator() {
    const el = this.addStatusBarItem();
    el.addClass("shadowsync-sync", "mod-clickable");
    registerSyncIcons();
    this.syncEl = {
      root: el,
      icon: el.createSpan({ cls: "shadowsync-sync-icon" }),
      label: el.createSpan({ cls: "shadowsync-sync-label" }),
      unread: el.createSpan({ cls: "shadowsync-unread is-hidden" }),
      bar: el.createDiv({ cls: "shadowsync-bar" }),
    };
    this.syncEl.fill = this.syncEl.bar.createDiv({ cls: "shadowsync-bar-fill" });
    el.addEventListener("click", (evt) => this.syncMenu(evt));
    this.registerInterval(window.setInterval(() => this.renderSync(), 2000));
    const vault = this.vaultPath();
    if (vault) {
      try {
        const dir = path.join(vault, STATE_DIR);
        const w = fs.watch(dir, (_ev, name) => {
          const n = name ? String(name) : "";
          if (!n || n.startsWith(STATUS_FILE)) this.renderSync();
          if (!n || n === INBOX_ITEMS || n === INBOX_META || n === INBOX_READ) this.checkInbox();
        });
        w.on("error", () => w.close());
        this.register(() => w.close());
      } catch (e) {
        console.warn("ShadowSync: can't watch the sync status; checking every 2 s", e);
      }
    }
    this.renderSync();
  }

  readSyncStatus() {
    const p = this.statusPath();
    if (!p) return Promise.resolve(null);
    return fs.promises.readFile(p, "utf8").then((t) => (t.length > 65536 ? null : syncStatus(t)), () => null);
  }

  syncView(st) {
    const now = Date.now();
    const fresh = st && now - st.updated < STATUS_STALE_MS;
    const v = (tone, label, tip, progress = null) => ({ tone, label, tip, progress });
    if (st && st.state === "stopped" && st.error) return v("bad", "Sync stopped", "Background sync stopped: " + st.error);
    if (!fresh || st.state === "stopped") {
      if (this.startingUntil > now) return v("idle", "Starting sync…", "Starting background sync (ss sync --watch)");
      if (this.syncProblem) return v("bad", "Sync off", "Background sync isn't running: " + this.syncProblem);
      return Object.assign(v("idle", "Sync not running", "Background sync isn't running."), { click: " Click to start it." });
    }
    this.startingUntil = 0;
    const live = st.live ? "Connected · live updates" : "Connected · checking every few seconds (live updates off)";
    const last = st.lastOK ? " · last sync " + clock(st.lastOK) : "";
    switch (st.state) {
      case "syncing":
        if (!st.total) return v("busy", "Syncing…", live + last, -1);
        return v("busy", "Syncing " + st.done + "/" + st.total,
          (st.phase === "upload" ? "Uploading" : "Downloading") + " " + st.done + " of " + st.total + " files · " + live, st.done / st.total);
      case "idle":
        if (st.held)
          return v("warn", "Deletes on hold", "Sync is holding back " + st.held.deletes + " deletion" + (st.held.deletes === 1 ? "" : "s") + " (" + st.held.deletes + " of " + st.held.tracked + " files" + (st.held.folder ? ", all of " + st.held.folder + "/" : "") + "): nothing was deleted on the server. Put the files back, or run ss sync --allow-deletes in the vault if you meant it. " + live + last);
        if (this.updateInfo(st) && this.updateInfo(st).required)
          return Object.assign(v("warn", "Update needed", "This ShadowSync server needs ss " + (st.update.ss || "a different version") + ". " + live + last), { click: " Click to update.", update: true });
        return v("ok", "Up to date", live + last);
      case "offline":
        return v("warn", "Offline, retrying", "Can't reach the ShadowSync server; retrying" + (st.error ? ": " + st.error : "") + last);
      default:
        return v("bad", "Sync error, retrying", "The last sync failed; retrying" + (st.error ? ": " + st.error : "") + last);
    }
  }

  async renderSync() {
    if (!this.syncEl || this.rendering) return;
    this.rendering = true;
    try {
      const st = await this.readSyncStatus();
      const view = this.syncView(st);
      this.syncState = { st, view };
      const { root, icon, label, bar, fill } = this.syncEl;
      const [name, mod] = syncIcon(view);
      if (this.syncEl.iconName !== name) {
        setIcon(icon, name);
        this.syncEl.iconName = name;
      }
      icon.className = "shadowsync-sync-icon" + (mod ? " " + mod : "");
      label.setText(view.label);
      bar.toggleClass("is-hidden", view.progress === null);
      bar.toggleClass("is-indeterminate", view.progress === -1);
      fill.style.width = view.progress > 0 ? Math.round(view.progress * 100) + "%" : "0%";
      const unread = this.unreadCount();
      const tip = view.tip + (unread ? " · " + unread + " unread team broadcast" + (unread === 1 ? "" : "s") : "");
      setTooltip(root, tip + (view.click || ""), { placement: "top" });
      root.setAttr("aria-label", "ShadowSync: " + tip);
      this.paintUnread();
      this.syncToasts(st);
      this.checkInbox();
    } finally {
      this.rendering = false;
    }
  }

  syncToasts(st) {
    const fresh = st && Date.now() - st.updated < STATUS_STALE_MS;
    const prev = this.toastPrev;
    this.toastPrev = fresh ? { state: st.state, seq: st.seq } : { state: "gone", seq: prev ? prev.seq : 0 };
    if (!prev || !this.settings.syncToasts) {
      if (this.progressToast) { this.progressToast.hide(); this.progressToast = null; }
      return;
    }
    const activity = { label: "View activity", run: () => this.showSyncLog() };
    if (fresh && st.state === "syncing" && st.total >= 20) {
      const o = { kind: "sync", title: "Syncing engagement", desc: st.done + " of " + st.total + " files " + (st.phase === "upload" ? "uploaded" : "processed"), progress: st.done / st.total, timeout: 0 };
      if (this.progressToast) this.progressToast.update(o);
      else this.progressToast = toast(o);
      this.bigSync = true;
    } else if (this.progressToast && !(fresh && st.state === "syncing")) {
      this.progressToast.hide();
      this.progressToast = null;
    }
    if (fresh && st.seq > prev.seq && st.last) {
      const l = st.last;
      const n = (k, one, many) => l[k] + " " + (l[k] === 1 ? one : many);
      if (l.conflicts) {
        toast({ kind: "warn", title: "Sync conflict", desc: n("conflicts", "file was", "files were") + " changed here and by someone else. Their version was kept; yours is saved next to it as a .conflict copy.", actions: [activity], timeout: 12000 });
      }
      if (l.reverted) {
        toast({ kind: "warn", title: "File ownership conflict", desc: n("reverted", "change was", "changes were") + " to files you can't edit undone. Your version is in .shadowsync/rejected.", actions: [activity], timeout: 12000 });
      }
      if (this.bigSync && !l.conflicts && !l.reverted) {
        const parts = [n("pulled", "file pulled", "files pulled"), n("pushed", "file pushed", "files pushed")];
        if (l.deleted) parts.push(n("deleted", "deleted", "deleted"));
        toast({ kind: "ok", title: "Sync complete", desc: parts.join(" · "), actions: [activity] });
      }
      this.bigSync = false;
    }
    const was = prev.state, now = fresh ? st.state : "gone";
    if (now !== was) {
      const logs = { label: "View logs", run: () => this.showSyncLog() };
      const retry = { label: "Retry now", run: () => this.syncNow() };
      if (now === "offline") {
        toast({ kind: "warn", title: "Can't reach the server", desc: "Sync carries on by itself once the ShadowSync server answers.", actions: [retry, logs] });
      } else if (now === "error" && st.error) {
        toast({ kind: "bad", title: "Sync failed", desc: st.error + " Retrying automatically.", actions: [retry, logs] });
      } else if (fresh && st.state === "stopped" && st.error) {
        toast({ kind: "bad", title: "Sync stopped", desc: st.error, timeout: 0, actions: [{ label: "Start sync", run: () => this.startSync(false) }, logs] });
      } else if (now === "idle" && (was === "offline" || was === "error")) {
        toast({ kind: "ok", title: "Reconnected", desc: "Sync is up to date again.", timeout: 4000 });
      }
    }
  }

  syncNow() {
    this.ss(["sync", "--now"]).then(
      () => toast({ kind: "sync", title: "Syncing now…", timeout: 2500 }),
      (e) => fail("Couldn't sync now", e),
    );
  }

  updateInfo(st) {
    st = st || (this.syncState && this.syncState.st);
    const u = st && st.update;
    if (!u) return null;
    const ss = u.ss && st.ssVersion !== u.ss ? u.ss : "";
    const plugin = u.plugin && versionLess(this.manifest.version, u.plugin) ? u.plugin : "";
    if (!ss && !plugin && !u.required) return null;
    return { ss, plugin, required: u.required };
  }

  updateLabel(u) {
    const parts = [];
    if (u.ss) parts.push("ss " + u.ss);
    if (u.plugin) parts.push("plugin " + u.plugin);
    return parts.join(" and ") || "ShadowSync";
  }

  async runUpdate() {
    if (!this.check() || this.updating) return;
    const u = this.updateInfo();
    this.updating = true;
    const busy = toast({ kind: "sync", title: "Updating " + (u ? this.updateLabel(u) : "ShadowSync") + "…", desc: "Downloading the version your server recommends.", timeout: 0 });
    try {
      const out = await this.ss(["update", "--yes"], 300000);
      busy.hide();
      const pluginChanged = /plugin [^\n]*→/.test(out);
      toast({ kind: "ok", title: "ShadowSync updated", desc: shortText(out.trim().split("\n").filter((l) => /✓|installed|recommends/.test(l)).slice(-2).join(" · ")) || "Up to date.",
        actions: pluginChanged ? [{ label: "Reload Obsidian", run: () => this.app.commands.executeCommandById("app:reload") }] : [], timeout: 15000 });
    } catch (e) {
      busy.hide();
      toast({ kind: "bad", title: "Update failed", desc: shortText(e.message), timeout: 15000 });
    } finally {
      this.updating = false;
      this.renderSync();
    }
  }

  syncItems() {
    const items = [];
    const upd = this.updateInfo();
    if (upd) items.push({ title: "Update to " + this.updateLabel(upd), icon: "download", run: () => this.runUpdate() }, null);
    if (this.syncRunning()) items.push({ title: "Sync now", icon: "refresh-cw", run: () => this.syncNow() });
    else items.push({ title: "Start sync", icon: "refresh-cw", run: () => this.startSync(false) });
    const unread = this.unreadCount();
    items.push(
      { title: "Engagement status", icon: "shield", run: () => this.showSyncStatus() },
      { title: "Sync activity", icon: "activity", run: () => this.showSyncLog() },
      null,
      { title: "Team broadcasts" + (unread ? " (" + unread + " new)" : ""), icon: "megaphone", run: () => this.showBroadcasts() },
      { title: "Broadcast to team…", icon: "send", run: () => this.composeBroadcast() },
      null,
      { title: "ShadowSync settings…", icon: "settings", run: () => this.openSettings() },
    );
    return items;
  }

  syncMenu(evt) {
    showMenu(this.syncItems(), evt);
  }

  openSettings() {
    const s = this.app.setting;
    if (!s || typeof s.open !== "function" || typeof s.openTabById !== "function") {
      return toast({ kind: "info", title: "Open Settings → ShadowSync", desc: "In Obsidian's settings, under Community plugins." });
    }
    s.open();
    s.openTabById(this.manifest.id);
  }

  showSyncStatus() {
    if (!this.check()) return;
    new StatusModal(this.app, this).open();
  }

  showSyncLog() {
    if (!this.vaultPath()) return toast({ kind: "bad", title: "Can't find the vault folder" });
    new ActivityModal(this.app, this).open();
  }

  async readLogTail() {
    const t = await readTail(path.join(this.vaultPath(), STATE_DIR, "sync.log"), 256 * 1024);
    return t === null ? null : t.split("\n").filter((l) => l.trim()).slice(-LOG_TAIL_LINES);
  }

  syncRunning() {
    const st = this.syncState && this.syncState.st;
    return !!st && Date.now() - st.updated < STATUS_STALE_MS && st.state !== "stopped";
  }

  stateFile(name) {
    const vault = this.vaultPath();
    return vault ? path.join(vault, STATE_DIR, name) : null;
  }

  async identity() {
    if (this.ident && (this.ident.op || Date.now() - this.ident.at < 60000)) return this.ident;
    const name = (v) => (/^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/.test(str(v)) ? str(v) : "");
    const json = (t) => { try { return JSON.parse(t); } catch { return null; } };
    const vj = json(await readSmall(this.stateFile("vault.json"), 65536)) || {};
    let op = name(vj.operator);
    if (!op) op = name((json(await readSmall(this.stateFile("state.json"), 32 << 20)) || {}).operator);
    this.ident = { op, eng: name(vj.engagement) || path.basename(this.vaultPath() || ""), at: Date.now() };
    return this.ident;
  }

  async role() {
    const t = ((await readSmall(this.stateFile("role"), 256)) || "").trim();
    return /^[a-z]{1,20}$/.test(t) ? t : "";
  }

  async loadInbox() {
    const p = this.stateFile(INBOX_ITEMS);
    if (!p) return { items: [], meta: null, latest: 0 };
    const meta = inboxMeta((await readSmall(this.stateFile(INBOX_META), 65536)) || "");
    let key = "none";
    try {
      const s = await fs.promises.stat(p);
      key = s.size + ":" + s.mtimeMs;
    } catch {}
    if (!this.inbox || this.inbox.key !== key) {
      const items = key === "none" ? [] : parseInbox((await readTail(p, INBOX_MAX_BYTES)) || "");
      this.inbox = { key, items };
    }
    const st = this.syncState && this.syncState.st;
    const items = this.inbox.items;
    const latest = Math.max(st ? st.inbox : 0, meta ? meta.latest : 0, items.length ? items[items.length - 1].id : 0);
    const readMark = await this.readReadMark();
    Object.assign(this.inbox, { meta, latest, readMark });
    return this.inbox;
  }

  async readCursor() {
    const t = await readSmall(path.join(this.vaultPath(), STATE_DIR, INBOX_CUR_DIR, INBOX_CURSOR), 64);
    const s = t === null ? "" : t.trim();
    return /^\d{1,15}$/.test(s) ? Number(s) : null;
  }

  async readReadMark() {
    const t = await readSmall(this.stateFile(INBOX_READ), 64);
    const s = t === null ? "" : t.trim();
    return /^\d{1,15}$/.test(s) ? Number(s) : 0;
  }

  async writeReadMark(id) {
    if (!this.vaultPath() || id <= (await this.readReadMark())) return;
    await writeAtomic(path.join(this.vaultPath(), STATE_DIR), INBOX_READ, String(id));
  }

  seenId() {
    const seen = this.settings.broadcastSeen;
    if (seen < 0) return seen;
    return Math.max(seen, this.inbox && this.inbox.readMark ? this.inbox.readMark : 0);
  }

  async writeCursor(id) {
    const dir = path.join(this.vaultPath(), STATE_DIR, INBOX_CUR_DIR);
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await fs.promises.lstat(dir)).isDirectory()) throw new Error(dir + " isn't a folder");
    await writeAtomic(dir, INBOX_CURSOR, String(id));
  }

  checkInbox() {
    if (!this.vaultPath()) return;
    if (this.inboxBusy) { this.inboxAgain = true; return; }
    this.inboxBusy = true;
    this.inboxPass()
      .catch((e) => console.warn("ShadowSync: reading team broadcasts failed", e))
      .finally(() => {
        this.inboxBusy = false;
        if (this.inboxAgain) { this.inboxAgain = false; this.checkInbox(); }
      });
  }

  async inboxPass() {
    const { items, meta, latest } = await this.loadInbox();
    await this.identity();
    if (this.inboxCursor === undefined) this.inboxCursor = await this.readCursor();
    const old = this.inboxCursor;
    let cur = old;
    if (cur === null) {
      if (!meta && !latest) return this.paintUnread();
      cur = latest;
    } else if (meta && cur > latest) {
      cur = latest;
    }
    const fresh = old === null ? [] : items.filter((it) => it.id > cur && it.id > (this.inbox.readMark || 0));
    const next = Math.max(cur, latest);
    this.inboxCursor = next;
    if (next !== old) {
      try { await this.writeCursor(next); } catch (e) { console.warn("ShadowSync: can't save the broadcast cursor", e); }
    }
    const s = this.settings;
    if (s.broadcastSeen < 0 || (meta && s.broadcastSeen > latest)) {
      s.broadcastSeen = s.broadcastSeen < 0 && old !== null ? cur : Math.min(next, latest);
      this.saveSettings();
    }
    if (s.broadcastSeen > (this.inbox.readMark || 0)) {
      try {
        await this.writeReadMark(s.broadcastSeen);
        this.inbox.readMark = s.broadcastSeen;
      } catch (e) { console.warn("ShadowSync: can't save the read broadcasts", e); }
    }
    if (fresh.length) await this.broadcastToasts(fresh);
    this.paintUnread();
  }

  isLocalOwn(it, me) {
    return !!me && it.op === me && !it.agent;
  }

  async broadcastToasts(fresh) {
    const s = this.settings;
    if (!s.broadcastToasts) return;
    const { op: me } = await this.identity();
    const show = fresh.filter((it) => !this.isLocalOwn(it, me) && sevRank(it.sev) >= sevRank(s.broadcastMinSev));
    if (!show.length) return;
    const all = { label: "View all", run: () => this.showBroadcasts() };
    const crit = show.filter((it) => it.sev === "critical");
    const rest = show.filter((it) => it.sev !== "critical");
    if (crit.length) {
      const from = (ops) => "From " + [...ops].slice(0, 6).join(", ") + (ops.size > 6 ? " and others" : "") + ". Open Team broadcasts to read them.";
      const o = (n, ops) => ({ kind: "bad", icon: "siren", title: n + " critical broadcasts", desc: from(ops), actions: [all], timeout: 0 });
      const up = (this.critToasts || []).filter((t) => t.h.shown());
      const agg = this.critAgg && this.critAgg.handle.shown() ? this.critAgg : null;
      if (agg) {
        agg.n += crit.length;
        for (const it of crit) agg.ops.add(it.op || "someone");
        agg.handle.update(o(agg.n, agg.ops));
      } else if (up.length + crit.length > BC_TOASTS_MAX) {
        const n = up.length + crit.length;
        const ops = new Set([...up.map((t) => t.op), ...crit.map((it) => it.op || "someone")]);
        for (const t of up) t.h.hide();
        this.critAgg = { handle: toast(o(n, ops)), n, ops };
        up.length = 0;
      } else {
        for (const it of crit) up.push({ h: this.broadcastToast(it, me, all), op: it.op || "someone" });
      }
      this.critToasts = up;
    }
    if (rest.length > BC_TOASTS_MAX) {
      const worst = rest.reduce((a, it) => (sevRank(it.sev) > sevRank(a.sev) ? it : a));
      const high = rest.filter((it) => it.sev === "high").length;
      toast({ kind: bcToastKind(worst), title: rest.length + " new broadcasts", desc: "From " + this.bcFrom(rest, me) + (high ? " · " + high + " high" : ""), actions: [all], timeout: 10000 });
    } else {
      for (const it of rest) this.broadcastToast(it, me, all);
    }
  }

  broadcastToast(it, me, all) {
    const body = it.body.replace(/\s+/g, " ");
    const actions = [];
    if (this.noteFile(it.path)) actions.push({ label: "Open note", run: () => this.openNote(it.path) });
    actions.push(all);
    return toast({
      kind: bcToastKind(it), icon: it.sev === "critical" ? "siren" : undefined,
      title: bcWho(it, me) + ": " + it.title,
      desc: cap(it.sev) + " " + it.kind + (body ? " · " + clip(body, 120) : ""),
      actions, timeout: it.sev === "critical" ? 0 : 8000,
    });
  }

  bcFrom(items, me) {
    const who = [...new Set(items.map((it) => bcWho(it, me)))];
    return who.length > 3 ? who.slice(0, 2).join(", ") + " and " + (who.length - 2) + " others" : who.join(", ").replace(/, ([^,]*)$/, " and $1");
  }

  noteFile(p) {
    if (!p) return null;
    const f = this.app.vault.getAbstractFileByPath(normalizePath(p));
    return f instanceof TFile && f.extension === "md" ? f : null;
  }

  openNote(p, newTab) {
    const f = this.noteFile(p);
    if (!f) return toast({ kind: "warn", title: "Note not found", desc: p + " isn't a note in this vault (yet)." });
    this.app.workspace.getLeaf(newTab ? "tab" : false).openFile(f);
  }

  unread() {
    if (this.settings.broadcastSeen < 0 || !this.inbox) return [];
    const seen = this.seenId();
    const me = this.ident ? this.ident.op : "";
    return this.inbox.items.filter((it) => it.id > seen && !this.isLocalOwn(it, me));
  }

  unreadCount() {
    return this.unread().length;
  }

  paintUnread() {
    const el = this.syncEl && this.syncEl.unread;
    if (!el) return;
    const u = this.unread();
    const n = u.length;
    const urgent = u.some((it) => sevRank(it.sev) >= sevRank("high"));
    el.setText(n > 99 ? "99+" : String(n));
    el.toggleClass("is-hidden", n === 0);
    el.toggleClass("is-urgent", urgent);
    el.setAttr("aria-label", n + " unread team broadcast" + (n === 1 ? "" : "s") + (urgent ? ", some high or critical" : ""));
  }

  markSeen(id) {
    if (id > this.settings.broadcastSeen) {
      this.settings.broadcastSeen = id;
      this.saveSettings();
      this.paintUnread();
    }
    this.writeReadMark(id).catch((e) => console.warn("ShadowSync: can't save the read broadcasts", e));
  }

  showBroadcasts() {
    if (!this.vaultPath()) return toast({ kind: "bad", title: "Can't find the vault folder" });
    new BroadcastsModal(this.app, this).open();
  }

  composeBroadcast() {
    if (!this.check()) return;
    const f = this.app.workspace.getActiveFile();
    new ComposeModal(this.app, this, f ? f.path : "").open();
  }

  async sendBroadcast(b) {
    if (!BC_KINDS.includes(b.kind) || !BC_SEVS.includes(b.sev)) throw new Error("unknown kind or severity");
    const args = ["broadcast", "--kind", b.kind, "--severity", b.sev];
    if (b.path) args.push("--note", b.path);
    args.push("--", b.title, "-");
    const out = await this.ssInput(args, b.body, 30000);
    window.setTimeout(() => this.checkInbox(), 1500);
    const m = /broadcast #(\d+) sent to (\S+)/.exec(out);
    return m ? { id: Number(m[1]), eng: m[2] } : { id: 0, eng: "" };
  }

  async saveSettings() {
    try {
      await this.saveData(this.settings);
    } catch (e) {
      console.error("ShadowSync: saving settings failed", e);
      toast({ kind: "bad", title: "Settings not saved", desc: "Obsidian couldn't write the plugin settings." });
    }
  }

  customCommand() {
    return str(this.app.loadLocalStorage(CUSTOM_KEY));
  }

  terminal() {
    return this.settings.terminal || defaultTerminal();
  }

  vaultPath() {
    const a = this.app.vault.adapter;
    return a instanceof FileSystemAdapter ? a.getBasePath() : null;
  }

  env() {
    const env = Object.assign({}, process.env);
    if (this.settings.ssHome) env.SS_HOME = this.settings.ssHome;
    return env;
  }

  ssProblem(vault) {
    const p = this.settings.ssPath;
    if (!p) return "the ss path isn't set. Run `ss open` in the vault, or set it in the plugin settings.";
    if (!path.isAbsolute(p)) return "the ss path must be absolute.";
    const base = path.basename(p).toLowerCase();
    if (base !== "ss" && base !== "ss.exe") return "the ss path must point to the ss program.";
    if (isInside(safeReal(p), safeReal(vault))) return "the ss program can't be inside the vault.";
    try {
      const st = fs.statSync(p);
      if (!st.isFile()) return "the ss path isn't a file.";
      fs.accessSync(p, fs.constants.X_OK);
    } catch {
      return "ss not found or not executable at " + p + ". Run `ss open` in the vault.";
    }
    const h = this.settings.ssHome;
    if (h && (!path.isAbsolute(h) || isInside(safeReal(h), safeReal(vault)))) return "SS_HOME must be an absolute folder outside the vault.";
    return "";
  }

  check() {
    const vault = this.vaultPath();
    if (!vault) {
      toast({ kind: "bad", title: "Can't find the vault folder" });
      return false;
    }
    const problem = this.ssProblem(vault);
    if (problem) {
      toast({ kind: "bad", title: "ShadowSync isn't set up", desc: problem });
      return false;
    }
    return true;
  }

  openFolder() {
    const vault = this.vaultPath();
    if (!vault) return toast({ kind: "bad", title: "Can't find the vault folder" });
    let shell;
    try {
      shell = require("electron").shell;
    } catch {
      return toast({ kind: "bad", title: "Can't open folders on this platform" });
    }
    shell.openPath(vault).then((err) => { if (err) fail("Couldn't open the folder", err); });
  }

  onunload() {
    const live = [this.progressToast, this.critAgg && this.critAgg.handle, ...(this.critToasts || []).map((t) => t.h)];
    for (const t of live) if (t) t.hide();
    this.endTour(false);
    if (this.welcome) this.welcome.close();
  }

  ss(args, timeout = 20000) {
    return this.ssInput(args, null, timeout);
  }

  ssInput(args, input, timeout = 20000) {
    return new Promise((resolve, reject) => {
      if (!this.check()) return reject(new Error("ss isn't set up"));
      const child = execFile(this.settings.ssPath, args, { cwd: this.vaultPath(), env: Object.assign(this.env(), { NO_COLOR: "1" }), timeout, maxBuffer: 4 << 20 },
        (err, stdout, stderr) => {
          if (!err) return resolve(stdout);
          const e = new Error((stderr || err.message).trim());
          e.killed = !!err.killed;
          reject(e);
        });
      if (input !== null && input !== undefined && child && child.stdin) {
        child.stdin.on("error", () => {});
        child.stdin.end(String(input));
      }
    });
  }

  team() {
    if (!this.check()) return;
    const busy = toast({ kind: "sync", title: "Loading team status…", timeout: 0 });
    this.ss(["team"]).catch((e) => "ss team failed:\n" + e.message).then((text) => {
      busy.hide();
      new TextModal(this.app, "ShadowSync team status", text).open();
    });
  }

  async hooksAuthorized(what) {
    try {
      const j = JSON.parse(await this.ss(["hooks", "status", "--agent", what, "--json"], 5000));
      const v = j && typeof j === "object" ? j[what] : null;
      return v && typeof v.authorized === "boolean" ? v.authorized : null;
    } catch {
      return null;
    }
  }

  launch(what, skipHooks) {
    const a = ACTIONS[what];
    if (!a) return;
    if (what === "folder") return this.openFolder();
    if (a.ss && !this.check()) return;
    if (!skipHooks && HOOK_AGENTS[what]) {
      this.hooksChecking = this.hooksChecking || new Set();
      if (this.hooksChecking.has(what)) return;
      this.hooksChecking.add(what);
      this.hooksAuthorized(what).then((ok) => {
        this.hooksChecking.delete(what);
        if (ok === false) new HooksModal(this.app, this, what).open();
        else this.launch(what, true);
      });
      return;
    }
    if (!a.ss && !this.vaultPath()) return toast({ kind: "bad", title: "Can't find the vault folder" });
    const s = this.settings;
    const script =
      "cd " + shq(this.vaultPath()) + " && " +
      (a.ss
        ? (s.ssHome ? "SS_HOME=" + shq(s.ssHome) + " " : "") + "exec " + shq(s.ssPath) + " " + a.ss
        : 'exec "${SHELL:-/bin/sh}" -l');
    const title = a.title;
    const failed = (err) => fail("Couldn't open a terminal", err);
    const opened = () => toast({ kind: "info", title: "Opening " + title + "…", timeout: 3000 });
    const term = this.terminal();

    const run = (file, args, hint) => {
      let p;
      try {
        p = spawn(file, args, { detached: true, stdio: "ignore", env: this.env() });
      } catch (e) {
        return failed(e);
      }
      p.once("spawn", opened);
      p.once("error", (e) => failed(new Error(e.message + (hint ? " (" + hint + ")" : ""))));
      p.unref();
    };

    if (term === "custom") {
      const custom = this.customCommand();
      if (!custom.includes("{cmd}")) return failed(new Error("set a custom terminal command containing {cmd} in the plugin settings"));
      const cmd = custom.split("{cmd}").join(shq(script));
      if (Platform.isWin) return run("cmd.exe", ["/d", "/s", "/c", cmd]);
      return run("/bin/sh", ["-c", cmd]);
    }

    if (Platform.isMacOS) {
      const app = term === "iTerm" ? "iTerm" : "Terminal";
      let dir, file;
      try {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "shadowsync-"));
        file = path.join(dir, what + ".command");
        fs.writeFileSync(file, "#!/bin/sh\nrm -rf " + shq(dir) + "\n" + script + "\n", { mode: 0o700, flag: "wx" });
      } catch (e) {
        if (dir) fs.rmSync(dir, { recursive: true, force: true });
        return failed(e);
      }
      execFile("open", ["-a", app, file], (err) => {
        if (!err) return opened();
        fs.rmSync(dir, { recursive: true, force: true });
        failed(err);
      });
      return;
    }

    if (Platform.isLinux) {
      return run("x-terminal-emulator", ["-e", "sh", "-c", script], "set a custom terminal command in the plugin settings");
    }
    failed(new Error("no default terminal on this system: choose \"Custom command\" in the plugin settings"));
  }
};

function safeReal(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

class ShadowSyncSettings extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
    this.save = debounce(() => this.plugin.saveSettings(), 500, true);
    this.open = new Set(["claude"]);
  }

  display() {
    const el = this.containerEl;
    el.empty();
    el.addClass("shadowsync-ui", "shadowsync-settings");
    const s = this.plugin.settings;

    const head = el.createDiv({ cls: "sss-header" });
    head.createDiv({ cls: "ssu-logo sss-logo", attr: { role: "img", "aria-label": "ShadowSync logo" } });
    const ht = head.createDiv({ cls: "sss-header-text" });
    ht.createDiv({ cls: "ssu-title", text: "ShadowSync" });
    ht.createDiv({ cls: "ssu-sub", text: "Manage sync, agents and local environments." });
    const cur = this.plugin.syncState && this.plugin.syncState.st;
    const vers = head.createDiv({ cls: "sss-versions" });
    vers.createSpan({ cls: "ssu-badge", text: "plugin " + this.plugin.manifest.version });
    if (cur && cur.ssVersion) vers.createSpan({ cls: "ssu-badge", text: "ss " + cur.ssVersion });
    if (cur && cur.serverVersion) vers.createSpan({ cls: "ssu-badge", text: "server " + cur.serverVersion });
    vers.createEl("button", { cls: "ssu-btn ssu-btn-sm", text: "Show the tour", attr: { type: "button" } }).addEventListener("click", () => {
      const s = this.app.setting;
      if (s && typeof s.close === "function") s.close();
      this.plugin.showWelcome(true);
    });
    const upd = this.plugin.updateInfo();
    if (upd) {
      const n = el.createDiv({ cls: "sss-update" + (upd.required ? " is-required" : "") });
      setIcon(n.createSpan({ cls: "sss-update-icon" }), upd.required ? "alert-triangle" : "download");
      const t = n.createDiv({ cls: "sss-update-text" });
      t.createDiv({ cls: "sss-update-title", text: upd.required ? "Update needed" : "Update available" });
      t.createDiv({ cls: "sss-update-desc", text: (upd.required ? "Your ShadowSync server needs " : "Your server recommends ") + this.plugin.updateLabel(upd) + "." });
      const b = n.createEl("button", { cls: "mod-cta", text: "Update" });
      b.addEventListener("click", async () => { b.disabled = true; await this.plugin.runUpdate(); b.disabled = false; this.display(); });
    }

    const sync = this.section(el, "refresh-cw", "Sync");
    this.row(sync, "Automatic sync", "Start background sync when Obsidian opens. It keeps running after Obsidian closes.")
      .control((c) => this.toggle(c, s.autoSync, (v) => { s.autoSync = v; this.save(); if (v) this.plugin.startSync(true); }));
    this.row(sync, "Sync notifications", "Progress for large syncs, conflicts, and losing or regaining the server.")
      .control((c) => this.toggle(c, s.syncToasts, (v) => { s.syncToasts = v; this.save(); }));
    this.row(sync, "Broadcast notifications", "A notification when a teammate or their agent broadcasts a finding, data or a note.")
      .control((c) => this.toggle(c, s.broadcastToasts, (v) => { s.broadcastToasts = v; this.save(); }));
    this.row(sync, "Minimum severity", "Quieter broadcasts still show in Team broadcasts, without a notification.")
      .control((c) => {
        const d = new DropdownComponent(c);
        for (const [k, t] of [["info", "Info (all)"], ["low", "Low and above"], ["medium", "Medium and above"], ["high", "High and above"], ["critical", "Critical only"]]) d.addOption(k, t);
        d.selectEl.addClass("sss-select");
        d.setValue(s.broadcastMinSev).onChange((v) => { if (BC_SEVS.includes(v)) { s.broadcastMinSev = v; this.save(); } });
      });
    const view = this.plugin.syncState ? this.plugin.syncState.view : this.plugin.syncView(null);
    const st = this.row(sync, "Sync status", view.tip || "Background sync service");
    st.control((c) => {
      const labels = { ok: "Running", busy: "Syncing", warn: view.update ? "Update needed" : "Offline", bad: view.label, idle: view.label };
      const badge = c.createSpan({ cls: "ssu-badge ssu-badge-" + view.tone });
      setIcon(badge.createSpan({ cls: "ssu-badge-icon" }), view.update ? "download" : { ok: "check-circle-2", busy: "refresh-cw", warn: "wifi-off", bad: "x-circle", idle: "circle-dashed" }[view.tone] || "circle");
      badge.createSpan({ text: labels[view.tone] || view.label });
      const running = this.plugin.syncRunning();
      const b = c.createEl("button", { cls: "ssu-btn ssu-btn-sm", text: running ? "Sync now" : "Start sync", attr: { type: "button" } });
      b.addEventListener("click", () => {
        if (running) this.plugin.syncNow(); else this.plugin.startSync(false);
        window.setTimeout(() => this.display(), 1500);
      });
    });

    const agents = this.section(el, "bot", "Agent configuration", "Local to this machine");
    const ws = this.section(el, "folder", "Workspace");
    this.loadConfig(agents, ws);

    const adv = el.createEl("details", { cls: "sss-advanced" });
    adv.open = this.open.has("advanced");
    adv.addEventListener("toggle", () => (adv.open ? this.open.add("advanced") : this.open.delete("advanced")));
    const sum = adv.createEl("summary");
    const sl = sum.createDiv({ cls: "sss-section-title" });
    setIcon(sl.createSpan({ cls: "sss-section-icon" }), "sliders-horizontal");
    sl.createSpan({ text: "Advanced settings" });
    setIcon(sum.createSpan({ cls: "sss-chev" }), "chevron-down");
    sum.createDiv({ cls: "ssu-hint sss-adv-desc", text: "Executable paths, SS_HOME and configuration files." });
    const ab = adv.createDiv({ cls: "sss-adv-body" });
    this.row(ab, "Path to ss", "Absolute path of the ShadowSync client. Set automatically by ss open.")
      .control((c) => this.input(c, s.ssPath, "/usr/local/bin/ss", (v) => { s.ssPath = v.trim(); this.save(); }, true));
    this.row(ab, "SS_HOME", "Only if you keep your ShadowSync login somewhere non-default.")
      .control((c) => this.input(c, s.ssHome, "default", (v) => { s.ssHome = v.trim(); this.save(); }, true));
    this.settingsFileRow = ab.createDiv();

    const foot = el.createDiv({ cls: "sss-footer" });
    setIcon(foot.createSpan(), "shield-check");
    foot.createSpan({ text: "Machine-specific settings are never synchronized." });
  }

  section(el, icon, title, aside) {
    const sec = el.createDiv({ cls: "sss-section" });
    const h = sec.createDiv({ cls: "sss-section-head" });
    const t = h.createDiv({ cls: "sss-section-title", attr: { role: "heading", "aria-level": "3" } });
    setIcon(t.createSpan({ cls: "sss-section-icon" }), icon);
    t.createSpan({ text: title });
    if (aside) h.createSpan({ cls: "ssu-muted sss-aside", text: aside });
    return sec.createDiv({ cls: "sss-section-body" });
  }

  row(el, name, desc) {
    const r = el.createDiv({ cls: "sss-row" });
    const t = r.createDiv({ cls: "sss-row-text" });
    t.createDiv({ cls: "sss-row-name", text: name });
    if (desc) t.createDiv({ cls: "ssu-hint", text: desc });
    const c = r.createDiv({ cls: "sss-row-control" });
    return { el: r, control(f) { f(c); return this; } };
  }

  toggle(el, value, onChange) {
    const t = new ToggleComponent(el).setValue(!!value).onChange(onChange);
    t.toggleEl.addClass("sss-toggle");
    return t;
  }

  input(el, value, placeholder, onChange, live) {
    const t = new TextComponent(el).setValue(value || "").setPlaceholder(placeholder || "");
    t.inputEl.addClass("sss-input");
    if (live) t.onChange(onChange);
    else t.inputEl.addEventListener("change", () => onChange(t.getValue()));
    return t;
  }

  saved(el) {
    if (!el) return;
    el.empty();
    setIcon(el.createSpan(), "check");
    el.createSpan({ text: "Saved locally" });
    el.addClass("is-shown");
    window.setTimeout(() => el.removeClass("is-shown"), 2500);
  }

  async loadConfig(agentsEl, wsEl) {
    agentsEl.empty();
    wsEl.empty();
    agentsEl.createDiv({ cls: "ssu-loading", text: "Loading this machine's ss settings…" });
    let cfg;
    try {
      cfg = JSON.parse(await this.plugin.ss(["config", "--json"]));
    } catch (e) {
      agentsEl.empty();
      agentsEl.createDiv({ cls: "ssu-callout ssu-callout-bad", text: "Can't read this machine's ss settings: " + e.message.replace(/^ss: /, "") });
      this.workspace(wsEl, null);
      return;
    }
    agentsEl.empty();
    const agents = cfg.agents || {};
    for (const [name, label, icon] of [["claude", "Claude Code", "sparkles"], ["codex", "Codex", "code-2"]]) {
      this.agentCard(agentsEl, name, label, icon, agents[name] || {}, () => this.loadConfig(agentsEl, wsEl));
    }
    this.terminalCard(agentsEl, (agents.terminal || {}).shell || "", () => this.loadConfig(agentsEl, wsEl));
    this.workspace(wsEl, cfg);
    if (this.settingsFileRow) {
      this.settingsFileRow.empty();
      this.row(this.settingsFileRow, "Settings file", "Where ss keeps this machine's settings (ss config).")
        .control((c) => {
          c.createSpan({ cls: "ssu-mono sss-path", text: str(cfg.settings) });
          iconButton(c, "copy", "Copy path", () => copyText(str(cfg.settings), "Path"));
        });
    }
  }

  async run(args, savedEl, reload, id, input) {
    try {
      await (input === undefined ? this.plugin.ss(["config", ...args]) : this.plugin.ssInput(["config", ...args], input));
      if (id) this.flash = { id, until: Date.now() + 2500 };
      this.saved(savedEl);
      if (reload) reload();
      return true;
    } catch (e) {
      fail("Setting not saved", e);
      if (reload) reload();
      return false;
    }
  }

  card(el, id, icon, title, sub, badge) {
    const card = el.createDiv({ cls: "sss-card" + (this.open.has(id) ? " is-open" : "") });
    const head = card.createDiv({ cls: "sss-card-head", attr: { role: "button", tabindex: "0", "aria-expanded": String(this.open.has(id)) } });
    setIcon(head.createDiv({ cls: "sss-card-icon sss-card-icon-" + id }), icon);
    const t = head.createDiv({ cls: "sss-card-text" });
    t.createDiv({ cls: "sss-card-title", text: title });
    t.createDiv({ cls: "ssu-hint", text: sub });
    if (badge) head.createSpan({ cls: "ssu-badge ssu-badge-" + badge.tone, text: badge.text });
    setIcon(head.createSpan({ cls: "sss-chev" }), "chevron-down");
    const body = card.createDiv({ cls: "sss-card-body" });
    const flip = () => {
      const open = !card.hasClass("is-open");
      card.toggleClass("is-open", open);
      head.setAttr("aria-expanded", String(open));
      if (open) this.open.add(id); else this.open.delete(id);
    };
    head.addEventListener("click", flip);
    head.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); flip(); } });
    return body;
  }

  agentCard(el, name, label, icon, d, reload) {
    const key = ACTIONS[name].toggle;
    const args = Array.isArray(d.args) ? d.args.map(str) : [];
    const env = d.env && typeof d.env === "object" ? Object.keys(d.env).sort() : [];
    const custom = !!(d.bin || args.length || env.length);
    const sub = (d.bin ? path.basename(str(d.bin)) : name) + " · " + (custom ? "Custom configuration" : "Default configuration");
    const shown = this.plugin.settings[key];
    const body = this.card(el, name, icon, label, sub, shown ? { tone: "ok", text: "Enabled" } : { tone: "idle", text: "Hidden" });
    let savedEl;

    this.row(body, "Show in ribbon menu", "Always available in the command palette.")
      .control((c) => this.toggle(c, shown, (v) => { this.plugin.settings[key] = v; this.save(); reload(); }));
    this.row(body, "Executable", "Leave empty to use " + name + " from your PATH.")
      .control((c) => this.input(c, str(d.bin), name, (v) => this.run([name, "bin", ...(v.trim() ? [v.trim()] : [])], savedEl, reload, name)));
    this.row(body, "Default arguments", "Always passed first. What you type after ss " + name + " still wins.")
      .control((c) => this.input(c, shJoin(args), "e.g. --model opus", (v) => {
        const a = shSplit(v);
        if (a === null) return toast({ kind: "warn", title: "Unbalanced quotes", desc: "Close every quote in the arguments." });
        this.run([name, "args", ...a], savedEl, reload, name);
      }));

    const envSec = body.createDiv({ cls: "sss-env" });
    const eh = envSec.createDiv({ cls: "sss-env-head" });
    eh.createSpan({ cls: "sss-row-name", text: "Environment variables" });
    const add = eh.createEl("button", { cls: "ssu-link ssu-link-accent", text: "+ Add variable", attr: { type: "button" } });
    if (!env.length) envSec.createDiv({ cls: "ssu-hint", text: "No custom environment variables configured." });
    for (const k of env) {
      const r = envSec.createDiv({ cls: "sss-env-row" });
      r.createSpan({ cls: "ssu-mono", text: k });
      r.createSpan({ cls: "ssu-muted ssu-mono", text: "••••••••" });
      r.createSpan({ cls: "ssu-spacer" });
      const rm = r.createEl("button", { cls: "ssu-link", text: "Remove", attr: { type: "button" } });
      rm.addEventListener("click", () => this.run([name, "env", k + "="], savedEl, reload, name));
    }
    const form = envSec.createDiv({ cls: "sss-env-form is-hidden" });
    const n = new TextComponent(form).setPlaceholder("NAME");
    const v = new TextComponent(form).setPlaceholder("value");
    v.inputEl.type = "password";
    n.inputEl.addClass("sss-input"); v.inputEl.addClass("sss-input");
    const ok = form.createEl("button", { cls: "ssu-btn ssu-btn-sm ssu-primary", text: "Add", attr: { type: "button" } });
    const cancel = form.createEl("button", { cls: "ssu-btn ssu-btn-sm", text: "Cancel", attr: { type: "button" } });
    add.addEventListener("click", () => { form.removeClass("is-hidden"); n.inputEl.focus(); });
    cancel.addEventListener("click", () => { form.addClass("is-hidden"); n.setValue(""); v.setValue(""); });
    ok.addEventListener("click", () => {
      const k = n.getValue().trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || v.getValue() === "") return toast({ kind: "warn", title: "Name and value needed", desc: "A variable name like HTTPS_PROXY, and its value." });
      this.run([name, "env", k, "-"], savedEl, reload, name, v.getValue());
    });
    form.createDiv({ cls: "ssu-hint sss-env-note", text: "SS_* variables are set by ss itself." });

    const pre = body.createDiv({ cls: "sss-preview" });
    const ph = pre.createDiv({ cls: "sss-preview-head" });
    ph.createSpan({ cls: "ssu-muted", text: "Command preview" });
    const full = ph.createEl("button", { cls: "ssu-link", text: "Full command", attr: { type: "button" } });
    full.addEventListener("click", async () => {
      try {
        new TextModal(this.app, "ss " + name + " --dry-run", await this.plugin.ss([name, "--dry-run"])).open();
      } catch (e) {
        fail("Couldn't preview the command", e);
      }
    });
    const line = pre.createDiv({ cls: "sss-preview-line" });
    setIcon(line.createSpan({ cls: "ssu-muted" }), "terminal");
    line.createSpan({ cls: "ssu-mono", text: shJoin(["ss", name, ...args]) });

    const foot = body.createDiv({ cls: "sss-card-foot" });
    const reset = foot.createEl("button", { cls: "ssu-link", text: "Reset to defaults", attr: { type: "button" } });
    reset.addEventListener("click", () => {
      if (reset.dataset.armed) return this.run([name, "reset"], savedEl, reload, name);
      reset.dataset.armed = "1";
      reset.setText("Click again to reset " + label);
      reset.addClass("ssu-bad");
      window.setTimeout(() => { if (reset.isConnected) { delete reset.dataset.armed; reset.setText("Reset to defaults"); reset.removeClass("ssu-bad"); } }, 4000);
    });
    foot.createSpan({ cls: "ssu-spacer" });
    savedEl = foot.createSpan({ cls: "sss-saved", attr: { role: "status" } });
    if (this.flash && this.flash.id === name && Date.now() < this.flash.until) this.saved(savedEl);
  }

  terminalCard(el, shell, reload) {
    const body = this.card(el, "terminal", "terminal-square", "Hooked terminal", shell || "Login shell ($SHELL)");
    let savedEl;
    this.row(body, "Shell", "The zsh or bash the hooked terminal records.")
      .control((c) => {
        const dd = new DropdownComponent(c);
        dd.addOption("", "Login shell ($SHELL)");
        for (const p of ["/bin/zsh", "/bin/bash", "/opt/homebrew/bin/bash", "/usr/local/bin/bash", "/usr/bin/zsh", "/usr/bin/bash"]) {
          if (fs.existsSync(p)) dd.addOption(p, p);
        }
        if (shell && !Array.from(dd.selectEl.options).some((o) => o.value === shell)) dd.addOption(shell, shell);
        dd.selectEl.addClass("sss-select");
        dd.setValue(shell).onChange((v) => this.run(["terminal", "shell", ...(v ? [v] : [])], savedEl, reload, "terminal"));
      });
    const foot = body.createDiv({ cls: "sss-card-foot" });
    foot.createSpan({ cls: "ssu-spacer" });
    savedEl = foot.createSpan({ cls: "sss-saved", attr: { role: "status" } });
    if (this.flash && this.flash.id === "terminal" && Date.now() < this.flash.until) this.saved(savedEl);
  }

  workspace(el, cfg) {
    el.empty();
    const s = this.plugin.settings;
    if (cfg) {
      const dir = el.createDiv({ cls: "sss-stack" });
      dir.createDiv({ cls: "sss-row-name", text: "Engagement directory" });
      const line = dir.createDiv({ cls: "sss-inline" });
      const t = this.input(line, str(cfg.vaults_dir), "~/ShadowSync", (v) => { if (v.trim()) this.run(["vaults-dir", v.trim()], savedEl); });
      t.inputEl.addClass("sss-grow");
      iconButton(line, "folder-open", "Show in Finder", () => {
        try { require("electron").shell.openPath(config_expand(t.getValue().trim() || str(cfg.vaults_dir))); } catch { toast({ kind: "bad", title: "Can't open folders on this platform" }); }
      });
      const hint = dir.createDiv({ cls: "sss-inline" });
      hint.createSpan({ cls: "ssu-hint", text: "Default location for new engagements (ss open)." });
      hint.createSpan({ cls: "ssu-spacer" });
      const savedEl = hint.createSpan({ cls: "sss-saved", attr: { role: "status" } });
    }
    this.row(el, "Terminal application", "Where terminals, Claude Code and Codex open.")
      .control((c) => {
        const d = new DropdownComponent(c);
        if (Platform.isMacOS) d.addOption("Terminal", "Terminal").addOption("iTerm", "iTerm2");
        else if (Platform.isLinux) d.addOption("auto", "System default");
        d.addOption("custom", "Custom command");
        d.selectEl.addClass("sss-select");
        d.setValue(this.plugin.terminal()).onChange((v) => { s.terminal = v; this.save(); this.workspace(el, cfg); });
      });
    if (this.plugin.terminal() === "custom") {
      const r = el.createDiv({ cls: "sss-stack" });
      r.createDiv({ cls: "sss-row-name", text: "Custom terminal command" });
      const t = this.input(r, this.plugin.customCommand(), "wezterm start -- sh -c {cmd}", (v) => this.app.saveLocalStorage(CUSTOM_KEY, v), true);
      t.inputEl.addClass("sss-grow", "ssu-mono");
      r.createDiv({ cls: "ssu-hint", text: "{cmd} is replaced by a quoted shell script. Stored on this device only, never in the vault." });
    }
  }
}

function config_expand(p) {
  return p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p;
}

class TextModal extends Modal {
  constructor(app, title, text) {
    super(app);
    this.title = title;
    this.text = text;
  }
  onOpen() {
    this.titleEl.setText(this.title);
    this.contentEl.createEl("pre", { cls: "shadowsync-team" }).setText(this.text);
  }
  onClose() {
    this.contentEl.empty();
  }
}

function shSplit(line) {
  const out = [];
  let cur = "", has = false, q = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === q) q = "";
      else if (c === "\\" && q === '"' && i + 1 < line.length) cur += line[++i];
      else cur += c;
    } else if (c === "'" || c === '"') { q = c; has = true; }
    else if (c === "\\" && i + 1 < line.length) { cur += line[++i]; has = true; }
    else if (/\s/.test(c)) { if (has) out.push(cur); cur = ""; has = false; }
    else { cur += c; has = true; }
  }
  if (q) return null;
  if (has) out.push(cur);
  return out;
}

function shJoin(args) {
  return args.map((a) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : shq(a))).join(" ");
}

class UIModal extends Modal {
  constructor(app, icon, title, subtitle) {
    super(app);
    this.icon = icon;
    this.heading = title;
    this.subtitle = subtitle;
  }
  onOpen() {
    this.modalEl.addClass("shadowsync-ui", "shadowsync-modal");
    const theirs = [...this.modalEl.querySelectorAll(":scope > .modal-header-button, .modal-close-button")];
    for (const el of theirs) el.addClass("ssu-hidden-close");
    const head = this.contentEl.createDiv({ cls: "ssu-head" });
    head.createDiv({ cls: "ssu-logo", attr: { role: "img", "aria-label": "ShadowSync logo" } });
    const t = head.createDiv({ cls: "ssu-head-text" });
    t.createDiv({ cls: "ssu-title", text: this.heading });
    this.subEl = t.createDiv({ cls: "ssu-sub", text: this.subtitle || "" });
    const x = iconButton(head, "x", "Close", () => this.close());
    x.addClass("ssu-close");
    x.setAttr("tabindex", "-1");
    this.body = this.contentEl.createDiv({ cls: "ssu-body" });
    this.render();
    window.setTimeout(() => { const f = document.activeElement; if (f instanceof HTMLElement && this.modalEl.contains(f)) f.blur(); }, 0);
  }
  onClose() {
    this.closed = true;
    if (this.cleanup) this.cleanup();
    this.contentEl.empty();
  }
  render() {}
}

function iconButton(parent, icon, label, onClick) {
  const b = parent.createEl("button", { cls: "ssu-icon-btn", attr: { "aria-label": label, type: "button" } });
  setIcon(b, icon);
  setTooltip(b, label);
  b.addEventListener("click", onClick);
  return b;
}

function copyText(text, what) {
  navigator.clipboard.writeText(text).then(() => toast({ kind: "ok", title: what + " copied", timeout: 2500 }), () => toast({ kind: "bad", title: "Couldn't copy" }));
}

class StatusModal extends UIModal {
  constructor(app, plugin) {
    super(app, "shield", "Engagement status", "ShadowSync");
    this.plugin = plugin;
  }
  async render() {
    const b = this.body;
    b.empty();
    b.createDiv({ cls: "ssu-loading", text: "Loading…" });
    let st, raw;
    try {
      raw = await this.plugin.ss(["status", "--json"]);
      st = JSON.parse(raw);
      if (!st || typeof st !== "object") throw new Error("unexpected output from ss status");
    } catch (e) {
      if (this.closed) return;
      b.empty();
      b.createDiv({ cls: "ssu-callout ssu-callout-bad", text: "Can't read the status: " + e.message });
      return;
    }
    if (this.closed) return;
    b.empty();
    const eng = str(st.engagement), me = str(st.operator);
    this.subEl.setText("ShadowSync / " + eng);

    const view = this.plugin.syncState ? this.plugin.syncState.view : this.plugin.syncView(null);
    const line = b.createDiv({ cls: "ssu-syncline" });
    line.createSpan({ cls: "shadowsync-dot shadowsync-dot-" + view.tone });
    const label = view.tone === "ok" ? "Background sync running · up to date" : view.label;
    line.createSpan({ cls: "ssu-strong", text: label });
    line.createSpan({ cls: "ssu-spacer" });
    iconButton(line, "refresh-cw", "Refresh", () => this.render());
    if (view.tip) b.createDiv({ cls: "ssu-hint", text: view.tip });

    const owners = Array.isArray(st.owners) ? st.owners.filter((o) => o && typeof o === "object").map((o) => ({ op: str(o.operator) || "unknown", n: clampInt(o.files) })) : [];
    const total = clampInt(st.files);
    const mine = (owners.find((o) => o.op === me) || { n: 0 }).n;
    const stats = b.createDiv({ cls: "ssu-stats" });
    for (const [k, v] of [["Total files", total], ["Operators", owners.length], ["Your files", mine]]) {
      const c = stats.createDiv({ cls: "ssu-stat" });
      c.createDiv({ cls: "ssu-stat-label", text: k });
      c.createDiv({ cls: "ssu-stat-value", text: String(v) });
    }

    const rows = b.createDiv({ cls: "ssu-rows" });
    const row = (icon, k) => {
      const r = rows.createDiv({ cls: "ssu-row" });
      const l = r.createDiv({ cls: "ssu-row-key" });
      setIcon(l.createSpan({ cls: "ssu-row-icon" }), icon);
      l.createSpan({ text: k });
      return r.createDiv({ cls: "ssu-row-val" });
    };
    row("user", "Current operator").createSpan({ cls: "ssu-strong", text: me || "—" });
    const folder = str(st.folder);
    const fv = row("folder", "Local workspace");
    const parts = folder.split(/[\\/]/).filter(Boolean);
    const short = parts.length > 2 ? "…/" + parts.slice(-2).join("/") : folder;
    const fs_ = fv.createSpan({ cls: "ssu-mono", text: short });
    setTooltip(fs_, folder);
    iconButton(fv, "copy", "Copy path", () => copyText(folder, "Path"));
    iconButton(fv, "folder-open", "Open folder", () => this.plugin.openFolder());
    const dev = st.device && typeof st.device === "object" ? st.device : {};
    const states = { ok: ["Valid", "ssu-ok"], renewing: ["Renewing", "ssu-warn"], expired: ["Expired", "ssu-bad"], relink: ["Needs re-linking", "ssu-bad"], none: ["Not logged in", "ssu-bad"] };
    const [dText, dCls] = states[dev.state] || ["Unknown", "ssu-muted"];
    const dv = row("shield-check", "Device certificate");
    dv.createSpan({ cls: "ssu-badge ssu-badge-" + ({ "ssu-ok": "ok", "ssu-warn": "warn", "ssu-bad": "bad" }[dCls] || "idle"), text: dText });
    const until = Date.parse(str(dev.valid_until));
    if (until) {
      const d = rows.createDiv({ cls: "ssu-row-note", text: "Expires " + new Date(until).toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" }) + (dev.state === "ok" || dev.state === "renewing" ? " · Auto-renewal enabled" : "") });
      setTooltip(d, shortText(dev.text));
    } else if (dev.text) {
      rows.createDiv({ cls: "ssu-row-note", text: shortText(dev.text) });
    }

    const own = b.createDiv({ cls: "ssu-section" });
    const oh = own.createDiv({ cls: "ssu-section-head" });
    oh.createSpan({ cls: "ssu-section-title", text: "File ownership" });
    oh.createSpan({ cls: "ssu-muted", text: total + " files" });
    const sum = owners.reduce((a, o) => a + o.n, 0) || 1;
    const bar = own.createDiv({ cls: "ssu-stack" });
    owners.forEach((o, i) => {
      const seg = bar.createDiv({ cls: "ssu-stack-seg " + (o.op === me ? "is-me" : "is-other-" + (i % 3)) });
      seg.style.width = (o.n / sum) * 100 + "%";
      setTooltip(seg, o.op + ": " + o.n + " files");
    });
    const list = own.createDiv({ cls: "ssu-owners" });
    const shown = owners.slice(0, 8);
    for (const o of shown) {
      const li = list.createDiv({ cls: "ssu-owner" });
      li.createDiv({ cls: "ssu-avatar" + (o.op === me ? " is-me" : ""), text: o.op.slice(0, 1).toUpperCase() });
      const n = li.createDiv({ cls: "ssu-owner-name" });
      const top = n.createDiv();
      top.createSpan({ cls: "ssu-strong", text: o.op });
      if (o.op === me) top.createSpan({ cls: "ssu-muted", text: " (you)" });
      n.createDiv({ cls: "ssu-hint", text: ((o.n / sum) * 100).toFixed(1) + "% of engagement files" });
      li.createDiv({ cls: "ssu-strong", text: o.n + " files" });
    }
    if (owners.length > shown.length) list.createDiv({ cls: "ssu-hint", text: "and " + (owners.length - shown.length) + " more" });

    const foot = b.createDiv({ cls: "ssu-foot" });
    const rawLink = foot.createEl("button", { cls: "ssu-link", attr: { type: "button" } });
    setIcon(rawLink.createSpan(), "terminal");
    rawLink.createSpan({ text: "View raw output" });
    let pre;
    rawLink.addEventListener("click", async () => {
      if (pre) { pre.remove(); pre = null; return; }
      pre = b.createEl("pre", { cls: "ssu-raw", text: "Loading…" });
      try { if (pre) pre.setText(await this.plugin.ss(["status"])); } catch (e) { if (pre) pre.setText(e.message); }
    });
    foot.createSpan({ cls: "ssu-spacer" });
    const log = foot.createEl("button", { cls: "ssu-btn", text: "View sync log", attr: { type: "button" } });
    log.addEventListener("click", () => { this.close(); this.plugin.showSyncLog(); });
    const done = foot.createEl("button", { cls: "ssu-btn ssu-primary", text: "Done", attr: { type: "button" } });
    done.addEventListener("click", () => this.close());
  }
}

function parseLogLine(line) {
  const kv = {};
  const re = /(\w+)=("(?:[^"\\]|\\.)*"|\S*)/g;
  let m;
  while ((m = re.exec(line))) {
    let v = m[2];
    if (v.startsWith('"')) { try { v = JSON.parse(v); } catch { v = v.slice(1, -1); } }
    kv[m[1]] = v;
  }
  if (kv.msg !== undefined) {
    const t = Date.parse(kv.time);
    const extra = Object.keys(kv).filter((k) => !["time", "level", "msg"].includes(k)).map((k) => k + "=" + kv[k]);
    return { time: t || 0, level: (kv.level || "INFO").toUpperCase(), msg: String(kv.msg), extra, raw: line };
  }
  const h = /^(\d\d:\d\d:\d\d)\s+(.*)$/.exec(line);
  return { time: 0, clock: h ? h[1] : "", level: "INFO", msg: h ? h[2] : line, extra: [], raw: line };
}

function describe(msg) {
  let m = /^sync: pulled (\d+), pushed (\d+), deleted (\d+), merged (\d+), conflicts (\d+), reverted (\d+), skipped (\d+)$/.exec(msg);
  if (m) {
    const [pulled, pushed, deleted, merged, conflicts, reverted, skipped] = m.slice(1).map(Number);
    const chips = [
      { text: "↓ " + pulled + " pulled", cls: pulled ? "ssu-ok" : "ssu-muted" },
      { text: "↑ " + pushed + " pushed", cls: pushed ? "ssu-accent" : "ssu-muted" },
    ];
    if (deleted) chips.push({ text: deleted + " deleted", cls: "ssu-muted" });
    if (merged) chips.push({ text: merged + " merged", cls: "ssu-info" });
    if (conflicts) chips.push({ text: conflicts + " conflict" + (conflicts > 1 ? "s" : ""), cls: "ssu-warn" });
    if (reverted) chips.push({ text: reverted + " reverted", cls: "ssu-warn" });
    if (skipped) chips.push({ text: skipped + " skipped", cls: "ssu-warn" });
    return { title: "Sync completed", chips };
  }
  if (msg === "live updates on") return { title: "Live updates enabled", chips: [] };
  if ((m = /^live updates (lost|off) \((.*)\)/.exec(msg))) return { title: m[1] === "lost" ? "Live updates lost, polling" : "Live updates off, polling only", chips: [], detail: m[2] };
  if ((m = /^sync error \(retrying in ([^)]+)\): (.*)$/s.exec(msg))) return { title: "Sync failed, retrying in " + m[1], chips: [], detail: m[2] };
  if ((m = /^sync: waiting for (\d+) file\(s\) to settle$/.exec(msg))) return { title: "Waiting for " + m[1] + " file" + (m[1] === "1" ? "" : "s") + " to stop changing", chips: [] };
  if ((m = /^certificate renewal failed \(retrying in ([^)]+)\): (.*)$/s.exec(msg))) return { title: "Certificate renewal failed, retrying in " + m[1], chips: [], detail: m[2] };
  const t = msg.replace(/^sync: /, "");
  return { title: t.length > 140 ? t.slice(0, 140) + "…" : t.charAt(0).toUpperCase() + t.slice(1), chips: [], detail: t.length > 140 ? t : "" };
}

const LEVELS = { DEBUG: "ssu-muted", INFO: "ssu-info", WARN: "ssu-warn", ERROR: "ssu-bad" };

class ActivityModal extends UIModal {
  constructor(app, plugin) {
    super(app, "activity", "Sync activity", "");
    this.plugin = plugin;
    this.mode = "formatted";
    this.level = "all";
    this.autoScroll = true;
    this.open_ = new Set();
  }
  onOpen() {
    super.onOpen();
    const eng = path.basename(this.plugin.vaultPath() || "");
    this.subEl.setText(eng + " · sync log");
    watchState(this, "sync.log");
  }
  render() {
    const b = this.body;
    b.empty();
    const bar = b.createDiv({ cls: "ssu-toolbar" });
    this.liveEl = bar.createSpan({ cls: "ssu-live" });
    bar.createSpan({ cls: "ssu-spacer" });
    const sel = bar.createEl("select", { cls: "ssu-select dropdown", attr: { "aria-label": "Log level" } });
    for (const [k, t] of [["all", "All levels"], ["warn", "Warnings and errors"], ["error", "Errors"]]) sel.createEl("option", { value: k, text: t });
    sel.value = this.level;
    sel.addEventListener("change", () => { this.level = sel.value; this.paint(); });
    const seg = bar.createDiv({ cls: "ssu-segmented", attr: { role: "group", "aria-label": "View" } });
    for (const [k, t] of [["formatted", "Formatted"], ["raw", "Raw"]]) {
      const x = seg.createEl("button", { text: t, attr: { type: "button", "aria-pressed": String(this.mode === k) } });
      x.addEventListener("click", () => { this.mode = k; this.render(); });
    }
    iconButton(bar, "copy", "Copy the log", () => copyText((this.lines || []).join("\n"), "Log"));
    this.listEl = b.createDiv({ cls: this.mode === "raw" ? "ssu-log ssu-log-raw" : "ssu-log" });
    this.listEl.addEventListener("scroll", () => {
      const el = this.listEl;
      this.autoScroll = el.scrollTop + el.clientHeight >= el.scrollHeight - 8;
      this.paintFoot();
    });
    this.footEl = b.createDiv({ cls: "ssu-foot ssu-foot-small" });
    this.load();
  }
  async load() {
    if (this.closed) return;
    this.lines = (await this.plugin.readLogTail()) || [];
    if (!this.closed) this.paint();
  }
  paint() {
    const el = this.listEl;
    if (!el) return;
    const running = this.plugin.syncRunning();
    this.liveEl.empty();
    this.liveEl.createSpan({ cls: "shadowsync-dot shadowsync-dot-" + (running ? "ok" : "idle") });
    this.liveEl.createSpan({ text: running ? "Live" : "Sync not running", cls: running ? "ssu-ok" : "ssu-muted" });
    el.empty();
    const recs = this.lines.map(parseLogLine).filter((r) =>
      this.level === "all" || (this.level === "warn" ? r.level === "WARN" || r.level === "ERROR" : r.level === "ERROR"));
    this.count = recs.length;
    if (!recs.length) {
      el.createDiv({ cls: "ssu-empty", text: this.lines.length ? "No entries at this level." : "No sync activity yet." });
    } else if (this.mode === "raw") {
      el.createEl("pre", { text: recs.map((r) => r.raw).join("\n") });
    } else {
      const head = el.createDiv({ cls: "ssu-log-row ssu-log-head" });
      for (const h of ["Timestamp", "Level", "Event", ""]) head.createDiv({ text: h });
      recs.forEach((r, i) => {
        const d = describe(r.msg);
        const key = r.raw;
        const row = el.createDiv({ cls: "ssu-log-row" });
        const ts = r.time ? new Date(r.time) : null;
        row.createDiv({ cls: "ssu-mono ssu-muted", text: ts ? ts.toLocaleTimeString([], { hour12: false }) + "." + String(ts.getMilliseconds()).padStart(3, "0") : r.clock || "" });
        row.createDiv({ cls: "ssu-level " + (LEVELS[r.level] || "ssu-muted"), text: r.level });
        const ev = row.createDiv({ cls: "ssu-event" });
        ev.createDiv({ text: d.title });
        if (d.chips.length) {
          const c = ev.createDiv({ cls: "ssu-chips" });
          for (const ch of d.chips) c.createSpan({ cls: "ssu-chip " + ch.cls, text: ch.text });
        }
        const more = d.detail || r.extra.length;
        const tog = row.createDiv({ cls: "ssu-chev" });
        const det = el.createDiv({ cls: "ssu-log-detail" });
        if (d.detail) det.createDiv({ text: d.detail });
        for (const x of r.extra) det.createDiv({ cls: "ssu-mono", text: x });
        det.createDiv({ cls: "ssu-mono ssu-muted", text: r.raw });
        const set = (open) => { det.toggleClass("is-open", open); tog.empty(); setIcon(tog, open ? "chevron-up" : "chevron-down"); };
        set(this.open_.has(key));
        row.addClass("is-clickable");
        row.setAttr("tabindex", "0");
        row.setAttr("role", "button");
        row.setAttr("aria-expanded", String(this.open_.has(key)));
        const flip = () => {
          const open = !this.open_.has(key);
          if (open) this.open_.add(key); else this.open_.delete(key);
          set(open);
          row.setAttr("aria-expanded", String(open));
        };
        row.addEventListener("click", flip);
        row.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); flip(); } });
        if (!more) tog.addClass("is-faint");
      });
    }
    if (this.autoScroll) el.scrollTop = el.scrollHeight;
    this.paintFoot();
  }
  paintFoot() {
    if (!this.footEl) return;
    this.footEl.empty();
    this.footEl.createSpan({ cls: "ssu-muted", text: (this.count || 0) + " entr" + (this.count === 1 ? "y" : "ies") + " (last " + LOG_TAIL_LINES + " lines)" });
    this.footEl.createSpan({ cls: "ssu-spacer" });
    const a = this.footEl.createEl("button", { cls: "ssu-link" + (this.autoScroll ? " is-on" : ""), attr: { type: "button", "aria-pressed": String(this.autoScroll) } });
    setIcon(a.createSpan(), "arrow-down-to-line");
    a.createSpan({ text: "Auto-scroll" });
    a.addEventListener("click", () => {
      this.autoScroll = !this.autoScroll;
      if (this.autoScroll) this.listEl.scrollTop = this.listEl.scrollHeight;
      this.paintFoot();
    });
  }
}

function sevChip(parent, sev) {
  return parent.createSpan({ cls: "ssu-badge ssu-sev ssu-sev-" + sev, text: sev.charAt(0).toUpperCase() + sev.slice(1) });
}

class BroadcastsModal extends UIModal {
  constructor(app, plugin) {
    super(app, "megaphone", "Team broadcasts", "");
    this.plugin = plugin;
    this.kind = "all";
    this.seenAtOpen = plugin.seenId();
  }
  onOpen() {
    super.onOpen();
    watchState(this, INBOX_META);
  }
  render() {
    const b = this.body;
    b.empty();
    const bar = b.createDiv({ cls: "ssu-toolbar" });
    const seg = bar.createDiv({ cls: "ssu-segmented", attr: { role: "group", "aria-label": "Kind" } });
    for (const [k, t] of [["all", "All"], ["finding", "Findings"], ["data", "Data"], ["note", "Notes"]]) {
      const x = seg.createEl("button", { text: t, attr: { type: "button", "aria-pressed": String(this.kind === k) } });
      x.addEventListener("click", () => {
        this.kind = k;
        for (const y of seg.querySelectorAll("button")) y.setAttr("aria-pressed", String(y === x));
        this.paint();
      });
    }
    bar.createSpan({ cls: "ssu-spacer" });
    this.liveEl = bar.createSpan({ cls: "ssu-live" });
    this.noticeEl = b.createDiv({ cls: "ssu-notices" });
    this.listEl = b.createDiv({ cls: "ssu-bc-list", attr: { role: "list" } });
    this.footEl = b.createDiv({ cls: "ssu-foot" });
    this.load();
  }
  async load() {
    if (this.closed) return;
    const [inbox, ident, role] = await Promise.all([this.plugin.loadInbox(), this.plugin.identity(), this.plugin.role()]);
    if (this.closed) return;
    this.plugin.markSeen(inbox.latest);
    const meta = inbox.meta;
    const running = this.plugin.syncRunning();
    const stamp = [inbox.key, inbox.latest, meta ? meta.supported : "", running, ident.op, role].join("|");
    if (stamp === this.stamp) return;
    this.stamp = stamp;
    this.items = inbox.items;
    this.meta = meta;
    this.me = ident.op;
    this.role = role;
    this.subEl.setText(ident.eng + " · last " + BC_DAYS + " days");
    this.paint();
  }
  paint() {
    const el = this.listEl;
    if (!el || !this.items) return;
    const f = document.activeElement;
    const focusId = f instanceof HTMLElement && this.modalEl.contains(f) && f.dataset.id ? f.dataset.id : "";

    const running = this.plugin.syncRunning();
    const unsupported = !!this.meta && !this.meta.supported;
    this.liveEl.empty();
    const tone = unsupported || !running ? "idle" : "ok";
    this.liveEl.createSpan({ cls: "shadowsync-dot shadowsync-dot-" + tone });
    this.liveEl.createSpan({ text: unsupported ? "Unavailable" : running ? "Live" : "Sync not running", cls: tone === "ok" ? "ssu-ok" : "ssu-muted" });

    this.noticeEl.empty();
    if (unsupported) {
      this.noticeEl.createDiv({ cls: "ssu-callout ssu-callout-muted", text: "The server doesn't support broadcasts yet. They appear here once it is updated." });
    } else if (!running) {
      const c = this.noticeEl.createDiv({ cls: "ssu-callout ssu-callout-muted ssu-callout-row" });
      c.createSpan({ text: "Background sync isn't running, so new broadcasts won't arrive." });
      c.createSpan({ cls: "ssu-spacer" });
      const start = c.createEl("button", { cls: "ssu-btn ssu-btn-sm", text: "Start sync", attr: { type: "button", "data-id": "start-sync" } });
      start.addEventListener("click", () => {
        this.plugin.startSync(false);
        start.disabled = true;
        window.setTimeout(() => { this.stamp = ""; this.load(); }, 3000);
      });
    }

    el.empty();
    const since = Date.now() - BC_DAYS * 86400000;
    const recent = this.items.filter((it) => !it.ts || it.ts >= since);
    const kinded = recent.filter((it) => this.kind === "all" || it.kind === this.kind).reverse();
    const shown = kinded.slice(0, 300).concat(kinded.slice(300).filter((it) => sevRank(it.sev) >= sevRank("high")).slice(0, 100));
    if (!shown.length) {
      const e = el.createDiv({ cls: "ssu-empty ssu-bc-empty" });
      setIcon(e.createDiv({ cls: "ssu-empty-icon" }), "megaphone");
      e.createDiv({ cls: "ssu-strong", text: this.kind === "all" ? "No broadcasts in the last " + BC_DAYS + " days" : "No " + (this.kind === "data" ? "data" : this.kind + "s") + " in the last " + BC_DAYS + " days" });
      e.createDiv({ cls: "ssu-hint", text: "Findings, data and notes your team and its agents send show up here." });
    }
    for (const it of shown) {
      const row = el.createDiv({ cls: "ssu-bc ssu-bc-" + it.sev, attr: { role: "listitem" } });
      if (this.seenAtOpen >= 0 && it.id > this.seenAtOpen && !this.plugin.isLocalOwn(it, this.me)) row.addClass("is-new");
      const top = row.createDiv({ cls: "ssu-bc-top" });
      sevChip(top, it.sev);
      const k = top.createSpan({ cls: "ssu-bc-kind" });
      setIcon(k.createSpan({ cls: "ssu-bc-kind-icon" }), BC_KIND_ICON[it.kind]);
      k.createSpan({ text: BC_KIND_LABEL[it.kind] });
      if (row.hasClass("is-new")) top.createSpan({ cls: "ssu-bc-new", text: "New" });
      top.createSpan({ cls: "ssu-spacer" });
      const who = top.createSpan({ cls: "ssu-bc-who" });
      who.createSpan({ cls: it.op === this.me ? "ssu-accent" : "", text: bcWho(it, this.me) });
      if (it.ts) {
        const w = who.createSpan({ text: " · " + bcWhen(it.ts) });
        setTooltip(w, new Date(it.ts).toLocaleString() + " · #" + it.id);
      }
      row.createDiv({ cls: "ssu-bc-title", text: it.title });
      if (it.body) row.createDiv({ cls: "ssu-bc-body", text: it.body });
      if (it.path) {
        const exists = !!this.plugin.noteFile(it.path);
        const a = row.createEl("button", { cls: "ssu-link ssu-bc-path" + (exists ? "" : " is-missing"), attr: { type: "button", "data-id": "path-" + it.id } });
        setIcon(a.createSpan(), exists ? "file-text" : "file-question");
        a.createSpan({ cls: "ssu-mono", text: it.path });
        setTooltip(a, exists ? "Open the note (Ctrl/Cmd-click: in a new tab)" : "Not a note in this vault (yet)");
        a.addEventListener("click", (e) => {
          this.plugin.openNote(it.path, Keymap.isModEvent(e));
          if (exists) this.close();
        });
      }
    }

    const ft = this.footEl;
    ft.empty();
    ft.createSpan({ cls: "ssu-hint", text: recent.length + " broadcast" + (recent.length === 1 ? "" : "s") + " in the last " + BC_DAYS + " days" });
    ft.createSpan({ cls: "ssu-spacer" });
    if (this.role === "viewer") {
      ft.createSpan({ cls: "ssu-hint", text: "Viewers can read broadcasts but not send them." });
    } else {
      const send = ft.createEl("button", { cls: "ssu-btn ssu-primary", attr: { type: "button", "data-id": "compose" } });
      setIcon(send.createSpan({ cls: "ssu-btn-icon" }), "send");
      send.createSpan({ text: "Broadcast to team…" });
      send.addEventListener("click", () => { this.close(); this.plugin.composeBroadcast(); });
    }

    if (focusId) {
      const back = this.modalEl.querySelector('[data-id="' + focusId + '"]');
      if (back instanceof HTMLElement) back.focus();
    }
  }
}

class ComposeModal extends UIModal {
  constructor(app, plugin, notePath) {
    super(app, "send", "Broadcast to team", "");
    this.plugin = plugin;
    this.notePath = notePath;
    this.kind = "finding";
  }
  onOpen() {
    super.onOpen();
    this.plugin.identity().then((id) => { if (!this.closed) this.subEl.setText("Everyone on " + id.eng + " and their agents will see this."); });
    if (this.scope) this.scope.register(["Mod"], "Enter", (e) => { e.preventDefault(); this.send(); return false; });
    window.setTimeout(() => { if (!this.closed && this.titleIn && !this.viewer) this.titleIn.focus(); }, 10);
  }
  render() {
    const b = this.body;
    b.empty();
    b.addClass("ssu-form");
    this.viewerEl = b.createDiv({ cls: "ssu-callout ssu-callout-muted is-hidden" });

    const live = b.createDiv({ cls: "ssu-sr-only", attr: { "aria-live": "polite" } });
    const field = (label, id, max, optional) => {
      const f = b.createDiv({ cls: "ssu-field" });
      const h = f.createDiv({ cls: "ssu-field-head" });
      const l = h.createEl("label", { cls: "ssu-label", text: label, attr: { for: id } });
      if (optional) l.createSpan({ cls: "ssu-muted ssu-optional", text: " optional" });
      const n = max ? h.createSpan({ cls: "ssu-count", attr: { id: id + "-count" } }) : null;
      return { f, n };
    };
    const counter = (input, n, max, what) => {
      input.setAttr("aria-describedby", n.id);
      let said = "";
      const upd = () => {
        const len = Array.from(input.value).length;
        n.setText(len + "/" + max);
        n.toggleClass("is-over", len > max);
        const left = max - len;
        const msg = left <= 10 ? (left >= 0 ? left + " characters left in the " + what : what + " is " + -left + " characters too long") : "";
        if (msg !== said) { said = msg; if (msg) live.setText(msg); }
      };
      input.addEventListener("input", () => { upd(); this.disarm(); });
      upd();
    };

    const t = field("Title", "ssu-bc-title", BC_TITLE_MAX);
    this.titleIn = t.f.createEl("input", { cls: "ssu-input", attr: { id: "ssu-bc-title", type: "text", maxlength: String(BC_TITLE_MAX), placeholder: "SQLi in /api/orders", spellcheck: "true", autocomplete: "off" } });
    counter(this.titleIn, t.n, BC_TITLE_MAX, "title");

    const d = field("Details", "ssu-bc-body", BC_BODY_MAX, true);
    this.bodyIn = d.f.createEl("textarea", { cls: "ssu-textarea", attr: { id: "ssu-bc-body", rows: "4", placeholder: "What you found or have, and what it means for the others. The note has the rest." } });
    counter(this.bodyIn, d.n, BC_BODY_MAX, "details");

    const grid = b.createDiv({ cls: "ssu-field-grid" });
    const kf = grid.createDiv({ cls: "ssu-field" });
    kf.createDiv({ cls: "ssu-label", text: "Kind", attr: { id: "ssu-bc-kind" } });
    this.kindSeg = kf.createDiv({ cls: "ssu-segmented ssu-segmented-fill", attr: { role: "group", "aria-labelledby": "ssu-bc-kind" } });
    for (const k of BC_KINDS) {
      const x = this.kindSeg.createEl("button", { text: BC_KIND_LABEL[k], attr: { type: "button", "aria-pressed": String(this.kind === k) } });
      x.addEventListener("click", () => {
        this.kind = k;
        for (const y of this.kindSeg.querySelectorAll("button")) y.setAttr("aria-pressed", String(y === x));
      });
    }
    const sf = grid.createDiv({ cls: "ssu-field" });
    sf.createEl("label", { cls: "ssu-label", text: "Severity", attr: { for: "ssu-bc-sev" } });
    this.sevIn = sf.createEl("select", { cls: "ssu-select dropdown", attr: { id: "ssu-bc-sev" } });
    for (const s of BC_SEVS) this.sevIn.createEl("option", { value: s, text: cap(s) });
    this.sevIn.value = "info";

    const p = field("Linked note", "ssu-bc-path", 0, true);
    this.pathIn = p.f.createEl("input", { cls: "ssu-input ssu-mono", attr: { id: "ssu-bc-path", type: "text", maxlength: String(BC_PATH_MAX), placeholder: "facts/findings/sqli-orders.md", autocomplete: "off", spellcheck: "false", "aria-describedby": "ssu-bc-path-hint" } });
    this.pathIn.value = this.notePath || "";
    p.f.createDiv({ cls: "ssu-hint", attr: { id: "ssu-bc-path-hint" }, text: this.notePath ? "The note open now. Teammates get a link to it." : "The vault note with the details. Teammates get a link to it." });

    const hint = b.createDiv({ cls: "ssu-callout ssu-callout-warn ssu-callout-icon" });
    setIcon(hint.createSpan({ cls: "ssu-callout-glyph" }), "shield-alert");
    hint.createSpan({ text: "Write the note first. Never put secrets here: point to the facts/credentials page." });

    this.secretEl = b.createDiv({ cls: "ssu-callout ssu-callout-bad ssu-callout-icon is-hidden", attr: { role: "alert" } });
    this.errEl = b.createDiv({ cls: "ssu-callout ssu-callout-bad is-hidden", attr: { role: "alert" } });

    const foot = b.createDiv({ cls: "ssu-foot" });
    this.keyHint = foot.createSpan({ cls: "ssu-hint", text: (Platform.isMacOS ? "⌘" : "Ctrl") + "+Enter to send" });
    foot.createSpan({ cls: "ssu-spacer" });
    this.cancelBtn = foot.createEl("button", { cls: "ssu-btn", text: "Cancel", attr: { type: "button" } });
    this.cancelBtn.addEventListener("click", () => this.close());
    this.sendBtn = foot.createEl("button", { cls: "ssu-btn ssu-primary", attr: { type: "button" } });
    setIcon(this.sendBtn.createSpan({ cls: "ssu-btn-icon" }), "send");
    this.sendLabel = this.sendBtn.createSpan({ text: "Send broadcast" });
    this.sendBtn.addEventListener("click", () => this.send());

    this.plugin.role().then((role) => { if (!this.closed && role === "viewer") this.setViewer(); });
  }
  setViewer() {
    this.viewer = true;
    this.viewerEl.setText("You're a viewer on this engagement: viewers can read broadcasts but not send them.");
    this.viewerEl.removeClass("is-hidden");
    for (const x of [this.titleIn, this.bodyIn, this.sevIn, this.pathIn, this.sendBtn, ...this.kindSeg.querySelectorAll("button")]) x.disabled = true;
    this.cancelBtn.setText("Close");
    this.keyHint.addClass("is-hidden");
  }
  error(msg) {
    this.errEl.setText(msg);
    this.errEl.toggleClass("is-hidden", !msg);
  }
  disarm() {
    if (!this.secretOk) return;
    this.secretOk = false;
    this.secretEl.addClass("is-hidden");
    if (!this.busy) this.sendLabel.setText("Send broadcast");
  }
  async send() {
    if (this.busy || this.viewer || this.closed) return;
    const title = this.titleIn.value.replace(/\s+/g, " ").trim();
    const body = this.bodyIn.value.replace(/\r\n?/g, "\n").trim();
    const notePath = this.pathIn.value.trim();
    if (!title) { this.error("A title is needed."); this.titleIn.focus(); return; }
    if (Array.from(title).length > BC_TITLE_MAX) return this.error("The title is longer than " + BC_TITLE_MAX + " characters.");
    if (Array.from(body).length > BC_BODY_MAX) return this.error("The details are longer than " + BC_BODY_MAX + " characters: put them in the note.");
    if (notePath && (path.isAbsolute(notePath) || notePath.split("/").includes(".."))) return this.error("The linked note must be a path inside the vault, like facts/findings/x.md.");
    this.error("");
    if (LIKELY_SECRET.test(title + "\n" + body) && !this.secretOk) {
      this.secretOk = true;
      this.secretEl.empty();
      setIcon(this.secretEl.createSpan({ cls: "ssu-callout-glyph" }), "octagon-alert");
      this.secretEl.createSpan({ text: "This looks like a secret (a key, hash or password). Broadcasts reach every teammate and their agents. Send anyway?" });
      this.secretEl.removeClass("is-hidden");
      this.sendLabel.setText("Send anyway");
      return;
    }
    this.busy = true;
    this.sendBtn.disabled = true;
    this.sendLabel.setText("Sending…");
    try {
      const r = await this.plugin.sendBroadcast({ kind: this.kind, sev: BC_SEVS.includes(this.sevIn.value) ? this.sevIn.value : "info", path: notePath, title, body });
      this.close();
      toast({ kind: "ok", title: "Broadcast sent", desc: (r.id ? "#" + r.id + " to " + r.eng + ". " : "") + "Your teammates and their agents see it.", actions: [{ label: "View all", run: () => this.plugin.showBroadcasts() }] });
    } catch (e) {
      const msg = e.killed ? "May not have been sent. Check Team broadcasts before retrying." : "Not sent: " + e.message.replace(/^ss: /, "");
      if (this.closed) return toast({ kind: "bad", title: e.killed ? "Broadcast may not have been sent" : "Broadcast not sent", desc: e.killed ? "Check Team broadcasts before retrying." : e.message.replace(/^ss: /, "") });
      this.error(msg);
      this.busy = false;
      this.sendBtn.disabled = false;
      this.sendLabel.setText(this.secretOk ? "Send anyway" : "Send broadcast");
    }
  }
}

class HooksModal extends UIModal {
  constructor(app, plugin, what) {
    super(app, "shield", "ShadowSync hooks", ACTIONS[what].title);
    this.plugin = plugin;
    this.what = what;
    this.agent = ACTIONS[what].title;
    this.state = "required";
    this.retry = false;
    this.gen = 0;
    this.cleanup = () => this.stop();
  }
  stop() {
    this.gen++;
    window.clearTimeout(this.pollTimer);
    window.clearTimeout(this.doneTimer);
    this.pollTimer = this.doneTimer = null;
  }
  render() {
    const b = this.body;
    b.empty();
    b.addClass("ssu-hooks");
    const stage = b.createDiv({ cls: "ssu-stage", attr: { role: "status", "aria-live": "polite" } });
    if (this.state === "success") {
      setIcon(stage.createDiv({ cls: "ssu-success-ring", attr: { "aria-hidden": "true" } }), "check");
      stage.createDiv({ cls: "ssu-stage-title", text: "Hooks authorized" });
      stage.createDiv({ cls: "ssu-stage-text", text: this.agent + " is ready." });
      return;
    }
    const button = (parent, text, icon, onClick) => {
      const x = parent.createEl("button", { cls: icon ? "ssu-btn ssu-primary" : "ssu-btn", attr: { type: "button" } });
      if (icon) setIcon(x.createSpan({ cls: "ssu-btn-icon" }), icon);
      x.createSpan({ text });
      x.addEventListener("click", onClick);
      return x;
    };
    if (this.state === "waiting") {
      stage.createDiv({ cls: "ssu-spinner", attr: { "aria-hidden": "true" } });
      stage.createDiv({ cls: "ssu-stage-title", text: "Waiting for approval" });
      const p = stage.createDiv({ cls: "ssu-stage-text" });
      const [pre, key, post] = HOOK_AGENTS[this.what].hint;
      p.createSpan({ text: pre });
      p.createEl("strong", { text: key });
      p.createSpan({ text: post });
      const f = b.createDiv({ cls: "ssu-foot" });
      f.createSpan({ cls: "ssu-spacer" });
      button(f, "Cancel", null, () => this.close());
      return;
    }
    setIcon(stage.createDiv({ cls: "ssu-shield", attr: { "aria-hidden": "true" } }), "shield");
    stage.createDiv({ cls: "ssu-stage-title", text: "Hooks not authorized" });
    stage.createDiv({ cls: "ssu-stage-text", text: "Approve ShadowSync's hooks in " + this.agent + " so it gets team broadcasts and the session briefing." });
    if (this.retry) {
      const c = b.createDiv({ cls: "ssu-callout ssu-callout-warn ssu-callout-icon", attr: { role: "alert" } });
      setIcon(c.createSpan({ cls: "ssu-callout-glyph" }), "shield-alert");
      c.createSpan({ text: "Not approved yet. Try again." });
    }
    const f = b.createDiv({ cls: "ssu-foot" });
    f.createSpan({ cls: "ssu-spacer" });
    button(f, "Cancel", null, () => this.close());
    const go = button(f, "Set up hooks", "shield-check", () => {
      go.disabled = true;
      this.start();
    });
    const note = b.createDiv({ cls: "ssu-hint ssu-hooks-note" });
    setIcon(note.createSpan({ cls: "ssu-hooks-note-icon" }), "lock");
    note.createSpan({ text: "Approval is stored on this device." });
  }
  start() {
    if (this.state !== "required" || this.closed) return;
    this.stop();
    this.retry = false;
    this.state = "waiting";
    this.render();
    const gen = this.gen;
    const until = Date.now() + HOOKS_WAIT_MS;
    const tick = async () => {
      const ok = await this.plugin.hooksAuthorized(this.what);
      if (gen !== this.gen || this.closed) return;
      if (ok === true) return this.done();
      if (Date.now() >= until) {
        this.stop();
        this.retry = true;
        this.state = "required";
        return this.render();
      }
      this.pollTimer = window.setTimeout(tick, HOOKS_POLL_MS);
    };
    this.pollTimer = window.setTimeout(tick, HOOKS_POLL_MS);
    this.plugin.launch(this.what, true);
  }
  done() {
    this.stop();
    this.state = "success";
    this.render();
    this.doneTimer = window.setTimeout(() => this.close(), HOOKS_DONE_MS);
  }
}
