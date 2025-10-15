(() => {
  if (window.__veryfiContentInjected) return;
  window.__veryfiContentInjected = true;

  const CLAIM_LIMIT = 40;

  const state = {
    claims: new Map(),
    verdicts: {},
    scanScheduled: false,
    counter: 0
  };

  init();

  function init() {
    if (!document.body) return;
    observeMutations();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        scheduleScan(250);
      }
    });
    scheduleScan(10);
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message.type === 'veryfi.applyState' && message.state) {
        applyState(message.state);
      }
      if (message.type === 'veryfi.focusClaim' && message.claimId) {
        focusClaim(message.claimId);
      }
      if (message.type === 'veryfi.createClaimFromSelection') {
        const claim = createClaimFromSelection();
        sendResponse(claim ? { ok: true, claim } : { ok: false });
        return true;
      }
      return undefined;
    });
  }

  function observeMutations() {
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type === 'childList' || mutation.type === 'characterData') {
          scheduleScan();
          break;
        }
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true
    });
  }

  function scheduleScan(delayMs = 200) {
    if (state.scanScheduled) return;
    state.scanScheduled = true;
    setTimeout(() => {
      state.scanScheduled = false;
      scanAndReport();
    }, delayMs);
  }

  async function scanAndReport() {
    pruneMissingClaims();
    collectAutoClaims();
    await reportClaims();
  }

  function collectAutoClaims() {
    if (!document.body) return;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: acceptTextNode
    });
    const nodes = [];
    while (walker.nextNode()) {
      nodes.push(walker.currentNode);
    }
    let autoCount = countClaimsByMode('auto');
    for (const node of nodes) {
      if (autoCount >= CLAIM_LIMIT) break;
      const segments = extractSegments(node);
      if (!segments.length) continue;
      for (let index = segments.length - 1; index >= 0; index -= 1) {
        if (autoCount >= CLAIM_LIMIT) break;
        const segment = segments[index];
        const signature = `${getNodeSignature(node.parentElement)}:${segment.start}:${segment.text}`;
        const claimId = createClaimId('auto', signature);
        if (state.claims.has(claimId)) {
          autoCount += 1;
          continue;
        }
        const span = wrapSegment(node, segment, claimId);
        if (!span) continue;
        const context = {
          selector: `[data-veryfi-claim="${claimId}"]`,
          snippet: segment.text.slice(0, 180),
          startOffset: segment.start,
          length: segment.end - segment.start,
          mode: 'auto'
        };
        registerClaim({ id: claimId, text: segment.text, element: span, mode: 'auto', context });
        autoCount += 1;
      }
    }
  }

  function acceptTextNode(node) {
    if (!node || !node.textContent) return NodeFilter.FILTER_REJECT;
    if (!(node.parentElement instanceof HTMLElement)) return NodeFilter.FILTER_REJECT;
    if (!isVisible(node.parentElement)) return NodeFilter.FILTER_REJECT;
    if (node.parentElement.closest('[data-veryfi-claim]')) return NodeFilter.FILTER_REJECT;
    if (node.parentElement.closest('script, style, noscript, textarea, input, code, pre')) {
      return NodeFilter.FILTER_REJECT;
    }
    const text = node.textContent.trim();
    if (text.length < 80) return NodeFilter.FILTER_SKIP;
    return NodeFilter.FILTER_ACCEPT;
  }

  function extractSegments(node) {
    const text = node.textContent ?? '';
    if (!text.trim()) return [];
    const sentences = splitSentences(text);
    const segments = [];
    let cursor = 0;
    for (const sentence of sentences) {
      const start = text.indexOf(sentence, cursor);
      if (start === -1) continue;
      const end = start + sentence.length;
      cursor = end;
      const trimmed = sentence.trim();
      if (!trimmed) continue;
      if (!isCheckworthy(trimmed)) continue;
      segments.push({ start, end, text: trimmed });
    }
    return segments;
  }

  function wrapSegment(node, segment, claimId) {
    try {
      const length = segment.end - segment.start;
      if (length <= 0) return null;
      const target = node.splitText(segment.start);
      target.splitText(length);
      const span = document.createElement('span');
      span.className = 'veryfi-claim-fragment';
      span.dataset.veryfiClaim = claimId;
      span.dataset.veryfiTone = 'pending';
      span.dataset.veryfiSymbol = '⏳';
      span.tabIndex = 0;
      span.setAttribute('role', 'button');
      target.parentNode.replaceChild(span, target);
      span.appendChild(target);
      span.addEventListener('click', (event) => {
        event.stopPropagation();
        handleClaimInteraction(claimId);
      });
      span.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          handleClaimInteraction(claimId);
        }
      });
      return span;
    } catch (_error) {
      return null;
    }
  }

  function registerClaim(claim) {
    const createdAt = Date.now();
    state.claims.set(claim.id, {
      ...claim,
      element: claim.element,
      context: { ...claim.context },
      createdAt
    });
    claim.element.setAttribute('aria-label', 'Fact-check pending');
  }

  function pruneMissingClaims() {
    for (const [id, entry] of state.claims.entries()) {
      if (!document.contains(entry.element)) {
        state.claims.delete(id);
        delete state.verdicts[id];
      }
    }
  }

  async function reportClaims() {
    const claims = [];
    for (const entry of state.claims.values()) {
      if (entry.mode !== 'auto') continue;
      claims.push({
        id: entry.id,
        text: entry.text,
        context: entry.context,
        mode: entry.mode,
        createdAt: entry.createdAt
      });
    }
    await postMessage({
      type: 'veryfi.claimsDetected',
      mode: 'auto',
      page: {
        url: location.href,
        timestamp: new Date().toISOString()
      },
      claims
    });
  }

  function applyState(nextState) {
    if (!nextState?.verdicts) return;
    state.verdicts = nextState.verdicts;
    for (const [claimId, verdict] of Object.entries(nextState.verdicts)) {
      applyVerdict(claimId, verdict);
    }
  }

  function applyVerdict(claimId, verdict) {
    const entry = state.claims.get(claimId);
    if (!entry?.element) return;
    const tone = resolveTone(verdict?.verdict);
    entry.element.dataset.veryfiTone = tone;
    entry.element.dataset.veryfiSymbol = resolveSymbol(verdict?.verdict);
    entry.element.setAttribute(
      'aria-label',
      verdict
        ? `${verdict.verdict} · ${verdict.confidence}% confidence`
        : 'Fact-check pending'
    );
    entry.element.title = verdict
      ? `${verdict.verdict} · ${verdict.confidence}% confidence\nClick to open Very.fy`
      : 'Click to open Very.fy';
  }

  function resolveTone(verdict) {
    switch (verdict) {
      case 'Supported':
        return 'positive';
      case 'Contradicted':
        return 'negative';
      case 'NeedsClarification':
        return 'clarify';
      case 'Uncertain':
        return 'neutral';
      default:
        return 'pending';
    }
  }

  function resolveSymbol(verdict) {
    switch (verdict) {
      case 'Supported':
        return '✓';
      case 'Contradicted':
        return '✕';
      case 'NeedsClarification':
        return '∆';
      case 'Uncertain':
        return '±';
      default:
        return '⏳';
    }
  }

  function focusClaim(claimId) {
    const entry = state.claims.get(claimId);
    if (!entry?.element) return;
    entry.element.classList.add('veryfi-claim-focus');
    entry.element.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setTimeout(() => entry.element.classList.remove('veryfi-claim-focus'), 1600);
  }

  function handleClaimInteraction(claimId) {
    focusClaim(claimId);
    postMessage({ type: 'veryfi.openPanelForClaim', claimId });
    postMessage({ type: 'veryfi.focusClaim', claimId });
  }

  function createClaimFromSelection() {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return null;
    const range = selection.getRangeAt(0).cloneRange();
    const text = range.toString().trim();
    if (!text || text.length < 16) return null;
    if (!document.body.contains(range.commonAncestorContainer)) return null;
    const claimId = createClaimId('selection', `${text}:${Date.now()}:${state.counter}`);
    state.counter += 1;
    const wrapper = document.createElement('span');
    wrapper.className = 'veryfi-claim-fragment veryfi-claim-selection';
    wrapper.dataset.veryfiClaim = claimId;
    wrapper.dataset.veryfiTone = 'pending';
    wrapper.dataset.veryfiSymbol = '⏳';
    wrapper.tabIndex = 0;
    wrapper.setAttribute('role', 'button');
    const contents = range.extractContents();
    wrapper.appendChild(contents);
    range.insertNode(wrapper);
    selection.removeAllRanges();
    wrapper.addEventListener('click', (event) => {
      event.stopPropagation();
      handleClaimInteraction(claimId);
    });
    wrapper.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        handleClaimInteraction(claimId);
      }
    });
    const context = {
      selector: `[data-veryfi-claim="${claimId}"]`,
      snippet: text.slice(0, 200),
      mode: 'selection'
    };
    registerClaim({ id: claimId, text, element: wrapper, mode: 'selection', context });
    return {
      id: claimId,
      text,
      mode: 'selection',
      context,
      createdAt: Date.now()
    };
  }

  function isVisible(element) {
    if (!(element instanceof HTMLElement)) return false;
    const style = window.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    if (element.offsetParent === null && style.position !== 'fixed') return false;
    return true;
  }

  function splitSentences(text) {
    return text.match(/[^.!?]*[.!?]+|[^.!?]+$/g) ?? [];
  }

  function isCheckworthy(text) {
    const words = text.split(/\s+/).filter(Boolean);
    if (words.length < 6) return false;
    if (/\d/.test(text)) return true;
    if (/(percent|increase|decrease|million|billion|study|report|evidence|official)/i.test(text)) return true;
    if (/(more than|less than|causes|linked to|record high|largest|smallest)/i.test(text)) return true;
    return false;
  }

  function countClaimsByMode(mode) {
    let count = 0;
    for (const entry of state.claims.values()) {
      if (entry.mode === mode) count += 1;
    }
    return count;
  }

  function createClaimId(prefix, seed) {
    return `${prefix}-${Math.abs(hashString(seed ?? `${Date.now()}:${Math.random()}`)).toString(36)}`;
  }

  function getNodeSignature(element) {
    if (!(element instanceof HTMLElement)) return 'root';
    const parts = [];
    let current = element;
    let depth = 0;
    while (current && current !== document.body && depth < 8) {
      const tag = current.tagName.toLowerCase();
      const siblings = current.parentElement
        ? Array.from(current.parentElement.children).filter((child) => child.tagName === current.tagName)
        : [];
      const index = siblings.indexOf(current) + 1;
      parts.push(`${tag}:nth-of-type(${index || 1})`);
      current = current.parentElement;
      depth += 1;
    }
    parts.push('body');
    return parts.reverse().join('>');
  }

  function hashString(value) {
    let hash = 0;
    for (let i = 0; i < value.length; i += 1) {
      hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
    }
    return hash;
  }

  function postMessage(payload) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(payload, (response) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        resolve(response ?? null);
      });
    });
  }
})();
(() => {
  if (window.__veryfiOverlayInjected) return;
  window.__veryfiOverlayInjected = true;

  const state = {
    videoId: null,
    claims: [],
    verdicts: {},
    activeClaimId: null,
    overlayEl: null,
    overlayLabelEl: null
  };

  let videoEl = null;

  async function init() {
    videoEl = await waitForVideo();
    if (!videoEl) return;
    ensureOverlay();
    await refreshVideoMetadata();
    startOverlayLoop();
    setupSpaListeners();
  }

  async function refreshVideoMetadata() {
    const videoDetails = window.ytInitialPlayerResponse?.videoDetails;
    if (!videoDetails?.videoId) return;
    state.videoId = videoDetails.videoId;
    const segments = await loadTranscriptSegments();
    if (!segments.length) {
      state.claims = [];
      await chrome.runtime.sendMessage({
        type: 'veryfi.claimsDetected',
        videoId: state.videoId,
        claims: []
      });
      const response = await chrome.runtime.sendMessage({ type: 'veryfi.requestState' });
      if (response?.ok && response.state) {
        applyState(response.state);
      }
      return;
    }
    const claims = generateClaimsFromSegments(segments, state.videoId);
    state.claims = claims;
    await chrome.runtime.sendMessage({
      type: 'veryfi.claimsDetected',
      videoId: state.videoId,
      claims
    });
    const response = await chrome.runtime.sendMessage({ type: 'veryfi.requestState' });
    if (response?.ok && response.state) {
      applyState(response.state);
    }
  }

  function setupSpaListeners() {
    const handleNavigate = () => {
      setTimeout(() => {
        refreshVideoMetadata();
      }, 400);
    };
    window.addEventListener('yt-page-data-updated', handleNavigate);
    window.addEventListener('yt-navigate-finish', handleNavigate);
  }

  function applyState(nextState) {
    state.claims = nextState.claims ?? state.claims;
    state.verdicts = nextState.verdicts ?? state.verdicts;
  }

  async function waitForVideo() {
    const check = () => {
      const el = document.querySelector('video');
      return el && el.readyState >= 1 ? el : null;
    };
    let attempts = 0;
    while (attempts < 40) {
      const found = check();
      if (found) return found;
      await delay(250);
      attempts += 1;
    }
    return check();
  }

  async function loadTranscriptSegments() {
    const track = selectCaptionTrack();
    if (!track?.baseUrl) return [];
    try {
      const url = new URL(track.baseUrl);
      if (!url.searchParams.has('fmt')) {
        url.searchParams.set('fmt', 'json3');
      }
      const response = await fetch(url.toString());
      if (!response.ok) return [];
      const data = await response.json();
      return parseCaptionEvents(data.events ?? []);
    } catch (error) {
      console.warn('Very.fi transcript load failed', error);
      return [];
    }
  }

  function selectCaptionTrack() {
    const captionData = window.ytInitialPlayerResponse?.captions?.playerCaptionsTracklistRenderer;
    if (!captionData?.captionTracks?.length) return null;
    const tracks = captionData.captionTracks;
    const preferred = tracks.find((t) => t.languageCode === 'en') ?? tracks[0];
    return preferred;
  }

  function parseCaptionEvents(events) {
    const segments = [];
    for (const event of events) {
      if (!event?.segs?.length || typeof event.tStartMs !== 'number') continue;
      const start = event.tStartMs / 1000;
      const duration = (event.dDurationMs ?? 0) / 1000;
      const end = start + duration;
      const text = event.segs.map((seg) => seg.utf8 ?? '').join('').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      segments.push({ start, end: duration ? end : start + 2, text });
    }
    return segments;
  }

  function generateClaimsFromSegments(segments, videoId) {
    const claims = [];
    let buffer = '';
    let startTime = null;
    let lastEnd = null;
    for (const segment of segments) {
      const gap = lastEnd != null ? segment.start - lastEnd : 0;
      if (gap > 3) {
        flush();
      }
      if (startTime == null) startTime = segment.start;
      buffer += (buffer ? ' ' : '') + segment.text;
      lastEnd = segment.end;
      if (shouldFlush(buffer)) {
        flush();
      }
    }
    flush();

    function flush() {
      if (!buffer) {
        reset();
        return;
      }
      const text = buffer.trim();
      if (isCheckworthy(text)) {
        const endTime = lastEnd ?? startTime ?? 0;
        const id = `${videoId}-${Math.round((startTime ?? 0) * 1000)}-${text.slice(0, 16).replace(/[^a-z0-9]+/gi, '').toLowerCase()}`;
        claims.push({
          id,
          text,
          tStart: startTime ?? 0,
          tEnd: endTime,
          lang: 'auto'
        });
      }
      reset();
    }

    function reset() {
      buffer = '';
      startTime = null;
      lastEnd = null;
    }

    return claims;
  }

  function shouldFlush(text) {
    if (text.length > 180) return true;
    return /[.!?]$/.test(text.trim());
  }

  function isCheckworthy(text) {
    const words = text.split(/\s+/);
    if (words.length < 6) return false;
    if (/\b(i|me|my|we|us)\b/i.test(text) && words.length < 12) return false;
    return true;
  }

  function startOverlayLoop() {
    setInterval(() => {
      if (!videoEl || state.claims.length === 0) return;
      const currentTime = videoEl.currentTime;
      const claim = state.claims.find((item) => currentTime >= item.tStart && currentTime <= item.tEnd + 0.2);
      if (!claim) {
        if (state.activeClaimId) {
          state.activeClaimId = null;
          updateOverlay(null);
        }
        return;
      }
      if (state.activeClaimId !== claim.id) {
        state.activeClaimId = claim.id;
        updateOverlay(claim);
      }
    }, 500);
  }

  function ensureOverlay() {
    if (state.overlayEl) return;
    const container = document.createElement('div');
    container.id = 'veryfi-overlay';
    container.addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'veryfi.openPanelForClaim', claimId: state.activeClaimId });
    });
    const badge = document.createElement('div');
    badge.className = 'veryfi-overlay-badge';
    const label = document.createElement('div');
    label.className = 'veryfi-overlay-label';
    container.appendChild(badge);
    container.appendChild(label);
    document.documentElement.appendChild(container);
    state.overlayEl = badge;
    state.overlayLabelEl = label;
    updateOverlay(null);
  }

  function updateOverlay(claim) {
    const root = document.getElementById('veryfi-overlay');
    if (!root || !state.overlayEl || !state.overlayLabelEl) return;
    if (!claim) {
      root.setAttribute('data-visible', 'false');
      state.overlayEl.textContent = '';
      state.overlayLabelEl.textContent = '';
      return;
    }
    const verdict = state.verdicts[claim.id];
    const { symbol, label, tone } = resolveVerdict(verdict);
    root.setAttribute('data-visible', 'true');
    root.setAttribute('data-tone', tone);
    state.overlayEl.textContent = symbol;
    state.overlayLabelEl.textContent = label;
  }

  function resolveVerdict(verdict) {
    if (!verdict) {
      return { symbol: '?', label: 'Checking…', tone: 'pending' };
    }
    switch (verdict.label) {
      case 'true':
        return { symbol: '✓', label: 'Supported', tone: 'positive' };
      case 'false':
        return { symbol: '✕', label: 'Refuted', tone: 'negative' };
      case 'mixed':
        return { symbol: '±', label: 'Mixed', tone: 'mixed' };
      default:
        return { symbol: '?', label: 'Uncertain', tone: 'pending' };
    }
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message.type === 'veryfi.applyVerdicts' && message.state) {
      applyState(message.state);
      if (state.activeClaimId) {
        const claim = state.claims.find((c) => c.id === state.activeClaimId);
        updateOverlay(claim ?? null);
      }
    }
    if (message.type === 'veryfi.seekToClaim' && typeof message.tStart === 'number') {
      if (videoEl) {
        videoEl.currentTime = message.tStart;
      }
    }
  });

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  init();
})();
