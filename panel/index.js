const appEl = document.getElementById('app');
const refreshBtn = document.getElementById('refresh');
const pageHostEl = document.getElementById('page-host');
const updatedAtEl = document.getElementById('updated-at');
const searchForm = document.getElementById('search-form');
const searchInput = document.getElementById('search-input');
const searchSubmit = document.getElementById('search-submit');
const statusEl = document.getElementById('search-status');

const state = {
  pageUrl: '',
  claims: [],
  verdicts: {},
  updatedAt: 0
};

let isSubmitting = false;

refreshBtn.addEventListener('click', () => {
  refreshState();
});

searchForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (isSubmitting) return;
  runSearch(searchInput.value);
});

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === 'veryfi.applyState' && message.state) {
    applyState(message.state);
    render();
  }
});

refreshState();

async function refreshState() {
  try {
    const response = await sendMessage({ type: 'veryfi.requestState' });
    if (response?.ok && response.state) {
      applyState(response.state);
      render();
    }
  } catch (error) {
    setStatus('Unable to refresh Very.fy.', 'error');
    console.error(error);
  }
}

function applyState(nextState) {
  state.pageUrl = nextState.pageUrl ?? state.pageUrl;
  state.claims = Array.isArray(nextState.claims) ? nextState.claims : state.claims;
  state.verdicts = nextState.verdicts ?? state.verdicts;
  state.updatedAt = nextState.updatedAt ?? state.updatedAt;
}

async function runSearch(query) {
  const text = String(query ?? '').trim();
  if (!text) {
    setStatus('Enter a claim to fact-check.', 'muted');
    searchInput.focus();
    return;
  }
  isSubmitting = true;
  setSearchLoading(true);
  setStatus('Checking claim…', 'pending');
  try {
    const response = await sendMessage({ type: 'veryfi.runSearch', query: text });
    if (!response?.ok) {
      throw new Error(response?.error ?? 'Unable to complete fact-check.');
    }
    setStatus('Result added to Side panel searches.', 'success');
    searchInput.value = '';
  } catch (error) {
    setStatus(error.message, 'error');
  } finally {
    isSubmitting = false;
    setSearchLoading(false);
  }
}

function setSearchLoading(isLoading) {
  searchSubmit.disabled = isLoading;
  searchInput.disabled = isLoading;
  searchSubmit.dataset.loading = isLoading ? 'true' : 'false';
}

function setStatus(message, tone = 'muted') {
  if (!statusEl) return;
  statusEl.textContent = message ?? '';
  if (message) {
    statusEl.dataset.tone = tone;
  } else {
    delete statusEl.dataset.tone;
  }
}

function render() {
  appEl.innerHTML = '';
  updateMeta();
  const groups = [
    {
      mode: 'auto',
      title: 'Page highlights',
      empty: 'No checkworthy claims detected yet on this page.'
    },
    {
      mode: 'selection',
      title: 'Manual selections',
      empty: 'Select text and choose “Fact-check selection with Very.fy” from the context menu.'
    },
    {
      mode: 'search',
      title: 'Side panel searches',
      empty: 'Use the search box above to evaluate any statement.'
    }
  ];

  let hasContent = false;
  for (const group of groups) {
    const items = state.claims.filter((claim) => claim.mode === group.mode);
    if (!items.length) {
      const section = document.createElement('section');
      section.className = 'veryfi-group veryfi-group-empty';
      const title = document.createElement('h2');
      title.textContent = group.title;
      section.appendChild(title);
      const empty = document.createElement('p');
      empty.className = 'veryfi-empty';
      empty.textContent = group.empty;
      section.appendChild(empty);
      appEl.appendChild(section);
      continue;
    }
    hasContent = true;
    const section = document.createElement('section');
    section.className = 'veryfi-group';
    const header = document.createElement('div');
    header.className = 'veryfi-group-header';
    const title = document.createElement('h2');
    title.textContent = group.title;
    header.appendChild(title);
    const count = document.createElement('span');
    count.className = 'veryfi-count';
    count.textContent = `${items.length}`;
    header.appendChild(count);
    section.appendChild(header);

    const sorted = [...items].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    for (const claim of sorted) {
      section.appendChild(renderClaimCard(claim));
    }
    appEl.appendChild(section);
  }

  if (!hasContent && appEl.children.length === 0) {
    const fallback = document.createElement('div');
    fallback.className = 'veryfi-empty-global';
    fallback.textContent = 'No Very.fy results yet. We will highlight claims as soon as they are detected.';
    appEl.appendChild(fallback);
  }
}

