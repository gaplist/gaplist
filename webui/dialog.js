const dialog = document.createElement("dialog");
dialog.className = "app-dialog";
dialog.setAttribute("aria-labelledby", "app-dialog-message");
dialog.innerHTML = `
  <form method="dialog" class="app-dialog-body">
    <p class="app-dialog-message" id="app-dialog-message"></p>
    <div class="app-dialog-actions">
      <button type="submit" class="secondary" value="cancel">Cancel</button>
      <button type="submit" class="primary" value="confirm">OK</button>
    </div>
  </form>`;
document.body.append(dialog);

const message = dialog.querySelector(".app-dialog-message");
const cancelButton = dialog.querySelector('[value="cancel"]');
const confirmButton = dialog.querySelector('[value="confirm"]');

function openDialog(text, { confirm = false, confirmLabel = "OK", danger = false } = {}) {
  return new Promise((resolve) => {
    message.textContent = text;
    cancelButton.hidden = !confirm;
    confirmButton.textContent = confirmLabel;
    confirmButton.classList.toggle("danger", danger);
    dialog.returnValue = "";
    dialog.addEventListener(
      "close",
      () => resolve(dialog.returnValue === "confirm"),
      { once: true },
    );
    dialog.showModal();
    (confirm ? cancelButton : confirmButton).focus();
  });
}

window.showMessage = (text) => openDialog(text);
window.askConfirm = (text, options = {}) => openDialog(text, { confirm: true, ...options });

const inputDialog = document.createElement("dialog");
inputDialog.className = "app-dialog";
inputDialog.setAttribute("aria-labelledby", "app-dialog-input-label");
inputDialog.innerHTML = `
  <form class="app-dialog-body">
    <label class="field app-dialog-field">
      <span class="app-dialog-label" id="app-dialog-input-label"></span>
      <div class="app-dialog-control"></div>
    </label>
    <p class="app-dialog-count" id="app-dialog-count" hidden></p>
    <p class="app-dialog-note-hint" id="app-dialog-note-hint" hidden></p>
    <p class="error app-dialog-error" hidden></p>
    <div class="app-dialog-actions">
      <button type="button" class="secondary" data-input-cancel>Cancel</button>
      <button type="submit" class="primary">Save</button>
    </div>
  </form>`;
document.body.append(inputDialog);

function openInputDialog({ label, value = "", multiline = false, options = null, confirmLabel = "Save", maxLength = 1000, validate = null, showCount = 0, hint = "" }) {
  return new Promise((resolve) => {
    inputDialog.querySelector(".app-dialog-label").textContent = label;
    const holder = inputDialog.querySelector(".app-dialog-control");
    const error = inputDialog.querySelector(".app-dialog-error");
    const count = inputDialog.querySelector(".app-dialog-count");
    error.hidden = true;
    count.hidden = !showCount;
    const hintText = inputDialog.querySelector(".app-dialog-note-hint");
    hintText.textContent = hint;
    hintText.hidden = !hint;
    const updateCount = () => {
      if (!showCount) return;
      const length = control.value.trim().length;
      count.textContent = `${length} / ${showCount}`;
      count.classList.toggle("over", length > showCount);
      hintText.hidden = !hint || length <= showCount;
    };
    let control;
    if (options) {
      control = document.createElement("select");
      for (const option of options) {
        const element = document.createElement("option");
        element.value = option.value;
        element.textContent = option.label;
        control.append(element);
      }
      if (value) control.value = value;
    } else if (multiline) {
      control = document.createElement("textarea");
      control.rows = 5;
      control.maxLength = maxLength;
      control.value = value;
    } else {
      control = document.createElement("input");
      control.type = "text";
      control.maxLength = maxLength;
      control.value = value;
    }
    control.className = "app-dialog-input";
    if (showCount) control.setAttribute("aria-describedby", hint ? "app-dialog-count app-dialog-note-hint" : "app-dialog-count");
    else control.removeAttribute("aria-describedby");
    holder.replaceChildren(control);
    inputDialog.querySelector('button[type="submit"]').textContent = confirmLabel;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (inputDialog.open) inputDialog.close();
      resolve(result);
    };
    const form = inputDialog.querySelector("form");
    form.onsubmit = (event) => {
      event.preventDefault();
      const problem = validate ? validate(control.value) : "";
      if (problem) {
        error.textContent = problem;
        error.hidden = false;
        control.focus();
        return;
      }
      finish({ value: control.value });
    };
    control.addEventListener("input", () => {
      error.hidden = true;
      updateCount();
    });
    updateCount();
    inputDialog.querySelector("[data-input-cancel]").onclick = () => finish(null);
    inputDialog.oncancel = (event) => {
      event.preventDefault();
      finish(null);
    };
    inputDialog.showModal();
    control.focus();
    if (typeof control.select === "function" && !multiline) control.select();
  });
}

window.askText = (label, options = {}) => openInputDialog({ label, ...options });

const NOTE_LIMIT = 100;

