const form = document.querySelector("form");
const button = form.querySelector("button");
const status = document.querySelector("#status");

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  button.disabled = true;
  status.textContent = "Submitting invitation...";
  try {
    const response = await fetch("/api/invitations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Object.fromEntries(new FormData(form)))
    });
    if (response.status === 401) {
      status.textContent = "Your session expired. Reload the page and sign in again.";
      return;
    }
    const { message, requestId } = await response.json();
    status.textContent = `${message} Reference: ${requestId}.`;
    if (response.status === 202) form.reset();
  } catch {
    status.textContent = "Could not confirm the response. Check with an administrator before resending.";
  } finally {
    button.disabled = false;
  }
});
button.disabled = false;
