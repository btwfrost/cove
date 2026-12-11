'use strict';

// The sign-in page talks to the main process only. The main process makes the
// HTTPS request, keeps any session cookie in the app's own cookie jar, and then
// opens the app window. No password is put in a URL, a log or the DOM.

const bridge = window.coveLogin;
const loginForm = document.getElementById('login-form');
const codeForm = document.getElementById('code-form');
const usernameInput = document.getElementById('username');
const passwordInput = document.getElementById('password');
const codeInput = document.getElementById('code');
const errorBox = document.getElementById('error');
const codeErrorBox = document.getElementById('code-error');
const submitButton = document.getElementById('submit');
const submitLabel = document.getElementById('submit-label');
const spinner = document.getElementById('spinner');
const codeButton = document.getElementById('code-submit');
const codeLabel = document.getElementById('code-label');
const codeSpinner = document.getElementById('code-spinner');
const backButton = document.getElementById('back');
const versionLabel = document.getElementById('version');

let challenge = null;
let busy = false;

if (versionLabel && bridge?.version) versionLabel.textContent = bridge.version;

function setError(box, message) {
  if (!box) return;
  if (message) {
    box.textContent = message;
    box.hidden = false;
  } else {
    box.textContent = '';
    box.hidden = true;
  }
}

function setBusy(kind, value) {
  busy = value;
  const form = kind === 'code' ? codeForm : loginForm;
  const button = kind === 'code' ? codeButton : submitButton;
  const label = kind === 'code' ? codeLabel : submitLabel;
  const spin = kind === 'code' ? codeSpinner : spinner;
  if (button) button.disabled = value;
  if (spin) spin.hidden = !value;
  if (label) {
    if (kind === 'code') label.textContent = value ? 'Checking…' : 'Continue';
    else label.textContent = value ? 'Signing in…' : 'Sign in';
  }
  if (form) form.setAttribute('aria-busy', value ? 'true' : 'false');
}

function showCodeStep() {
  loginForm?.setAttribute('hidden', '');
  codeForm?.removeAttribute('hidden');
  setError(errorBox, null);
  if (codeInput) {
    codeInput.value = '';
    codeInput.focus();
  }
}

function showLoginStep() {
  challenge = null;
  codeForm?.setAttribute('hidden', '');
  loginForm?.removeAttribute('hidden');
  setError(codeErrorBox, null);
  setBusy('code', false);
  usernameInput?.focus();
  usernameInput?.select();
}

async function signIn(event) {
  event?.preventDefault();
  if (busy) return;

  const username = (usernameInput?.value ?? '').trim();
  const password = passwordInput?.value ?? '';
  if (!username) {
    setError(errorBox, 'Type your username.');
    usernameInput?.focus();
    return;
  }
  if (!password) {
    setError(errorBox, 'Type your password.');
    passwordInput?.focus();
    return;
  }

  setError(errorBox, null);
  setBusy('login', true);

  try {
    const result = await bridge.signIn({ username, password });
    if (result?.ok) {
      // The main process closes this window and opens the app. Keep the button
      // busy so a second click cannot send the password again.
      setBusy('login', true);
      return;
    }
    if (result?.twoFactor && result?.challenge) {
      challenge = result.challenge;
      setBusy('login', false);
      passwordInput.value = '';
      showCodeStep();
      return;
    }
    setError(errorBox, result?.error || 'Could not sign in. Try again.');
  } catch {
    setError(errorBox, 'The app could not reach Cove. Check your connection.');
  }
  setBusy('login', false);
  passwordInput?.focus();
}

async function submitCode(event) {
  event?.preventDefault();
  if (busy || !challenge) return;

  const code = (codeInput?.value ?? '').trim();
  if (code.length < 6) {
    setError(codeErrorBox, 'Type the 6-digit code, or a recovery code.');
    codeInput?.focus();
    return;
  }

  setError(codeErrorBox, null);
  setBusy('code', true);
  try {
    const result = await bridge.twoFactor({ challenge, code });
    if (result?.ok) {
      setBusy('code', true);
      return;
    }
    if (result?.expired) {
      setError(codeErrorBox, 'That sign-in expired. Type your password again.');
      showLoginStep();
      return;
    }
    setError(codeErrorBox, result?.error || 'That code did not work.');
  } catch {
    setError(codeErrorBox, 'The app could not reach Cove. Check your connection.');
  }
  setBusy('code', false);
  codeInput?.select();
}

loginForm?.addEventListener('submit', signIn);
codeForm?.addEventListener('submit', submitCode);
backButton?.addEventListener('click', showLoginStep);

document.getElementById('create')?.addEventListener('click', () => {
  // Sign-up needs the bot check, so it opens in the normal browser.
  bridge?.openCreate();
});

document.getElementById('browser')?.addEventListener('click', () => {
  bridge?.openBrowser();
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && challenge) {
    event.preventDefault();
    showLoginStep();
  }
});