window.noteDialogOptions = (value = "") => {
  const original = String(value);
  // A note saved before the 100-character limit can stay unchanged.
  const allowed = Math.max(NOTE_LIMIT, original.trim().length);
  return {
    value: original,
    multiline: true,
    maxLength: allowed,
    showCount: NOTE_LIMIT,
    hint: original.trim().length > NOTE_LIMIT
      ? "This note is longer than 100 characters. You can keep it unchanged, or shorten it to 100 characters."
      : "",
    validate(text) {
      const trimmed = text.trim();
      if (trimmed.length > NOTE_LIMIT && trimmed !== original.trim()) {
        return `Notes can be up to ${NOTE_LIMIT} characters. Shorten this note to save it.`;
      }
      return "";
    },
  };
};
window.askChoice = (label, options, value = "") => openInputDialog({ label, options, value, confirmLabel: "Add" });

document.addEventListener(
  "click",
  async (event) => {
    const link = event.target.closest("[data-logout]");
    if (!link) return;
    event.preventDefault();
    await fetch("/api/logout", { method: "POST" }).catch(() => undefined);
    location.replace("/login");
  },
  true,
);

const nativeFetch = window.fetch.bind(window);
window.fetch = async (...args) => {
  const response = await nativeFetch(...args);
  const target = typeof args[0] === "string" ? args[0] : args[0]?.url || "";
  if (response.status === 401 && target.startsWith("/api/") && target !== "/api/login") {
    location.replace(`/login?next=${encodeURIComponent(location.pathname + location.search)}`);
  }
  return response;
};

function setupPostponed() {
  if (document.cookie.split(";").some((part) => part.trim() === "gaplist-setup-later=1")) return true;
  try {
    return sessionStorage.getItem("gaplist-setup-later") === "1";
  } catch {
    return false;
  }
}

if (location.pathname !== "/setup") {
  fetch("/api/settings")
    .then((response) => (response.ok ? response.json() : null))
    .then((settings) => {
      if (settings && !settings.setupCompleted && !settings.configReadOnly && !setupPostponed()) location.replace("/setup");
    })
    .catch(() => undefined);
}

document.addEventListener("error", (event) => {
  const image = event.target;
  if (!(image instanceof HTMLImageElement) || !image.classList.contains("cover")) return;
  const placeholder = document.createElement("div");
  placeholder.className = "cover placeholder";
  placeholder.setAttribute("aria-hidden", "true");
  placeholder.textContent = "♪";
  image.replaceWith(placeholder);
}, true);

function visibleTabs(tablist) {
  return [...tablist.querySelectorAll('[role="tab"]')].filter((tab) => !tab.hidden && tab.getClientRects().length > 0);
}

function updateTabStops(tablist) {
  const tabs = visibleTabs(tablist);
  const selected = tabs.find((tab) => tab.getAttribute("aria-selected") === "true") || tabs[0];
  for (const tab of tabs) tab.tabIndex = tab === selected ? 0 : -1;
}

document.querySelectorAll('[role="tablist"]').forEach(updateTabStops);
const tabObserver = new MutationObserver(() => {
  document.querySelectorAll('[role="tablist"]').forEach(updateTabStops);
});
tabObserver.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-selected", "hidden"] });

document.addEventListener("keydown", (event) => {
  const tab = event.target.closest?.('[role="tab"]');
  const tablist = tab?.closest('[role="tablist"]');
  if (!tablist) return;
  const tabs = visibleTabs(tablist);
  const index = tabs.indexOf(tab);
  if (index < 0) return;
  let next = null;
  if (event.key === "ArrowRight" || event.key === "ArrowDown") next = tabs[(index + 1) % tabs.length];
  else if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = tabs[(index - 1 + tabs.length) % tabs.length];
  else if (event.key === "Home") next = tabs[0];
  else if (event.key === "End") next = tabs[tabs.length - 1];
  if (!next) return;
  event.preventDefault();
  next.focus();
  next.click();
});

const toastArea = document.createElement("div");
toastArea.className = "toast-area";
toastArea.setAttribute("aria-live", "polite");
document.body.append(toastArea);

function placeToastArea() {
  const openDialogs = [...document.querySelectorAll("dialog[open]")].filter((dialog) => dialog.matches(":modal"));
  const host = openDialogs.at(-1) || document.body;
  if (toastArea.parentElement !== host) host.append(toastArea);
  toastArea.classList.toggle("in-dialog", host !== document.body);
}

document.addEventListener("close", (event) => {
  if (event.target instanceof HTMLDialogElement) placeToastArea();
}, true);

new MutationObserver(placeToastArea).observe(document.body, {
  subtree: true,
  childList: true,
  attributes: true,
  attributeFilter: ["open"],
});

function showToast(text, href, duration = 15000) {
  const toast = document.createElement("div");
  toast.className = "toast";
  toast.setAttribute("role", "status");
  const message = document.createElement("span");
  message.className = "toast-message";
  message.textContent = text;
  toast.append(message);
  if (href) {
    const link = document.createElement("a");
    link.href = href;
    link.textContent = href.startsWith("/lists") ? "View list" : "View results";
    toast.append(link);
  }
  const close = document.createElement("button");
  close.type = "button";
  close.className = "toast-close";
  close.setAttribute("aria-label", "Dismiss notification");
  close.textContent = "×";
  toast.append(close);
  toastArea.append(toast);
  placeToastArea();
  const timer = setTimeout(() => toast.remove(), duration);
  close.addEventListener("click", () => {
    clearTimeout(timer);
    toast.remove();
  });
}

