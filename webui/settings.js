async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
  return data;
}

let settingsReadOnly = false;
const savedCredentials = {};

function typedCredential(id) {
  if (id === "tidal") {
    return Boolean(document.querySelector("#key-tidalClientId").value.trim() || document.querySelector("#key-tidalClientSecret").value.trim());
  }
  return Boolean(document.querySelector(`#key-${id}`)?.value.trim());
}

function updateCredentialActions() {
  for (const id of ["redacted", "orpheus", "dic", "discogs", "tidal"]) {
    const saved = Boolean(savedCredentials[id]);
    const test = document.querySelector(`[data-test="${id}"]`);
    const remove = document.querySelector(`[data-clear="${id}"]`);
    const canTestTyped = id !== "tidal" && typedCredential(id);
    if (test) {
      test.disabled = settingsReadOnly || (!saved && !canTestTyped);
      test.title = test.disabled && !settingsReadOnly
        ? id === "tidal" ? "Save the TIDAL credentials before testing them." : "Enter a value or save one before testing."
        : "";
    }
    if (remove) {
      remove.hidden = !saved;
      remove.disabled = settingsReadOnly;
    }
  }
}

function showSaved(settings) {
  settingsReadOnly = Boolean(settings.configReadOnly);
  for (const id of ["redacted", "orpheus", "dic", "discogs"]) {
    savedCredentials[id] = Boolean(settings[id]?.saved);
  }
  savedCredentials.tidal = Boolean(settings.tidalClientId?.saved && settings.tidalClientSecret?.saved);
  for (const id of ["redacted", "orpheus", "dic", "discogs"]) {
    const info = settings[id] || {};
    const saved = document.querySelector(`#saved-${id}`);
    if (info.saved) {
      const label = id === "discogs" || id === "orpheus" ? "Token saved" : id === "dic" ? "Session cookie saved" : "Key saved";
      saved.textContent = label;
      saved.className = "key-status ok";
    } else {
      saved.textContent = id === "discogs" || id === "orpheus" ? "No token saved" : id === "dic" ? "No session cookie saved" : "No key saved";
      saved.className = "key-status";
    }
  }
  applyReadOnly(Boolean(settings.configReadOnly));
  const tidal = document.querySelector("#saved-tidal");
  if (settings.tidalClientId?.saved && settings.tidalClientSecret?.saved) {
    tidal.textContent = "Client ID and client secret saved";
    tidal.className = "key-status ok";
  } else {
    tidal.textContent = "No TIDAL credentials saved";
    tidal.className = "key-status";
  }
  savedCredentials.qbit = Boolean(settings.qbit?.saved);
  const qbit = document.querySelector("#saved-qbit");
  if (qbit) {
    qbit.textContent = settings.qbit?.saved ? "qBittorrent WebUI saved" : "No qBittorrent WebUI saved";
    qbit.className = settings.qbit?.saved ? "key-status ok" : "key-status";
  }
  updateCredentialActions();
  updateQbitActions();
}

function qbitPayload() {
  const url = document.querySelector("#key-qbitUrl").value.trim();
  const user = document.querySelector("#key-qbitUser").value.trim();
  const password = document.querySelector("#key-qbitPassword").value.trim();
  const payload = {};
  if (url) payload.qbitUrl = url;
  if (user) payload.qbitUser = user;
  if (password) payload.qbitPassword = password;
  return payload;
}

function updateQbitActions() {
  const saved = Boolean(savedCredentials.qbit);
  const test = document.querySelector("#qbit-test");
  const remove = document.querySelector("#qbit-clear");
  const typed = Boolean(qbitPayload().qbitUrl || qbitPayload().qbitUser || qbitPayload().qbitPassword);
  if (test) test.disabled = settingsReadOnly || (!saved && !typed);
  if (remove) {
    remove.hidden = !saved;
    remove.disabled = settingsReadOnly;
  }
}

document.querySelectorAll("[data-key-form] input").forEach((input) => {
  input.addEventListener("input", updateCredentialActions);
});
document.querySelectorAll("#qbit-form input").forEach((input) => {
  input.addEventListener("input", updateQbitActions);
});

function applyReadOnly(readOnly) {
  document.querySelector("#readonly-alert").hidden = !readOnly;
  document.querySelectorAll("main input, main button, main select, main textarea").forEach((control) => {
    control.disabled = readOnly;
  });
}

const initialSettings = api("/api/settings");

async function load() {
  try {
    showSaved(await initialSettings);
  } catch (error) {
    for (const id of ["redacted", "orpheus", "dic", "discogs", "tidal", "qbit"]) {
      const saved = document.querySelector(`#saved-${id}`);
      saved.textContent = error.message;
      saved.className = "key-status bad";
    }
  }
}

function setStatus(id, message, kind = "") {
  const status = document.querySelector(`#status-${id}`);
  status.textContent = message;
  status.className = `key-status ${kind}`.trim();
}

