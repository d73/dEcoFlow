async function signIn() {
  const encoded = (location.hash || location.search).slice(1);
  if (!encoded) return;
  history.replaceState(null, "", location.pathname);
  const message = document.querySelector("p");
  message.textContent = "Signing in…";
  try {
    const response = await fetch("/dEcoFlow/session", {
      method: "POST", headers: { "X-dEcoFlow": "1" },
      body: decodeURIComponent(encoded), redirect: "error",
    });
    if (!response.ok) throw new Error();
    location.replace("/dEcoFlow/");
  } catch {
    message.textContent = "Could not sign in. Check your private link and try again.";
  }
}
void signIn();
window.addEventListener("hashchange", signIn);