window.showToast = showToast;

const BACKGROUND_RUNS_KEY = "gaplist-background-runs";

function readKnownBackgroundRuns() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(BACKGROUND_RUNS_KEY) || "{}");
    return saved && typeof saved === "object" ? saved : {};
  } catch {
    return {};
  }
}

let checkingBackgroundRuns = false;

async function checkBackgroundRuns() {
  if (checkingBackgroundRuns) return;
  checkingBackgroundRuns = true;
  try {
    const response = await fetch("/api/history");
    if (!response.ok) return;
    const data = await response.json();
    const known = readKnownBackgroundRuns();
    const loaded = sessionStorage.getItem(`${BACKGROUND_RUNS_KEY}-loaded`) === "1";
    const next = {};
    for (const run of data.runs || []) {
      if (!run.background) continue;
      const active = run.status === "running" || run.status === "queued";
      const previous = known[run.id];
      if (loaded && previous && (previous === "running" || previous === "queued") && !active) {
        const artist = run.options?.artist ? ` for ${run.options.artist}` : "";
        const outcome = run.status === "done"
          ? "finished"
          : run.status === "cancelled" || run.status === "interrupted" ? "was stopped" : "failed";
        showToast(`Background search${artist} ${outcome}.`, `/?run=${encodeURIComponent(run.id)}`);
      }
      next[run.id] = run.status;
    }
    sessionStorage.setItem(BACKGROUND_RUNS_KEY, JSON.stringify(next));
    sessionStorage.setItem(`${BACKGROUND_RUNS_KEY}-loaded`, "1");
  } catch {
  } finally {
    checkingBackgroundRuns = false;
  }
}

const TRANSCODE_BACKGROUND_KEY = "gaplist-transcode-background";

async function checkTranscodeBackground() {
  if (location.pathname === "/transcode" || location.pathname === "/transcode.html") return;
  try {
    const response = await fetch("/api/transcode/latest");
    if (!response.ok) return;
    const data = await response.json();
    const scan = data.scan;
    if (!scan?.id || !scan.background) return;
    const previous = sessionStorage.getItem(TRANSCODE_BACKGROUND_KEY);
    const active = scan.status === "running" || scan.status === "queued";
    if (previous && (previous === "running" || previous === "queued") && !active) {
      const outcome = scan.status === "done"
        ? "finished"
        : scan.status === "cancelled" || scan.status === "interrupted" ? "was stopped" : "failed";
      showToast(`Background transcode search ${outcome}.`, "/transcode");
    }
    sessionStorage.setItem(TRANSCODE_BACKGROUND_KEY, scan.status);
  } catch {
  }
}

if (location.pathname !== "/login") {
  checkBackgroundRuns();
  checkTranscodeBackground();
  setInterval(checkBackgroundRuns, 5000);
  setInterval(checkTranscodeBackground, 5000);
}

fetch("/api/session")
  .then((response) => response.json())
  .then((session) => {
    document.querySelectorAll("[data-logout]").forEach((link) => {
      link.hidden = !session.passwordEnabled;
    });
  })
  .catch(() => undefined);

async function updateCompareNavigation() {
  const compareLinks = document.querySelectorAll("[data-compare-link]");
  const uploadLinks = document.querySelectorAll("[data-uploads-link]");
  const transcodeLinks = document.querySelectorAll("[data-transcode-link]");
  const fillableLinks = document.querySelectorAll("[data-fillable-link]");
  const snipeLinks = document.querySelectorAll("[data-snipe-link]");
  if ((!compareLinks.length && !uploadLinks.length && !transcodeLinks.length && !fillableLinks.length && !snipeLinks.length) || location.pathname === "/login") return;
  try {
    const response = await fetch("/api/settings");
    if (!response.ok) return;
    const settings = await response.json();
    const compareAvailable = Boolean(settings.redacted?.saved && settings.orpheus?.saved);
    const uploadsAvailable = Boolean(settings.redacted?.saved || settings.orpheus?.saved);
    const transcodeAvailable = Boolean(settings.redacted?.saved);
    const fillableAvailable = Boolean(settings.redacted?.saved);
    const snipeAvailable = Boolean(settings.redacted?.saved);
    compareLinks.forEach((link) => {
      link.hidden = !compareAvailable;
    });
    uploadLinks.forEach((link) => {
      link.hidden = !uploadsAvailable;
    });
    transcodeLinks.forEach((link) => {
      link.hidden = !transcodeAvailable;
    });
    fillableLinks.forEach((link) => {
      link.hidden = !fillableAvailable;
    });
    snipeLinks.forEach((link) => {
      link.hidden = !snipeAvailable;
    });
  } catch {
  }
}

updateCompareNavigation();
window.addEventListener("pageshow", updateCompareNavigation);
window.addEventListener("gaplist-settings-changed", updateCompareNavigation);