document.querySelectorAll("[data-key-form]").forEach((form) => {
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const id = form.dataset.keyForm;
    let payload;
    const inputs = [];
    if (id === "tidal") {
      const clientId = document.querySelector("#key-tidalClientId");
      const clientSecret = document.querySelector("#key-tidalClientSecret");
      inputs.push(clientId, clientSecret);
      if (!clientId.value.trim() && !clientSecret.value.trim()) {
        setStatus(id, "Enter the TIDAL client ID and client secret before saving.", "bad");
        return;
      }
      payload = { tidalClientId: clientId.value.trim(), tidalClientSecret: clientSecret.value.trim() };
    } else {
      const input = document.querySelector(`#key-${id}`);
      inputs.push(input);
      const value = input.value.trim();
      if (!value) {
        setStatus(id, id === "dic" ? "Enter the session cookie before saving." : id === "orpheus" || id === "discogs" ? "Enter a token before saving." : "Enter a key before saving.", "bad");
        return;
      }
      payload = { [id]: value };
    }
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    setStatus(id, id === "discogs" || id === "tidal" ? "Checking the credentials…" : id === "dic" ? "Checking the session cookie with DIC…" : id === "orpheus" ? "Checking the token with Orpheus…" : "Checking the key with the tracker…");
    try {
      const settings = await api("/api/settings", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      for (const input of inputs) input.value = "";
      showSaved(settings);
      showLinkVisibility(settings);
      window.dispatchEvent(new Event("gaplist-settings-changed"));
      setStatus(id, id === "dic" ? "Session cookie checked and saved." : id === "orpheus" || id === "discogs" ? "Token checked and saved." : "Key checked and saved.", "ok");
    } catch (error) {
      setStatus(id, error.message, "bad");
    } finally {
      button.disabled = false;
    }
  });
});

document.querySelectorAll("[data-test]").forEach((button) => {
  button.addEventListener("click", async () => {
    const id = button.dataset.test;
    const input = document.querySelector(`#key-${id}`);
    const typed = input ? input.value.trim() : "";
    setStatus(id, "Checking…");
    try {
      const result = await api("/api/test-tracker", {
        method: "POST",
        body: JSON.stringify({ tracker: id, apiKey: typed }),
      });
      setStatus(id, result.username ? `Connected as ${result.username}.` : "Connected.", "ok");
    } catch (error) {
      setStatus(id, error.message, "bad");
    }
  });
});

document.querySelectorAll("[data-clear]").forEach((button) => {
  button.addEventListener("click", async () => {
    const id = button.dataset.clear;
    const label = {
      redacted: "Remove the saved Redacted API key?",
      orpheus: "Remove the saved Orpheus API token?",
      dic: "Remove the saved DIC session cookie?",
      discogs: "Remove the saved Discogs personal access token?",
      tidal: "Remove the saved TIDAL client ID and client secret?",
    }[id] || "Remove the saved credentials?";
    if (!(await askConfirm(label, { confirmLabel: button.textContent.trim(), danger: true }))) return;
    try {
      const settings = await api("/api/settings", {
        method: "POST",
        body: JSON.stringify({ [`clear_${id}`]: true }),
      });
      if (id === "tidal") {
        document.querySelector("#key-tidalClientId").value = "";
        document.querySelector("#key-tidalClientSecret").value = "";
      } else {
        document.querySelector(`#key-${id}`).value = "";
      }
      showSaved(settings);
      showLinkVisibility(settings);
      window.dispatchEvent(new Event("gaplist-settings-changed"));
      setStatus(id, id === "dic" ? "Session cookie removed." : "Key removed.");
    } catch (error) {
      setStatus(id, error.message, "bad");
    }
  });
});

function showLinkVisibility(settings) {
  const hiddenServices = new Set(Array.isArray(settings.hiddenLinkServices) ? settings.hiddenLinkServices : []);
  const discogsSaved = Boolean(settings.discogs?.saved);
  const readOnly = Boolean(settings.configReadOnly);
  document.querySelectorAll('input[name="visibleLink"]').forEach((box) => {
    const unavailable = box.value === "discogs" && !discogsSaved;
    box.checked = !unavailable && !hiddenServices.has(box.value);
    box.disabled = readOnly || unavailable;
    box.closest("label").title = unavailable ? "Save a Discogs personal access token to show Discogs links." : "";
    if (box.value === "discogs") box.closest("label").hidden = unavailable;
  });
}

let linkVisibilitySave = Promise.resolve();

document.querySelectorAll('input[name="visibleLink"]').forEach((box) => {
  box.addEventListener("change", () => {
    const hiddenLinkServices = [...document.querySelectorAll('input[name="visibleLink"]')]
      .filter((item) => !item.checked)
      .map((item) => item.value);
    const status = document.querySelector("#link-visibility-status");
    linkVisibilitySave = linkVisibilitySave
      .then(() => api("/api/settings/links", {
        method: "POST",
        body: JSON.stringify({ hiddenLinkServices }),
      }))
      .then((result) => {
        status.textContent = "Saved.";
        status.className = "key-status ok";
        return result;
      })
      .catch((error) => {
        status.textContent = error.message;
        status.className = "key-status bad";
      });
  });
});

