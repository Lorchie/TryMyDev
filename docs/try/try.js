'use strict';

(function () {
  // The same addresses the desktop app accepts: a repository, a branch or a pull request.
  var PATTERN = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})(?:\/tree\/([A-Za-z0-9._\/-]{1,200})|\/pull\/([1-9][0-9]{0,6}))?\/?$/;

  function parse(text) {
    var match = PATTERN.exec(text);
    if (!match) return null;
    var repo = match[2];
    var branch = match[3];
    if (repo === '.' || repo === '..') return null;
    if (branch && (branch.indexOf('..') !== -1 || branch.indexOf('//') !== -1 || branch.charAt(0) === '/' || branch.slice(-1) === '/')) return null;
    return { owner: match[1], repo: repo, branch: branch, pull: match[4] };
  }

  function target() {
    var raw = location.hash.slice(1);
    try { raw = decodeURIComponent(raw); } catch (e) { return ''; }
    return raw.trim();
  }

  function show() {
    var url = target();
    var found = parse(url);
    document.getElementById('valid').hidden = !found;
    document.getElementById('invalid').hidden = !!found;
    if (!found) {
      document.getElementById('name').textContent = '';
      document.getElementById('kind').textContent = '';
      document.getElementById('open').setAttribute('href', '#');
      document.title = 'Try in TryMyDev';
      return;
    }
    var name = found.owner + '/' + found.repo;
    var kind = found.pull ? 'Pull request #' + found.pull
      : found.branch ? 'Branch ' + found.branch
      : 'Default branch';
    document.getElementById('name').textContent = name;
    document.getElementById('kind').textContent = kind;
    document.getElementById('open').setAttribute('href', 'trymydev://open?url=' + encodeURIComponent(url.replace(/\/$/, '')));
    document.getElementById('source').setAttribute('href', url);
    document.title = name + ' · Try in TryMyDev';
  }

  // An iPad says it is a Mac; only its touch screen tells.
  function system() {
    var agent = navigator.userAgent;
    if (/Android|iPhone|iPad|iPod/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1)) return 'other';
    if (/Windows/.test(agent)) return 'windows';
    if (/Macintosh/.test(agent)) return 'mac';
    return /Linux|X11/.test(agent) ? 'linux' : 'other';
  }

  document.querySelector('[data-os="' + system() + '"]').hidden = false;
  window.addEventListener('hashchange', show);
  show();
})();
