const content = document.querySelector("#setup-content");
const title = document.querySelector("#setup-title");
const stepLabel = document.querySelector("#setup-step");
const errorBox = document.querySelector("#setup-error");
const backButton = document.querySelector("#setup-back");
const nextButton = document.querySelector("#setup-next");
const skipButton = document.querySelector("#setup-skip");
const exitButton = document.querySelector("#setup-exit");
const laterButton = document.querySelector("#setup-later");
const progress = document.querySelector("#setup-progress");
const rerun = new URLSearchParams(location.search).get("again") === "1";
const PROGRESS_KEY = "gaplist-setup-progress";

const state = {
  trackers: { redacted: true, orpheus: false, dic: false },
  keys: { redacted: "", orpheus: "", dic: "", discogs: "", tidalClientId: "", tidalClientSecret: "" },
  saved: {},
  historyRetention: 100,
  step: 0,
  furthest: 0,
  completed: false,
  readOnly: false,
};

function saveProgress() {
  try {
    localStorage.setItem(PROGRESS_KEY, JSON.stringify({
      step: steps()[state.step]?.id,
      furthest: state.furthest,
      trackers: state.trackers,
    }));
  } catch {
  }
}

function loadProgress() {
  try {
    const saved = JSON.parse(localStorage.getItem(PROGRESS_KEY) || "null");
    if (!saved || typeof saved !== "object") return null;
    return saved;
  } catch {
    return null;
  }
}