initialSettings
  .then((settings) => showLinkVisibility(settings))
  .catch(() => {});

const historyStatus = document.querySelector("#history-settings-status");
const historyRetentionInput = document.querySelector("#history-retention");

function setHistoryStatus(message, kind = "") {
  historyStatus.textContent = message;
  historyStatus.className = `key-status ${kind}`.trim();
}

initialSettings
  .then((settings) => {
    if (Number.isFinite(Number(settings.historyRetention))) historyRetentionInput.value = String(settings.historyRetention);
    const hint = document.querySelector("#history-retention-hint");
    if (hint && settings.redacted?.saved === true && settings.orpheus?.saved === true) {
      hint.textContent = "Older runs are removed when the number of saved discovery runs or saved comparisons exceeds this limit. Each type is counted separately. 0 keeps no history. The default is 100.";
    }
  })
  .catch(() => {});

document.querySelector("#history-retention-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const value = historyRetentionInput.value.trim();
  if (value === "") {
    setHistoryStatus("Enter how many runs to keep, from 0 to 10000.", "bad");
    return;
  }
  try {
    const result = await api("/api/settings/history", {
      method: "POST",
      body: JSON.stringify({ historyRetention: Number(value) }),
    });
    historyRetentionInput.value = String(result.historyRetention);
    const removed = result.removed ? ` Removed ${result.removed} older ${result.removed === 1 ? "run" : "runs"}.` : "";
    setHistoryStatus(`Saved. Keeping ${result.historyRetention} ${result.historyRetention === 1 ? "run" : "runs"}.${removed}`, "ok");
  } catch (error) {
    setHistoryStatus(error.message, "bad");
  }
});

document.querySelector("#clear-history").addEventListener("click", async () => {
  if (!(await askConfirm("Delete all saved runs from history? Uploaded and skipped marks are kept.", { confirmLabel: "Delete", danger: true }))) return;
  try {
    const result = await api("/api/history", { method: "DELETE" });
    setHistoryStatus(`Deleted ${result.removed} ${result.removed === 1 ? "run" : "runs"} from history.`, "ok");
  } catch (error) {
    setHistoryStatus(error.message, "bad");
  }
});

const hideMarked = document.querySelector("#hide-marked");
const markedStatus = document.querySelector("#marked-settings-status");

initialSettings
  .then((settings) => {
    hideMarked.checked = settings.hideMarkedReleases === true;
    if (settings.configReadOnly) hideMarked.disabled = true;
  })
  .catch(() => {});

hideMarked.addEventListener("change", async () => {
  try {
    const result = await api("/api/settings/marked", {
      method: "POST",
      body: JSON.stringify({ hideMarkedReleases: hideMarked.checked }),
    });
    hideMarked.checked = result.hideMarkedReleases;
    markedStatus.textContent = "Saved.";
    markedStatus.className = "key-status ok";
  } catch (error) {
    hideMarked.checked = !hideMarked.checked;
    markedStatus.textContent = error.message;
    markedStatus.className = "key-status bad";
  }
});

document.querySelector("#qbit-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const payload = qbitPayload();
  if (!payload.qbitUrl && !payload.qbitUser && !payload.qbitPassword) {
    setStatus("qbit", "Enter the qBittorrent address, username, and password.", "bad");
    return;
  }
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  setStatus("qbit", "Checking the qBittorrent login…");
  try {
    const settings = await api("/api/settings", { method: "POST", body: JSON.stringify(payload) });
    for (const id of ["key-qbitUrl", "key-qbitUser", "key-qbitPassword"]) document.querySelector(`#${id}`).value = "";
    showSaved(settings);
    window.dispatchEvent(new Event("gaplist-settings-changed"));
    setStatus("qbit", "qBittorrent checked and saved.", "ok");
  } catch (error) {
    setStatus("qbit", error.message, "bad");
  } finally {
    button.disabled = settingsReadOnly;
  }
});

document.querySelector("#qbit-test").addEventListener("click", async () => {
  setStatus("qbit", "Checking…");
  try {
    await api("/api/test-tracker", { method: "POST", body: JSON.stringify({ tracker: "qbit", ...qbitPayload() }) });
    setStatus("qbit", "Connected.", "ok");
  } catch (error) {
    setStatus("qbit", error.message, "bad");
  }
});

document.querySelector("#qbit-clear").addEventListener("click", async () => {
  if (!(await askConfirm("Remove the saved qBittorrent WebUI?", { confirmLabel: "Remove qBittorrent", danger: true }))) return;
  try {
    const settings = await api("/api/settings", { method: "POST", body: JSON.stringify({ clear_qbit: true }) });
    for (const id of ["key-qbitUrl", "key-qbitUser", "key-qbitPassword"]) document.querySelector(`#${id}`).value = "";
    showSaved(settings);
    window.dispatchEvent(new Event("gaplist-settings-changed"));
    setStatus("qbit", "qBittorrent removed.");
  } catch (error) {
    setStatus("qbit", error.message, "bad");
  }
});

load();
