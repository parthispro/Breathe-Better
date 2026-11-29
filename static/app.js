(() => {
  'use strict';

  const CFG = {
    debounceMs:  300,
    maxRecent:   5,
    maxPinned:   4,
    KEY_RECENT:  'bb_recent_cities',
    KEY_LAST:    'bb_last_result',
    KEY_PROFILE: 'bb_age_profile',
    KEY_PINNED:  'bb_pinned_cities',
    OLD_RECENT:  'bs_recent_cities',
    OLD_LAST:    'bs_last_result',
  };

  const COMPARE_PRESETS = [
    { name: 'Delhi, India',  lat: 28.652,  lon: 77.2315 },
    { name: 'Jaipur, India', lat: 26.9124, lon: 75.7873 },
    { name: 'Mumbai, India', lat: 19.076,  lon: 72.8777 },
  ];

  const SENSITIVE_PROFILES = new Set(['kids_0_4', 'kids_5_12', 'seniors', 'asthmatic']);

  const PROFILE_TO_GUIDANCE_KEY = {
    overall:   'overall',
    kids_0_4:  'infants_toddlers',
    kids_5_12: 'kids_school',
    teens:     'teens',
    seniors:   'seniors',
    asthmatic: 'asthmatic',
  };

  const PROFILE_LABELS = {
    overall:   'Overall Population',
    kids_0_4:  'Infants & Toddlers (0–4 yrs)',
    kids_5_12: 'School-Age Kids (5–12 yrs)',
    teens:     'Teens & Sports (13–17 yrs)',
    seniors:   'Seniors (60+ yrs)',
    asthmatic: 'Asthmatic & Respiratory',
  };

  const POLLUTANT_META = {
    pm2_5: { label: 'PM2.5', unit: 'µg/m³', desc: 'Fine particulate matter'  },
    pm10:  { label: 'PM10',  unit: 'µg/m³', desc: 'Coarse particulate matter' },
    no2:   { label: 'NO₂',   unit: 'µg/m³', desc: 'Nitrogen dioxide'          },
    o3:    { label: 'O₃',    unit: 'µg/m³', desc: 'Ground-level ozone'        },
    co:    { label: 'CO',    unit: 'mg/m³', desc: 'Carbon monoxide'           },
    so2:   { label: 'SO₂',   unit: 'µg/m³', desc: 'Sulphur dioxide'           },
  };

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const SVG_PATHS = {
    plus:   'M10 4v12M4 10h12',
    remove: 'M5 5l10 10M15 5L5 15',
  };

  /** Validate shape and coordinates of a stored location entry. */
  function isValidLocation(loc) {
    return Boolean(
      loc &&
      typeof loc === 'object' &&
      typeof loc.name === 'string' &&
      loc.name.trim() &&
      Number.isFinite(Number(loc.lat)) &&
      Number.isFinite(Number(loc.lon))
    );
  }

  /** Compare two locations within ~1.1 km coordinate tolerance. */
  function sameCoord(a, b) {
    if (!a || !b) return false;
    const latA = Number(a.lat);
    const lonA = Number(a.lon);
    const latB = Number(b.lat);
    const lonB = Number(b.lon);
    if (![latA, lonA, latB, lonB].every(Number.isFinite)) return false;
    return Math.abs(latA - latB) < 0.01 && Math.abs(lonA - lonB) < 0.01;
  }

  /** Map a numeric pollutant sub-index to its badge CSS class. */
  function getSubIndexCategoryClass(si) {
    if (si == null) return '';
    if (si <= 50)  return 'si-good';
    if (si <= 100) return 'si-satisfactory';
    if (si <= 200) return 'si-moderate';
    if (si <= 300) return 'si-poor';
    if (si <= 400) return 'si-very-poor';
    return 'si-severe';
  }

  /** Format pollutant concentrations with pollutant-specific precision. */
  function formatPollutantValue(key, val) {
    if (val == null || !Number.isFinite(Number(val))) return '—';
    const num = Number(val);
    return key === 'co' ? num.toFixed(2) : num.toFixed(1);
  }

  /** Compute alert banner visibility, severity style, and message copy. */
  function getAlertState(aqiVal, profile) {
    if (aqiVal == null) return { visible: false, isAmber: false, title: '', desc: '' };
    if (aqiVal > 400) {
      return {
        visible: true,
        isAmber: false,
        title:   'Emergency Alert: Severe Air Quality',
        desc:    'Extreme pollution levels. Avoid all outdoor activities and remain indoors with filtration.',
      };
    }
    if (aqiVal > 300) {
      return {
        visible: true,
        isAmber: false,
        title:   'Health Warning: Very Poor Air Quality',
        desc:    'Hazardous pollution conditions. Avoid prolonged outdoor exertion; stay indoors where possible.',
      };
    }
    if (aqiVal > 200) {
      return {
        visible: true,
        isAmber: false,
        title:   'Health Alert: Poor Air Quality',
        desc:    'Unhealthy air. Reduce outdoor exposure; sensitive groups should remain indoors.',
      };
    }
    if (aqiVal >= 101 && SENSITIVE_PROFILES.has(profile)) {
      const label = PROFILE_LABELS[profile] || 'Sensitive group';
      return {
        visible: true,
        isAmber: true,
        title:   `Sensitive Group Advisory: Moderate AQI (${aqiVal})`,
        desc:    `${label}: Limit prolonged outdoor exertion and shift intense activity indoors.`,
      };
    }
    return { visible: false, isAmber: false, title: '', desc: '' };
  }

  /** Build default deduplicated comparison targets anchored on active search. */
  function computeDefaultCompareList(currentData) {
    const list = [];
    if (currentData && Number.isFinite(Number(currentData.lat)) && Number.isFinite(Number(currentData.lon))) {
      list.push({ name: currentData.city || 'Current', lat: currentData.lat, lon: currentData.lon });
    }
    for (const preset of COMPARE_PRESETS) {
      if (list.length >= 3) break;
      if (!list.some(c => sameCoord(c, preset))) {
        list.push(preset);
      }
    }
    return list.slice(0, CFG.maxPinned);
  }

  /** Compute SVG chart geometry and axis bounds from hourly PM2.5 series. */
  function computeChartModel(hourly) {
    const times  = hourly?.time  || [];
    const values = hourly?.pm2_5 || [];
    const pairs  = times.map((t, i) => [t, values[i]]).filter(([, v]) => v != null);
    if (pairs.length < 2) return null;

    const vals = pairs.map(([, v]) => v);
    const minV = Math.max(0, Math.floor(Math.min(...vals)));
    const maxV = Math.max(minV + 10, Math.ceil(Math.max(...vals)));
    const midV = Math.round((maxV + minV) / 2);

    const X_START = 68;
    const X_END   = 490;
    const Y_TOP   = 20;
    const Y_BOT   = 140;

    const toX = i => X_START + (i / (pairs.length - 1)) * (X_END - X_START);
    const toY = v => Y_BOT - ((v - minV) / (maxV - minV)) * (Y_BOT - Y_TOP);

    const ptStr = pairs.map(([, v], i) => `${toX(i).toFixed(1)},${toY(v).toFixed(1)}`).join(' ');
    const areaPath =
      `M${X_START.toFixed(1)},${Y_BOT} ` +
      ptStr.split(' ').map(p => `L${p}`).join(' ') +
      ` L${X_END.toFixed(1)},${Y_BOT} Z`;

    return {
      minV,
      midV,
      maxV,
      ptStr,
      areaPath,
      startTime: pairs[0][0],
      midTime:   pairs[Math.floor(pairs.length / 2)][0],
      endTime:   pairs[pairs.length - 1][0],
    };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      CFG,
      COMPARE_PRESETS,
      PROFILE_TO_GUIDANCE_KEY,
      SENSITIVE_PROFILES,
      isValidLocation,
      sameCoord,
      getSubIndexCategoryClass,
      formatPollutantValue,
      getAlertState,
      computeDefaultCompareList,
      computeChartModel,
    };
  }

  if (typeof document === 'undefined') return;

  const $ = id => document.getElementById(id);

  const DOM = {
    input:              $('city-input'),
    searchBtn:          $('search-btn'),
    suggestions:        $('suggestions-list'),
    liveRegion:         $('live-region'),
    errorPanel:         $('error-panel'),
    errorMsg:           $('error-msg'),
    btnRetry:           $('btn-retry'),
    skeleton:           $('skeleton'),
    results:            $('results'),
    emptyState:         $('empty-state'),
    btnOpenCompare:     $('btn-open-compare'),
    recentCities:       $('recent-cities'),
    recentList:         $('recent-list'),
    tabOverview:        $('tab-overview'),
    tabCompare:         $('tab-compare'),
    overviewPanel:      $('overview-panel'),
    comparePanel:       $('compare-panel'),
    alertBanner:        $('aqi-alert-banner'),
    alertTitle:         $('alert-title'),
    alertDesc:          $('alert-desc'),
    cityName:           $('aqi-heading'),
    aqiTime:            $('aqi-time'),
    cacheBadge:         $('cache-badge'),
    btnPinCity:         $('btn-pin-city'),
    aqiGauge:           $('aqi-gauge'),
    aqiNumber:          $('aqi-number'),
    aqiLabel:           $('aqi-label'),
    dominant:           $('dominant-pollutant'),
    pollutantsGrid:     $('pollutants-grid'),
    ventSection:        $('ventilation-section'),
    ventTier:           $('vent-tier'),
    ventVc:             $('vent-vc'),
    ventWind:           $('vent-wind'),
    ventPbl:            $('vent-pbl'),
    compSection:        $('comparator-section'),
    compCpcbScore:      $('comp-cpcb-score'),
    compCpcbCat:        $('comp-cpcb-cat'),
    compCpcbScale:      $('comp-cpcb-scale'),
    compCpcbDot:        $('comp-cpcb-dot'),
    compUsScore:        $('comp-us-score'),
    compUsCat:          $('comp-us-cat'),
    compUsScale:        $('comp-us-scale'),
    compUsDot:          $('comp-us-dot'),
    compEuScore:        $('comp-eu-score'),
    compEuCat:          $('comp-eu-cat'),
    compEuScale:        $('comp-eu-scale'),
    compEuDot:          $('comp-eu-dot'),
    compNote:           $('comp-note'),
    profileBar:         $('profile-bar'),
    profilePills:       Array.from(document.querySelectorAll('.profile-pill')),
    recHeadline:        $('rec-headline'),
    recDetail:          $('rec-detail'),
    recPrecautions:     $('rec-precautions'),
    kidsTiers:          $('kids-tiers'),
    chartSection:       $('chart-section'),
    chartLine:          $('chart-line'),
    chartArea:          $('chart-area'),
    yScaleTop:          $('y-scale-top'),
    yScaleMid:          $('y-scale-mid'),
    yScaleBot:          $('y-scale-bot'),
    labelStart:         $('chart-label-start'),
    labelMid:           $('chart-label-mid'),
    labelEnd:           $('chart-label-end'),
    btnPresetCompare:   $('btn-preset-compare'),
    btnClearPins:       $('btn-clear-pins'),
    compareInput:       $('compare-city-input'),
    compareAddBtn:      $('compare-add-btn'),
    compareSuggestions: $('compare-suggestions'),
    compareSubtitle:    $('compare-subtitle'),
    sharedGridNotice:   $('shared-grid-warning'),
    compareStatus:      $('compare-status'),
    compareTbody:       $('compare-tbody'),
  };

  let _aqAbort      = null;
  let _compareAbort = null;
  const _suggestAbort = { main: null, compare: null };
  let _lastLocation = null;
  let _lastData     = null;
  let _compareDirty = true;

  function el(tag, opts = {}, children = []) {
    const node = document.createElement(tag);
    if (opts.className) node.className = opts.className;
    if (opts.text != null) node.textContent = String(opts.text);
    if (opts.type) node.type = opts.type;
    if (opts.id) node.id = opts.id;
    if (opts.attrs) {
      Object.entries(opts.attrs).forEach(([k, v]) => node.setAttribute(k, String(v)));
    }
    children.forEach(child => {
      if (child) node.appendChild(child);
    });
    return node;
  }

  function createSvgIcon(kind) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('viewBox', '0 0 20 20');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');

    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', SVG_PATHS[kind] || SVG_PATHS.plus);
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '2.2');
    path.setAttribute('stroke-linecap', 'round');
    svg.appendChild(path);
    return svg;
  }

  function debounce(fn, ms) {
    let timer;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), ms);
    };
  }

  function announce(msg) {
    DOM.liveRegion.textContent = '';
    setTimeout(() => { DOM.liveRegion.textContent = msg; }, 60);
  }

  async function fetchJson(url, signal) {
    const res = await fetch(url, signal ? { signal } : undefined);
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `Server error (${res.status})`);
    }
    return res.json();
  }

  const Store = {
    getRecent() {
      try {
        const saved = localStorage.getItem(CFG.KEY_RECENT) || localStorage.getItem(CFG.OLD_RECENT);
        const parsed = JSON.parse(saved || '[]');
        return Array.isArray(parsed) ? parsed.filter(isValidLocation).slice(0, CFG.maxRecent) : [];
      } catch {
        return [];
      }
    },
    addRecent(loc) {
      if (!isValidLocation(loc)) return;
      const list = this.getRecent()
        .filter(r => !(r.name === loc.name && r.lat === loc.lat));
      list.unshift(loc);
      try {
        localStorage.setItem(CFG.KEY_RECENT, JSON.stringify(list.slice(0, CFG.maxRecent)));
      } catch { /* storage quota full */ }
    },
    getLast() {
      try {
        const saved = localStorage.getItem(CFG.KEY_LAST) || localStorage.getItem(CFG.OLD_LAST);
        return JSON.parse(saved || 'null');
      } catch {
        return null;
      }
    },
    setLast(data) {
      try {
        localStorage.setItem(CFG.KEY_LAST, JSON.stringify(data));
      } catch { /* ignore */ }
    },
    getProfile() {
      try {
        const p = localStorage.getItem(CFG.KEY_PROFILE) || 'overall';
        return PROFILE_TO_GUIDANCE_KEY[p] ? p : 'overall';
      } catch {
        return 'overall';
      }
    },
    setProfile(profile) {
      try {
        localStorage.setItem(CFG.KEY_PROFILE, profile);
      } catch { /* ignore */ }
    },
    hasCustomCompare() {
      try {
        return localStorage.getItem(CFG.KEY_PINNED) !== null;
      } catch {
        return false;
      }
    },
    getPinned() {
      try {
        const raw = JSON.parse(localStorage.getItem(CFG.KEY_PINNED) || '[]');
        return Array.isArray(raw) ? raw.filter(isValidLocation).slice(0, CFG.maxPinned) : [];
      } catch {
        return [];
      }
    },
    savePinned(list) {
      try {
        const clean = list.filter(isValidLocation).slice(0, CFG.maxPinned);
        localStorage.setItem(CFG.KEY_PINNED, JSON.stringify(clean));
      } catch { /* ignore */ }
    },
    getActiveCompare(currentData) {
      return this.hasCustomCompare() ? this.getPinned() : computeDefaultCompareList(currentData);
    },
    addCompareCity(loc, currentData) {
      const list = [...this.getActiveCompare(currentData)];
      if (list.some(c => sameCoord(c, loc))) {
        return { ok: true, already: true, list };
      }
      if (list.length >= CFG.maxPinned) {
        return { ok: false, reason: 'max', list };
      }
      list.push(loc);
      this.savePinned(list);
      return { ok: true, already: false, list };
    },
    removeCompareCity(lat, lon, currentData) {
      const list = this.getActiveCompare(currentData).filter(c => !sameCoord(c, { lat, lon }));
      this.savePinned(list);
      return list;
    },
    setPresetsCompare() {
      this.savePinned(COMPARE_PRESETS);
    },
    clearPinned() {
      this.savePinned([]);
    },
  };

  function isInCompare(lat, lon) {
    return Store.getActiveCompare(_lastData).some(c => sameCoord(c, { lat, lon }));
  }

  function updateCompareTabLabel() {
    const count = Store.getActiveCompare(_lastData).length;
    DOM.tabCompare.textContent = count > 0 ? `Compare Cities (${count})` : 'Compare Cities';
  }

  function setActiveView(view) {
    DOM.skeleton.hidden   = view !== 'skeleton';
    DOM.results.hidden    = view !== 'results';
    DOM.errorPanel.hidden = view !== 'error';
    DOM.emptyState.hidden = view !== 'empty';
    if (view !== 'results') DOM.alertBanner.hidden = true;
  }

  function showSkeleton() { setActiveView('skeleton'); }
  function showResults()  { setActiveView('results'); }

  function showError(msg) {
    setActiveView('error');
    DOM.errorMsg.textContent = msg;
    announce(`Error: ${msg}`);
  }

  function showEmpty() {
    setActiveView('empty');
    renderRecentCities();
  }

  function closeSuggestions(listEl = DOM.suggestions, inputEl = DOM.input) {
    listEl.hidden = true;
    listEl.replaceChildren();
    inputEl.setAttribute('aria-expanded', 'false');
  }

  function applyCompareToggle(loc) {
    const inList = isInCompare(loc.latitude, loc.longitude);
    const cityObj = { name: loc.label, lat: loc.latitude, lon: loc.longitude };

    if (inList) {
      Store.removeCompareCity(loc.latitude, loc.longitude, _lastData);
      _compareDirty = true;
      announce(`Removed ${loc.label} from comparison.`);
    } else {
      const res = Store.addCompareCity(cityObj, _lastData);
      if (!res.ok && res.reason === 'max') {
        const msg = `Comparison limit is ${CFG.maxPinned} cities. Remove a city first to add ${loc.label}.`;
        announce(msg);
        if (!DOM.comparePanel.hidden) {
          DOM.compareStatus.hidden      = false;
          DOM.compareStatus.textContent = msg;
        }
        return false;
      }
      _compareDirty = true;
      announce(`Added ${loc.label} to comparison.`);
    }

    updateCompareTabLabel();
    if (_lastData) updatePinButton(_lastData);
    if (!DOM.comparePanel.hidden) loadCompare();
    return true;
  }

  async function fetchSuggestions(query, listEl, inputEl, mode) {
    if (query.length < 2) {
      closeSuggestions(listEl, inputEl);
      return;
    }
    if (_suggestAbort[mode]) _suggestAbort[mode].abort();
    _suggestAbort[mode] = new AbortController();

    try {
      const list = await fetchJson(
        `/api/geocode?q=${encodeURIComponent(query)}`,
        _suggestAbort[mode].signal,
      );
      if (!Array.isArray(list) || !list.length) {
        closeSuggestions(listEl, inputEl);
        return;
      }
      renderSuggestions(list, listEl, inputEl, mode);
    } catch (err) {
      if (err.name !== 'AbortError') closeSuggestions(listEl, inputEl);
    }
  }

  function handleSuggestionKeydown(e, ctx) {
    const { li, pickBtn, cmpBtn, currentBtn, listEl, inputEl } = ctx;
    if (e.key === 'Escape') {
      closeSuggestions(listEl, inputEl);
      inputEl.focus();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      li.nextElementSibling?.querySelector('.suggestion-pick-btn')?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = li.previousElementSibling;
      if (prev) prev.querySelector('.suggestion-pick-btn')?.focus();
      else inputEl.focus();
    } else if (e.key === 'ArrowRight' && currentBtn === pickBtn) {
      e.preventDefault();
      cmpBtn.focus();
    } else if (e.key === 'ArrowLeft' && currentBtn === cmpBtn) {
      e.preventDefault();
      pickBtn.focus();
    }
  }

  function syncSuggestionCompareBtn(cmpBtn, loc, label) {
    const added = isInCompare(loc.latitude, loc.longitude);
    const actionText = added ? `Remove ${label} from comparison` : `Add ${label} to comparison`;
    cmpBtn.classList.toggle('in-compare', added);
    cmpBtn.replaceChildren(createSvgIcon(added ? 'remove' : 'plus'));
    cmpBtn.setAttribute('aria-label', actionText);
    cmpBtn.setAttribute('title', actionText);
  }

  function createSuggestionItem(loc, index, listEl, inputEl, mode) {
    const label = [loc.name, loc.admin1, loc.country].filter(Boolean).join(', ');
    const pickBtn = el('button', {
      type:      'button',
      id:        `${mode}-sug-${index}`,
      className: 'suggestion-pick-btn',
      text:      label,
      attrs:     { role: 'option' },
    });
    const cmpBtn = el('button', {
      type:      'button',
      className: 'suggestion-compare-btn',
    });
    const li = el('li', { className: 'suggestion-item', attrs: { role: 'none' } }, [pickBtn, cmpBtn]);

    syncSuggestionCompareBtn(cmpBtn, loc, label);

    pickBtn.addEventListener('click', () => {
      closeSuggestions(listEl, inputEl);
      if (mode === 'compare') {
        inputEl.value = '';
        if (!isInCompare(loc.latitude, loc.longitude)) applyCompareToggle({ ...loc, label });
      } else {
        inputEl.value = label;
        loadAirQuality(loc.latitude, loc.longitude, label);
      }
    });

    cmpBtn.addEventListener('click', e => {
      e.stopPropagation();
      applyCompareToggle({ ...loc, label });
      syncSuggestionCompareBtn(cmpBtn, loc, label);
    });

    pickBtn.addEventListener('keydown', e =>
      handleSuggestionKeydown(e, { li, pickBtn, cmpBtn, currentBtn: pickBtn, listEl, inputEl }));
    cmpBtn.addEventListener('keydown', e =>
      handleSuggestionKeydown(e, { li, pickBtn, cmpBtn, currentBtn: cmpBtn, listEl, inputEl }));

    return li;
  }

  function renderSuggestions(list, listEl, inputEl, mode) {
    const items = list.map((loc, i) => createSuggestionItem(loc, i, listEl, inputEl, mode));
    listEl.replaceChildren(...items);
    listEl.hidden = false;
    inputEl.setAttribute('aria-expanded', 'true');
  }

  async function loadAirQuality(lat, lon, cityName) {
    if (_aqAbort) _aqAbort.abort();
    _aqAbort = new AbortController();
    _lastLocation = { lat, lon, cityName };

    showSkeleton();
    announce(`Loading air quality data for ${cityName}…`);

    try {
      const url =
        `/api/air-quality` +
        `?lat=${encodeURIComponent(lat)}` +
        `&lon=${encodeURIComponent(lon)}` +
        `&city=${encodeURIComponent(cityName)}`;

      const data = await fetchJson(url, _aqAbort.signal);
      Store.addRecent({ name: cityName, lat, lon });
      Store.setLast(data);
      renderResults(data);
      announce(
        `Loaded. AQI for ${cityName}: ${data.aqi?.aqi ?? 'N/A'} — ${data.aqi?.category ?? 'Unknown'}.`,
      );
    } catch (err) {
      if (err.name === 'AbortError') return;
      showError(err.message || 'Could not load air quality data. Check your connection and try again.');
    }
  }

  function renderResults(data) {
    _lastData = data;
    _compareDirty = true;
    const profile = Store.getProfile();
    syncProfileUI(profile);
    updateCompareTabLabel();
    renderAQIAlert(data.aqi, profile);
    renderAQICard(data);
    renderPollutants(data.current, data.aqi?.sub_indices || {});
    renderVentilation(data.ventilation);
    renderComparator(data.comparison);
    renderRecommendation(data, profile);
    renderKidsSection(data.age_guidance, profile);
    renderChart(data.hourly);
    switchTab('overview', false);
    showResults();
  }

  function renderAQIAlert(aqi, profile) {
    const state = getAlertState(aqi?.aqi, profile);
    DOM.alertBanner.hidden = !state.visible;
    DOM.alertBanner.classList.toggle('amber-advisory', state.isAmber);
    if (state.visible) {
      DOM.alertTitle.textContent = state.title;
      DOM.alertDesc.textContent  = state.desc;
    }
  }

  function updatePinButton(data) {
    if (!data || data.lat == null || data.lon == null) return;
    const added = isInCompare(data.lat, data.lon);
    DOM.btnPinCity.replaceChildren(
      createSvgIcon(added ? 'remove' : 'plus'),
      el('span', { text: added ? 'Remove from Compare' : 'Add to Compare' }),
    );
    DOM.btnPinCity.classList.toggle('is-pinned', added);
    DOM.btnPinCity.setAttribute('aria-pressed', added ? 'true' : 'false');
  }

  function formatTimestampBadge(timestamp) {
    if (!timestamp) return;
    try {
      const dt = new Date(timestamp);
      DOM.aqiTime.textContent = dt.toLocaleString([], {
        month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
      });
      DOM.aqiTime.setAttribute('datetime', dt.toISOString());
    } catch {
      DOM.aqiTime.textContent = timestamp;
    }
  }

  function renderAQICard(data) {
    const { city, aqi, timestamp, cached } = data;
    DOM.cityName.textContent = city || 'Unknown';
    DOM.cacheBadge.hidden    = !cached;
    updatePinButton(data);
    formatTimestampBadge(timestamp);

    if (aqi?.aqi != null) {
      DOM.aqiNumber.textContent = aqi.aqi;
      DOM.aqiLabel.textContent  = aqi.category;
      DOM.aqiGauge.style.setProperty('--aqi-color', aqi.color || '#64748b');
      DOM.aqiGauge.setAttribute('aria-label', `AQI ${aqi.aqi} – ${aqi.category}`);
    } else {
      DOM.aqiNumber.textContent = 'N/A';
      DOM.aqiLabel.textContent  = 'Unknown';
      DOM.aqiGauge.style.setProperty('--aqi-color', '#64748b');
      DOM.aqiGauge.setAttribute('aria-label', 'AQI data unavailable');
    }

    const dp = aqi?.dominant_pollutant;
    DOM.dominant.textContent = dp ? (POLLUTANT_META[dp]?.label || dp) : 'N/A';
  }

  function buildPollutantCard(key, meta, val, si) {
    const displayVal = formatPollutantValue(key, val);
    const siClass = getSubIndexCategoryClass(si);
    const siBadge = el('span', {
      className: siClass ? `pollutant-si-badge ${siClass}` : 'pollutant-si-badge',
      text:      si != null ? `Sub-Index: ${Math.round(si)}` : 'SI: —',
    });

    const topRow  = el('div', { className: 'pollutant-card-top' }, [
      el('span', { className: 'pollutant-name', text: meta.label }),
      siBadge,
    ]);
    const descEl  = el('div', { className: 'pollutant-desc', text: meta.desc });
    const valRow  = el('div', { className: 'pollutant-val-row' }, [
      el('span', { className: 'pollutant-value', text: displayVal }),
      el('span', { className: 'pollutant-unit', text: meta.unit }),
    ]);

    return el('div', {
      className: 'pollutant-card',
      attrs: {
        role:         'listitem',
        'aria-label': `${meta.label}: ${val != null ? `${displayVal} ${meta.unit}` : 'data unavailable'}`,
      },
    }, [topRow, descEl, valRow]);
  }

  function renderPollutants(current, subIndices) {
    const cards = Object.entries(POLLUTANT_META).map(([key, meta]) =>
      buildPollutantCard(key, meta, current?.[key], subIndices?.[key]),
    );
    DOM.pollutantsGrid.replaceChildren(...cards);
  }

  function renderVentilation(vent) {
    if (!vent) {
      DOM.ventSection.hidden = true;
      return;
    }
    DOM.ventSection.hidden   = false;
    DOM.ventVc.textContent   = `${vent.ventilation_coeff} m²/s`;
    DOM.ventWind.textContent = `${vent.wind_speed_ms} m/s (${vent.wind_direction_compass})`;
    DOM.ventPbl.textContent  = `${vent.boundary_layer_height_m} m`;
    DOM.ventTier.textContent = vent.dispersion_tier;

    DOM.ventTier.className = 'vent-tier-pill';
    if (vent.ventilation_coeff < 3000)      DOM.ventTier.classList.add('tier-high');
    else if (vent.ventilation_coeff < 6000) DOM.ventTier.classList.add('tier-mod');
    else                                    DOM.ventTier.classList.add('tier-good');
  }

  function renderComparator(comparison) {
    if (!comparison) {
      DOM.compSection.hidden = true;
      return;
    }
    DOM.compSection.hidden = false;

    const setSlot = (slot, scoreEl, catEl, scaleEl, dotEl) => {
      scoreEl.textContent = slot?.score != null ? slot.score : '—';
      catEl.textContent   = slot?.category || 'Data unavailable';
      scaleEl.textContent = `Scale ${slot?.scale || '—'}`;
      dotEl.style.setProperty('--dot-color', slot?.color || '#64748b');
    };

    setSlot(comparison.cpcb,   DOM.compCpcbScore, DOM.compCpcbCat, DOM.compCpcbScale, DOM.compCpcbDot);
    setSlot(comparison.us_epa, DOM.compUsScore,   DOM.compUsCat,   DOM.compUsScale,   DOM.compUsDot);
    setSlot(comparison.eu_eea, DOM.compEuScore,   DOM.compEuCat,   DOM.compEuScale,   DOM.compEuDot);
    DOM.compNote.textContent = comparison.note || '';
  }

  function syncProfileUI(profile) {
    DOM.profilePills.forEach(btn => {
      const active = btn.dataset.profile === profile;
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
      btn.setAttribute('tabindex', active ? '0' : '-1');
    });
  }

  function renderRecommendation(data, profile) {
    const rec = data?.recommendation;
    if (!rec) return;

    const key      = PROFILE_TO_GUIDANCE_KEY[profile] || 'overall';
    const guidance = data?.age_guidance?.[key];
    const steps    = Array.isArray(guidance) && guidance.length ? guidance : (rec.precautions || []);

    DOM.recHeadline.textContent = profile === 'overall'
      ? (rec.headline || 'Health Guidance')
      : `${rec.headline || 'Health Guidance'} (${PROFILE_LABELS[profile] || profile})`;
    DOM.recDetail.textContent = rec.detail || '';
    DOM.recPrecautions.replaceChildren(...steps.map(step => el('li', { text: step })));
  }

  function renderKidsSection(ageGuidance, activeProfile) {
    const tiers = [
      { key: 'infants_toddlers', profile: 'kids_0_4',  title: 'Infants & Toddlers (0–4 yrs)' },
      { key: 'kids_school',      profile: 'kids_5_12', title: 'School-Age Kids (5–12 yrs)'   },
      { key: 'teens',            profile: 'teens',     title: 'Teens & Sports (13–17 yrs)'   },
    ];

    const rows = tiers.map(tier => {
      const items = ageGuidance?.[tier.key] || [];
      const listItems = items.length
        ? items.map(item => el('li', { text: item }))
        : [el('li', { text: 'No age-specific guidance available.' })];

      return el('div', {
        className: activeProfile === tier.profile ? 'kids-tier-row active-tier' : 'kids-tier-row',
      }, [
        el('h5', { className: 'kids-tier-title', text: tier.title }),
        el('ul', { className: 'kids-list' }, listItems),
      ]);
    });

    DOM.kidsTiers.replaceChildren(...rows);
  }

  function fmtTime(iso) {
    try {
      return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch { return iso || ''; }
  }

  function renderChart(hourly) {
    const model = computeChartModel(hourly);
    if (!model) {
      DOM.chartSection.hidden = true;
      return;
    }
    DOM.chartSection.hidden   = false;
    DOM.yScaleTop.textContent = `${model.maxV}`;
    DOM.yScaleMid.textContent = `${model.midV}`;
    DOM.yScaleBot.textContent = `${model.minV}`;
    DOM.chartLine.setAttribute('points', model.ptStr);
    DOM.chartArea.setAttribute('d', model.areaPath);
    DOM.labelStart.textContent = fmtTime(model.startTime);
    DOM.labelMid.textContent   = fmtTime(model.midTime);
    DOM.labelEnd.textContent   = fmtTime(model.endTime);
  }

  function createCompareRow(rowData) {
    const cpcbAqi = rowData.aqi?.aqi != null ? rowData.aqi.aqi : '—';
    const cat     = rowData.aqi?.category || (rowData.pending ? 'Pending 2nd city' : 'Unknown');
    const usAqi   = rowData.comparison?.us_epa?.score != null ? rowData.comparison.us_epa.score : '—';
    const euAqi   = rowData.comparison?.eu_eea?.score != null ? rowData.comparison.eu_eea.score : '—';
    const pm25    = rowData.current?.pm2_5 != null ? `${formatPollutantValue('pm2_5', rowData.current.pm2_5)} µg/m³` : '—';
    const pm10    = rowData.current?.pm10  != null ? `${formatPollutantValue('pm10', rowData.current.pm10)} µg/m³`  : '—';
    const name    = rowData.city || rowData.name || 'City';

    const removeBtn = el('button', {
      type:      'button',
      className: 'compare-remove-btn',
      attrs: {
        'aria-label': `Remove ${name} from comparison`,
        title:        `Remove ${name}`,
      },
    }, [createSvgIcon('remove')]);

    removeBtn.addEventListener('click', () => {
      Store.removeCompareCity(Number(rowData.lat), Number(rowData.lon), _lastData);
      _compareDirty = true;
      updateCompareTabLabel();
      if (_lastData) updatePinButton(_lastData);
      loadCompare();
    });

    return el('tr', {}, [
      el('td', { text: name }),
      el('td', {}, [el('span', { className: 'compare-aqi-score', text: cpcbAqi })]),
      el('td', { text: cat }),
      el('td', { text: `${usAqi} / ${euAqi}` }),
      el('td', { text: pm25 }),
      el('td', { text: pm10 }),
      el('td', {}, [removeBtn]),
    ]);
  }

  function showCompareMessage(statusMsg, subtitleMsg) {
    DOM.compareStatus.hidden      = false;
    DOM.compareStatus.textContent = statusMsg;
    if (subtitleMsg != null) DOM.compareSubtitle.textContent = subtitleMsg;
  }

  async function loadCompare() {
    const targets = Store.getActiveCompare(_lastData);
    updateCompareTabLabel();
    DOM.sharedGridNotice.hidden = true;
    DOM.compareTbody.replaceChildren();

    if (targets.length === 0) {
      showCompareMessage(
        'No cities selected. Search above to add 2–4 cities or load Delhi · Jaipur · Mumbai.',
        '0 of 4 cities selected.',
      );
      return;
    }

    if (targets.length === 1) {
      showCompareMessage(
        '1 city selected. Search above to add at least 1 more city for live comparison.',
        '1 of 4 cities selected.',
      );
      DOM.compareTbody.appendChild(createCompareRow({ ...targets[0], pending: true }));
      return;
    }

    if (_compareAbort) _compareAbort.abort();
    _compareAbort = new AbortController();

    const coordsParam = targets.map(c => `${c.lat},${c.lon}`).join(';');
    const citiesParam = targets.map(c => c.name).join('|');
    showCompareMessage('Loading multi-city comparison…');

    try {
      const url =
        `/api/compare` +
        `?coords=${encodeURIComponent(coordsParam)}` +
        `&cities=${encodeURIComponent(citiesParam)}`;
      const data = await fetchJson(url, _compareAbort.signal);
      _compareDirty = false;
      DOM.compareStatus.hidden = true;
      renderCompareTable(data);
    } catch (err) {
      if (err.name === 'AbortError') return;
      showCompareMessage(err.message || 'Could not load city comparison.');
    }
  }

  function renderCompareTable(data) {
    const rows = data?.cities || [];
    DOM.sharedGridNotice.hidden = !data?.shared_grid_warning;
    DOM.compareSubtitle.textContent =
      `Comparing ${rows.length} of ${CFG.maxPinned} cities. Search above to add or click any remove icon.`;
    DOM.compareTbody.replaceChildren(...rows.map(createCompareRow));
  }

  function switchTab(tab, shouldFetchCompare = true) {
    const isCompare = tab === 'compare';
    if (!isCompare && !_lastData) {
      showEmpty();
      return;
    }
    DOM.tabOverview.setAttribute('aria-selected', isCompare ? 'false' : 'true');
    DOM.tabCompare.setAttribute('aria-selected',  isCompare ? 'true'  : 'false');
    DOM.overviewPanel.hidden = isCompare;
    DOM.comparePanel.hidden  = !isCompare;

    if (isCompare && shouldFetchCompare && _compareDirty) loadCompare();
  }

  function selectProfile(profile) {
    if (!PROFILE_TO_GUIDANCE_KEY[profile]) return;
    Store.setProfile(profile);
    syncProfileUI(profile);
    if (_lastData) {
      renderAQIAlert(_lastData.aqi, profile);
      renderRecommendation(_lastData, profile);
      renderKidsSection(_lastData.age_guidance, profile);
      announce(`Switched guidance profile to ${PROFILE_LABELS[profile] || profile}.`);
    }
  }

  function renderRecentCities() {
    const recent = Store.getRecent();
    if (!recent.length) {
      DOM.recentCities.hidden = true;
      return;
    }
    DOM.recentCities.hidden = false;
    const buttons = recent.map(loc => {
      const btn = el('button', {
        type:      'button',
        className: 'recent-city-btn',
        text:      loc.name,
        attrs:     { 'aria-label': `Search again for ${loc.name}` },
      });
      btn.addEventListener('click', () => {
        DOM.input.value = loc.name;
        loadAirQuality(loc.lat, loc.lon, loc.name);
      });
      return btn;
    });
    DOM.recentList.replaceChildren(...buttons);
  }

  function reportSearchError(mode, msg) {
    if (mode === 'compare') showCompareMessage(msg);
    else showError(msg);
  }

  async function fetchAndSelectFirst(query, mode = 'main') {
    try {
      const list = await fetchJson(`/api/geocode?q=${encodeURIComponent(query)}`);
      if (!Array.isArray(list) || !list.length) {
        reportSearchError(
          mode,
          mode === 'compare'
            ? `No results found for "${query}".`
            : `No results found for "${query}". Try a different spelling or city name.`,
        );
        return;
      }
      const loc   = list[0];
      const label = [loc.name, loc.admin1, loc.country].filter(Boolean).join(', ');
      if (mode === 'compare') {
        DOM.compareInput.value = '';
        if (!isInCompare(loc.latitude, loc.longitude)) applyCompareToggle({ ...loc, label });
      } else {
        DOM.input.value = label;
        loadAirQuality(loc.latitude, loc.longitude, label);
      }
    } catch {
      reportSearchError(mode, 'Could not search for cities. Please check your connection.');
    }
  }

  function attachSearchHandlers(inputEl, listEl, mode) {
    const debouncedSuggest = debounce(
      q => fetchSuggestions(q, listEl, inputEl, mode),
      CFG.debounceMs,
    );

    inputEl.addEventListener('input', () => {
      const q = inputEl.value.trim();
      if (q.length >= 2) debouncedSuggest(q);
      else closeSuggestions(listEl, inputEl);
    });

    inputEl.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        closeSuggestions(listEl, inputEl);
        const q = inputEl.value.trim();
        if (q) fetchAndSelectFirst(q, mode);
      } else if (e.key === 'ArrowDown') {
        const first = listEl.querySelector('.suggestion-pick-btn');
        if (first) {
          e.preventDefault();
          first.focus();
        }
      } else if (e.key === 'Escape') {
        closeSuggestions(listEl, inputEl);
      }
    });
  }

  attachSearchHandlers(DOM.input,        DOM.suggestions,        'main');
  attachSearchHandlers(DOM.compareInput, DOM.compareSuggestions, 'compare');

  DOM.searchBtn.addEventListener('click', () => {
    const q = DOM.input.value.trim();
    closeSuggestions(DOM.suggestions, DOM.input);
    if (q) fetchAndSelectFirst(q, 'main');
  });

  DOM.compareAddBtn.addEventListener('click', () => {
    const q = DOM.compareInput.value.trim();
    closeSuggestions(DOM.compareSuggestions, DOM.compareInput);
    if (q) fetchAndSelectFirst(q, 'compare');
  });

  DOM.btnRetry.addEventListener('click', () => {
    if (_lastLocation) {
      loadAirQuality(_lastLocation.lat, _lastLocation.lon, _lastLocation.cityName);
    } else {
      showEmpty();
    }
  });

  DOM.btnOpenCompare.addEventListener('click', () => {
    showResults();
    _compareDirty = true;
    switchTab('compare');
  });

  DOM.tabOverview.addEventListener('click', () => switchTab('overview'));
  DOM.tabCompare.addEventListener('click',  () => switchTab('compare'));

  [DOM.tabOverview, DOM.tabCompare].forEach((tabEl, idx, tabs) => {
    tabEl.addEventListener('keydown', e => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const next = tabs[(idx + 1) % tabs.length];
        next.focus();
        switchTab(next === DOM.tabCompare ? 'compare' : 'overview');
      }
    });
  });

  DOM.profilePills.forEach((pill, idx) => {
    pill.addEventListener('click', () => selectProfile(pill.dataset.profile));
    pill.addEventListener('keydown', e => {
      let nextIdx = null;
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        nextIdx = (idx + 1) % DOM.profilePills.length;
      }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        nextIdx = (idx - 1 + DOM.profilePills.length) % DOM.profilePills.length;
      }
      if (nextIdx !== null) {
        e.preventDefault();
        const nextPill = DOM.profilePills[nextIdx];
        nextPill.focus();
        selectProfile(nextPill.dataset.profile);
      }
    });
  });

  DOM.btnPinCity.addEventListener('click', () => {
    if (!_lastData || _lastData.lat == null || _lastData.lon == null) return;
    applyCompareToggle({
      label:     _lastData.city || 'Unknown',
      latitude:  _lastData.lat,
      longitude: _lastData.lon,
    });
  });

  DOM.btnPresetCompare.addEventListener('click', () => {
    Store.setPresetsCompare();
    _compareDirty = true;
    if (_lastData) updatePinButton(_lastData);
    loadCompare();
  });

  DOM.btnClearPins.addEventListener('click', () => {
    Store.clearPinned();
    _compareDirty = true;
    if (_lastData) updatePinButton(_lastData);
    loadCompare();
  });

  document.addEventListener('click', e => {
    if (!DOM.suggestions.contains(e.target) && e.target !== DOM.input) {
      closeSuggestions(DOM.suggestions, DOM.input);
    }
    if (!DOM.compareSuggestions.contains(e.target) && e.target !== DOM.compareInput) {
      closeSuggestions(DOM.compareSuggestions, DOM.compareInput);
    }
  });

  function init() {
    showEmpty();
    syncProfileUI(Store.getProfile());
    updateCompareTabLabel();
    const last = Store.getLast();
    if (last?.city) DOM.input.value = last.city;
  }

  init();
})();
