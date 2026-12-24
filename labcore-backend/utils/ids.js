// utils/ids.js
// Backend access to the shared ID-format helpers used by Settings
// (validatePattern, periodKey, render, generate, DEFAULT_FORMATS).
// The implementation lives in shared/labcore-ids.js so the browser
// and backend always agree on ID formats.
'use strict';

module.exports = require('../../shared/labcore-ids.js');
