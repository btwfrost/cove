// Compatibility entry for HTML cached before each page got its own helper.
// New pages load only their own helper file.
(function () {
  'use strict';

  var path = window.location.pathname;
  var helper =
    path === '/donate'
      ? './public-donate.js'
      : path === '/contact'
        ? './public-contact.js'
        : path === '/status'
          ? './public-status.js'
          : path === '/support'
            ? './public-support.js'
            : '';
  if (helper) void import(helper);
})();