function renderClaimCard(claim) {
  const verdict = state.verdicts[claim.id];
  const tone = resolveTone(verdict?.verdict);
  const card = document.createElement('article');
  card.className = 'veryfi-card';
  card.dataset.tone = tone;

  const headline = document.createElement('div');
  headline.className = 'veryfi-card-headline';

  const verdictPill = document.createElement('span');
  verdictPill.className = 'veryfi-pill';
  verdictPill.dataset.tone = tone;
  verdictPill.textContent = verdictLabel(verdict);
  headline.appendChild(verdictPill);

  const confidence = document.createElement('span');
  confidence.className = 'veryfi-confidence-label';
  confidence.textContent = verdict ? `${verdict.confidence}% confidence` : 'Pending';
  headline.appendChild(confidence);

  card.appendChild(headline);

  const claimText = document.createElement('p');
  claimText.className = 'veryfi-claim-text';
  claimText.textContent = claim.text;
  card.appendChild(claimText);

  card.appendChild(renderConfidenceBar(verdict, tone));

  if (verdict?.judgeRationale) {
    const judge = document.createElement('p');
    judge.className = 'veryfi-judge';
    judge.textContent = verdict.judgeRationale;
    card.appendChild(judge);
  }

  const insights = document.createElement('div');
  insights.className = 'veryfi-insights';
  if (verdict?.proverSummary) {
    const prover = document.createElement('div');
    prover.className = 'veryfi-insight';
    const label = document.createElement('h3');
    label.textContent = 'Prover';
    prover.appendChild(label);
    const body = document.createElement('p');
    body.textContent = verdict.proverSummary;
    prover.appendChild(body);
    insights.appendChild(prover);
  }
  if (verdict?.skepticSummary) {
    const skeptic = document.createElement('div');
    skeptic.className = 'veryfi-insight';
    const label = document.createElement('h3');
    label.textContent = 'Skeptic';
    skeptic.appendChild(label);
    const body = document.createElement('p');
    body.textContent = verdict.skepticSummary;
    skeptic.appendChild(body);
    insights.appendChild(skeptic);
  }
  if (insights.children.length) {
    card.appendChild(insights);
  }

  if (verdict?.sources?.length) {
    const sources = document.createElement('div');
    sources.className = 'veryfi-sources';
    const title = document.createElement('h3');
    title.textContent = 'Sources';
    sources.appendChild(title);
    const list = document.createElement('ul');
    list.className = 'veryfi-source-list';
    for (const source of verdict.sources.slice(0, 4)) {
      list.appendChild(renderSource(source));
    }
    sources.appendChild(list);
    card.appendChild(sources);
  }

  if (verdict?.qualifiers?.length) {
    const qualifiers = document.createElement('div');
    qualifiers.className = 'veryfi-qualifiers';
    for (const qualifier of verdict.qualifiers) {
      const chip = document.createElement('span');
      chip.className = 'veryfi-chip';
      chip.textContent = qualifier;
      qualifiers.appendChild(chip);
    }
    card.appendChild(qualifiers);
  }

  card.addEventListener('click', () => {
    sendMessage({ type: 'veryfi.focusClaim', claimId: claim.id });
  });

  return card;
}

function renderConfidenceBar(verdict, tone) {
  const bar = document.createElement('div');
  bar.className = 'veryfi-confidence-bar';
  const fill = document.createElement('div');
  fill.className = 'veryfi-confidence-fill';
  fill.style.width = `${verdict ? verdict.confidence : 10}%`;
  fill.dataset.tone = tone;
  bar.appendChild(fill);
  return bar;
}

function renderSource(source) {
  const item = document.createElement('li');
  item.className = 'veryfi-source-item';
  const link = document.createElement('a');
  link.href = source.url;
  link.target = '_blank';
  link.rel = 'noopener';
  link.textContent = source.title ?? safeHostname(source.url);
  item.appendChild(link);
  const meta = document.createElement('span');
  meta.className = 'veryfi-source-meta';
  const type = source.type?.replace(/_/g, ' ') ?? 'source';
  const published = source.published ? ` • ${source.published}` : '';
  meta.textContent = `${capitalize(type)}${published}`;
  item.appendChild(meta);
  return item;
}

function verdictLabel(verdict) {
  if (!verdict) return 'Pending review';
  switch (verdict.verdict) {
    case 'Supported':
      return 'Supported';
    case 'Contradicted':
      return 'Contradicted';
    case 'NeedsClarification':
      return 'Needs clarification';
    case 'Uncertain':
      return 'Uncertain';
    default:
      return verdict.verdict;
  }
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

function updateMeta() {
  if (pageHostEl) {
    pageHostEl.textContent = state.pageUrl ? safeHostname(state.pageUrl) : '';
  }
  if (updatedAtEl) {
    updatedAtEl.textContent = state.updatedAt
      ? `Updated ${formatRelative(state.updatedAt)}`
      : '';
  }
}

function safeHostname(url) {
  try {
    const parsed = new URL(url);
    return parsed.hostname.replace(/^www\./i, '');
  } catch (_error) {
    return url;
  }
}

function formatRelative(timestamp) {
  const delta = Date.now() - timestamp;
  if (Number.isNaN(delta) || delta < 0) return '';
  if (delta < 60_000) return 'just now';
  if (delta < 3_600_000) return `${Math.round(delta / 60_000)} min ago`;
  if (delta < 86_400_000) return `${Math.round(delta / 3_600_000)} h ago`;
  return new Date(timestamp).toLocaleDateString();
}

function capitalize(text) {
  if (!text) return '';
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function sendMessage(payload) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(payload, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(response);
    });
  });
}
const appEl = document.getElementById('app');
const refreshBtn = document.getElementById('refresh');