function clearProgress() {
  try {
    localStorage.removeItem(PROGRESS_KEY);
    sessionStorage.removeItem("gaplist-setup-later");
  } catch {
  }
  document.cookie = "gaplist-setup-later=; Path=/; SameSite=Strict; Max-Age=0";
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
  return data;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function showError(message) {
  errorBox.textContent = message || "";
  errorBox.hidden = !message;
}

function steps() {
  const list = [
    { id: "trackers", title: "Choose your trackers", short: "Trackers" },
    { id: "sources", title: "Optional link sources", short: "Link sources" },
    { id: "history", title: "History", short: "History" },
    { id: "done", title: "Ready to go", short: "Finish" },
  ];
  if (state.trackers.redacted || state.trackers.orpheus || state.trackers.dic) {
    list.splice(1, 0, { id: "keys", title: "Add your tracker keys", short: "Keys" });
  }
  return list;
}

function passwordField(id, label, placeholder) {
  const saved = state.saved[id];
  return `
    <label class="field">
      <span>${label}${saved ? ' <em>saved</em>' : ""}</span>
      <input id="setup-${id}" type="password" placeholder="${saved ? "Saved. Leave blank to keep it." : placeholder}" autocomplete="off" spellcheck="false" value="${escapeHtml(state.keys[id])}" />
    </label>`;
}

function renderTrackers() {
  return `
    <p class="setup-text">Gaplist checks these trackers and leaves out releases that are already there. Choose the trackers you use. You can change this later.</p>
    <div class="setup-choices">
      <label class="setup-choice">
        <input type="checkbox" data-tracker="redacted" ${state.trackers.redacted ? "checked" : ""} />
        <span><strong>Redacted</strong><small>Checks releases against Redacted.</small></span>
      </label>
      <label class="setup-choice">
        <input type="checkbox" data-tracker="orpheus" ${state.trackers.orpheus ? "checked" : ""} />
        <span><strong>Orpheus</strong><small>Checks releases against Orpheus.</small></span>
      </label>
      <label class="setup-choice">
        <input type="checkbox" data-tracker="dic" ${state.trackers.dic ? "checked" : ""} />
        <span><strong>DIC</strong><small>Checks releases against DIC.</small></span>
      </label>
    </div>`;
}

function renderKeys() {
  const fields = [];
  if (state.trackers.redacted) {
    fields.push(`
      <div class="setup-group">
        <h3>Redacted</h3>
        <p class="setup-text">The API key lets Gaplist look up artists and search torrents on Redacted. Create an API token in your Redacted account settings with torrent lookup permissions.</p>
        ${passwordField("redacted", "API key", "Paste the Redacted API key")}
      </div>`);
  }
  if (state.trackers.orpheus) {
    fields.push(`
      <div class="setup-group">
        <h3>Orpheus</h3>
        <p class="setup-text">The API token lets Gaplist look up artists and search torrents on Orpheus. Create an API token in your Orpheus account settings.</p>
        ${passwordField("orpheus", "API token", "Paste the Orpheus API token")}
      </div>`);
  }
  if (state.trackers.dic) {
    fields.push(`
      <div class="setup-group">
        <h3>DIC</h3>
        <p class="setup-text">DIC uses the session cookie from a signed-in browser session. Copy the value of the cookie named session on dicmusic.com.</p>
        ${passwordField("dic", "Session cookie", "Paste the DIC session cookie")}
      </div>`);
  }
  return fields.join("");
}

function renderSources() {
  return `
    <p class="setup-text">Discogs and TIDAL are optional. Gaplist finds releases on Deezer without them. You can choose which store links are shown on the Settings page.</p>
    <div class="setup-group">
      <h3>Discogs <em>optional</em></h3>
      <p class="setup-text">Adds Discogs release links and is used for discovery if Deezer and TIDAL are unavailable. Create a personal access token at <a href="https://www.discogs.com/settings/developers" target="_blank" rel="noopener noreferrer">discogs.com/settings/developers</a>.</p>
      ${passwordField("discogs", "Personal access token", "Paste the Discogs personal access token")}
    </div>
    <div class="setup-group">
      <h3>TIDAL <em>optional</em></h3>
      <p class="setup-text">Adds direct TIDAL links and shows whether a release is 16-bit or 24-bit, which the TIDAL quality filter uses. It is also used for discovery if Deezer is unavailable. Create an app at <a href="https://developer.tidal.com/" target="_blank" rel="noopener noreferrer">developer.tidal.com</a> to get a client ID and client secret.</p>
      ${passwordField("tidalClientId", "Client ID", "TIDAL client ID")}
      ${passwordField("tidalClientSecret", "Client secret", "TIDAL client secret")}
    </div>
    <p class="setup-text">Leave these blank to continue without them. You can add them later on the Settings page, where you can also choose which store links are shown.</p>`;
}

function renderHistory() {
  return `
    <p class="setup-text">Gaplist saves each search in History so you can open its results again. Older runs are removed when the number of saved runs passes this limit.</p>
    <label class="field setup-retention">
      <span>Runs to keep</span>
      <input id="setup-historyRetention" type="number" min="0" max="10000" step="1" value="${escapeHtml(state.historyRetention)}" />
    </label>
    <p class="setup-text">The default is 100. Set this to 0 to keep no finished or stopped runs.</p>`;
}

function renderDone() {
  const trackers = [
    state.trackers.redacted && (state.saved.redacted || state.keys.redacted) ? "Redacted" : null,
    state.trackers.orpheus && (state.saved.orpheus || state.keys.orpheus) ? "Orpheus" : null,
    state.trackers.dic && (state.saved.dic || state.keys.dic) ? "DIC" : null,
  ].filter(Boolean);
  return `
    <p class="setup-text">${trackers.length ? `Tracker keys saved for ${trackers.join(" and ")}.` : "No tracker keys are saved yet. Add them on the Settings page when you want to check a tracker."}</p>
    <p class="setup-text">History keeps the latest ${escapeHtml(state.historyRetention)} ${Number(state.historyRetention) === 1 ? "run" : "runs"}.</p>
    <p class="setup-text">You can change any of these settings later on the Settings page.</p>`;
}

function rememberInputs() {
  for (const input of content.querySelectorAll("input[id^='setup-']")) {
    const id = input.id.slice("setup-".length);
    if (id === "historyRetention") state.historyRetention = input.value;
    else if (id in state.keys) state.keys[id] = input.value;
  }
  for (const box of content.querySelectorAll("[data-tracker]")) {
    state.trackers[box.dataset.tracker] = box.checked;
  }
}

function render() {
  const list = steps();
  if (state.step >= list.length) state.step = list.length - 1;
  const step = list[state.step];
  stepLabel.textContent = `Step ${state.step + 1} of ${list.length}`;
  title.textContent = step.title;
  const views = { trackers: renderTrackers, keys: renderKeys, sources: renderSources, history: renderHistory, done: renderDone };
  content.innerHTML = views[step.id]();
  backButton.hidden = state.step === 0;
  nextButton.textContent = step.id === "done" ? "Finish" : "Next";
  progress.innerHTML = list
    .map((item, index) => {
      const current = index === state.step;
      const reachable = index <= state.furthest && index !== state.step;
      const classes = [current ? "current" : "", index < state.step ? "done" : ""].filter(Boolean).join(" ");
      return `<li class="${classes}"><button type="button" data-step="${index}" ${reachable ? "" : "disabled"} ${current ? 'aria-current="step"' : ""}><span>${index + 1}</span><em>${escapeHtml(item.short)}</em></button></li>`;
    })
    .join("");
  skipButton.hidden = state.completed;
  laterButton.hidden = state.completed;
  exitButton.hidden = !state.completed;
  showError("");
  saveProgress();
}

function goToStep(index, { push = true } = {}) {
  rememberInputs();
  const list = steps();
  state.step = Math.min(Math.max(0, index), list.length - 1);
  state.furthest = Math.max(state.furthest, state.step);
  if (push) history.pushState({ setupStep: steps()[state.step].id }, "", location.href);
  render();
  const focusTarget = content.querySelector("input");
  if (focusTarget && focusTarget.type !== "checkbox") focusTarget.focus({ preventScroll: true });
}

async function saveKey(payload) {
  const settings = await api("/api/settings", { method: "POST", body: JSON.stringify(payload) });
  rememberSaved(settings);
}

function rememberSaved(settings) {
  for (const id of ["redacted", "orpheus", "dic", "discogs", "tidalClientId", "tidalClientSecret"]) {
    state.saved[id] = Boolean(settings[id]?.saved);
  }
}

async function advance() {
  const step = steps()[state.step];
  rememberInputs();
  if (step.id === "keys") {
    for (const id of ["redacted", "orpheus", "dic"]) {
      if (!state.trackers[id]) continue;
      const value = state.keys[id].trim();
      if (!value && !state.saved[id]) {
        const label = { redacted: "Redacted API key", orpheus: "Orpheus API token", dic: "DIC session cookie" }[id];
        throw new Error(`Enter the ${label}, or go back and uncheck that tracker.`);
      }
      if (value) {
        nextButton.textContent = "Checking…";
        await saveKey({ [id]: value });
        state.keys[id] = "";
      }
    }
  }
  if (step.id === "sources") {
    if (state.keys.discogs.trim()) {
      nextButton.textContent = "Checking…";
      await saveKey({ discogs: state.keys.discogs.trim() });
      state.keys.discogs = "";
    }
    const clientId = state.keys.tidalClientId.trim();
    const clientSecret = state.keys.tidalClientSecret.trim();
    if (clientId || clientSecret) {
      if (!(clientId || state.saved.tidalClientId) || !(clientSecret || state.saved.tidalClientSecret)) {
        throw new Error("Enter both the TIDAL client ID and client secret, or leave both blank.");
      }
      nextButton.textContent = "Checking…";
      await saveKey({ tidalClientId: clientId, tidalClientSecret: clientSecret });
      state.keys.tidalClientId = "";
      state.keys.tidalClientSecret = "";
    }
  }
  if (step.id === "history") {
    const value = String(state.historyRetention).trim();
    const number = Number(value);
    if (value === "" || !Number.isFinite(number) || number < 0 || number > 10000) {
      throw new Error("Enter how many runs to keep, from 0 to 10000.");
    }
    state.historyRetention = Math.round(number);
  }
  if (step.id === "done") {
    await api("/api/setup", { method: "POST", body: JSON.stringify({ historyRetention: state.historyRetention }) });
    clearProgress();
    location.replace("/");
    return;
  }
  goToStep(state.step + 1);
}

function setBusy(busy) {
  nextButton.disabled = busy;
  backButton.disabled = busy;
  skipButton.disabled = busy;
  laterButton.disabled = busy;
}

nextButton.addEventListener("click", async () => {
  setBusy(true);
  try {
    await advance();
  } catch (error) {
    const step = steps()[state.step];
    nextButton.textContent = step.id === "done" ? "Finish" : "Next";
    showError(error.message);
  } finally {
    setBusy(false);
  }
});

backButton.addEventListener("click", () => {
  goToStep(state.step - 1);
});

progress.addEventListener("click", (event) => {
  const button = event.target.closest("[data-step]");
  if (!button || button.disabled) return;
  goToStep(Number(button.dataset.step));
});

window.addEventListener("popstate", (event) => {
  const id = event.state?.setupStep;
  const index = steps().findIndex((step) => step.id === id);
  if (index >= 0) goToStep(index, { push: false });
});

laterButton.addEventListener("click", () => {
  rememberInputs();
  saveProgress();
  try {
    sessionStorage.setItem("gaplist-setup-later", "1");
  } catch {
  }
  document.cookie = "gaplist-setup-later=1; Path=/; SameSite=Strict";
  location.assign("/");
});

skipButton.addEventListener("click", async () => {
  if (!(await askConfirm("Skip setup? You can change these settings later on the Settings page.", { confirmLabel: "Skip setup" }))) return;
  setBusy(true);
  try {
    await api("/api/setup", { method: "POST", body: JSON.stringify({}) });
    clearProgress();
    location.replace("/");
  } catch (error) {
    showError(error.message);
    setBusy(false);
  }
});

content.addEventListener("change", (event) => {
  if (event.target.matches("[data-tracker]")) rememberInputs();
});

content.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && event.target.matches("input")) {
    event.preventDefault();
    nextButton.click();
  }
});

