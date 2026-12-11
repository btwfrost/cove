// Load the two web fonts after the page is usable, not before it paints.
// An inline handler would need 'unsafe-inline' in the CSP, so this small file
// does the same job with a real script that the policy already allows.
(function () {
  var href =
    'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Space+Grotesk:wght@500;600;700&display=swap';
  var link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  link.crossOrigin = 'anonymous';
  document.head.appendChild(link);
})();
