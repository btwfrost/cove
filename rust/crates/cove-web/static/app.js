// Small, dependency-free enhancements for the server-rendered Rust web UI.
(function () {
  'use strict';

  var toggle = document.querySelector('[data-members-toggle]');
  if (toggle) {
    toggle.addEventListener('click', function () {
      document.body.classList.toggle('members-open');
    });
  }

  var composer = document.querySelector('[data-composer]');
  if (composer) {
    var input = composer.querySelector('textarea');
    var hint = document.querySelector('[data-composer-hint]');
    composer.addEventListener('submit', function (event) {
      event.preventDefault();
      if (hint) {
        hint.textContent = 'Preview only. Live sending connects through the Rust API and WebSocket service in a later step.';
      }
      if (input) input.focus();
    });
    if (input) {
      input.addEventListener('keydown', function (event) {
        if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault();
          composer.requestSubmit ? composer.requestSubmit() : composer.dispatchEvent(new Event('submit', { cancelable: true }));
        }
      });
    }
  }
})();
