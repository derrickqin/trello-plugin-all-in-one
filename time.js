(function (root) {
  'use strict';

  const rtf = typeof Intl !== 'undefined' && typeof Intl.RelativeTimeFormat === 'function'
    ? new Intl.RelativeTimeFormat('en', { numeric: 'always' })
    : null;

  function formatFallback(value, unit) {
    const abs = Math.abs(value);
    const label = abs === 1 ? unit : unit + 's';
    return value < 0 ? `${abs} ${label} ago` : `in ${abs} ${label}`;
  }

  function formatUnit(value, unit) {
    return rtf ? rtf.format(value, unit) : formatFallback(value, unit);
  }

  /**
   * Format a date into a Moment-compatible relative time string using plain JS.
   * @param {Date|number|string} dateInput
   * @param {number} [nowMs=Date.now()]
   * @returns {string}
   */
  function formatRelativeTime(dateInput, nowMs) {
    const referenceMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    let timestamp;

    if (dateInput instanceof Date) {
      timestamp = dateInput.getTime();
    } else if (typeof dateInput === 'number') {
      timestamp = dateInput;
    } else if (typeof dateInput === 'string' && dateInput.trim() !== '') {
      timestamp = Date.parse(dateInput);
    } else {
      return '';
    }

    if (!Number.isFinite(timestamp)) {
      return '';
    }

    const diffSeconds = (timestamp - referenceMs) / 1000;
    const absSeconds = Math.abs(diffSeconds);
    const sign = diffSeconds < 0 ? -1 : 1;

    if (absSeconds < 45) {
      return diffSeconds <= 0 ? 'a few seconds ago' : 'in a few seconds';
    }
    if (absSeconds < 90) {
      return formatUnit(sign * 1, 'minute');
    }
    if (absSeconds < 44.5 * 60) {
      return formatUnit(sign * Math.round(absSeconds / 60), 'minute');
    }
    if (absSeconds < 90 * 60) {
      return formatUnit(sign * 1, 'hour');
    }
    if (absSeconds < 21.5 * 3600) {
      return formatUnit(sign * Math.round(absSeconds / 3600), 'hour');
    }
    if (absSeconds < 36 * 3600) {
      return formatUnit(sign * 1, 'day');
    }
    if (absSeconds < 25.5 * 86400) {
      return formatUnit(sign * Math.round(absSeconds / 86400), 'day');
    }
    if (absSeconds < 45 * 86400) {
      return formatUnit(sign * 1, 'month');
    }
    if (absSeconds < 319.5 * 86400) {
      return formatUnit(sign * Math.round(absSeconds / (30 * 86400)), 'month');
    }
    if (absSeconds < 547.5 * 86400) {
      return formatUnit(sign * 1, 'year');
    }
    return formatUnit(sign * Math.round(absSeconds / (365 * 86400)), 'year');
  }

  /**
   * Derive an ISO timestamp from a 24-character hex Trello/Mongo ObjectId.
   * @param {string} id
   * @returns {string|null}
   */
  function extractObjectIdDate(id) {
    if (typeof id !== 'string' || !/^[0-9a-fA-F]{24}$/.test(id)) {
      return null;
    }
    const seconds = parseInt(id.slice(0, 8), 16);
    if (!Number.isFinite(seconds)) {
      return null;
    }
    return new Date(seconds * 1000).toISOString();
  }

  const CARD_ORIGIN_ACTION_TYPES = new Set([
    'createCard',
    'copyCard',
    'moveCardToBoard',
    'convertToCardFromCheckItem'
  ]);

  /**
   * Determine the ISO timestamp when a card entered its current list.
   * Falls back to the card's ObjectId creation timestamp when actions are absent.
   * @param {object} cardJson
   * @returns {string|null}
   */
  function parseCardAgeDate(cardJson) {
    if (!cardJson || typeof cardJson !== 'object') {
      return null;
    }

    const idList = cardJson.idList;
    const actions = Array.isArray(cardJson.actions) ? cardJson.actions : [];
    let latestMs = -Infinity;
    let latestIso = null;

    for (let i = 0; i < actions.length; i++) {
      const action = actions[i];
      if (!action || typeof action !== 'object') {
        continue;
      }

      const isOriginAction = CARD_ORIGIN_ACTION_TYPES.has(action.type);
      const isMoveIntoCurrentList = Boolean(
        idList &&
        action.data &&
        action.data.listAfter &&
        action.data.listAfter.id === idList
      );

      if (!isOriginAction && !isMoveIntoCurrentList) {
        continue;
      }

      if (typeof action.date !== 'string') {
        continue;
      }

      const ms = Date.parse(action.date);
      if (Number.isFinite(ms) && ms > latestMs) {
        latestMs = ms;
        latestIso = new Date(ms).toISOString();
      }
    }

    if (latestIso !== null) {
      return latestIso;
    }

    return extractObjectIdDate(cardJson.id);
  }

  /**
   * Extract the card number from a Trello card href (e.g. "/c/abc123/42-slug").
   * @param {string} cardHref
   * @returns {string|null}
   */
  function extractCardNumber(cardHref) {
    if (typeof cardHref !== 'string') {
      return null;
    }
    const pathMatch = cardHref.match(/\/c\/[^/]+\/(\d+)(?:-|$)/);
    if (pathMatch) {
      return pathMatch[1];
    }
    const fallbackMatch = cardHref.match(/\/(\d+)-/);
    return fallbackMatch ? fallbackMatch[1] : null;
  }

  /**
   * Normalize a Trello card href into a stable cache key ("/c/<shortLink>").
   * @param {string} cardHref
   * @returns {string}
   */
  function extractCardKey(cardHref) {
    if (typeof cardHref !== 'string') {
      return '';
    }
    const match = cardHref.match(/(\/c\/[^/?#]+)/);
    return match ? match[1] : cardHref;
  }

  root.TruelloTime = {
    formatRelativeTime: formatRelativeTime,
    extractObjectIdDate: extractObjectIdDate,
    parseCardAgeDate: parseCardAgeDate,
    extractCardNumber: extractCardNumber,
    extractCardKey: extractCardKey
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
