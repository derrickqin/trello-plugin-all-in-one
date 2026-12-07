(function (root) {
  'use strict';

  const TruelloTime = root.TruelloTime;
  if (!TruelloTime) {
    return;
  }

  const DEFAULT_OPTIONS = {
    cardAge: false,
    cardCountInList: false,
    cardId: false,
    labelName: false
  };

  const MAX_CONCURRENT_FETCHES = 4;
  const MAX_CACHE_SIZE = 500;
  const ERROR_COOLDOWN_MS = 60000;
  const RATE_LIMIT_PAUSE_MS = 5000;
  const MOVE_REFETCH_DELAY_MS = 600;
  const MUTATION_DEBOUNCE_MS = 200;
  const AGE_REFRESH_INTERVAL_MS = 60000;

  const TRUILLO_ELEMENT_SELECTOR = '.truello-card-id, .truello-card-count, .truello-card-age';

  let options = Object.assign({}, DEFAULT_OPTIONS);
  let lastPathname = window.location.pathname;
  let scanTimerId = null;
  let queueDrainTimerId = null;
  let rateLimitedUntil = 0;
  let activeFetches = 0;

  // Map<cardKey, { dateIso: string|null, listEl: Element|null, fetchedAt: number, failedUntil: number }>
  const cardAgeCache = new Map();
  const inFlightKeys = new Set();
  const queuedKeys = new Set();
  const fetchQueue = [];
  const delayedRefetchTimers = new Map();

  function removeAllBySelector(selector) {
    const nodes = document.querySelectorAll(selector);
    for (let i = 0; i < nodes.length; i++) {
      nodes[i].remove();
    }
  }

  function applyLabelNames() {
    if (document.documentElement) {
      document.documentElement.classList.toggle('truello-show-labels', !options.labelName);
    }
  }

  function updateListCounts() {
    if (options.cardCountInList) {
      removeAllBySelector('.truello-card-count');
      return;
    }

    const lists = document.querySelectorAll('div[data-testid="list"], [data-testid="list"]');
    for (let i = 0; i < lists.length; i++) {
      const list = lists[i];
      const listHeader = list.querySelector('[data-testid="list-header"]');
      const listName = list.querySelector('h2[data-testid="list-name"]');
      if (!listHeader && !listName) {
        continue;
      }

      const cardCount = list.querySelectorAll('li[data-testid="list-card"]').length;
      const labelText = cardCount === 1 ? '1 card' : `${cardCount} cards`;

      let countEl = list.querySelector('.truello-card-count');
      if (!countEl) {
        countEl = document.createElement('div');
        countEl.className = 'truello-card-count card-count-in-list';
        countEl.textContent = labelText;
      } else if (countEl.textContent !== labelText) {
        countEl.textContent = labelText;
      }

      if (listHeader) {
        if (countEl.previousElementSibling !== listHeader) {
          listHeader.insertAdjacentElement('afterend', countEl);
        }
      } else if (countEl.parentNode !== listName) {
        listName.appendChild(countEl);
      }
    }
  }

  function updateCardIds() {
    if (options.cardId) {
      removeAllBySelector('.truello-card-id');
      return;
    }

    const cards = document.querySelectorAll('a[data-testid="card-name"]');
    for (let i = 0; i < cards.length; i++) {
      const cardLink = cards[i];
      const cardHref = cardLink.getAttribute('href');
      const cardNumber = TruelloTime.extractCardNumber(cardHref);
      if (!cardNumber) {
        continue;
      }

      const expectedText = `#${cardNumber}`;
      let idEl = cardLink.querySelector('.truello-card-id');
      if (!idEl) {
        idEl = document.createElement('b');
        idEl.className = 'truello-card-id card-short-id';
        idEl.textContent = expectedText;
        cardLink.prepend(idEl);
      } else {
        if (idEl.textContent !== expectedText) {
          idEl.textContent = expectedText;
        }
        if (cardLink.firstElementChild !== idEl) {
          cardLink.prepend(idEl);
        }
      }
    }
  }

  function renderCardAge(cardLink, dateIso) {
    if (!cardLink || !dateIso) {
      return;
    }
    const formatted = TruelloTime.formatRelativeTime(dateIso);
    if (!formatted) {
      return;
    }

    let ageEl = cardLink.querySelector('.truello-card-age');
    if (!ageEl) {
      ageEl = document.createElement('div');
      ageEl.className = 'truello-card-age trello-card-aging';
      ageEl.setAttribute('data-truello-date', dateIso);
      ageEl.textContent = formatted;
      cardLink.appendChild(ageEl);
    } else {
      if (ageEl.getAttribute('data-truello-date') !== dateIso) {
        ageEl.setAttribute('data-truello-date', dateIso);
      }
      if (ageEl.textContent !== formatted) {
        ageEl.textContent = formatted;
      }
    }
  }

  function findCardLinkByKey(cardKey) {
    const cards = document.querySelectorAll('a[data-testid="card-name"]');
    for (let i = 0; i < cards.length; i++) {
      const href = cards[i].getAttribute('href');
      if (TruelloTime.extractCardKey(href) === cardKey) {
        return cards[i];
      }
    }
    return null;
  }

  function parseCardJsonText(text) {
    try {
      return JSON.parse(text);
    } catch (_err) {
      const unwrapped = text.replace(/^[^(]*\(([\S\s]+)\);?$/, '$1');
      return JSON.parse(unwrapped);
    }
  }

  function scheduleQueueDrain(delayMs) {
    if (queueDrainTimerId !== null) {
      return;
    }
    queueDrainTimerId = setTimeout(function () {
      queueDrainTimerId = null;
      drainFetchQueue();
    }, delayMs);
  }

  function enqueueCardFetch(cardKey, cardHref, cardLink, listEl) {
    if (!cardKey || !cardHref) {
      return;
    }
    if (inFlightKeys.has(cardKey) || queuedKeys.has(cardKey)) {
      return;
    }
    queuedKeys.add(cardKey);
    fetchQueue.push({
      cardKey: cardKey,
      cardHref: cardHref,
      cardLink: cardLink,
      listEl: listEl
    });
    drainFetchQueue();
  }

  function scheduleDelayedRefetch(cardKey, cardHref, cardLink, listEl) {
    if (delayedRefetchTimers.has(cardKey)) {
      return;
    }
    const timerId = setTimeout(function () {
      delayedRefetchTimers.delete(cardKey);
      if (options.cardAge) {
        return;
      }
      const liveLink = cardLink && cardLink.isConnected ? cardLink : findCardLinkByKey(cardKey);
      if (!liveLink) {
        return;
      }
      const liveHref = liveLink.getAttribute('href') || cardHref;
      const liveListEl = liveLink.closest('[data-testid="list"]');
      enqueueCardFetch(cardKey, liveHref, liveLink, liveListEl);
    }, MOVE_REFETCH_DELAY_MS);
    delayedRefetchTimers.set(cardKey, timerId);
  }

  function drainFetchQueue() {
    if (options.cardAge) {
      fetchQueue.length = 0;
      queuedKeys.clear();
      return;
    }

    const now = Date.now();
    if (now < rateLimitedUntil) {
      scheduleQueueDrain(rateLimitedUntil - now);
      return;
    }

    while (activeFetches < MAX_CONCURRENT_FETCHES && fetchQueue.length > 0) {
      const task = fetchQueue.shift();
      queuedKeys.delete(task.cardKey);

      if (inFlightKeys.has(task.cardKey)) {
        continue;
      }

      const cached = cardAgeCache.get(task.cardKey);
      if (cached && cached.failedUntil > Date.now()) {
        continue;
      }

      startCardFetch(task);
    }
  }

  function startCardFetch(task) {
    activeFetches += 1;
    inFlightKeys.add(task.cardKey);

    let requestUrl;
    try {
      requestUrl = new URL(task.cardHref + '.json', window.location.origin).href;
    } catch (_err) {
      activeFetches -= 1;
      inFlightKeys.delete(task.cardKey);
      return;
    }

    fetch(requestUrl, { credentials: 'same-origin' })
      .then(function (response) {
        if (response.status === 429) {
          rateLimitedUntil = Date.now() + RATE_LIMIT_PAUSE_MS;
          throw new Error('Rate limited (429)');
        }
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        return response.text();
      })
      .then(function (text) {
        const cardJson = parseCardJsonText(text);
        const dateIso = TruelloTime.parseCardAgeDate(cardJson);
        const liveLink = task.cardLink && task.cardLink.isConnected
          ? task.cardLink
          : findCardLinkByKey(task.cardKey);
        const liveListEl = liveLink ? liveLink.closest('[data-testid="list"]') : task.listEl;

        cardAgeCache.set(task.cardKey, {
          dateIso: dateIso,
          listEl: liveListEl,
          fetchedAt: Date.now(),
          failedUntil: 0
        });

        if (!options.cardAge && liveLink && dateIso) {
          renderCardAge(liveLink, dateIso);
        }
      })
      .catch(function () {
        cardAgeCache.set(task.cardKey, {
          dateIso: null,
          listEl: task.listEl,
          fetchedAt: Date.now(),
          failedUntil: Date.now() + ERROR_COOLDOWN_MS
        });
      })
      .finally(function () {
        activeFetches -= 1;
        inFlightKeys.delete(task.cardKey);
        drainFetchQueue();
      });
  }

  function updateCardAges() {
    if (options.cardAge) {
      removeAllBySelector('.truello-card-age');
      return;
    }

    const now = Date.now();
    const cards = document.querySelectorAll('a[data-testid="card-name"]');
    for (let i = 0; i < cards.length; i++) {
      const cardLink = cards[i];
      const cardHref = cardLink.getAttribute('href');
      if (!cardHref) {
        continue;
      }

      const cardKey = TruelloTime.extractCardKey(cardHref);
      const listEl = cardLink.closest('[data-testid="list"]');
      const cached = cardAgeCache.get(cardKey);

      if (cached) {
        // Detect if card moved to a different connected list element.
        if (cached.listEl && listEl && cached.listEl.isConnected && cached.listEl !== listEl) {
          cardAgeCache.delete(cardKey);
          const staleEl = cardLink.querySelector('.truello-card-age');
          if (staleEl) {
            staleEl.remove();
          }
          scheduleDelayedRefetch(cardKey, cardHref, cardLink, listEl);
          continue;
        }

        if (cached.listEl && !cached.listEl.isConnected && listEl) {
          cached.listEl = listEl;
        }

        if (cached.dateIso) {
          renderCardAge(cardLink, cached.dateIso);
          continue;
        }

        if (cached.failedUntil > now) {
          continue;
        }
      }

      enqueueCardFetch(cardKey, cardHref, cardLink, listEl);
    }
  }

  function refreshDisplayedAges() {
    if (options.cardAge) {
      return;
    }
    const ageNodes = document.querySelectorAll('.truello-card-age[data-truello-date]');
    for (let i = 0; i < ageNodes.length; i++) {
      const node = ageNodes[i];
      const dateIso = node.getAttribute('data-truello-date');
      if (!dateIso) {
        continue;
      }
      const formatted = TruelloTime.formatRelativeTime(dateIso);
      if (formatted && node.textContent !== formatted) {
        node.textContent = formatted;
      }
    }
  }

  function applyAllFeatures() {
    applyLabelNames();
    updateListCounts();
    updateCardIds();
    updateCardAges();
  }

  function handleRouteChangeIfNeeded() {
    const currentPathname = window.location.pathname;
    if (currentPathname === lastPathname) {
      return;
    }
    lastPathname = currentPathname;

    // Reset pending work for the previous view
    fetchQueue.length = 0;
    queuedKeys.clear();
    delayedRefetchTimers.forEach(function (timerId) {
      clearTimeout(timerId);
    });
    delayedRefetchTimers.clear();

    if (cardAgeCache.size > MAX_CACHE_SIZE) {
      cardAgeCache.clear();
    }
  }

  function scheduleScan() {
    if (scanTimerId !== null) {
      clearTimeout(scanTimerId);
    }
    scanTimerId = setTimeout(function () {
      scanTimerId = null;
      handleRouteChangeIfNeeded();
      applyAllFeatures();
    }, MUTATION_DEBOUNCE_MS);
  }

  function isTruelloElement(node) {
    return Boolean(
      node &&
      node.nodeType === 1 &&
      typeof node.matches === 'function' &&
      node.matches(TRUILLO_ELEMENT_SELECTOR)
    );
  }

  function isTruelloOnlyNodeList(nodeList) {
    if (!nodeList || nodeList.length === 0) {
      return true;
    }
    for (let i = 0; i < nodeList.length; i++) {
      if (!isTruelloElement(nodeList[i])) {
        return false;
      }
    }
    return true;
  }

  function shouldIgnoreMutations(mutations) {
    for (let i = 0; i < mutations.length; i++) {
      const mutation = mutations[i];
      if (isTruelloElement(mutation.target)) {
        continue;
      }
      if (
        isTruelloOnlyNodeList(mutation.addedNodes) &&
        isTruelloOnlyNodeList(mutation.removedNodes)
      ) {
        continue;
      }
      return false;
    }
    return true;
  }

  function startObserver() {
    if (typeof MutationObserver !== 'function' || !document.body) {
      return;
    }
    const observer = new MutationObserver(function (mutations) {
      if (shouldIgnoreMutations(mutations)) {
        return;
      }
      scheduleScan();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  function registerStorageListener() {
    if (!chrome || !chrome.storage || !chrome.storage.onChanged) {
      return;
    }
    chrome.storage.onChanged.addListener(function (changes, areaName) {
      if (areaName !== 'sync') {
        return;
      }
      let changed = false;
      const keys = Object.keys(DEFAULT_OPTIONS);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (Object.prototype.hasOwnProperty.call(changes, key)) {
          options[key] = Boolean(changes[key].newValue);
          changed = true;
        }
      }
      if (changed) {
        applyAllFeatures();
      }
    });
  }

  function init() {
    registerStorageListener();
    startObserver();
    setInterval(refreshDisplayedAges, AGE_REFRESH_INTERVAL_MS);

    if (chrome && chrome.storage && chrome.storage.sync) {
      chrome.storage.sync.get(DEFAULT_OPTIONS, function (items) {
        if (items && typeof items === 'object') {
          options = Object.assign({}, DEFAULT_OPTIONS, items);
        }
        applyAllFeatures();
      });
    } else {
      applyAllFeatures();
    }
  }

  init();
})(typeof globalThis !== 'undefined' ? globalThis : this);
