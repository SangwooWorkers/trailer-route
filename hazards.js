/* hazards.js — 경로 주변의 좁은 길·장애물을 Overpass API로 확인한다.
 *
 * 전역 함수 하나만 정의한다:
 *   checkHazards(coords, trailerWidthM, opts) -> Promise<Array<Hazard>>
 *
 *   coords         [[lon, lat] | [lon, lat, ele], ...]  (BRouter GeoJSON 순서)
 *   trailerWidthM  트레일러 폭(m)
 *   opts.signal    AbortSignal (선택)
 *   opts.endpoint  Overpass URL (선택)
 *
 *   Hazard = { lat, lng, level: 'block'|'warn'|'info', title, detail,
 *              osmType, osmId, widthM, routeIndex }
 *
 * 의존성 없음. 브라우저 <script>로 그대로 불러 쓴다.
 */
(function (root) {
  'use strict';

  var PRIMARY_ENDPOINT = 'https://overpass-api.de/api/interpreter';
  var FALLBACK_ENDPOINT = 'https://overpass.kumi.systems/api/interpreter';

  var QUERY_RADIUS_M = 3;        // Overpass around 반경 (단순화 오차만큼 더 넓힌다)
  // 경로 "위"로 보는 거리. BRouter 경로는 OSM 노드를 그대로 지나므로 실제로 지나는
  // 노드는 0.4m 안쪽에 있다(실측). 3m로 두면 옆 보도의 볼라드·연석, 길가에 줄지어 선
  // 볼라드, 나란한 길까지 잡혀서 클라이언트에서는 훨씬 좁게 본다.
  var NODE_ON_ROUTE_M = 0.6;     // 장애물 노드
  var WAY_ON_ROUTE_M = 1.0;      // 길의 노드
  var SIMPLIFY_TOL_M = 1;        // Douglas–Peucker 허용 오차
  var MAX_QUERY_POINTS = 3000;   // 이보다 많으면 허용 오차를 키워 다시 단순화
  var PRIMARY_TIMEOUT_MS = 25000;  // 첫 서버가 응답 없으면 이만큼만 기다리고 넘어간다
  var FALLBACK_TIMEOUT_MS = 40000;
  var GRID_CELL_M = 30;

  var CAR_FREE = {
    cycleway: '자전거도로', path: '오솔길', footway: '보행로', pedestrian: '보행자도로',
    track: '농로·임도', bridleway: '승마길', steps: '계단'
  };

  // 폭 정보가 없을 때 등급
  var BARRIER_WARN = {
    cycle_barrier: 1, chicane: 1, kissing_gate: 1, stile: 1, turnstile: 1,
    motorcycle_barrier: 1, kerb: 1, block: 1, log: 1,
    // 명세 목록 외에 통과가 거의 불가능한 것들
    'full-height_turnstile': 1, horse_stile: 1, step: 1, jersey_barrier: 1, debris: 1
  };
  var BARRIER_SKIP = {
    no: 1, entrance: 1, toll_booth: 1, border_control: 1, height_restrictor: 1
  };
  var BARRIER_NAME = {
    cycle_barrier: '자전거 차단봉',
    chicane: '지그재그 차단 구간',
    kissing_gate: '키싱 게이트(좁은 쪽문)',
    stile: '울타리 디딤대',
    horse_stile: '울타리 디딤대(말 통과용)',
    turnstile: '회전식 출입문',
    'full-height_turnstile': '전신 회전문',
    motorcycle_barrier: '오토바이 차단 시설',
    kerb: '연석',
    block: '차단 블록',
    log: '통나무 장애물',
    step: '단차(턱)',
    jersey_barrier: '콘크리트 방호벽',
    debris: '잔해·흙더미',
    bollard: '볼라드',
    gate: '출입문(게이트)',
    lift_gate: '차단기',
    swing_gate: '여닫이 차단기',
    sliding_gate: '미닫이 문',
    wicket_gate: '쪽문',
    hampshire_gate: '철조망 문',
    bump_gate: '밀고 지나가는 문',
    chain: '쇠사슬',
    rope: '밧줄',
    cattle_grid: '가축 방지 격자',
    bus_trap: '버스 전용 함정',
    sump_buster: '차량 차단 턱',
    spikes: '차량 차단 스파이크',
    sally_port: '이중 출입문',
    barrier_board: '차단 판자',
    planter: '화분형 차단물',
    fence: '울타리',
    wall: '담장',
    hedge: '생울타리',
    yes: '장애물'
  };

  // ---------------------------------------------------------------- widths

  /** OSM 폭 태그 값을 미터로 바꾼다. 해석할 수 없으면 null. */
  function parseWidth(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number') return isFinite(value) && value > 0 && value <= 100 ? value : null;
    var s = String(value).trim().toLowerCase();
    if (!s) return null;
    // 피트/인치 표기는 무시
    if (/['"′″]|ft|feet|foot|inch|\bin\b/.test(s)) return null;
    // 소수점 쉼표: "1,5" -> "1.5"
    s = s.replace(/(\d),(\d)/g, '$1.$2');
    var nums = s.match(/\d*\.?\d+/g);
    if (!nums) return null;
    // 숫자·단위·범위 구분자 외의 글자가 섞여 있으면 믿지 않는다 ("narrow", "2 lanes" 등)
    var rest = s.replace(/\d*\.?\d+/g, '').replace(/\b(mm|cm|m|meters?|metres?)\b\.?/g, '')
      .replace(/[\s\-–—~;\/,]|to|ca\.?|approx\.?|~|<|>|≈|\+/g, '');
    if (rest) return null;
    var factor = 1;
    if (/\bmm\b|\dmm/.test(s)) factor = 0.001;
    else if (/\bcm\b|\dcm/.test(s)) factor = 0.01;
    var min = Infinity;
    for (var i = 0; i < nums.length; i++) {
      var n = parseFloat(nums[i]);
      if (isFinite(n) && n < min) min = n;
    }
    if (!isFinite(min)) return null;
    var m = min * factor;
    if (!(m > 0) || m > 100) return null;
    return Math.round(m * 1000) / 1000;
  }

  var WAY_WIDTH_KEYS = ['width', 'maxwidth', 'maxwidth:physical'];
  /** 길의 폭: 실측 width가 있으면 추정치 est_width는 무시한다. */
  function wayWidthKeys(tags) {
    return parseWidth(tags.width) === null ? WAY_WIDTH_KEYS.concat('est_width') : WAY_WIDTH_KEYS;
  }

  /** 여러 태그 중 가장 좁은 폭. {widthM, key} 또는 null */
  function minWidthOf(tags, keys) {
    var best = null;
    for (var i = 0; i < keys.length; i++) {
      var w = parseWidth(tags[keys[i]]);
      if (w !== null && (best === null || w < best.widthM)) best = { widthM: w, key: keys[i] };
    }
    return best;
  }

  function fmtM(w) {
    var r = Math.round(w * 100) / 100;
    return (Math.round(r * 10) === r * 10 ? r.toFixed(1) : String(r)) + 'm';
  }

  // -------------------------------------------------------------- geometry

  function makeProjector(coords) {
    var sum = 0;
    for (var i = 0; i < coords.length; i++) sum += coords[i][1];
    var lat0 = sum / coords.length;
    var lon0 = coords[0][0];
    var kx = 111320 * Math.cos(lat0 * Math.PI / 180);
    var ky = 110540;
    return function (lon, lat) {
      return [(lon - lon0) * kx, (lat - lat0) * ky];
    };
  }

  /** Douglas–Peucker (반복형). 남길 인덱스 배열을 돌려준다. */
  function simplifyIndices(pts, tol) {
    var n = pts.length;
    if (n <= 2) {
      var all = [];
      for (var a = 0; a < n; a++) all.push(a);
      return all;
    }
    var keep = new Uint8Array(n);
    keep[0] = 1; keep[n - 1] = 1;
    var stack = [0, n - 1];
    var tol2 = tol * tol;
    while (stack.length) {
      var last = stack.pop(), first = stack.pop();
      if (last - first < 2) continue;
      var ax = pts[first][0], ay = pts[first][1];
      var dx = pts[last][0] - ax, dy = pts[last][1] - ay;
      var len2 = dx * dx + dy * dy;
      var maxD = -1, idx = -1;
      for (var i = first + 1; i < last; i++) {
        var px = pts[i][0] - ax, py = pts[i][1] - ay, d2;
        if (len2 === 0) {
          d2 = px * px + py * py;
        } else {
          var t = (px * dx + py * dy) / len2;
          if (t < 0) t = 0; else if (t > 1) t = 1;
          var ex = px - t * dx, ey = py - t * dy;
          d2 = ex * ex + ey * ey;
        }
        if (d2 > maxD) { maxD = d2; idx = i; }
      }
      if (maxD > tol2) {
        keep[idx] = 1;
        stack.push(first, idx, idx, last);
      }
    }
    var out = [];
    for (var k = 0; k < n; k++) if (keep[k]) out.push(k);
    return out;
  }

  /** 경로 선분들의 격자 색인. nearest(x, y)는 pad 이내 가장 가까운 선분을 찾는다. */
  function buildRouteIndex(pts, pad) {
    var n = pts.length;
    var cum = new Float64Array(n);
    for (var i = 1; i < n; i++) {
      var ddx = pts[i][0] - pts[i - 1][0], ddy = pts[i][1] - pts[i - 1][1];
      cum[i] = cum[i - 1] + Math.sqrt(ddx * ddx + ddy * ddy);
    }
    var cells = new Map();
    function key(cx, cy) { return cx + ':' + cy; }
    for (var s = 0; s < n - 1; s++) {
      var x1 = pts[s][0], y1 = pts[s][1], x2 = pts[s + 1][0], y2 = pts[s + 1][1];
      var cx0 = Math.floor((Math.min(x1, x2) - pad) / GRID_CELL_M);
      var cx1 = Math.floor((Math.max(x1, x2) + pad) / GRID_CELL_M);
      var cy0 = Math.floor((Math.min(y1, y2) - pad) / GRID_CELL_M);
      var cy1 = Math.floor((Math.max(y1, y2) + pad) / GRID_CELL_M);
      for (var cx = cx0; cx <= cx1; cx++) {
        for (var cy = cy0; cy <= cy1; cy++) {
          var k = key(cx, cy);
          var arr = cells.get(k);
          if (!arr) { arr = []; cells.set(k, arr); }
          arr.push(s);
        }
      }
    }
    return {
      /** {dist, routeIndex, along} 또는 null(maxDist보다 멀 때). maxDist <= pad 이어야 한다. */
      nearest: function (x, y, maxDist) {
        var arr = cells.get(key(Math.floor(x / GRID_CELL_M), Math.floor(y / GRID_CELL_M)));
        if (!arr) return null;
        var best = maxDist * maxDist, bestSeg = -1, bestT = 0;
        for (var i = 0; i < arr.length; i++) {
          var s = arr[i];
          var ax = pts[s][0], ay = pts[s][1];
          var dx = pts[s + 1][0] - ax, dy = pts[s + 1][1] - ay;
          var px = x - ax, py = y - ay;
          var len2 = dx * dx + dy * dy;
          var t = len2 === 0 ? 0 : (px * dx + py * dy) / len2;
          if (t < 0) t = 0; else if (t > 1) t = 1;
          var ex = px - t * dx, ey = py - t * dy;
          var d2 = ex * ex + ey * ey;
          if (d2 < best || (d2 === best && bestSeg === -1)) { best = d2; bestSeg = s; bestT = t; }
        }
        if (bestSeg === -1) return null;
        return {
          dist: Math.sqrt(best),
          routeIndex: bestT > 0.5 ? bestSeg + 1 : bestSeg,
          along: cum[bestSeg] + bestT * (cum[bestSeg + 1] - cum[bestSeg])
        };
      }
    };
  }

  // -------------------------------------------------------------- overpass

  function buildQuery(coords, pts) {
    var tol = SIMPLIFY_TOL_M;
    var idx = simplifyIndices(pts, tol);
    while (idx.length > MAX_QUERY_POINTS && tol < 16) {
      tol *= 2;
      idx = simplifyIndices(pts, tol);
    }
    var parts = [];
    for (var i = 0; i < idx.length; i++) {
      var c = coords[idx[i]];
      parts.push(c[1].toFixed(6) + ',' + c[0].toFixed(6));
    }
    // 단순화로 밀려난 만큼 반경을 넓혀 받고, 정확한 거리는 원본 경로로 다시 잰다.
    var radius = QUERY_RADIUS_M + tol;
    var line = parts.join(',');
    // 경로 주변 노드를 한 번만 구하고(.rn), 길은 그 노드를 지나는 것만 본다(.rw).
    // "따라간다"의 조건이 '연속한 두 노드가 경로 위'이므로 이것으로 충분하다.
    return '[out:json][timeout:25];' +
      'node(around:' + radius + ',' + line + ')->.rn;' +
      'way(bn.rn)[highway]->.rw;' +
      '(' +
      'node.rn[barrier];' +
      'node.rn[kerb=raised];' +
      'way.rw[~"^(width|est_width|maxwidth|maxwidth:physical)$"~"."];' +
      'way.rw[highway=steps];' +
      ');' +
      'out tags geom;';
  }

  function abortError() {
    var e;
    try { e = new DOMException('Aborted', 'AbortError'); }
    catch (_) { e = new Error('Aborted'); e.name = 'AbortError'; }
    return e;
  }

  /** 한 엔드포인트에 질의. 실패 시 Error(err.retryable 로 재시도 가능 여부 표시). */
  function postOverpass(endpoint, query, signal, timeoutMs) {
    if (signal && signal.aborted) return Promise.reject(abortError());
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timedOut = false;
    var timer = ctrl ? setTimeout(function () { timedOut = true; ctrl.abort(); }, timeoutMs) : null;
    var onAbort = function () { if (ctrl) ctrl.abort(); };
    if (signal && ctrl) signal.addEventListener('abort', onAbort);
    function cleanup() {
      if (timer) clearTimeout(timer);
      if (signal && ctrl) signal.removeEventListener('abort', onAbort);
    }
    function fail(msg, retryable) {
      var e = new Error(msg);
      e.retryable = retryable;
      return e;
    }
    return fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
      body: 'data=' + encodeURIComponent(query),
      signal: ctrl ? ctrl.signal : signal
    }).then(function (res) {
      if (!res.ok) {
        // 400은 질의 자체의 문제라 다른 서버로 보내도 같다.
        throw fail('Overpass HTTP ' + res.status, res.status !== 400);
      }
      return res.text();
    }).then(function (text) {
      var json;
      try { json = JSON.parse(text); }
      catch (_) { throw fail('Overpass 응답을 해석할 수 없음', true); }
      if (!json || !Array.isArray(json.elements)) throw fail('Overpass 응답 형식 오류', true);
      // 서버 시간 초과·메모리 부족은 200 + remark 로 온다 (결과가 잘렸을 수 있음).
      if (json.remark && /error|timed out|out of memory/i.test(json.remark)) {
        throw fail('Overpass: ' + json.remark, true);
      }
      cleanup();
      return json.elements;
    }).catch(function (err) {
      cleanup();
      if (signal && signal.aborted) throw abortError();
      if (err && typeof err.retryable === 'boolean') throw err;
      throw fail(timedOut ? 'Overpass 응답 시간 초과' : 'Overpass 네트워크 오류: ' + (err && err.message || err), true);
    });
  }

  // -------------------------------------------------------- classification

  function nodeHazard(tags, tw) {
    var barrier = tags.barrier;
    var isRaisedKerb = tags.kerb === 'raised';
    if (barrier && BARRIER_SKIP[barrier]) {
      if (!isRaisedKerb) return null;
      barrier = undefined;
    }
    var kind = barrier || 'kerb';
    if (kind === 'kerb' && !isRaisedKerb &&
        /^(lowered|flush|no|rolled)$/.test(tags.kerb || '')) return null; // 낮춘 연석은 문제없음

    var title = BARRIER_NAME[kind] || ('장애물 (' + kind + ')');
    if (kind === 'kerb' && isRaisedKerb) title = '높은 연석';

    var w = minWidthOf(tags, ['maxwidth', 'maxwidth:physical', 'width']);
    var warnKind = !!BARRIER_WARN[kind];
    var level, detail;
    if (w) {
      if (w.widthM < tw + 0.15) {
        level = 'block';
        detail = '폭 ' + fmtM(w.widthM) + ' · 트레일러(' + fmtM(tw) + ') 통과 불가';
      } else if (w.widthM < tw + 0.4) {
        level = 'warn';
        detail = '폭 ' + fmtM(w.widthM) + ' · 트레일러 통과 빠듯함';
      } else if (warnKind) {
        level = 'info';
        detail = '폭 ' + fmtM(w.widthM) + ' · 폭은 충분하나 꺾임·단차 확인';
      } else {
        return null;
      }
    } else if (warnKind) {
      level = 'warn';
      detail = '폭 정보 없음 · 트레일러 통과 확인 필요';
    } else {
      level = 'info';
      detail = '폭 정보 없음 · 의심되면 확인';
    }

    var extra = [];
    if (kind === 'kerb') {
      var h = parseWidth(tags['kerb:height'] || tags.height);
      if (h !== null) extra.push('높이 ' + Math.round(h * 100) + 'cm');
    }
    if (/gate$/.test(kind) || kind === 'chain') {
      var bike = tags.bicycle, acc = tags.access;
      var closed = /^(no|private)$/.test(bike || '') ||
        (/^(no|private)$/.test(acc || '') && !/^(yes|designated|permissive)$/.test(bike || ''));
      if (closed) {
        extra.push('출입 제한 표시 있음');
        if (level === 'info') { level = 'warn'; detail = '폭 정보 없음 · 통과 가능한지 확인 필요'; }
      } else if (tags.locked === 'yes') {
        extra.push('잠겨 있을 수 있음');
        if (level === 'info') { level = 'warn'; detail = '폭 정보 없음 · 통과 가능한지 확인 필요'; }
      }
    }
    if (extra.length) detail += ' · ' + extra.join(' · ');

    return { level: level, title: title, detail: detail, widthM: w ? w.widthM : null };
  }

  function wayHazard(tags, tw, runLenM) {
    var hw = tags.highway;
    var lenTxt = runLenM >= 10 ? ' · 약 ' + (runLenM >= 100 ? Math.round(runLenM / 10) * 10 : Math.round(runLenM)) + 'm 구간' : '';
    var nameTxt = tags.name ? ' · ' + tags.name : '';

    if (hw === 'steps') {
      var bits = [];
      if (tags.step_count && /^\d+$/.test(tags.step_count)) bits.push(tags.step_count + '단');
      var sw = minWidthOf(tags, wayWidthKeys(tags));
      if (sw) bits.push('폭 ' + fmtM(sw.widthM));
      var ramp = tags['ramp:bicycle'] === 'yes' || tags['ramp:stroller'] === 'yes' ||
        tags['ramp:wheelchair'] === 'yes' || tags.ramp === 'yes';
      bits.push(ramp ? '경사로가 있어도 트레일러는 통과 어려움' : '트레일러 통과 불가');
      return { level: 'block', title: '계단', detail: bits.join(' · ') + lenTxt + nameTxt, widthM: sw ? sw.widthM : null };
    }

    var carFree = Object.prototype.hasOwnProperty.call(CAR_FREE, hw);
    if (tags.area === 'yes') return null; // 광장 등 면 형태에서는 폭 태그가 통로 폭이 아니다
    var w = minWidthOf(tags, carFree
      ? wayWidthKeys(tags)
      : ['maxwidth', 'maxwidth:physical']);
    if (!w) return null;

    var isLimit = w.key.indexOf('maxwidth') === 0;
    var label = (isLimit ? '폭 제한 ' : '폭 ') + fmtM(w.widthM) + (w.key === 'est_width' ? '(추정)' : '');
    var title = isLimit ? '폭 제한 구간' : '좁은 ' + CAR_FREE[hw];
    var level, why;
    if (w.widthM < tw + 0.15) {
      level = 'block';
      why = '트레일러(' + fmtM(tw) + ') 통과 불가';
    } else if (w.widthM < tw + 0.5) {
      level = 'warn';
      why = '폭이 빠듯함';
    } else if (carFree && w.widthM < 2 * tw + 0.4) {
      level = 'info';
      why = '마주 오는 자전거와 교행 어려움';
    } else {
      return null;
    }
    return { level: level, title: title, detail: label + ' · ' + why + lenTxt + nameTxt, widthM: w.widthM };
  }

  /**
   * 길의 노드들 중 경로를 실제로 따라가는 구간(run)을 찾는다.
   * 조건: 연속한 노드 2개 이상이 경로에서 WAY_ON_ROUTE_M 이내이고,
   *       그 구간이 경로 진행 방향으로도 비슷한 길이만큼 나아간다
   *       (교차점 근처에 노드가 촘촘한 "가로지르는 길"을 걸러낸다).
   * 반환: {lat, lng, routeIndex, lengthM} 또는 null
   */
  function matchWay(geom, project, index) {
    var n = geom.length;
    var hit = new Array(n), xy = new Array(n);
    for (var i = 0; i < n; i++) {
      var g = geom[i];
      if (!g || typeof g.lat !== 'number') { hit[i] = null; xy[i] = null; continue; }
      xy[i] = project(g.lon, g.lat);
      hit[i] = index.nearest(xy[i][0], xy[i][1], WAY_ON_ROUTE_M);
    }
    var best = null, total = 0;
    var start = -1;
    for (var j = 0; j <= n; j++) {
      if (j < n && hit[j]) { if (start === -1) start = j; continue; }
      if (start !== -1 && j - start >= 2) {
        var end = j - 1, wayLen = 0;
        for (var k = start + 1; k <= end; k++) {
          var dx = xy[k][0] - xy[k - 1][0], dy = xy[k][1] - xy[k - 1][1];
          wayLen += Math.sqrt(dx * dx + dy * dy);
        }
        var alongLen = Math.abs(hit[end].along - hit[start].along);
        if (wayLen >= 1 && alongLen >= 0.6 * wayLen) {
          total += wayLen;
          if (!best || wayLen > best.len) best = { start: start, end: end, len: wayLen };
        }
      }
      start = -1;
    }
    if (!best) return null;
    var mid = (best.start + best.end) >> 1;
    return { lat: geom[mid].lat, lng: geom[mid].lon, routeIndex: hit[mid].routeIndex, lengthM: total };
  }

  var LEVEL_ORDER = { block: 0, warn: 1, info: 2 };

  function classify(elements, coords, pts, project, tw) {
    var index = buildRouteIndex(pts, Math.max(NODE_ON_ROUTE_M, WAY_ON_ROUTE_M) + 0.5);
    var seen = {};
    var out = [];
    for (var i = 0; i < elements.length; i++) {
      var el = elements[i];
      if (!el || !el.tags) continue;
      var id = el.type + '/' + el.id;
      if (seen[id]) continue;
      seen[id] = true;

      var h = null, pos = null;
      if (el.type === 'node') {
        if (typeof el.lat !== 'number' || typeof el.lon !== 'number') continue;
        var p = project(el.lon, el.lat);
        var near = index.nearest(p[0], p[1], NODE_ON_ROUTE_M);
        if (!near) continue;
        h = nodeHazard(el.tags, tw);
        pos = { lat: el.lat, lng: el.lon, routeIndex: near.routeIndex };
      } else if (el.type === 'way') {
        if (!el.tags.highway || !Array.isArray(el.geometry)) continue;
        var m = matchWay(el.geometry, project, index);
        if (!m) continue;
        h = wayHazard(el.tags, tw, m.lengthM);
        pos = m;
      }
      if (!h) continue;
      out.push({
        lat: pos.lat, lng: pos.lng,
        level: h.level, title: h.title, detail: h.detail,
        osmType: el.type, osmId: el.id,
        widthM: h.widthM,
        routeIndex: pos.routeIndex
      });
    }
    out.sort(function (a, b) {
      return a.routeIndex - b.routeIndex || LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level];
    });
    return out;
  }

  // ------------------------------------------------------------------ main

  function checkHazards(coords, trailerWidthM, opts) {
    opts = opts || {};
    var tw = Number(trailerWidthM);
    if (!isFinite(tw) || tw <= 0) tw = 0.8;

    var clean = [];
    if (Array.isArray(coords)) {
      for (var i = 0; i < coords.length; i++) {
        var c = coords[i];
        if (c && isFinite(c[0]) && isFinite(c[1])) clean.push(c);
      }
    }
    if (clean.length < 2) return Promise.resolve([]);

    var project = makeProjector(clean);
    var pts = new Array(clean.length);
    for (var j = 0; j < clean.length; j++) pts[j] = project(clean[j][0], clean[j][1]);

    var query = buildQuery(clean, pts);
    var primary = opts.endpoint || PRIMARY_ENDPOINT;
    var fallback = primary === FALLBACK_ENDPOINT ? PRIMARY_ENDPOINT : FALLBACK_ENDPOINT;

    return postOverpass(primary, query, opts.signal, PRIMARY_TIMEOUT_MS).catch(function (err) {
      if (err && err.name === 'AbortError') throw err;
      if (!err || err.retryable === false) throw err;
      return postOverpass(fallback, query, opts.signal, FALLBACK_TIMEOUT_MS).catch(function (err2) {
        if (err2 && err2.name === 'AbortError') throw err2;
        throw new Error('Overpass 확인 실패: ' + err.message + ' / ' + (err2 && err2.message || err2));
      });
    }).then(function (elements) {
      return classify(elements, clean, pts, project, tw);
    });
  }

  checkHazards._parseWidth = parseWidth;
  checkHazards._buildQuery = function (coords) {
    var project = makeProjector(coords);
    return buildQuery(coords, coords.map(function (c) { return project(c[0], c[1]); }));
  };
  checkHazards._classify = function (elements, coords, trailerWidthM) {
    var project = makeProjector(coords);
    var pts = coords.map(function (c) { return project(c[0], c[1]); });
    return classify(elements, coords, pts, project, trailerWidthM);
  };

  root.checkHazards = checkHazards;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
