// Small helpers shared by the server-rendered public page scripts.
export function setNotice(element, text, error) {
  if (!element) return;
  element.hidden = !text;
  element.textContent = text || '';
  element.classList.toggle('p-notice-error', Boolean(error));
}

export async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}
