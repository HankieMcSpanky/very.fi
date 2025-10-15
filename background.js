if (globalThis.__veryfiBackgroundInitialized) {
  console.warn('Very.fi background already initialized');
} else {
  globalThis.__veryfiBackgroundInitialized = true;

const PANEL_PATH = 'panel/index.html';
const STATE_PREFIX = 'veryfi:tab:state:';
const MENU_SELECTION_ID = 'veryfi.menu.selection';

const storageArea = chrome.storage.session ?? chrome.storage.local;

chrome.runtime.onInstalled.addListener(async () => {
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  await ensureContextMenus();
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureContextMenus();
});

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab?.id) return;
  await chrome.sidePanel.open({ tabId: tab.id });
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!tab.url) return;
  const enabled = /^https?:/i.test(tab.url);
  try {
    await chrome.sidePanel.setOptions({ tabId, path: PANEL_PATH, enabled });
  } catch (error) {
    console.warn('Very.fi side panel update failed', error);
  }
  if (!enabled) {
    await clearState(tabId);
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await clearState(tabId);
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== MENU_SELECTION_ID || !tab?.id) return;
  try {
    const claim = await requestSelectionClaim(tab.id);
    if (!claim) return;
    claim.mode = claim.mode ?? 'selection';
    await upsertClaims(tab.id, [claim], { mode: 'selection' });
    await chrome.sidePanel.open({ tabId: tab.id });
  } catch (error) {
    console.warn('Very.fi selection claim failed', error);
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const tabId = sender.tab?.id;
  switch (message.type) {
    case 'veryfi.claimsDetected':
      if (tabId == null) break;
      upsertClaims(tabId, message.claims ?? [], {
        page: message.page,
        mode: message.mode ?? 'auto'
      })
        .then((state) => sendResponse({ ok: true, state }))
        .catch((error) => sendResponse({ ok: false, error: String(error) }));
      return true;
    case 'veryfi.requestState':
      if (tabId == null) break;
      getState(tabId)
        .then((state) => sendResponse({ ok: true, state }))
        .catch((error) => sendResponse({ ok: false, error: String(error) }));
      return true;
    case 'veryfi.focusClaim':
      if (tabId == null) break;
      sendMessageToTab(tabId, {
        type: 'veryfi.focusClaim',
        claimId: message.claimId
      }).finally(() => sendResponse({ ok: true }));
      return true;
    case 'veryfi.openPanelForClaim':
    case 'veryfi.openPanel':
      if (tabId == null) break;
      chrome.sidePanel
        .open({ tabId })
        .then(() => sendResponse({ ok: true }))
        .catch((error) => sendResponse({ ok: false, error: String(error) }));
      return true;
    case 'veryfi.runSearch':
      if (tabId == null) break;
      runSearchClaim(tabId, message.query)
        .then((result) => sendResponse({ ok: true, result }))
        .catch((error) => sendResponse({ ok: false, error: String(error) }));
      return true;
    default:
      break;
  }
  return undefined;
});

async function upsertClaims(tabId, claimInput, options = {}) {
  const claims = Array.isArray(claimInput) ? claimInput : [];
  const state = await getState(tabId);
  const { page, mode = 'auto' } = options;
  if (page?.url) {
    state.pageUrl = page.url;
  }

  const claimMap = new Map(state.claims.map((item) => [item.id, item]));
  const incomingIds = new Set();
  const normalized = [];

  for (const raw of claims) {
    if (!raw || !raw.id || !raw.text) continue;
    const existing = claimMap.get(raw.id);
    const createdAt = existing?.createdAt ?? raw.createdAt ?? Date.now();
    const resolvedMode = raw.mode ?? existing?.mode ?? mode;
    const normalizedClaim = {
      ...existing,
      ...raw,
      mode: resolvedMode,
      createdAt
    };
    claimMap.set(normalizedClaim.id, normalizedClaim);
    normalized.push(normalizedClaim);
    incomingIds.add(normalizedClaim.id);
  }

  if (mode === 'auto') {
    for (const [id, existing] of claimMap) {
      if (existing.mode === 'auto' && !incomingIds.has(id)) {
        claimMap.delete(id);
        delete state.verdicts[id];
      }
    }
  }

  state.claims = Array.from(claimMap.values()).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));

  const pending = normalized.filter((claim) => !state.verdicts[claim.id]);
  if (pending.length) {
    const verdicts = await buildVerdicts(pending);
    Object.assign(state.verdicts, verdicts);
  }

  state.updatedAt = Date.now();
  await saveState(tabId, state);
  await broadcastState(tabId, state);
  return state;
}