const state = {
  videoId: null,
  claims: [],
  verdicts: {},
  updatedAt: 0
};

refreshBtn.addEventListener('click', () => {
  refreshState();
});

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === 'veryfi.applyVerdicts' && message.state) {
    applyState(message.state);
    render();
  }
});

async function refreshState() {
  try {
    const response = await chrome.runtime.sendMessage({ type: 'veryfi.requestState' });
    if (response?.ok && response.state) {
      applyState(response.state);
      render();
    } else {
      renderError('Unable to load Very.fi state.');
    }
  } catch (error) {
    renderError('Unable to contact Very.fi background.');
    console.error(error);
  }
}

function applyState(nextState) {
  state.videoId = nextState.videoId ?? state.videoId;
  state.claims = nextState.claims ?? state.claims;
  state.verdicts = nextState.verdicts ?? state.verdicts;
  state.updatedAt = nextState.updatedAt ?? state.updatedAt;
}

function render() {
  appEl.innerHTML = '';
  if (!state.claims.length) {
    const empty = document.createElement('div');
    empty.className = 'veryfi-empty';
    empty.textContent = 'Claims will appear here once the transcript is parsed.';
    appEl.appendChild(empty);
    return;
  }
  for (const claim of state.claims) {
    appEl.appendChild(renderClaim(claim));
  }
}

function renderClaim(claim) {
  const wrapper = document.createElement('article');
  wrapper.className = 'veryfi-claim';
  wrapper.dataset.claimId = claim.id;

  const header = document.createElement('div');
  header.className = 'veryfi-claim-header';

  const timeEl = document.createElement('div');
  timeEl.className = 'veryfi-claim-time';
  timeEl.textContent = formatTime(claim.tStart);
  header.appendChild(timeEl);

  const verdict = state.verdicts[claim.id];
  const pill = document.createElement('button');
  pill.className = 'veryfi-pill';
  pill.type = 'button';
  const { tone, label, symbol } = resolveVerdict(verdict);
  pill.dataset.tone = tone;
  pill.innerHTML = `${symbol} ${label}`;
  pill.addEventListener('click', (event) => {
    event.stopPropagation();
    seekToClaim(claim);
  });
  header.appendChild(pill);

  wrapper.appendChild(header);

  const text = document.createElement('p');
  text.className = 'veryfi-claim-text';
  text.textContent = claim.text;
  wrapper.appendChild(text);

  const rationale = document.createElement('p');
  rationale.className = 'veryfi-rationale';
  rationale.textContent = verdict?.rationale ?? 'Analysis pending…';
  wrapper.appendChild(rationale);

  if (verdict?.sources?.length) {
    const sourcesList = document.createElement('div');
    sourcesList.className = 'veryfi-sources';
    for (const source of verdict.sources) {
      const link = document.createElement('a');
      link.className = 'veryfi-source';
      link.href = source.url;
      link.target = '_blank';
      link.rel = 'noopener';
      link.textContent = formatSourceLabel(source);
      sourcesList.appendChild(link);
    }
    wrapper.appendChild(sourcesList);
  }

  wrapper.addEventListener('click', () => seekToClaim(claim));
  return wrapper;
}

function resolveVerdict(verdict) {
  if (!verdict) return { tone: 'pending', label: 'Checking', symbol: '⏳' };
  switch (verdict.label) {
    case 'true':
      return { tone: 'positive', label: 'Supported', symbol: '✓' };
    case 'false':
      return { tone: 'negative', label: 'Refuted', symbol: '✕' };
    case 'mixed':
      return { tone: 'mixed', label: 'Mixed', symbol: '±' };
    default:
      return { tone: 'pending', label: 'Uncertain', symbol: '？' };
  }
}

function formatTime(seconds) {
  const date = new Date(0);
  date.setSeconds(Math.floor(seconds));
  return date.toISOString().substring(14, 19);
}

function formatSourceLabel(source) {
  const host = safeHostname(source.url);
  if (source.title) return `${source.title} (${host})`;
  return host;
}

function safeHostname(url) {
  try {
    const u = new URL(url);
    return u.hostname.replace(/^www\./, '');
  } catch (error) {
    return url;
  }
}

function renderError(message) {
  appEl.innerHTML = '';
  const errorEl = document.createElement('div');
  errorEl.className = 'veryfi-empty-state';
  errorEl.textContent = message;
  appEl.appendChild(errorEl);
}

async function seekToClaim(claim) {
  try {
    await chrome.runtime.sendMessage({ type: 'veryfi.seekClaim', claimId: claim.id, tStart: claim.tStart });
  } catch (error) {
    console.error('Seek failed', error);
  }
}

refreshState();
setInterval(refreshState, 5000);
