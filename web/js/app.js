/* DOM wiring: form, live prediction, log table, backup and restore.
 *
 * All persistence goes through Sillage.Store; all scoring through Sillage.Predict.
 * This file holds no schema knowledge and no scoring rules on purpose — when the
 * Python model is exported, only predict.js changes.
 *
 * Exposed as window.Sillage.App.
 */
(function (root, document) {
  'use strict';

  var Sillage = root.Sillage = root.Sillage || {};
  var Store = Sillage.Store;
  var Predict = Sillage.Predict;

  var tags = { top: [], mid: [], base: [] };
  /* Selected scent families, in the order they were picked. A perfume can sit in
   * several (a spicy woody oriental is all three), so this is a list, not one value. */
  var families = [];
  var pendingImport = null;
  /* perfume_id being edited, or null when the form logs a new entry. */
  var editingId = null;
  /* Log view state: search text and current page (1-based). */
  var logQuery = '';
  var logPage = 1;

  function $(id) { return document.getElementById(id); }

  /* User-entered text goes through this before it ever reaches innerHTML. The old
   * page interpolated brand and note names straight into the table markup. */
  function esc(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /* action: optional { label, run } — shows a button (e.g. Undo) and keeps the
   * toast up longer so there is time to press it. */
  function showToast(message, action) {
    var toast = $('toast');
    toast.textContent = message;
    toast.classList.toggle('has-action', !!action);
    if (action) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-action';
      btn.textContent = action.label;
      btn.addEventListener('click', function () {
        toast.classList.remove('show');
        action.run();
      });
      toast.appendChild(btn);
    }
    toast.classList.add('show');
    root.clearTimeout(showToast._timer);
    showToast._timer = root.setTimeout(function () {
      toast.classList.remove('show');
    }, action ? 7000 : 3200);
  }

  /* ── deleting entries ────────────────────────────────────────────────────── */

  function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }

  /* Re-render everything a delete or undo can touch. */
  function refreshAll() {
    renderLog();
    renderPrediction();
    if (Sillage.Layering) Sillage.Layering.render();
    if (Sillage.Preferences) Sillage.Preferences.render();
  }

  /* Snapshot first, so Undo puts back exactly what was there — including the
   * cascaded pairs and ratings. */
  function deleteWithUndo(doDelete, describe) {
    var before = Store.snapshot();
    var removed;
    try {
      removed = doDelete();
    } catch (err) {
      showToast(err.message);
      return;
    }
    refreshAll();
    showToast(describe(removed), {
      label: 'Undo',
      run: function () {
        Store.restoreSnapshot(before);
        refreshAll();
        showToast('Restored.');
      }
    });
  }

  function confirmDeletePerfume(id) {
    var perfume = Store.perfumesById()[id];
    if (!perfume) return;
    var name = [perfume.brand, perfume.name].filter(Boolean).join(' ') || 'entry #' + id;
    var impact = Store.deletionImpact(id);
    /* Only ask when more than the row itself goes: pairs are easy to forget. */
    if (impact.pairs) {
      var ok = root.confirm('Delete ' + name + '?\n\nThis also deletes ' +
        plural(impact.pairs, 'layering pair') + ' that use it, and their ratings.');
      if (!ok) return;
    }
    if (editingId === id) clearForm();
    deleteWithUndo(function () { return Store.deletePerfume(id); }, function (removed) {
      return 'Deleted ' + name +
        (removed.combinations ? ' and ' + plural(removed.combinations, 'pair') : '') + '.';
    });
  }

  function deletePair(id) {
    deleteWithUndo(function () { return Store.deleteCombination(id); }, function () {
      return 'Pair deleted.';
    });
  }

  /* ── brand autocomplete ─────────────────────────────────────────────────── */

  /* Inline type-ahead from brands already in the log, no popup: typing "Ch" fills
   * in "Chanel" with "anel" selected. Keep typing to override it, Tab / → / Enter to
   * accept, Backspace or Esc to drop it. Most-used brands win when several match. */
  function brandMatch(prefix) {
    var key = prefix.toLowerCase();
    if (!key) return null;
    return Store.brands().filter(function (name) {
      return name.toLowerCase().indexOf(key) === 0 && name.length > prefix.length;
    })[0] || null;
  }

  /* Typed "dior" when the log already has "Dior"? Use the existing spelling, so one
   * house doesn't end up split across two brand names. */
  function canonicalBrand(value) {
    var typed = String(value || '').trim().replace(/\s+/g, ' ');
    if (!typed) return '';
    var key = typed.toLowerCase();
    return Store.brands().filter(function (name) {
      return name.toLowerCase() === key;
    })[0] || typed;
  }

  function initBrandAutocomplete() {
    var input = $('brandName');
    var typed = null;   /* what the user typed, while a suggestion is showing */

    function suggesting() {
      return typed !== null && input.selectionEnd === input.value.length &&
        input.selectionStart === typed.length && input.selectionStart < input.selectionEnd;
    }

    input.addEventListener('input', function (event) {
      typed = null;
      /* Only complete when adding text at the end — never on delete or paste-over. */
      if (event.isComposing || !/^insert/.test(event.inputType || 'insertText')) return;
      if (input.selectionStart !== input.value.length) return;
      var prefix = input.value;
      var match = brandMatch(prefix);
      if (!match) return;
      typed = prefix;
      input.value = prefix + match.slice(prefix.length);
      input.setSelectionRange(prefix.length, input.value.length);
    });

    input.addEventListener('keydown', function (event) {
      if (!suggesting()) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        input.value = typed;
        typed = null;
      } else if (event.key === 'Tab' || event.key === 'ArrowRight' || event.key === 'Enter') {
        /* Accept: take the stored spelling in full and put the cursor at the end.
         * Tab still moves on to the next field; Enter just accepts, not submit. */
        if (event.key === 'Enter') event.preventDefault();
        input.value = canonicalBrand(input.value);
        input.setSelectionRange(input.value.length, input.value.length);
        typed = null;
      }
    });

    input.addEventListener('blur', function () {
      typed = null;
      var fixed = canonicalBrand(input.value);
      if (fixed !== input.value) input.value = fixed;
    });
  }

  /* ── theme ───────────────────────────────────────────────────────────────── */

  /* Mode, presets and custom colours live in theme.js (loaded in <head>). This
   * only keeps the header's quick light/dark toggle and its icon in sync. */
  function initTheme() {
    var toggle = document.querySelector('[data-theme-toggle]');
    var Theme = Sillage.Theme;

    function icon(current) {
      if (!toggle) return;
      toggle.innerHTML = current === 'dark'
        ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="5"/><path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42"/></svg>'
        : '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
    }

    if (!Theme) return;
    icon(Theme.mode());
    Theme.onChange(function (mode) { icon(mode); });
    if (toggle) {
      toggle.setAttribute('title', 'Switch light / dark');
      toggle.addEventListener('click', function () { Theme.toggleMode(); });
    }
  }

  /* ── live prediction ─────────────────────────────────────────────────────── */

  function stars(score) {
    var full = Math.floor(score);
    var half = score - full >= 0.5 ? 1 : 0;
    var empty = 5 - full - half;
    return '★'.repeat(full) + (half ? '⯪' : '') + '☆'.repeat(Math.max(0, empty));
  }

  function currentPrediction() {
    return Predict.run(
      tags.top, tags.mid, tags.base,
      families,
      Store.trainingSet(),
      Store.palette(),          /* declared taste — a prior, never a training target */
      $('perfumeMedium').value
    );
  }

  function renderPrediction() {
    var result = currentPrediction();
    var display = $('scoreDisplay');
    var breakdownCard = $('breakdownCard');

    if (!result) {
      display.className = 'score-empty';
      display.textContent = 'Fill in notes to see your predicted score';
      breakdownCard.style.display = 'none';
      renderMobileScore(null);
      return;
    }

    var score = result.total;
    renderMobileScore(score);
    var caveats = [];
    if (result.ratingsUsed === 0) {
      caveats.push(result.declarationsUsed
        ? 'No ratings of your own yet — this is your declared palette plus the seed ' +
          'profile guessing, not a model of your taste.'
        : 'No ratings of your own yet, and no palette declared — this is the seed ' +
          'profile guessing. Set a base palette in Preferences, or just start rating.');
    } else if (result.ratingsUsed < 8) {
      caveats.push('Based on only ' + result.ratingsUsed + ' rating' +
        (result.ratingsUsed === 1 ? '' : 's') + ' of yours. Treat it as a rough guess.');
    }
    if (result.unknownNotes.length) {
      caveats.push('Unrecognised: ' + result.unknownNotes.slice(0, 4).join(', ') +
        (result.unknownNotes.length > 4 ? ' and ' + (result.unknownNotes.length - 4) + ' more' : '') +
        ' — they contributed nothing to this score.');
    }

    display.className = 'score-display';
    display.innerHTML =
      '<div class="score-value">' + score.toFixed(1) + '</div>' +
      '<div class="score-label">out of 5.0</div>' +
      '<div class="score-stars">' + stars(score) + '</div>' +
      '<div class="score-verdict">"' + esc(Predict.verdict(score)) + '"</div>' +
      caveats.map(function (c) { return '<p class="score-caveat">' + esc(c) + '</p>'; }).join('');

    var entries = Object.keys(result.breakdown);
    if (!entries.length) { breakdownCard.style.display = 'none'; return; }
    $('breakdown').innerHTML = entries.map(function (label) {
      var value = result.breakdown[label];
      return '<div class="breakdown-row">' +
        '<span class="breakdown-label">' + esc(label) + '</span>' +
        '<span class="breakdown-bar"><span class="breakdown-fill" style="width:' +
        (value / 5 * 100).toFixed(0) + '%"></span></span>' +
        '<span class="breakdown-score">' + value.toFixed(1) + '</span></div>';
    }).join('');
    breakdownCard.style.display = 'block';
  }

  /* ── mobile score pill ───────────────────────────────────────────────────── */

  /* On a phone the score card is below the whole form, so you cannot see the
   * number change as you type notes. A compact copy sits at the bottom of the
   * screen and hides itself whenever the real card is on screen. CSS keeps it
   * hidden entirely on wide layouts. */
  var scoreCardVisible = false;

  function renderMobileScore(score) {
    var pill = $('mobileScore');
    if (!pill) return;
    pill.dataset.hasScore = score === null ? '' : '1';
    if (score !== null) {
      $('mobileScoreValue').textContent = score.toFixed(1);
      $('mobileScoreStars').textContent = stars(score);
    }
    syncMobileScore();
  }

  function syncMobileScore() {
    var pill = $('mobileScore');
    if (!pill) return;
    var onLog = !$('viewLog').hidden;
    pill.hidden = !(pill.dataset.hasScore && onLog && !scoreCardVisible);
  }

  function initMobileScore() {
    var pill = $('mobileScore'), card = $('scoreCard');
    if (!pill || !card) return;
    pill.addEventListener('click', function () {
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    if ('IntersectionObserver' in root) {
      new root.IntersectionObserver(function (entries) {
        scoreCardVisible = entries[0].isIntersecting;
        syncMobileScore();
      }, { threshold: 0.4 }).observe(card);
    }
  }

  /* ── scent families ──────────────────────────────────────────────────────── */

  function renderFamilies() {
    document.querySelectorAll('.scent-type-btn').forEach(function (btn) {
      var on = families.indexOf(btn.dataset.value) !== -1;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    var summary = $('scentTypeSummary');
    if (summary) {
      summary.textContent = families.length
        ? families.length + ' selected: ' + families.join(', ')
        : 'None selected — optional.';
    }
  }

  function toggleFamily(value) {
    var index = families.indexOf(value);
    if (index === -1) families.push(value);
    else families.splice(index, 1);
    renderFamilies();
    renderPrediction();
  }

  /* ── tag inputs ──────────────────────────────────────────────────────────── */

  function makeTagInput(inputId, wrapId, layer) {
    var input = $(inputId), wrap = $(wrapId);

    wrap.addEventListener('click', function (event) {
      if (event.target === wrap) input.focus();
    });

    function redraw() {
      wrap.querySelectorAll('.tag').forEach(function (node) { node.remove(); });
      tags[layer].forEach(function (value) {
        var tag = document.createElement('span');
        tag.className = 'tag tag-' + layer;
        tag.textContent = value + ' ';
        var remove = document.createElement('span');
        remove.className = 'tag-remove';
        remove.setAttribute('role', 'button');
        remove.setAttribute('aria-label', 'Remove ' + value);
        remove.textContent = '×';
        remove.addEventListener('click', function () {
          tags[layer] = tags[layer].filter(function (t) { return t !== value; });
          redraw();
          renderPrediction();
        });
        tag.appendChild(remove);
        wrap.insertBefore(tag, input);
      });
    }

    function addTag(raw) {
      var value = String(raw).trim().replace(/,+$/, '').trim();
      if (!value) return;
      if (value.indexOf(';') !== -1) {
        showToast('Notes cannot contain a semicolon — it separates notes in the CSV.');
        return;
      }
      value = value.charAt(0).toUpperCase() + value.slice(1).toLowerCase();
      var exists = tags[layer].some(function (t) { return t.toLowerCase() === value.toLowerCase(); });
      if (exists) { input.value = ''; return; }
      tags[layer].push(value);
      input.value = '';
      redraw();
      renderPrediction();
    }

    input.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' || event.key === ',') {
        event.preventDefault();
        addTag(input.value);
      } else if (event.key === 'Backspace' && !input.value && tags[layer].length) {
        tags[layer].pop();
        redraw();
        renderPrediction();
      }
    });
    input.addEventListener('blur', function () {
      if (input.value.trim()) addTag(input.value);
    });

    makeTagInput['redraw_' + layer] = redraw;
  }

  function setEditMode(id) {
    editingId = id;
    var perfume = id === null ? null : Store.perfumesById()[id];
    $('formTitle').textContent = perfume ? 'Edit ' + id : 'Log a Perfume';
    $('saveBtnLabel').textContent = perfume ? 'Save Changes' : 'Save & Log Entry';
    $('clearBtn').textContent = perfume ? 'Cancel Edit' : 'Clear Form';
    $('perfumeForm').classList.toggle('is-editing', !!perfume);
  }

  function startEdit(id) {
    var perfume = Store.perfumesById()[id];
    if (!perfume) return;
    $('brandName').value = perfume.brand || '';
    $('scentName').value = perfume.name || '';
    $('perfumeMedium').value = perfume.perfume_medium || '';
    families = Store.perfumeTypes(perfume).slice();
    renderFamilies();
    tags.top = (perfume.top_notes || []).slice();
    tags.mid = (perfume.middle_notes || []).slice();
    tags.base = (perfume.base_notes || []).slice();
    ['top', 'mid', 'base'].forEach(function (layer) { makeTagInput['redraw_' + layer](); });
    setEditMode(id);
    renderPrediction();
    if (root.location.hash && root.location.hash !== '#log') {
      root.history.pushState(null, '', '#log');
      showView('log');
    }
    $('perfumeForm').scrollIntoView({ behavior: 'smooth', block: 'start' });
    $('brandName').focus({ preventScroll: true });
  }

  function clearForm() {
    setEditMode(null);
    $('brandName').value = '';
    $('scentName').value = '';
    $('perfumeMedium').value = '';
    families = [];
    renderFamilies();
    ['top', 'mid', 'base'].forEach(function (layer) {
      tags[layer] = [];
      makeTagInput['redraw_' + layer]();
    });
    renderPrediction();
  }

  /* ── log table ───────────────────────────────────────────────────────────── */

  function badge(score) {
    if (score === null || score === undefined) {
      return '<span class="badge badge-unrated">Not rated</span>';
    }
    if (score >= 4.5) return '<span class="badge badge-love">Love it</span>';
    if (score >= 3.5) return '<span class="badge badge-like">Like it</span>';
    if (score >= 2.5) return '<span class="badge badge-neutral">Maybe</span>';
    return '<span class="badge badge-dislike">Skip</span>';
  }

  function ratingOptions(selected) {
    var options = ['<option value="">— rate it —</option>'];
    for (var value = Store.MAX_RATING; value >= Store.MIN_RATING - 1e-9; value -= Store.RATING_STEP) {
      var rounded = Math.round(value * 10) / 10;
      var isSelected = selected !== null && Math.abs(rounded - selected) < 1e-9;
      options.push('<option value="' + rounded + '"' + (isSelected ? ' selected' : '') + '>' +
        rounded.toFixed(1) + '</option>');
    }
    return options.join('');
  }

  function cell(value) {
    return value ? esc(value) : '<span class="cell-faint">—</span>';
  }

  /* Each cell carries its column name so the phone layout, which turns rows into
   * cards, can label every value without a header row. */
  function td(label, html, extraClass) {
    return '<td data-label="' + esc(label) + '"' +
      (extraClass ? ' class="' + extraClass + '"' : '') + '>' + html + '</td>';
  }

  /* A real list, not a joined string: the table shows one note per line, and the
   * phone card layout puts them back inline with CSS. */
  function noteList(notes, layer) {
    if (!notes || !notes.length) return '<span class="cell-faint">—</span>';
    return '<ul class="note-list note-list-' + layer + '">' + notes.map(function (n) {
      return '<li>' + esc(n) + '</li>';
    }).join('') + '</ul>';
  }

  function deleteButton(attr, id, label) {
    return '<button type="button" class="btn-delete" ' + attr + '="' + esc(id) + '" title="' +
      esc(label) + '" aria-label="' + esc(label) + '">' +
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
      'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>' +
      '<path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>' +
      '<span class="btn-delete-label">Delete</span></button>';
  }

  function editButton(id, label) {
    return '<button type="button" class="btn-edit" data-edit-perfume="' + esc(id) + '" title="' +
      esc(label) + '" aria-label="' + esc(label) + '">' +
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
      'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>' +
      '<span class="btn-edit-label">Edit</span></button>';
  }

  function familyChips(perfume) {
    var list = Store.perfumeTypes(perfume);
    if (!list.length) return '<span class="cell-faint">—</span>';
    return '<span class="family-chips">' + list.map(function (f) {
      return '<span class="family-chip">' + esc(f) + '</span>';
    }).join('') + '</span>';
  }

  function renderLog() {
    var perfumes = Store.perfumes();
    var ratings = Store.currentRatings(Store.SUBJECT_PERFUME);
    var predictions = Store.latestPredictions(Store.SUBJECT_PERFUME);
    var summary = Store.summary();
    var tbody = $('logBody');

    $('logCount').textContent = String(summary.perfumes);
    $('logStats').textContent = summary.perfumes
      ? summary.rated + ' rated · ' + summary.unrated + ' awaiting a rating · ' +
        summary.distinct_notes + ' distinct notes' +
        (summary.mean_rating === null ? '' : ' · your mean ' + summary.mean_rating.toFixed(2))
      : '';

    if (!perfumes.length) {
      tbody.innerHTML = '<tr><td colspan="12" class="empty-log">' +
        'No entries yet — log your first perfume above ✨</td></tr>';
      renderPager(0, 0, 1, 1);
      return;
    }

    var matches = perfumes.slice().reverse().filter(function (p) {
      return matchesQuery(p, logQuery);
    });
    var pageSize = Number($('logPageSize').value) || 20;
    var pages = Math.max(1, Math.ceil(matches.length / pageSize));
    logPage = Math.min(Math.max(1, logPage), pages);
    var start = (logPage - 1) * pageSize;
    renderPager(matches.length, start, pageSize, pages);

    if (!matches.length) {
      tbody.innerHTML = '<tr><td colspan="12" class="empty-log">No entries match \u201c' +
        esc(logQuery) + '\u201d.</td></tr>';
      return;
    }

    tbody.innerHTML = matches.slice(start, start + pageSize).map(function (p) {
      var rating = ratings[p.perfume_id] ? ratings[p.perfume_id].rating : null;
      var predicted = predictions[p.perfume_id] ? predictions[p.perfume_id].value : null;
      return '<tr>' +
        td('ID', '<code class="perfume-code">' + esc(p.perfume_id) + '</code>', 'cell-id') +
        td('Brand', cell(p.brand), 'cell-brand') +
        td('Scent', cell(p.name), 'cell-name') +
        td('Families', familyChips(p), 'cell-families') +
        td('Top', noteList(p.top_notes, 'top'), 'cell-notes') +
        td('Heart', noteList(p.middle_notes, 'mid'), 'cell-notes') +
        td('Base', noteList(p.base_notes, 'base'), 'cell-notes') +
        td('Predicted', predicted === null ? '<span class="cell-faint">—</span>' :
          '<strong>' + predicted.toFixed(1) + '</strong>', 'cell-predicted') +
        td('Your rating', '<select class="rating-select' + (rating === null ? ' is-unrated' : '') +
          '" data-perfume-id="' + esc(p.perfume_id) + '" aria-label="Your rating for ' +
          esc(p.name || 'entry ' + p.perfume_id) + '">' + ratingOptions(rating) + '</select>',
          'cell-rating') +
        td('Verdict', badge(rating), 'cell-verdict') +
        td('Logged', cell((p.logged_at || '').slice(0, 10)), 'cell-date') +
        td('', '<span class="row-actions">' +
          editButton(p.perfume_id, 'Edit ' + (p.name || 'entry ' + p.perfume_id)) +
          deleteButton('data-delete-perfume', p.perfume_id,
          'Delete ' + (p.name || 'entry ' + p.perfume_id)) + '</span>', 'cell-actions') +
        '</tr>';
    }).join('');

    tbody.querySelectorAll('[data-edit-perfume]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        startEdit(btn.getAttribute('data-edit-perfume'));
      });
    });

    tbody.querySelectorAll('[data-delete-perfume]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        confirmDeletePerfume(btn.getAttribute('data-delete-perfume'));
      });
    });

    tbody.querySelectorAll('.rating-select').forEach(function (select) {
      select.addEventListener('change', function () {
        if (!select.value) return; /* clearing a rating would mean deleting an event */
        try {
          Store.logRating({
            perfumeId: select.dataset.perfumeId,
            rating: Number(select.value)
          });
        } catch (err) {
          showToast(err.message);
          return;
        }
        renderLog();
        renderPrediction();  /* a real rating changes what the model has learned */
        showToast('Rating saved. The model now has ' + Store.summary().rated + ' of your ratings.');
      });
    });
  }

  function norm(text) {
    return String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  }

  /* Every word must appear somewhere: "dior woody" finds Dior perfumes tagged Woody. */
  function matchesQuery(p, query) {
    var words = norm(query).split(/\s+/).filter(Boolean);
    if (!words.length) return true;
    var hay = norm([
      p.perfume_id, p.brand, p.name, p.perfume_medium,
      Store.perfumeTypes(p).join(' '),
      (p.top_notes || []).join(' '), (p.middle_notes || []).join(' '), (p.base_notes || []).join(' ')
    ].join(' '));
    return words.every(function (w) { return hay.indexOf(w) !== -1; });
  }

  function renderPager(total, start, pageSize, pages) {
    var pager = $('logPager');
    pager.hidden = total <= pageSize;
    if (pager.hidden) { pager.innerHTML = ''; return; }

    /* First, last, and a window around the current page, with gaps as "…". */
    var shown = [];
    for (var n = 1; n <= pages; n++) {
      if (n === 1 || n === pages || Math.abs(n - logPage) <= 1) shown.push(n);
      else if (shown[shown.length - 1] !== '…') shown.push('…');
    }
    function btn(label, page, extra) {
      var disabled = page < 1 || page > pages || page === logPage;
      return '<button type="button" class="pager-btn' + (extra || '') + '" data-page="' + page + '"' +
        (disabled ? ' disabled' : '') + (page === logPage && !extra ? ' aria-current="page"' : '') +
        '>' + label + '</button>';
    }
    pager.innerHTML =
      '<span class="pager-info">' + (start + 1) + '–' + Math.min(start + pageSize, total) +
      ' of ' + total + '</span><span class="pager-buttons">' +
      btn('‹ Prev', logPage - 1, ' pager-step') +
      shown.map(function (n) {
        return n === '…' ? '<span class="pager-gap">…</span>' : btn(String(n), n);
      }).join('') +
      btn('Next ›', logPage + 1, ' pager-step') + '</span>';
  }

  function initLogTools() {
    var search = $('logSearch');
    search.addEventListener('input', function () {
      logQuery = search.value;
      logPage = 1;
      renderLog();
    });
    $('logPageSize').addEventListener('change', function () { logPage = 1; renderLog(); });
    $('logPager').addEventListener('click', function (event) {
      var b = event.target.closest('[data-page]');
      if (!b || b.disabled) return;
      logPage = Number(b.dataset.page);
      renderLog();
      $('logTable').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  }

  /* ── storage folder ──────────────────────────────────────────────────────── */

  function clock(date) {
    return date ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
  }

  function storageButton(action, label, primary) {
    return '<button type="button" class="' + (primary ? 'btn-primary' : 'btn-secondary') +
      '" data-storage="' + action + '">' + label + '</button>';
  }

  function countLine(c) {
    return plural(c.perfumes, 'perfume') + ', ' + plural(c.ratings || c.rating_events || 0, 'rating') +
      (c.combinations ? ', ' + plural(c.combinations, 'pair') : '');
  }

  function renderStorage() {
    var Sync = Sillage.Sync;
    var status = $('storageStatus'), actions = $('storageActions'), btn = $('storageBtn');
    if (!Sync || !status) return;
    var s = Sync.state();
    var folder = s.folder ? '<strong>' + esc(s.folder) + '</strong>' : '';
    var text = '', buttons = '', tone = 'off', title = '';

    switch (s.status) {
      case 'unsupported':
        text = 'This browser can\u2019t save to a folder — that needs <strong>Chrome</strong> or ' +
          '<strong>Edge</strong>. Your log is in this browser only, so use <em>Download my log</em> below to keep a copy.';
        title = 'Storage folder: not available in this browser';
        break;
      case 'off':
        text = 'Not connected. Your log is in this browser only.';
        buttons = storageButton('choose', 'Choose folder\u2026', true);
        title = 'Storage folder: not connected';
        break;
      case 'connecting':
        text = 'Connecting to ' + (folder || 'the folder') + '\u2026';
        title = 'Storage folder: connecting';
        break;
      case 'needs-permission':
        text = 'Last time you saved to ' + (folder || 'a folder') + '. The browser needs your OK ' +
          'again before the page can write to it — changes since then are safe in this browser.';
        buttons = storageButton('reconnect', 'Reconnect', true) + storageButton('disconnect', 'Forget folder');
        tone = 'warn';
        title = 'Storage folder: click to reconnect';
        break;
      case 'connected':
        text = 'Saving to ' + folder + (s.lastSaved ? ' · last saved ' + clock(s.lastSaved) : ' · up to date') + '.';
        buttons = storageButton('choose', 'Change folder\u2026') + storageButton('disconnect', 'Disconnect');
        tone = 'ok';
        title = 'Storage folder: saving to ' + s.folder;
        break;
      case 'conflict':
        tone = 'warn';
        title = 'Storage folder: needs a decision';
        var c = s.conflict;
        if (c.reason === 'invalid') {
          var lines = [];
          Object.keys(c.rejected).forEach(function (t) { lines = lines.concat(c.rejected[t].rejected); });
          lines = lines.concat(c.unrecognised.map(function (n) { return 'not a Sillage table: ' + n; }));
          text = 'Some rows in ' + folder + ' don\u2019t pass validation, so the page won\u2019t write ' +
            'there until they\u2019re fixed (or you choose to replace the folder\u2019s files).' +
            '<details><summary>Show the problems</summary><pre>' + esc(lines.join('\n')) + '</pre></details>';
          buttons = storageButton('retry', 'Check again', true) +
            storageButton('use-browser', 'Replace folder with this browser\u2019s log') +
            storageButton('disconnect', 'Disconnect');
        } else {
          text = (c.reason === 'external'
            ? 'The files in ' + folder + ' changed outside the page (Python or an editor) while you had unsaved changes here.'
            : folder + ' and this browser hold different logs.') +
            '<ul class="storage-compare"><li><span>Folder</span><span>' + countLine(c.folder) + '</span></li>' +
            '<li><span>This browser</span><span>' + countLine(c.browser) + '</span></li></ul>' +
            'Which one should be kept? The other is replaced.';
          buttons = storageButton('use-folder', 'Keep the folder\u2019s log', true) +
            storageButton('use-browser', 'Keep this browser\u2019s log') +
            storageButton('disconnect', 'Disconnect');
        }
        break;
      default:
        text = 'Couldn\u2019t use the folder: ' + esc(s.message);
        buttons = storageButton('choose', 'Choose another folder\u2026', true) + storageButton('disconnect', 'Disconnect');
        tone = 'warn';
        title = 'Storage folder: problem';
    }

    status.innerHTML = '<span class="storage-dot is-' + tone + '" aria-hidden="true"></span><div>' + text + '</div>';
    actions.innerHTML = buttons;
    if (btn) {
      btn.hidden = !s.supported;
      btn.className = 'btn-icon storage-btn is-' + tone;
      btn.title = title;
      btn.setAttribute('aria-label', title);
    }
  }

  function initStorage() {
    var Sync = Sillage.Sync;
    if (!Sync) return;
    Sync.onChange(function (event) {
      if (event.type === 'loaded') {
        refreshAll();
        if (event.reason === 'external') showToast('Picked up changes made outside the page.');
        else showToast('Loaded ' + plural(event.perfumes, 'perfume') + ' from the storage folder.');
      }
      renderStorage();
    });

    $('storageActions').addEventListener('click', function (event) {
      var b = event.target.closest('[data-storage]');
      if (!b) return;
      var action = b.dataset.storage;
      if (action === 'choose') Sync.choose();
      else if (action === 'reconnect' || action === 'retry') Sync.reconnect();
      else if (action === 'disconnect') Sync.disconnect();
      else if (action === 'use-folder') {
        if (root.confirm('Replace the log in this browser with the folder\u2019s?')) Sync.useFolder();
      } else if (action === 'use-browser') {
        if (root.confirm('Overwrite the CSVs in the folder with this browser\u2019s log?\n\n' +
          'Whatever the folder holds now is replaced.')) Sync.useBrowser();
      }
    });

    /* Topbar shortcut: reconnecting needs a click anyway, so make it this one. */
    $('storageBtn').addEventListener('click', function () {
      if (Sync.state().status === 'needs-permission') { Sync.reconnect(); return; }
      if (root.location.hash !== '#backup') root.history.pushState(null, '', '#backup');
      showView('backup');
    });

    renderStorage();
    Sync.init();
  }

  /* ── backup and restore ──────────────────────────────────────────────────── */

  function download(name, text) {
    var blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    root.setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function downloadAll() {
    var files = Store.exportFiles();
    if (Store.isEmpty()) {
      showToast('Nothing to back up yet — log a perfume or declare a palette first.');
      return;
    }
    /* Browsers drop rapid successive downloads, so they are spaced out. All five
     * files are written even when empty: a partial backup is worse than none, and a
     * missing preferences.csv is indistinguishable from an empty palette. */
    files.forEach(function (file, index) {
      root.setTimeout(function () { download(file.name, file.text); }, index * 350);
    });
    showToast('Downloading ' + files.length + ' CSVs — keep them together.');
  }

  /* Older copies of the log left in this browser by earlier versions (see
   * Store.olderCopies). Shown only when there are any. */
  function renderOlderCopies() {
    var box = $('olderCopies');
    if (!box) return;
    var copies = Store.olderCopies();
    box.hidden = !copies.length;
    if (!copies.length) return;
    $('olderCopiesList').innerHTML = copies.map(function (c) {
      return '<li><div><strong>' + esc(c.key.replace('sillage.log.', '')) + '</strong> — ' +
        plural(c.perfumes, 'perfume') + ', ' + plural(c.ratings, 'rating') +
        (c.combinations ? ', ' + plural(c.combinations, 'pair') : '') +
        (c.latest ? '<br><span class="cell-faint">last change ' + esc(c.latest.replace('T', ' ')) + '</span>' : '') +
        '</div><button type="button" class="btn-secondary" data-older-copy="' + esc(c.key) + '">Download CSVs</button></li>';
    }).join('');
  }

  function initOlderCopies() {
    var list = $('olderCopiesList');
    if (!list) return;
    list.addEventListener('click', function (event) {
      var b = event.target.closest('[data-older-copy]');
      if (!b) return;
      var files = Store.exportOlderCopy(b.getAttribute('data-older-copy'));
      files.forEach(function (file, index) {
        root.setTimeout(function () { download(file.name, file.text); }, index * 350);
      });
      showToast('Downloading ' + files.length + ' CSVs from that copy — restore them below to use it.');
    });
    renderOlderCopies();
  }

  function renderImportReport(report) {
    var target = $('transferReport');
    if (!report) { target.innerHTML = ''; return; }

    var rows = Object.keys(report.tables).map(function (table) {
      var entry = report.tables[table];
      return '<li><span>' + esc(table) + '</span><span class="' +
        (entry.rejected.length ? 'bad' : 'ok') + '">' + entry.accepted + ' ok' +
        (entry.rejected.length ? ', ' + entry.rejected.length + ' rejected' : '') +
        '</span></li>';
    });

    var problems = Object.keys(report.tables).reduce(function (all, table) {
      return all.concat(report.tables[table].rejected);
    }, []).concat(report.unrecognised.map(function (name) {
      return 'unrecognised file: ' + name;
    }));

    if (!rows.length && !problems.length) {
      target.innerHTML = '<p class="bad">No recognisable Sillage CSVs in that selection.</p>';
      return;
    }

    target.innerHTML =
      '<p><strong>' + report.accepted + ' rows</strong> ready to load' +
      (report.rejected ? ', <span class="bad">' + report.rejected + ' rejected</span>' : '') + '.</p>' +
      (report.retired
        ? '<p class="cell-faint">' + plural(report.retired, 'old perfume comment or strength value') +
          ' won\u2019t be kept — those columns were removed. Import with Python ' +
          '(<code>python -m data.portable import</code>) to have them saved aside.</p>'
        : '') +
      '<ul>' + rows.join('') + '</ul>' +
      (problems.length
        ? '<details><summary>Why rows were rejected</summary><pre>' +
          esc(problems.join('\n')) + '</pre></details>'
        : '') +
      (report.accepted
        ? '<button type="button" class="btn-secondary" id="confirmImportBtn">' +
          'Replace my log with these ' + report.accepted + ' rows</button>'
        : '');

    var confirmBtn = $('confirmImportBtn');
    if (confirmBtn) confirmBtn.addEventListener('click', commitImport);
  }

  function commitImport() {
    if (!pendingImport) return;
    var existing = Store.summary();
    if (existing.perfumes) {
      var ok = root.confirm(
        'This replaces the ' + existing.perfumes + ' perfume(s) and ' +
        existing.rating_events + ' rating(s) currently in this browser with the ' +
        'uploaded files. Download a backup first if you are not sure.\n\nReplace now?');
      if (!ok) return;
    }
    var summary = Store.applyImport(pendingImport);
    pendingImport = null;
    renderImportReport(null);
    $('importInput').value = '';
    renderLog();
    renderPrediction();
    if (Sillage.Layering) Sillage.Layering.render();
    showToast('Restored ' + summary.perfumes + ' perfumes and ' +
      summary.rating_events + ' ratings.');
  }

  function readFiles(fileList) {
    var files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return;

    Promise.all(files.map(function (file) {
      return new Promise(function (resolve) {
        var reader = new FileReader();
        reader.onload = function () { resolve({ name: file.name, text: String(reader.result) }); };
        reader.onerror = function () { resolve({ name: file.name, text: '' }); };
        reader.readAsText(file);
      });
    })).then(function (contents) {
      /* Validated first, applied only on confirmation — an import that silently
       * overwrote a log would be unrecoverable. */
      pendingImport = Store.prepareImport(contents);
      renderImportReport(pendingImport);
    });
  }

  function initTransfer() {
    $('downloadBtn').addEventListener('click', downloadAll);
    $('downloadAllBtn').addEventListener('click', downloadAll);
    /* Same full backup, not a palette-only file: a partial export that looked like a
     * backup would be the more dangerous thing to offer. */
    $('downloadPaletteBtn').addEventListener('click', downloadAll);

    var input = $('importInput');
    input.addEventListener('change', function () { readFiles(input.files); });

    /* Header restore button: open the picker right away (it must happen inside the
     * click, or browsers block it), and show the Backup page, where the import
     * report and the confirm step appear. */
    $('restoreBtn').addEventListener('click', function () {
      input.value = '';  /* so picking the same files again still fires change */
      input.click();
      if (root.location.hash !== '#backup') {
        root.history.pushState(null, '', '#backup');
        showView('backup');
      }
    });

    var drop = $('fileDrop');
    ['dragenter', 'dragover'].forEach(function (name) {
      drop.addEventListener(name, function (event) {
        event.preventDefault();
        drop.classList.add('is-over');
      });
    });
    ['dragleave', 'drop'].forEach(function (name) {
      drop.addEventListener(name, function (event) {
        event.preventDefault();
        drop.classList.remove('is-over');
      });
    });
    drop.addEventListener('drop', function (event) {
      readFiles(event.dataTransfer && event.dataTransfer.files);
    });
  }

  /* ── form ────────────────────────────────────────────────────────────────── */

  function initForm() {
    makeTagInput('topInput', 'topWrap', 'top');
    makeTagInput('midInput', 'midWrap', 'mid');
    makeTagInput('baseInput', 'baseWrap', 'base');

    document.querySelectorAll('.scent-type-btn').forEach(function (btn) {
      btn.addEventListener('click', function () { toggleFamily(btn.dataset.value); });
    });
    renderFamilies();

    $('perfumeMedium').addEventListener('change', renderPrediction);
    $('clearBtn').addEventListener('click', clearForm);

    $('perfumeForm').addEventListener('submit', function (event) {
      event.preventDefault();

      var result = currentPrediction();
      if (!result) {
        showToast('Add at least one note before saving.');
        return;
      }

      var perfume, wasEditing = editingId;
      var fields = {
        brand: canonicalBrand($('brandName').value),
        name: $('scentName').value,
        perfume_type: families.slice(),
        perfume_medium: $('perfumeMedium').value,
        top_notes: tags.top,
        middle_notes: tags.mid,
        base_notes: tags.base
      };
      try {
        if (wasEditing !== null) {
          perfume = Store.updatePerfume(wasEditing, fields);
        } else {
          perfume = Store.logPerfume(fields);
        }
      } catch (err) {
        showToast(err.message);
        return;
      }

      /* The prediction is recorded as a prediction — a separate table that no
       * training path reads. It exists so predicted-vs-actual stays honest. */
      Store.logPrediction({
        subjectId: perfume.perfume_id,
        value: result.total,
        modelVersion: result.modelVersion
      });

      renderLog();
      clearForm();
      if (Sillage.Layering) Sillage.Layering.render();
      showToast(wasEditing !== null
        ? 'Changes saved. Your ratings for it are kept.'
        : 'Saved. Rate it in the log once you have actually worn it.');
    });
  }

  /* ── views ───────────────────────────────────────────────────────────────── */

  /* Tabs rather than separate HTML files, on purpose: localStorage is not reliably
   * shared between two documents on a file:// origin, and this page is meant to work
   * opened straight off disk. One document means one storage context. */
  function showView(name) {
    document.querySelectorAll('[data-view]').forEach(function (section) {
      section.hidden = section.dataset.view !== name;
    });
    document.querySelectorAll('[data-view-target]').forEach(function (link) {
      var active = link.dataset.viewTarget === name;
      link.classList.toggle('active', active);
      if (active) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    if (name === 'preferences' && Sillage.Preferences) Sillage.Preferences.render();
    if (name === 'layering' && Sillage.Layering) Sillage.Layering.render();
    syncMobileScore();

    /* Without this you land mid-page when switching from a long log to a short
     * palette, which reads as "nothing happened". */
    if (showView._ready) root.scrollTo({ top: 0, behavior: 'smooth' });
    showView._ready = true;
  }

  function initNav() {
    /* Real links with #hash URLs: the browser back button, bookmarks and a
     * refresh all land on the right page, and it still works off file://. */
    var VIEWS = ['log', 'preferences', 'layering', 'backup'];
    function fromHash() {
      var name = root.location.hash.replace('#', '');
      return VIEWS.indexOf(name) === -1 ? 'log' : name;
    }
    document.querySelectorAll('[data-view-target]').forEach(function (link) {
      link.addEventListener('click', function (event) {
        event.preventDefault();
        var name = link.dataset.viewTarget;
        if (fromHash() !== name || !root.location.hash) {
          root.history.pushState(null, '', '#' + name);
        }
        showView(name);
      });
    });
    root.addEventListener('popstate', function () { showView(fromHash()); });
    /* Plain in-page links like <a href="#backup"> switch views too. */
    root.addEventListener('hashchange', function () { showView(fromHash()); });
    showView(fromHash());
  }

  /* The sticky score panel sits just under the topbar, whose height changes with
   * the font scale and when the menu wraps — so measure it rather than guess. */
  /* Narrow screens: Download, Restore and Appearance live in a "more" menu. On
   * wide screens the same buttons sit in the bar and the toggle is hidden by CSS,
   * so this only has to open, close and dismiss the menu. */
  function initTopbarMenu() {
    var btn = $('moreBtn'), menu = $('topbarMenu');
    if (!btn || !menu) return;
    function setOpen(open) {
      menu.classList.toggle('is-open', open);
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    function isOpen() { return menu.classList.contains('is-open'); }
    btn.addEventListener('click', function (event) {
      event.stopPropagation();
      setOpen(!isOpen());
      if (isOpen()) {
        var first = menu.querySelector('button');
        if (first) first.focus();
      }
    });
    /* Picking an item closes the menu; the item's own handler still runs. */
    menu.addEventListener('click', function (event) {
      if (event.target.closest('button')) setOpen(false);
    });
    document.addEventListener('click', function (event) {
      if (isOpen() && !menu.contains(event.target) && event.target !== btn) setOpen(false);
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && isOpen()) { setOpen(false); btn.focus(); }
    });
    root.addEventListener('resize', function () { if (isOpen()) setOpen(false); });
  }

  function trackTopbarHeight() {
    var bar = document.querySelector('.topbar');
    if (!bar) return;
    function update() {
      document.documentElement.style.setProperty('--topbar-h', bar.offsetHeight + 'px');
    }
    update();
    root.addEventListener('resize', update);
  }

  function init() {
    initTheme();
    trackTopbarHeight();
    initTopbarMenu();
    initForm();
    initBrandAutocomplete();
    initTransfer();
    initLogTools();
    initStorage();
    initOlderCopies();
    /* Another tab saved the log: show its version, and let the storage folder
     * notice that the files now match. */
    Store.onReload(function () {
      refreshAll();
      if (Sillage.Sync) Sillage.Sync.checkOutside();
      showToast('Updated with changes from another tab.');
    });
    initMobileScore();
    initNav();
    if (Sillage.Preferences) {
      /* A changed palette changes the live prediction and the caveats under it. */
      Sillage.Preferences.init(function () {
        renderPrediction();
        renderLog();
      });
    }
    if (Sillage.Layering) {
      Sillage.Layering.init({
        esc: esc, badge: badge, ratingOptions: ratingOptions, stars: stars, toast: showToast,
        deleteButton: deleteButton, deletePair: deletePair
      });
    }
    renderLog();
    renderPrediction();
  }

  Sillage.App = {
    init: init,
    showView: showView,
    renderLog: renderLog,
    renderPrediction: renderPrediction
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(window, document);
