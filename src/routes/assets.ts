import { Hono } from "hono";
import type { AppEnv } from "../env";
import { IMAGE_MAX_BYTES } from "../ops/spec";
import { APPLE_TOUCH_ICON, BADGE_96, ICON_192, ICON_512, ICON_MASKABLE_512 } from "./icons";

export const assets = new Hono<AppEnv>();

export const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#1f6f5c"/><path d="M18 16h14c11 0 18 6.5 18 16s-7 16-18 16H18z" fill="none" stroke="#fff" stroke-width="6" stroke-linejoin="round"/><circle cx="32" cy="32" r="5" fill="#f4c95d"/></svg>`;

const CSS = `
:root {
  --bg: #f7f7f5; --surface: #fff; --text: #1d1f1e; --muted: #67706c; --border: #dfe2df;
  --accent: #1f6f5c; --accent-text: #fff; --code: #f0f1ee;
  --active: #2f6fdb; --waiting: #c27c0e; --completed: #2e8540; --abandoned: #7d8582;
  --add: #e3f4e5; --del: #fbe6e4;
  color-scheme: light dark;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #141716; --surface: #1c201f; --text: #e6e9e7; --muted: #9aa39f; --border: #313735;
    --accent: #4fb39a; --accent-text: #0d1211; --code: #262b29;
    --active: #6d9df0; --waiting: #e3a33a; --completed: #5cb86c; --abandoned: #8d9693;
    --add: #1f3a26; --del: #43231f;
  }
}
* { box-sizing: border-box; }
body { margin: 0; display: flex; flex-direction: column; min-height: 100vh; background: var(--bg); color: var(--text); font: 15px/1.6 system-ui, -apple-system, "Segoe UI", "Hiragino Sans", sans-serif; }
a { color: var(--accent); }
header.top { display: flex; align-items: center; gap: 12px; padding: 10px 16px; border-bottom: 1px solid var(--border); background: var(--surface); }
header.top .brand { display: flex; align-items: center; gap: 8px; font-weight: 700; color: var(--text); text-decoration: none; }
header.top .brand img { width: 24px; height: 24px; }
header.top .nav-toggle { display: none; align-items: center; justify-content: center; width: 34px; height: 34px; margin: -4px 0 -4px -6px; padding: 0; border: none; border-radius: 8px; background: none; color: var(--text); }
header.top .nav-toggle:hover { background: var(--code); }
main { width: 100%; max-width: 920px; margin: 0 auto; padding: 20px 16px 64px; }
.shell { flex: 1; display: flex; }
.shell main { flex: 1; min-width: 0; }
.side { flex: 0 0 200px; display: flex; flex-direction: column; gap: 2px; padding: 16px 10px; border-right: 1px solid var(--border); background: var(--surface); }
.side a, .side button.link { display: block; width: 100%; padding: 8px 12px; border-radius: 8px; color: var(--text); text-decoration: none; text-align: left; }
.side a:hover, .side button.link:hover { background: var(--code); }
.side a[aria-current=page] { background: var(--code); color: var(--accent); font-weight: 600; }
.side form { margin: 8px 0 0; padding-top: 8px; border-top: 1px solid var(--border); }
body.nav-collapsed .side { display: none; }
.nav-backdrop { display: none; }
html.js header.top .nav-toggle { display: inline-flex; }
@media (max-width: 760px) {
  html.js .side, html.js body.nav-collapsed .side { display: flex; position: fixed; top: 0; bottom: 0; left: 0; z-index: 20; width: 240px; transform: translateX(-100%); visibility: hidden; transition: transform 0.2s ease, visibility 0s 0.2s; }
  /* The toggle stays above the overlay (also while it slides shut), at the top of the menu, so focus never lands on
     a hidden control. The page does not scroll while the menu is open, so the toggle stays in view.
     60px clears the header (about 46px: 10px padding, the 34px toggle with -4px margins, the border). */
  html.js .side { padding-top: 60px; }
  html.js header.top .nav-toggle { position: relative; z-index: 30; }
  html.js body.nav-open { overflow: hidden; }
  html.js body.nav-open .side { transform: none; visibility: visible; transition: transform 0.2s ease; box-shadow: 0 0 24px rgb(0 0 0 / 0.2); }
  body.nav-open .nav-backdrop { display: block; position: fixed; inset: 0; z-index: 10; background: rgb(0 0 0 / 0.35); }
}
/* Without JS (no "js" class on <html>) the menu cannot be toggled, so it is always shown:
   beside the page, or above it on a narrow screen. */
html:not(.js) body.nav-collapsed .side { display: flex; }
@media (max-width: 760px) {
  html:not(.js) .shell { flex-direction: column; }
  html:not(.js) .side { flex: none; flex-direction: row; flex-wrap: wrap; border-right: none; border-bottom: 1px solid var(--border); }
  html:not(.js) .side a, html:not(.js) .side button.link { width: auto; }
  html:not(.js) .side form { margin: 0; padding: 0; border: none; }
}
h1 { font-size: 1.5rem; margin: 0 0 4px; line-height: 1.3; }
h2 { font-size: 1.15rem; margin: 28px 0 10px; }
.muted { color: var(--muted); font-size: 0.9em; }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; margin: 12px 0; }
.card.auth-card { max-width: 480px; margin: 40px auto; }
.card.auth-card.center { max-width: 420px; text-align: center; }
.break-all { word-break: break-all; }
.spaced { margin-top: 10px; }
.badge { display: inline-block; padding: 1px 9px; border-radius: 999px; font-size: 0.8rem; font-weight: 600; color: #fff; vertical-align: middle; }
.badge.active { background: var(--active); } .badge.waiting { background: var(--waiting); }
.badge.completed { background: var(--completed); } .badge.abandoned { background: var(--abandoned); }
.state-list { list-style: none; padding: 0; margin: 0; }
.state-list li a { display: block; padding: 12px 16px; text-decoration: none; color: inherit; }
.state-list li { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; margin: 8px 0; }
.state-list li.waiting { border-left: 4px solid var(--waiting); }
.state-list .title { font-weight: 600; }
.state-list .note { color: var(--muted); font-size: 0.9em; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.status-box { border-left: 4px solid var(--border); }
.status-box.waiting { border-left-color: var(--waiting); } .status-box.completed { border-left-color: var(--completed); }
.status-box.active { border-left-color: var(--active); } .status-box.abandoned { border-left-color: var(--abandoned); }
.tabs { display: flex; flex-wrap: wrap; gap: 4px; border-bottom: 1px solid var(--border); margin-top: 24px; }
.tabs a { padding: 6px 14px; border: 1px solid transparent; border-bottom: none; border-radius: 8px 8px 0 0; text-decoration: none; color: var(--muted); }
.tabs a.current { background: var(--surface); border-color: var(--border); color: var(--text); font-weight: 600; margin-bottom: -1px; }
.section-body { background: var(--surface); border: 1px solid var(--border); border-top: none; border-radius: 0 0 10px 10px; padding: 6px 18px 14px; }
.section-meta { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; padding: 8px 0; border-bottom: 1px dashed var(--border); }
.markdown pre { background: var(--code); padding: 10px 12px; border-radius: 8px; overflow-x: auto; }
.markdown code { background: var(--code); padding: 1px 4px; border-radius: 4px; font-size: 0.92em; }
.markdown pre code { background: none; padding: 0; }
.markdown table { border-collapse: collapse; } .markdown td, .markdown th { border: 1px solid var(--border); padding: 4px 8px; }
.markdown img { max-width: 100%; }
.markdown li:has(> input[type=checkbox]) { list-style: none; margin-left: -1.2em; }
.markdown blockquote { margin-left: 0; padding-left: 12px; border-left: 3px solid var(--border); color: var(--muted); }
.journal { list-style: none; padding: 0; margin: 0; }
.journal li { border-left: 2px solid var(--border); padding: 0 0 8px 16px; position: relative; }
.journal li::before { content: ""; position: absolute; left: -6px; top: 6px; width: 10px; height: 10px; border-radius: 50%; background: var(--border); }
.journal li.report::before { background: var(--active); } .journal li.decision::before { background: var(--accent); }
.journal li.status::before { background: var(--waiting); }
.journal .entry-head { font-size: 0.85rem; color: var(--muted); }
.journal .kind { font-weight: 600; color: var(--text); }
.pager { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin: 8px 0 16px; }
form.stack { display: grid; gap: 10px; }
.new-connection > .stack { display: grid; gap: 10px; }
label { font-weight: 600; font-size: 0.9rem; }
input[type=text], input[type=url], input[type=password], select, textarea {
  width: 100%; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); color: var(--text); font: inherit;
}
textarea { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 14px; min-height: 50vh; resize: vertical; }
textarea.short { min-height: 6em; }
input.narrow { max-width: 240px; }
input.narrow.kind { max-width: 200px; }
button, .button { display: inline-block; padding: 7px 14px; border-radius: 8px; border: 1px solid var(--accent); background: var(--accent); color: var(--accent-text); font: inherit; font-weight: 600; cursor: pointer; text-decoration: none; }
button.secondary, .button.secondary { background: transparent; color: var(--accent); }
button.link { background: none; border: none; color: var(--accent); padding: 0; font-weight: normal; text-decoration: underline; }
button.danger { background: transparent; border-color: #c4473a; color: #c4473a; }
.row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
@media (max-width: 720px) { .grid2 { grid-template-columns: 1fr; } }
.flash { padding: 10px 14px; border-radius: 8px; margin: 12px 0; border: 1px solid var(--border); background: var(--surface); }
.flash.error { border-color: #c4473a; } .flash.ok { border-color: var(--completed); }
.secret { font-family: ui-monospace, monospace; word-break: break-all; background: var(--code); padding: 8px; border-radius: 6px; }
.diff { font-family: ui-monospace, monospace; font-size: 13px; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; overflow-x: auto; }
.diff div { white-space: pre-wrap; padding: 0 10px; min-height: 1.4em; }
.diff .add { background: var(--add); } .diff .del { background: var(--del); } .diff .gap { color: var(--muted); font-style: italic; }
.diff .add::before { content: "+ "; } .diff .del::before { content: "- "; } .diff .same::before { content: "  "; }
table.list { width: 100%; border-collapse: collapse; } table.list td, table.list th { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
details summary { cursor: pointer; }
.reply { margin: 12px 0 4px; padding-top: 12px; border-top: 1px dashed var(--border); }
.reply h2 { margin: 0; font-size: 1.05rem; }
.reply fieldset { border: none; margin: 0; padding: 0; display: grid; gap: 6px; min-width: 0; }
.reply legend { font-weight: 600; padding: 0; margin-bottom: 6px; }
.reply label.choice { display: flex; gap: 10px; align-items: flex-start; padding: 10px 12px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); font-weight: normal; font-size: 1rem; cursor: pointer; }
.reply label.choice:has(input:checked) { border-color: var(--accent); }
.reply label.choice input { margin-top: 0.25em; flex: none; width: 1.1em; height: 1.1em; }
.reply .description { display: block; }
textarea.dropping { outline: 2px dashed var(--accent); outline-offset: 2px; }
.image-row { margin-top: -4px; }
.image-row .flash { flex-basis: 100%; margin: 0; white-space: pre-line; }
.connection-list { list-style: none; padding: 0; margin: 12px 0; display: grid; gap: 6px; }
.connection-list li { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 8px 14px; }
.connection-list .title, .card .row > a.title { font-weight: 600; }
.connection-list .description { color: var(--muted); font-size: 0.9em; margin-top: 2px; white-space: pre-line; overflow-wrap: anywhere; }
.image-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 12px; }
.image-list li { display: grid; grid-template-columns: minmax(0, 200px) minmax(0, 1fr); gap: 14px; align-items: start; margin: 0; }
.image-list img { display: block; max-width: 100%; max-height: 200px; border-radius: 6px; background: var(--code); }
.image-meta { display: grid; gap: 8px; min-width: 0; }
@media (max-width: 720px) { .image-list li { grid-template-columns: minmax(0, 1fr); } }
`;

