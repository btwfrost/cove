'use strict';

// The sign-in page talks to the main process only. The main process makes the
// HTTPS request, keeps any session cookie in the app's own cookie jar, and then
// opens the app window. No password is put in a URL, a log or the DOM.

const bridge = window.coveLogin;
const loginForm = document.getElementById('login-form');
const codeForm = document.getElementById('code-form');
const forgotForm = document.getElementById('forgot-form');
const resetForm = document.getElementById('reset-form');
const usernameInput = document.getElementById('username');
const passwordInput = document.getElementById('password');
const codeInput = document.getElementById('code');
const forgotInput = document.getElementById('forgot-identifier');
const resetCodeInput = document.getElementById('reset-code');
const newPasswordInput = document.getElementById('new-password');
const confirmPasswordInput = document.getElementById('confirm-password');
const errorBox = document.getElementById('error');
const codeErrorBox = document.getElementById('code-error');
const forgotErrorBox = document.getElementById('forgot-error');
const resetErrorBox = document.getElementById('reset-error');
const noticeBox = document.getElementById('notice');
const submitButton = document.getElementById('submit');
const submitLabel = document.getElementById('submit-label');
const spinner = document.getElementById('spinner');
const codeButton = document.getElementById('code-submit');
const codeLabel = document.getElementById('code-label');
const codeSpinner = document.getElementById('code-spinner');
const forgotButton = document.getElementById('forgot-submit');
const forgotLabel = document.getElementById('forgot-label');
const forgotSpinner = document.getElementById('forgot-spinner');
const resetButton = document.getElementById('reset-submit');
const resetLabel = document.getElementById('reset-label');
const resetSpinner = document.getElementById('reset-spinner');
const backButton = document.getElementById('back');
const forgotBack = document.getElementById('forgot-back');
const resetBack = document.getElementById('reset-back');
const resendButton = document.getElementById('resend');
const forgotLink = document.getElementById('forgot');
const versionLabel = document.getElementById('version');

let challenge = null;
let resetIdentifier = '';
let busy = false;

if (versionLabel && bridge?.version) versionLabel.textContent = bridge.version;

const FORMS = {
  login: { form: loginForm, button: submitButton, label: submitLabel, spin: spinner, idle: 'Sign in', work: 'Signing in…' },
  code: { form: codeForm, button: codeButton, label: codeLabel, spin: codeSpinner, idle: 'Continue', work: 'Checking…' },
  forgot: { form: forgotForm, button: forgotButton, label: forgotLabel, spin: forgotSpinner, idle: 'Send reset code', work: 'Sending…' },
  reset: { form: resetForm, button: resetButton, label: resetLabel, spin: resetSpinner, idle: 'Change password', work: 'Changing…' },
};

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

function setNotice(message) {
  if (!noticeBox) return;
  if (message) {
    noticeBox.textContent = message;
    noticeBox.hidden = false;
  } else {
    noticeBox.textContent = '';
    noticeBox.hidden = true;
  }
}

function setBusy(kind, value) {
  busy = value;
  const parts = FORMS[kind] ?? FORMS.login;
  if (parts.button) parts.button.disabled = value;
  if (parts.spin) parts.spin.hidden = !value;
  if (parts.label) parts.label.textContent = value ? parts.work : parts.idle;
  if (parts.form) parts.form.setAttribute('aria-busy', value ? 'true' : 'false');
}

function showOnly(next) {
  for (const form of [loginForm, codeForm, forgotForm, resetForm]) {
    if (form) form.hidden = form !== next;
  }
}

function showCodeStep() {
  showOnly(codeForm);
  setError(errorBox, null);
  setNotice(null);
  if (codeInput) {
    codeInput.value = '';
    codeInput.focus();
  }
}

function showLoginStep(message) {
  challenge = null;
  showOnly(loginForm);
  setError(codeErrorBox, null);
  setError(forgotErrorBox, null);
  setError(resetErrorBox, null);
  setBusy('code', false);
  setBusy('forgot', false);
  setBusy('reset', false);
  setNotice(message || null);
  usernameInput?.focus();
  usernameInput?.select();
}

function showForgotStep() {
  challenge = null;
  showOnly(forgotForm);
  setError(errorBox, null);
  setError(codeErrorBox, null);
  setNotice(null);
  if (forgotInput) {
    forgotInput.value = usernameInput?.value.trim() || '';
    forgotInput.focus();
    forgotInput.select();
  }
}

