const form = document.querySelector("#login-form");
const password = document.querySelector("#login-password");
const errorBox = document.querySelector("#login-error");
const submit = document.querySelector("#login-submit");

const LOGIN_DESTINATIONS = new Map([
  ["/", "/"],
  ["/settings", "/settings"],
  ["/history", "/history"],
  ["/lists", "/lists"],
  ["/compare", "/compare"],
  ["/uploads", "/uploads"],
  ["/setup", "/setup"],
]);

function nextPage() {
  const next = new URLSearchParams(location.search).get("next") || "/";
  if (!next.startsWith("/") || next.startsWith("//") || next.includes("\\") || /[\u0000-\u001f\u007f]/.test(next)) return "/";
  const url = new URL(next, location.origin);
  if (url.origin !== location.origin || !LOGIN_DESTINATIONS.has(url.pathname)) return "/";
  return LOGIN_DESTINATIONS.get(url.pathname) + url.search + url.hash;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  errorBox.hidden = true;
  submit.disabled = true;
  try {
    const response = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: password.value }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Could not log in.");
    location.replace(nextPage());
  } catch (error) {
    errorBox.textContent = error.message;
    errorBox.hidden = false;
    password.select();
    submit.disabled = false;
  }
});
