/* Search box for long dropdowns.
 *
 * Any <select> with more than THRESHOLD options gets a small filter input just
 * above it. Typing hides options whose text does not match; the selected option
 * and the empty placeholder always stay. Selects are watched, so dropdowns that
 * are filled or refilled later (the layering pickers) pick this up on their own.
 *
 * Exposed as window.Sillage.SelectSearch.
 */
(function (root, document) {
  'use strict';

  var Sillage = root.Sillage = root.Sillage || {};
  var THRESHOLD = 10;
  var boxes = new WeakMap();

  function norm(text) {
    return String(text || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  }

  function apply(select, query) {
    var q = norm(query).trim();
    Array.prototype.forEach.call(select.options, function (opt) {
      var keep = !q || opt.value === '' || opt.selected || norm(opt.text).indexOf(q) !== -1;
      opt.hidden = !keep;
      opt.disabled = !keep && opt.value !== '';
    });
  }

  function makeBox(select) {
    var input = document.createElement('input');
    input.type = 'search';
    input.className = 'select-search';
    input.placeholder = 'Search ' + select.options.length + ' options…';
    input.setAttribute('aria-label', 'Filter the next dropdown');
    input.autocomplete = 'off';
    input.addEventListener('input', function () {
      apply(select, input.value);
      /* Jump to the first match so Enter/blur picks something useful. */
      var first = Array.prototype.filter.call(select.options, function (o) {
        return !o.hidden && o.value !== '';
      })[0];
      if (input.value && first && select.value !== first.value) {
        select.value = first.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    input.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') { event.preventDefault(); select.focus(); }
    });
    select.parentNode.insertBefore(input, select);
    return input;
  }

  function enhance(select) {
    if (!select || !select.parentNode || select.multiple) return;
    var box = boxes.get(select);
    var long = select.options.length > THRESHOLD;
    if (long && !box) {
      box = makeBox(select);
      boxes.set(select, box);
    }
    if (!box) return;
    box.hidden = !long;
    if (long) {
      box.placeholder = 'Search ' + select.options.length + ' options…';
      apply(select, box.value);
    } else {
      box.value = '';
      apply(select, '');
    }
  }

  function scan() {
    document.querySelectorAll('select').forEach(enhance);
  }

  var pending = false;
  function schedule() {
    if (pending) return;
    pending = true;
    root.requestAnimationFrame(function () { pending = false; scan(); });
  }

  function init() {
    scan();
    if ('MutationObserver' in root) {
      /* Only option lists changing matters; our own input insertions are not
       * option changes, so this cannot loop. */
      new root.MutationObserver(function (records) {
        for (var i = 0; i < records.length; i++) {
          var t = records[i].target;
          if (t.tagName === 'SELECT' || t.tagName === 'TBODY' || t.querySelector && t.querySelector('select')) {
            schedule();
            return;
          }
        }
      }).observe(document.body, { childList: true, subtree: true });
    }
  }

  Sillage.SelectSearch = { THRESHOLD: THRESHOLD, enhance: enhance, scan: scan };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(window, document);