const CLIENT_JS = `
const b64uToBuf = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0)).buffer;
const bufToB64u = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");

async function postJson(url, body) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
  if (!res.ok) throw await requestError(res);
  return res.json().catch(() => ({}));
}

// The server's JSON error message (e.g. "Please log in again." when the session has expired), else the status.
async function requestError(res) {
  const data = await res.json().catch(() => ({}));
  return new Error((data.error && data.error.message) || "Request failed (" + res.status + ")");
}

// Where to go after logging in. Parsed like the browser will ("/\\t/host", "/\\\\host" and "javascript:" leave the site),
// and only a URL on this origin is followed. Returns the absolute URL: a path such as "/.//host" normalizes to "//host".
function sameSitePath(next, origin) {
  if (!next) return "/";
  try {
    const url = new URL(next, origin);
    return url.origin === origin ? url.href : "/";
  } catch {
    return "/";
  }
}

function showError(el, err) {
  if (!el) return alert(err.message || err);
  el.textContent = err.message || String(err);
  el.hidden = false;
}

async function registerPasskey(extra) {
  const opts = await postJson("/auth/register/options", extra);
  opts.challenge = b64uToBuf(opts.challenge);
  opts.user.id = b64uToBuf(opts.user.id);
  opts.excludeCredentials = (opts.excludeCredentials || []).map((c) => ({ ...c, id: b64uToBuf(c.id) }));
  const cred = await navigator.credentials.create({ publicKey: opts });
  const r = cred.response;
  const response = {
    id: cred.id, rawId: bufToB64u(cred.rawId), type: cred.type,
    clientExtensionResults: cred.getClientExtensionResults(),
    authenticatorAttachment: cred.authenticatorAttachment || undefined,
    response: {
      clientDataJSON: bufToB64u(r.clientDataJSON), attestationObject: bufToB64u(r.attestationObject),
      transports: r.getTransports ? r.getTransports() : undefined,
    },
  };
  return postJson("/auth/register/verify", { ...extra, response });
}

async function loginWithPasskey() {
  const opts = await postJson("/auth/login/options");
  opts.challenge = b64uToBuf(opts.challenge);
  opts.allowCredentials = (opts.allowCredentials || []).map((c) => ({ ...c, id: b64uToBuf(c.id) }));
  const cred = await navigator.credentials.get({ publicKey: opts });
  const r = cred.response;
  const response = {
    id: cred.id, rawId: bufToB64u(cred.rawId), type: cred.type,
    clientExtensionResults: cred.getClientExtensionResults(),
    authenticatorAttachment: cred.authenticatorAttachment || undefined,
    response: {
      clientDataJSON: bufToB64u(r.clientDataJSON), authenticatorData: bufToB64u(r.authenticatorData),
      signature: bufToB64u(r.signature), userHandle: r.userHandle ? bufToB64u(r.userHandle) : undefined,
    },
  };
  return postJson("/auth/login/verify", { response });
}

async function enablePush(statusEl) {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
    throw new Error("This browser does not support push notifications. On iPhone, add dura to the home screen first.");
  }
  const perm = await Notification.requestPermission();
  if (perm !== "granted") throw new Error("Notification permission was not granted.");
  const reg = await navigator.serviceWorker.register("/sw.js");
  await navigator.serviceWorker.ready;
  const keyRes = await fetch("/push/key");
  if (!keyRes.ok) throw await requestError(keyRes);
  const { publicKey } = await keyRes.json();
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBuf(publicKey) });
  const json = sub.toJSON();
  await postJson("/push/subscribe", { endpoint: json.endpoint, keys: json.keys, label: navigator.userAgent.slice(0, 120) });
  if (statusEl) statusEl.textContent = "Notifications are enabled on this device.";
}

document.addEventListener("click", async (ev) => {
  const el = ev.target.closest("[data-action]");
  if (!el) return;
  // Let a modified click on the "Go back" link open it in a new tab or window, as links do.
  if (el.dataset.action === "back" && (ev.button !== 0 || ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey)) return;
  ev.preventDefault();
  const errEl = document.getElementById(el.dataset.error || "error");
  if (errEl) errEl.hidden = true;
  el.disabled = true;
  try {
    const action = el.dataset.action;
    if (action === "back") {
      // Back in history keeps what was typed into the form. When there is no page of ours to go back to (a link from
      // another site, or a new tab opened from one of our pages), follow the link instead. Referrer-Policy is
      // same-origin, so referrer is empty or ours.
      if (history.length > 1 && document.referrer && new URL(document.referrer).origin === location.origin) history.back();
      else location.href = el.href;
    } else if (action === "login") {
      await loginWithPasskey();
      location.href = sameSitePath(new URLSearchParams(location.search).get("next"), location.origin);
    } else if (action === "setup") {
      await registerPasskey({ setupToken: document.getElementById("setup-token").value, name: document.getElementById("passkey-name").value });
      location.href = "/";
    } else if (action === "add-passkey") {
      await registerPasskey({ name: document.getElementById("passkey-name").value });
      location.reload();
    } else if (action === "enable-push") {
      await enablePush(document.getElementById("push-status"));
    } else if (action === "preview") {
      const src = document.getElementById(el.dataset.source).value;
      const res = await fetch("/preview", { method: "POST", headers: { "Content-Type": "text/plain" }, body: src });
      if (!res.ok) throw await requestError(res);
      const target = document.getElementById(el.dataset.target);
      target.innerHTML = await res.text();
      target.hidden = false;
    }
  } catch (err) {
    showError(errEl, err);
  } finally {
    el.disabled = false;
  }
});

// Images: a textarea marked data-images="<state id>" takes pasted and dropped images, and gets an "Add image" button
// below it (a file picker; phones offer the camera there too). The button is made here, so without JS there is none
// and the form works as before. Each image is uploaded to the state and its Markdown inserted where the caret is
// (for a drop too: the caret, not the point of the drop).
const IMAGE_ACCEPT = "image/png,image/jpeg,image/webp,image/gif";
const IMAGE_MAX_BYTES = ${IMAGE_MAX_BYTES};
const WAIT_FOR_UPLOADS = "Wait for the images to finish uploading.";
let uploadCount = 0;

// Alt text from a file name: the name without its extension. The server makes it safe for Markdown.
const imageAlt = (name) => String(name || "").replace(/\\.[^.]*$/, "");

// Replaces the placeholder with text, wherever the user's typing has moved it to. The caret keeps its place in the
// text around it; one at or inside the placeholder goes after the new text. (setRangeText's "preserve" would select
// the new text instead, and the next key typed would replace it.) Returns false when the placeholder is gone.
function replacePlaceholder(area, mark, text) {
  const at = area.value.indexOf(mark);
  if (at < 0) return false;
  const end = at + mark.length;
  const move = (pos) => (pos >= end ? pos + text.length - mark.length : pos > at ? at + text.length : pos);
  const start = move(area.selectionStart), stop = move(area.selectionEnd);
  area.setRangeText(text, at, end);
  area.setSelectionRange(start, stop);
  return true;
}

// Removes a placeholder, with the line break that separated it from the next or the previous one.
const removePlaceholder = (area, mark) =>
  replacePlaceholder(area, mark + "\\n", "") || replacePlaceholder(area, "\\n" + mark, "") || replacePlaceholder(area, mark, "");

async function uploadImage(stateId, file) {
  if (file.size > IMAGE_MAX_BYTES) throw new Error(file.name + " is larger than " + IMAGE_MAX_BYTES / 1024 / 1024 + " MB.");
  const url = "/api/states/" + encodeURIComponent(stateId) + "/images?alt=" + encodeURIComponent(imageAlt(file.name));
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": file.type || "application/octet-stream" }, body: file });
  if (!res.ok) throw await requestError(res);
  return (await res.json()).image.markdown;
}

async function addImages(area, files, errEl) {
  files = [...files];
  if (!files.length) return;
  errEl.hidden = true;
  // A placeholder for each image goes in at once, so the images keep their place while the user types on.
  const marks = files.map(() => "![Uploading image " + ++uploadCount + "…]()");
  area.focus();
  area.setRangeText(marks.join("\\n"), area.selectionStart, area.selectionEnd, "end");
  // setRangeText fires no input event; send one so listeners (such as the reply form's "Other") see the new text.
  area.dispatchEvent(new Event("input", { bubbles: true }));
  const form = area.form;
  if (form) form.dataset.uploading = String(Number(form.dataset.uploading || 0) + files.length);
  const failures = [];
  await Promise.all(files.map(async (file, i) => {
    try {
      const markdown = await uploadImage(area.dataset.images, file);
      // If the placeholder was edited away meanwhile, the image still goes in, at the caret, rather than being lost.
      // It goes after any selection, which it must not replace.
      if (!replacePlaceholder(area, marks[i], markdown)) area.setRangeText(markdown, area.selectionEnd, area.selectionEnd, "end");
    } catch (err) {
      removePlaceholder(area, marks[i]);
      failures.push(err.message || String(err));
    } finally {
      if (form) form.dataset.uploading = String(Number(form.dataset.uploading) - 1);
    }
  }));
  if (failures.length) showError(errEl, new Error(failures.join("\\n")));
  else if (errEl.textContent === WAIT_FOR_UPLOADS && !(form && Number(form.dataset.uploading) > 0)) errEl.hidden = true;
}

const hasFiles = (ev) => ev.dataTransfer && [...ev.dataTransfer.types].includes("Files");
const imageFiles = (files) => [...(files || [])].filter((f) => f.type.startsWith("image/"));

for (const area of document.querySelectorAll("textarea[data-images]")) {
  const row = document.createElement("div");
  row.className = "row image-row";
  const picker = document.createElement("input");
  picker.type = "file";
  picker.accept = IMAGE_ACCEPT;
  picker.multiple = true;
  picker.hidden = true;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "secondary";
  button.textContent = "Add image";
  const hint = document.createElement("span");
  hint.className = "muted";
  hint.textContent = "or paste or drop images into the text";
  const errEl = document.createElement("p");
  errEl.className = "flash error";
  errEl.hidden = true;
  row.append(button, picker, hint, errEl);
  area.insertAdjacentElement("afterend", row);

  button.addEventListener("click", () => picker.click());
  picker.addEventListener("change", () => {
    const files = [...picker.files];
    picker.value = "";
    addImages(area, files, errEl);
  });
  area.addEventListener("paste", (ev) => {
    // Text copied from a document, a spreadsheet or a web page often comes with a picture of itself: paste the text.
    // A file copied in a file manager may come with its name as text too, and then pastes as the name; such files can
    // still be added with the button or by dropping them.
    if (!ev.clipboardData || ev.clipboardData.types.includes("text/plain")) return;
    const files = imageFiles(ev.clipboardData.files);
    if (!files.length) return;
    ev.preventDefault();
    addImages(area, files, errEl);
  });
  area.addEventListener("dragover", (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    area.classList.add("dropping");
  });
  area.addEventListener("dragleave", () => area.classList.remove("dropping"));
  area.addEventListener("drop", (ev) => {
    area.classList.remove("dropping");
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    const files = imageFiles(ev.dataTransfer.files);
    if (files.length) addImages(area, files, errEl);
    else showError(errEl, new Error("Only images can be dropped here."));
  });
  // Sending the form mid-upload would save the placeholder in place of the image.
  if (area.form) {
    area.form.addEventListener("submit", (ev) => {
      if (Number(area.form.dataset.uploading || 0) > 0) {
        ev.preventDefault();
        showError(errEl, new Error(WAIT_FOR_UPLOADS));
      }
    });
  }
}

// New-state form: the description labels name the typed title and the chosen state, choosing a state makes the
// descriptions required, and a button swaps them (for connecting a new state that comes before the chosen one).
// Without JS the labels stay generic, and a blank description gets the server's error page.
const connectSelect = document.querySelector("[data-connect-select]");
if (connectSelect) {
  const form = connectSelect.form;
  const titleInput = form.querySelector("input[name=title]");
  const [mine, theirs] = form.querySelectorAll("[data-connect-description]");
  const quoted = (text) => "\u201c" + text + "\u201d";
  const sync = () => {
    const option = connectSelect.selectedOptions[0];
    const chosen = Boolean(option && option.value);
    const other = chosen ? quoted(option.dataset.title) : "the chosen state";
    const title = titleInput && titleInput.value.trim() ? quoted(titleInput.value.trim()) : "the new state";
    for (const el of form.querySelectorAll("[data-connect-label]")) el.textContent = el.dataset.connectLabel === "new" ? title : other;
    mine.required = theirs.required = chosen;
  };
  connectSelect.addEventListener("change", sync);
  if (titleInput) titleInput.addEventListener("input", sync);
  // A blank required description inside the closed section could not be shown to the human: open the section first.
  for (const area of [mine, theirs]) area.addEventListener("invalid", () => { connectSelect.closest("details").open = true; });
  sync();
  const swap = form.querySelector("[data-connect-swap]");
  form.querySelector("[data-connect-swap-row]").hidden = false;
  swap.addEventListener("click", () => {
    [mine.value, theirs.value] = [theirs.value, mine.value];
  });
}

// Reply form: an answer of one's own (typed, or an image added) picks "Other" for that question, and "Other" asks
// for that answer. Without JS the human picks "Other" themselves.
for (const radio of document.querySelectorAll("input[type=radio][data-other]")) {
  const area = document.getElementById(radio.dataset.other);
  if (!area) continue;
  const sync = () => { area.required = radio.checked; };
  for (const r of document.querySelectorAll('input[type=radio][name="' + radio.name + '"]')) r.addEventListener("change", sync);
  area.addEventListener("input", () => {
    if (area.value.trim() && !radio.checked) {
      radio.checked = true;
      sync();
    }
  });
  sync();
}

// Side menu: on a wide screen the toggle collapses it (remembered in a cookie); on a narrow one it opens an overlay.
const navToggle = document.querySelector("[data-nav-toggle]");
if (navToggle) {
  const narrow = matchMedia("(max-width: 760px)");
  const body = document.body;
  const side = document.getElementById("sidenav");
  // While the overlay is open, only the menu and the toggle (which closes it) take focus.
  const behind = [document.querySelector(".shell main"), document.querySelector("header.top .brand")];
  const isOpen = () => body.classList.contains("nav-open");
  const sync = () => navToggle.setAttribute("aria-expanded", String(narrow.matches ? isOpen() : !body.classList.contains("nav-collapsed")));
  // The overlay takes the focus while it is open and gives it back to the toggle when it closes.
  const setOpen = (open, moveFocus = true) => {
    const wasOpen = isOpen();
    body.classList.toggle("nav-open", open);
    for (const el of behind) el.inert = open;
    sync();
    if (!moveFocus) return;
    if (open) side.querySelector("a, button").focus();
    else if (wasOpen) navToggle.focus();
  };
  sync();
  narrow.addEventListener("change", () => setOpen(false, false));
  navToggle.addEventListener("click", () => {
    if (narrow.matches) return setOpen(!isOpen());
    const collapsed = body.classList.toggle("nav-collapsed");
    document.cookie = "dura_nav=" + (collapsed ? "collapsed" : "open") + "; path=/; max-age=31536000; samesite=lax";
    sync();
  });
  document.querySelector("[data-nav-close]").addEventListener("click", () => setOpen(false));
  document.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && isOpen()) setOpen(false); });
  // Tells the inline script in the layout that the menu works, so it keeps the "js" class.
  window.duraNavReady = true;
}

if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
`;

