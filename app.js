/* 트레일러 길찾기 — 경로(BRouter) + 시간표 날씨(Open-Meteo) */
(function () {
  'use strict';

  const BROUTER = 'https://brouter.de/brouter';
  const LS_KEY = 'trailer-route-v1';
  const CATS = {
    bike: { name: '자전거도로', color: '#1b9e4b' },
    foot: { name: '보행로·공원길', color: '#7b61c9' },
    quiet: { name: '한적한 차도', color: '#2b7de9' },
    caution: { name: '주의 차도', color: '#f08c00' },
    danger: { name: '위험 차도', color: '#d7263d' },
  };
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pad = (n) => String(n).padStart(2, '0');

  // ---------- 상태 ----------
  let uid = 1;
  const newPoint = () => ({ id: uid++, name: '', lat: null, lng: null, stay: 0 });
  const state = { points: [newPoint(), newPoint()], width: 80, speed: 12, caution: 1.6, signal: 250, bikeFirst: 0.4, depart: '', blocked: [] };
  try {
    const saved = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
    if (saved && Array.isArray(saved.points) && saved.points.length >= 2) {
      Object.assign(state, saved);
      state.points.forEach((p) => { p.id = uid++; });
    }
  } catch (e) { /* 저장소를 못 쓰면 기본값으로 */ }
  const save = () => { try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch (e) { /* 무시 */ } };

  function defaultDepart() {
    const d = new Date(Date.now() + 30 * 60000);
    d.setMinutes(d.getMinutes() < 30 ? 30 : 60, 0, 0);
    return toLocalInput(d);
  }
  function toLocalInput(d) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  if (!state.depart || new Date(state.depart).getTime() < Date.now() - 3600e3) state.depart = defaultDepart();

  let R = null;            // 현재 경로 결과
  let W = null;            // 날씨 데이터
  let autoNogos = [];      // 자동 회피 지점
  let autoDisabled = false;
  let pickTarget = null;   // 지도에서 고를 지점 id
  let routeSeq = 0;

  // ---------- 지도 ----------
  const map = L.map('map', { zoomControl: true }).setView([37.53, 126.98], 12);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '&copy; OpenStreetMap 기여자',
  }).addTo(map);
  const routeLayer = L.layerGroup().addTo(map);
  const hazardLayer = L.layerGroup().addTo(map);
  const blockedLayer = L.layerGroup().addTo(map);
  const pointLayer = L.layerGroup().addTo(map);
  const flashLayer = L.layerGroup().addTo(map);

  const Locate = L.Control.extend({
    options: { position: 'topleft' },
    onAdd() {
      const b = L.DomUtil.create('button', 'locate-btn');
      b.type = 'button'; b.title = '내 위치'; b.textContent = '◎';
      L.DomEvent.disableClickPropagation(b);
      b.onclick = () => map.locate({ setView: true, maxZoom: 15 });
      return b;
    },
  });
  map.addControl(new Locate());
  map.on('locationerror', () => setStatus('현재 위치를 가져올 수 없습니다. (위치 권한 또는 https 필요)', true));

  map.on('click', (e) => {
    const { lat, lng } = e.latlng;
    if (pickTarget != null) {
      const p = state.points.find((x) => x.id === pickTarget);
      pickTarget = null;
      if (p) setPoint(p, lat, lng, null);
      return;
    }
    const box = document.createElement('div');
    box.className = 'popup-acts';
    const add = (label, fn) => {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = label;
      b.onclick = () => { map.closePopup(); fn(); };
      box.appendChild(b);
    };
    add('출발지로', () => setPoint(state.points[0], lat, lng, null));
    add('경유지로 추가', () => {
      const p = newPoint();
      state.points.splice(state.points.length - 1, 0, p);
      setPoint(p, lat, lng, null);
    });
    add('도착지로', () => setPoint(state.points[state.points.length - 1], lat, lng, null));
    add('막힌 곳으로 기록', () => {
      state.blocked.push({ lat, lng, note: '' });
      save(); renderBlocked(); userChangedRoute();
    });
    L.popup().setLatLng(e.latlng).setContent(box).openOn(map);
  });

  // ---------- 지점 ----------
  function setPoint(p, lat, lng, name) {
    p.lat = lat; p.lng = lng;
    p.name = name || `지도 지점 (${lat.toFixed(4)}, ${lng.toFixed(4)})`;
    save(); renderPoints(); renderMarkers(); userChangedRoute();
    if (!name) {
      fetch(`https://photon.komoot.io/reverse?lon=${lng.toFixed(5)}&lat=${lat.toFixed(5)}`)
        .then((r) => r.json())
        .then((j) => {
          const f = j.features && j.features[0];
          if (f && p.lat === lat && p.lng === lng) {
            p.name = placeLabel(f.properties).title + ' 근처';
            save(); renderPoints(); renderWeather();
          }
        }).catch(() => {});
    }
  }
  function placeLabel(pr) {
    const title = pr.name || [pr.street, pr.housenumber].filter(Boolean).join(' ') || pr.district || pr.city || '이름 없는 곳';
    const sub = [pr.city || pr.county, pr.district, pr.street].filter((x) => x && x !== title).join(' ');
    return { title, sub };
  }

  // ---------- 장소 검색 ----------
  const KAKAO_LS = 'trailer-kakao-key';
  const kakaoKey = () => { try { return (localStorage.getItem(KAKAO_LS) || '').trim(); } catch (e) { return ''; } };
  let kakaoReady = null; let kakaoError = '';
  function loadKakao() {
    const key = kakaoKey();
    if (!key) return Promise.reject(new Error('no key'));
    if (!kakaoReady) {
      kakaoReady = new Promise((resolve, reject) => {
        const sc = document.createElement('script');
        sc.src = `https://dapi.kakao.com/v2/maps/sdk.js?appkey=${encodeURIComponent(key)}&libraries=services&autoload=false`;
        sc.onload = () => {
          if (!window.kakao || !kakao.maps) { reject(new Error('sdk')); return; }
          kakao.maps.load(() => resolve(new kakao.maps.services.Places()));
        };
        sc.onerror = () => reject(new Error('load'));
        document.head.appendChild(sc);
        setTimeout(() => reject(new Error('timeout')), 8000);
      });
      kakaoReady.catch(() => { kakaoReady = null; });
    }
    return kakaoReady;
  }
  async function searchKakao(q) {
    const places = await loadKakao();
    const c = map.getCenter();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 8000);
      places.keywordSearch(q, (data, status) => {
        clearTimeout(timer);
        const S = kakao.maps.services.Status;
        if (status === S.OK) {
          resolve(data.map((d) => ({ title: d.place_name, sub: d.road_address_name || d.address_name || '', lat: Number(d.y), lng: Number(d.x) })));
        } else if (status === S.ZERO_RESULT) resolve([]);
        else reject(new Error('kakao'));
      }, { location: new kakao.maps.LatLng(c.lat, c.lng), size: 8 });
    });
  }
  async function searchPhoton(q) {
    const c = map.getCenter();
    const r = await fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=6&lat=${c.lat.toFixed(3)}&lon=${c.lng.toFixed(3)}`);
    const j = await r.json();
    return (j.features || []).map((f) => {
      const lab = placeLabel(f.properties);
      return { title: lab.title, sub: lab.sub, lat: f.geometry.coordinates[1], lng: f.geometry.coordinates[0] };
    });
  }
  async function searchPlaces(q) {
    const m = q.match(/^\s*(-?\d{1,2}\.\d+)\s*[, ]\s*(-?\d{1,3}\.\d+)\s*$/);
    if (m) return [{ title: `좌표 (${m[1]}, ${m[2]})`, sub: '입력한 좌표', lat: Number(m[1]), lng: Number(m[2]) }];
    if (kakaoKey()) {
      try {
        const k = await searchKakao(q);
        kakaoError = '';
        if (k.length) return k;
      } catch (e) {
        kakaoError = '카카오 검색에 연결하지 못했습니다. 키와 등록한 사이트 주소를 확인하세요.';
      }
      renderKakaoState();
    }
    try { return await searchPhoton(q); } catch (e) { return []; }
  }
  function renderKakaoState() {
    const el = $('kakao-state');
    if (!el) return;
    el.textContent = kakaoError || (kakaoKey() ? '카카오 검색 사용 중' : '사용 안 함 (기본 검색만 사용)');
    el.classList.toggle('err', !!kakaoError);
  }
  (function initKakaoUi() {
    const inp = $('kakao-key');
    if (!inp) return;
    inp.value = kakaoKey();
    inp.addEventListener('change', () => {
      try { localStorage.setItem(KAKAO_LS, inp.value.trim()); } catch (e) { /* 무시 */ }
      kakaoReady = null; kakaoError = '';
      renderKakaoState();
    });
    renderKakaoState();
  })();

  function renderPoints() {
    const ol = $('points');
    ol.innerHTML = '';
    state.points.forEach((p, i) => {
      const last = i === state.points.length - 1;
      const kind = i === 0 ? 'start' : last ? 'end' : 'via';
      const li = document.createElement('li');
      li.innerHTML = `
        <div class="badge ${kind}">${i === 0 ? '출발' : last ? '도착' : '경유' + i}</div>
        <div>
          <div class="pt-main">
            <input type="text" placeholder="장소 검색 (예: 여의도한강공원)" value="${esc(p.name)}" class="${p.lat != null ? 'set' : ''}" aria-label="장소">
            <button type="button" class="icon pick" title="지도에서 선택">⌖</button>
            ${kind === 'via' ? '<button type="button" class="icon del" title="삭제">✕</button>' : ''}
          </div>
          ${kind !== 'start' ? `<div class="pt-extra">머무는 시간 <input type="number" min="0" max="1440" step="10" value="${p.stay || 0}" aria-label="머무는 시간(분)"> 분</div>` : ''}
        </div>`;
      const input = li.querySelector('.pt-main input');
      const main = li.querySelector('.pt-main');
      let timer = null; let seq = 0;
      const closeSuggest = () => { const s = main.querySelector('.suggest'); if (s) s.remove(); };
      input.addEventListener('input', () => {
        clearTimeout(timer);
        const q = input.value.trim();
        if (q.length < 2) { closeSuggest(); return; }
        timer = setTimeout(async () => {
          const my = ++seq;
          const found = await searchPlaces(q);
          if (my !== seq) return;
          closeSuggest();
          const ul = document.createElement('ul');
          ul.className = 'suggest';
          found.forEach((f) => {
            const it = document.createElement('li');
            it.innerHTML = `${esc(f.title)}<small>${esc(f.sub)}</small>`;
            it.onmousedown = (ev) => {
              ev.preventDefault();
              closeSuggest();
              setPoint(p, f.lat, f.lng, f.title);
              map.setView([f.lat, f.lng], Math.max(map.getZoom(), 14));
            };
            ul.appendChild(it);
          });
          if (!ul.children.length) {
            ul.innerHTML = `<li class="none">검색 결과가 없습니다. ${kakaoKey() ? '' : '아파트·상호 이름은 아래 설정의 "장소 검색"에서 카카오 검색을 켜면 찾을 수 있습니다. '}지도에서 직접 눌러도 됩니다.</li>`;
          }
          main.appendChild(ul);
        }, 350);
      });
      input.addEventListener('blur', () => setTimeout(closeSuggest, 150));
      li.querySelector('.pick').onclick = () => {
        pickTarget = p.id;
        document.querySelectorAll('.picking').forEach((el) => el.classList.remove('picking'));
        input.classList.add('picking');
        setStatus('지도에서 원하는 지점을 누르세요.');
      };
      const del = li.querySelector('.del');
      if (del) del.onclick = () => {
        state.points = state.points.filter((x) => x !== p);
        save(); renderPoints(); renderMarkers(); userChangedRoute();
      };
      const stay = li.querySelector('.pt-extra input');
      if (stay) stay.addEventListener('change', () => {
        p.stay = Math.max(0, Math.round(Number(stay.value) || 0));
        save(); renderSchedule();
      });
      ol.appendChild(li);
    });
  }

  function renderMarkers() {
    pointLayer.clearLayers();
    state.points.forEach((p, i) => {
      if (p.lat == null) return;
      const last = i === state.points.length - 1;
      const kind = i === 0 ? '' : last ? 'end' : 'via';
      const label = i === 0 ? '출' : last ? '도' : String(i);
      const m = L.marker([p.lat, p.lng], {
        draggable: true,
        icon: L.divIcon({ className: '', html: `<div class="pin ${kind}"><span>${label}</span></div>`, iconSize: [28, 28], iconAnchor: [14, 28] }),
      });
      m.on('dragend', () => { const ll = m.getLatLng(); setPoint(p, ll.lat, ll.lng, null); });
      m.bindTooltip(esc(p.name));
      m.addTo(pointLayer);
    });
  }

  function renderBlocked() {
    blockedLayer.clearLayers();
    const ul = $('blocked');
    ul.innerHTML = '';
    $('blocked-empty').hidden = state.blocked.length > 0;
    state.blocked.forEach((b, i) => {
      L.marker([b.lat, b.lng], {
        icon: L.divIcon({ className: '', html: '<div class="mk user">✕</div>', iconSize: [22, 22], iconAnchor: [11, 11] }),
      }).bindTooltip('내가 기록한 막힌 곳').addTo(blockedLayer);
      const li = document.createElement('li');
      li.innerHTML = `<span>막힌 곳 ${i + 1} <small style="color:var(--muted)">(${b.lat.toFixed(4)}, ${b.lng.toFixed(4)})</small></span>
        <span class="acts"><button type="button" class="go">보기</button><button type="button" class="rm">삭제</button></span>`;
      li.querySelector('.go').onclick = () => map.setView([b.lat, b.lng], 17);
      li.querySelector('.rm').onclick = () => { state.blocked.splice(i, 1); save(); renderBlocked(); userChangedRoute(); };
      ul.appendChild(li);
    });
  }

  // ---------- 경로 계산 ----------
  function setStatus(msg, isError) {
    const el = $('status');
    el.textContent = msg || '';
    el.className = isError ? 'error' : '';
  }

  let routeTimer = null;
  function userChangedRoute() {
    autoNogos = []; autoDisabled = false;
    clearTimeout(routeTimer);
    routeTimer = setTimeout(() => computeRoute(0), 300);
  }

  const profileIds = {};
  async function getProfileId(force) {
    const key = ['trailer-prof2', state.caution, state.signal, state.bikeFirst].join('-');
    if (!force) {
      if (profileIds[key]) return profileIds[key];
      try { const c = sessionStorage.getItem(key); if (c) return (profileIds[key] = c); } catch (e) { /* 무시 */ }
    }
    const r = await fetch(BROUTER + '/profile', { method: 'POST', body: buildTrailerProfile(Number(state.caution), Number(state.signal), Number(state.bikeFirst)) });
    const j = await r.json();
    if (!j.profileid || j.error) throw new Error('경로 프로필 등록 실패: ' + (j.error || '알 수 없는 오류'));
    profileIds[key] = j.profileid;
    try { sessionStorage.setItem(key, j.profileid); } catch (e) { /* 무시 */ }
    return j.profileid;
  }

  function activePoints() { return state.points.filter((p) => p.lat != null); }

  async function computeRoute(round) {
    const pts = activePoints();
    const startSet = state.points[0].lat != null;
    const endSet = state.points[state.points.length - 1].lat != null;
    if (!startSet || !endSet || pts.length < 2) {
      R = null; W = null; clearResult();
      setStatus('출발지와 도착지를 정하면 경로를 계산합니다.');
      return;
    }
    const my = ++routeSeq;
    setStatus(round ? '좁은 곳을 피해 다시 계산하는 중…' : '경로 계산 중…');
    try {
      const nogos = state.blocked.map((b) => `${b.lng.toFixed(6)},${b.lat.toFixed(6)},15`)
        .concat(autoNogos.filter((b) => !b.line).map((b) => `${b.lng.toFixed(6)},${b.lat.toFixed(6)},6`));
      // 좁은 길은 점 하나가 아니라 지나가는 구간 전체를 선으로 막는다
      const lines = autoNogos.filter((b) => b.line).map((b) => b.line.map((c) => `${c[0].toFixed(6)},${c[1].toFixed(6)}`).join(','));
      const lonlats = pts.map((p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join('|');
      let json = null;
      for (let attempt = 0; attempt < 2 && !json; attempt++) {
        const pid = await getProfileId(attempt > 0);
        let url = `${BROUTER}?lonlats=${lonlats}&profile=${pid}&alternativeidx=0&format=geojson`;
        if (nogos.length) url += '&nogos=' + nogos.join('|');
        if (lines.length) url += '&polylines=' + lines.join('|');
        const r = await fetch(url);
        const text = await r.text();
        if (my !== routeSeq) return;
        if (text.trim().startsWith('{')) { json = JSON.parse(text); break; }
        if (attempt === 0 && /profile/i.test(text)) continue; // 서버에서 프로필이 만료된 경우 다시 등록
        throw new Error(routeErrorText(text));
      }
      if (!json) throw new Error('경로 서버 응답을 이해할 수 없습니다.');
      const f = json.features[0];
      R = buildRoute(f, pts);
      drawRoute();
      renderSummary();
      setStatus('');
      if (round === 0) map.fitBounds(L.latLngBounds(R.coords.map((c) => [c[1], c[0]])), { padding: [30, 30] });
      loadWeather(my);
      runHazards(my, round);
    } catch (e) {
      if (my !== routeSeq) return;
      if (autoNogos.length && !autoDisabled) { // 자동 회피 때문에 길이 끊겼다면 회피 없이 다시
        autoNogos = []; autoDisabled = true;
        return computeRoute(0);
      }
      R = null; W = null; clearResult();
      setStatus(e.message || '경로 계산 실패', true);
    }
  }

  function routeErrorText(text) {
    if (/not mapped|position not/i.test(text)) return '지점 근처에 갈 수 있는 길이 없습니다. 지점을 길 가까이로 옮겨 주세요.';
    if (/no track|island|not found/i.test(text)) return '조건에 맞는 경로를 찾지 못했습니다. 막힌 곳 기록이나 차도 피하기 설정을 조정해 보세요.';
    if (/timeout|timed out/i.test(text)) return '경로가 너무 길어 계산 시간이 초과됐습니다. 경유지를 나눠 주세요.';
    return '경로 계산 실패: ' + text.slice(0, 120);
  }

  function parseTags(s) {
    const o = {};
    (s || '').split(' ').forEach((kv) => { const i = kv.indexOf('='); if (i > 0) o[kv.slice(0, i)] = kv.slice(i + 1); });
    return o;
  }

  function classify(t) {
    const h = t.highway || '';
    const ms = parseInt(t.maxspeed, 10) || 0;
    const lanes = parseFloat(t.lanes) || 0;
    const cw = [t.cycleway, t['cycleway:left'], t['cycleway:right'], t['cycleway:both']];
    const carFree = /^(path|footway|pedestrian|track|bridleway|steps)$/.test(h);
    if (h === 'cycleway' || (carFree && t.bicycle === 'designated')) return 'bike';
    if (carFree) return 'foot';
    if (cw.includes('track')) return 'bike';
    let lvl;
    if (h === 'living_street') lvl = 0;
    else if (/^(residential|service|road)$/.test(h)) lvl = ms >= 50 ? 1 : 0;
    else if (h === 'unclassified') lvl = ms ? (ms >= 60 ? 2 : ms >= 40 ? 1 : 0) : (lanes >= 2 ? 1 : 0);
    else if (/^tertiary/.test(h)) lvl = ms >= 60 ? 2 : 1;
    else lvl = 2;
    if (lanes >= 4) lvl = Math.max(lvl, /^(residential|service|living_street)$/.test(h) ? 1 : 2);
    else if (lanes >= 3) lvl = Math.max(lvl, 1);
    if (cw.includes('lane')) lvl = Math.max(0, lvl - 1);
    return ['quiet', 'caution', 'danger'][lvl];
  }

  function haversine(a, b) {
    const rad = Math.PI / 180;
    const dLat = (b[1] - a[1]) * rad, dLon = (b[0] - a[0]) * rad;
    const x = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
    return 12742000 * Math.asin(Math.sqrt(x));
  }

  function buildRoute(feature, pts) {
    const coords = feature.geometry.coordinates;
    const props = feature.properties;
    const n = coords.length;
    const cum = new Array(n).fill(0);
    for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + haversine(coords[i - 1], coords[i]);

    // 구간 분류: 경로 서버가 준 구간별 태그를 좌표에 맞춘다
    const cats = new Array(Math.max(0, n - 1)).fill('quiet');
    const tagsAt = new Array(Math.max(0, n - 1)).fill(null);
    const msgs = props.messages || [];
    const nodeEls = [];
    const signals = [];
    if (msgs.length > 1) {
      const head = msgs[0];
      const iLon = head.indexOf('Longitude'), iLat = head.indexOf('Latitude'), iDist = head.indexOf('Distance'), iTags = head.indexOf('WayTags'), iNode = head.indexOf('NodeTags');
      let from = 0, distSum = 0;
      for (let m = 1; m < msgs.length; m++) {
        const row = msgs[m];
        const lon = Number(row[iLon]) / 1e6, lat = Number(row[iLat]) / 1e6;
        distSum += Number(row[iDist]) || 0;
        let to = -1;
        for (let j = from + 1; j < n; j++) {
          if (Math.abs(coords[j][0] - lon) < 2e-6 && Math.abs(coords[j][1] - lat) < 2e-6) { to = j; break; }
        }
        if (to < 0) { // 좌표가 안 맞으면 누적 거리로 맞춘다
          to = from + 1;
          while (to < n - 1 && cum[to] < distSum - 1) to++;
        }
        if (m === msgs.length - 1) to = n - 1;
        // 경로 서버는 지나가는 지점의 장애물(볼라드, 차단봉, 높은 턱 등)도 함께 알려 준다
        const nt = iNode >= 0 ? parseTags(row[iNode]) : {};
        if (nt.barrier || nt.kerb === 'raised') {
          delete nt.nodeaccessgranted;
          nodeEls.push({ type: 'node', id: 'r' + m, lat, lon, tags: nt });
        }
        if (nt.highway === 'traffic_signals' || nt.crossing === 'traffic_signals') signals.push(to);
        const tags = parseTags(row[iTags]);
        const cat = classify(tags);
        for (let j = from; j < to; j++) { cats[j] = cat; tagsAt[j] = tags; }
        from = to;
        if (from >= n - 1) break;
      }
    }

    // 경유지가 경로의 몇 번째 좌표인지
    const wpIdx = [0];
    for (let k = 1; k < pts.length - 1; k++) {
      let best = wpIdx[k - 1], bd = Infinity;
      for (let j = wpIdx[k - 1]; j < n; j++) {
        const d = haversine(coords[j], [pts[k].lng, pts[k].lat]);
        if (d < bd) { bd = d; best = j; }
      }
      wpIdx.push(best);
    }
    wpIdx.push(n - 1);

    // 오르막 합계(서버의 보정값에 맞춰 조정)
    let rawGain = 0;
    const gain = new Array(n).fill(0);
    for (let i = 1; i < n; i++) {
      const d = (coords[i][2] || 0) - (coords[i - 1][2] || 0);
      if (d > 0) { gain[i] = d; rawGain += d; }
    }
    const ascend = Number(props['filtered ascend']) || 0;
    const gScale = rawGain > 0 ? ascend / rawGain : 0;
    for (let i = 1; i < n; i++) gain[i] *= gScale;

    return { coords, cum, cats, tagsAt, wpIdx, gain, ascend, nodeEls, signals, pts: pts.slice(), total: cum[n - 1], hazards: null, widthNote: '' };
  }

  // 이동 시간(초): 평지 속도 + 오르막 1m당 5초 + 신호등 하나당 평균 25초 대기
  function moveSeconds() {
    const v = Math.max(3, Number(state.speed) || 12) / 3.6;
    const n = R.coords.length;
    const t = new Array(n).fill(0);
    const wait = new Array(n).fill(0);
    (R.signals || []).forEach((i) => { if (i > 0 && i < n) wait[i] += 25; });
    for (let i = 1; i < n; i++) t[i] = t[i - 1] + (R.cum[i] - R.cum[i - 1]) / v + R.gain[i] * 5 + wait[i];
    return t;
  }

  function drawRoute() {
    routeLayer.clearLayers();
    if (!R) return;
    const latlngs = R.coords.map((c) => [c[1], c[0]]);
    L.polyline(latlngs, { color: '#fff', weight: 9, opacity: 0.9 }).addTo(routeLayer);
    let s = 0;
    for (let i = 1; i <= R.cats.length; i++) {
      if (i === R.cats.length || R.cats[i] !== R.cats[s]) {
        const cat = R.cats[s];
        L.polyline(latlngs.slice(s, i + 1), { color: CATS[cat].color, weight: 5, opacity: 0.95 })
          .bindTooltip(CATS[cat].name, { sticky: true }).addTo(routeLayer);
        s = i;
      }
    }
  }

  function clearResult() {
    routeLayer.clearLayers(); hazardLayer.clearLayers(); flashLayer.clearLayers();
    $('sec-summary').hidden = true; $('sec-weather').hidden = true; $('sec-hazards').hidden = true;
  }

  // ---------- 요약 ----------
  const fmtKm = (m) => (m < 950 ? Math.max(10, Math.round(m / 10) * 10) + 'm' : (m >= 10000 ? (m / 1000).toFixed(0) : (m / 1000).toFixed(1)) + 'km');
  const fmtDur = (sec) => {
    const m = Math.round(sec / 60);
    return m >= 60 ? `${Math.floor(m / 60)}시간 ${m % 60 ? (m % 60) + '분' : ''}`.trim() : `${m}분`;
  };
  const fmtTime = (ms) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  const fmtDay = (ms) => { const d = new Date(ms); return `${d.getMonth() + 1}/${d.getDate()}(${'일월화수목금토'[d.getDay()]})`; };

  function renderSummary() {
    if (!R) return;
    $('sec-summary').hidden = false;
    const sums = { bike: 0, foot: 0, quiet: 0, caution: 0, danger: 0 };
    R.cats.forEach((c, i) => { sums[c] += R.cum[i + 1] - R.cum[i]; });
    $('mix-bar').innerHTML = Object.keys(CATS).map((k) => sums[k] > 0 ? `<div style="width:${(sums[k] / R.total * 100).toFixed(2)}%;background:${CATS[k].color}" title="${CATS[k].name}"></div>` : '').join('');
    $('mix-legend').innerHTML = Object.keys(CATS).filter((k) => sums[k] > 0)
      .map((k) => `<li><i style="background:${CATS[k].color}"></i>${CATS[k].name} ${fmtKm(sums[k])}</li>`).join('');

    // 주의·위험 차도 구간 목록
    const runs = [];
    let s = 0;
    for (let i = 1; i <= R.cats.length; i++) {
      if (i === R.cats.length || R.cats[i] !== R.cats[s]) {
        if (R.cats[s] === 'caution' || R.cats[s] === 'danger') runs.push({ cat: R.cats[s], from: s, to: i, len: R.cum[i] - R.cum[s] });
        s = i;
      }
    }
    // 가까이 붙은 같은 등급 구간은 합친다
    const merged = [];
    runs.forEach((r) => {
      const p = merged[merged.length - 1];
      if (p && p.cat === r.cat && R.cum[r.from] - R.cum[p.to] < 80) { p.to = r.to; p.len += r.len; } else merged.push({ ...r });
    });
    const box = $('stretches');
    box.innerHTML = '';
    const shown = merged.filter((r) => r.len >= 40).sort((a, b) => (a.cat === b.cat ? b.len - a.len : a.cat === 'danger' ? -1 : 1)).slice(0, 6);
    if (!shown.length) {
      box.innerHTML = '<span class="note-ok">차량 통행이 많거나 빠른 차도 구간이 없습니다.</span>';
    } else {
      box.innerHTML = '<div>차도 주의 구간 (누르면 지도에서 표시)</div>';
      shown.forEach((r) => {
        const t = R.tagsAt[r.from] || {};
        const bits = [roadName(t.highway), t.maxspeed ? `제한 ${t.maxspeed}km/h` : '제한속도 정보 없음', t.lanes ? `${t.lanes}차로` : ''].filter(Boolean).join(' · ');
        const b = document.createElement('button');
        b.type = 'button';
        b.innerHTML = `<span class="dot" style="background:${CATS[r.cat].color}"></span>${CATS[r.cat].name} ${fmtKm(r.len)} <small style="color:var(--muted)">— 출발 후 ${fmtKm(R.cum[r.from])} 지점, ${esc(bits)}</small>`;
        b.onclick = () => {
          const ll = R.coords.slice(r.from, r.to + 1).map((c) => [c[1], c[0]]);
          flashLayer.clearLayers();
          L.polyline(ll, { color: '#000', weight: 11, opacity: 0.35 }).addTo(flashLayer);
          map.fitBounds(L.latLngBounds(ll), { padding: [60, 60], maxZoom: 17 });
        };
        box.appendChild(b);
      });
    }
    renderSchedule();
  }
  function roadName(h) {
    return ({ trunk: '간선도로', primary: '주요 간선도로', secondary: '보조 간선도로', tertiary: '지역 연결도로', unclassified: '일반 도로', residential: '주택가 도로', service: '진입로' })[(h || '').replace('_link', '')] || '차도';
  }

  // ---------- 시간표 ----------
  // 출발 시각을 받아 시간표 행을 만든다. 체류 시간은 이후 구간을 뒤로 민다.
  function buildRows(departMs) {
    const t = moveSeconds();
    const pts = R.pts;
    const n = R.coords.length;
    const rows = [];
    const at = (i) => ({ lat: R.coords[i][1], lng: R.coords[i][0], km: R.cum[i] });
    const step = Math.min(3600, Math.max(900, t[n - 1] / 8)); // 이동 중 표시 간격(초)
    let offset = 0; // 누적 체류(초)
    rows.push({ kind: 'depart', t: departMs, label: `${pts[0].name} 출발`, ...at(0) });
    for (let k = 1; k < pts.length; k++) {
      const a = R.wpIdx[k - 1], b = R.wpIdx[k];
      let next = t[a] + step;
      for (let i = a + 1; i < b; i++) {
        if (t[i] >= next && t[b] - t[i] > step * 0.4) {
          rows.push({ kind: 'move', t: departMs + (t[i] + offset) * 1000, label: '이동 중', ...at(i) });
          next = t[i] + step;
        }
      }
      const arrive = departMs + (t[b] + offset) * 1000;
      const lastPt = k === pts.length - 1;
      const stay = Math.max(0, Number(pts[k].stay) || 0) * 60;
      rows.push({ kind: 'arrive', t: arrive, label: `${pts[k].name} 도착`, sub: stay ? `${fmtDur(stay)} 머무름` : '', ...at(b) });
      if (stay) {
        const leave = arrive + stay * 1000;
        let h = Math.floor(arrive / 3600e3) * 3600e3 + 3600e3;
        for (; h < leave - 5 * 60000; h += 3600e3) rows.push({ kind: 'stay', t: h, label: `${pts[k].name}에 머무는 중`, ...at(b) });
        rows.push({ kind: 'leave', t: leave, label: lastPt ? `${pts[k].name} 일정 종료` : `${pts[k].name} 출발`, ...at(b) });
        offset += stay;
      }
    }
    return { rows, moveSec: t[n - 1], staySec: offset, endMs: rows[rows.length - 1].t };
  }

  function renderSchedule() {
    if (!R) return;
    const depart = new Date(state.depart).getTime();
    const plan = buildRows(depart);
    const sameDay = new Date(depart).toDateString() === new Date(plan.endMs).toDateString();
    $('stats').innerHTML = `
      <div class="stat"><b>${fmtKm(R.total)}</b><span>오르막 ${Math.round(R.ascend)}m · 신호등 ${(R.signals || []).length}곳</span></div>
      <div class="stat"><b>${fmtDur(plan.moveSec)}</b><span>이동 시간${plan.staySec ? ' · 체류 ' + fmtDur(plan.staySec) : ''}</span></div>
      <div class="stat"><b>${fmtTime(depart)}</b><span>${fmtDay(depart)} 출발</span></div>
      <div class="stat"><b>${fmtTime(plan.endMs)}</b><span>${sameDay ? '' : fmtDay(plan.endMs) + ' '}${plan.staySec && R.pts[R.pts.length - 1].stay ? '일정 종료' : '도착'}</span></div>`;
    renderWeather();
  }

  // ---------- 날씨 ----------
  const wxKey = (lat, lng) => `${Math.round(lat / 0.03)}_${Math.round(lng / 0.03)}`;

  async function loadWeather(my) {
    W = null;
    renderWeather();
    try {
      // 경로를 따라 약 3km마다(최대 25곳) 예보 지점을 잡는다
      const locs = new Map();
      const stepM = Math.max(3000, R.total / 25);
      let next = 0;
      R.coords.forEach((c, i) => {
        if (R.cum[i] >= next || i === R.coords.length - 1 || R.wpIdx.includes(i)) {
          locs.set(wxKey(c[1], c[0]), { lat: c[1], lng: c[0] });
          if (R.cum[i] >= next) next = R.cum[i] + stepM;
        }
      });
      const list = [...locs.values()];
      const url = 'https://api.open-meteo.com/v1/forecast'
        + `?latitude=${list.map((l) => l.lat.toFixed(3)).join(',')}&longitude=${list.map((l) => l.lng.toFixed(3)).join(',')}`
        + '&hourly=temperature_2m,apparent_temperature,precipitation_probability,precipitation,weather_code,wind_speed_10m'
        + '&wind_speed_unit=ms&timeformat=unixtime&timezone=auto&forecast_days=10';
      const r = await fetch(url);
      if (!r.ok) throw new Error('날씨 서버 오류');
      let j = await r.json();
      if (!Array.isArray(j)) j = [j];
      if (my !== routeSeq) return;
      W = { locs: list.map((l, i) => ({ ...l, h: j[i].hourly })) };
    } catch (e) {
      if (my !== routeSeq) return;
      W = { error: true };
    }
    renderWeather();
  }

  function wxAt(lat, lng, tMs) {
    if (!W || !W.locs) return null;
    let best = null, bd = Infinity;
    W.locs.forEach((l) => {
      const d = (l.lat - lat) ** 2 + ((l.lng - lng) * Math.cos(lat * Math.PI / 180)) ** 2;
      if (d < bd) { bd = d; best = l; }
    });
    const h = best.h;
    const i = Math.floor((tMs / 1000 - h.time[0]) / 3600);
    if (i < 0 || i >= h.time.length || h.temperature_2m[i] == null) return null;
    const code = h.weather_code[i];
    const prob = h.precipitation_probability[i];
    const mm = h.precipitation[i] || 0;
    const snow = (code >= 71 && code <= 77) || code === 85 || code === 86;
    return {
      temp: h.temperature_2m[i], feels: h.apparent_temperature[i], prob: prob == null ? null : prob, mm,
      wind: h.wind_speed_10m[i], code, snow,
      level: (prob >= 50 || mm >= 0.3) ? 'wet' : (prob >= 30 || mm > 0) ? 'maybe' : 'dry',
    };
  }
  function wxIcon(code) {
    if (code === 0) return '☀️';
    if (code <= 2) return '🌤️';
    if (code === 3) return '☁️';
    if (code <= 48) return '🌫️';
    if (code <= 57) return '🌦️';
    if (code <= 67) return '🌧️';
    if (code <= 77) return '🌨️';
    if (code <= 82) return '🌧️';
    if (code <= 86) return '🌨️';
    return '⛈️';
  }

  function tripWeather(departMs) {
    const plan = buildRows(departMs);
    let maxProb = 0, mm = 0, known = 0, minFeels = Infinity;
    plan.rows.forEach((row) => {
      row.wx = wxAt(row.lat, row.lng, row.t);
      if (row.wx) {
        known++;
        maxProb = Math.max(maxProb, row.wx.prob || 0);
        mm = Math.max(mm, row.wx.mm);
        minFeels = Math.min(minFeels, row.wx.feels);
      }
    });
    const wet = plan.rows.filter((r) => r.wx && r.wx.level === 'wet');
    const level = !known ? 'none' : wet.length ? 'wet' : maxProb >= 30 ? 'maybe' : 'dry';
    return { plan, maxProb, mm, known, wet, level, minFeels };
  }

  function renderWeather() {
    if (!R) return;
    $('sec-weather').hidden = false;
    const depart = new Date(state.depart).getTime();
    const trip = tripWeather(depart);
    const banner = $('rain-banner');
    const cmp = $('depart-compare');
    cmp.innerHTML = '';
    if (!W) { banner.className = 'none'; banner.textContent = '날씨를 불러오는 중…'; }
    else if (W.error) { banner.className = 'none'; banner.textContent = '날씨 정보를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.'; }
    else if (!trip.known) { banner.className = 'none'; banner.textContent = '이 날짜는 예보 범위(오늘부터 10일) 밖입니다.'; }
    else if (trip.wet.length) {
      banner.className = 'wet';
      const items = trip.wet.slice(0, 5).map((r) => `<li><b>${fmtTime(r.t)}</b> ${esc(r.label)} — ${r.wx.snow ? '눈' : '비'} ${r.wx.prob != null ? r.wx.prob + '%' : ''}${r.wx.mm ? ', ' + r.wx.mm.toFixed(1) + 'mm' : ''}</li>`).join('');
      banner.innerHTML = `<b>일정 중 비나 눈이 예상됩니다.</b><ul>${items}</ul>${trip.wet.length > 5 ? `<div>외 ${trip.wet.length - 5}건</div>` : ''}`;
    } else {
      banner.className = '';
      const cold = trip.minFeels <= 0 ? ` 체감온도가 ${Math.round(trip.minFeels)}°C까지 내려갑니다.` : '';
      banner.innerHTML = `<b>일정 중 비 예보가 없습니다.</b> 최대 강수확률 ${trip.maxProb}%.${cold}`;
    }

    // 출발 시각 비교
    if (W && W.locs) {
      const opts = [];
      for (let d = -2; d <= 5; d++) {
        const t = depart + d * 3600e3;
        if (d !== 0 && t < Date.now() - 10 * 60000) continue;
        const tw = d === 0 ? trip : tripWeather(t);
        if (tw.known) opts.push({ t, tw, cur: d === 0 });
      }
      if (opts.length > 1) {
        cmp.innerHTML = '<div class="cap">출발 시각을 바꾸면 (일정 전체의 최대 강수확률)</div>';
        const chips = document.createElement('div');
        chips.className = 'chips';
        opts.forEach((o) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = `chip ${o.tw.level}${o.cur ? ' cur' : ''}`;
          b.innerHTML = `<b>${fmtTime(o.t)}</b>${o.tw.maxProb}%`;
          b.title = `${fmtTime(o.t)} 출발 → ${fmtTime(o.tw.plan.endMs)} 종료`;
          b.onclick = () => { state.depart = toLocalInput(new Date(o.t)); $('depart').value = state.depart; save(); renderSchedule(); };
          chips.appendChild(b);
        });
        cmp.appendChild(chips);
      }
    }

    // 시간표
    const ol = $('timeline');
    ol.innerHTML = '';
    let lastDay = new Date(depart).toDateString();
    trip.plan.rows.forEach((r) => {
      const li = document.createElement('li');
      const day = new Date(r.t).toDateString();
      const dayNote = day !== lastDay ? ` <small style="display:inline;color:var(--muted)">${fmtDay(r.t)}</small>` : '';
      lastDay = day;
      li.className = `${r.kind === 'stay' ? 'stay' : ''} ${r.kind !== 'move' && r.kind !== 'stay' ? 'key' : ''} ${r.wx ? r.wx.level : ''}`;
      const sub = r.kind === 'move' ? `출발 후 ${fmtKm(r.km)} 지점` : (r.sub || '');
      let wx = '<span style="color:var(--muted)">예보 없음</span>';
      if (r.wx) {
        const rain = r.wx.prob != null ? `${r.wx.snow ? '눈' : '비'} ${r.wx.prob}%` : '';
        wx = `${wxIcon(r.wx.code)} ${Math.round(r.wx.temp)}°C<small>${rain}${r.wx.mm ? ' · ' + r.wx.mm.toFixed(1) + 'mm' : ''} · 바람 ${Math.round(r.wx.wind)}m/s</small>`;
      }
      li.innerHTML = `<div class="t">${fmtTime(r.t)}${dayNote}</div><div class="what">${esc(r.label)}<small>${esc(sub)}</small></div><div class="wx">${wx}</div>`;
      li.style.cursor = 'pointer';
      li.onclick = () => map.setView([r.lat, r.lng], Math.max(map.getZoom(), 15));
      ol.appendChild(li);
    });
  }

  // ---------- 폭·장애물 확인 ----------
  const OVERPASS_MIRRORS = [
    null, // 모듈 기본값(overpass-api.de, 실패 시 kumi)
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
  ];
  const widthCache = new Map();

  async function runHazards(my, round) {
    hazardLayer.clearLayers();
    if (typeof checkHazards !== 'function') return;
    $('sec-hazards').hidden = false;
    const tw = state.width / 100;

    // 1단계(즉시): 경로 서버가 함께 준 장애물 정보
    const instant = checkHazards._classify(R.nodeEls, R.coords, tw);
    if (avoidBlocks(instant, round)) return;
    R.hazards = instant;
    R.widthNote = '길 폭 정보를 추가로 확인하는 중…';
    renderHazards();

    // 2단계(뒤에서): 길 폭과 장애물 폭은 지도 정보 서버에 묻는다. 여러 서버 중 먼저 온 답을 쓴다.
    const key = tw + '|' + R.coords.length + '|' + R.coords[0].join(',') + '|' + R.coords[R.coords.length - 1].join(',') + '|' + Math.round(R.total);
    let extra = widthCache.get(key);
    if (!extra) {
      // 과부하 때는 서버들이 곧바로 거절하기도 해서, 실패하면 잠시 뒤 한 번 더 묻는다
      for (let attempt = 0; attempt < 2 && !extra; attempt++) {
        if (attempt) await new Promise((res) => setTimeout(res, 6000));
        if (my !== routeSeq) return;
        const stop = new AbortController();
        try {
          extra = await Promise.any(OVERPASS_MIRRORS.map((endpoint) => {
            const opts = { signal: stop.signal };
            if (endpoint) opts.endpoint = endpoint;
            return checkHazards(R.coords, tw, opts);
          }));
          widthCache.set(key, extra);
        } catch (e) { extra = null; }
        stop.abort();
        if (my !== routeSeq) return;
      }
    }
    if (!extra) {
      R.widthNote = '길 폭 정보는 지도 정보 서버가 응답하지 않아 확인하지 못했습니다.';
      renderHazards(true);
      return;
    }
    // 같은 자리의 장애물은 폭 정보가 있는 서버 쪽 결과로 바꾼다
    const merged = extra.concat(instant.filter((h) => !extra.some((x) => x.osmType === 'node' && haversine([x.lng, x.lat], [h.lng, h.lat]) < 3)));
    if (avoidBlocks(merged, round)) return;
    R.hazards = merged;
    R.widthNote = '';
    renderHazards();
  }

  // 통과가 어려운 곳이 새로 나오면 피해서 다시 계산한다(최대 3번)
  function avoidBlocks(list, round) {
    const fresh = list.filter((h) => h.level === 'block' && !autoNogos.some((a) => haversine([a.lng, a.lat], [h.lng, h.lat]) < 5));
    if (!fresh.length || round >= 3 || autoDisabled) return false;
    fresh.forEach((h) => {
      const item = { lat: h.lat, lng: h.lng, title: h.title };
      if (h.lengthM > 8 && h.routeIndex != null) {
        // 경로가 그 길을 따라가는 구간(양 끝 교차점은 빼고)을 선으로 잡는다
        const mid = R.cum[h.routeIndex], half = h.lengthM / 2 - 2;
        const line = R.coords.filter((c, i) => R.cum[i] >= mid - half && R.cum[i] <= mid + half);
        if (line.length >= 2) item.line = line;
      }
      autoNogos.push(item);
    });
    computeRoute(round + 1);
    return true;
  }

  function renderHazards(retry) {
    hazardLayer.clearLayers();
    const ul = $('hazards');
    ul.innerHTML = '';
    const list = (R && R.hazards) || [];
    const order = { block: 0, warn: 1, info: 2 };
    const words = { block: '통과 어려움', warn: '확인 필요', info: '참고' };
    const parts = [];
    if (autoNogos.length) parts.push(`트레일러 폭(${state.width}cm)보다 좁은 곳 ${autoNogos.length}곳을 자동으로 피해 갔습니다.`);
    if (autoDisabled) parts.push('좁은 곳을 피하는 길을 찾지 못해 원래 경로를 유지했습니다.');
    const left = list.filter((h) => h.level === 'block').length;
    if (left && !(R.widthNote || '').endsWith('…')) parts.push(`피하지 못한 통과 어려운 곳이 ${left}곳 남아 있으니 아래 목록을 확인하세요.`);
    parts.push(list.length ? `경로 위에서 확인할 곳 ${list.length}곳을 찾았습니다.` : (R.widthNote ? '경로 위에 기록된 장애물이 없습니다.' : '지도에 기록된 좁은 길이나 장애물이 없습니다.'));
    if (R.widthNote) parts.push(R.widthNote);
    $('hazard-status').textContent = parts.join(' ') + ' ';
    if (retry) {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = '다시 확인';
      b.onclick = () => runHazards(routeSeq, 0);
      $('hazard-status').appendChild(b);
    }
    list.slice().sort((a, b) => order[a.level] - order[b.level] || (a.routeIndex || 0) - (b.routeIndex || 0)).forEach((h) => {
      L.marker([h.lat, h.lng], {
        icon: L.divIcon({ className: '', html: `<div class="mk ${h.level}">!</div>`, iconSize: [22, 22], iconAnchor: [11, 11] }),
      }).bindTooltip(`${esc(h.title)} — ${esc(h.detail || '')}`).addTo(hazardLayer);
      const li = document.createElement('li');
      const km = h.routeIndex != null && R.cum[h.routeIndex] != null ? ` · 출발 후 ${fmtKm(R.cum[h.routeIndex])}` : '';
      li.innerHTML = `<span><span class="lv ${h.level}">${words[h.level]}</span>${esc(h.title)}<small>${esc(h.detail || '')}${km}</small></span>
        <span class="acts"><button type="button" class="go">지도</button><a target="_blank" rel="noopener" href="https://map.kakao.com/link/roadview/${h.lat.toFixed(6)},${h.lng.toFixed(6)}">로드뷰</a><button type="button" class="avoid">피하기</button></span>`;
      li.querySelector('.go').onclick = () => map.setView([h.lat, h.lng], 18);
      li.querySelector('.avoid').onclick = () => {
        state.blocked.push({ lat: h.lat, lng: h.lng, note: h.title });
        save(); renderBlocked(); userChangedRoute();
      };
      ul.appendChild(li);
    });
  }

  // ---------- GPX ----------
  function exportGpx() {
    if (!R) return;
    const wpts = R.pts.map((p) => `  <wpt lat="${p.lat.toFixed(6)}" lon="${p.lng.toFixed(6)}"><name>${esc(p.name)}</name></wpt>`).join('\n');
    const trk = R.coords.map((c) => `      <trkpt lat="${c[1].toFixed(6)}" lon="${c[0].toFixed(6)}">${c[2] != null ? `<ele>${c[2]}</ele>` : ''}</trkpt>`).join('\n');
    const gpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="trailer-route" xmlns="http://www.topografix.com/GPX/1/1">
${wpts}
  <trk><name>트레일러 경로</name><trkseg>
${trk}
  </trkseg></trk>
</gpx>`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([gpx], { type: 'application/gpx+xml' }));
    a.download = 'trailer-route.gpx';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  // ---------- 입력 연결 ----------
  $('depart').value = state.depart;
  $('speed').value = state.speed;
  $('width').value = state.width;
  $('caution').value = String(state.caution);
  $('signal').value = String(state.signal);
  $('bike-first').value = String(state.bikeFirst);
  $('depart').addEventListener('change', () => { if ($('depart').value) { state.depart = $('depart').value; save(); renderSchedule(); } });
  $('speed').addEventListener('change', () => { state.speed = Math.min(30, Math.max(5, Number($('speed').value) || 12)); $('speed').value = state.speed; save(); renderSchedule(); });
  $('width').addEventListener('change', () => { state.width = Math.min(150, Math.max(40, Number($('width').value) || 80)); $('width').value = state.width; save(); userChangedRoute(); });
  $('caution').addEventListener('change', () => { state.caution = Number($('caution').value); save(); userChangedRoute(); });
  $('signal').addEventListener('change', () => { state.signal = Number($('signal').value); save(); userChangedRoute(); });
  $('bike-first').addEventListener('change', () => { state.bikeFirst = Number($('bike-first').value); save(); userChangedRoute(); });
  $('add-via').onclick = () => { state.points.splice(state.points.length - 1, 0, newPoint()); save(); renderPoints(); };
  $('round-trip').onclick = () => {
    const first = state.points[0], last = state.points[state.points.length - 1];
    if (first.lat == null || last.lat == null) { setStatus('출발지와 도착지를 먼저 정해 주세요.', true); return; }
    if (!last.stay) last.stay = 60;
    const back = newPoint();
    Object.assign(back, { name: first.name, lat: first.lat, lng: first.lng });
    state.points.push(back);
    save(); renderPoints(); renderMarkers(); userChangedRoute();
  };
  $('reset').onclick = () => {
    state.points = [newPoint(), newPoint()];
    save(); renderPoints(); renderMarkers(); userChangedRoute();
  };
  $('gpx').onclick = exportGpx;

  renderPoints(); renderMarkers(); renderBlocked();
  const act = activePoints();
  if (act.length) map.fitBounds(L.latLngBounds(act.map((p) => [p.lat, p.lng])).pad(0.3), { maxZoom: 14 });
  computeRoute(0);
})();