function showResetStep(message) {
  showOnly(resetForm);
  setError(forgotErrorBox, null);
  setNotice(null);
  if (resetCodeInput) {
    resetCodeInput.value = '';
    resetCodeInput.focus();
  }
  const hint = document.getElementById('reset-hint');
  if (hint) {
    hint.textContent =
      message ||
      'Type the 6-digit code from the email, then choose a new password. The code expires in 15 minutes.';
  }
}

async function signIn(event) {
  event?.preventDefault();
  if (busy) return;

  const username = (usernameInput?.value ?? '').trim();
  const password = passwordInput?.value ?? '';
  if (!username) {
    setError(errorBox, 'Type your username or email.');
    usernameInput?.focus();
    return;
  }
  if (!password) {
    setError(errorBox, 'Type your password.');
    passwordInput?.focus();
    return;
  }

  setError(errorBox, null);
  setNotice(null);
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

async function sendResetCode(event) {
  event?.preventDefault();
  if (busy) return;
  const identifier = (forgotInput?.value ?? '').trim();
  if (!identifier) {
    setError(forgotErrorBox, 'Type your username or email.');
    forgotInput?.focus();
    return;
  }

  setError(forgotErrorBox, null);
  setBusy('forgot', true);
  try {
    const result = await bridge.forgotPassword(identifier);
    if (result?.ok) {
      resetIdentifier = identifier;
      setBusy('forgot', false);
      showResetStep(result.message);
      return;
    }
    setError(forgotErrorBox, result?.error || 'Could not send the code.');
  } catch {
    setError(forgotErrorBox, 'The app could not reach Cove. Check your connection.');
  }
  setBusy('forgot', false);
}

async function resetPassword(event) {
  event?.preventDefault();
  if (busy) return;
  const code = (resetCodeInput?.value ?? '').trim();
  const password = newPasswordInput?.value ?? '';
  const confirm = confirmPasswordInput?.value ?? '';
  if (code.length !== 6) {
    setError(resetErrorBox, 'Type the 6-digit reset code.');
    resetCodeInput?.focus();
    return;
  }
  if (password.length < 8) {
    setError(resetErrorBox, 'Use at least 8 characters for the new password.');
    newPasswordInput?.focus();
    return;
  }
  if (password !== confirm) {
    setError(resetErrorBox, 'The two passwords do not match.');
    confirmPasswordInput?.focus();
    return;
  }

  setError(resetErrorBox, null);
  setBusy('reset', true);
  try {
    const result = await bridge.resetPassword({ identifier: resetIdentifier, code, password });
    if (result?.ok) {
      if (usernameInput) usernameInput.value = resetIdentifier;
      if (passwordInput) passwordInput.value = '';
      setBusy('reset', false);
      showLoginStep('Password changed. Sign in with the new one.');
      passwordInput?.focus();
      return;
    }
    setError(resetErrorBox, result?.error || 'That code did not work.');
  } catch {
    setError(resetErrorBox, 'The app could not reach Cove. Check your connection.');
  }
  setBusy('reset', false);
}

async function resendResetCode() {
  if (busy || !resetIdentifier) return;
  setError(resetErrorBox, null);
  setBusy('reset', true);
  try {
    const result = await bridge.forgotPassword(resetIdentifier);
    if (result?.ok) {
      showResetStep(result.message || 'A new code is on its way.');
      return;
    }
    setError(resetErrorBox, result?.error || 'Could not send another code.');
  } catch {
    setError(resetErrorBox, 'The app could not reach Cove. Check your connection.');
  }
  setBusy('reset', false);
}

loginForm?.addEventListener('submit', signIn);
codeForm?.addEventListener('submit', submitCode);
forgotForm?.addEventListener('submit', sendResetCode);
resetForm?.addEventListener('submit', resetPassword);
backButton?.addEventListener('click', () => showLoginStep());
forgotBack?.addEventListener('click', () => showLoginStep());
resetBack?.addEventListener('click', () => showLoginStep());
resendButton?.addEventListener('click', () => void resendResetCode());
forgotLink?.addEventListener('click', showForgotStep);

document.getElementById('create')?.addEventListener('click', () => {
  // Sign-up needs the bot check, so it opens in the normal browser.
  bridge?.openCreate();
});

document.getElementById('browser')?.addEventListener('click', () => {
  bridge?.openBrowser();
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (challenge) {
    event.preventDefault();
    showLoginStep();
  } else if (forgotForm && !forgotForm.hidden) {
    event.preventDefault();
    showLoginStep();
  } else if (resetForm && !resetForm.hidden) {
    event.preventDefault();
    showLoginStep();
  }
});
