// Open Lobby post-game breakdown.
// Reads one public Google Sheet (the vMix feed) and draws the chosen game.
// The feed's address comes from the link, so it is never stored in this project.
(function () {
  'use strict';

  var CHECK_EVERY = 5000;       // how often to read the feed
  var FEED_TIMEOUT = 10000;
  var PICTURE_TIMEOUT = 5000;
  var RETRY_PICTURES = 30000;   // how often to try pictures that failed

  var SECTIONS = ['Stats', 'Items', 'Graph', 'Timeline', 'Highest'];

  // Every number column: name in the feed, label, and whether it stands out.
  // Deaths are never marked as a match best.
  var COLUMNS = [
    ['Kills', 'Kills', 'strong'], ['Deaths', 'Deaths', ''], ['Assists', 'Assists', ''], ['Souls', 'Souls', 'strong'],
    ['Damage', 'Player damage', ''], ['ObjDamage', 'Objective damage', ''], ['Healing', 'Healing', '']
  ];

  /* ---------------------------- the link ---------------------------- */

  // Settings work after "?" or "#". After "#" they are not sent to the web host.
  var link = new URLSearchParams(location.search.slice(1) + '&' + location.hash.slice(1));
  var isTest = link.has('test');
  var feedId = /^[\w-]{20,100}$/.test(link.get('feed') || '') ? link.get('feed') : '';
  var tabId = /^\d+$/.test(link.get('gid') || '') ? link.get('gid') : '0';
  var lockedGame = link.get('game') || '';
  var hidden = (link.get('hide') || '').toLowerCase().split(',');
  window.addEventListener('hashchange', function () { location.reload(); });

  /* ------------------------- reading the feed ------------------------ */

  function parseCsv(text) {
    var rows = [], row = [], cell = '', quoted = false;
    for (var i = 0; i < text.length; i++) {
      var c = text[i];
      if (quoted) {
        if (c !== '"') cell += c;
        else if (text[i + 1] === '"') { cell += '"'; i++; }
        else quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === ',') { row.push(cell); cell = ''; }
      else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
      else if (c !== '\r') cell += c;
    }
    row.push(cell);
    rows.push(row);
    return rows;
  }

  // Returns one object per game, or null when this isn't a usable feed.
  function readFeed(text) {
    var rows = parseCsv(text), names = rows[0];
    if (['Game', 'Match_ID', 'T1_Name', 'T2_P6_HeroIcon', 'Page_Game', 'Show_Highest'].some(function (n) {
      return names.indexOf(n) < 0;
    })) return null;
    return rows.slice(1).filter(function (r) { return r.length === names.length && r[0]; }).map(function (r) {
      var game = {};
      names.forEach(function (n, i) { game[n] = r[i].trim(); });
      return game;
    });
  }

  function gameKey(name) { return String(name).toLowerCase().replace(/[^a-z0-9]/g, ''); }

  // A game is shown only when everything the page always displays is there.
  function isComplete(game) {
    if (!game || !game.T1_Name || !game.T2_Name || !game.Winner || !/^\d+:\d\d$/.test(game.Length)) return false;
    return [1, 2].every(function (t) {
      if (!/\d/.test(game['T' + t + '_Kills']) || !/\d/.test(game['T' + t + '_Souls'])) return false;
      return [1, 2, 3, 4, 5, 6].every(function (p) {
        var player = 'T' + t + '_P' + p + '_';
        return game[player + 'Name'] && game[player + 'Hero'] && /^\d+\/\d+\/\d+$/.test(game[player + 'KDA']);
      });
    });
  }

  // Picks the game and sections the feed asks for. Settings in the link win.
  function choose(games) {
    var first = games[0];
    if (!first) return null;
    var wanted = gameKey(lockedGame || first.Page_Game);
    var game = games.filter(function (g) { return gameKey(g.Game) === wanted; })[0];
    var show = {};
    SECTIONS.forEach(function (s) {
      show[s] = first['Show_' + s] !== 'off' && hidden.indexOf(s.toLowerCase()) < 0;
    });
    var view = (link.get('view') || first.Page_View || '').toLowerCase();
    show.GraphView = view === 'graph' && (show.Graph || show.Timeline);
    return { game: isComplete(game) ? game : null, show: show };
  }

  /* --------------------- keeping the last good data ------------------ */

  var storeKey = 'open-lobby-breakdown:' + feedId + ':' + gameKey(lockedGame);

  function remember(view) {
    try { localStorage.setItem(storeKey, JSON.stringify(view)); } catch (e) { /* not essential */ }
  }

  function recall() {
    try {
      var view = JSON.parse(localStorage.getItem(storeKey));
      return view && isComplete(view.game) && view.show ? view : null;
    } catch (e) {
      return null;
    }
  }

  /* ----------------------------- pictures ---------------------------- */

  var pictures = {}; // address -> promise of true (works) or false (failed)

  function loadPicture(address) {
    if (!/^https:\/\//.test(address)) return Promise.resolve(false);
    if (!pictures[address]) {
      pictures[address] = new Promise(function (done) {
        var image = new Image();
        var timer = setTimeout(function () { done(false); }, PICTURE_TIMEOUT);
        function finish(ok) { clearTimeout(timer); done(ok); }
        image.onload = function () { finish(image.naturalWidth > 0); };
        image.onerror = function () { finish(false); };
        image.src = address;
      });
    }
    return pictures[address];
  }

  function pictureAddresses(game, show) {
    return Object.keys(game).filter(function (n) {
      return /_HeroIcon$/.test(n) || (show.Items && /_Item\d+_Icon$/.test(n));
    }).map(function (n) { return game[n]; }).filter(Boolean);
  }

  /* ----------------------------- drawing ----------------------------- */

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function add(parent) {
    for (var i = 1; i < arguments.length; i++) if (arguments[i]) parent.appendChild(arguments[i]);
    return parent;
  }

  // Text that must never be cut off. "largest" is its size when there is room.
  function fitText(className, text, largest, oneLineFrom) {
    var box = el('div', 'fit ' + className);
    add(box, el('span', '', text));
    box.dataset.largest = largest;
    box.dataset.oneLineFrom = oneLineFrom;
    return box;
  }

  // Shrinks on one line first. If that gets too small, wraps and shrinks further.
  function fit(box) {
    var span = box.firstChild, style = getComputedStyle(box);
    var width = box.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    var height = box.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    function fits(size) {
      box.style.fontSize = size + 'px';
      return span.offsetWidth <= width && span.offsetHeight <= height && span.scrollWidth <= Math.ceil(width);
    }
    function largestThatFits(low, high) {
      if (fits(high)) return high;
      if (!fits(low)) return 0;
      while (high - low > 0.5) {
        var middle = (low + high) / 2;
        if (fits(middle)) low = middle; else high = middle;
      }
      fits(low);
      return low;
    }
    span.style.whiteSpace = 'nowrap';
    if (largestThatFits(Number(box.dataset.oneLineFrom), Number(box.dataset.largest))) return;
    // Break between words unless that makes the text much smaller than breaking anywhere.
    var largest = Number(box.dataset.largest);
    span.style.whiteSpace = 'normal';
    span.style.overflowWrap = 'anywhere';
    var anywhere = largestThatFits(3, largest);
    span.style.overflowWrap = 'normal';
    var enough = box.parentNode.matches('.item, .portrait') ? 0.6 : 0.85;
    if (largestThatFits(3, largest) >= anywhere * enough) return;
    span.style.overflowWrap = 'anywhere';
    box.style.fontSize = anywhere + 'px';
  }

  // Emoji and scripts such as Japanese are taller than Latin or Cyrillic letters.
  function isTall(name) { return /[^\u0000-\u024F\u0400-\u04FF]/.test(name); }

  function picture(className, address, name, working) {
    var box = el('div', className);
    if (working[address]) {
      var image = el('img');
      image.src = address;
      image.alt = name;
      return add(box, image);
    }
    return add(box, fitText('', name, 22, 9));
  }

  function topLine(game) {
    var logo = el('img');
    logo.src = 'ol-banner.png';
    logo.alt = 'Open Lobby';
    return add(el('div', 'top'), logo, el('div', 'game', game.Game),
      el('div', 'meta', game.Length + '  ·  ' + (game.Match_ID ? 'Match ID ' + game.Match_ID : 'Match ID not entered')));
  }

  function teamBar(game, t) {
    var prefix = 'T' + t + '_';
    var won = game.Winner === game[prefix + 'Name'] && !(t === 2 && game.T1_Name === game.T2_Name);
    return add(el('div', 'bar ' + (t === 1 ? 'a' : 'b')), 
      add(el('div', 'title'), fitText('name', game[prefix + 'Name'], 46, 26), won ? el('div', 'winner', 'WINNER') : null),
      el('div', 'total', game[prefix + 'Kills'] + ' kills'), el('div', 'total', game[prefix + 'Souls'] + ' souls'));
  }

  // One player's number for a column, as shown.
  function stat(game, prefix, column) {
    var part = ['Kills', 'Deaths', 'Assists'].indexOf(column);
    return part < 0 ? game[prefix + column] || '–' : game[prefix + 'KDA'].split('/')[part];
  }

  function matchBest(game, column) {
    var best = 0;
    [1, 2].forEach(function (t) {
      for (var p = 1; p <= 6; p++) best = Math.max(best, number(stat(game, 'T' + t + '_P' + p + '_', column)) || 0);
    });
    return best;
  }

  function team(game, show, t, working) {
    var columns = COLUMNS.filter(function (c, i) { return i < 3 || show.Stats; });
    var box = add(el('div', 'team'), teamBar(game, t));
    var labels = el('div', 'row labels');
    add(labels, el('div', 'player-label', 'Player'));
    columns.forEach(function (c) { labels.appendChild(el('div', 'number', c[1])); });
    if (show.Items) labels.appendChild(el('div', 'items-label', 'Items'));
    box.appendChild(labels);

    for (var p = 1; p <= 6; p++) {
      var prefix = 'T' + t + '_P' + p + '_';
      var row = add(el('div', 'row player'),
        picture('portrait', game[prefix + 'HeroIcon'], game[prefix + 'Hero'], working),
        add(el('div', 'who'), fitText('name', game[prefix + 'Name'], isTall(game[prefix + 'Name']) ? 29 : 34, 16), fitText('hero', game[prefix + 'Hero'], 30, 20)));
      columns.forEach(function (c) {
        var value = stat(game, prefix, c[0]), best = matchBest(game, c[0]);
        var isBest = show.Highest && c[0] !== 'Deaths' && best > 0 && number(value) === best;
        row.appendChild(el('div', 'number ' + c[2] + (isBest ? ' best' : ''), value));
      });
      if (show.Items) {
        var items = el('div', 'items');
        for (var i = 1; i <= 12; i++) {
          var name = game[prefix + 'Item' + i + '_Name'];
          if (name) items.appendChild(picture('item', game[prefix + 'Item' + i + '_Icon'], name, working));
        }
        row.appendChild(items);
      }
      box.appendChild(row);
    }
    // Spare width goes to the player's name.
    box.style.setProperty('--columns', '62px minmax(0, 1fr) ' + columns.map(function (c) {
      return { Kills: 60, Deaths: 108, Assists: 112, Souls: 156, Damage: 132, ObjDamage: 150, Healing: 124 }[c[0]] + 'px';
    }).join(' ') + (show.Items ? ' 528px' : ''));
    return box;
  }

  /* ---------------------- soul lead and timeline --------------------- */

  function seconds(time) {
    var parts = /^(\d+):(\d\d)$/.exec(time || '');
    return parts ? Number(parts[1]) * 60 + Number(parts[2]) : NaN;
  }

  function number(text) {
    var digits = String(text || '').replace(/[^\d]/g, '');
    return digits ? Number(digits) * (/^\s*[-\u2212(]/.test(text) ? -1 : 1) : NaN;
  }

  // Reads numbered columns such as Lead1_Time and Lead1_Souls.
  function series(game, prefix, value) {
    var list = [];
    for (var i = 1; (prefix + i + '_Time') in game; i++) {
      var at = seconds(game[prefix + i + '_Time']);
      if (!isNaN(at)) list.push({ at: at, time: game[prefix + i + '_Time'], value: game[prefix + i + '_' + value] });
    }
    return list;
  }

  function svg(tag, attributes, text) {
    var node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    Object.keys(attributes).forEach(function (k) { node.setAttribute(k, attributes[k]); });
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function thousands(n) {
    return n >= 1000 ? (n / 1000).toFixed(n % 1000 ? 1 : 0) + 'K' : String(n);
  }

  function drawChart(box, game, show) {
    // Drawn small and enlarged, so its text is as easy to read as the player view.
    var zoom = 1.8, area = el('div', 'chart-area');
    area.style.cssText = 'width:' + box.clientWidth / zoom + 'px;height:' + box.clientHeight / zoom + 'px;transform:scale(' + zoom + ')';
    box.appendChild(area);
    box = area;
    var W = box.clientWidth, H = box.clientHeight, root = svg('svg', { viewBox: '0 0 ' + W + ' ' + H });
    var blue = '#0090FF', white = '#FFFFFF', navy = '#01032D', line = '#1B2370';
    var left = 150, right = W - 28, end = seconds(game.Length);
    var laneHeight = 27, lanes = show.Timeline ? 3 * laneHeight : 0;
    var axis = H - 24, plotTop = show.Graph ? 66 : 40, plotBottom = axis - lanes - (show.Graph ? 32 : 2);
    var labels = [];
    function x(at) { return left + (right - left) * Math.min(at, end) / end; }
    function colour(name) { return name === game.T1_Name ? blue : name === game.T2_Name ? white : '#9FB4E0'; }
    function put(tag, attributes, text) { return root.appendChild(svg(tag, attributes, text)); }

    put('text', { x: 14, y: 26, 'font-size': 20, 'letter-spacing': 2, style: 'fill:#9FB4E0' },
      show.Graph && show.Timeline ? 'SOUL LEAD AND TIMELINE' : show.Graph ? 'SOUL LEAD' : 'TIMELINE');

    var step = end > 3600 ? 600 : 300;
    for (var tick = 0; tick <= end; tick += step) {
      put('line', { x1: x(tick), x2: x(tick), y1: plotTop, y2: axis, stroke: line, 'stroke-width': 1 });
      if (end - tick > step * 0.35) put('text', { x: x(tick), y: H - 5, 'font-size': 18, 'text-anchor': 'middle' }, tick / 60 + ':00');
    }
    put('text', { x: x(end), y: H - 5, 'font-size': 18, 'text-anchor': 'middle' }, game.Length);

    if (show.Graph) {
      var points = series(game, 'Lead', 'Souls').map(function (p) { return { at: p.at, lead: number(p.value) }; })
        .filter(function (p) { return !isNaN(p.lead); });
      // The scale fits this match: a little space beyond the biggest lead on each side,
      // and enough on the other side to keep the zero line away from the edge.
      var up = 0, down = 0;
      points.forEach(function (p) { up = Math.max(up, p.lead); down = Math.max(down, -p.lead); });
      var biggest = Math.max(up, down) || 1000;
      up = Math.max(up * 1.12, biggest * 0.15);
      down = Math.max(down * 1.12, biggest * 0.15);
      var y = function (lead) { return plotTop + (up - lead) / (up + down) * (plotBottom - plotTop); };
      var middle = y(0);
      var gap = [100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000, 200000]
        .filter(function (n) { return (up + down) / n <= 6; })[0] || biggest;
      for (var lead = -Math.floor(down / gap) * gap; lead <= up; lead += gap) {
        put('line', { x1: left, x2: right, y1: y(lead), y2: y(lead), stroke: lead ? line : '#9FB4E0', 'stroke-width': lead ? 1 : 2.5, 'class': lead ? '' : 'zero' });
        put('text', { x: left - 10, y: y(lead) + 6, 'font-size': 18, 'text-anchor': 'end', 'class': 'souls', style: 'fill:' + (lead > 0 ? blue : lead < 0 ? white : '#9FB4E0') }, thousands(Math.abs(lead)) + ' souls');
      }
      labels.push({ text: game.T1_Name + ' ahead', top: plotTop - 29, colour: blue, left: left + 8, width: right - left - 8, align: 'left' });
      labels.push({ text: game.T2_Name + ' ahead', top: plotBottom + 2, colour: white, left: left + 8, width: right - left - 8, align: 'left' });
      if (points.length) {
        points.unshift({ at: 0, lead: 0 });
        var path = points.map(function (p, i) { return (i ? 'L' : 'M') + x(p.at) + ' ' + y(p.lead); }).join(' ');
        var area = path + ' L' + x(points[points.length - 1].at) + ' ' + middle + ' L' + x(0) + ' ' + middle + ' Z';
        [['up', plotTop - 4, middle, blue], ['down', middle, plotBottom + 4, white]].forEach(function (half) {
          var id = 'clip-' + half[0] + '-' + Math.random().toString(36).slice(2);
          put('clipPath', { id: id }).appendChild(svg('rect', { x: 0, y: half[1], width: W, height: half[2] - half[1] }));
          put('path', { d: area, fill: half[3], opacity: 0.28, 'clip-path': 'url(#' + id + ')' });
          put('path', { d: path, fill: 'none', stroke: half[3], 'stroke-width': 4, 'stroke-linejoin': 'round', 'clip-path': 'url(#' + id + ')' });
        });
      } else {
        put('text', { x: (left + right) / 2, y: middle - 8, 'font-size': 22, 'text-anchor': 'middle' }, 'No soul lead data for this game');
      }
    }

    if (show.Timeline) {
      var laneTop = axis - lanes;
      var laneNames = [['Mid Boss', '#9FB4E0'], [game.T1_Name, blue], [game.T2_Name, white]];
      laneNames.forEach(function (lane, i) {
        var top = laneTop + i * laneHeight;
        put('rect', { x: left, y: top + 2, width: right - left, height: laneHeight - 4, fill: navy });
        labels.push({ text: lane[0], top: top, colour: lane[1], left: 12, width: 128, align: 'right' });
      });
      put('text', { x: right, y: 26, 'font-size': 18, 'text-anchor': 'end' }, '\u25C6 Objective taken by team');

      // An objective sits on the lane of the team that took it. Close ones share a marker with a count.
      [[game.T2_Name, 1, blue], [game.T1_Name, 2, white]].forEach(function (lane) {
        var y0 = laneTop + lane[1] * laneHeight + laneHeight / 2, groups = [];
        series(game, 'Obj', 'LostBy').forEach(function (o) {
          if (o.value !== lane[0]) return;
          var group = groups[groups.length - 1];
          if (group && x(o.at) - x(group.last) < 23) { group.last = o.at; group.count++; }
          else groups.push({ first: o.at, last: o.at, count: 1 });
        });
        groups.forEach(function (g) {
          var cx = (x(g.first) + x(g.last)) / 2, r = 11.5;
          put('path', { d: 'M' + cx + ' ' + (y0 - r) + 'L' + (cx + r) + ' ' + y0 + 'L' + cx + ' ' + (y0 + r) + 'L' + (cx - r) + ' ' + y0 + 'Z', fill: lane[2], 'class': 'objective', 'data-count': g.count });
          if (g.count > 1) put('text', { x: cx, y: y0 + 5.5, 'font-size': 16, 'text-anchor': 'middle', style: 'fill:' + navy + ';font-weight:800' }, g.count);
        });
      });
      series(game, 'MidBoss', 'ClaimedBy').forEach(function (m) {
        var cx = Math.min(x(m.at), right - 32);
        put('line', { x1: x(m.at), x2: x(m.at), y1: show.Graph ? plotTop : laneTop, y2: laneTop + laneHeight, stroke: colour(m.value), 'stroke-width': 2, 'stroke-dasharray': '5 5', opacity: 0.8 });
        put('rect', { x: cx - 30, y: laneTop + 2, width: 60, height: laneHeight - 4, fill: colour(m.value), 'class': 'midboss' });
        put('text', { x: cx, y: laneTop + 20, 'font-size': 19, 'text-anchor': 'middle', style: 'fill:' + navy + ';font-weight:800' }, m.time);
      });
    }

    box.appendChild(root);
    labels.forEach(function (l) {
      var label = fitText('lane-label', l.text, 19, 13);
      label.style.cssText = 'position:absolute;left:' + l.left + 'px;width:' + l.width + 'px;height:' + laneHeight + 'px;top:' + l.top + 'px;color:' + l.colour +
        ';display:flex;align-items:center;justify-content:' + (l.align === 'right' ? 'flex-end' : 'flex-start') + ';text-align:' + l.align + ';line-height:1;font-family:"Barlow Condensed",sans-serif;font-weight:600';
      box.appendChild(label);
    });
  }

  function draw(view, working) {
    var game = view.game, show = view.show;
    var stage = el('div', 'stage preparing');
    stage.dataset.game = game.Game;
    stage.dataset.match = game.Match_ID;
    if (isTest) stage.style.padding = '26px 28px 4px';

    var chart = null;
    stage.appendChild(topLine(game));
    if (show.GraphView) add(stage, teamBar(game, 1), teamBar(game, 2), chart = el('div', 'chart'));
    else add(stage, team(game, show, 1, working), team(game, show, 2, working));
    if (isTest) add(stage, el('div', 'test-tag', 'TEST  ·  SAMPLE DATA  ·  NOT A REAL MATCH'), el('div', 'test', 'TEST'));
    document.body.appendChild(stage);

    if (chart) drawChart(chart, game, show);
    stage.querySelectorAll('.fit').forEach(fit);
    // Once the team name fits, trim its box so WINNER sits right beside it.
    stage.querySelectorAll('.bar .name').forEach(function (box) {
      var range = document.createRange();
      range.selectNodeContents(box);
      box.style.flex = '0 0 ' + (Math.ceil(range.getBoundingClientRect().width) + 2) + 'px';
    });
    return stage;
  }

  /* -------------------------- changing screen ------------------------ */

  var shown = null;      // what is on screen, as text
  var wanted = null;     // the newest thing asked for, as text
  var current = null;    // the element on screen
  var picturesFailed = false;
  var fontsReady = Promise.race([
    document.fonts.load('600 20px "Barlow"').then(function () {
      return Promise.all([document.fonts.load('600 20px "Barlow Condensed"'), document.fonts.load('800 20px "Barlow Condensed"')]);
    }).catch(function () {}),
    new Promise(function (done) { setTimeout(done, 4000); })
  ]);

  // Prepares the whole screen out of sight, then swaps it in one step.
  function display(view, force) {
    var text = JSON.stringify(view);
    if (text === wanted && !force) return;
    wanted = text;
    var addresses = pictureAddresses(view.game, view.show), working = {};
    Promise.all([fontsReady].concat(addresses.map(function (a) {
      return loadPicture(a).then(function (ok) { working[a] = ok; });
    }))).then(function () {
      if (wanted !== text) return; // something newer was asked for
      var next;
      try {
        next = draw(view, working);
      } catch (e) {
        console.error('Open Lobby breakdown: could not draw the game.', e);
        document.querySelectorAll('.stage.preparing').forEach(function (s) { s.remove(); });
        return;
      }
      if (current) current.remove();
      next.classList.remove('preparing');
      current = next;
      shown = view;
      var waiting = document.getElementById('waiting');
      if (waiting) waiting.remove();
      picturesFailed = addresses.some(function (a) { return !working[a]; });
      if (!isTest) remember(view);
    });
  }

  // Tries failed pictures again without changing the screen until one works.
  setInterval(function () {
    if (!picturesFailed || !shown || wanted !== JSON.stringify(shown)) return;
    var view = shown;
    var failed = [];
    Promise.all(pictureAddresses(view.game, view.show).map(function (a) {
      return loadPicture(a).then(function (ok) { if (!ok && failed.indexOf(a) < 0) failed.push(a); });
    })).then(function () {
      failed.forEach(function (a) { delete pictures[a]; });
      return Promise.all(failed.map(loadPicture));
    }).then(function (results) {
      if (results.indexOf(true) >= 0 && shown === view && wanted === JSON.stringify(view)) display(view, true);
    });
  }, RETRY_PICTURES);

  /* ------------------------------ running ---------------------------- */

  function useGames(games) {
    var choice = choose(games);
    if (!choice) return false;
    // If the chosen game isn't ready, keep the one on screen but still follow the section settings.
    var last = shown || recall();
    var game = choice.game || (last && last.game);
    if (!game) return false;
    display({ game: game, show: choice.show });
    // Fetch the other games' pictures early, so changing game is quick.
    games.filter(isComplete).forEach(function (g) { pictureAddresses(g, choice.show).forEach(loadPicture); });
    return true;
  }

  function check() {
    var stop = new AbortController();
    var timer = setTimeout(function () { stop.abort(); }, FEED_TIMEOUT);
    fetch('https://docs.google.com/spreadsheets/d/' + feedId + '/export?format=csv&gid=' + tabId, {
      cache: 'no-store', credentials: 'omit', signal: stop.signal
    }).then(function (response) {
      if (!response.ok) throw new Error('Google answered ' + response.status);
      return response.text();
    }).then(function (text) {
      var games = readFeed(text);
      if (!games) throw new Error('This is not the Open Lobby vMix feed, or it is not shared by link');
      if (!useGames(games)) console.warn('Open Lobby breakdown: the chosen game is not ready yet.');
    }).catch(function (e) {
      console.warn('Open Lobby breakdown: feed problem, keeping the last good data.', e.message);
      var last = !shown && !wanted && recall();
      if (last) display(last);
    }).then(function () {
      clearTimeout(timer);
      setTimeout(check, CHECK_EVERY);
    });
  }

  if (isTest) useGames(readFeed(window.OPEN_LOBBY_SAMPLE));
  else if (feedId) check();
  else console.warn('Open Lobby breakdown: the link has no feed. Copy the full link from the Control tab, or add #test for sample data.');
})();