api("/api/settings")
  .then((settings) => {
    state.completed = Boolean(settings.setupCompleted);
    state.readOnly = Boolean(settings.configReadOnly);
    if (state.readOnly || (state.completed && !rerun)) {
      location.replace(state.readOnly ? "/settings" : "/");
      return;
    }
    rememberSaved(settings);
    if (Number.isFinite(Number(settings.historyRetention))) state.historyRetention = Number(settings.historyRetention);
    state.trackers.redacted = settings.redacted?.saved || !(settings.orpheus?.saved || settings.dic?.saved);
    state.trackers.orpheus = Boolean(settings.orpheus?.saved);
    state.trackers.dic = Boolean(settings.dic?.saved);
    const progressState = rerun && state.completed ? null : loadProgress();
    if (progressState) {
      if (progressState.trackers && typeof progressState.trackers === "object") {
        state.trackers.redacted = Boolean(progressState.trackers.redacted);
        state.trackers.orpheus = Boolean(progressState.trackers.orpheus);
        state.trackers.dic = Boolean(progressState.trackers.dic);
      }
      const index = steps().findIndex((step) => step.id === progressState.step);
      if (index >= 0) state.step = index;
      state.furthest = Math.max(state.step, Math.min(Number(progressState.furthest) || 0, steps().length - 1));
    }
    history.replaceState({ setupStep: steps()[state.step].id }, "", location.href);
    render();
  })
  .catch((error) => {
    render();
    showError(error.message);
  });
