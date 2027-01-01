// shared/labcore-utils.js
// LabCore Shared Utilities - Version 1.0

(function() {
    'use strict';

    // ---------- HTML ESCAPE ----------
    window.lcEsc = function(str) {
        return String(str || "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
            .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    };

    // ---------- ID GENERATION ----------
    window.lcGenerateId = function(prefix = "ID") {
        const timestamp = Date.now().toString(36);
        const random = Math.random().toString(36).substr(2, 4);
        return prefix + "-" + timestamp + "-" + random;
    };

    // ---------- AGE CALCULATION ----------
    window.lcAgeFromDob = function(dob) {
        if (!dob) return null;
        const birth = new Date(dob);
        if (isNaN(birth.getTime())) return null;
        const today = new Date();
        let age = today.getFullYear() - birth.getFullYear();
        const m = today.getMonth() - birth.getMonth();
        if (m < 0 || (m === 0 && today.getDate() < birth.getDate())) age--;
        return age;
    };

    window.lcAgeDays = function(dob) {
        if (!dob) return null;
        const birth = new Date(String(dob).slice(0,10) + 'T00:00:00');
        const today = new Date(); today.setHours(0,0,0,0);
        const days = Math.floor((today - birth) / 86400000);
        return isNaN(days) || days < 0 ? null : days;
    };
    window.lcAgeDisplay = function(dobOrPatient) {
        const patient = dobOrPatient && typeof dobOrPatient === 'object' ? dobOrPatient : null;
        const dob = patient ? (patient.dob || patient.dateOfBirth || patient.birthDate) : dobOrPatient;
        const days = window.lcAgeDays(dob);
        if (days === null) return "—";
        const plural = (n,u) => n + ' ' + u + (n === 1 ? '' : 's');
        if (days < 14) return plural(days, 'day');
        if (days < 60) return plural(Math.floor(days/7), 'week');
        const birth = new Date(String(dob).slice(0,10) + 'T00:00:00');
        const today = new Date(); today.setHours(0,0,0,0);
        let years = today.getFullYear() - birth.getFullYear();
        let months = today.getMonth() - birth.getMonth();
        if (today.getDate() < birth.getDate()) months--;
        if (months < 0) { years--; months += 12; }
        if (years < 2) return plural(years*12+months, 'month');
        return plural(years, 'year');
    };

    // ---------- DATE FORMATTING ----------
    window.lcFormatDate = function(dateStr) {
        if (!dateStr) return "—";
        const d = new Date(dateStr);
        if (isNaN(d.getTime())) return dateStr;
        return d.toLocaleDateString("en-US", { 
            year: "numeric", month: "short", day: "numeric" 
        });
    };

    window.lcFormatDateTime = function(dateStr) {
        if (!dateStr) return "—";
        const d = new Date(dateStr);
        if (isNaN(d.getTime())) return dateStr;
        return d.toLocaleString("en-US", { 
            year: "numeric", month: "short", day: "numeric",
            hour: "2-digit", minute: "2-digit"
        });
    };

    // ---------- CURRENCY FORMATTING ----------
    window.lcFormatMoney = function(amount, currency = "GHS") {
        return currency + " " + Number(amount).toFixed(2);
    };

    // ---------- STATUS BADGE ----------
    window.lcStatusBadge = function(status, type = "default") {
        const map = {
            "Waiting": "lc-badge-warning",
            "In Progress": "lc-badge-info",
            "Completed": "lc-badge-success",
            "Validated": "lc-badge-success",
            "Pending": "lc-badge-warning",
            "Awaiting Specimen": "lc-badge-warning",
            "Specimen Received": "lc-badge-info",
            "Preliminary": "lc-badge-prelim",
            "Awaiting Validation": "lc-badge-val",
            "Rejected": "lc-badge-danger",
            "Cancelled": "lc-badge-danger",
            "default": "lc-badge-secondary"
        };
        const cls = map[status] || map.default;
        return `<span class="lc-badge ${cls}">${window.lcEsc(status)}</span>`;
    };

    // ---------- DEBOUNCE ----------
    window.lcDebounce = function(func, wait = 300) {
        let timeout;
        return function(...args) {
            clearTimeout(timeout);
            timeout = setTimeout(() => func.apply(this, args), wait);
        };
    };

    // ---------- THROTTLE ----------
    window.lcThrottle = function(func, limit = 300) {
        let inThrottle;
        return function(...args) {
            if (!inThrottle) {
                func.apply(this, args);
                inThrottle = true;
                setTimeout(() => inThrottle = false, limit);
            }
        };
    };

    // ---------- DEEP CLONE ----------
    window.lcDeepClone = function(obj) {
        return JSON.parse(JSON.stringify(obj));
    };

    // ---------- SPECIMEN ID (v8.9.6: server-issued only) ----------
    // Specimen numbers are issued by the server when the specimen is
    // registered (omit specimenId, use the returned number) so a
    // number is never reused after a delete or on a second computer.
    // There is deliberately no local counter any more.
    window.lcGenerateSpecimenId = function() {
        throw new Error('Specimen IDs are issued by the server at registration — ' +
            'save without a specimenId and use the returned number.');
    };

    // ---------- GENERATE PATIENT ID ----------
    window.lcGeneratePatientId = function(patients) {
        const maxNum = patients.reduce((max, p) => {
            const num = parseInt(p.id.replace("PT-", ""), 10);
            return num > max ? num : max;
        }, 123);
        return "PT-" + String(maxNum + 1).padStart(6, "0");
    };

    // ---------- GENERATE ENCOUNTER ID ----------
    window.lcGenerateEncounterId = function() {
        const d = new Date();
        var shortCode = "DC";
        var cfg = null;
        try {
            if (window.lcSettings && window.lcSettings.facilityShort) {
                var s = window.lcSettings.facilityShort();
                if (s) shortCode = s.trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8) || "DC";
            }
            if (window.lcSettings && window.lcSettings.get) {
                var formats = window.lcSettings.get().idFormats || {};
                cfg = formats.visit || null;
            }
            if (!cfg && window.lcIds && window.lcIds.DEFAULT_FORMATS) cfg = window.lcIds.DEFAULT_FORMATS.visit;
        } catch (e) {}
        if (window.lcIds && cfg) {
            var state = {};
            try { state = JSON.parse(localStorage.getItem("labcore_id_state_visit") || "{}"); } catch (e) {}
            var withState = Object.assign({}, cfg, { __state: state });
            var generated = window.lcIds.generate(withState, shortCode, d);
            localStorage.setItem("labcore_id_state_visit", JSON.stringify(generated.nextState));
            return generated.id;
        }
        var datePart = d.toISOString().slice(0, 10).replace(/-/g, "");
        var seq = String(Math.floor(Math.random() * 9000) + 1000);
        return shortCode + "-" + datePart + "-" + seq;
    };

    // ---------- FUZZY SEARCH (simple implementation) ----------
    window.lcFuzzySearch = function(query, items, keys = []) {
        if (!query || query.length < 2) return items;
        const q = query.toLowerCase().trim();
        const results = items.map(item => {
            let score = 0;
            let matchedFields = [];
            const searchTexts = keys.length ? keys.map(k => String(item[k] || "").toLowerCase()) : [String(item).toLowerCase()];
            searchTexts.forEach(text => {
                if (text.includes(q)) {
                    score += 10;
                    matchedFields.push(text);
                }
                // Partial word match
                const words = text.split(/\s+/);
                words.forEach(word => {
                    if (word.startsWith(q)) score += 5;
                    else if (word.includes(q)) score += 3;
                });
            });
            return { item, score };
        });
        return results.filter(r => r.score > 0).sort((a, b) => b.score - a.score).map(r => r.item);
    };

    // ---------- LOADING SPINNER ----------
    window.lcShowLoading = function(containerId, message = "Loading...") {
        const container = document.getElementById(containerId);
        if (!container) return;
        const overlay = document.createElement('div');
        overlay.className = 'lc-loading-overlay';
        overlay.id = 'lc-loading-' + containerId;
        overlay.innerHTML = `
            <div class="lc-loading-spinner"></div>
            <div class="lc-loading-text">${window.lcEsc(message)}</div>
        `;
        container.style.position = 'relative';
        container.appendChild(overlay);
    };

    window.lcHideLoading = function(containerId) {
        const overlay = document.getElementById('lc-loading-' + containerId);
        if (overlay) overlay.remove();
    };

    // ---------- TOAST SYSTEM ----------
    const toastContainer = document.createElement('div');
    toastContainer.className = 'lc-toast-container';
    toastContainer.id = 'lc-toast-container';
    document.addEventListener('DOMContentLoaded', function() {
        if (!document.getElementById('lc-toast-container')) {
            document.body.appendChild(toastContainer);
        }
    });

    window.lcToast = function(message, type = 'info', duration = 4000) {
        // v8.9.13: the global message layer (labcore-messages.js) owns
        // toasts so they always render above modal windows.
        if (window.lcMessage) return window.lcMessage(message, type, duration);
        const container = document.getElementById('lc-toast-container') || toastContainer;
        if (!container.parentNode) document.body.appendChild(container);
        
        const toast = document.createElement('div');
        toast.className = `lc-toast lc-toast-${type}`;
        toast.textContent = message;
        container.appendChild(toast);
        
        setTimeout(() => {
            toast.classList.add('lc-toast-hide');
            setTimeout(() => toast.remove(), 400);
        }, duration);
    };

    // ---------- LOAD SHARED DATA ----------
    window.lcLoadPatients = function() {
        try {
            return JSON.parse(localStorage.getItem("hms_patients_v3") || "[]");
        } catch (e) {
            return [];
        }
    };

    window.lcSavePatients = function(patients) {
        localStorage.setItem("hms_patients_v3", JSON.stringify(patients));
    };

    window.lcLoadPanels = function() {
        try {
            const panels = JSON.parse(localStorage.getItem("labcore_panels") || "null");
            if (Array.isArray(panels) && panels.length) return panels;
            return JSON.parse(localStorage.getItem("lc_panels") || "[]");
        } catch (e) {
            return [];
        }
    };

    window.lcLoadRanges = function() {
        try {
            return JSON.parse(localStorage.getItem("labcore_reference_ranges") || "null") || {};
        } catch (e) {
            return {};
        }
    };

    window.lcLoadUnits = function() {
        try {
            return JSON.parse(localStorage.getItem("labcore_units") || "[]");
        } catch (e) {
            return [];
        }
    };

    window.lcLoadLabOrders = function() {
        try {
            return JSON.parse(localStorage.getItem("hms_lab_orders") || "[]");
        } catch (e) {
            return [];
        }
    };

    window.lcSaveLabOrders = function(orders) {
        localStorage.setItem("hms_lab_orders", JSON.stringify(orders));
    };

    console.log('🔬 LabCore Utils loaded');
})();