// Contact page helper: topic buttons, message counter and private sending.
import { CONTACT_COPY } from '/shared/publicContent.js';
import { readJson, setNotice } from './public-shared.js';

(function () {
  'use strict';

  var contactForm = document.getElementById('contact-form');
  if (!contactForm) return;

  var messageBox = document.getElementById('contact-message');
  var counter = document.getElementById('contact-count');
  var sendButton = document.getElementById('contact-send');
  var contactStatus = document.getElementById('contact-status');
  var topicButtons = Array.prototype.slice.call(contactForm.querySelectorAll('.p-topic'));
  var topic = 'privacy';

  topicButtons.forEach(function (button) {
    button.addEventListener('click', function () {
      topic = button.dataset.topic || 'privacy';
      topicButtons.forEach(function (item) {
        item.setAttribute('aria-pressed', String(item === button));
      });
    });
  });

  function updateContact() {
    var length = messageBox.value.length;
    if (counter) counter.textContent = length + ' / 4000';
    if (sendButton) sendButton.disabled = messageBox.value.trim().length < 10;
  }
  messageBox.addEventListener('input', updateContact);
  updateContact();

  contactForm.addEventListener('submit', async function (event) {
    event.preventDefault();
    if (sendButton.disabled) return;
    sendButton.disabled = true;
    sendButton.textContent = 'Sending…';
    setNotice(contactStatus, '', false);
    try {
      var response = await fetch('/api/contact', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ topic: topic, message: messageBox.value.trim() }),
      });
      var data = await readJson(response);
      if (!response.ok) {
        throw new Error(
          response.status === 401
            ? 'Sign in first, then send the message.'
            : (data && data.error) || 'Could not send the message.',
        );
      }
      setNotice(contactStatus, `${CONTACT_COPY.sentTitle} ${CONTACT_COPY.sentBody}`, false);
      messageBox.value = '';
    } catch (error) {
      setNotice(contactStatus, error instanceof Error ? error.message : 'Could not send the message.', true);
    }
    sendButton.textContent = CONTACT_COPY.sendLabel;
    updateContact();
  });
})();
