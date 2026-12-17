// Support page helper: old donation links with a hash still reach /donate.
if (window.location.pathname === '/support' && window.location.hash === '#donate') {
  window.location.replace('/donate');
}