async function runSearchClaim(tabId, query) {
  const text = String(query ?? '').trim();
  if (!text) {
    throw new Error('Query is empty');
  }
  const claim = {
    id: createClaimId('search', `${text}:${Date.now()}`),
    text,
    context: { mode: 'search', snippet: text.slice(0, 160) },
    mode: 'search',
    createdAt: Date.now()
  };
  const state = await upsertClaims(tabId, [claim], { mode: 'search' });
  return state.verdicts[claim.id];
}

async function requestSelectionClaim(tabId) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, { type: 'veryfi.createClaimFromSelection' }, (response) => {
      if (chrome.runtime.lastError) {
        console.warn('Very.fi selection bridge failed', chrome.runtime.lastError.message);
        resolve(null);
        return;
      }
      resolve(response?.claim ?? null);
    });
  });
}

async function ensureContextMenus() {
  await new Promise((resolve) => {
    chrome.contextMenus.removeAll(() => {
      if (chrome.runtime.lastError) {
        console.warn('Very.fi menu cleanup', chrome.runtime.lastError.message);
      }
      resolve();
    });
  });
  chrome.contextMenus.create(
    {
      id: MENU_SELECTION_ID,
      title: 'Fact-check selection with Very.fy',
      contexts: ['selection']
    },
    () => {
      if (chrome.runtime.lastError) {
        console.warn('Very.fi menu registration failed', chrome.runtime.lastError.message);
      }
    }
  );
}

async function buildVerdicts(claims) {
  const verdicts = {};
  for (const claim of claims) {
    verdicts[claim.id] = generateMockVerdict(claim);
  }
  await delay(120 + Math.random() * 120);
  return verdicts;
}

function generateMockVerdict(claim) {
  const rng = createRng(hashString(claim.text + claim.id));
  const outcome = pickOutcome(rng);
  const confidence = clamp(
    Math.round((outcome.baseConfidence + rng() * 0.18 - 0.09) * 100),
    5,
    98
  );
  const shortText = truncate(claim.text, 160);
  const sources = createMockSources(rng, outcome, shortText);
  const qualifiers = createQualifiers(rng);
  return {
    claimId: claim.id,
    text: claim.text,
    verdict: outcome.verdict,
    confidence,
    proverSummary: outcome.prover(shortText),
    skepticSummary: outcome.skeptic(shortText),
    judgeRationale: outcome.judge(shortText),
    qualifiers,
    sources,
    latencyMs: Math.round(2200 + rng() * 1800),
    updatedAt: Date.now()
  };
}

function pickOutcome(rng) {
  const outcomes = [
    {
      verdict: 'Supported',
      baseConfidence: 0.82,
      support: 'full',
      prover: (text) => `Independent reviews converge on the claim: ${text}.`,
      skeptic: () => 'Counter-evidence searches returned no substantive refutations.',
      judge: () => 'Multiple peer-reviewed analyses and official datasets align with the claim.'
    },
    {
      verdict: 'Contradicted',
      baseConfidence: 0.68,
      support: 'contradict',
      prover: (text) => `Primary data conflicts with the statement: ${text}.`,
      skeptic: () => 'Several independent sources raise methodological and definitional issues.',
      judge: () => 'Evidence weighting favors the skeptic after adjusting for scope and recency.'
    },
    {
      verdict: 'Uncertain',
      baseConfidence: 0.55,
      support: 'partial',
      prover: (text) => `Some datasets provide limited support for: ${text}.`,
      skeptic: () => 'Results vary across independent sources and sampling frames.',
      judge: () => 'Evidence strength is mixed with notable gaps in scope and temporal coverage.'
    },
    {
      verdict: 'NeedsClarification',
      baseConfidence: 0.48,
      support: 'partial',
      prover: (text) => `Portions of the claim are verifiable, but qualifiers are missing for: ${text}.`,
      skeptic: () => 'Key terms lack standardized definitions across cited materials.',
      judge: () => 'Claim requires additional qualifiers before a confidence score can increase.'
    }
  ];
  const index = Math.floor(rng() * outcomes.length);
  return outcomes[index];
}

