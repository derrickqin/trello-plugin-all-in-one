(function () {
  'use strict';

  const DEFAULT_OPTIONS = {
    cardAge: false,
    cardCountInList: false,
    cardId: false,
    labelName: false
  };

  const OPTION_KEYS = Object.keys(DEFAULT_OPTIONS);
  let statusTimerId = null;

  function showSavedStatus() {
    const status = document.getElementById('status');
    if (!status) {
      return;
    }
    status.textContent = 'Saved';
    if (statusTimerId !== null) {
      clearTimeout(statusTimerId);
    }
    statusTimerId = setTimeout(function () {
      status.textContent = '';
      statusTimerId = null;
    }, 1200);
  }

  function applyStateToCheckboxes(items) {
    for (let i = 0; i < OPTION_KEYS.length; i++) {
      const key = OPTION_KEYS[i];
      const checkbox = document.getElementById(key);
      if (checkbox) {
        // Storage stores "hidden" flags (false = enabled/visible, true = hidden).
        checkbox.checked = !items[key];
      }
    }
  }

  function saveOption(key, isVisible) {
    const update = {};
    update[key] = !isVisible;
    chrome.storage.sync.set(update, function () {
      showSavedStatus();
    });
  }

  function restoreOptions() {
    chrome.storage.sync.get(DEFAULT_OPTIONS, function (items) {
      applyStateToCheckboxes(Object.assign({}, DEFAULT_OPTIONS, items));
    });
  }

  function bindEvents() {
    for (let i = 0; i < OPTION_KEYS.length; i++) {
      const key = OPTION_KEYS[i];
      const checkbox = document.getElementById(key);
      if (checkbox) {
        checkbox.addEventListener('change', function () {
          saveOption(key, checkbox.checked);
        });
      }
    }

    if (chrome && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener(function (changes, areaName) {
        if (areaName !== 'sync') {
          return;
        }
        for (let i = 0; i < OPTION_KEYS.length; i++) {
          const key = OPTION_KEYS[i];
          if (Object.prototype.hasOwnProperty.call(changes, key)) {
            const checkbox = document.getElementById(key);
            if (checkbox) {
              checkbox.checked = !changes[key].newValue;
            }
          }
        }
      });
    }
  }

  document.addEventListener('DOMContentLoaded', function () {
    restoreOptions();
    bindEvents();
  });
})();