const SERVICE_WORKER = `
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { title: "dura", body: event.data && event.data.text() }; }
  event.waitUntil(self.registration.showNotification(data.title || "dura", {
    body: data.body || "",
    icon: "/icon-192.png",
    badge: "/badge-96.png",
    tag: data.stateId ? "state-" + data.stateId : undefined,
    renotify: true,
    data: { url: data.url || "/" },
  }));
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) {
      if ("focus" in c) { await c.navigate(url).catch(() => {}); return c.focus(); }
    }
    return self.clients.openWindow(url);
  })());
});
`;

const MANIFEST = {
  name: "dura",
  short_name: "dura",
  description: "Shared state for AI agent loops",
  start_url: "/",
  display: "standalone",
  background_color: "#f7f7f5",
  theme_color: "#1f6f5c",
  icons: [
    { src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
    { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    { src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
};

// Changes whenever the CSS or JS does. The layout puts it in the asset URLs, so a cached copy from an earlier deploy
// (iOS home-screen apps hold on to one) is never paired with newer HTML.
export function contentVersion(...parts: string[]): string {
  const s = parts.join("\0");
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

export const ASSET_VERSION = contentVersion(CSS, CLIENT_JS);

const cacheable = { "Cache-Control": "public, max-age=3600" };

assets.get("/static/app.css", (c) => c.body(CSS, 200, { "Content-Type": "text/css; charset=utf-8", ...cacheable }));
assets.get("/static/app.js", (c) =>
  c.body(CLIENT_JS, 200, { "Content-Type": "text/javascript; charset=utf-8", ...cacheable }),
);
assets.get("/sw.js", (c) =>
  c.body(SERVICE_WORKER, 200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache" }),
);
assets.get("/icon.svg", (c) => c.body(ICON, 200, { "Content-Type": "image/svg+xml", ...cacheable }));
const PNGS: Record<string, string> = {
  "/icon-192.png": ICON_192,
  "/icon-512.png": ICON_512,
  "/icon-maskable-512.png": ICON_MASKABLE_512,
  "/apple-touch-icon.png": APPLE_TOUCH_ICON,
  "/badge-96.png": BADGE_96,
};
for (const [path, base64] of Object.entries(PNGS)) {
  const bytes = Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
  assets.get(path, (c) => c.body(bytes, 200, { "Content-Type": "image/png", ...cacheable }));
}
assets.get("/manifest.webmanifest", (c) =>
  c.body(JSON.stringify(MANIFEST), 200, { "Content-Type": "application/manifest+json", ...cacheable }),
);