function createMockSources(rng, outcome, text) {
  const sourcePools = [
    {
      type: 'peer_reviewed',
      hosts: ['https://doi.org/10.48550/arxiv.', 'https://doi.org/10.1038/'],
      titles: ['Journal of Evidence Synthesis', 'Science Advances']
    },
    {
      type: 'official_stats',
      hosts: ['https://data.oecd.org/', 'https://ourworldindata.org/'],
      titles: ['OECD Data Explorer', 'Our World in Data Insights']
    },
    {
      type: 'factcheck',
      hosts: ['https://factcheck.org/', 'https://apnews.com/'],
      titles: ['FactCheck.org Analysis', 'AP Fact Check']
    },
    {
      type: 'news',
      hosts: ['https://www.reuters.com/', 'https://www.nature.com/news/'],
      titles: ['Reuters Special Report', 'Nature News Feature']
    }
  ];
  const count = 2 + Math.floor(rng() * 2);
  const sources = [];
  for (let i = 0; i < count; i += 1) {
    const pool = sourcePools[Math.floor(rng() * sourcePools.length)];
    const title = pool.titles[Math.floor(rng() * pool.titles.length)];
    const host = pool.hosts[Math.floor(rng() * pool.hosts.length)];
    const published = generateDate(rng);
    const url = `${host}${Math.abs(hashString(`${text}-${i}`)).toString(36)}`;
    sources.push({
      title,
      url,
      type: pool.type,
      published,
      independent: i === 0 ? true : rng() > 0.35,
      support: i === 0 ? outcome.support : rng() > 0.6 ? 'partial' : outcome.support
    });
  }
  return sources;
}

function createQualifiers(rng) {
  const pool = [
    'Adults 18–65',
    'OECD member states',
    '2019–2024 data window',
    'Derived from peer-reviewed syntheses',
    'Confidence contingent on stated methodology'
  ];
  const qualifiers = new Set();
  while (qualifiers.size < 2) {
    qualifiers.add(pool[Math.floor(rng() * pool.length)]);
  }
  if (rng() > 0.7) {
    qualifiers.add('Requires ongoing monitoring for updates');
  }
  return Array.from(qualifiers);
}

async function broadcastState(tabId, state) {
  await sendMessageToTab(tabId, {
    type: 'veryfi.applyState',
    state: filterStateForContent(state)
  });
  chrome.runtime.sendMessage({ type: 'veryfi.applyState', tabId, state }, () => {
    if (chrome.runtime.lastError) {
      const { message } = chrome.runtime.lastError;
      if (!message.includes('Receiving end')) {
        console.warn('Very.fi panel notification failed', message);
      }
    }
  });
}

function filterStateForContent(state) {
  const claims = state.claims.filter((claim) => claim.context?.selector);
  const verdicts = {};
  for (const claim of claims) {
    if (state.verdicts[claim.id]) {
      verdicts[claim.id] = state.verdicts[claim.id];
    }
  }
  return { ...state, claims, verdicts };
}

function sendMessageToTab(tabId, payload) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, payload, () => {
      if (chrome.runtime.lastError) {
        const { message } = chrome.runtime.lastError;
        if (!message.includes('Receiving end')) {
          console.warn('Very.fi content notification failed', message);
        }
      }
      resolve();
    });
  });
}

async function saveState(tabId, state) {
  await storageArea.set({ [keyFor(tabId)]: state });
}

async function clearState(tabId) {
  await storageArea.remove(keyFor(tabId));
}

async function getState(tabId) {
  const key = keyFor(tabId);
  const stored = await storageArea.get(key);
  return stored[key] ?? { pageUrl: null, claims: [], verdicts: {}, updatedAt: 0 };
}

function keyFor(tabId) {
  return `${STATE_PREFIX}${tabId}`;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function truncate(text, length) {
  if (text.length <= length) return text;
  return `${text.slice(0, length - 1)}…`;
}

function createClaimId(prefix, value) {
  return `${prefix}-${Math.abs(hashString(value)).toString(36)}`;
}

function hashString(value) {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
  }
  return hash;
}

function createRng(seed) {
  let state = seed || 1;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function generateDate(rng) {
  const now = Date.now();
  const horizon = 1000 * 60 * 60 * 24 * 900;
  const date = new Date(now - rng() * horizon);
  return date.toISOString().slice(0, 10);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

}
